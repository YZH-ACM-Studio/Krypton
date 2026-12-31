import { generateAuthenticationOptions, verifyAuthenticationResponse } from '@simplewebauthn/server';
import { isoBase64URL } from '@simplewebauthn/server/helpers';
import moment from 'moment-timezone';
import { Binary, Filter, ObjectId } from 'mongodb';
import Schema from 'schemastery';
import { randomstring } from '@hydrooj/utils';
import type { Context } from '../context';
import {
    localizeError,
    localizedErrorText,
    AuthOperationError,
    BadRequestError,
    BlacklistedError,
    BuiltinLoginError,
    ForbiddenError,
    InvalidTokenError,
    NotFoundError,
    SendMailError,
    UserAlreadyExistError,
    UserFacingError,
    UserNotFoundError,
    ValidationError,
    VerifyPasswordError,
} from '../error';
import { Tdoc, TokenDoc, TrainingDoc, Udoc, User } from '../interface';
import avatar from '../lib/avatar';
import { parseCollectSigningReturn, withCollectSigningReturn } from '../lib/collect-signing-return';
import { sendMail } from '../lib/mail';
import { assertImpersonationActorPrivileges, resolveSudoAuthenticationUser } from '../lib/sudo-auth';
import { withProblemSetKind } from '../lib/training-kind';
import {
    knowledgeNodeCompletionCounts,
    loadPublicProfileMindmapNodes,
    problemSetCompletionCount,
    rankCompletionItems,
    type ProfileCompletionItem,
} from '../lib/user-profile-progress';
import { getUserRecordStatistics, profileStatisticsPayload, userRecordStatisticsPipeline } from '../lib/user-record-statistics';
import {
    ACCEPTED_SOLUTION_STATUS,
    pickProblemDictForSolutions,
    projectUserSolutionSummary,
    resolveViewableUserSolutionProblems,
    USER_SOLUTION_SUMMARY_PROJECTION,
    userSolutionViewMode,
    viewableSolutionFilter,
} from '../lib/user-solutions';
import { verifyTFA } from '../lib/verifyTFA';
import BlackListModel from '../model/blacklist';
import { contestViewerClass, loadTeacherContainerScope, teacherSeesContest, type TeacherContainerScope } from '../lib/container-visibility';
import { isListVisibleToUser, type ContestListParticipantScopeInput } from '../lib/contest-list-access';
import { PERM, PRIV, STATUS } from '../model/builtin';
import * as ContestModel from '../model/contest';
import { contextualCompletionService } from '../model/contextual-completion';
import domain from '../model/domain';
import { canBypassHomeworkAccess, getHomeworkUserGroupIds, homeworkParticipantScopeAllows } from '../model/homework-access';
import * as oplog from '../model/oplog';
import { practiceIntegrityService } from '../model/practice-integrity';
import problem, { ProblemDoc } from '../model/problem';
import { problemSetAccessService } from '../model/problem-set-access';
import RecordModel from '../model/record';
import ScheduleModel from '../model/schedule';
import SolutionModel from '../model/solution';
import system from '../model/system';
import token from '../model/token';
import * as training from '../model/training';
import user, { deleteUserCache } from '../model/user';
import { isReservedVirtualAccountEmail, isVirtualAccountDoc } from '../model/virtual-account';
import { assertUserHasNoSharedAssets } from '../script/deleteUser';
import { Handler, param, post, Query, Types } from '../service/server';
import { studentDirectory } from '../service/student-directory';

function resolveValidTimeZone(raw: unknown): string {
    if (typeof raw !== 'string') return 'Asia/Shanghai';
    const trimmed = raw.trim();
    if (!trimmed) return 'Asia/Shanghai';
    return moment.tz.zone(trimmed) ? trimmed : 'Asia/Shanghai';
}

function isDraftSetPublication(tdoc: { setConfig?: unknown }): boolean {
    return Boolean(
        tdoc.setConfig
        && typeof tdoc.setConfig === 'object'
        && (tdoc.setConfig as { publication?: unknown }).publication === 'draft',
    );
}

async function loadVisibleAttendedContests(
    domainId: string,
    viewer: Handler['user'],
    attendedDocIds: ObjectId[],
): Promise<Array<{ docId: ObjectId; title: string; rule: string }>> {
    if (!attendedDocIds.length) return [];
    const canViewContest =
        viewer.hasPriv(PRIV.PRIV_EDIT_SYSTEM)
        || viewer.hasPerm(PERM.PERM_EDIT_CONTEST)
        || viewer.hasPerm(PERM.PERM_VIEW_CONTEST);
    const canViewHomework = canBypassHomeworkAccess(viewer) || viewer.hasPerm(PERM.PERM_VIEW_HOMEWORK);
    if (!canViewContest && !canViewHomework) return [];

    const rawTdocs = await ContestModel.getMulti(domainId, { docId: { $in: attendedDocIds } })
        .project<Tdoc>({
            docId: 1,
            title: 1,
            rule: 1,
            hidden: 1,
            owner: 1,
            maintainer: 1,
            assign: 1,
            participantScopeMode: 1,
            participantGroupIds: 1,
            participantSchoolIds: 1,
            'setConfig.publication': 1,
        })
        .sort({ _id: -1 })
        .toArray();
    if (!rawTdocs.length) return [];

    const rules = ContestModel.RULES || {};
    const hasContestCandidates = canViewContest && rawTdocs.some((t) => t.rule !== 'homework' && !rules[t.rule]?.hidden);
    const hasHomeworkCandidates = canViewHomework && rawTdocs.some((t) => t.rule === 'homework');
    if (!hasContestCandidates && !hasHomeworkCandidates) return [];

    const contestClass = hasContestCandidates ? contestViewerClass(viewer, 'acm') : null;
    const homeworkClass = hasHomeworkCandidates ? contestViewerClass(viewer, 'homework') : null;

    let teacherScope: TeacherContainerScope | null = null;
    if (contestClass === 'teacher' || homeworkClass === 'teacher') {
        teacherScope = await loadTeacherContainerScope(domainId, viewer._id);
    }

    let legacyGroups: string[] | null = null;
    let participantScope: ContestListParticipantScopeInput | null = null;
    let homeworkGroupIds: Set<string> | null = null;
    if (contestClass === 'student' || homeworkClass === 'student') {
        const [groups, contestScope, hwGroups] = await Promise.all([
            viewer._id > 1 ? user.listGroup(domainId, viewer._id).then((rows) => rows.map((i) => i.name)) : Promise.resolve([]),
            contestClass === 'student'
                ? ContestModel.resolveContestListParticipantScope(
                      domainId,
                      viewer._id,
                      false,
                      ContestModel.parentSchoolIdsFromUser(viewer),
                  )
                : Promise.resolve(null),
            homeworkClass === 'student' && viewer._id > 1
                ? getHomeworkUserGroupIds(domainId, viewer._id)
                : Promise.resolve(new Set<string>()),
        ]);
        legacyGroups = groups;
        participantScope = contestScope;
        homeworkGroupIds = hwGroups;
    }

    const legacyGroupSet = new Set(legacyGroups || []);
    return rawTdocs
        .filter((tdoc) => {
            const isDraft = isDraftSetPublication(tdoc);
            if (tdoc.rule === 'homework') {
                if (!canViewHomework) return false;
                if (homeworkClass === 'all') {
                    if (
                        isDraft
                        && !viewer.hasPriv(PRIV.PRIV_EDIT_SYSTEM)
                        && !viewer.hasPerm(PERM.PERM_EDIT_HOMEWORK)
                        && !viewer.own(tdoc)
                    ) {
                        return false;
                    }
                    return true;
                }
                if (homeworkClass === 'teacher') {
                    return teacherSeesContest(teacherScope!, tdoc);
                }
                if (viewer.own(tdoc)) return true;
                if (tdoc.hidden === true || isDraft) return false;
                if (tdoc.assign?.length && !tdoc.assign.some((name) => legacyGroupSet.has(name))) return false;
                return homeworkParticipantScopeAllows(tdoc, homeworkGroupIds!);
            }
            if (rules[tdoc.rule]?.hidden || !canViewContest) return false;
            if (contestClass === 'all') {
                if (
                    isDraft
                    && !viewer.hasPriv(PRIV.PRIV_EDIT_SYSTEM)
                    && !viewer.hasPerm(PERM.PERM_EDIT_CONTEST)
                    && !viewer.own(tdoc)
                ) {
                    return false;
                }
                return true;
            }
            if (contestClass === 'teacher') {
                return teacherSeesContest(teacherScope!, tdoc);
            }
            if (isDraft && !viewer.own(tdoc)) return false;
            return isListVisibleToUser(tdoc, viewer._id, legacyGroups!, false, participantScope!);
        })
        .map((tdoc) => ({
            docId: tdoc.docId,
            title: tdoc.title,
            rule: tdoc.rule,
        }));
}

function exposeSigningReturn(handler: Handler, destination: string) {
    handler.response.body.signingReturn = destination;
    handler.response.body.signingAuthLinks = {
        login: withCollectSigningReturn(handler.url('user_login'), destination),
        register: withCollectSigningReturn(handler.url('user_register'), destination),
        lostpass: withCollectSigningReturn(handler.url('user_lostpass'), destination),
        oauth: Object.fromEntries(Object.keys(handler.ctx.oauth.providers).map((type) => [
            type, withCollectSigningReturn(handler.url('user_oauth', { type }), destination),
        ])),
    };
}

function authSigningReturn(handler: Handler) {
    const destination = parseCollectSigningReturn(handler.args.collectSign, handler.domain._id);
    if (destination) exposeSigningReturn(handler, destination.path);
    return destination;
}

function tokenSigningReturn(document: TokenDoc) {
    if (document.signingReturn === undefined) return null;
    if (typeof document.signingDomainId !== 'string') throw new ValidationError('collectSign');
    const destination = parseCollectSigningReturn(document.signingReturn, document.signingDomainId);
    if (!destination) throw new ValidationError('collectSign');
    return { ...destination, domainId: document.signingDomainId };
}

async function successfulAuth(this: Handler, udoc: User) {
    if (isVirtualAccountDoc(udoc)) {
        throw new ForbiddenError(localizedErrorText`虚拟账号不允许登录`);
    }
    if (udoc._id !== 0) {
        await this.ctx.serial?.('auth/before-login', this, udoc);
        await user.setById(udoc._id, { loginat: new Date(), loginip: this.request.ip });
    }
    this.context.HydroContext.user = udoc;
    this.session.viewLang = '';
    this.session.uid = udoc._id;
    this.session.sudo = null;
    this.session.sudoUid = null;
    this.session.scope = PERM.PERM_ALL.toString();
    this.session.oauthBind = null;
    this.session.oauthRedirect = null;
    this.session.vigilLockoutNotice = null;
    this.session.recreate = true;
    if (udoc._id !== 0) {
        await oplog.log(this, 'user.loginSuccess', { uid: udoc._id });
        await this.ctx.serial?.('auth/login', this, udoc);
    }
}

export function safeRedirect(redirect: unknown, fallback: string): string {
    return typeof redirect === 'string' && /^\/(?:[^/\\]|$)/.test(redirect) ? redirect : fallback;
}

function safeRefererFallback(handler: Handler): string {
    const homepage = handler.url('homepage');
    const ref = handler.request.referer;
    if (!ref || ref.endsWith('/login')) return homepage;
    if (/^\/(?:[^/\\]|$)/.test(ref)) return ref;
    try {
        const parsed = new URL(ref);
        const allowedHosts = new Set([handler.request.host, handler.request.hostname].filter(Boolean));
        if (
            (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
            (allowedHosts.has(parsed.host) || allowedHosts.has(parsed.hostname))
        ) {
            if (parsed.pathname.endsWith('/login')) return homepage;
            const pathWithQuery = `${parsed.pathname}${parsed.search}${parsed.hash}`;
            return /^\/(?:[^/\\]|$)/.test(pathWithQuery) ? pathWithQuery : homepage;
        }
    } catch {
        // Malformed referer falls back to homepage.
    }
    return homepage;
}

function expectedWebauthnOrigins(request: { hostname?: string; host?: string }): string[] {
    const origins = new Set<string>();
    if (request.hostname) {
        origins.add(`https://${request.hostname}`);
        origins.add(`http://${request.hostname}`);
    }
    if (request.host && request.host !== request.hostname) {
        origins.add(`https://${request.host}`);
        origins.add(`http://${request.host}`);
    }
    return [...origins];
}

async function blockNormalBrowserLoginIfNeeded(this: Handler, domainId: string, udoc: User) {
    if (!udoc?._id || udoc.hasPriv(PRIV.PRIV_EDIT_SYSTEM) || udoc.hasPerm(PERM.PERM_EDIT_CONTEST)) return false;
    const vg = (global as any).Hydro?.model?.vigilguard;
    if (!vg?.getBrowserLockoutDecision) return false;
    const decision = await vg.getBrowserLockoutDecision(domainId, udoc._id);
    if (!decision) return false;
    this.session.uid = 0;
    this.session.scope = PERM.PERM_ALL.toString();
    if (typeof decision.blockEnd === 'number' && Number.isFinite(decision.blockEnd)) {
        this.session.vigilLockoutNotice = {
            domainId,
            contestId: decision.contestId,
            blockEnd: decision.blockEnd,
        };
    } else {
        this.session.vigilLockoutNotice = null;
    }
    let noticeUrl = '';
    if (typeof this.url === 'function') {
        try {
            const candidate = this.url('client_required_notice', { domainId, query: { tid: decision.contestId } });
            if (typeof candidate === 'string' && candidate && candidate !== '#' && candidate !== '/client_required_notice') {
                noticeUrl = candidate;
            }
        } catch {
            // Lightweight handler stubs may omit plugin routes such as client_required_notice.
        }
    }
    if (!noticeUrl) {
        const pathPrefix = domainId && domainId !== 'system' ? `/d/${encodeURIComponent(domainId)}` : '';
        noticeUrl = `${pathPrefix}/client-required-notice?tid=${encodeURIComponent(decision.contestId)}`;
    }
    this.response.redirect = noticeUrl;
    await oplog.log(this, 'vigilguard.login_blocked', {
        uid: udoc._id,
        contestId: decision.contestId,
    });
    return true;
}

export class UserLoginHandler extends Handler {
    noCheckPermView = true;

    @param('redirect', Types.String, true)
    async get(_domainId: string, redirect = '') {
        this.response.template = 'user_login.html';
        this.response.body = {
            redirect,
            builtInLogin: system.get('server.login'),
            loginMethods: this.loginMethods,
        };
        authSigningReturn(this);
    }

    @param('uname', Types.AnyOf(Types.Username, Types.Email))
    @param('password', Types.Password)
    @param('rememberme', Types.Boolean)
    @param('redirect', Types.String, true)
    @param('tfa', Types.String, true)
    @param('authnChallenge', Types.String, true)
    @param('judge', Types.Boolean, true)
    async post(domainId: string, uname: string, password: string, rememberme = false, redirect = '', tfa = '', authnChallenge = '', judge = false) {
        const signing = authSigningReturn(this);
        if (!judge && !system.get('server.login')) throw new BuiltinLoginError();
        let udoc = await user.getByEmail(domainId, uname);
        udoc ||= await user.getByUname(domainId, uname);
        if (judge && !system.get('server.login') && !udoc?.hasPriv(PRIV.PRIV_JUDGE)) throw new BuiltinLoginError();
        if (!udoc) throw new UserNotFoundError(uname);
        if (isVirtualAccountDoc(udoc)) throw new ForbiddenError(localizedErrorText`虚拟账号不允许登录`);
        if (system.get('system.contestmode') && !udoc.hasPriv(PRIV.PRIV_EDIT_SYSTEM)) {
            if (udoc._loginip && udoc._loginip !== this.request.ip) throw new ValidationError('ip');
            if (system.get('system.contestmode') === 'strict') {
                const conflict = await user.coll.findOne({ loginip: this.request.ip, _id: { $ne: udoc._id } }, { projection: { _id: 1 } });
                if (conflict) throw new ValidationError('ip');
            }
        }
        await Promise.all([
            this.limitRate('user_login', 60, 30),
            this.limitRate('user_login_id', 60, 5, uname),
            oplog.log(this, 'user.login', { redirect }),
        ]);
        if (udoc.tfa || udoc.authn) {
            if (udoc.tfa && tfa) {
                if (!verifyTFA(udoc._tfa, tfa)) throw new InvalidTokenError(localizedErrorText`2FA`);
            } else if (udoc.authn && authnChallenge) {
                const challenge = await token.get(authnChallenge, token.TYPE_WEBAUTHN);
                if (!challenge || challenge.uid !== udoc._id) throw new InvalidTokenError(localizedErrorText`WebAuthn`);
                if (!challenge.verified) throw new ValidationError('challenge');
                await token.del(authnChallenge, token.TYPE_WEBAUTHN);
            } else throw new ValidationError('2FA', 'Authn');
        }
        await udoc.checkPassword(password);
        if (!udoc.hasPriv(PRIV.PRIV_USER_PROFILE)) throw new BlacklistedError(uname, udoc.banReason);
        if (await blockNormalBrowserLoginIfNeeded.call(this, domainId, udoc)) return;
        await successfulAuth.call(this, udoc);
        this.session.save = rememberme;
        this.response.redirect = signing?.path || safeRedirect(redirect, safeRefererFallback(this));
    }
}

async function getSudoAuthenticationContext(handler: Handler, domainId: string) {
    const result = await resolveSudoAuthenticationUser(handler.user, handler.session.sudoUid, (uid) => user.getById(domainId, uid));
    if (result.impersonated) assertImpersonationActorPrivileges(result.user, [PRIV.PRIV_EDIT_SYSTEM, PRIV.PRIV_USER_PROFILE]);
    return result;
}

class UserSudoHandler extends Handler {
    async get(domainId: string) {
        if (!this.session.sudoArgs?.method) throw new ForbiddenError();
        const { impersonated } = await getSudoAuthenticationContext(this, domainId);
        this.response.template = 'user_sudo.html';
        this.response.body = { impersonated };
    }

    @param('password', Types.String, true)
    @param('tfa', Types.String, true)
    @param('authnChallenge', Types.String, true)
    async post(domainId: string, password = '', tfa = '', authnChallenge = '') {
        if (!this.session.sudoArgs?.method) throw new ForbiddenError();
        const { user: authUser, impersonated } = await getSudoAuthenticationContext(this, domainId);
        await Promise.all([
            this.limitRate('user_sudo', 60, 5, authUser._id.toString()),
            oplog.log(this, 'user.sudo', {
                actorUid: authUser._id,
                targetUid: this.user._id,
                impersonated,
            }),
        ]);
        if (impersonated) await authUser.checkPassword(password);
        else if (authUser.authn && authnChallenge) {
            const challenge = await token.get(authnChallenge, token.TYPE_WEBAUTHN);
            if (challenge?.uid !== authUser._id) throw new InvalidTokenError(localizedErrorText`WebAuthn`);
            if (!challenge.verified) throw new ValidationError('challenge');
            await token.del(authnChallenge, token.TYPE_WEBAUTHN);
        } else if (authUser.tfa && tfa) {
            if (!verifyTFA(authUser._tfa, tfa)) throw new InvalidTokenError(localizedErrorText`2FA`);
        } else await authUser.checkPassword(password);
        this.session.sudo = Date.now();
        if (this.session.sudoArgs.method.toLowerCase() !== 'get') {
            this.response.template = 'user_sudo_redirect.html';
            this.response.body = {
                ...this.session.sudoArgs,
                args: { ...this.session.sudoArgs.args },
            };
        } else this.response.redirect = this.session.sudoArgs.redirect;
        this.session.sudoArgs.method = null;
    }
}

class UserTFAHandler extends Handler {
    noCheckPermView = true;

    @param('q', Types.String)
    async get({}, q: string) {
        let udoc = await user.getByUname('system', q);
        udoc ||= await user.getByEmail('system', q);
        if (!udoc || isVirtualAccountDoc(udoc)) this.response.body = { tfa: false, authn: false };
        else this.response.body = { tfa: udoc.tfa, authn: udoc.authn };
    }
}

export class UserWebauthnHandler extends Handler {
    noCheckPermView = true;

    getAuthnHost() {
        const host = system.get('authn.host');
        return host && (this.request.hostname === host || this.request.hostname.endsWith(`.${host}`))
            ? host
            : this.request.hostname;
    }

    @param('uname', Types.Username, true)
    @param('login', Types.Boolean)
    async get(domainId: string, uname: string, login: boolean) {
        let allowCredentials = [];
        let uid = 0;
        if (!login) {
            const udoc = this.user._id ? this.user : (await user.getByEmail(domainId, uname)) || (await user.getByUname(domainId, uname));
            if (!udoc?._id) throw new UserNotFoundError(uname || 'user');
            if (isVirtualAccountDoc(udoc)) throw new ForbiddenError(localizedErrorText`虚拟账号不允许登录`);
            if (!udoc.authn) throw new AuthOperationError('authn', 'disabled');
            allowCredentials = udoc._authenticators.map((authenticator) => ({
                id: isoBase64URL.fromBuffer(new Uint8Array(authenticator.credentialID.buffer)),
            }));
            uid = udoc._id;
        }
        const options = await generateAuthenticationOptions({
            allowCredentials,
            rpID: this.getAuthnHost(),
            userVerification: 'preferred',
        });
        await token.add(token.TYPE_WEBAUTHN, 60, { uid: login ? 'login' : uid }, options.challenge);
        this.session.challenge = options.challenge;
        this.response.body.authOptions = options;
    }

    async post({ domainId, result, redirect }) {
        const signing = authSigningReturn(this);
        const challenge = this.session.challenge;
        if (!challenge) throw new ForbiddenError(localizedErrorText`no-challenge`);
        if (!result || typeof result.id !== 'string') throw new ValidationError('result');
        const tdoc = await token.get(challenge, token.TYPE_WEBAUTHN);
        if (!tdoc) throw new InvalidTokenError(localizedErrorText`WebAuthn`);
        const udoc = await (tdoc.uid === 'login'
            ? (async () => {
                  const u = await user.coll.findOne({ 'authenticators.credentialID': Binary.createFromBase64(result.id) });
                  return u ? await user.getById(domainId, u._id) : null;
              })()
            : user.getById(domainId, tdoc.uid));
        if (!udoc) throw new NotFoundError();
        if (isVirtualAccountDoc(udoc)) {
            if (tdoc.uid === 'login') await token.del(challenge, token.TYPE_WEBAUTHN);
            throw new ForbiddenError(localizedErrorText`虚拟账号不允许登录`);
        }
        const parseId = (id: Binary) => Buffer.from(id.toString('hex'), 'hex').toString('base64url');
        const authenticator = udoc._authenticators?.find((c) => parseId(c.credentialID) === result.id);
        if (!authenticator) throw new ValidationError('authenticator');
        const verification = await verifyAuthenticationResponse({
            response: result,
            expectedChallenge: challenge,
            expectedOrigin: expectedWebauthnOrigins(this.request),
            expectedRPID: this.getAuthnHost(),
            credential: {
                ...authenticator,
                id: isoBase64URL.fromBuffer(new Uint8Array(authenticator.credentialID.buffer)),
                publicKey: new Uint8Array(authenticator.credentialPublicKey.buffer),
            },
        }).catch(() => null);
        if (!verification?.verified) throw new ValidationError('authenticator');
        this.session.challenge = null;
        if (!udoc.hasPriv(PRIV.PRIV_USER_PROFILE)) {
            if (tdoc.uid === 'login') await token.del(challenge, token.TYPE_WEBAUTHN);
            throw new BlacklistedError(udoc.uname, udoc.banReason);
        }
        authenticator.counter = verification.authenticationInfo.newCounter;
        await user.setById(udoc._id, { authenticators: udoc._authenticators });
        if (tdoc.uid === 'login') {
            if (!system.get('server.login')) {
                await token.del(challenge, token.TYPE_WEBAUTHN);
                throw new BuiltinLoginError();
            }
            const loginUser = await user.getById(domainId, udoc._id);
            if (!loginUser) {
                await token.del(challenge, token.TYPE_WEBAUTHN);
                throw new UserNotFoundError(udoc._id);
            }
            if (isVirtualAccountDoc(loginUser)) {
                await token.del(challenge, token.TYPE_WEBAUTHN);
                throw new ForbiddenError(localizedErrorText`虚拟账号不允许登录`);
            }
            if (!loginUser.hasPriv(PRIV.PRIV_USER_PROFILE)) {
                await token.del(challenge, token.TYPE_WEBAUTHN);
                throw new BlacklistedError(loginUser.uname, loginUser.banReason);
            }
            if (system.get('system.contestmode') && !loginUser.hasPriv(PRIV.PRIV_EDIT_SYSTEM)) {
                if (loginUser._loginip && loginUser._loginip !== this.request.ip) throw new ValidationError('ip');
                if (system.get('system.contestmode') === 'strict') {
                    const conflict = await user.coll.findOne({ loginip: this.request.ip, _id: { $ne: loginUser._id } }, { projection: { _id: 1 } });
                    if (conflict) throw new ValidationError('ip');
                }
            }
            await this.limitRate('user_login', 60, 30);
            await this.limitRate('user_login_id', 60, 5, String(loginUser._id));
            await oplog.log(this, 'user.login', { redirect });
            await token.del(challenge, token.TYPE_WEBAUTHN);
            if (await blockNormalBrowserLoginIfNeeded.call(this, domainId, loginUser)) return;
            await successfulAuth.call(this, loginUser);
            this.response.redirect = signing?.path || safeRedirect(redirect, safeRefererFallback(this));
        } else {
            await token.update(challenge, token.TYPE_WEBAUTHN, 60, { verified: true });
            this.back();
        }
    }
}

class UserLogoutHandler extends Handler {
    noCheckPermView = true;

    async get() {
        this.response.template = 'user_logout.html';
    }

    async post({ domainId }) {
        await successfulAuth.call(this, await user.getById(domainId, 0));
        this.response.redirect = '/';
    }
}

// rename to RegisterSendMailHandler
export class UserRegisterHandler extends Handler {
    noCheckPermView = true;
    async prepare() {
        if (!system.get('server.login')) throw new BuiltinLoginError();
    }

    async get() {
        this.response.template = 'user_register.html';
        authSigningReturn(this);
    }

    @post('mail', Types.Email)
    async post({}, mail: string) {
        const signing = authSigningReturn(this);
        if (isReservedVirtualAccountEmail(mail)) {
            throw new ValidationError('mail', null, localizedErrorText`该邮箱域名为系统保留域，不可用于注册`);
        }
        if (await user.getByEmail('system', mail)) throw new UserAlreadyExistError(mail);
        const mailDomain = mail.split('@')[1];
        if (await BlackListModel.get(`mail::${mailDomain}`)) throw new BlacklistedError(mailDomain);
        await Promise.all([this.limitRate('send_mail', 60, 1, mail), this.limitRate('send_mail', 3600, 30), oplog.log(this, 'user.register', {})]);
        const t = await token.add(token.TYPE_REGISTRATION, system.get('session.unsaved_expire_seconds'), {
            mail,
            redirect: this.domain.registerRedirect,
            ...(signing ? { signingReturn: signing.path, signingDomainId: this.domain._id } : {}),
            identity: {
                provider: 'mail',
                platform: 'mail',
                id: mail,
            },
        });
        const prefix = this.domain.host ? `${this.domain.host instanceof Array ? this.domain.host[0] : this.domain.host}` : system.get('server.url');
        if (system.get('smtp.verify') && system.get('smtp.user')) {
            const m = await this.renderHTML('user_register_mail.html', {
                path: signing ? this.url('user_register_with_code', { code: t[0] }) : `/register/${t[0]}`,
                url_prefix: prefix.endsWith('/') ? prefix.slice(0, -1) : prefix,
            });
            await sendMail(mail, 'Sign Up', 'user_register_mail', m.toString());
            this.response.template = 'user_register_mail_sent.html';
            this.response.body = { mail };
            if (signing) exposeSigningReturn(this, signing.path);
        } else this.response.redirect = this.url('user_register_with_code', { code: t[0] });
    }
}

class UserRegisterWithCodeHandler extends Handler {
    noCheckPermView = true;
    tdoc: TokenDoc;
    signingReturn: ReturnType<typeof tokenSigningReturn>;

    @param('code', Types.String)
    async prepare({}, code: string) {
        this.tdoc = await token.get(code, token.TYPE_REGISTRATION);
        if (!this.tdoc?.identity) {
            // prevent brute forcing tokens
            await this.limitRate('user_register_with_code', 60, 5);
            throw new InvalidTokenError(localizedErrorText`Registration`, code);
        }
        this.signingReturn = tokenSigningReturn(this.tdoc);
        if (this.signingReturn && this.signingReturn.domainId !== this.domain._id) throw new ValidationError('collectSign');
    }

    async get() {
        const provider = this.ctx.oauth.providers[this.tdoc.identity.provider];
        this.response.template = 'user_register_with_code.html';
        this.response.body = {
            ...this.tdoc,
            lockUsername: !!provider?.lockUsername,
        };
        if (this.signingReturn) exposeSigningReturn(this, this.signingReturn.path);
    }

    @param('password', Types.Password)
    @param('verifyPassword', Types.Password)
    @param('uname', Types.Username, true)
    @param('code', Types.String)
    async post(domainId: string, password: string, verify: string, uname = '', code: string) {
        const providerName = String(this.tdoc.identity.provider);
        const provider = this.ctx.oauth.providers[this.tdoc.identity.provider];
        if (!provider) throw localizeError(new NotFoundError(providerName), 'Resource {0} not found.', providerName);
        if (provider.lockUsername) uname = this.tdoc.username;
        if (!Types.Username[1](uname)) throw new ValidationError('uname');
        if (password !== verify) throw new VerifyPasswordError();
        const mail = this.tdoc.mail || `${randomstring(12)}@invalid.local`; // some random email to remove in the future
        if (isReservedVirtualAccountEmail(mail)) {
            throw new ValidationError('mail', null, localizedErrorText`该邮箱域名为系统保留域，不可用于注册`);
        }
        const uid = await user.create(mail, uname, password, undefined, this.request.ip);
        await token.del(code, token.TYPE_REGISTRATION);
        const [id, mailDomain] = mail.split('@');
        const $set: any = this.tdoc.set || {};
        if (mailDomain === 'qq.com' && !Number.isNaN(+id)) {
            $set.avatar = `qq:${id}`;
            $set.qq = `${id}`;
        }
        if (this.session.viewLang) $set.viewLang = this.session.viewLang;
        if (Object.keys($set).length) await user.setById(uid, $set);
        if (Object.keys(this.tdoc.setInDomain || {}).length) await domain.setUserInDomain(domainId, uid, this.tdoc.setInDomain);
        await this.ctx.oauth.set(this.tdoc.identity.platform, this.tdoc.identity.id, uid);
        await successfulAuth.call(this, await user.getById(domainId, uid));
        this.response.redirect = this.signingReturn?.path || this.tdoc.redirect || this.url('home_settings', { category: 'preference' });
    }
}

class UserLostPassHandler extends Handler {
    noCheckPermView = true;

    async get() {
        this.response.template = 'user_lostpass.html';
        authSigningReturn(this);
    }

    @param('mail', Types.Email)
    async post(domainId: string, mail: string) {
        const signing = authSigningReturn(this);
        if (!system.get('smtp.user')) throw new SendMailError(mail, 'SMTP unconfigured');
        const udoc = await user.getByEmail('system', mail);
        if (!udoc) throw new UserNotFoundError(mail);
        if (isVirtualAccountDoc(udoc)) throw new ForbiddenError(localizedErrorText`虚拟账号不支持找回密码`);
        await Promise.all([this.limitRate('send_mail', 3600, 30), this.limitRate('send_mail', 60, 1, mail), oplog.log(this, 'user.lostpass', {})]);
        const [tid] = await token.add(token.TYPE_LOSTPASS, system.get('session.unsaved_expire_seconds'), {
            uid: udoc._id,
            ...(signing ? { signingReturn: signing.path, signingDomainId: this.domain._id } : {}),
        });
        const prefix = this.domain.host ? `${this.domain.host instanceof Array ? this.domain.host[0] : this.domain.host}` : system.get('server.url');
        const m = await this.renderHTML('user_lostpass_mail.html', {
            url: signing ? this.url('user_lostpass_with_code', { code: tid }) : `/lostpass/${tid}`,
            url_prefix: prefix.endsWith('/') ? prefix.slice(0, -1) : prefix,
            uname: udoc.uname,
        });
        await sendMail(mail, 'Lost Password', 'user_lostpass_mail', m.toString());
        this.response.template = 'user_lostpass_mail_sent.html';
    }
}

class UserLostPassWithCodeHandler extends Handler {
    noCheckPermView = true;

    async get({ domainId, code }) {
        const tdoc = await token.get(code, token.TYPE_LOSTPASS);
        if (!tdoc) throw new InvalidTokenError(localizedErrorText`Lost Password`, code);
        const signing = tokenSigningReturn(tdoc);
        if (signing && signing.domainId !== this.domain._id) throw new ValidationError('collectSign');
        const udoc = await user.getById(domainId, tdoc.uid);
        if (!udoc) throw new UserNotFoundError(tdoc.uid);
        if (isVirtualAccountDoc(udoc)) throw new ForbiddenError(localizedErrorText`虚拟账号不支持重置密码`);
        this.response.body = { uname: udoc.uname };
        if (signing) exposeSigningReturn(this, signing.path);
        this.response.template = 'user_lostpass_with_code.html';
    }

    @param('code', Types.String)
    @param('password', Types.Password)
    @param('verifyPassword', Types.Password)
    async post(domainId: string, code: string, password: string, verifyPassword: string) {
        const tdoc = await token.get(code, token.TYPE_LOSTPASS);
        if (!tdoc) throw new InvalidTokenError(localizedErrorText`Lost Password`, code);
        const signing = tokenSigningReturn(tdoc);
        if (signing && signing.domainId !== this.domain._id) throw new ValidationError('collectSign');
        if (password !== verifyPassword) throw new VerifyPasswordError();
        const target = await user.getById(domainId, tdoc.uid);
        if (!target) throw new UserNotFoundError(tdoc.uid);
        if (isVirtualAccountDoc(target)) {
            await token.del(code, token.TYPE_LOSTPASS);
            throw new ForbiddenError(localizedErrorText`虚拟账号不支持重置密码`);
        }
        await user.setById(tdoc.uid, { authenticators: [], tfa: false });
        await user.setPassword(tdoc.uid, password);
        await token.del(code, token.TYPE_LOSTPASS);
        this.response.redirect = signing ? withCollectSigningReturn(this.url('user_login'), signing.path) : this.url('homepage');
    }
}

class UserDetailHandler extends Handler {
    @param('uid', Types.Int)
    async get(domainId: string, uid: number) {
        if (uid === 0) throw new UserNotFoundError(0);
        const udoc = await user.getById(domainId, uid);
        if (!udoc) throw new UserNotFoundError(uid);
        if (isVirtualAccountDoc(udoc)) {
            const rawDisabledAt = udoc._udoc?.virtualDisabledAt;
            const isActiveVirtual = !(rawDisabledAt instanceof Date);
            const disabledAtIso = rawDisabledAt instanceof Date ? rawDisabledAt.toISOString() : null;
            const bio = typeof udoc._udoc?.bio === 'string' ? udoc._udoc.bio : typeof udoc.bio === 'string' ? udoc.bio : '';
            const mindmap = (global as any).Hydro?.model?.mindmap;
            const aclUser = this.user as User & {
                _problemAclLoaded?: boolean;
                _problemAclDomainId?: string;
                _aclFencedPids?: Set<number>;
            };
            const hasLoadedDomainAcl =
                typeof domainId === 'string' &&
                domainId.length > 0 &&
                aclUser._problemAclLoaded === true &&
                aclUser._problemAclDomainId === domainId;
            const canViewPublicVirtualProblems =
                hasLoadedDomainAcl &&
                (this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM) || this.user.hasPerm(PERM.PERM_VIEW_PROBLEM));
            const fencedPids = Array.from(aclUser._aclFencedPids || [])
                .filter((pid): pid is number => typeof pid === 'number' && Number.isSafeInteger(pid))
                .sort((a, b) => a - b);
            const virtualProblemClauses: Filter<ProblemDoc>[] = [
                {
                    owner: uid,
                    hidden: { $ne: true },
                    $or: [{ archivedAt: { $exists: false } }, { archivedAt: null }],
                },
                { 'aclMutationLocks.uid': { $ne: this.user._id } } as Filter<ProblemDoc>,
            ];
            if (fencedPids.length) {
                virtualProblemClauses.push({ docId: { $nin: fencedPids } });
            }
            const virtualProblemFilter: Filter<ProblemDoc> | null = canViewPublicVirtualProblems
                ? { $and: virtualProblemClauses }
                : null;
            const [virtualMindmaps, virtualProblems, virtualProblemTotal] = await Promise.all([
                typeof mindmap?.listPublicMindmapsByOwnerUid === 'function'
                    ? mindmap.listPublicMindmapsByOwnerUid(uid)
                    : Promise.resolve([]),
                virtualProblemFilter
                    ? problem
                          .getMulti(domainId, virtualProblemFilter, [...problem.PROJECTION_LIST])
                          .sort({ docId: 1 })
                          .limit(200)
                          .toArray()
                    : Promise.resolve([]),
                virtualProblemFilter ? problem.count(domainId, virtualProblemFilter) : Promise.resolve(0),
            ]);
            for (const pdoc of virtualProblems) delete pdoc.managedAuthoring;
            const virtualUdoc = {
                _id: udoc._id,
                uname: udoc.uname,
                avatar: udoc.avatar || '',
                avatarUrl: avatar(udoc.avatar || '', 128),
                bio,
                role: 'virtual',
                roleLabel: '虚拟账号',
                isVirtual: true,
                active: isActiveVirtual,
                disabledAt: disabledAtIso,
                regat: udoc.regat,
            };
            this.response.template = 'user_detail.html';
            this.response.body = {
                isSelfProfile: false,
                isVirtualAccount: true,
                virtualAccount: {
                    uid: udoc._id,
                    uname: udoc.uname,
                    bio,
                    active: isActiveVirtual,
                    disabledAt: disabledAtIso,
                },
                udoc: virtualUdoc,
                virtualMindmaps,
                virtualProblems,
                virtualProblemTotal,
                canSendMessage: false,
                showSubmissionStats: false,
                showRankingStats: false,
                profileStats: null,
                sdoc: null,
                pdocs: [],
                tags: [],
                problemSetCompletions: [],
                knowledgeNodeCompletions: [],
                tdocs: [],
                daily: {},
            };
            this.UiContext.extraTitleContent = udoc.uname;
            return;
        }
        const isSelfProfile = this.user._id === uid;
        const [sdoc, recordStatistics] = await Promise.all([
            token.getMostRecentSessionByUid(uid, ['createAt', 'updateAt']),
            getUserRecordStatistics(
                RecordModel.coll,
                [RecordModel.RECORD_PRETEST, RecordModel.RECORD_GENERATE, RecordModel.RECORD_VERIFY],
                { domainId, uid },
            ),
        ]);
        const pdocs: ProblemDoc[] = [];
        const acInfo: Record<string, number> = {};
        let problemSetCompletions: ProfileCompletionItem[] = [];
        let knowledgeNodeCompletions: ProfileCompletionItem[] = [];
        const psdocs = await problem.getMultiStatus(domainId, { uid, status: STATUS.STATUS_ACCEPTED }).toArray();
        pdocs.push(
            ...Object.values(
                await problem.getListViewableAuthorized(
                    domainId,
                    psdocs.map((i) => i.docId),
                    this.user,
                    [...problem.PROJECTION_LIST, 'knowledgeNodeIds', 'managedAuthoring'],
                    false,
                    true,
                ),
            ),
        );
        for (const pdoc of pdocs) {
            for (const tag of pdoc.tag) {
                if (acInfo[tag]) acInfo[tag]++;
                else acInfo[tag] = 1;
            }
        }
        const tags = Object.entries(acInfo)
            .sort((a, b) => b[1] - a[1])
            .slice(0, 20);
        const visibleAcPids = new Set(pdocs.map((pdoc) => pdoc.docId));
        if (this.user.hasPerm(PERM.PERM_VIEW_PROBLEM) && this.user.hasPerm(PERM.PERM_VIEW_TRAINING)) {
            const listed = await training.getMulti(domainId, withProblemSetKind({}) as Filter<TrainingDoc>).toArray();
            const tsdict = await training.getListStatus(
                domainId,
                this.user._id,
                listed.map((tdoc) => tdoc.docId),
            );
            const enrollments = new Map<string, boolean>(
                Object.entries(tsdict).map(([key, status]) => [key, (status as { enroll?: number })?.enroll === 1]),
            );
            const decisions = await problemSetAccessService.evaluateMany(domainId, this.user, listed, enrollments);
            const published = await practiceIntegrityService.listLatestPublished(domainId);
            const integritySetIds = new Set(
                published.filter((revision) => revision.containerKind === 'problemSet').map((revision) => revision.containerId.toHexString()),
            );
            const discoverable = listed.filter((tdoc) => decisions.get(String(tdoc.docId))?.discoverable);
            problemSetCompletions = rankCompletionItems(
                await Promise.all(
                    discoverable.map(async (tdoc) => {
                        const integrity = integritySetIds.has(tdoc.docId.toHexString());
                        const scopedDonePids = new Set<number>();
                        if (integrity) {
                            const byScope = await contextualCompletionService.getCompletedByScope(domainId, uid, 'problemSet', tdoc.docId);
                            for (const pids of byScope.values()) {
                                for (const pid of pids) scopedDonePids.add(pid);
                            }
                        }
                        return {
                            id: tdoc.docId.toHexString(),
                            title: tdoc.title,
                            count: problemSetCompletionCount({
                                setPids: training.getPids(tdoc.dag),
                                visibleAcPids,
                                integrity,
                                scopedDonePids,
                            }),
                            href: this.url('training_detail', { tid: tdoc.docId }),
                        };
                    }),
                ),
            );
        }
        const mindmap = (global as any).Hydro?.model?.mindmap;
        if (this.user.hasPerm(PERM.PERM_VIEW_PROBLEM) && mindmap) {
            const publicNodes = await loadPublicProfileMindmapNodes(mindmap);
            if (publicNodes.length) {
                knowledgeNodeCompletions = knowledgeNodeCompletionCounts({ problems: pdocs, publicNodes });
            }
        }
        // `managedAuthoring` is read only to compute canonical mindmap completions.
        // Strip internal authoring workflow state before exposing `pdocs` on the public profile.
        for (const pdoc of pdocs) delete pdoc.managedAuthoring;
        const tsdocs = await ContestModel.getMultiStatus(domainId, { uid, attend: { $exists: true } })
            .project({ docId: 1 })
            .toArray();
        const tdocs = await loadVisibleAttendedContests(
            domainId,
            this.user,
            tsdocs.map((i) => i.docId),
        );
        // Daily submission heatmap — past ~53 weeks aligned to today.
        // Range: from the Sunday before "today - 364 days" up to today
        // (inclusive). Each cell is a YYYY-MM-DD string -> submission count.
        // Aggregation uses the ObjectId timestamp so no extra field is
        // needed, and the (domainId, uid) index covers the $match.
        const daily: Record<string, number> = {};
        try {
            const endDay = new Date();
            endDay.setHours(23, 59, 59, 999);
            const startDay = new Date(endDay);
            startDay.setDate(startDay.getDate() - 364);
            startDay.setHours(0, 0, 0, 0);
            const minId = ObjectId.createFromTime(Math.floor(startDay.getTime() / 1000));
            const heatmapMatch = {
                ...userRecordStatisticsPipeline(
                    [RecordModel.RECORD_PRETEST, RecordModel.RECORD_GENERATE, RecordModel.RECORD_VERIFY],
                    { domainId, uid },
                )[0].$match,
                _id: { $gte: minId },
            };
            const rows = await RecordModel.coll
                .aggregate([
                    { $match: heatmapMatch },
                    {
                        $group: {
                            _id: {
                                $dateToString: {
                                    format: '%Y-%m-%d',
                                    date: { $toDate: '$_id' },
                                    // Use the user's configured timeZone when valid, falling back to Asia/Shanghai.
                                    timezone: resolveValidTimeZone(udoc.timeZone),
                                },
                            },
                            count: { $sum: 1 },
                        },
                    },
                ])
                .toArray();
            for (const r of rows) daily[r._id as string] = r.count as number;
        } catch (e) {
            // Heatmap is non-critical: if aggregation fails (e.g. permissions),
            // we just render an empty grid rather than blowing up the page.
        }

        this.response.template = 'user_detail.html';
        this.response.body = {
            isSelfProfile,
            udoc,
            profileStats: profileStatisticsPayload(recordStatistics, { rp: udoc.rp, rank: udoc.rank }),
            sdoc,
            pdocs,
            tags,
            problemSetCompletions,
            knowledgeNodeCompletions,
            tdocs,
            daily,
        };
        const solutionViewMode = userSolutionViewMode(this.user);
        if (solutionViewMode !== 'none') {
            const { viewablePids, pdict } = await resolveViewableUserSolutionProblems(
                {
                    listSolutionParentIds: (d, targetUid) => SolutionModel.getParentIdsByUser(d, targetUid),
                    getViewableProblems: (d, pids, viewer, projection) =>
                        problem.getListViewableAuthorized(d, pids, viewer, [...projection], false, true),
                    getAcceptedProblemIds: async (d, viewerUid, pids) => {
                        const rows = await problem
                            .getMultiStatus(d, { uid: viewerUid, status: ACCEPTED_SOLUTION_STATUS, docId: { $in: pids } })
                            .project({ docId: 1 })
                            .toArray();
                        return rows.map((row) => row.docId);
                    },
                    projection: problem.PROJECTION_LIST,
                },
                domainId,
                uid,
                this.user,
            );
            const solutionDocs = viewablePids.length
                ? await SolutionModel.getByUser(domainId, uid, viewableSolutionFilter(viewablePids))
                      .project(USER_SOLUTION_SUMMARY_PROJECTION)
                      .limit(10)
                      .toArray()
                : [];
            const summaries = solutionDocs.map((doc) => projectUserSolutionSummary(doc));
            this.response.body.psdocs = summaries;
            this.response.body.pdict = pickProblemDictForSolutions(pdict, summaries);
        }
        this.UiContext.extraTitleContent = udoc.uname;
    }
}

class UserSolutionListHandler extends Handler {
    @param('uid', Types.Int)
    @param('page', Types.PositiveInt, true)
    async get(domainId: string, uid: number, page = 1) {
        if (userSolutionViewMode(this.user) === 'none') {
            this.checkPerm(PERM.PERM_VIEW_PROBLEM_SOLUTION);
        }
        if (uid === 0) throw new UserNotFoundError(0);
        const udoc = await user.getById(domainId, uid);
        if (!udoc) throw new UserNotFoundError(uid);
        if (isVirtualAccountDoc(udoc)) {
            this.response.template = 'user_solutions.html';
            this.response.body = {
                isVirtualAccount: true,
                udoc: { _id: udoc._id, uname: udoc.uname, role: 'virtual', isVirtual: true },
                psdocs: [],
                pdict: {},
                page: 1,
                pageCount: 0,
                count: 0,
            };
            this.UiContext.extraTitleContent = `${udoc.uname} 的题解`;
            return;
        }
        const { viewablePids, pdict } = await resolveViewableUserSolutionProblems(
            {
                listSolutionParentIds: (d, targetUid) => SolutionModel.getParentIdsByUser(d, targetUid),
                getViewableProblems: (d, pids, viewer, projection) =>
                    problem.getListViewableAuthorized(d, pids, viewer, [...projection], false, true),
                getAcceptedProblemIds: async (d, viewerUid, pids) => {
                    const rows = await problem
                        .getMultiStatus(d, { uid: viewerUid, status: ACCEPTED_SOLUTION_STATUS, docId: { $in: pids } })
                        .project({ docId: 1 })
                        .toArray();
                    return rows.map((row) => row.docId);
                },
                projection: problem.PROJECTION_LIST,
            },
            domainId,
            uid,
            this.user,
        );
        const [solutionDocs, pageCount, count] = viewablePids.length
            ? await this.paginate(
                  SolutionModel.getByUser(domainId, uid, viewableSolutionFilter(viewablePids)).project(USER_SOLUTION_SUMMARY_PROJECTION),
                  page,
                  'solution',
              )
            : [[], 0, 0];
        const psdocs = solutionDocs.map((doc) => projectUserSolutionSummary(doc));
        this.response.template = 'user_solutions.html';
        this.response.body = {
            udoc: { _id: udoc._id, uname: udoc.uname },
            psdocs,
            pdict: pickProblemDictForSolutions(pdict, psdocs),
            page,
            pageCount,
            count,
        };
        this.UiContext.extraTitleContent = `${udoc.uname} 的题解`;
    }
}

export class UserDeleteHandler extends Handler {
    private getDeleteScheduleId() {
        return this.user.del ?? this.user._udoc?.del;
    }

    private async hasActiveDeleteSchedule(): Promise<boolean> {
        const delId = this.getDeleteScheduleId();
        if (!delId) return false;
        const schedule = await ScheduleModel.get(delId);
        if (schedule) return true;
        await user.setById(this.user._id, undefined, { del: '' });
        delete this.user.del;
        if (this.user._udoc) delete this.user._udoc.del;
        return false;
    }

    async get() {
        if (await this.hasActiveDeleteSchedule()) {
            this.response.template = 'user_delete_pending.html';
            this.response.body = { pending: true, scheduleId: this.getDeleteScheduleId() };
            return;
        }
        this.response.template = 'user_delete.html';
        this.response.body = {
            pending: false,
            graceDays: 7,
            actionUrl: this.url('user_delete'),
            guidance: '提交当前密码确认后，账号将在 7 天宽限期结束后执行删除清理。',
        };
    }

    async post({ password }) {
        if (typeof password !== 'string' || !password) throw new ValidationError('password');
        await this.user.checkPassword(password);
        if (await this.hasActiveDeleteSchedule()) {
            this.response.template = 'user_delete_pending.html';
            return;
        }
        await assertUserHasNoSharedAssets(this.user._id);
        const tid = await ScheduleModel.add({
            executeAfter: moment().add(7, 'days').toDate(),
            type: 'schedule',
            subType: 'script',
            id: 'cleanUserEffect',
            args: { uid: this.user._id },
        });
        await user.setById(this.user._id, { del: tid });
        this.response.template = 'user_delete_pending.html';
    }
}

class OauthHandler extends Handler {
    noCheckPermView = true;

    @param('type', Types.Key)
    @param('redirect', Types.String, true)
    async get(domainId: string, type: string, redirect = '') {
        const signing = authSigningReturn(this);
        if (!signing) this.session.oauthRedirect = safeRedirect(redirect, '');
        await this.ctx.oauth.providers[type]?.get.call(this);
        if (signing) {
            if (typeof this.response.redirect !== 'string') {
                throw new ValidationError('collectSign', null, localizedErrorText`此第三方登录暂不支持签署回跳，请使用账号密码登录后重新打开签署链接。`);
            }
            const state = new URL(this.response.redirect).searchParams.get('state');
            const stateDoc = state && await token.get(state, token.TYPE_OAUTH);
            if (!stateDoc) throw new ValidationError('collectSign', null, localizedErrorText`第三方登录缺少有效状态，无法继续签署。`);
            await token.update(state, token.TYPE_OAUTH, 600, {
                signingReturn: signing.path, signingDomainId: domainId, signingProvider: type,
            });
        }
    }
}

class OauthCallbackHandler extends Handler {
    noCheckPermView = true;

    async get(args: any) {
        const provider = this.ctx.oauth.providers[args.type];
        if (!provider) throw new UserFacingError(localizedErrorText`Oauth type`);
        await this.limitRate('oauth_callback', 60, 5);
        const state = typeof args.state === 'string' ? await token.get(args.state, token.TYPE_OAUTH) : null;
        const signing = state && tokenSigningReturn(state);
        if (signing && (state.signingProvider !== args.type || state.expireAt.getTime() <= Date.now())) throw new ValidationError('collectSign');
        const signingPath = signing && parseCollectSigningReturn(
            this.url('collect_sign', { domainId: signing.domainId, id: signing.requestId }), signing.domainId,
        ).path;
        const r = await provider.callback.call(this, args);
        const ids = Array.isArray(r._id) ? r._id : [r._id];
        const existing = await Promise.all(ids.map((id) => this.ctx.oauth.get(args.type, id)));
        const oauthRedirect = this.session.oauthRedirect;
        this.session.oauthRedirect = null;
        if (!signing && this.session.oauthBind === args.type) {
            this.session.oauthBind = null;
            if (!this.user?._id || !this.user.hasPriv(PRIV.PRIV_USER_PROFILE) || isVirtualAccountDoc(this.user)) {
                throw new ForbiddenError();
            }
            if (existing.some((id) => id && id !== this.user._id)) {
                throw new BadRequestError(localizedErrorText`Already binded to another account`);
            }
            this.response.redirect = safeRedirect(oauthRedirect, this.url('home_security'));
            await Promise.all(ids.map((i) => this.ctx.oauth.set(args.type, i, this.user._id)));
            return;
        }
        const effective = existing.find((i) => i);

        if (effective) {
            const udoc = await user.getById('system', effective);
            if (!udoc) throw new UserNotFoundError(effective);
            if (isVirtualAccountDoc(udoc)) throw new ForbiddenError(localizedErrorText`虚拟账号不允许登录`);
            if (!udoc.hasPriv(PRIV.PRIV_USER_PROFILE)) throw new BlacklistedError(udoc.uname, udoc.banReason);
            if (await blockNormalBrowserLoginIfNeeded.call(this, signing?.domainId || this.domain?._id || args.domainId || 'system', udoc)) return;
            await successfulAuth.call(this, udoc);
            this.response.redirect = signingPath || safeRedirect(oauthRedirect, this.url('homepage'));
            return;
        }
        const udoc = r.email ? await user.getByEmail('system', r.email) : null;
        if (udoc) {
            if (isVirtualAccountDoc(udoc)) throw new ForbiddenError(localizedErrorText`虚拟账号不允许登录`);
            if (!udoc.hasPriv(PRIV.PRIV_USER_PROFILE)) throw new BlacklistedError(udoc.uname, udoc.banReason);
            await Promise.all(ids.map((i) => this.ctx.oauth.set(args.type, i, udoc._id)));
            if (await blockNormalBrowserLoginIfNeeded.call(this, signing?.domainId || this.domain?._id || args.domainId || 'system', udoc)) return;
            await successfulAuth.call(this, udoc);
            this.response.redirect = signingPath || safeRedirect(oauthRedirect, this.url('homepage'));
            return;
        }
        if (!provider.canRegister) throw new ForbiddenError(localizedErrorText`No binded account found`);
        this.checkPriv(PRIV.PRIV_REGISTER_USER);
        let username = '';
        r.uname ||= [];
        const mailDomain = r.email.split('@')[1];
        if (await BlackListModel.get(`mail::${mailDomain}`)) throw new BlacklistedError(mailDomain);
        for (const uname of r.uname) {
            const nudoc = await user.getByUname('system', uname);
            if (!nudoc) {
                username = uname;
                break;
            }
        }
        const set: Partial<Udoc> = { ...r.set };
        if (r.bio) set.bio = r.bio;
        if (r.viewLang) set.viewLang = r.viewLang;
        if (r.avatar) set.avatar = r.avatar;
        const [t] = await token.add(token.TYPE_REGISTRATION, system.get('session.unsaved_expire_seconds'), {
            mail: r.email,
            username,
            redirect: this.domain.registerRedirect,
            ...(signing ? { signingReturn: signingPath, signingDomainId: signing.domainId } : {}),
            set,
            setInDomain: r.setInDomain,
            identity: {
                provider: args.type,
                platform: args.type,
                id: r._id,
            },
        });
        this.response.redirect = this.url('user_register_with_code', { code: t, ...(signing ? { domainId: signing.domainId } : {}) });
    }
}

const CONTEST_MODE_DEFAULT_LIMIT = 200;
const CONTEST_MODE_MAX_LIMIT = 500;

export class ContestModeHandler extends Handler {
    @param('page', Types.PositiveInt, true)
    @param('limit', Types.PositiveInt, true)
    async get(_domainId: string, page = 1, limit = CONTEST_MODE_DEFAULT_LIMIT) {
        const pageSize = Math.min(Math.max(1, limit), CONTEST_MODE_MAX_LIMIT);
        const filter: Filter<Udoc> = { loginip: { $gt: '' } };
        const [bindings, total] = await Promise.all([
            user
                .getMulti(filter)
                .sort({ loginip: 1, _id: 1 })
                .skip((page - 1) * pageSize)
                .limit(pageSize)
                .project<{ _id: number; loginip: string }>({ _id: 1, loginip: 1 })
                .toArray(),
            user.coll.countDocuments(filter),
        ]);
        const pcount = Math.ceil(total / pageSize);
        this.response.body = { bindings, page, pcount, total, limit: pageSize };
        this.response.template = 'contest_mode.html';
    }

    @param('uid', Types.Int, true)
    async postReset(domainId: string, uid: number) {
        if (uid) await user.setById(uid, {}, { loginip: '' });
        else {
            await user.coll.updateMany({}, { $unset: { loginip: 1 } });
            deleteUserCache(true);
        }
        this.back();
    }
}

export const inject = ['oauth'];

function resolveApiUserDomainId(c: any, requestedDomainId?: string): string {
    const authoritativeDomainId = typeof c?.domain?._id === 'string' && c.domain._id ? c.domain._id : undefined;
    if (authoritativeDomainId && requestedDomainId && requestedDomainId !== authoritativeDomainId) {
        throw new ForbiddenError(localizedErrorText`Cross-domain API access is forbidden.`);
    }
    return authoritativeDomainId || requestedDomainId;
}

const UserApi = {
    user: Query(
        Schema.object({
            id: Schema.number().step(1),
            uname: Schema.string(),
            mail: Schema.string(),
            domainId: Schema.string().required(),
        }),
        (c, arg) => {
            const domainId = resolveApiUserDomainId(c, arg.domainId);
            if (arg.id) return user.getById(domainId, arg.id);
            if (arg.mail) return user.getByEmail(domainId, arg.mail);
            if (arg.uname) return user.getByUname(domainId, arg.uname);
            return user.getById(domainId, c.user._id);
        },
    ),
    users: Query(
        Schema.object({
            ids: Schema.array(Schema.number().step(1)),
            auto: Schema.array(Schema.string()),
            search: Schema.string(),
            limit: Schema.number().step(1),
            exact: Schema.boolean(),
        }),
        async (c, arg) => {
            const domainId = resolveApiUserDomainId(c, arg.domainId);
            const auto = (arg.ids?.length && arg.ids) || arg.auto || [];
            if (auto.length) {
                const isExplicitIds = Boolean(arg.ids?.length);
                const maybeId = auto.filter((i) => !Number.isNaN(+i));
                const result = [];
                if (maybeId.length) {
                    const udocs = await user.getList(
                        domainId,
                        maybeId.map((i) => +i),
                    );
                    for (const i in udocs) udocs[i].avatarUrl = avatar(udocs[i].avatar);
                    for (const candidate of Object.values(udocs)) {
                        if (!isExplicitIds && isVirtualAccountDoc(candidate)) continue;
                        result.push(candidate);
                    }
                }
                const notFound = auto.filter((i) => !result.find((j) => j._id === +i));
                if (notFound.length > 50) return result; // reject if too many
                for (const i of notFound) {
                    const udoc = (await user.getByUname(domainId, i.toString())) || (await user.getByEmail(domainId, i.toString()));
                    if (udoc && !isVirtualAccountDoc(udoc)) result.push(udoc);
                }
                return result;
            }
            if (!arg.search) return [];
            const limit = Math.min(arg.limit || 10, 10);
            const canViewStudentIdentity = c.user.hasPerm(PERM.PERM_VIEW_USER_PRIVATE_INFO);
            const rawExact =
                (await user.getById(domainId, +arg.search)) ||
                (await user.getByUname(domainId, arg.search)) ||
                (await user.getByEmail(domainId, arg.search));
            const udoc = rawExact && !isVirtualAccountDoc(rawExact) ? rawExact : null;
            const udocs: User[] = arg.exact
                ? []
                : (await user.getPrefixList(domainId, arg.search, limit)).filter((candidate) => candidate && !isVirtualAccountDoc(candidate));
            if (udoc && !udocs.find((i) => i._id === udoc._id)) {
                udocs.pop();
                udocs.unshift(udoc);
            }
            const userbind = studentDirectory();
            if (!arg.exact && canViewStudentIdentity) {
                const studentMatches = await userbind.searchBoundStudents(domainId, arg.search, limit);
                const missingUids = studentMatches
                    .map((student) => student.boundUserId)
                    .filter((uid) => !udocs.some((candidate) => candidate._id === uid))
                    .slice(0, Math.max(0, limit - udocs.length));
                if (missingUids.length) {
                    const matchedUsers = await user.getList(domainId, missingUids);
                    for (const uid of missingUids) {
                        if (matchedUsers[uid]?._id === uid && !isVirtualAccountDoc(matchedUsers[uid])) udocs.push(matchedUsers[uid]);
                    }
                }
            }
            const students = canViewStudentIdentity
                ? await userbind.findStudentsByUserIds(
                      domainId,
                      udocs.map((candidate) => candidate._id),
                  )
                : {};
            for (const i in udocs) {
                udocs[i].avatarUrl = avatar(udocs[i].avatar);
            }
            return udocs.map((candidate) => {
                const student = students[String(candidate._id)];
                const serialized = candidate.serialize(c) as Record<string, unknown>;
                delete serialized.studentId;
                delete serialized.realName;
                delete serialized.school;
                return {
                    ...serialized,
                    avatarUrl: candidate.avatarUrl,
                    ...(student?.studentId ? { studentId: student.studentId } : {}),
                    ...(student?.realName ? { realName: student.realName } : {}),
                };
            });
        },
    ),
} as const;

declare module '@hydrooj/framework' {
    interface Apis {
        user: typeof UserApi;
    }
}

export async function apply(ctx: Context) {
    ctx.Route('user_login', '/login', UserLoginHandler);
    ctx.Route('user_oauth', '/oauth/:type/login', OauthHandler);
    ctx.Route('user_sudo', '/user/sudo', UserSudoHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('user_tfa', '/user/tfa', UserTFAHandler);
    ctx.Route('user_webauthn', '/user/webauthn', UserWebauthnHandler);
    ctx.Route('user_oauth_callback', '/oauth/:type/callback', OauthCallbackHandler);
    ctx.Route('user_register', '/register', UserRegisterHandler, PRIV.PRIV_REGISTER_USER);
    ctx.Route('user_register_with_code', '/register/:code', UserRegisterWithCodeHandler, PRIV.PRIV_REGISTER_USER);
    ctx.Route('user_logout', '/logout', UserLogoutHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('user_lostpass', '/lostpass', UserLostPassHandler);
    ctx.Route('user_lostpass_with_code', '/lostpass/:code', UserLostPassWithCodeHandler);
    ctx.Route('user_delete', '/user/delete', UserDeleteHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('user_solutions', '/user/:uid/solutions', UserSolutionListHandler);
    ctx.Route('user_detail', '/user/:uid', UserDetailHandler);
    if (system.get('server.contestmode')) {
        ctx.Route('contest_mode', '/contestmode', ContestModeHandler, PRIV.PRIV_EDIT_SYSTEM);
    }
    ctx.oauth.provide('mail', {
        text: 'Mail',
        name: 'mail',
        hidden: true,
        async get() {
            throw new NotFoundError();
        },
        async callback() {
            throw new NotFoundError();
        },
    });
    await ctx.inject(['api'], ({ api }) => {
        api.provide(UserApi);
    });
}
