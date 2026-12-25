/**
 * @hydrooj/krypton-permits — per-problem permit/verifier role + contest
 * verifier cascade + lockHidden ("don't auto-publish at contest end") flag.
 *
 * Loaded as a built-in addon. See packages/hydrooj/src/loader.ts:BUILTIN_ADDONS
 * or /root/.hydro/addon.json on production.
 *
 * Surface:
 *   - Routes: /p/:pid/permits (POST), /contest/:tid/verifiers (POST),
 *             /tasks/verify (GET)
 *   - Hooks:  problem/edit, problem/delete, contest/before-edit, contest/edit
 *   - Model:  exposed on `global.Hydro.model.permits` and via the
 *             `permitsModel` named export so other plugins (UI, contest
 *             page) can read permits without re-implementing queries.
 *
 * Note: this plugin patches hydro core in two places — `ProblemModel.canViewBy`
 * and the `unhide` schedule worker in handler/contest.ts — to honor the
 * permits table and `lockHidden` flag. Those patches live in
 * `packages/hydrooj/src/...` rather than here because they're tight
 * call-site changes.
 */
import { Logger } from '@hydrooj/utils';
import { type Context, PERM, PRIV } from 'hydrooj';
import { registerCommands } from './src/cli';
import { ensureIndexes } from './src/db';
import { applyHandlers } from './src/handler';
import { attachHooks } from './src/hooks';
import { migrationScripts } from './src/migration';
import { permitsModel, publicPermitsModel } from './src/model';
import {
    preloadProblemAcl,
    resetProblemAcl,
    shouldSkipManagedContainerPreload,
    shouldSkipProblemAclPreload,
} from './src/preload';
import { ensureLegacyOwnedProblemIndex, runWithAclPreloadContext } from './src/repository';

export * from './src/contributions';
export { aclMutationFencesColl, contributionsColl, permitsColl, permitSourcesColl } from './src/db';
export { permitsModel } from './src/model';
export * from './src/types';

const logger = new Logger('krypton-permits');

export async function apply(ctx: Context) {
    // Index drift is an authorization-integrity failure. Do not register a
    // partially functional plugin or let Cordis mark startup successful.
    await ensureIndexes();
    await ensureLegacyOwnedProblemIndex();

    if (global.Hydro?.model) (global.Hydro.model as any).permits = publicPermitsModel;

    applyHandlers(ctx);
    attachHooks(ctx);
    registerCommands(ctx);

    ctx.inject(['migration'], (c) => {
        c.migration.registerChannel('permits', migrationScripts);
    });

    // Load one coherent request-scoped ACL snapshot. Core access helpers only
    // trust these sets when `_problemAclLoaded === true`.
    ctx.on('handler/create/http', async (h) => {
        const user = h.user as any;
        if (shouldSkipProblemAclPreload(h.request?.path)) {
            resetProblemAcl(user);
            return;
        }
        const domainId = h.domain?._id;
        const skipLegacyOwnedCheck =
            (typeof user?.hasPriv === 'function' && user.hasPriv(PRIV.PRIV_EDIT_SYSTEM)) ||
            (typeof user?.hasPerm === 'function' && user.hasPerm(PERM.PERM_CREATE_PROBLEM));
        await preloadProblemAcl(
            user,
            domainId,
            (loadedDomainId, uid) =>
                runWithAclPreloadContext({ domainId: loadedDomainId, uid, skipLegacyOwnedCheck }, () =>
                    permitsModel.loadAclForUser(loadedDomainId, uid),
                ),
            async (loadedDomainId, uid) => {
                const pidNamespaces = (global.Hydro?.model as any)?.pidNamespaces;
                if (typeof pidNamespaces?.loadAclForUser !== 'function') {
                    throw new TypeError('pidNamespaces.loadAclForUser is unavailable');
                }
                return pidNamespaces.loadAclForUser(loadedDomainId, uid);
            },
            (error) => logger.error('ACL preload failed domain=%s uid=%d error=%s', domainId, user?._id || 0, error),
            async (loadedDomainId, uid) => {
                const problem = (global.Hydro?.model as any)?.problem;
                if (typeof problem?.loadManagedContainerPids !== 'function') {
                    throw new TypeError('problem.loadManagedContainerPids is unavailable');
                }
                if (user._id !== uid) {
                    throw new TypeError('managed container ACL preload uid mismatch');
                }
                return problem.loadManagedContainerPids(user, loadedDomainId);
            },
            {
                includeManagedContainers: !shouldSkipManagedContainerPreload(h.request?.path),
                loadShareGrantPids: async (loadedDomainId, uid) => {
                    const shareGrants = (global.Hydro?.model as any)?.problemShareGrant;
                    if (typeof shareGrants?.loadActiveGrantedPidsForUser !== 'function') {
                        throw new TypeError('problemShareGrant.loadActiveGrantedPidsForUser is unavailable');
                    }
                    return shareGrants.loadActiveGrantedPidsForUser(loadedDomainId, uid);
                },
            },
        );
    });
}
