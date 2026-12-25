import {
    BadRequestError,
    CreateError as Err,
    ForbiddenError,
    HydroError,
    localizeErrorParameter,
    NotFoundError,
    UserFacingError,
} from '@hydrooj/framework';

export * from '@hydrooj/framework/error';
export const RemoteOnlineJudgeError = Err('RemoteOnlineJudgeError', UserFacingError, 'RemoteOnlineJudgeError', 500);
export const SendMailError = Err('SendMailError', UserFacingError, 'Failed to send mail to {0}. ({1})', 500);

export const AlreadyVotedError = Err('AlreadyVotedError', ForbiddenError, "You've already voted.");
export const BuiltinLoginError = Err('BuiltinLoginError', ForbiddenError, 'Builtin login is disabled.');
export const LoginError = Err('LoginError', ForbiddenError, 'Invalid password for user {0}.');
export const AccessDeniedError = Err('AccessDeniedError', ForbiddenError, 'Access denied.');
export const UserAlreadyExistError = Err('UserAlreadyExistError', ForbiddenError, 'User {0} already exists.');
export const InvalidTokenError = Err('InvalidTokenError', ForbiddenError, 'The {0} Token is invalid.');
export const BlacklistedError = Err('BlacklistedError', ForbiddenError, 'Address or user {0} is blacklisted.');
export const VerifyPasswordError = Err('VerifyPasswordError', ForbiddenError, "Passwords don't match.");
export const OpcountExceededError = Err(
    'OpcountExceededError',
    ForbiddenError,
    'Too frequent operations of {0} (limit: {2} operations in {1} seconds).',
);
const PermissionErrorBase = Err('PermissionError', ForbiddenError, "You don't have the required permission ({0}) in this domain.");

export class PermissionError extends PermissionErrorBase {
    constructor(...params: any[]) {
        super(...params);
        if (typeof this.params[0] === 'bigint') {
            const description = require('./model/builtin').PERMS.find(({ key }) => key === this.params[0])?.desc;
            if (description) localizeErrorParameter(this, 0, description);
        }
    }
}
export const PrivilegeError = Err('PrivilegeError', ForbiddenError, function (this: HydroError) {
    if (this.params.includes(global.Hydro.model.builtin.PRIV.PRIV_USER_PROFILE)) {
        return "You're not logged in.";
    }
    return "You don't have the required privilege.";
});
export const ContestNotAttendedError = Err('ContestNotAttendedError', ForbiddenError, "You haven't attended this contest yet.");
export const RequireProError = Err('RequireProError', ForbiddenError, 'RequireProError');
export const ContestAlreadyAttendedError = Err('ContestAlreadyAttendedError', ForbiddenError, "You've already attended this contest.");
export const ContestNotLiveError = Err('ContestNotLiveError', ForbiddenError, 'This contest is not live.');
export const ContestNotEndedError = Err('ContestNotEndedError', ForbiddenError, 'This contest is not ended.');
export const ContestClientRequiredError = Err('ContestClientRequiredError', ForbiddenError, 'This contest must be entered through the Qt Client.');
export const ContestClientFinishedError = Err('ContestClientFinishedError', ForbiddenError, 'You have actively ended this contest on the Qt Client.');
export const ContestScoreboardHiddenError = Err('ContestScoreboardHiddenError', ForbiddenError, 'Contest scoreboard is not visible.');
export const TrainingAlreadyEnrollError = Err('TrainingAlreadyEnrollError', ForbiddenError, "You've already enrolled this training.");
export const HomeworkNotLiveError = Err('HomeworkNotLiveError', ForbiddenError, 'This homework is not open.');
export const HomeworkNotAttendedError = Err('HomeworkNotAttendedError', ForbiddenError, "You haven't claimed this homework yet.");
export const RoleAlreadyExistError = Err('RoleAlreadyExistError', ForbiddenError, 'This role already exists.');
export const DomainAlreadyExistsError = Err('DomainAlreadyExistsError', ForbiddenError, 'The domain {0} already exists.');
export const DomainJoinForbiddenError = Err('DomainJoinForbiddenError', ForbiddenError, 'You are not allowed to join domain {0}. {1}');
export const DomainJoinAlreadyMemberError = Err(
    'DomainJoinAlreadyMemberError',
    ForbiddenError,
    'Failed to join the domain. You are already a member.',
);
export const InvalidJoinInvitationCodeError = Err('InvalidJoinInvitationCodeError', ForbiddenError, 'The invitation code you provided is invalid.');
export const CurrentPasswordError = Err('CurrentPasswordError', ForbiddenError, "Current password doesn't match.");
export const DiscussionLockedError = Err('DiscussionLockedError', ForbiddenError, 'The discussion is locked, you can not reply anymore.');
export const NotAssignedError = Err('NotAssignedError', ForbiddenError, 'You are not assigned to this {0}.');
export const FileLimitExceededError = Err('FileLimitExceededError', ForbiddenError, 'File {0} limit exceeded.');
export const FileUploadError = Err('FileUploadError', ForbiddenError, 'File upload failed.');
export const FileExistsError = Err('FileExistsError', ForbiddenError, 'File {0} already exists.');
export const HackFailedError = Err('HackFailedError', ForbiddenError, 'Hack failed: {0}');
export const ProblemAlreadyExistError = Err('ProblemAlreadyExistError', ForbiddenError, 'Problem {0} already exists.');
export const ProblemAlreadyUsedByContestError = Err(
    'ProblemAlreadyUsedByContestError',
    ForbiddenError,
    'Problem {0} is already used by contest {1}.',
);
export const ProblemStructureConflictError = Err(
    'ProblemStructureConflictError',
    UserFacingError,
    'Problem {0} has changed or its structure is locked. Reload and try again.',
    409,
);
export const ProblemTagConflictError = Err('ProblemTagConflictError', UserFacingError, 'Problem {0} tags changed. Reload and try again.', 409);
export const ProblemContributionConflictError = Err(
    'ProblemContributionConflictError',
    UserFacingError,
    'Problem {0} contribution state changed. Reload and try again.',
    409,
);
export const ProblemDataActiveContainerError = Err('ProblemDataActiveContainerError', UserFacingError, '题目 {0} 正在比赛或考试中使用：{1}。', 409);
export const ProblemWriteLockedError = Err(
    'ProblemWriteLockedError',
    UserFacingError,
    'This problem has an unfinished write and cannot be edited yet.',
    409,
);
export const ManagedProblemMetadataConflictError = Err(
    'ManagedProblemMetadataConflictError',
    UserFacingError,
    'Managed problem metadata changed ({0}). Reselect the affected item and try again.',
    409,
);
export const ManualGradeConflictError = Err(
    'ManualGradeConflictError',
    UserFacingError,
    'The submission or grade has changed. Reload the grading workspace and try again.',
    409,
);
export const AccountStateConflictError = Err(
    'AccountStateConflictError',
    UserFacingError,
    'Account state changed ({0}). Reload the account workspace and try again.',
    409,
);
export const DomainRolePermissionConflictError = Err(
    'DomainRolePermissionConflictError',
    UserFacingError,
    '角色 {0} 的权限已被其他操作修改，请刷新页面后重试。',
    409,
);
export const ContestTeamConflictError = Err(
    'ContestTeamConflictError',
    UserFacingError,
    'Contest team state changed ({0}). Reload and try again.',
    409,
);
export const CoursePortraitConflictError = Err(
    'CoursePortraitConflictError',
    UserFacingError,
    '画像配置已被其他页面更新，请刷新后重试',
    409,
);
export const TeachCollaboratorConflictError = Err(
    'TeachCollaboratorConflictError',
    UserFacingError,
    '协作者记录已变更，请刷新后重试。',
    409,
);
export const ProblemNotAllowPretestError = Err('ProblemNotAllowPretestError', ForbiddenError, 'Pretesting is not supported for {0}.');
export const ProblemNotAllowLanguageError = Err('ProblemNotAllowSubmitError', ForbiddenError, 'This language is not allowed to submit.');
export const ProblemNotAllowCopyError = Err('ProblemNotAllowCopyError', ForbiddenError, 'You are not allowed to copy this problem from {0} to {1}.');

export const PretestRejudgeFailedError = Err('PretestRejudgeFailedError', BadRequestError, 'Cannot rejudge a pretest record.');
export const HackRejudgeFailedError = Err('HackRejudgeFailedError', BadRequestError, 'Cannot rejudge a hack record.');
export const CannotDeleteSystemDomainError = Err('CannotDeleteSystemDomainError', BadRequestError, 'You are not allowed to delete system domain.');
export const OnlyOwnerCanDeleteDomainError = Err('OnlyOwnerCanDeleteDomainError', BadRequestError, 'You are not the owner of this domain.');
export const CannotEditSuperAdminError = Err('CannotEditSuperAdminError', BadRequestError, 'You are not allowed to edit super admin in web.');
export const ProblemConfigError = Err('ProblemConfigError', BadRequestError, 'Invalid problem config.');
export const ProblemIsReferencedError = Err('ProblemIsReferencedError', BadRequestError, 'Cannot {0} of a referenced problem.');
export const AuthOperationError = Err('AuthOperationError', BadRequestError, '{0} is already {1}.');

export const UserNotFoundError = Err('UserNotFoundError', NotFoundError, 'User {0} not found.');
export const NoProblemError = Err('NoProblemError', NotFoundError, 'No problem.');
export const RecordNotFoundError = Err('RecordNotFoundError', NotFoundError, 'Record {0} not found.');
export const ProblemDataNotFoundError = Err('ProblemDataNotFoundError', NotFoundError, 'Data of problem {0} not found.');
export const MessageNotFoundError = Err('MessageNotFoundError', NotFoundError, 'Message {0} not found.');
export const DocumentNotFoundError = Err('DocumentNotFoundError', NotFoundError, 'Document {2} not found.');

export const ProblemNotFoundError = Err('ProblemNotFoundError', DocumentNotFoundError, 'Problem {1} not found.');
export const SolutionNotFoundError = Err('SolutionNotFoundError', DocumentNotFoundError, 'Solution {1} not found.');
export const TrainingNotFoundError = Err('TrainingNotFoundError', DocumentNotFoundError, 'Training {1} not found.');
export const ContestNotFoundError = Err('ContestNotFoundError', DocumentNotFoundError, 'Contest {1} not found.');
export const DiscussionNotFoundError = Err('DiscussionNotFoundError', DocumentNotFoundError, 'Discussion {1} not found.');
export const DiscussionNodeNotFoundError = Err('DiscussionNodeNotFoundError', DocumentNotFoundError, 'Discussion node {1} not found.');

export const NotLaunchedByPM2Error = Err('NotLaunchedByPM2Error', BadRequestError, 'Not launched by PM2.');
