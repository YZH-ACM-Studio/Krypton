#!/usr/bin/env python3
"""Read the local SRS API and its open DVR files. Publish only observed file growth."""

from __future__ import annotations

import argparse
import http.client
import json
import logging
import os
import re
import stat
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlsplit

LOG = logging.getLogger("srs-progress")
PAGE = 256
MAX_STREAMS = 10000
MAX_RESPONSE = 2 * 1024 * 1024
STREAM = re.compile(r"[A-Za-z0-9_.:-]{1,220}_(?:screen|camera)_g[1-9][0-9]{0,15}")
TEMP = re.compile(r"(.+)_\d{8}_\d{6}\.mp4\.tmp")


def request_json(url: str, body=None) -> dict:
    dest = urlsplit(url)
    if dest.scheme not in ("http", "https") or not dest.hostname or dest.username is not None or dest.fragment:
        raise ValueError("invalid endpoint")
    transport = http.client.HTTPSConnection if dest.scheme == "https" else http.client.HTTPConnection
    conn = transport(dest.hostname, dest.port, timeout=2)
    path = dest.path + ("?" + dest.query if dest.query else "")
    try:
        if body is None:
            conn.request("GET", path)
        else:
            conn.request("POST", path, json.dumps(body, allow_nan=False), {"Content-Type": "application/json"})
        response = conn.getresponse()
        if response.status != 200:
            raise ValueError(f"{dest.path} returned HTTP {response.status}")
        raw = response.read(MAX_RESPONSE + 1)
        if len(raw) > MAX_RESPONSE:
            raise ValueError("response too large")
        value = json.loads(raw)
        if not isinstance(value, dict):
            raise ValueError("invalid response")
        return value
    finally:
        conn.close()


@dataclass(frozen=True)
class Snapshot:
    pid: str
    service: str
    server: str
    active: dict[str, tuple[str, str]]


def snapshot(fetch) -> Snapshot:
    active = {}
    instance = None
    start = 0
    while start <= MAX_STREAMS:
        page = fetch(start, PAGE)
        rows = page.get("streams")
        if type(page.get("code")) is not int or page["code"] or not isinstance(rows, list) or len(rows) > PAGE:
            raise ValueError("invalid SRS stream list")
        pid, service, server = str(page.get("pid")), page.get("service"), page.get("server")
        if not re.fullmatch(r"[1-9][0-9]{0,8}", pid) or not all(isinstance(s, str) and s for s in (service, server)):
            raise ValueError("missing SRS instance identity")
        if instance is not None and instance != (pid, service, server):
            raise ValueError("SRS restarted during pagination")
        instance = (pid, service, server)
        for row in rows:
            if not isinstance(row, dict):
                raise ValueError("invalid SRS stream")
            name = row.get("name")
            app = row.get("app")
            if app not in ("live-record", "live-manual") or not isinstance(name, str) or not STREAM.fullmatch(name):
                continue
            publish = row.get("publish")
            if not isinstance(publish, dict) or type(publish.get("active")) is not bool:
                raise ValueError("missing publisher state")
            if not publish["active"]:
                continue
            publisher = publish.get("cid")
            if not isinstance(publisher, str) or not 0 < len(publisher) <= 128 or name in active:
                raise ValueError("ambiguous publisher")
            active[name] = (app, publisher)
        start += len(rows)
        if len(rows) < PAGE and start <= MAX_STREAMS:
            return Snapshot(pid, service, server, active)
    raise ValueError("stream limit exceeded")


def opened_files(root: Path, fds: Path, streams: dict):
    """Only descriptors held by this SRS process, with the same device/inode visible on disk."""
    found = {}
    ambiguous = set()
    for fd in fds.iterdir():
        try:
            path = Path(os.readlink(fd))
            if path.parent != root:
                continue
            match = TEMP.fullmatch(path.name)
            if not match or match[1] not in streams:
                continue
            name = match[1]
            visible = path.lstat()
            opened = fd.stat()
        except FileNotFoundError:
            # A concurrent close can remove the descriptor or seal the file.
            continue
        if not stat.S_ISREG(visible.st_mode) or not os.path.samestat(opened, visible):
            continue
        sample = (opened.st_dev, opened.st_ino, path.name, opened.st_size)
        if name in found and found[name][:3] != sample[:3]:
            ambiguous.add(name)
        found[name] = sample
    for name in ambiguous:
        LOG.warning("multiple active files stream=%s", name)
        del found[name]
    return found


class Tracker:
    def __init__(self, recordings: Path, *, proc=Path("/proc")):
        self.root = recordings.resolve(strict=True)
        if not self.root.is_dir():
            raise ValueError("recording root must be a directory")
        self.proc = proc
        self.previous = {}
        self.previous_at = None

    def collect(self, fetch):
        prior, self.previous = self.previous, {}
        start = time.monotonic()
        before = snapshot(fetch)
        files = opened_files(self.root, self.proc / before.pid / "fd", before.active)
        sampled_at = time.monotonic()
        if prior and self.previous_at is not None and sampled_at - self.previous_at >= 10:
            LOG.warning("DVR observation gap seconds=%.2f", sampled_at - self.previous_at)
            prior = {}
        self.previous_at = sampled_at
        observed = datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
        after = snapshot(fetch) if files else before
        identity = (before.pid, before.service, before.server)
        if identity != (after.pid, after.service, after.server) or time.monotonic() - start >= 10:
            raise ValueError("stale SRS snapshot")
        items = []
        for name, (dev, ino, path, size) in files.items():
            source = before.active[name]
            if source != after.active.get(name):
                LOG.warning("publisher changed while sampling stream=%s", name)
                continue
            key = (identity, name, source, dev, ino, path)
            self.previous[key] = size
            old = prior.get(key)
            if old is None or size <= old:
                continue
            items.append({"app": source[0], "stream": name, "serviceId": before.service, "clientId": source[1], "bytes": size, "observedAt": observed})
        if len(before.active) != len(files):
            LOG.warning("DVR sample incomplete publishing=%d open=%d", len(before.active), len(files))
        return items


def batches(items, capacity, tc_url):
    for start in range(0, max(len(items), int(capacity is not None)), 64):
        batch = {"items": items[start:start + 64]}
        if capacity is not None and start == 0:
            batch["capacity"] = capacity
        if tc_url:
            batch["tcUrl"] = tc_url
        yield batch


def receipt(batch, response):
    count = response.get("accepted")
    if (type(response.get("code")) is not int or response["code"] != 0 or type(count) is not int
            or count != len(batch["items"]) or ("capacity" in batch and response.get("capacityAccepted") is not True)):
        raise ValueError(f"progress rejected accepted={count!r} submitted={len(batch['items'])}")


def capacity_sample(path):
    if not path:
        return None
    with path.open("rb") as src:
        raw = src.read(4097)
    if len(raw) > 4096:
        raise ValueError("capacity sample too large")
    sample = json.loads(raw)
    fields = {"observedAt", "connectionLimit", "occupied", "availableMbps", "availableWriteMbps"}
    if (not isinstance(sample, dict) or set(sample) - fields or len(sample) < 2
            or not isinstance(sample.get("observedAt"), str) or not sample["observedAt"].endswith("Z")):
        raise ValueError("invalid capacity sample")
    age = (datetime.now(timezone.utc) - datetime.fromisoformat(sample["observedAt"])).total_seconds()
    if not -2 <= age < 15:
        raise ValueError("stale capacity sample")
    for key in ("connectionLimit", "occupied"):
        if key in sample and (type(sample[key]) is not int or not int(key == "connectionLimit") <= sample[key] <= 10_000_000):
            raise ValueError(f"invalid {key}")
    for key in ("availableMbps", "availableWriteMbps"):
        if key in sample and (type(sample[key]) not in (int, float) or not 0 <= sample[key] <= 1_000_000):
            raise ValueError(f"invalid {key}")
    return sample


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--api", default="http://127.0.0.1:1985")
    cli.add_argument("--vigil", default="http://127.0.0.1:8765")
    cli.add_argument("--tc-url", default="", help="Local node RTMP URL including its registered port")
    cli.add_argument("--recordings", type=Path, required=True)
    cli.add_argument("--capacity", type=Path, help="Optional current node measurement JSON")
    cli.add_argument("--interval", type=float, default=3)
    cli.add_argument("--dry-run", action="store_true", help="Observe only, without sending reports")
    cli.add_argument("--samples", type=int, default=0, help="0 runs until stopped")
    args = cli.parse_args()
    if urlsplit(args.api).hostname not in ("localhost", "127.0.0.1", "::1") or not 1 <= args.interval <= 5 or args.samples < 0:
        cli.error("use local SRS, interval 1–5 and nonnegative sample count")
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    tracker = Tracker(args.recordings)
    endpoint = args.vigil.rstrip("/") + "/api/internal/srs/on_dvr_progress"

    def read(start, count):
        return request_json(f"{args.api.rstrip('/')}/api/v1/streams/?start={start}&count={count}")

    step = 0
    failed = False
    last_capacity = None
    while not args.samples or step < args.samples:
        step += 1
        began = time.monotonic()
        try:
            items = tracker.collect(read)
        except (OSError, http.client.HTTPException, ValueError):
            LOG.exception("SRS sampling failed")
            items, failed = [], True
        capacity = None
        try:
            capacity = capacity_sample(args.capacity)
            if capacity and last_capacity == capacity["observedAt"]:
                capacity = None
        except (OSError, ValueError):
            LOG.exception("capacity measurement unavailable")
            failed = True
        accepted = 0
        if not args.dry_run:
            for batch in batches(items, capacity, args.tc_url):
                try:
                    response = request_json(endpoint, batch)
                    if type(response.get("code")) is int and response["code"] == 0:
                        if "capacity" in batch and response.get("capacityAccepted") is True:
                            last_capacity = capacity["observedAt"]
                        confirmed = response.get("accepted")
                        if type(confirmed) is int and 0 <= confirmed <= len(batch["items"]):
                            accepted += confirmed
                    receipt(batch, response)
                except (OSError, http.client.HTTPException, ValueError):
                    LOG.exception("progress delivery failed items=%d", len(batch["items"]))
                    failed = True
        if args.dry_run or step == 1 or step % 20 == 0:
            LOG.info("sample=%d tracked=%d growing=%d confirmed=%d dry_run=%s",
                     step, len(tracker.previous), len(items), accepted, args.dry_run)
        if not args.samples or step < args.samples:
            time.sleep(max(0, args.interval - (time.monotonic() - began)))
    return int(failed)


if __name__ == "__main__":
    raise SystemExit(main())
