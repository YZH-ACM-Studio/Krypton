import { useCallback } from 'react';
import { sendProctorCommandV2, type ProctorCommand, type ProctorCommandRequest } from '@/lib/vigil-api';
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
  flush_logs: '导出日志',
};

export type SendCommandInput = ProctorCommand & { label?: string };

export interface SendCommandOutcome {
  pushed: number;
  /** Only individual sends wait for a client result. */
  result: CommandResultMsg | null;
}

// The card wall shares one dashboard socket with its dialogs.
const listeners = new Set<(msg: CommandResultMsg) => void>();

export function notifyCommandResult(msg: CommandResultMsg): void {
  for (const receive of listeners) receive(msg);
}

async function sendSingle(request: ProctorCommandRequest, machineId: string): Promise<CommandResultMsg> {
  // The client can respond before the POST returns its command ID. Retain
  // only this machine's results for the lifetime of the request.
  const early = new Map<string, CommandResultMsg>();
  let accept = (msg: CommandResultMsg) => { early.set(msg.commandId, msg); };
  const receive = (msg: CommandResultMsg) => {
    if (msg.contestId === request.contestId && msg.machineId === machineId) accept(msg);
  };
  listeners.add(receive);
  try {
    const { command_ids: [commandId], pushed } = await sendProctorCommandV2(request);
    const identity = { type: 'command_result', contestId: request.contestId, commandId, machineId } as const;
    if (!pushed.length) return { ...identity, result: 'client_offline' };

    return early.get(commandId) ?? await new Promise<CommandResultMsg>((resolve) => {
      const timer = setTimeout(() => {
        resolve({ ...identity, result: 'timeout', errorMessage: '客户端在 5 秒内未回执' });
      }, COMMAND_TIMEOUT_MS);
      accept = (msg) => {
        if (msg.commandId !== commandId) return;
        clearTimeout(timer);
        resolve(msg);
      };
    });
  } finally {
    listeners.delete(receive);
  }
}

export function useProctorCommands({ contestId }: { contestId: string }) {
  const sendCommand = useCallback(
    async (input: SendCommandInput): Promise<SendCommandOutcome> => {
      const { label = COMMAND_LABELS[input.command] || input.command, ...body } = input;
      const request = { contestId, ...body };
      const id = toast.loading(`${body.targetMachineId ? '' : '群发'}${label}…`);
      try {
        if (!body.targetMachineId) {
          const { targets, pushed } = await sendProctorCommandV2(request);
          const count = pushed.length;
          const missed = targets.length - count;
          if (!count) {
            toast.error(`${label}未推送`, { id, description: missed ? `${missed} 名学生的客户端均离线` : '当前没有符合条件的学生' });
          } else if (missed) {
            toast.info(`${label}部分推送`, { id, description: `已推送 ${count} 人，未推送 ${missed} 人` });
          } else {
            toast.success(`${label}已推送`, { id, description: `共 ${count} 名学生` });
          }
          return { pushed: count, result: null };
        }

        const result = await sendSingle(request, body.targetMachineId);
        if (result.result === 'ok') {
          toast.success(`${label}已完成`, { id });
        } else if (result.result === 'client_offline') {
          toast.error(`${label}失败`, { id, description: '学生客户端离线' });
        } else if (result.result === 'timeout') {
          toast.error(`${label}超时`, { id, description: result.errorMessage });
        } else {
          toast.error(`${label}失败`, { id, description: result.errorMessage || '客户端返回错误' });
        }
        return { pushed: result.result === 'client_offline' ? 0 : 1, result };
      } catch (error) {
        toast.error(`${label}失败`, { id, description: error instanceof Error ? error.message : '网络错误' });
        throw error;
      }
    },
    [contestId],
  );
  return { sendCommand };
}
