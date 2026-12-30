import { useCallback, useEffect, useRef } from 'react';
import { useBootstrap } from '@/lib/bootstrap';
import { sendProctorCommandV2, VigilOfflineError, type ProctorCommand, type ProctorCommandRequest } from '@/lib/vigil-api';
import type { CommandResultMsg } from '@/hooks/use-vigil-socket';
import { toast } from '@/components/ui/toast';

const COMMAND_TIMEOUT_MS = 5_000;
const COMMAND_LABELS: Record<string, string> = {
  capture_screenshot: '实时截屏',
  lock_screen: '锁屏',
  unlock_screen: '解锁屏幕',
  show_message: '发送消息',
  notify_warning: '发送提醒',
  restart_stream: '重启直播',
};

export type SendCommandInput = ProctorCommand & { label?: string };

export interface SendCommandOutcome {
  pushed: number;
  retryCommandIds?: string[];
  unconfirmed?: boolean;
  /**
   * True when a blocking `show_message` (`warning` / `critical`) was confirmed
   * delivered to the terminal, and the client waits for the student to click
   * acknowledge before emitting its receipt.
   */
  pendingAck?: boolean;
  /** Only individual sends wait for a client result. */
  result: CommandResultMsg | null;
}

const PENDING_ACK_COPY = '已送达终端，等待考生点击确认';

function isBlockingShowMessage(request: Pick<ProctorCommandRequest, 'command' | 'payload'>): boolean {
  if (request.command !== 'show_message') return false;
  const severity = request.payload?.severity;
  return severity === 'warning' || severity === 'critical';
}

// The card wall shares one dashboard socket with its dialogs.
const listeners = new Set<(msg: CommandResultMsg) => void>();

export function notifyCommandResult(msg: CommandResultMsg): void {
  for (const receive of listeners) receive(msg);
}

async function sendSingle(
  request: ProctorCommandRequest,
  machineId: string,
  signal: AbortSignal,
): Promise<{ pushed: number; pendingAck?: boolean; result: CommandResultMsg | null }> {
  // The client can respond before the POST returns its command ID. Retain
  // only this machine's results for the lifetime of the request.
  const early = new Map<string, CommandResultMsg>();
  let accept = (msg: CommandResultMsg) => {
    if (early.has(msg.commandId)) return;
    if (early.size === 64) early.delete(early.keys().next().value!);
    early.set(msg.commandId, msg);
  };
  const receive = (msg: CommandResultMsg) => {
    if (msg.contestId === request.contestId && msg.machineId === machineId
      && (!msg.examSessionId || ('expectedSessionId' in request && msg.examSessionId === request.expectedSessionId))) accept(msg);
  };
  listeners.add(receive);
  let cancelWait: (() => void) | undefined;
  const release = () => {
    listeners.delete(receive);
    cancelWait?.();
  };
  signal.addEventListener('abort', release, { once: true });
  try {
    const { command_ids: [commandId], failed, offline, unknown: uncertain } = await sendProctorCommandV2(request, signal);
    signal.throwIfAborted();
    const identity = { type: 'command_result', contestId: request.contestId, commandId, machineId } as const;
    if (offline.length) return { pushed: 0, result: { ...identity, result: 'client_offline' } };
    if (failed.length) return { pushed: 0, result: { ...identity, result: 'error', errorMessage: '命令投递失败，请查看监考服务日志。' } };

    const blockingModal = !uncertain.length && isBlockingShowMessage(request);
    const settled = early.get(commandId) ?? await new Promise<CommandResultMsg | 'pending_ack'>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (blockingModal) {
          resolve('pending_ack');
        } else {
          resolve({ ...identity, result: 'timeout', errorMessage: '客户端在 5 秒内未回执' });
        }
      }, COMMAND_TIMEOUT_MS);
      cancelWait = () => {
        clearTimeout(timer);
        reject(new DOMException('监考请求已结束', 'AbortError'));
      };
      accept = (msg) => {
        if (msg.commandId !== commandId) return;
        clearTimeout(timer);
        resolve(msg);
      };
    });
    if (settled === 'pending_ack') {
      return { pushed: 1, pendingAck: true, result: null };
    }
    return { pushed: uncertain.length && settled.result === 'timeout' ? 0 : 1, result: settled };
  } finally {
    listeners.delete(receive);
    signal.removeEventListener('abort', release);
  }
}

export function useProctorCommands({
  contestId,
  actor,
}: {
  contestId: string;
  actor?: { uid?: number; displayName?: string };
}) {
  const bs = useBootstrap();
  const actorUid = actor ? actor.uid : (bs.user.id || undefined);
  const actorDisplayName = actor ? actor.displayName : (bs.user.name || undefined);
  const pending = useRef(new Set<AbortController>());
  useEffect(() => {
    const requests = pending.current;
    return () => {
      for (const controller of requests) controller.abort();
      requests.clear();
    };
  }, [contestId]);
  const sendCommand = useCallback(
    async (input: SendCommandInput): Promise<SendCommandOutcome> => {
      const { label = COMMAND_LABELS[input.command] || input.command, ...body } = input;
      const defaultActor = actorUid !== undefined || actorDisplayName !== undefined
        ? {
            ...(actorUid !== undefined ? { uid: actorUid } : {}),
            ...(actorDisplayName !== undefined ? { displayName: actorDisplayName } : {}),
          }
        : undefined;
      const request: ProctorCommandRequest = {
        contestId,
        ...body,
        ...(defaultActor && !body.actor ? { actor: defaultActor } : {}),
      };
      const id = toast.loading(`${body.targetMachineId ? '' : '群发'}${label}…`);
      const controller = new AbortController();
      pending.current.add(controller);
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, 25000);
      try {
        if (!body.targetMachineId) {
          const {
            targets,
            pushed,
            offline,
            failed,
            unknown: uncertain,
            skipped,
            skipped_targets: skippedTargets = [],
            command_ids: commandIds,
          } = await sendProctorCommandV2(request, controller.signal);
          controller.signal.throwIfAborted();
          const count = pushed.length;
          const lockedSkipped = skippedTargets.filter((item) => item.reason === 'target_screen_locked').length;
          const otherSkipped = skippedTargets.length - lockedSkipped;
          const pendingHint = count > 0 && isBlockingShowMessage(request) ? `（${PENDING_ACK_COPY}）` : '';
          if (offline.length || failed.length || uncertain.length || skipped || skippedTargets.length) {
            const missed = new Set([...offline, ...failed]);
            const retryCommandIds = commandIds.filter((_, index) => missed.has(targets[index]));
            const description = `${[
              `已推送 ${count} 人`,
              offline.length && `离线 ${offline.length} 人`,
              failed.length && `投递失败 ${failed.length} 人`,
              uncertain.length && `结果未知 ${uncertain.length} 人`,
              skipped && `会话变更跳过 ${skipped} 人`,
              lockedSkipped && `已锁屏跳过 ${lockedSkipped} 人`,
              otherSkipped && `跳过 ${otherSkipped} 人`,
            ].filter(Boolean).join('，')}${pendingHint}`;
            if (count) toast.info(`${label}部分推送`, { id, description });
            else if (uncertain.length) toast.info(`${label}结果待确认`, { id, description });
            else toast.error(`${label}未推送`, { id, description });
            return { pushed: count, result: null, retryCommandIds, unconfirmed: uncertain.length > 0 };
          }
          if (!count) {
            toast.error(`${label}未推送`, { id, description: '当前没有符合条件的学生' });
          } else {
            toast.success(`${label}已推送`, { id, description: `共 ${count} 名学生${pendingHint}` });
          }
          return { pushed: count, result: null };
        }

        const { pushed, pendingAck, result } = await sendSingle(request, body.targetMachineId, controller.signal);
        controller.signal.throwIfAborted();
        if (pendingAck) {
          toast.info(`${label}已送达终端`, { id, description: PENDING_ACK_COPY });
          return { pushed, pendingAck: true, result: null };
        }
        if (result?.result === 'ok') {
          toast.success(body.command === 'capture_screenshot' ? '截屏已进入本机补传队列' : `${label}已完成`, { id });
        } else if (result?.result === 'client_offline') {
          toast.error(`${label}失败`, { id, description: '学生客户端离线' });
        } else if (result?.result === 'timeout') {
          toast.error(`${label}超时`, { id, description: result.errorMessage });
        } else {
          toast.error(`${label}失败`, { id, description: result?.errorMessage || '客户端返回错误' });
        }
        return { pushed, result };
      } catch (error) {
        if (controller.signal.aborted && !timedOut) {
          toast.dismiss(id);
          return { pushed: 0, result: null, unconfirmed: true };
        }
        if (timedOut || error instanceof SyntaxError || (error instanceof VigilOfflineError && ['network', 'non_json', 'server_5xx'].includes(error.reason))) {
          toast.error(`${label}结果未知`, { id, description: '未收到有效的推送结果，请勿重复发送。请先核对监考记录。' });
          return { pushed: 0, result: null, unconfirmed: true };
        }
        toast.error(`${label}失败`, { id, description: error instanceof Error ? error.message : '网络错误' });
        throw error;
      } finally {
        clearTimeout(timer);
        pending.current.delete(controller);
      }
    },
    [actorDisplayName, actorUid, contestId],
  );
  return { sendCommand };
}
