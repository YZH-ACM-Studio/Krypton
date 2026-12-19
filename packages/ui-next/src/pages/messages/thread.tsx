import { memo, useCallback, useEffect, useLayoutEffect, useRef, type JSX, type MutableRefObject, type ReactNode, type Ref } from 'react';
import { ChevronLeft, Copy, Quote, Trash2 } from 'lucide-react';
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/cn';
import { makeInitials, replaceRouteTokens, resolveUiLocale } from '@/lib/format';
import { MessageBody } from './content';
import { objectIdDate } from './parse';
import { isUnseenIncoming } from './seen';
import type { Conv, MessageDoc } from './types';

const MINUTE_MS = 60_000;
const STICK_THRESHOLD_PX = 64;
const MAX_FORMATTER_CACHE_SIZE = 32;

const clockFormatterCache = new Map<string, Intl.DateTimeFormat>();
const dateSeparatorFormatterCache = new Map<string, Intl.DateTimeFormat>();

function setBoundedCacheEntry<K, V>(cache: Map<K, V>, key: K, value: V): void {
  if (cache.size >= MAX_FORMATTER_CACHE_SIZE) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) cache.delete(oldestKey);
  }
  cache.set(key, value);
}

function getClockFormatter(locale: string): Intl.DateTimeFormat {
  const resolved = resolveUiLocale(locale);
  const cached = clockFormatterCache.get(resolved);
  if (cached) return cached;
  const formatter = new Intl.DateTimeFormat(resolved, {
    hour: '2-digit',
    minute: '2-digit',
  });
  setBoundedCacheEntry(clockFormatterCache, resolved, formatter);
  return formatter;
}

function getDateSeparatorFormatter(locale: string): Intl.DateTimeFormat {
  const resolved = resolveUiLocale(locale);
  const cached = dateSeparatorFormatterCache.get(resolved);
  if (cached) return cached;
  const formatter = new Intl.DateTimeFormat(resolved, {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });
  setBoundedCacheEntry(dateSeparatorFormatterCache, resolved, formatter);
  return formatter;
}

function MessageThreadImpl(props: {
  conv: Conv | null;
  visibleMessages?: MessageDoc[];
  hiddenCount?: number;
  onLoadEarlier?: () => void;
  selfUid: number;
  locale: string;
  userDetailUrl: string;
  seen: Set<string>;
  onQuote: (m: MessageDoc) => void;
  onAskDelete: (m: MessageDoc) => void;
  onCopy: (m: MessageDoc) => void;
  onBack?: () => void;
  stickToBottomRef: MutableRefObject<boolean>;
  viewportRef: Ref<HTMLDivElement>;
  onJumpToLatest: () => void;
  showJump: boolean;
  unreadAnchorId?: string | null;
}): JSX.Element {
  const {
    conv,
    visibleMessages,
    hiddenCount = 0,
    onLoadEarlier,
    selfUid,
    locale,
    userDetailUrl,
    seen,
    onQuote,
    onAskDelete,
    onCopy,
    onBack,
    stickToBottomRef,
    viewportRef,
    onJumpToLatest,
    showJump,
    unreadAnchorId = null,
  } = props;

  const detachViewportRef = useRef<(() => void) | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const prependAnchorRef = useRef<{ scrollHeight: number; scrollTop: number } | null>(null);

  const displayedMessages = conv ? (visibleMessages ?? conv.messages) : [];

  useLayoutEffect(() => {
    const viewport = scrollRef.current;
    if (!viewport || !conv) return;
    prependAnchorRef.current = null;
    stickToBottomRef.current = true;
    const keepLatestVisible = () => {
      if (stickToBottomRef.current) viewport.scrollTop = viewport.scrollHeight;
    };
    keepLatestVisible();
    const observer = new ResizeObserver(keepLatestVisible);
    observer.observe(viewport);
    if (contentRef.current) observer.observe(contentRef.current);
    return () => observer.disconnect();
  }, [conv?.uid, stickToBottomRef]);

  useLayoutEffect(() => {
    const anchor = prependAnchorRef.current;
    const viewport = scrollRef.current;
    if (!anchor || !viewport) return;
    prependAnchorRef.current = null;
    const delta = viewport.scrollHeight - anchor.scrollHeight;
    viewport.scrollTop = anchor.scrollTop + Math.max(0, delta);
  }, [displayedMessages.length]);

  useEffect(
    () => () => {
      detachViewportRef.current?.();
      detachViewportRef.current = null;
    },
    [],
  );

  const setViewportRef = useCallback(
    (node: HTMLDivElement | null) => {
      detachViewportRef.current?.();
      detachViewportRef.current = null;
      assignRef(viewportRef, node);
      scrollRef.current = node;
      if (!node) return;
      const syncStick = () => {
        stickToBottomRef.current = node.scrollHeight - node.scrollTop - node.clientHeight <= STICK_THRESHOLD_PX;
      };
      node.addEventListener('scroll', syncStick, { passive: true });
      detachViewportRef.current = () => node.removeEventListener('scroll', syncStick);
    },
    [stickToBottomRef, viewportRef],
  );

  const handleLoadEarlier = useCallback(() => {
    if (!onLoadEarlier) return;
    const viewport = scrollRef.current;
    if (viewport) {
      prependAnchorRef.current = { scrollHeight: viewport.scrollHeight, scrollTop: viewport.scrollTop };
    }
    stickToBottomRef.current = false;
    onLoadEarlier();
  }, [onLoadEarlier, stickToBottomRef]);

  if (!conv) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center">
        <p className="text-sm text-fg-muted">选择一个会话</p>
      </div>
    );
  }

  const displayName = conv.udoc.uname || `UID ${conv.uid}`;
  const profileHref = resolveProfileHref(userDetailUrl, conv.uid);
  const firstUnreadIndex = unreadAnchorId
    ? displayedMessages.findIndex((message) => String(message._id) === unreadAnchorId)
    : displayedMessages.findIndex((message) => isUnseenIncoming(message, selfUid, seen));

  const now = new Date();
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  const clockFormatter = getClockFormatter(locale);
  const dateSeparatorFormatter = getDateSeparatorFormatter(locale);

  let prevTime: Date | null = null;
  const rows: ReactNode[] = [];
  for (let index = 0; index < displayedMessages.length; index += 1) {
    const message = displayedMessages[index];
    const fromMe = message.from === selfUid;
    const time = objectIdDate(message._id);
    const showDate = Boolean(time && (!prevTime || !sameCalendarDay(time, prevTime)));
    const showTime = !prevTime || Boolean(time && prevTime && Math.abs(time.getTime() - prevTime.getTime()) > MINUTE_MS);
    const dateLabel = showDate && time ? formatDateSeparator(time, now, yesterday, dateSeparatorFormatter) : null;
    const timeLabel = showTime && time ? clockFormatter.format(time) : null;
    prevTime = time;
    rows.push(
      <MessageItem
        key={String(message._id) || index}
        message={message}
        fromMe={fromMe}
        dateLabel={dateLabel}
        timeLabel={timeLabel}
        showUnreadDivider={index === firstUnreadIndex}
        onQuote={onQuote}
        onCopy={onCopy}
        onAskDelete={onAskDelete}
      />,
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          {onBack ? (
            <Button type="button" variant="ghost" size="sm" name="返回" onClick={onBack} className="shrink-0">
              <ChevronLeft aria-hidden="true" />
              返回
            </Button>
          ) : null}
          <Avatar className="size-8 shrink-0">
            {conv.udoc.avatarUrl ? <AvatarImage src={String(conv.udoc.avatarUrl)} alt={displayName} /> : null}
            <AvatarFallback className="text-2xs">{makeInitials(displayName)}</AvatarFallback>
          </Avatar>
          <div className="min-w-0">
            <p className="truncate text-sm font-medium">{displayName}</p>
            <p className="text-2xs text-fg-subtle tabular">{conv.messages.length} 条消息</p>
          </div>
        </div>
        <a
          href={profileHref}
          className="shrink-0 rounded-sm text-xs text-brand-fg hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        >
          资料
        </a>
      </div>

      <div className="relative flex min-h-0 flex-1 flex-col">
        <div ref={setViewportRef} aria-label="消息内容" className="min-h-0 flex-1 overflow-y-auto p-4">
          <div ref={contentRef} className="space-y-2">
            {hiddenCount > 0 && onLoadEarlier ? (
              <div className="flex justify-center pb-2">
                <Button type="button" variant="secondary" size="sm" onClick={handleLoadEarlier}>
                  {`加载更早消息（剩余 ${hiddenCount} 条）`}
                </Button>
              </div>
            ) : null}
            {rows}
          </div>
        </div>
        {showJump ? (
          <div className="pointer-events-none absolute inset-x-0 bottom-3 z-10 flex justify-center">
            <Button type="button" size="sm" variant="secondary" className="pointer-events-auto" onClick={onJumpToLatest}>
              有新消息
            </Button>
          </div>
        ) : null}
      </div>
    </div>
  );
}

export const MessageThread = memo(MessageThreadImpl);

function MessageItemImpl(props: {
  message: MessageDoc;
  fromMe: boolean;
  dateLabel: string | null;
  timeLabel: string | null;
  showUnreadDivider: boolean;
  onQuote: (m: MessageDoc) => void;
  onCopy: (m: MessageDoc) => void;
  onAskDelete: (m: MessageDoc) => void;
}): JSX.Element {
  const { message, fromMe, dateLabel, timeLabel, showUnreadDivider, onQuote, onCopy, onAskDelete } = props;
  return (
    <div className="space-y-1">
      {dateLabel ? <p className="my-2 text-center text-2xs text-fg-subtle">{dateLabel}</p> : null}
      {showUnreadDivider ? (
        <div className="my-2 flex items-center gap-2">
          <span className="h-px flex-1 bg-line" />
          <span className="text-2xs font-medium text-brand-fg">未读消息</span>
          <span className="h-px flex-1 bg-line" />
        </div>
      ) : null}
      {timeLabel ? <p className="my-1 text-center text-2xs text-fg-subtle tabular">{timeLabel}</p> : null}
      <div
        className={cn(
          'group flex min-w-0 flex-col gap-1.5',
          fromMe ? 'items-end' : 'items-start',
          fromMe ? 'dual:flex-row-reverse' : 'dual:flex-row',
          'dual:items-center',
        )}
      >
        <div
          className={cn(
            'max-w-full min-w-0 break-words rounded-lg px-3 py-2 text-sm',
            fromMe ? 'rounded-br-md bg-brand text-on-brand' : 'rounded-bl-md bg-surface-sunken text-fg',
            'dual:max-w-[75%]',
          )}
        >
          <MessageBody message={message} fromMe={fromMe} />
        </div>
        <MessageActions message={message} fromMe={fromMe} onQuote={onQuote} onCopy={onCopy} onAskDelete={onAskDelete} />
      </div>
    </div>
  );
}

const MessageItem = memo(MessageItemImpl);

function MessageActions(props: {
  message: MessageDoc;
  fromMe: boolean;
  onQuote: (m: MessageDoc) => void;
  onCopy: (m: MessageDoc) => void;
  onAskDelete: (m: MessageDoc) => void;
}): JSX.Element {
  const { message, fromMe, onQuote, onCopy, onAskDelete } = props;
  return (
    <div
      className={cn(
        'flex shrink-0 flex-row gap-0.5 opacity-100',
        'dual:flex-col',
        'dual:opacity-0',
        'dual:group-hover:opacity-100',
        'dual:group-focus-within:opacity-100',
        '[@media(hover:none)]:opacity-100',
      )}
    >
      <ThreadIconButton title="引用" onClick={() => onQuote(message)}>
        <Quote aria-hidden="true" />
      </ThreadIconButton>
      <ThreadIconButton title="复制" onClick={() => onCopy(message)}>
        <Copy aria-hidden="true" />
      </ThreadIconButton>
      {fromMe ? (
        <ThreadIconButton title="删除" destructive onClick={() => onAskDelete(message)}>
          <Trash2 aria-hidden="true" />
        </ThreadIconButton>
      ) : null}
    </div>
  );
}

function ThreadIconButton(props: {
  title: string;
  onClick: () => void;
  destructive?: boolean;
  children: ReactNode;
}): JSX.Element {
  const { title, onClick, destructive, children } = props;
  return (
    <Button type="button" variant={destructive ? 'danger-soft' : 'ghost'} size="sm" iconOnly title={title} aria-label={title} onClick={onClick}>
      {children}
    </Button>
  );
}

function assignRef<T>(ref: Ref<T> | undefined, value: T | null): void {
  if (!ref) return;
  if (typeof ref === 'function') {
    ref(value);
    return;
  }
  ref.current = value;
}

function resolveProfileHref(userDetailUrl: string, uid: number): string {
  if (userDetailUrl.includes('__UID__')) {
    return replaceRouteTokens(userDetailUrl, { UID: uid });
  }
  return userDetailUrl;
}

function sameCalendarDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

function formatDateSeparator(date: Date, now: Date, yesterday: Date, formatter: Intl.DateTimeFormat): string {
  if (sameCalendarDay(date, now)) return '今天';
  if (sameCalendarDay(date, yesterday)) return '昨天';
  return formatter.format(date);
}
