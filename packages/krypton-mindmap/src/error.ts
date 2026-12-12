import { CreateError as Err, localizedErrorText, UserFacingError } from 'hydrooj';

/** A user-correctable malformed mindmap request. */
export const MindmapRequestError = Err(
    'MindmapRequestError',
    UserFacingError,
    function (this: { params: unknown[] }) {
        return String(this.params[0] || '导图请求无效');
    },
    400,
);

export class MindmapNotMergedError extends MindmapRequestError {
    name = 'MindmapNotMergedError';

    constructor() {
        super(localizedErrorText`知识图谱尚未合并，请先运行 mindmap:merge-courses`);
    }
}

/** A stale edit or a mutation blocked by the live tree/reference state. */
export const MindmapConflictError = Err(
    'MindmapConflictError',
    UserFacingError,
    function (this: { params: unknown[] }) {
        return String(this.params[0] || '导图已发生变化，请刷新后重试');
    },
    409,
);
