/**
 * /home/messages workbench — list + thread + composer wiring.
 */

import { isRecord } from '@hydrooj/common';
import { memo, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, type JSX, type Ref } from 'react';
import { Alert } from '@/components/ui/alert';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { fetchHydroResponse } from '@/lib/error-presenter';
import { readMessageResponse } from '@/lib/message-response';
import { useBootstrap, type KryptonBootstrap } from '@/lib/bootstrap';
import { copyTextToClipboard } from '@/lib/clipboard';
import { cn } from '@/lib/cn';
import { domainPath } from '@/lib/domain-path';
import { ConversationList } from './conversation-list';
import { MessageThread } from './thread';
import { MessageComposer } from './composer';
import { NewConversation } from './new-conversation';
import {
  createPendingConv,
  getMessagePreview,
  mergeConversations,
  parseConversations,
  removeMessageFromConversations,
  sortConversations,
  upsertConversation,
} from './parse';
import { readMessageTarget, writeMessageTarget } from './url';
import { clearDraft, loadDraft, saveDraft } from './drafts';
import { loadPins, togglePin } from './pins';
import { isUnseenIncoming } from './seen';
import type { Conv, MessageDoc } from './types';
import { NARROW_QUERY } from './viewport';

export { NARROW_QUERY };

const POLL_MS = 15_000;
const INITIAL_VISIBLE_MESSAGES = 60;
const LOAD_MORE_STEP = 60;
const EMPTY_MESSAGES: MessageDoc[] = [];

function readMessagesFromPayload(payload: unknown): unknown {
  if (!isRecord(payload)) return undefined;
  return payload.messages;
}

function matchesSearchNeedle(conv: Conv, needle: string): boolean {
  if (!needle) return true;
  if ((conv.udoc.uname || '').toLowerCase().includes(needle)) return true;
  if (`uid ${conv.uid}`.includes(needle) || String(conv.uid).includes(needle)) return true;
  return conv.messages.some((message) => {
    if (
      String(message.content || '')
        .toLowerCase()
        .includes(needle)
    ) {
      return true;
    }
    return getMessagePreview(message).toLowerCase().includes(needle);
  });
}

function hasUnseenIncoming(conv: Conv, selfUid: number, seen: Set<string>): boolean {
  return conv.messages.some((message) => isUnseenIncoming(message, selfUid, seen));
}

function countNewIncoming(prev: Conv[], next: Conv[], selfUid: number): number {
  const prevIds = new Set<string>();
  for (const conv of prev) {
    for (const message of conv.messages) prevIds.add(String(message._id));
  }
  let count = 0;
  for (const conv of next) {
    for (const message of conv.messages) {
      if (!prevIds.has(String(message._id)) && message.from !== selfUid) count += 1;
    }
  }
  return count;
}

function notifyNewIncoming(count: number): void {
  if (count <= 0) return;
  if (typeof window === 'undefined' || !('Notification' in window)) return;
  if (Notification.permission !== 'granted') return;
  if (document.visibilityState !== 'hidden') return;
  void new Notification('Krypton', { body: `${count} 条新消息` });
}

function readNarrowViewport(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia(NARROW_QUERY).matches;
}

function initMessagesPanel(pageData: unknown, selfUid: number, search: string): { conversations: Conv[]; selectedUid: number | null } {
  const parsed = parseConversations(readMessagesFromPayload(pageData));
  const pinnedUids = loadPins();
  const sorted = sortConversations(parsed, pinnedUids);
  const target = readMessageTarget(search, selfUid);
  if (target == null) {
    return {
      conversations: sorted,
      selectedUid: readNarrowViewport() ? null : sorted[0]?.uid ?? null,
    };
  }
  if (sorted.some((conv) => conv.uid === target)) {
    return { conversations: sorted, selectedUid: target };
  }
  return {
    conversations: sortConversations(upsertConversation(sorted, createPendingConv(target)), pinnedUids),
    selectedUid: target,
  };
}

async function fetchMessageConversations(): Promise<Conv[]> {
  const response = await fetchHydroResponse(domainPath('/home/messages'), { headers: { Accept: 'application/json' }, credentials: 'include' }, '刷新消息失败');
  const { messages } = await readMessageResponse(response, '刷新消息失败');
  if (!isRecord(messages)) throw new Error('刷新消息失败，服务器没有返回会话列表。');
  return parseConversations(messages);
}

interface ActiveComposerHandle {
  appendQuote: (uid: number, quote: string) => void;
}

function ActiveMessageComposerImpl({
  selfUid,
  activeUid,
  compact,
  onError,
  onSentSuccess,
  composerRef,
}: {
  selfUid: number;
  activeUid: number | null;
  compact: boolean;
  onError: (message: string) => void;
  onSentSuccess: (sentUid: number) => Promise<void>;
  composerRef: Ref<ActiveComposerHandle>;
}): JSX.Element | null {
  const [drafts, setDrafts] = useState<Record<number, string>>({});
  const [sending, setSending] = useState(false);
  const draftsRef = useRef(drafts);
  draftsRef.current = drafts;
  const draftInputRef = useRef<HTMLTextAreaElement | null>(null);
  const pendingSend = useRef<{ uid: number; edited: boolean } | null>(null);
  const activeUidRef = useRef(activeUid);
  activeUidRef.current = activeUid;

  const draftContent = useMemo(
    () => (activeUid == null ? '' : (drafts[activeUid] ?? loadDraft(selfUid, activeUid))),
    [activeUid, drafts, selfUid],
  );
  const draftContentRef = useRef(draftContent);
  draftContentRef.current = draftContent;

  const updateDraftForUid = useCallback(
    (uid: number, value: string) => {
      if (pendingSend.current?.uid === uid) pendingSend.current.edited = true;
      draftsRef.current = { ...draftsRef.current, [uid]: value };
      setDrafts((current) => ({ ...current, [uid]: value }));
      saveDraft(selfUid, uid, value);
    },
    [selfUid],
  );

  const handleDraftChange = useCallback(
    (value: string) => {
      const uid = activeUidRef.current;
      if (uid == null) return;
      updateDraftForUid(uid, value);
    },
    [updateDraftForUid],
  );

  useImperativeHandle(
    composerRef,
    () => ({
      appendQuote(uid: number, quote: string) {
        const current = draftsRef.current[uid] ?? loadDraft(selfUid, uid);
        updateDraftForUid(uid, current + (current && !current.endsWith('\n') ? '\n' : '') + quote);
        requestAnimationFrame(() => draftInputRef.current?.focus());
      },
    }),
    [selfUid, updateDraftForUid],
  );

  const sendMessage = useCallback(async () => {
    const uid = activeUidRef.current;
    const sentContent = draftContentRef.current;
    if (uid == null || pendingSend.current || !sentContent.trim()) return;
    const sent = { uid, edited: false };
    pendingSend.current = sent;
    setSending(true);
    onError('');
    const fallback = '发送消息失败';
    try {
      const form = new FormData();
      form.append('operation', 'send');
      form.append('uid', String(sent.uid));
      form.append('content', sentContent);
      const response = await fetchHydroResponse(
        domainPath('/home/messages'),
        {
          method: 'POST',
          body: form,
          credentials: 'include',
          headers: { Accept: 'application/json' },
        },
        fallback,
      );
      const { mdoc } = await readMessageResponse(response, fallback);
      if (
        !isRecord(mdoc) || typeof mdoc._id !== 'string' || !mdoc._id || mdoc.from !== selfUid ||
        !Array.isArray(mdoc.to) || mdoc.to.length !== 1 || mdoc.to[0] !== sent.uid
      ) {
        throw new Error('服务器未确认这条消息已发送，请刷新核对。');
      }
      if (!sent.edited) {
        if (loadDraft(selfUid, sent.uid) === sentContent) clearDraft(selfUid, sent.uid);
        draftsRef.current = { ...draftsRef.current, [sent.uid]: '' };
        setDrafts((current) => ({ ...current, [sent.uid]: '' }));
      }
      await onSentSuccess(sent.uid);
    } catch (error) {
      onError(error instanceof Error && error.message ? error.message : fallback);
    } finally {
      pendingSend.current = null;
      setSending(false);
    }
  }, [onError, onSentSuccess, selfUid]);

  const handleSend = useCallback(() => {
    void sendMessage();
  }, [sendMessage]);

  if (activeUid == null) return null;

  return (
    <MessageComposer
      draftRef={draftInputRef}
      value={draftContent}
      onChange={handleDraftChange}
      onSend={handleSend}
      sending={sending}
      compact={compact}
    />
  );
}

const ActiveMessageComposer = memo(ActiveMessageComposerImpl);

export function MessagesPanel(): JSX.Element {
  const bs = useBootstrap();
  return <AccountMessages key={bs.user.id} bs={bs} />;
}

function AccountMessages({ bs }: { bs: KryptonBootstrap }): JSX.Element {
  const selfUid = bs.user.id;
  const initialRef = useRef<{ conversations: Conv[]; selectedUid: number | null } | null>(null);
  const initial = (initialRef.current ??= initMessagesPanel(bs.page.data, selfUid, typeof window === 'undefined' ? '' : window.location.search));

  const [conversations, setConversations] = useState<Conv[]>(initial.conversations);
  const [selectedUid, setSelectedUid] = useState<number | null>(initial.selectedUid);
  const [visibleState, setVisibleState] = useState<{ uid: number | null; limit: number }>(() => ({
    uid: initial.selectedUid,
    limit: INITIAL_VISIBLE_MESSAGES,
  }));
  const [search, setSearch] = useState('');
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [pinnedUids, setPinnedUids] = useState<number[]>(() => loadPins());
  const [seen, setSeen] = useState<Set<string>>(() => new Set());
  const seenRef = useRef(seen);
  seenRef.current = seen;
  const [readError, setReadError] = useState('');
  const [pendingDelete, setPendingDelete] = useState<MessageDoc | null>(null);
  const [messageError, setMessageError] = useState('');
  const [refreshError, setRefreshError] = useState('');
  const [showJump, setShowJump] = useState(false);
  const [isNarrow, setIsNarrow] = useState(readNarrowViewport);
  const [unreadAnchorId, setUnreadAnchorId] = useState<string | null>(null);

  const composerRef = useRef<ActiveComposerHandle | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const stickToBottomRef = useRef(true);
  const conversationsRef = useRef(conversations);
  const selectedUidRef = useRef(selectedUid);
  const pendingDeleteRef = useRef<MessageDoc | null>(null);
  const isNarrowRef = useRef(isNarrow);

  conversationsRef.current = conversations;
  selectedUidRef.current = selectedUid;
  pendingDeleteRef.current = pendingDelete;
  isNarrowRef.current = isNarrow;

  const orderedConversations = useMemo(
    () => sortConversations(conversations, pinnedUids),
    [conversations, pinnedUids],
  );
  const filteredConversations = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return orderedConversations.filter((conv) => {
      if (needle && !matchesSearchNeedle(conv, needle)) return false;
      if (unreadOnly && !hasUnseenIncoming(conv, selfUid, seen)) return false;
      return true;
    });
  }, [orderedConversations, search, unreadOnly, selfUid, seen]);
  const filteredRef = useRef(filteredConversations);
  filteredRef.current = filteredConversations;

  const activeConv = useMemo(
    () => conversations.find((conv) => conv.uid === selectedUid) ?? null,
    [conversations, selectedUid],
  );
  const activeConvRef = useRef(activeConv);
  activeConvRef.current = activeConv;

  const visibleLimit = visibleState.uid === selectedUid ? visibleState.limit : INITIAL_VISIBLE_MESSAGES;
  const visibleMessages = useMemo(() => {
    if (!activeConv) return EMPTY_MESSAGES;
    const total = activeConv.messages.length;
    if (total <= visibleLimit) return activeConv.messages;
    return activeConv.messages.slice(total - visibleLimit);
  }, [activeConv, visibleLimit]);
  const hiddenCount = activeConv ? Math.max(0, activeConv.messages.length - visibleMessages.length) : 0;

  const latestMessageKey = activeConv
    ? `${activeConv.messages.length}:${activeConv.messages.length ? String(activeConv.messages[activeConv.messages.length - 1]._id) : ''}`
    : '';

  useEffect(() => {
    writeMessageTarget(selectedUid);
  }, [selectedUid]);

  useEffect(() => {
    stickToBottomRef.current = true;
    setShowJump(false);
    const opened = conversationsRef.current.find((conv) => conv.uid === selectedUid);
    const firstUnseen = opened?.messages.find((message) => isUnseenIncoming(message, selfUid, seenRef.current));
    setUnreadAnchorId(firstUnseen ? String(firstUnseen._id) : null);
  }, [selectedUid, selfUid]);

  useEffect(() => {
    if (!activeConv || visibleMessages.length === 0) return;
    const ids = visibleMessages.filter((message) => isUnseenIncoming(message, selfUid, seenRef.current)).map((message) => message._id);
    if (!ids.length) return;
    let cancelled = false;
    void (async () => {
      try {
        const response = await fetchHydroResponse(domainPath('/home/messages'), {
          method: 'POST',
          credentials: 'include',
          headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
          body: JSON.stringify({ operation: 'read', messageIds: ids }),
        }, '保存消息已读状态失败');
        const { updated } = await readMessageResponse(response, '保存消息已读状态失败');
        if (!Number.isSafeInteger(updated)) throw new Error('服务器未确认消息已读。');
        if (cancelled) return;
        setSeen((current) => new Set([...current, ...ids]));
        setReadError('');
      } catch (error) {
        if (cancelled) return;
        console.error('[messages] Saving read state failed', error);
        setReadError(error instanceof Error ? error.message : '保存消息已读状态失败');
      }
    })();
    return () => { cancelled = true; };
  }, [activeConv, visibleMessages, selfUid]);

  useEffect(() => {
    if (selectedUid == null) return;
    if (!stickToBottomRef.current) return;
    const frame = window.requestAnimationFrame(() => {
      const viewport = viewportRef.current;
      if (!viewport) return;
      viewport.scrollTop = viewport.scrollHeight;
      stickToBottomRef.current = true;
      setShowJump(false);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [selectedUid, latestMessageKey]);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia(NARROW_QUERY);
    const sync = () => setIsNarrow(mq.matches);
    sync();
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', sync);
      return () => mq.removeEventListener('change', sync);
    }
    mq.addListener(sync);
    return () => mq.removeListener(sync);
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (!('Notification' in window)) return;
    if (Notification.permission !== 'default') return;
    void Notification.requestPermission().catch(() => {});
  }, []);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      try {
        const fresh = await fetchMessageConversations();
        if (cancelled) return;
        setRefreshError('');
        const prev = conversationsRef.current;
        const incoming = countNewIncoming(prev, fresh, selfUid);
        const merged = mergeConversations(prev, fresh);
        if (merged !== prev) {
          conversationsRef.current = merged;
          setConversations(merged);
        }
        notifyNewIncoming(incoming);
        const selected = selectedUidRef.current;
        if (selected == null) return;
        const prevConv = prev.find((conv) => conv.uid === selected);
        const nextConv = merged.find((conv) => conv.uid === selected);
        const prevCount = prevConv?.messages.length ?? 0;
        const nextCount = nextConv?.messages.length ?? 0;
        if (nextCount > prevCount && !stickToBottomRef.current) {
          setShowJump(true);
          return;
        }
        if (stickToBottomRef.current && nextCount > prevCount) {
          window.requestAnimationFrame(() => {
            const viewport = viewportRef.current;
            if (!viewport) return;
            viewport.scrollTop = viewport.scrollHeight;
          });
        }
      } catch (error) {
        if (cancelled) return;
        console.error('[messages] Message refresh failed', error);
        setRefreshError(error instanceof Error && error.message ? error.message : '刷新消息失败');
      } finally {
        if (!cancelled) timer = setTimeout(tick, POLL_MS);
      }
    };
    timer = setTimeout(tick, POLL_MS);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [selfUid]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      const target = event.target;
      const inField =
        target instanceof HTMLElement &&
        Boolean(target.closest('input, textarea, select, [contenteditable="true"], [role="dialog"]'));
      const searchEl = searchInputRef.current;
      const inSearch = Boolean(searchEl && target instanceof Node && (target === searchEl || searchEl.contains(target)));

      if (event.key === '/' && !event.ctrlKey && !event.metaKey && !event.altKey && !inField) {
        event.preventDefault();
        searchEl?.focus();
        return;
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k' && !inField) {
        event.preventDefault();
        searchEl?.focus();
        return;
      }
      if (pendingDeleteRef.current || inField) return;
      if (event.key === 'Escape' && isNarrowRef.current && selectedUidRef.current != null && !inField) {
        event.preventDefault();
        setSelectedUid(null);
        return;
      }
      if (inSearch) return;
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
      const list = filteredRef.current;
      if (list.length === 0) return;
      event.preventDefault();
      const currentUid = selectedUidRef.current;
      const index = list.findIndex((conv) => conv.uid === currentUid);
      if (event.key === 'ArrowDown') {
        const next = index < 0 ? list[0] : list[Math.min(list.length - 1, index + 1)];
        if (next) setSelectedUid(next.uid);
        return;
      }
      const next = index < 0 ? list[list.length - 1] : list[Math.max(0, index - 1)];
      if (next) setSelectedUid(next.uid);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const insertQuote = useCallback((message: MessageDoc) => {
    const currentConv = activeConvRef.current;
    if (!currentConv) return;
    const uname = currentConv.udoc.uname || `UID ${currentConv.uid}`;
    const body = getMessagePreview(message)
      .split('\n')
      .map((line) => `> ${line}`)
      .join('\n');
    const quote = `> @${uname} 写道：\n${body}\n\n`;
    composerRef.current?.appendQuote(currentConv.uid, quote);
  }, []);

  const copyMessage = useCallback((message: MessageDoc) => {
    void (async () => {
      const text = getMessagePreview(message);
      const ok = await copyTextToClipboard(text);
      if (ok) {
        setMessageError('');
        return;
      }
      console.error('[messages] Copy message failed');
      setMessageError('复制消息失败，请手动选择文本后再试。');
    })();
  }, []);

  const refreshAfterSend = useCallback(async (sentUid: number) => {
    try {
      const fresh = await fetchMessageConversations();
      const merged = mergeConversations(conversationsRef.current, fresh);
      conversationsRef.current = merged;
      setConversations(merged);
      setRefreshError('');
      if (selectedUidRef.current !== sentUid) return;
      stickToBottomRef.current = true;
      setShowJump(false);
      window.requestAnimationFrame(() => {
        if (selectedUidRef.current !== sentUid) return;
        const viewport = viewportRef.current;
        if (!viewport) return;
        viewport.scrollTop = viewport.scrollHeight;
      });
    } catch (error) {
      console.error('[messages] Message refresh after send failed', error);
      setRefreshError(error instanceof Error && error.message ? error.message : '刷新消息失败');
    }
  }, []);

  const confirmDelete = useCallback(async (msg: MessageDoc) => {
    setPendingDelete(null);
    if (!msg._id) return;
    setMessageError('');
    const form = new FormData();
    form.append('operation', 'delete_message');
    form.append('messageId', String(msg._id));
    try {
      const response = await fetchHydroResponse(
        domainPath('/home/messages'),
        {
          method: 'POST',
          body: form,
          credentials: 'include',
          headers: { Accept: 'application/json' },
        },
        '删除消息失败',
      );
      const { messageId } = await readMessageResponse(response, '删除消息失败');
      if (messageId !== msg._id) throw new Error('服务器未确认这条消息已删除。');
      const keepUid = selectedUidRef.current;
      setConversations((current) => {
        const filtered = removeMessageFromConversations(current, String(msg._id), keepUid);
        conversationsRef.current = filtered;
        return filtered;
      });
    } catch (error) {
      setMessageError(error instanceof Error && error.message ? error.message : '删除消息失败');
    }
  }, []);

  const handlePickUser = useCallback(
    (user: { _id: number; uname?: string; avatarUrl?: string }) => {
      if (user._id === selfUid) return;
      setConversations((prev) => {
        if (prev.some((conv) => conv.uid === user._id)) return prev;
        const next = upsertConversation(prev, createPendingConv(user._id, user));
        conversationsRef.current = next;
        return next;
      });
      setSelectedUid(user._id);
    },
    [selfUid],
  );

  const handleTogglePin = useCallback((uid: number) => {
    setPinnedUids(togglePin(uid));
  }, []);

  const handleBack = useCallback(() => {
    setSelectedUid(null);
  }, []);

  const handleLoadEarlier = useCallback(() => {
    const uid = selectedUidRef.current;
    if (uid == null) return;
    setVisibleState((prev) => ({
      uid,
      limit: (prev.uid === uid ? prev.limit : INITIAL_VISIBLE_MESSAGES) + LOAD_MORE_STEP,
    }));
  }, []);

  const jumpToLatest = useCallback(() => {
    stickToBottomRef.current = true;
    setShowJump(false);
    const viewport = viewportRef.current;
    if (viewport) viewport.scrollTop = viewport.scrollHeight;
  }, []);

  const headerAction = useMemo(
    () => <NewConversation domainId={bs.domain.id} selfUid={selfUid} onPick={handlePickUser} />,
    [bs.domain.id, selfUid, handlePickUser],
  );

  const errorText = messageError || readError || refreshError;
  const showList = selectedUid == null;
  const showThread = selectedUid != null;

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border border-line bg-surface">
      {errorText ? (
        <Alert tone="danger" className="shrink-0 rounded-none border-x-0 border-t-0">
          {errorText}
        </Alert>
      ) : null}
      <div className="grid min-h-0 min-w-0 flex-1 grid-cols-1 dual:grid-cols-[minmax(0,20rem)_minmax(0,1fr)]">
        <section className={cn('h-full min-h-0 min-w-0 flex-col overflow-hidden', showThread ? 'hidden dual:flex' : 'flex')}>
          <ConversationList
            conversations={orderedConversations}
            filtered={filteredConversations}
            selectedUid={selectedUid}
            selfUid={selfUid}
            search={search}
            onSearchChange={setSearch}
            unreadOnly={unreadOnly}
            onUnreadOnlyChange={setUnreadOnly}
            pinnedUids={pinnedUids}
            seen={seen}
            locale={bs.locale}
            searchInputRef={searchInputRef}
            onSelect={setSelectedUid}
            onTogglePin={handleTogglePin}
            headerAction={headerAction}
          />
        </section>
        <section className={cn('h-full min-h-0 min-w-0 flex-col overflow-hidden', showList ? 'hidden dual:flex' : 'flex')}>
          <MessageThread
            conv={activeConv}
            visibleMessages={visibleMessages}
            hiddenCount={hiddenCount}
            onLoadEarlier={hiddenCount > 0 ? handleLoadEarlier : undefined}
            selfUid={selfUid}
            locale={bs.locale}
            userDetailUrl={domainPath(bs.urls.userDetail)}
            seen={seen}
            onQuote={insertQuote}
            onAskDelete={setPendingDelete}
            onCopy={copyMessage}
            onBack={isNarrow ? handleBack : undefined}
            stickToBottomRef={stickToBottomRef}
            viewportRef={viewportRef}
            onJumpToLatest={jumpToLatest}
            showJump={showJump}
            unreadAnchorId={unreadAnchorId}
          />
          <ActiveMessageComposer
            composerRef={composerRef}
            selfUid={selfUid}
            activeUid={activeConv ? activeConv.uid : null}
            compact={isNarrow}
            onError={setMessageError}
            onSentSuccess={refreshAfterSend}
          />
        </section>
      </div>

      <Dialog open={!!pendingDelete} onOpenChange={(open) => !open && setPendingDelete(null)}>
        <DialogContent size="sm" onClose={() => setPendingDelete(null)}>
          <DialogHeader>
            <DialogTitle>删除消息</DialogTitle>
            <DialogDescription>此操作无法撤销。该消息将从你和对方的会话中移除。</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={() => setPendingDelete(null)}>
              取消
            </Button>
            <Button type="button" variant="danger" onClick={() => pendingDelete && void confirmDelete(pendingDelete)}>
              删除
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
