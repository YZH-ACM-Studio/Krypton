import { CreateError as Err, localizedErrorText, UserFacingError } from 'hydrooj';

/** A user-correctable malformed mindmap request (HTTP 400). */
export const MindmapRequestError = Err(
    'MindmapRequestError',
    UserFacingError,
    function (this: { params: unknown[] }) {
        return String(this.params[0] || '导图请求无效');
    },
    400,
);

/** A stale edit or a mutation blocked by live tree/reference/course state (HTTP 409). */
export const MindmapConflictError = Err(
    'MindmapConflictError',
    UserFacingError,
    function (this: { params: unknown[] }) {
        return String(this.params[0] || '导图已发生变化，请刷新后重试');
    },
    409,
);

/** Fail-closed gate when legacy unmigrated mindmap documents remain in MongoDB (HTTP 503). */
export const MindmapMigrationRequiredError = Err(
    'MindmapMigrationRequiredError',
    UserFacingError,
    function (this: { params: unknown[] }) {
        return String(this.params[0] || localizedErrorText`知识导图尚未完成多图迁移，请先执行 mindmap:migrate-v3`);
    },
    503,
);
