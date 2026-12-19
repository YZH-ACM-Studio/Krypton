import { isRecord } from '@hydrooj/common';
import { FLAG_UNREAD } from './flags';
import type { Conv, MessageDoc, MessageUser } from './types';

function parseUidKey(raw: string): number | null {
  if (!/^(?:0|[1-9]\d*)$/.test(raw)) return null;
  const uid = Number(raw);
  if (!Number.isSafeInteger(uid) || uid < 0) return null;
  return uid;
}

function parseOptionalNumber(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return value;
}

function parseMessageTo(value: unknown): number | number[] | undefined {
  const single = parseOptionalNumber(value);
  if (single !== undefined) return single;
  if (!Array.isArray(value)) return undefined;
  const uids: number[] = [];
  for (const item of value) {
    if (typeof item !== 'number' || !Number.isFinite(item)) return undefined;
    uids.push(item);
  }
  return uids;
}

function parseMessageUser(value: unknown): MessageUser {
  if (!isRecord(value)) return {};
  const udoc: MessageUser = {};
  const id = parseOptionalNumber(value._id);
  if (id !== undefined) udoc._id = id;
  if (typeof value.uname === 'string') udoc.uname = value.uname;
  if (typeof value.avatarUrl === 'string') udoc.avatarUrl = value.avatarUrl;
  return udoc;
}

function parseMessageDoc(value: unknown): MessageDoc | null {
  if (!isRecord(value) || typeof value._id !== 'string') return null;
  const message: MessageDoc = { _id: value._id };
  const from = parseOptionalNumber(value.from);
  if (from !== undefined) message.from = from;
  const to = parseMessageTo(value.to);
  if (to !== undefined) message.to = to;
  const flag = parseOptionalNumber(value.flag);
  if (flag !== undefined) message.flag = flag;
  if ('content' in value) message.content = value.content;
  return message;
}

const OBJECT_ID_RE = /^[0-9a-f]{24}$/i;
const sortedMessageArrays = new WeakSet<readonly MessageDoc[]>();

export interface ParsedSystemMessage {
  message: string;
  params: unknown[];
}

function markChronological(messages: MessageDoc[]): MessageDoc[] {
  sortedMessageArrays.add(messages);
  return messages;
}

export function objectIdTimestamp(id: unknown): number | null {
  const value = typeof id === 'string' ? id : String(id || '');
  if (value.length !== 24 || !OBJECT_ID_RE.test(value)) return null;
  const timestamp = Number.parseInt(value.slice(0, 8), 16) * 1000;
  return Number.isFinite(timestamp) ? timestamp : null;
}

export function objectIdDate(id: unknown): Date | null {
  const timestamp = objectIdTimestamp(id);
  return timestamp === null ? null : new Date(timestamp);
}

export function parseSystemMessage(content: unknown): ParsedSystemMessage | null {
  if (typeof content !== 'string') return null;
  const trimmed = content.trim();
  if (trimmed.length < 2 || trimmed.charCodeAt(0) !== 123 || trimmed.charCodeAt(trimmed.length - 1) !== 125) {
    return null;
  }
  try {
    const data: unknown = JSON.parse(trimmed);
    if (!isRecord(data) || typeof data.message !== 'string') return null;
    return {
      message: data.message,
      params: Array.isArray(data.params) ? data.params : [],
    };
  } catch {
    return null;
  }
}

export function formatSystemMessagePreview(system: ParsedSystemMessage): string {
  return system.message.replace(/\{([^{}]+)\}/g, (_, key: string) => {
    const index = Number.parseInt(key.split(':')[0], 10);
    return String(system.params[index] || '');
  });
}

export function getMessagePreview(message: MessageDoc, parsedSystem?: ParsedSystemMessage | null): string {
  const system = parsedSystem === undefined ? parseSystemMessage(message.content) : parsedSystem;
  if (!system) return String(message.content || '');
  return formatSystemMessagePreview(system);
}

export function messageTime(message: MessageDoc): number {
  return objectIdTimestamp(message._id) ?? 0;
}

/** Oldest first. Hydro GET currently pushes newest-first; IM threads need chronological order. */
export function chronologicalMessages(messages: MessageDoc[]): MessageDoc[] {
  if (messages.length <= 1) return markChronological(messages.slice());
  if (sortedMessageArrays.has(messages)) return markChronological(messages.slice());
  const keyed = messages.map((message, index) => ({
    message,
    time: messageTime(message),
    id: String(message._id),
    index,
  }));
  keyed.sort((a, b) => {
    const delta = a.time - b.time;
    if (delta !== 0) return delta;
    if (a.id !== b.id) return a.id.localeCompare(b.id);
    return a.index - b.index;
  });
  return markChronological(keyed.map((entry) => entry.message));
}

function ensureChronological(messages: MessageDoc[]): MessageDoc[] {
  if (sortedMessageArrays.has(messages)) return messages;
  return chronologicalMessages(messages);
}

export function lastMessage(messages: MessageDoc[]): MessageDoc | undefined {
  const count = messages.length;
  if (count === 0) return undefined;
  if (sortedMessageArrays.has(messages)) return messages[count - 1];
  let best = messages[0];
  let bestTime = messageTime(best);
  let bestId = String(best._id);
  for (let i = 1; i < count; i += 1) {
    const candidate = messages[i];
    const candidateTime = messageTime(candidate);
    if (candidateTime > bestTime) {
      best = candidate;
      bestTime = candidateTime;
      bestId = String(candidate._id);
    } else if (candidateTime === bestTime) {
      const candidateId = String(candidate._id);
      if (candidateId.localeCompare(bestId) > 0) {
        best = candidate;
        bestId = candidateId;
      }
    }
  }
  return best;
}

export function lastMessageTime(messages: MessageDoc[]): number {
  const last = lastMessage(messages);
  if (!last) return 0;
  return messageTime(last);
}

export function countUnread(conv: Conv, selfUid: number): number {
  let n = 0;
  for (const message of conv.messages) {
    if (message.from === selfUid) continue;
    if ((message.flag ?? 0) & FLAG_UNREAD) n += 1;
  }
  return n;
}

function sameMessageTo(a: number | number[] | undefined, b: number | number[] | undefined): boolean {
  if (a === b) return true;
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function sameMessageUser(a: MessageUser, b: MessageUser): boolean {
  return a._id === b._id && a.uname === b.uname && a.avatarUrl === b.avatarUrl;
}

function sameMessageDoc(a: MessageDoc, b: MessageDoc): boolean {
  return a._id === b._id && a.from === b.from && a.flag === b.flag && a.content === b.content && sameMessageTo(a.to, b.to);
}

function sameConv(a: Conv, b: Conv): boolean {
  if (a === b) return true;
  if (a.uid !== b.uid || !sameMessageUser(a.udoc, b.udoc) || a.messages.length !== b.messages.length) return false;
  for (let i = 0; i < a.messages.length; i += 1) {
    if (!sameMessageDoc(a.messages[i], b.messages[i])) return false;
  }
  return true;
}

export function parseConversations(raw: unknown): Conv[] {
  if (!isRecord(raw)) return [];
  const keyed: Array<{ conv: Conv; lastTime: number; index: number }> = [];
  let index = 0;
  for (const [key, value] of Object.entries(raw)) {
    const uid = parseUidKey(key);
    if (uid === null || !isRecord(value)) continue;
    const messages: MessageDoc[] = [];
    if (Array.isArray(value.messages)) {
      for (const item of value.messages) {
        const message = parseMessageDoc(item);
        if (message) messages.push(message);
      }
    }
    const ordered = chronologicalMessages(messages);
    const conv: Conv = {
      uid,
      udoc: parseMessageUser(value.udoc),
      messages: ordered,
    };
    keyed.push({
      conv,
      lastTime: ordered.length ? messageTime(ordered[ordered.length - 1]) : 0,
      index,
    });
    index += 1;
  }
  keyed.sort((a, b) => {
    const delta = b.lastTime - a.lastTime;
    return delta !== 0 ? delta : a.index - b.index;
  });
  return keyed.map((entry) => entry.conv);
}

export function createPendingConv(uid: number, udoc?: MessageUser): Conv {
  return {
    uid,
    udoc: {
      ...udoc,
      _id: udoc?._id ?? uid,
      uname: udoc?.uname || `UID ${uid}`,
    },
    messages: markChronological([]),
  };
}

/** Insert or replace one conversation without dropping the rest of the inbox. */
export function upsertConversation(convs: Conv[], conv: Conv): Conv[] {
  const byUid = new Map<number, Conv>();
  for (const item of convs) byUid.set(item.uid, item);
  const existing = byUid.get(conv.uid);
  if (existing && existing.messages.length > 0 && conv.messages.length === 0) {
    byUid.set(conv.uid, {
      uid: existing.uid,
      udoc: { ...existing.udoc, ...conv.udoc },
      messages: ensureChronological(existing.messages),
    });
    return Array.from(byUid.values());
  }
  byUid.set(conv.uid, {
    uid: conv.uid,
    udoc: { ...existing?.udoc, ...conv.udoc },
    messages: ensureChronological(conv.messages.length ? conv.messages : existing?.messages || []),
  });
  return Array.from(byUid.values());
}

export function mergeConversations(prev: Conv[], next: Conv[]): Conv[] {
  const prevByUid = new Map<number, Conv>();
  for (const conv of prev) prevByUid.set(conv.uid, conv);

  const byUid = new Map<number, Conv>();
  for (const conv of next) {
    const orderedMessages = ensureChronological(conv.messages);
    const candidate: Conv = {
      uid: conv.uid,
      udoc: conv.udoc,
      messages: orderedMessages,
    };
    const previous = prevByUid.get(conv.uid);
    byUid.set(conv.uid, previous && sortedMessageArrays.has(previous.messages) && sameConv(previous, candidate) ? previous : candidate);
  }
  for (const conv of prev) {
    if (byUid.has(conv.uid)) continue;
    // Keep locally opened empty threads until the server returns real messages.
    if (conv.messages.length === 0) {
      byUid.set(
        conv.uid,
        sortedMessageArrays.has(conv.messages)
          ? conv
          : {
              uid: conv.uid,
              udoc: conv.udoc,
              messages: markChronological([]),
            },
      );
    }
  }
  const merged = Array.from(byUid.values());
  if (merged.length === prev.length && merged.every((item, idx) => item === prev[idx])) {
    return prev;
  }
  return merged;
}

export function removeMessageFromConversations(convs: Conv[], messageId: string, keepUid: number | null): Conv[] {
  const targetId = String(messageId);
  let changed = false;
  const result: Conv[] = [];
  for (const conv of convs) {
    let removed = false;
    const remaining: MessageDoc[] = [];
    for (const item of conv.messages) {
      if (String(item._id) === targetId) {
        removed = true;
      } else {
        remaining.push(item);
      }
    }
    if (!removed) {
      if (conv.messages.length > 0 || conv.uid === keepUid) {
        result.push(conv);
      } else {
        changed = true;
      }
      continue;
    }
    changed = true;
    if (remaining.length > 0 || conv.uid === keepUid) {
      result.push({
        ...conv,
        messages: sortedMessageArrays.has(conv.messages) ? markChronological(remaining) : chronologicalMessages(remaining),
      });
    }
  }
  return changed ? result : convs;
}

export function sortConversations(convs: Conv[], pinnedUids: number[]): Conv[] {
  const pinned = new Set(pinnedUids);
  const keyed = convs.map((conv, index) => ({
    conv,
    pinned: pinned.has(conv.uid) ? 1 : 0,
    lastTime: lastMessageTime(conv.messages),
    index,
  }));
  keyed.sort((a, b) => {
    if (a.pinned !== b.pinned) return b.pinned - a.pinned;
    const delta = b.lastTime - a.lastTime;
    return delta !== 0 ? delta : a.index - b.index;
  });
  return keyed.map((entry) => entry.conv);
}
