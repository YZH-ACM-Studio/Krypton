export const PERM = {
    PERM_NONE: 0n,

    // Domain Settings
    PERM_VIEW: 1n << 0n,
    PERM_EDIT_DOMAIN: 1n << 1n,
    /** @deprecated use PERM_VIEW_USER_PRIVATE_INFO instead */
    PERM_VIEW_DISPLAYNAME: 1n << 67n,
    PERM_VIEW_USER_PRIVATE_INFO: 1n << 67n,
    PERM_MOD_BADGE: 1n << 2n,

    // Problem
    PERM_CREATE_PROBLEM: 1n << 4n,
    PERM_EDIT_PROBLEM: 1n << 5n,
    PERM_EDIT_PROBLEM_SELF: 1n << 6n,
    PERM_VIEW_PROBLEM: 1n << 7n,
    PERM_VIEW_PROBLEM_HIDDEN: 1n << 8n,
    PERM_SUBMIT_PROBLEM: 1n << 9n,
    PERM_READ_PROBLEM_DATA: 1n << 10n,

    // Record
    PERM_VIEW_RECORD: 1n << 70n,
    PERM_READ_RECORD_CODE: 1n << 12n,
    PERM_READ_RECORD_CODE_ACCEPT: 1n << 66n,
    PERM_REJUDGE_PROBLEM: 1n << 13n,
    PERM_REJUDGE: 1n << 14n,

    // Problem Solution
    PERM_VIEW_PROBLEM_SOLUTION: 1n << 15n,
    PERM_VIEW_PROBLEM_SOLUTION_ACCEPT: 1n << 65n,
    PERM_CREATE_PROBLEM_SOLUTION: 1n << 16n,
    PERM_VOTE_PROBLEM_SOLUTION: 1n << 17n,
    PERM_EDIT_PROBLEM_SOLUTION: 1n << 18n,
    PERM_EDIT_PROBLEM_SOLUTION_SELF: 1n << 19n,
    PERM_DELETE_PROBLEM_SOLUTION: 1n << 20n,
    PERM_DELETE_PROBLEM_SOLUTION_SELF: 1n << 21n,
    PERM_REPLY_PROBLEM_SOLUTION: 1n << 22n,
    PERM_EDIT_PROBLEM_SOLUTION_REPLY_SELF: 1n << 24n,
    PERM_DELETE_PROBLEM_SOLUTION_REPLY: 1n << 25n,
    PERM_DELETE_PROBLEM_SOLUTION_REPLY_SELF: 1n << 26n,

    // Discussion
    PERM_VIEW_DISCUSSION: 1n << 27n,
    PERM_CREATE_DISCUSSION: 1n << 28n,
    PERM_HIGHLIGHT_DISCUSSION: 1n << 29n,
    PERM_PIN_DISCUSSION: 1n << 61n,
    PERM_EDIT_DISCUSSION: 1n << 30n,
    PERM_EDIT_DISCUSSION_SELF: 1n << 31n,
    PERM_DELETE_DISCUSSION: 1n << 32n,
    PERM_DELETE_DISCUSSION_SELF: 1n << 33n,
    PERM_REPLY_DISCUSSION: 1n << 34n,
    PERM_ADD_REACTION: 1n << 62n,
    PERM_EDIT_DISCUSSION_REPLY_SELF: 1n << 36n,
    PERM_DELETE_DISCUSSION_REPLY: 1n << 38n,
    PERM_DELETE_DISCUSSION_REPLY_SELF: 1n << 39n,
    PERM_DELETE_DISCUSSION_REPLY_SELF_DISCUSSION: 1n << 40n,
    PERM_LOCK_DISCUSSION: 1n << 64n,

    // Contest
    PERM_VIEW_CONTEST: 1n << 41n,
    PERM_VIEW_CONTEST_SCOREBOARD: 1n << 42n,
    PERM_VIEW_CONTEST_HIDDEN_SCOREBOARD: 1n << 43n,
    PERM_CREATE_CONTEST: 1n << 44n,
    PERM_ATTEND_CONTEST: 1n << 45n,
    PERM_EDIT_CONTEST: 1n << 50n,
    PERM_EDIT_CONTEST_SELF: 1n << 51n,
    PERM_VIEW_HIDDEN_CONTEST: 1n << 68n,

    // Homework
    PERM_VIEW_HOMEWORK: 1n << 52n,
    PERM_VIEW_HOMEWORK_SCOREBOARD: 1n << 53n,
    PERM_VIEW_HOMEWORK_HIDDEN_SCOREBOARD: 1n << 54n,
    PERM_CREATE_HOMEWORK: 1n << 55n,
    PERM_ATTEND_HOMEWORK: 1n << 56n,
    PERM_EDIT_HOMEWORK: 1n << 57n,
    PERM_EDIT_HOMEWORK_SELF: 1n << 58n,
    PERM_VIEW_HIDDEN_HOMEWORK: 1n << 69n,

    // Training
    PERM_VIEW_TRAINING: 1n << 46n,
    PERM_CREATE_TRAINING: 1n << 47n,
    PERM_EDIT_TRAINING: 1n << 48n,
    PERM_PIN_TRAINING: 1n << 63n,
    PERM_EDIT_TRAINING_SELF: 1n << 49n,

    // Ranking
    PERM_VIEW_RANKING: 1n << 59n,

    // Tasks (krypton-tasks)
    PERM_VIEW_TASKS: 1n << 71n,
    PERM_CREATE_TASK: 1n << 72n,
    PERM_MANAGE_TASKS: 1n << 73n,

    // Krypton: problem bank listing (the /p page). Problem *detail* access is
    // still governed by canViewBy; this only gates the bank browsing UI.
    PERM_VIEW_PROBLEM_BANK: 1n << 74n,

    // Krypton: rankboard (荣誉榜). IMPORT = data ops (import awards, edit
    // persons, upload photos); MANAGE = structural ops (award types, scoring
    // config, deletes).
    PERM_RANKBOARD_IMPORT: 1n << 75n,
    PERM_RANKBOARD_MANAGE: 1n << 76n,

    // Krypton: userbind student-record data ops (import students, manage
    // group membership). Structural ops (delete school/group) stay admin.
    PERM_USERBIND_MANAGE_STUDENTS: 1n << 77n,

    // Krypton: course module (docType 40 with kind='course').
    PERM_CREATE_COURSE: 1n << 78n,
    PERM_EDIT_COURSE: 1n << 79n,

    // Krypton: create a hidden, managed programming draft only. This does
    // not grant problem-bank enumeration or any other problem kind.
    PERM_CREATE_PROGRAMMING_DRAFT: 1n << 80n,

    // Krypton: examination infrastructure. CREATE is the school-scoped
    // teacher capability; MANAGE is the explicit cross-event domain role.
    PERM_CREATE_EXAM_EVENT: 1n << 81n,
    PERM_MANAGE_EXAM_INFRASTRUCTURE: 1n << 82n,

    // Krypton: create and manage redemption codes for problem sets/courses.
    PERM_CREATE_REDEMPTION_CODE: 1n << 83n,

    // Krypton: file collections. CREATE is the teacher capability; MANAGE is
    // the explicit domain-wide role.
    PERM_CREATE_COLLECT: 1n << 84n,
    PERM_MANAGE_COLLECT: 1n << 85n,

    // Krypton: teachers manage their own user groups and their members.
    PERM_MANAGE_OWN_USER_GROUP: 1n << 86n,

    // Placeholder
    PERM_ALL: -1n,
    PERM_BASIC: 0n,
    PERM_DEFAULT: 0n,
    PERM_ADMIN: -1n,
    PERM_STUDENT: 0n,
    PERM_TEACHER: 0n,

    PERM_NEVER: 1n << 60n,
};

PERM.PERM_BASIC =
    PERM.PERM_VIEW |
    PERM.PERM_VIEW_PROBLEM |
    PERM.PERM_VIEW_PROBLEM_SOLUTION |
    PERM.PERM_VIEW_PROBLEM_SOLUTION_ACCEPT |
    PERM.PERM_VIEW_DISCUSSION |
    PERM.PERM_VIEW_CONTEST |
    PERM.PERM_VIEW_CONTEST_SCOREBOARD |
    PERM.PERM_VIEW_HOMEWORK |
    PERM.PERM_VIEW_HOMEWORK_SCOREBOARD |
    PERM.PERM_VIEW_TRAINING |
    PERM.PERM_VIEW_RANKING |
    PERM.PERM_VIEW_TASKS |
    PERM.PERM_VIEW_RECORD;

PERM.PERM_DEFAULT =
    PERM.PERM_VIEW |
    PERM.PERM_VIEW_USER_PRIVATE_INFO |
    PERM.PERM_VIEW_PROBLEM |
    PERM.PERM_EDIT_PROBLEM_SELF |
    PERM.PERM_SUBMIT_PROBLEM |
    PERM.PERM_VIEW_PROBLEM_SOLUTION |
    PERM.PERM_VIEW_PROBLEM_SOLUTION_ACCEPT |
    PERM.PERM_CREATE_PROBLEM_SOLUTION |
    PERM.PERM_VOTE_PROBLEM_SOLUTION |
    PERM.PERM_EDIT_PROBLEM_SOLUTION_SELF |
    PERM.PERM_DELETE_PROBLEM_SOLUTION_SELF |
    PERM.PERM_REPLY_PROBLEM_SOLUTION |
    PERM.PERM_EDIT_PROBLEM_SOLUTION_REPLY_SELF |
    PERM.PERM_DELETE_PROBLEM_SOLUTION_REPLY_SELF |
    PERM.PERM_VIEW_DISCUSSION |
    PERM.PERM_CREATE_DISCUSSION |
    PERM.PERM_EDIT_DISCUSSION_SELF |
    PERM.PERM_REPLY_DISCUSSION |
    PERM.PERM_ADD_REACTION |
    PERM.PERM_EDIT_DISCUSSION_REPLY_SELF |
    PERM.PERM_DELETE_DISCUSSION_REPLY_SELF |
    PERM.PERM_DELETE_DISCUSSION_REPLY_SELF_DISCUSSION |
    PERM.PERM_VIEW_CONTEST |
    PERM.PERM_VIEW_CONTEST_SCOREBOARD |
    PERM.PERM_ATTEND_CONTEST |
    PERM.PERM_EDIT_CONTEST_SELF |
    PERM.PERM_VIEW_HOMEWORK |
    PERM.PERM_VIEW_HOMEWORK_SCOREBOARD |
    PERM.PERM_ATTEND_HOMEWORK |
    PERM.PERM_EDIT_HOMEWORK_SELF |
    PERM.PERM_VIEW_TRAINING |
    PERM.PERM_CREATE_TRAINING |
    PERM.PERM_EDIT_TRAINING_SELF |
    PERM.PERM_SUBMIT_PROBLEM |
    PERM.PERM_CREATE_PROBLEM_SOLUTION |
    PERM.PERM_VOTE_PROBLEM_SOLUTION |
    PERM.PERM_REPLY_PROBLEM_SOLUTION |
    PERM.PERM_CREATE_DISCUSSION |
    PERM.PERM_REPLY_DISCUSSION |
    PERM.PERM_ATTEND_CONTEST |
    PERM.PERM_CREATE_TRAINING |
    PERM.PERM_ATTEND_HOMEWORK |
    PERM.PERM_VIEW_RANKING |
    PERM.PERM_VIEW_TASKS |
    PERM.PERM_VIEW_RECORD;

PERM.PERM_ADMIN = PERM.PERM_ALL;

// Krypton four-tier roles (see docs/PLAN-2026-07-02-teacher-tasklist.md §1).
//
// 学生 — PERM_DEFAULT minus training creation (courses/trainings are authored
// by teachers; problem bank browsing is intentionally NOT granted — the bank
// page is teacher+ only, students reach problems via 导图/训练/比赛).
// NOTE: not wired into BUILTIN_ROLES — the production `default` role is
// tightened by an explicit role write at deploy time (PLAN §14), so upstream
// domains keep vanilla PERM_DEFAULT semantics until then.
PERM.PERM_STUDENT = PERM.PERM_DEFAULT & ~PERM.PERM_CREATE_TRAINING;

// 教师 — everything a student has, plus authoring (problems / contests /
// homework / courses), student-data ops, and reading student submissions.
// Practice creation and task creation are not included. PERM_DEFAULT still
// carries PERM_CREATE_TRAINING, so that bit is cleared here.
// Structural / destructive ops stay with admin. Rankboard import/manage
// are not teacher capabilities; honor data is an admin-only workbench.
// Deliberately NOT granted: PERM_READ_PROBLEM_DATA (owning a problem already
// covers downloading its own testdata — the global bit would let any teacher
// pull another teacher's unpublished contest data).
PERM.PERM_TEACHER = (
    PERM.PERM_DEFAULT |
    PERM.PERM_CREATE_PROBLEM |
    PERM.PERM_VIEW_PROBLEM_HIDDEN |
    PERM.PERM_VIEW_PROBLEM_BANK |
    PERM.PERM_CREATE_CONTEST |
    PERM.PERM_VIEW_CONTEST_HIDDEN_SCOREBOARD |
    PERM.PERM_CREATE_HOMEWORK |
    PERM.PERM_VIEW_HOMEWORK_HIDDEN_SCOREBOARD |
    PERM.PERM_CREATE_COURSE |
    PERM.PERM_READ_RECORD_CODE |
    PERM.PERM_REJUDGE_PROBLEM |
    PERM.PERM_USERBIND_MANAGE_STUDENTS |
    PERM.PERM_CREATE_EXAM_EVENT |
    PERM.PERM_CREATE_REDEMPTION_CODE |
    PERM.PERM_CREATE_COLLECT |
    PERM.PERM_MANAGE_OWN_USER_GROUP
) & ~PERM.PERM_CREATE_TRAINING & ~PERM.PERM_CREATE_TASK;

export const PRIV = {
    PRIV_NONE: 0,
    PRIV_MOD_BADGE: 1 << 25,
    /** Manage all global public knowledge mindmaps (/admin/mindmap). */
    PRIV_MANAGE_PUBLIC_MINDMAP: 1 << 26,
    PRIV_EDIT_SYSTEM: 1 << 0, // renamed from PRIV_SET_PRIV
    PRIV_SET_PERM: 1 << 1,
    PRIV_USER_PROFILE: 1 << 2,
    PRIV_REGISTER_USER: 1 << 3,
    PRIV_READ_PROBLEM_DATA: 1 << 4,
    PRIV_READ_RECORD_CODE: 1 << 7,
    PRIV_VIEW_HIDDEN_RECORD: 1 << 8,
    PRIV_JUDGE: 1 << 9, // (renamed)
    PRIV_CREATE_DOMAIN: 1 << 10,
    PRIV_VIEW_ALL_DOMAIN: 1 << 11,
    PRIV_MANAGE_ALL_DOMAIN: 1 << 12,
    PRIV_REJUDGE: 1 << 13,
    PRIV_VIEW_USER_SECRET: 1 << 14,
    PRIV_VIEW_JUDGE_STATISTICS: 1 << 15,
    PRIV_UNLIMITED_ACCESS: 1 << 22,
    PRIV_VIEW_SYSTEM_NOTIFICATION: 1 << 23,
    PRIV_SEND_MESSAGE: 1 << 24,
    PRIV_CREATE_FILE: 1 << 16,
    PRIV_UNLIMITED_QUOTA: 1 << 17,
    PRIV_DELETE_FILE: 1 << 18,

    PRIV_ALL: -1,
    PRIV_DEFAULT: 0,
    PRIV_NEVER: 1 << 20,
};

export const PRIV_DESCRIPTIONS: Readonly<Record<string, { zh: string; en: string }>> = Object.freeze({
    PRIV_EDIT_SYSTEM: { zh: '系统管理', en: 'Edit system settings and manage site administration' },
    PRIV_SET_PERM: { zh: '配置域权限', en: 'Configure domain permissions' },
    PRIV_USER_PROFILE: { zh: '用户登录与资料', en: 'Sign in and use user profile' },
    PRIV_REGISTER_USER: { zh: '注册新用户', en: 'Register new users' },
    PRIV_READ_PROBLEM_DATA: { zh: '读取题目数据', en: 'Read problem testdata' },
    PRIV_READ_RECORD_CODE: { zh: '查看评测代码', en: 'Read submission code' },
    PRIV_VIEW_HIDDEN_RECORD: { zh: '查看隐藏评测', en: 'View hidden records' },
    PRIV_JUDGE: { zh: '评测机权限', en: 'Judge daemon privilege' },
    PRIV_CREATE_DOMAIN: { zh: '创建域', en: 'Create domains' },
    PRIV_VIEW_ALL_DOMAIN: { zh: '查看全部域', en: 'View all domains' },
    PRIV_MANAGE_ALL_DOMAIN: { zh: '管理全部域', en: 'Manage all domains' },
    PRIV_REJUDGE: { zh: '全局重测', en: 'Rejudge submissions globally' },
    PRIV_VIEW_USER_SECRET: { zh: '查看用户隐私', en: 'View user secrets' },
    PRIV_VIEW_JUDGE_STATISTICS: { zh: '查看评测统计', en: 'View judge statistics' },
    PRIV_CREATE_FILE: { zh: '上传文件', en: 'Create uploaded files' },
    PRIV_UNLIMITED_QUOTA: { zh: '无限文件配额', en: 'Unlimited file quota' },
    PRIV_DELETE_FILE: { zh: '删除文件', en: 'Delete uploaded files' },
    PRIV_UNLIMITED_ACCESS: { zh: '免限流访问', en: 'Unlimited rate access' },
    PRIV_VIEW_SYSTEM_NOTIFICATION: { zh: '查看系统通知', en: 'View system notifications' },
    PRIV_SEND_MESSAGE: { zh: '发送私信', en: 'Send private messages' },
    PRIV_MOD_BADGE: { zh: '管理徽章', en: 'Manage badges' },
    PRIV_MANAGE_PUBLIC_MINDMAP: { zh: '管理公共知识导图', en: 'Manage public knowledge mindmaps' },
});

PRIV.PRIV_DEFAULT = PRIV.PRIV_USER_PROFILE + PRIV.PRIV_CREATE_FILE + PRIV.PRIV_SEND_MESSAGE;
