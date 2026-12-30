import type { Context, Tdoc } from 'hydrooj';
import { ContestNotFoundError, Handler, ObjectId, OplogModel, param, PRIV, Types } from 'hydrooj';
import * as contest from 'hydrooj/src/model/contest';
import { syncContestMirror } from './contest-sync';

class ClientRequiredNoticeHandler extends Handler {
    noCheckPermView = true;

    @param('tid', Types.ObjectId, true)
    async get(domainId: string, tid?: ObjectId) {
        let tdoc: Tdoc | null = null;
        if (tid) {
            try {
                tdoc = await contest.get(domainId, tid);
            } catch (error) {
                if (!(error instanceof ContestNotFoundError)) throw error;
            }
        }
        if (tdoc) contest.requirePublishedForStudent(tdoc, false);
        let window = tdoc ? contest.effectiveLockoutWindow(tdoc) : null;
        if (tdoc && this.user?._id > 0) {
            const { resolveStudentLockoutWindowForContest } = require('./lockout') as typeof import('./lockout');
            window = await resolveStudentLockoutWindowForContest(domainId, tdoc, this.user._id);
        } else if (tdoc && window) {
            const { readBrowserLockoutNotice } = require('./lockout') as typeof import('./lockout');
            const carried = readBrowserLockoutNotice(this.session, domainId, tdoc.docId.toHexString());
            if (carried) {
                window = { blockStart: window.blockStart, blockEnd: carried.blockEnd };
            }
        }
        if (this.session && typeof this.session === 'object') {
            const raw = (this.session as { vigilLockoutNotice?: unknown }).vigilLockoutNotice;
            if (raw !== undefined && raw !== null) {
                const candidate = (typeof raw === 'object' && !Array.isArray(raw))
                    ? raw as { domainId?: unknown; contestId?: unknown; blockEnd?: unknown }
                    : null;
                const expiredOrInvalid = !candidate
                    || typeof candidate.blockEnd !== 'number'
                    || !Number.isFinite(candidate.blockEnd)
                    || candidate.blockEnd <= Date.now();
                const matchesContest = Boolean(
                    tdoc
                    && candidate
                    && candidate.contestId === tdoc.docId.toHexString()
                    && (candidate.domainId === undefined || candidate.domainId === domainId),
                );
                if (expiredOrInvalid || matchesContest) {
                    (this.session as { vigilLockoutNotice?: unknown }).vigilLockoutNotice = null;
                }
            }
        }
        this.response.body = {
            title: tdoc?.title || null,
            blockStart: window?.blockStart || null,
            blockEnd: window?.blockEnd || null,
            entryMode: tdoc?.entryMode || null,
            page_name: 'client_required_notice',
        };
        this.response.template = 'client_required_notice.html';
    }
}

class VigilGuardResyncContestHandler extends Handler {
    async prepare() {
        this.checkPriv(PRIV.PRIV_EDIT_SYSTEM);
    }

    @param('tid', Types.ObjectId)
    async post(domainId: string, tid: ObjectId) {
        const tdoc = await contest.get(domainId, tid);
        const audit = { tid: tid.toString(), domainId, vigilEnabled: !!tdoc.vigilEnabled };
        try {
            await syncContestMirror(domainId, tid, tdoc);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            await OplogModel.log(this, 'vigilguard.resync_fail', { ...audit, error: message });
            this.response.status = 502;
            this.response.body = { ok: false, error: message };
            return;
        }
        await OplogModel.log(this, 'vigilguard.resync', audit);
        this.response.body = { ok: true, vigilEnabled: audit.vigilEnabled };
    }
}

export function applyHandlers(ctx: Context) {
    ctx.Route('client_required_notice', '/client-required-notice', ClientRequiredNoticeHandler);
    ctx.Route('vigilguard_resync', '/api/admin/vigilguard/resync/:tid', VigilGuardResyncContestHandler, PRIV.PRIV_EDIT_SYSTEM);
}
