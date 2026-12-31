/**
 * @hydrooj/krypton-userbind — student-id binding module
 *
 * Replaces the legacy dev/CAUCOJUserBind plugin. Multi-domain aware,
 * with three binding paths and ExamSession lookup support for Vigil.
 *
 * Loaded as a built-in addon — see packages/hydrooj/src/loader.ts.
 */
// Side-effect imports: register binding-path methods + export/import methods on userBindModel.
import type { ObjectId } from 'mongodb';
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
        // Lazy require keeps ./src/db & mirror helpers out of top-level addon bootstrap when tests stub hydrooj.
        const dbMod = require('./src/db') as typeof import('./src/db');
        const { UserModel } = require('hydrooj') as typeof import('hydrooj');
        const { withUserMirrorWrites } = require('./src/user-mirror-writes') as typeof import('./src/user-mirror-writes');
        const { invalidateUserCacheByUids } = require('./src/user-cache') as typeof import('./src/user-cache');

        const [doomedSchools, doomedGroups, doomedStudents] = await Promise.all([
            dbMod.schoolsColl.find({ domainId }, { projection: { _id: 1 } }).toArray(),
            dbMod.userGroupsColl.find({ domainId }, { projection: { _id: 1 } }).toArray(),
            dbMod.studentsColl
                .find(
                    { domainId, boundUserId: { $ne: null } },
                    { projection: { _id: 1, boundUserId: 1, studentId: 1, schoolId: 1, groupIds: 1 } },
                )
                .toArray(),
        ]);

        const doomedSchoolMap = new Map<string, ObjectId>();
        for (const school of doomedSchools) {
            if (school?._id) doomedSchoolMap.set(String(school._id), school._id);
        }
        const doomedGroupMap = new Map<string, ObjectId>();
        for (const group of doomedGroups) {
            if (group?._id) doomedGroupMap.set(String(group._id), group._id);
        }
        const doomedRecordIds: ObjectId[] = [];
        const doomedRecordHexes = new Set<string>();
        const doomedByUid = new Map<number, Array<{ _id: ObjectId; studentId?: string }>>();
        const studentSchoolMap = new Map<string, ObjectId>();
        const studentGroupMap = new Map<string, ObjectId>();
        for (const row of doomedStudents) {
            if (row?._id) {
                doomedRecordIds.push(row._id);
                doomedRecordHexes.add(String(row._id));
            }
            if (row?.schoolId) studentSchoolMap.set(String(row.schoolId), row.schoolId);
            for (const gid of row?.groupIds ?? []) {
                if (gid) studentGroupMap.set(String(gid), gid);
            }
            const uid = row?.boundUserId;
            if (typeof uid === 'number' && Number.isSafeInteger(uid) && uid > 0 && row?._id) {
                const list = doomedByUid.get(uid) ?? [];
                list.push({ _id: row._id, studentId: row.studentId });
                doomedByUid.set(uid, list);
            }
        }

        const allCandidateSchoolIds = Array.from(new Map([...doomedSchoolMap, ...studentSchoolMap]).values());
        const allCandidateGroupIds = Array.from(new Map([...doomedGroupMap, ...studentGroupMap]).values());
        const orClauses: Array<Record<string, unknown>> = [];
        if (allCandidateSchoolIds.length > 0) orClauses.push({ parentSchoolId: { $in: allCandidateSchoolIds } });
        if (allCandidateGroupIds.length > 0) orClauses.push({ parentUserGroupId: { $in: allCandidateGroupIds } });
        if (doomedRecordIds.length > 0) orClauses.push({ boundStudentRecordId: { $in: doomedRecordIds } });
        const referencedUsers =
            orClauses.length > 0 && typeof UserModel?.coll?.find === 'function'
                ? await UserModel.coll.find({ $or: orClauses } as any, { projection: { _id: 1 } }).toArray()
                : [];
        const affectedUids = Array.from(
            new Set([
                ...doomedByUid.keys(),
                ...referencedUsers.map((u) => u?._id).filter((uid): uid is number => typeof uid === 'number' && Number.isSafeInteger(uid) && uid > 0),
            ]),
        );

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

        const extraFailures: unknown[] = [];
        const schoolsDeleted = results[0]?.status === 'fulfilled';
        const groupsDeleted = results[1]?.status === 'fulfilled';
        const studentsDeleted = results[2]?.status === 'fulfilled';
        const pullSchoolMap = new Map<string, ObjectId>([
            ...(schoolsDeleted ? doomedSchoolMap : []),
            ...(studentsDeleted ? studentSchoolMap : []),
        ]);
        const pullGroupMap = new Map<string, ObjectId>([
            ...(groupsDeleted ? doomedGroupMap : []),
            ...(studentsDeleted ? studentGroupMap : []),
        ]);
        const pullSchoolIds = Array.from(pullSchoolMap.values());
        const pullGroupIds = Array.from(pullGroupMap.values());

        if (affectedUids.length > 0 && (studentsDeleted || pullSchoolIds.length > 0 || pullGroupIds.length > 0)) {
            try {
                await withUserMirrorWrites(affectedUids, async () => {
                    const survivingRows = await dbMod.studentsColl
                        .find(
                            { boundUserId: { $in: affectedUids }, domainId: { $ne: domainId } },
                            { projection: { _id: 1, boundUserId: 1, schoolId: 1, groupIds: 1, studentId: 1, realName: 1, boundAt: 1, createdAt: 1 } },
                        )
                        .toArray();
                    const survivingByUid = new Map<number, typeof survivingRows>();
                    for (const row of survivingRows) {
                        const uid = row?.boundUserId;
                        if (typeof uid !== 'number' || !Number.isSafeInteger(uid) || uid <= 0) continue;
                        const list = survivingByUid.get(uid) ?? [];
                        list.push(row);
                        survivingByUid.set(uid, list);
                    }
                    for (const list of survivingByUid.values()) {
                        list.sort((a, b) => {
                            const atA = a.boundAt instanceof Date ? a.boundAt.getTime() : a.createdAt instanceof Date ? a.createdAt.getTime() : 0;
                            const atB = b.boundAt instanceof Date ? b.boundAt.getTime() : b.createdAt instanceof Date ? b.createdAt.getTime() : 0;
                            return atB - atA;
                        });
                    }

                    for (const uid of affectedUids) {
                        const userDoc = await UserModel.coll.findOne(
                            { _id: uid } as any,
                            { projection: { _id: 1, boundStudentRecordId: 1, studentId: 1, parentSchoolId: 1, parentUserGroupId: 1 } },
                        );
                        if (!userDoc) continue;
                        const uidSurviving = survivingByUid.get(uid) ?? [];
                        const survivingSchoolHexes = new Set(
                            uidSurviving.map((row) => String(row.schoolId)),
                        );
                        const survivingGroupHexes = new Set(
                            uidSurviving.flatMap((row) => (row.groupIds ?? []).map((gid) => String(gid))),
                        );
                        const schoolsToPull = pullSchoolIds.filter((id) => !survivingSchoolHexes.has(String(id)));
                        const groupsToPull = pullGroupIds.filter((id) => !survivingGroupHexes.has(String(id)));

                        const $pull: Record<string, unknown> = {};
                        if (schoolsToPull.length > 0) $pull.parentSchoolId = { $in: schoolsToPull };
                        if (groupsToPull.length > 0) $pull.parentUserGroupId = { $in: groupsToPull };

                        const boundStr = (userDoc as any).boundStudentRecordId == null ? null : String((userDoc as any).boundStudentRecordId);
                        const uidDoomed = doomedByUid.get(uid) ?? [];
                        const pointsToDoomed =
                            studentsDeleted &&
                            ((boundStr !== null && doomedRecordHexes.has(boundStr)) ||
                                (boundStr === null &&
                                    typeof (userDoc as any).studentId === 'string' &&
                                    uidDoomed.some((d) => d.studentId === (userDoc as any).studentId)));

                        const updateOps: Record<string, unknown> = {};
                        if (Object.keys($pull).length > 0) updateOps.$pull = $pull;

                        const nextBinding = uidSurviving[0];
                        if (pointsToDoomed) {
                            if (nextBinding) {
                                updateOps.$set = {
                                    boundStudentRecordId: nextBinding._id,
                                    studentId: nextBinding.studentId,
                                    realName: nextBinding.realName,
                                };
                            } else {
                                updateOps.$unset = {
                                    studentId: '',
                                    realName: '',
                                    boundStudentRecordId: '',
                                };
                            }
                        }

                        if (Object.keys(updateOps).length > 0) {
                            await UserModel.coll.updateOne({ _id: uid } as any, updateOps as any);
                        }
                        if (pointsToDoomed && nextBinding) {
                            await UserModel.coll.updateOne(
                                { _id: uid } as any,
                                {
                                    $addToSet: {
                                        parentSchoolId: nextBinding.schoolId,
                                        ...((nextBinding.groupIds ?? []).length > 0
                                            ? { parentUserGroupId: { $each: nextBinding.groupIds } }
                                            : {}),
                                    },
                                } as any,
                            );
                        }
                    }

                    await invalidateUserCacheByUids(affectedUids);
                });
            } catch (error) {
                extraFailures.push(error);
            }
        }

        const failures = [
            ...results.filter((result): result is PromiseRejectedResult => result.status === 'rejected').map((result) => result.reason),
            ...extraFailures,
        ];
        if (failures.length === 1) throw failures[0];
        if (failures.length > 1) {
            throw new AggregateError(
                failures,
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
