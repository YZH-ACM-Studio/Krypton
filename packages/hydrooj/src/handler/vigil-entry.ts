import { isRecord } from '@hydrooj/common';
import { randomBytes } from 'node:crypto';
import { type Context, Handler } from 'hydrooj';
import { clientEntryOnVigil } from '../service/vigil-bridge';

function fail(handler: Handler, status: number, reason: string) {
    handler.response.status = status;
    handler.response.body = { status: 'error', reason };
}

function anonymous(handler: Handler) {
    return !handler.session.uid && !handler.session.examSessionId && !handler.session.sessionId;
}

function current(handler: Handler) {
    const value: unknown = handler.session.vigilEntry;
    if (!isRecord(value) || value.hostDomain !== handler.domain._id || typeof value.machineId !== 'string'
        || typeof value.key !== 'string' || typeof value.nonce !== 'string'
        || typeof value.expires !== 'number' || Date.now() >= value.expires) return null;
    return { key: value.key, machineId: value.machineId, nonce: value.nonce, pending: value.pending === true };
}

class EntryPage extends Handler {
    noCheckPermView = true;

    async post() {
        if (!anonymous(this)) return fail(this, 403, 'fresh_profile_required');
        const body: unknown = this.request.body;
        if (!isRecord(body) || Object.keys(body).length !== 2 || typeof body.machineId !== 'string'
            || !body.machineId || body.machineId.length > 128 || typeof body.ticket !== 'string'
            || !/^[a-zA-Z0-9_-]{43}$/.test(body.ticket)) return fail(this, 400, 'invalid_input');
        const result = await clientEntryOnVigil(body.machineId, body.ticket, 'redeem', {});
        if (!('context' in result)) return fail(this, 403, 'reason' in result ? result.reason : 'entry_expired');
        // A fresh anonymous session keeps the entry key out of the bootstrap and URL.
        this.session.recreate = true;
        this.session.uid = 0;
        this.session.vigilEntry = {
            hostDomain: this.domain._id, domainId: result.domainId, machineId: body.machineId, key: result.context,
            nonce: randomBytes(16).toString('hex'), expires: Date.now() + 30 * 60000, pending: result.pending,
        };
        this.response.redirect = this.request.path?.match(/^\/d\/[^/]+\/vigil-entry$/)?.[0] || '/vigil-entry';
    }

    async get() {
        if (!anonymous(this)) return fail(this, 403, 'fresh_profile_required');
        const entry = current(this);
        if (!entry) return fail(this, 403, 'entry_expired');
        this.response.template = 'vigil_entry.html';
        this.response.body = { nonce: entry.nonce, pending: entry.pending };
    }
}

class EntryAction extends Handler {
    noCheckPermView = true;

    async post() {
        if (!anonymous(this)) return fail(this, 403, 'fresh_profile_required');
        const entry = current(this);
        if (!entry) return fail(this, 403, 'entry_expired');
        const body: unknown = this.request.body;
        if (!isRecord(body) || entry.nonce !== body.nonce) return fail(this, 400, 'invalid_input');
        const { action, studentIdInput, realNameInput } = body;
        if (action !== 'login' && action !== 'status' && action !== 'confirm') return fail(this, 400, 'invalid_input');
        const fields: Record<string, string> = {};
        if (action === 'login') {
            if (typeof studentIdInput !== 'string' || typeof realNameInput !== 'string' || !studentIdInput.trim()
                || !realNameInput.trim() || studentIdInput.length > 128 || realNameInput.length > 128) {
                return fail(this, 400, 'invalid_input');
            }
            fields.studentIdInput = studentIdInput.trim();
            fields.realNameInput = realNameInput.trim();
        }
        if (Object.keys(body).length !== 2 + Object.keys(fields).length) return fail(this, 400, 'invalid_input');
        this.response.body = await clientEntryOnVigil(entry.machineId, entry.key, action, fields);
    }
}

export function apply(ctx: Context) {
    ctx.Route('vigil_entry', '/vigil-entry', EntryPage);
    ctx.Route('vigil_entry_action', '/api/vigil-entry/action', EntryAction);
}
