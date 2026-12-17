import { Context } from '../context';
import { localizedErrorText, ForbiddenError } from '../error';
import SystemModel from '../model/system';
import TokenModel from '../model/token';
import UserModel from '../model/user';
import { ConnectionHandler } from '../service/server';
import { Logger } from '../utils';

const logger = new Logger('connection');

export class WebsocketEventsConnectionManagerHandler extends ConnectionHandler {
    noCheckPermView = true;
    category = '#gateway';
    private id = Math.random().toString(16).substring(2);
    private privileged = false;
    private disposed = false;
    private channels: Set<string> = new Set();
    private disposables: Map<string, () => void> = new Map();

    async prepare() {
        const secret = SystemModel.get('websocket.secret');
        const token = this.request.headers['x-hydro-websocket-gateway'];
        if (token) {
            if (!secret || token !== secret) throw new ForbiddenError(localizedErrorText`Invalid token`);
            logger.info('Gateway websocket connection from %s, id=%s', this.request.ip, this.id);
            this.privileged = true;
        }
        await this.ctx.parallel('subscription/init', this, this.privileged);
    }

    async accept(channel: string) {
        if (this.disposed || this.channels.has(channel)) return;
        this.channels.add(channel);
        const d: (() => void)[] = [];
        let disposedHere = false;
        const disposeOne = (dispose: () => void) => {
            try {
                dispose();
            } catch (e) {
                logger.error('Error disposing channel %s: %s', channel, e);
            }
        };
        const disposeAll = () => {
            if (disposedHere) return;
            disposedHere = true;
            for (const dispose of d.splice(0)) disposeOne(dispose);
        };
        this.disposables.set(channel, disposeAll);
        try {
            await this.ctx.parallel('subscription/enable', channel, this, this.privileged, (disposable) => {
                if (disposedHere || this.disposed || !this.channels.has(channel) || this.disposables.get(channel) !== disposeAll) {
                    disposeOne(disposable);
                    return;
                }
                d.push(disposable);
            });
        } catch (err) {
            if (this.disposables.get(channel) === disposeAll) {
                this.disposables.delete(channel);
                this.channels.delete(channel);
            }
            disposeAll();
            throw err;
        }
        if (this.disposed || !this.channels.has(channel) || this.disposables.get(channel) !== disposeAll) {
            if (this.disposables.get(channel) === disposeAll) this.disposables.delete(channel);
            disposeAll();
        }
    }

    async message(payload: any) {
        if (this.disposed || !payload || typeof payload !== 'object') return;
        try {
            if (['resume', 'subscribe'].includes(payload.operation)) await this.subscribe(payload);
            if (payload.operation === 'unsubscribe') await this.unsubscribe(payload);
        } catch (e) {
            logger.error('Failed to process message %o: %o', payload, e);
        }
    }

    async unsubscribe(payload: any) {
        const channels = Array.isArray(payload?.channels) ? payload.channels : [];
        for (const channel of channels) {
            if (typeof channel !== 'string') continue;
            try {
                if (!this.channels.has(channel)) continue;
                this.channels.delete(channel);
                const dispose = this.disposables.get(channel);
                this.disposables.delete(channel);
                dispose?.();
            } catch (e) {
                logger.error('Error unsubscribing from channel %s: %s', channel, e);
            }
        }
    }

    async subscribe(payload: any) {
        const accept = [];
        const reject = [];
        // credential must be a plain string so MongoDB query operators cannot be injected.
        const session =
            typeof payload.credential === 'string' && payload.credential
                ? await TokenModel.get(payload.credential, TokenModel.TYPE_SESSION)
                : null;
        if (this.disposed) return;
        const op = payload.operation || '';
        if (op === 'resume' && !this.privileged) {
            this.send({ operation: 'resume_failed' });
            return;
        }
        const user = op === 'resume' ? null : await UserModel.getById('system', session?.uid || 0);
        if (this.disposed) return;
        const channels = Array.isArray(payload.channels) ? payload.channels : [];
        for (const channel of channels) {
            if (this.disposed) return;
            if (typeof channel !== 'string') {
                reject.push(channel);
                continue;
            }
            try {
                const result =
                    op === 'resume'
                        ? { ok: true, channel }
                        : await this.ctx.bail('subscription/subscribe', channel, user, this.privileged ? payload.metadata || {} : {});
                if (this.disposed) return;
                if (result?.ok) {
                    await this.accept(result.channel);
                    if (this.disposed) return;
                    accept.push(result.channel);
                } else reject.push(channel);
            } catch (e) {
                logger.error('Error subscribing to channel %s for user %s: %s', channel, user?._id, e);
                reject.push(channel);
            }
        }
        if (op !== 'resume' && !this.disposed) {
            this.send({
                operation: 'verify',
                accept,
                reject,
                request_id: payload.request_id,
                subscription_id: payload.subscription_id,
            });
        }
    }

    async cleanup() {
        this.disposed = true;
        const entries = [...this.disposables.entries()];
        this.disposables.clear();
        this.channels.clear();
        for (const [channel, dispose] of entries) {
            try {
                dispose();
            } catch (e) {
                logger.error('Error cleaning up channel %s: %s', channel, e);
            }
        }
        if (this.privileged) {
            logger.info('Gateway websocket disconnected from %s, id=%s', this.request.ip, this.id);
        }
    }
}

export function apply(ctx: Context) {
    ctx.Connection('websocket_gateway', '/websocket', WebsocketEventsConnectionManagerHandler);
}
