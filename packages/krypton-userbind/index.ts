/**
 * @hydrooj/krypton-userbind — student-id binding module
 *
 * Replaces the legacy dev/CAUCOJUserBind plugin. Multi-domain aware,
 * with three binding paths and ExamSession lookup support for Vigil.
 *
 * Loaded as a built-in addon — see packages/hydrooj/src/loader.ts.
 */
// Side-effect imports: register binding-path methods + export/import methods on userBindModel.
import { Context, registerStudentDirectory, SettingModel } from 'hydrooj';
import { applyHandlers } from './src/handler';
import { applyTeacherAdminHandlers } from './src/teacher-admin';
import { applyTeacherGroupHandlers } from './src/teacher-handler';
import { applyLegacyRedirects } from './src/legacy-redirects';
import { ensureIndexes, userBindModel } from './src/model';
import { migrationScripts } from './src/migration';
import { clearAdminRecipientsCache, sweepPendingBindingNotifications } from './src/binding-notification';
import { applyClassSigninAdminHandlers } from './src/classsignin/admin-handler';
import { startClassSigninScheduler } from './src/classsignin/scheduler';
import { CLASSSIGNIN_DEFAULT_CONFIG, CLASSSIGNIN_SETTING_KEYS } from './src/classsignin/store';
// Side-effect imports: register binding-path methods + export/import methods on userBindModel.
import './src/binding';
import './src/migrate-domain';

const Setting = SettingModel.Setting;

export * from './src/exam-roster-source';
export { userBindModel } from './src/model';
export * from './src/types';

export function apply(ctx: Context) {
    // Expose the model on `global.Hydro.model.userbind` so cross-plugin
    // consumers (krypton-vigilguard scope checks, hydrooj record/domain
    // handlers showing the admin-only 学号/姓名 column) can reach it via
    // the same dot path other models use (`Hydro.model.user`, etc.).
    //
    // The hydrooj addon loader does NOT do this automatically — see
    // packages/hydrooj/src/init.ts (no Proxy on `model`) — so each plugin
    // that wants to be addressable this way must assign it explicitly.
    if ((global as any).Hydro?.model) (global as any).Hydro.model.userbind = userBindModel;
    // hydrooj core reads the roster only through this registered StudentDirectory.
    registerStudentDirectory(userBindModel);

    ctx.inject(['setting'], (c) => {
        const flagHidden = SettingModel.FLAG_HIDDEN ?? 1;
        c.setting.SystemSetting(
            Setting(
                'setting_userbind',
                'userbind.forceBind',
                true,
                'boolean',
                'userbind.forceBind',
                'Require default-role students to bind a student record before using the site',
            ),
            Setting(
                'setting_userbind',
                CLASSSIGNIN_SETTING_KEYS.mode,
                CLASSSIGNIN_DEFAULT_CONFIG.mode,
                { disabled: 'disabled', shadow: 'shadow', enabled: 'enabled' },
                'userbind.classsignin.mode',
                'ClassSignin integration sync mode (disabled | shadow | enabled)',
                flagHidden,
            ),
            Setting(
                'setting_userbind',
                CLASSSIGNIN_SETTING_KEYS.pushEnabled,
                CLASSSIGNIN_DEFAULT_CONFIG.pushEnabled,
                'boolean',
                'userbind.classsignin.pushEnabled',
                'Enable pushing local OJ user groups back to ClassSignin',
                flagHidden,
            ),
            Setting(
                'setting_userbind',
                CLASSSIGNIN_SETTING_KEYS.baseUrl,
                CLASSSIGNIN_DEFAULT_CONFIG.baseUrl,
                'text',
                'userbind.classsignin.baseUrl',
                'ClassSignin server base URL',
                flagHidden,
            ),
            Setting(
                'setting_userbind',
                CLASSSIGNIN_SETTING_KEYS.pullToken,
                CLASSSIGNIN_DEFAULT_CONFIG.pullToken,
                'text',
                'userbind.classsignin.pullToken',
                'ClassSignin integration pull bearer token',
                flagHidden | SettingModel.FLAG_SECRET,
            ),
            Setting(
                'setting_userbind',
                CLASSSIGNIN_SETTING_KEYS.pushToken,
                CLASSSIGNIN_DEFAULT_CONFIG.pushToken,
                'text',
                'userbind.classsignin.pushToken',
                'ClassSignin integration push bearer token',
                flagHidden | SettingModel.FLAG_SECRET,
            ),
            Setting(
                'setting_userbind',
                CLASSSIGNIN_SETTING_KEYS.sourceInstanceId,
                CLASSSIGNIN_DEFAULT_CONFIG.sourceInstanceId,
                'text',
                'userbind.classsignin.sourceInstanceId',
                'Expected ClassSignin sourceInstanceId UUID',
                flagHidden,
            ),
            Setting(
                'setting_userbind',
                CLASSSIGNIN_SETTING_KEYS.epoch,
                CLASSSIGNIN_DEFAULT_CONFIG.epoch,
                'text',
                'userbind.classsignin.epoch',
                'Expected ClassSignin epoch UUID',
                flagHidden,
            ),
            Setting(
                'setting_userbind',
                CLASSSIGNIN_SETTING_KEYS.tlsSpkiSha256,
                CLASSSIGNIN_DEFAULT_CONFIG.tlsSpkiSha256,
                'text',
                'userbind.classsignin.tlsSpkiSha256',
                'Optional expected TLS SPKI SHA-256 fingerprint for ClassSignin',
                flagHidden,
            ),
            Setting(
                'setting_userbind',
                CLASSSIGNIN_SETTING_KEYS.pollIntervalSeconds,
                CLASSSIGNIN_DEFAULT_CONFIG.pollIntervalSeconds,
                'number',
                'userbind.classsignin.pollIntervalSeconds',
                'ClassSignin background sync poll interval in seconds',
                flagHidden,
            ),
        );
        // Addon SystemSetting runs after SystemModel.init, so seed cache when Mongo has no override.
        const system = global.Hydro.model.system;
        if (!system.cache) {
            throw new Error('Hydro.model.system.cache is missing; cannot apply userbind.forceBind default');
        }
        const current = system.get('userbind.forceBind');
        if (current === undefined || current === null || current === '') {
            system.cache['userbind.forceBind'] = true;
        }
        const classsigninDefaults: Record<string, unknown> = {
            [CLASSSIGNIN_SETTING_KEYS.mode]: CLASSSIGNIN_DEFAULT_CONFIG.mode,
            [CLASSSIGNIN_SETTING_KEYS.pushEnabled]: CLASSSIGNIN_DEFAULT_CONFIG.pushEnabled,
            [CLASSSIGNIN_SETTING_KEYS.baseUrl]: CLASSSIGNIN_DEFAULT_CONFIG.baseUrl,
            [CLASSSIGNIN_SETTING_KEYS.pullToken]: CLASSSIGNIN_DEFAULT_CONFIG.pullToken,
            [CLASSSIGNIN_SETTING_KEYS.pushToken]: CLASSSIGNIN_DEFAULT_CONFIG.pushToken,
            [CLASSSIGNIN_SETTING_KEYS.sourceInstanceId]: CLASSSIGNIN_DEFAULT_CONFIG.sourceInstanceId,
            [CLASSSIGNIN_SETTING_KEYS.epoch]: CLASSSIGNIN_DEFAULT_CONFIG.epoch,
            [CLASSSIGNIN_SETTING_KEYS.tlsSpkiSha256]: CLASSSIGNIN_DEFAULT_CONFIG.tlsSpkiSha256,
            [CLASSSIGNIN_SETTING_KEYS.pollIntervalSeconds]: CLASSSIGNIN_DEFAULT_CONFIG.pollIntervalSeconds,
        };
        for (const [key, defaultValue] of Object.entries(classsigninDefaults)) {
            const existing = system.get(key);
            if (existing === undefined || existing === null) {
                system.cache[key] = defaultValue;
            }
        }
    });

    // Register routes directly — `ctx.Route` is available on the apply context
    // (same pattern as packages/blog/index.ts).
    applyHandlers(ctx);
    applyTeacherGroupHandlers(ctx);
    applyTeacherAdminHandlers(ctx);
    applyLegacyRedirects(ctx);
    applyClassSigninAdminHandlers(ctx);

    // Ensure collection indexes asynchronously; errors logged but non-fatal.
    ensureIndexes().catch((e) => {
        console.error('[krypton-userbind] ensureIndexes failed:', e);
    });

    ctx.on('user/delcache', () => {
        clearAdminRecipientsCache?.();
    });

    ctx.on('domain/delete', async (domainId: string) => {
        if (typeof domainId !== 'string' || !domainId) return;
        // Lazy require keeps ./src/db out of top-level addon bootstrap when tests stub hydrooj without db.
        const dbMod = require('./src/db') as typeof import('./src/db');
        const collections = [
            dbMod.schoolsColl,
            dbMod.userGroupsColl,
            dbMod.studentsColl,
            dbMod.bindTokensColl,
            dbMod.bindingRequestsColl,
            dbMod.classSigninSchoolMappingsColl,
            dbMod.classSigninSyncStateColl,
            dbMod.classSigninMirrorsColl,
            dbMod.classSigninConflictsColl,
            dbMod.classSigninPushTombstonesColl,
        ];
        const results = await Promise.allSettled([
            ...collections.map((coll) => Promise.resolve().then(() => coll.deleteMany({ domainId }))),
            Promise.resolve().then(() => clearAdminRecipientsCache?.()),
        ]);
        const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
        if (failures.length === 1) throw failures[0].reason;
        if (failures.length > 1) {
            throw new AggregateError(
                failures.map((failure) => failure.reason),
                `Multiple cleanup operations failed for domain ${domainId}`,
            );
        }
    });

    if (!process.env.HYDRO_CLI) {
        let sweeping = false;
        const sweepNotifications = () => {
            if (sweeping) return;
            sweeping = true;
            void sweepPendingBindingNotifications()
                .catch((error) => {
                    console.error('[krypton-userbind] binding notification sweep failed:', error);
                })
                .finally(() => {
                    sweeping = false;
                });
        };
        ctx.on('app/started', sweepNotifications);
        ctx.effect(() => ctx.setInterval(sweepNotifications, 60_000));
        startClassSigninScheduler(ctx);
    }

    // Register migration channel — independent version number from hydrooj core.
    ctx.inject(['migration'], (c) => {
        c.migration.registerChannel('userbind', migrationScripts);
    });
}
