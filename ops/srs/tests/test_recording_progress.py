"""Synthetic descriptors and publishers, plus the real loopback Vigil fixture when provided."""
import json
import os
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import patch

from ops.srs import recording_progress as rp

CID = "a" * 24
KEY = CID + "_repro0_screen_g7"
APP = "live-record"
SERVER = os.environ.get("KRYPTON_VIGIL_SERVER")


def stream(name=KEY, publisher="pub1", app=APP):
    return {"app": app, "name": name, "publish": {"active": True, "cid": publisher}}


def page(rows, pid="42"):
    return {"code": 0, "server": "s1", "service": "v1", "pid": pid, "streams": rows}


class Progress(unittest.TestCase):
    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.root = Path(root.name).resolve()
        self.fd = self.root / "proc/42/fd"
        self.fd.mkdir(parents=True)
        self.recordings = self.root / "recordings"
        self.recordings.mkdir()
        self.file = self.recordings / f"{KEY}_20261230_190001.mp4.tmp"
        self.file.write_bytes(b"previous")
        (self.fd / "7").symlink_to(self.file)
        self.read = rp.Tracker(self.recordings, proc=self.root / "proc")

    def sample(self, rows=None):
        return self.read.collect(lambda start, count: page([stream()] if rows is None else rows))

    def test_growth_requires_same_publisher_open_file_node_and_generation(self):
        # An orphan with the same name prefix is never read.
        orphan = self.recordings / f"{KEY}_20261230_174500.mp4.tmp"
        orphan.write_bytes(b"orphan")
        self.assertEqual(self.sample(), [])
        self.file.write_bytes(b"more-than-before")
        row, = self.sample()
        self.assertEqual(row["app"], APP)
        self.assertEqual(row["stream"], KEY)
        self.assertEqual(row["clientId"], "pub1")
        self.assertEqual(row["serviceId"], "v1")
        self.assertEqual(row["bytes"], self.file.stat().st_size)
        self.assertTrue(row["observedAt"].endswith("Z"))
        self.assertLess(abs((datetime.fromisoformat(row["observedAt"]) - datetime.now(timezone.utc)).total_seconds()), 2)
        self.assertEqual(self.sample(), [])
        self.file.write_bytes(b"x" * 50)
        self.assertEqual(self.sample([stream(publisher="pub2")]), [])
        self.file.write_bytes(b"x" * 60)
        self.assertEqual(self.sample([stream(publisher="pub2")])[0]["clientId"], "pub2")
        self.file.write_bytes(b"x" * 61)
        self.assertEqual(self.sample([stream(app="live-nodvr")]), [])
        self.assertEqual(self.sample(), [])
        self.file.write_bytes(b"x" * 80)
        self.assertEqual(self.sample([stream(name=KEY[:-1] + "8")]), [])
        self.assertEqual(orphan.read_bytes(), b"orphan")

    def test_replacement_rotation_ambiguity_and_lost_samples_are_not_growth(self):
        self.sample()
        replacement = self.root / "other"
        replacement.write_bytes(b"b" * 50)
        replacement.replace(self.file)
        self.assertEqual(self.sample(), [])
        second = self.recordings / f"{KEY}_20261230_191500.mp4.tmp"
        second.write_bytes(b"x" * 200)
        (self.fd / "9").symlink_to(second)
        self.file.write_bytes(b"b" * 60)
        with self.assertLogs(rp.LOG, level="WARNING"):
            self.assertEqual(self.sample(), [])
        (self.fd / "7").unlink()
        self.assertEqual(self.sample(), [])
        second.write_bytes(b"x" * 202)
        self.assertEqual(self.sample()[0]["bytes"], 202)
        with self.assertRaises(ValueError):
            self.read.collect(lambda *_: page([stream(), stream(publisher="pub3")]))
        second.write_bytes(b"x" * 204)
        self.assertEqual(self.sample(), [])
        self.assertEqual(self.sample([]), [])
        self.assertEqual(len(self.read.previous), 0)
        self.assertTrue(self.file.is_file())

    def test_current_file_must_belong_to_the_exact_recording_directory(self):
        outside = self.root / self.file.name
        outside.write_bytes(b"a")
        (self.fd / "7").unlink()
        (self.fd / "7").symlink_to(outside)
        self.sample()
        outside.write_bytes(b"abc")
        self.assertEqual(self.sample(), [])
        self.assertEqual(len(self.read.previous), 0)

    def test_bounded_paging_empty_pages_restarts_and_missing_identity(self):
        more = [stream(name=f"{CID}_repro{i}_screen_g7", publisher=f"cp{i}") for i in range(1001)]
        self.assertEqual(len(rp.snapshot(lambda start, count: page(more[start:start + count])).active), len(more))
        self.assertFalse(rp.snapshot(lambda *_: page([])).active)
        for get in (
            lambda start, n: page(more[start:start+n], "1" if start == 0 else "2"),
            lambda *_: page([stream(publisher="")]),
            lambda *_: page([], "../bad"),
            lambda *_: {"code": 3, "streams": []},
        ):
            with self.assertRaises(ValueError):
                rp.snapshot(get)
        self.assertEqual([len(x["items"]) for x in rp.batches(more, None, "")], [64] * 15 + [41])
        self.assertEqual(list(rp.batches([], None, "")), [])
        self.assertEqual(list(rp.batches([], {"occupied": 5}, "rtmp://node:1935")),
                         [{"items": [], "capacity": {"occupied": 5}, "tcUrl": "rtmp://node:1935"}])

    def test_rejected_samples_and_unknown_capacity_are_visible(self):
        response = {"code": 0, "accepted": 0, "capacityAccepted": False}
        for batch in ({"items": [stream()]}, {"items": [], "capacity": {"occupied": 7}}):
            with self.assertRaises(ValueError):
                rp.receipt(batch, response)
        with self.assertRaises(ValueError):
            rp.receipt({"items": [stream()]}, {**response, "accepted": True})

    def test_long_gaps_reset_the_baseline_before_reporting_more_growth(self):
        with patch.object(rp.time, "monotonic", return_value=1):
            self.sample()
        self.file.write_bytes(b"x" * 100)
        with patch.object(rp.time, "monotonic", return_value=18):
            with self.assertLogs(rp.LOG, level="WARNING"):
                self.assertEqual(self.sample(), [])
            self.file.write_bytes(b"x" * 120)
            self.assertEqual(self.sample()[0]["bytes"], 120)

    def test_capacity_must_contain_recent_bounded_measurements(self):
        path = self.root / "capacity.json"
        now = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
        valid = {"observedAt": now, "connectionLimit": 1600, "occupied": 256, "availableMbps": 55.5,
                 "availableWriteMbps": 32}
        self.assertIsNone(rp.capacity_sample(None))
        path.write_text(json.dumps(valid))
        self.assertEqual(rp.capacity_sample(path), valid)
        for values in ({"observedAt": "2001-01-01T00:00:00Z"}, {"observedAt": now}, {"x": 1},
                       {**valid, "observedAt": "2001-01-01T00:00:00Z"}, {**valid, "occupied": -1},
                       {**valid, "occupied": True}, {**valid, "connectionLimit": 0}, {**valid, "occupied": 1.5},
                       {**valid, "availableWriteMbps": float("nan")}, {**valid, "availableMbps": 1000001}):
            path.write_text(json.dumps(values))
            with self.subTest(values=values), self.assertRaises(ValueError):
                rp.capacity_sample(path)

    @unittest.skipUnless(SERVER, "requires an isolated Vigil Server checkout and Python environment")
    def test_real_vigil_rejects_outdated_publisher_and_accepts_live_growth(self):
        with socket.socket() as guard:
            guard.bind(("127.0.0.1", 0))
            port = guard.getsockname()[1]
        fixture = Path(__file__).with_name("vigil_fixture.py")
        endpoint = f"http://127.0.0.1:{port}"
        with (self.root / "fixture.log").open("w") as output:
            proc = subprocess.Popen([sys.executable, "-B", str(fixture), "--port", str(port), "--server", SERVER,
                                     "--screens", "1", "--case", str(self.root), "--progress"],
                                    stdout=output, stderr=output)
            try:
                for _ in range(200):
                    if proc.poll() is not None:
                        self.fail((self.root / "fixture.log").read_text()[-1100:])
                    try:
                        if rp.request_json(endpoint + "/health") == {"ok": True}:
                            break
                    except OSError:
                        time.sleep(0.05)
                else:
                    self.fail("loopback fixture unavailable")
                base = endpoint + "/api/internal/srs/"
                pub = {"app": APP, "stream": KEY, "client_id": "pub1", "service_id": "v1"}
                self.assertEqual(rp.request_json(base + "on_publish", pub)["code"], 0)
                self.assertEqual(self.sample(), [])
                self.file.write_bytes(b"x" * 80)
                row, = self.sample()
                report = {"items": [dict(row, serviceId="restarted")]}
                self.assertEqual(rp.request_json(base + "on_dvr_progress", report)["accepted"], 0)
                report = {"items": [dict(row, clientId="old")]}
                self.assertEqual(rp.request_json(base + "on_dvr_progress", report)["accepted"], 0)
                report = {"items": [row]}
                rp.receipt(report, rp.request_json(base + "on_dvr_progress", report))
                with sqlite3.connect(f"file:{self.root / 'vigil.sqlite'}?mode=ro", uri=True) as db:
                    found = db.execute("SELECT size_bytes, publisher FROM streamcursor WHERE stream=?", (KEY,)).fetchone()
                    self.assertEqual(found[0], 80)
                    self.assertEqual(json.loads(found[1]), ["127.0.0.1", "v1", "pub1"])
                self.assertEqual(rp.request_json(base + "on_unpublish", pub)["code"], 0)
                self.file.write_bytes(b"x" * 84)
                self.assertEqual(rp.request_json(base + "on_dvr_progress", {"items": self.sample()})["accepted"], 0)
            finally:
                if proc.poll() is None:
                    proc.terminate()
                proc.wait(8)

    def test_main_advances_last_capacity_when_capacity_accepted_despite_partial_item_rejection(self):
        cap_path = self.root / "capacity.json"
        observed_at = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        cap_path.write_text(json.dumps({
            "observedAt": observed_at,
            "connectionLimit": 1600,
            "occupied": 12,
        }))
        tick1_items = [
            {"app": APP, "stream": KEY, "serviceId": "v1", "clientId": "pub1", "bytes": 100, "observedAt": observed_at},
            {"app": APP, "stream": KEY[:-1] + "8", "serviceId": "v1", "clientId": "pub2", "bytes": 200, "observedAt": observed_at},
        ]
        tick2_items = [
            {"app": APP, "stream": KEY, "serviceId": "v1", "clientId": "pub1", "bytes": 150, "observedAt": observed_at},
        ]
        posted = []

        def fake_request(_url, body=None):
            posted.append(body)
            if len(posted) == 1:
                return {"code": 0, "accepted": 1, "capacityAccepted": True}
            return {"code": 0, "accepted": 1, "capacityAccepted": False}

        with (
            patch.object(sys, "argv", [
                "recording_progress.py",
                "--recordings", str(self.recordings),
                "--capacity", str(cap_path),
                "--samples", "2",
                "--interval", "1",
            ]),
            patch.object(rp.Tracker, "collect", side_effect=[tick1_items, tick2_items]),
            patch.object(rp, "request_json", side_effect=fake_request),
            patch.object(rp.time, "sleep"),
            self.assertLogs(rp.LOG, level="ERROR") as logs,
        ):
            exit_code = rp.main()

        self.assertEqual(exit_code, 1)
        self.assertEqual(len(posted), 2)
        self.assertIn("capacity", posted[0])
        self.assertNotIn("capacity", posted[1])
        self.assertEqual(
            [msg for msg in logs.output if "progress delivery failed" in msg],
            [logs.output[0]],
        )
