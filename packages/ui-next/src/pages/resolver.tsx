import { lazy, Suspense, type ComponentType, type LazyExoticComponent } from 'react';
import { useBootstrap } from '@/lib/bootstrap';

type PageComponent = ComponentType;
type LazyPageComponent = LazyExoticComponent<PageComponent>;

const PRELOAD_BY_COMPONENT = new WeakMap<PageComponent, () => Promise<unknown>>();

function lazyPage<M extends object, K extends keyof M>(
  load: () => Promise<M>,
  exportName: K,
): LazyPageComponent {
  const Component = lazy(async () => {
    const mod = await load();
    return { default: mod[exportName] as PageComponent };
  });
  PRELOAD_BY_COMPONENT.set(Component, load);
  return Component;
}

const loadAdmin = () => import('@/pages/admin');
const loadAdminAccounts = () => import('@/pages/admin-accounts');
const loadAdminCollect = () => import('@/pages/admin-collect');
const loadAdminTasks = () => import('@/pages/admin-tasks');
const loadAuth = () => import('@/pages/auth');
const loadBasicObjectiveEditors = () => import('@/pages/basic-objective-editors');
const loadBlog = () => import('@/pages/blog');
const loadCollect = () => import('@/pages/collect');
const loadContestManage = () => import('@/pages/contest-manage');
const loadContests = () => import('@/pages/contests');
const loadCourse = () => import('@/pages/course');
const loadDiscussions = () => import('@/pages/discussions');
const loadDiscussionManage = () => import('@/pages/discussion-manage');
const loadDomainManage = () => import('@/pages/domain-manage');
const loadDomainMisc = () => import('@/pages/domain-misc');
const loadDomainPermission = () => import('@/pages/domain-permission-workspace');
const loadError = () => import('@/pages/error');
const loadExamInfra = () => import('@/pages/exam-infrastructure');
const loadHomework = () => import('@/pages/homework');
const loadPluginPages = () => import('@/pages/plugin-pages');
const loadProblemManage = () => import('@/pages/problem-manage');
const loadRankboard = () => import('@/pages/rankboard');
const loadRankboardAdmin = () => import('@/pages/rankboard/admin');
const loadRecords = () => import('@/pages/records');
const loadStructuredCodeEditors = () => import('@/pages/structured-code-editors');
const loadSudo = () => import('@/pages/sudo');
const loadSystemManage = () => import('@/pages/system-manage');
const loadTasks = () => import('@/pages/tasks');
const loadLegacyRedirect = () => import('@/pages/teach/legacy-redirect');
const loadTeachMindmaps = () => import('@/pages/teach/mindmaps');
const loadTraining = () => import('@/pages/training');
const loadUserbind = () => import('@/pages/userbind');
const loadUserbindClasssignin = () => import('@/pages/userbind/classsignin-panel');
const loadTeacherGroups = () => import('@/pages/userbind/teacher-groups');
const loadVigil = () => import('@/pages/vigil');
const loadVirtualContest = () => import('@/pages/virtual-contest');
const loadWiki = () => import('@/pages/wiki');

const AdminAccountDetailPage = lazyPage(loadAdminAccounts, 'AdminAccountDetailPage');
const AdminAccountsPage = lazyPage(loadAdminAccounts, 'AdminAccountsPage');
const AdminTeachersPage = lazyPage(() => import('@/pages/admin-teachers'), 'AdminTeachersPage');
const DomainDashboardPage = lazyPage(loadAdmin, 'DomainDashboardPage');
const ManageDashboardPage = lazyPage(loadAdmin, 'ManageDashboardPage');
const StatusPage = lazyPage(loadAdmin, 'StatusPage');
const AdminCollectEditPage = lazyPage(loadAdminCollect, 'AdminCollectEditPage');
const AdminCollectListPage = lazyPage(loadAdminCollect, 'AdminCollectListPage');
const AdminCollectStatsPage = lazyPage(loadAdminCollect, 'AdminCollectStatsPage');
const AdminDropboxPage = lazyPage(() => import('@/pages/admin-dropbox'), 'AdminDropboxPage');
const AdminTasksAssignPage = lazyPage(loadAdminTasks, 'AdminTasksAssignPage');
const AdminTasksCandidatesPage = lazyPage(loadAdminTasks, 'AdminTasksCandidatesPage');
const AdminTasksEditPage = lazyPage(loadAdminTasks, 'AdminTasksEditPage');
const AdminTasksListPage = lazyPage(loadAdminTasks, 'AdminTasksListPage');
const AdminTasksScoresPage = lazyPage(loadAdminTasks, 'AdminTasksScoresPage');
const AdminTasksSettingsPage = lazyPage(loadAdminTasks, 'AdminTasksSettingsPage');
const AdminTasksStatsPage = lazyPage(loadAdminTasks, 'AdminTasksStatsPage');
const AdminAnnounceCategoriesPage = lazyPage(() => import('@/pages/announcement/admin-categories'), 'AdminAnnounceCategoriesPage');
const AdminAnnounceEditorPage = lazyPage(() => import('@/pages/announcement/admin-editor'), 'AdminAnnounceEditorPage');
const AdminAnnounceListPage = lazyPage(() => import('@/pages/announcement/admin-list'), 'AdminAnnounceListPage');
const AnnounceDetailPage = lazyPage(() => import('@/pages/announcement/detail'), 'AnnounceDetailPage');
const AnnounceListPage = lazyPage(() => import('@/pages/announcement'), 'AnnounceListPage');
const ChangeMailSentPage = lazyPage(loadAuth, 'ChangeMailSentPage');
const LoginPage = lazyPage(loadAuth, 'LoginPage');
const LogoutPage = lazyPage(loadAuth, 'LogoutPage');
const LostPasswordMailSentPage = lazyPage(loadAuth, 'LostPasswordMailSentPage');
const LostPasswordPage = lazyPage(loadAuth, 'LostPasswordPage');
const LostPasswordWithCodePage = lazyPage(loadAuth, 'LostPasswordWithCodePage');
const RegisterMailSentPage = lazyPage(loadAuth, 'RegisterMailSentPage');
const RegisterPage = lazyPage(loadAuth, 'RegisterPage');
const UserDeletePage = lazyPage(loadAuth, 'UserDeletePage');
const UserDeletePendingPage = lazyPage(loadAuth, 'UserDeletePendingPage');
const AdminAuthTokenPage = lazyPage(() => import('@/pages/authtoken'), 'AdminAuthTokenPage');
const BlankProblemEditorPage = lazyPage(loadBasicObjectiveEditors, 'BlankProblemEditorPage');
const MultiProblemEditorPage = lazyPage(loadBasicObjectiveEditors, 'MultiProblemEditorPage');
const SingleProblemEditorPage = lazyPage(loadBasicObjectiveEditors, 'SingleProblemEditorPage');
const TrueFalseProblemEditorPage = lazyPage(loadBasicObjectiveEditors, 'TrueFalseProblemEditorPage');
const BlogDetailPage = lazyPage(loadBlog, 'BlogDetailPage');
const BlogEditPage = lazyPage(loadBlog, 'BlogEditPage');
const BlogMainPage = lazyPage(loadBlog, 'BlogMainPage');
const ClientRequiredNoticePage = lazyPage(() => import('@/pages/client-required-notice'), 'ClientRequiredNoticePage');
const ContestBalloonPage = lazyPage(loadContestManage, 'ContestBalloonPage');
const ContestClarificationPage = lazyPage(loadContestManage, 'ContestClarificationPage');
const ContestManagePage = lazyPage(loadContestManage, 'ContestManagePage');
const ContestPrintPage = lazyPage(loadContestManage, 'ContestPrintPage');
const ContestProblemListPage = lazyPage(loadContestManage, 'ContestProblemListPage');
const ContestUserPage = lazyPage(loadContestManage, 'ContestUserPage');
const ContestTeamsPage = lazyPage(() => import('@/pages/contest-teams'), 'ContestTeamsPage');
const TeamBatchStudentPage = lazyPage(() => import('@/pages/team-batch/student'), 'TeamBatchStudentPage');
const TeamBatchesPage = lazyPage(() => import('@/pages/team-batches'), 'TeamBatchesPage');
const ContestDetailPage = lazyPage(loadContests, 'ContestDetailPage');
const ContestScoreboardPage = lazyPage(loadContests, 'ContestScoreboardPage');
const ContestsPage = lazyPage(loadContests, 'ContestsPage');
const VirtualContestPage = lazyPage(loadVirtualContest, 'VirtualContestPage');
const VirtualContestScoreboardPage = lazyPage(loadVirtualContest, 'VirtualContestScoreboardPage');
const CollectDetailPage = lazyPage(loadCollect, 'CollectDetailPage');
const CollectListPage = lazyPage(loadCollect, 'CollectListPage');
const AdminCollectSigningPage = lazyPage(() => import('@/pages/collect/signing-admin'), 'AdminCollectSigningPage');
const CollectSigningPage = lazyPage(() => import('@/pages/collect/signing-student'), 'CollectSigningPage');
const CourseDetailPage = lazyPage(loadCourse, 'CourseDetailPage');
const CourseEditPage = lazyPage(loadCourse, 'CourseEditPage');
const CoursePage = lazyPage(loadCourse, 'CoursePage');
const CourseVideoStatsPage = lazyPage(loadCourse, 'CourseVideoStatsPage');
const DiscussionCreatePage = lazyPage(loadDiscussionManage, 'DiscussionCreatePage');
const DiscussionEditPage = lazyPage(loadDiscussionManage, 'DiscussionEditPage');
const DiscussionDetailPage = lazyPage(loadDiscussions, 'DiscussionDetailPage');
const DiscussionsPage = lazyPage(loadDiscussions, 'DiscussionsPage');
const DomainEditPage = lazyPage(loadDomainManage, 'DomainEditPage');
const DomainGroupPage = lazyPage(loadDomainManage, 'DomainGroupPage');
const DomainUserPage = lazyPage(loadDomainManage, 'DomainUserPage');
const DomainPermissionPage = lazyPage(loadDomainPermission, 'DomainPermissionPage');
const DomainRolePage = lazyPage(loadDomainPermission, 'DomainRolePage');
const ContestModePage = lazyPage(loadDomainMisc, 'ContestModePage');
const DomainCreatePage = lazyPage(loadDomainMisc, 'DomainCreatePage');
const DomainJoinApplicationsPage = lazyPage(loadDomainMisc, 'DomainJoinApplicationsPage');
const DomainJoinPage = lazyPage(loadDomainMisc, 'DomainJoinPage');
const BsodPage = lazyPage(loadError, 'BsodPage');
const ErrorPage = lazyPage(loadError, 'ErrorPage');
const ExamContestPage = lazyPage(() => import('@/pages/exam-mode/contest'), 'ExamContestPage');
const VigilEntryPage = lazyPage(() => import('@/pages/exam-mode/entry'), 'VigilEntryPage');
const ExamModeHomePage = lazyPage(() => import('@/pages/exam-mode/index'), 'ExamModeHomePage');
const ContestWorkspacePage = lazyPage(() => import('@/pages/exam-mode/workspace'), 'ContestWorkspacePage');
const ExamClassroomPage = lazyPage(() => import('@/pages/exam-classroom'), 'ExamClassroomPage');
const ExamEventPage = lazyPage(loadExamInfra, 'ExamEventPage');
const ExamInfrastructurePage = lazyPage(loadExamInfra, 'ExamInfrastructurePage');
const ExamSeatPlanPage = lazyPage(() => import('@/pages/exam-seat-plan'), 'ExamSeatPlanPage');
const GenericPage = lazyPage(() => import('@/pages/generic'), 'GenericPage');
const KryptonHomePage = lazyPage(() => import('@/pages/home'), 'KryptonHomePage');
const HomeworkDetailPage = lazyPage(loadHomework, 'HomeworkDetailPage');
const HomeworkPage = lazyPage(loadHomework, 'HomeworkPage');
const HomeworkFilesPage = lazyPage(() => import('@/pages/homework-manage'), 'HomeworkFilesPage');
const ManualGradingPage = lazyPage(() => import('@/pages/manual-grading'), 'ManualGradingPage');
const MindmapPage = lazyPage(() => import('@/pages/mindmap'), 'MindmapPage');
const AdminMindmapPage = lazyPage(() => import('@/pages/mindmap/admin'), 'AdminMindmapPage');
const TeachMindmapsPage = lazyPage(loadTeachMindmaps, 'TeachMindmapsPage');
const TeachMindmapEditPage = lazyPage(loadTeachMindmaps, 'TeachMindmapEditPage');
const DomainsPage = lazyPage(() => import('@/pages/misc'), 'DomainsPage');
const MyVerifyInboxPage = lazyPage(() => import('@/pages/permits/inbox'), 'MyVerifyInboxPage');
const FpsImportPage = lazyPage(loadPluginPages, 'FpsImportPage');
const TelegramLoginPage = lazyPage(loadPluginPages, 'TelegramLoginPage');
const XcpcioBoardPage = lazyPage(loadPluginPages, 'XcpcioBoardPage');
const ProblemDetailPage = lazyPage(() => import('@/pages/problem-detail'), 'ProblemDetailPage');
const ProblemCreateHubPage = lazyPage(() => import('@/pages/problem-create-hub'), 'ProblemCreateHubPage');
const ProblemEditPage = lazyPage(() => import('@/pages/problem-edit'), 'ProblemEditPage');
const ProblemHackPage = lazyPage(() => import('@/pages/problem-hack'), 'ProblemHackPage');
const ProblemConfigPage = lazyPage(loadProblemManage, 'ProblemConfigPage');
const ProblemFilesPage = lazyPage(loadProblemManage, 'ProblemFilesPage');
const ProblemImportPage = lazyPage(loadProblemManage, 'ProblemImportPage');
const ProblemSolutionPage = lazyPage(loadProblemManage, 'ProblemSolutionPage');
const ProblemStatisticsPage = lazyPage(loadProblemManage, 'ProblemStatisticsPage');
const AdminStatsPage = lazyPage(() => import('@/pages/admin-stats'), 'AdminStatsPage');
const ProblemMinePage = lazyPage(() => import('@/pages/problem-mine'), 'ProblemMinePage');
const ProblemPidNamespacesPage = lazyPage(() => import('@/pages/problem-pid-namespaces'), 'ProblemPidNamespacesPage');
const ProblemSourceTemplatesPage = lazyPage(() => import('@/pages/problem-source-templates'), 'ProblemSourceTemplatesPage');
const ProblemReviewPage = lazyPage(() => import('@/pages/problem-review'), 'ProblemReviewPage');
const ProblemSelfCheckPage = lazyPage(() => import('@/pages/problem-self-check'), 'ProblemSelfCheckPage');
const ProblemSubmitPage = lazyPage(() => import('@/pages/problem-submit'), 'ProblemSubmitPage');
const ProblemsPage = lazyPage(() => import('@/pages/problems'), 'ProblemsPage');
const PublicBoardPage = lazyPage(() => import('@/pages/public-board'), 'PublicBoardPage');
const RankBoardDetailPage = lazyPage(loadRankboard, 'RankBoardDetailPage');
const RankBoardMainPage = lazyPage(loadRankboard, 'RankBoardMainPage');
const AdminAwardTypesPage = lazyPage(loadRankboardAdmin, 'AdminAwardTypesPage');
const AdminRankBoardListPage = lazyPage(loadRankboardAdmin, 'AdminRankBoardListPage');
const AdminRankBoardPersonPage = lazyPage(loadRankboardAdmin, 'AdminRankBoardPersonPage');
const RankBoardGalleryPage = lazyPage(() => import('@/pages/rankboard/gallery'), 'RankBoardGalleryPage');
const RankingPage = lazyPage(() => import('@/pages/ranking'), 'RankingPage');
const RedeemPage = lazyPage(() => import('@/pages/redeem'), 'RedeemPage');
const RedemptionCodeManagePage = lazyPage(() => import('@/pages/redemption-manage'), 'RedemptionCodeManagePage');
const RealPassManagePage = lazyPage(() => import('@/pages/realpass-manage'), 'RealPassManagePage');
const RecordDetailPage = lazyPage(loadRecords, 'RecordDetailPage');
const RecordsPage = lazyPage(loadRecords, 'RecordsPage');
const SpikeWebViewProbePage = lazyPage(() => import('@/pages/spike-webview'), 'SpikeWebViewProbePage');
const FunctionProblemEditorPage = lazyPage(loadStructuredCodeEditors, 'FunctionProblemEditorPage');
const ProgramFillProblemEditorPage = lazyPage(loadStructuredCodeEditors, 'ProgramFillProblemEditorPage');
const SubjectiveProblemEditorPage = lazyPage(() => import('@/pages/subjective-editor'), 'SubjectiveProblemEditorPage');
const SudoPage = lazyPage(loadSudo, 'SudoPage');
const SudoRedirectPage = lazyPage(loadSudo, 'SudoRedirectPage');
const ManageConfigPage = lazyPage(loadSystemManage, 'ManageConfigPage');
const ManageScriptPage = lazyPage(loadSystemManage, 'ManageScriptPage');
const ManageSettingPage = lazyPage(loadSystemManage, 'ManageSettingPage');
const TaskCenterPage = lazyPage(loadTasks, 'TaskCenterPage');
const TaskDetailPage = lazyPage(loadTasks, 'TaskDetailPage');
const TaskMyPage = lazyPage(loadTasks, 'TaskMyPage');
const ProblemSetDetailPage = lazyPage(loadTraining, 'ProblemSetDetailPage');
const ProblemSetPage = lazyPage(loadTraining, 'ProblemSetPage');
const ProblemSetFilesPage = lazyPage(() => import('@/pages/training-manage'), 'ProblemSetFilesPage');
const TeachComposePage = lazyPage(() => import('@/pages/teach/compose/page'), 'TeachComposePage');
const TeachCourseListPage = lazyPage(() => import('@/pages/teach/courses'), 'TeachCourseListPage');
const LegacyEditRedirectPage = lazyPage(loadLegacyRedirect, 'LegacyEditRedirectPage');
const TeachListPage = lazyPage(() => import('@/pages/teach/list'), 'TeachListPage');
const TeachNewPage = lazyPage(() => import('@/pages/teach/new'), 'TeachNewPage');
const TeachPaperPrintPage = lazyPage(() => import('@/pages/teach/paper-print'), 'TeachPaperPrintPage');
const TeachShareClaimPage = lazyPage(() => import('@/pages/teach/share-claim'), 'TeachShareClaimPage');
const TeachWorkbenchPage = lazyPage(() => import('@/pages/teach/workbench'), 'TeachWorkbenchPage');
const ProblemSetRosterPage = lazyPage(() => import('@/pages/problem-set-roster'), 'ProblemSetRosterPage');
const StudentSetsPage = lazyPage(() => import('@/pages/problem-sets/list'), 'StudentSetsPage');
const SetWorkspacePage = lazyPage(() => import('@/pages/set-workspace/page'), 'SetWorkspacePage');
const UserDetailPage = lazyPage(() => import('@/pages/user'), 'UserDetailPage');
const UserSolutionsPage = lazyPage(() => import('@/pages/user-solutions'), 'UserSolutionsPage');
const UserFilesPage = lazyPage(() => import('@/pages/user-account-files-page'), 'UserFilesPage');
const UserMessagesPage = lazyPage(() => import('@/pages/user-account-messages-page'), 'UserMessagesPage');
const UserSecurityPage = lazyPage(() => import('@/pages/user-account-security-page'), 'UserSecurityPage');
const UserSettingsPage = lazyPage(() => import('@/pages/user-account-settings-page'), 'UserSettingsPage');
const AdminUserbindGroupDetailPage = lazyPage(loadUserbind, 'AdminUserbindGroupDetailPage');
const AdminUserbindGroupsPage = lazyPage(loadUserbind, 'AdminUserbindGroupsPage');
const AdminUserbindOverviewPage = lazyPage(loadUserbind, 'AdminUserbindOverviewPage');
const AdminUserbindClasssigninPage = lazyPage(loadUserbindClasssignin, 'AdminUserbindClasssigninPage');
const AdminUserbindRequestsPage = lazyPage(loadUserbind, 'AdminUserbindRequestsPage');
const AdminUserbindSchoolDetailPage = lazyPage(loadUserbind, 'AdminUserbindSchoolDetailPage');
const AdminUserbindSchoolsPage = lazyPage(loadUserbind, 'AdminUserbindSchoolsPage');
const AdminUserbindStudentsImportPage = lazyPage(loadUserbind, 'AdminUserbindStudentsImportPage');
const AdminUserbindStudentsPage = lazyPage(loadUserbind, 'AdminUserbindStudentsPage');
const AdminUserbindTokensPage = lazyPage(loadUserbind, 'AdminUserbindTokensPage');
const UserBindApplicationsPage = lazyPage(loadUserbind, 'UserBindApplicationsPage');
const UserBindClaimPage = lazyPage(loadUserbind, 'UserBindClaimPage');
const UserBindLandingPage = lazyPage(loadUserbind, 'UserBindLandingPage');
const UserBindPage = lazyPage(loadUserbind, 'UserBindPage');
const UserBindSuccessPage = lazyPage(loadUserbind, 'UserBindSuccessPage');
const TeacherUserGroupDetailPage = lazyPage(loadTeacherGroups, 'TeacherUserGroupDetailPage');
const TeacherUserGroupsPage = lazyPage(loadTeacherGroups, 'TeacherUserGroupsPage');
const AdminVigilExamDetailPage = lazyPage(loadVigil, 'AdminVigilExamDetailPage');
const AdminVigilOverviewPage = lazyPage(loadVigil, 'AdminVigilOverviewPage');
const AboutPage = lazyPage(loadWiki, 'AboutPage');
const WikiHelpPage = lazyPage(loadWiki, 'WikiHelpPage');

export const AUTH_PAGES = {
  'user_login.html': LoginPage,
  'user_logout.html': LogoutPage,
  'telegram_login.html': TelegramLoginPage,
  'user_register.html': RegisterPage,
  'user_register_with_code.html': RegisterPage,
  'user_register_mail_sent.html': RegisterMailSentPage,
  'user_lostpass.html': LostPasswordPage,
  'user_lostpass_mail_sent.html': LostPasswordMailSentPage,
  'user_lostpass_with_code.html': LostPasswordWithCodePage,
};

const PAGE_MAP: Record<string, PageComponent> = {
  // Home
  'main.html': KryptonHomePage,
  'about.html': AboutPage,
  'wiki_help.html': WikiHelpPage,

  // Problems
  'problem_main.html': ProblemsPage,
  'problem_review.html': ProblemReviewPage,
  'problem_pid_namespace.html': ProblemPidNamespacesPage,
  'problem_source_template.html': ProblemSourceTemplatesPage,
  'problem_create_hub.html': ProblemCreateHubPage,
  'problem_mine.html': ProblemMinePage,
  'problem_detail.html': ProblemDetailPage,
  'problem_submit.html': ProblemSubmitPage,
  'problem_hack.html': ProblemHackPage,
  'problem_edit.html': ProblemEditPage,
  'problem_edit_single.html': SingleProblemEditorPage,
  'problem_edit_multi.html': MultiProblemEditorPage,
  'problem_edit_true_false.html': TrueFalseProblemEditorPage,
  'problem_edit_blank.html': BlankProblemEditorPage,
  'problem_edit_subjective.html': SubjectiveProblemEditorPage,
  'problem_edit_program_fill.html': ProgramFillProblemEditorPage,
  'problem_edit_function.html': FunctionProblemEditorPage,
  'problem_config.html': ProblemConfigPage,
  'problem_files.html': ProblemFilesPage,
  'problem_self_check.html': ProblemSelfCheckPage,
  'problem_solution.html': ProblemSolutionPage,
  'problem_statistics.html': ProblemStatisticsPage,
  'problem_import.html': ProblemImportPage,
  'problem_import_fps.html': FpsImportPage,

  // Contests
  'contest_main.html': ContestsPage,
  'contest_detail.html': ContestDetailPage,
  'contest_teams.html': ContestTeamsPage,
  'team_batches.html': TeamBatchesPage,
  'team_batch_detail.html': TeamBatchStudentPage,
  'team_batch_manage.html': ContestTeamsPage,
  'contest_edit.html': LegacyEditRedirectPage,
  'contest_scoreboard.html': ContestScoreboardPage,
  'xcpcio_board.html': XcpcioBoardPage,
  'contest_manage.html': ContestManagePage,
  'contest_problemlist.html': ContestProblemListPage,
  'contest_user.html': ContestUserPage,
  'contest_balloon.html': ContestBalloonPage,
  'contest_clarification.html': ContestClarificationPage,
  'contest_print.html': ContestPrintPage,
  'contest_virtual.html': VirtualContestPage,
  'contest_virtual_scoreboard.html': VirtualContestScoreboardPage,

  // Homework
  'homework_main.html': HomeworkPage,
  'homework_detail.html': HomeworkDetailPage,
  'manual_grading.html': ManualGradingPage,
  'homework_edit.html': LegacyEditRedirectPage,
  'homework_files.html': HomeworkFilesPage,

  // Training
  'course_main.html': CoursePage,
  'course_detail.html': CourseDetailPage,
  'course_edit.html': CourseEditPage,
  'course_videos.html': CourseVideoStatsPage,
  'student_sets.html': StudentSetsPage,
  'problem_set_main.html': ProblemSetPage,
  'problem_set_detail.html': ProblemSetDetailPage,
  'problem_set_edit.html': LegacyEditRedirectPage,
  'teach_main.html': TeachListPage,
  'teach_new.html': TeachNewPage,
  'teach_workbench.html': TeachWorkbenchPage,
  'teach_compose.html': TeachComposePage,
  'teach_courses.html': TeachCourseListPage,
  'teach_paper_print.html': TeachPaperPrintPage,
  'teach_share_claim.html': TeachShareClaimPage,
  'problem_set_files.html': ProblemSetFilesPage,
  'problem_set_roster.html': ProblemSetRosterPage,

  // Discussions
  'discussion_main_or_node.html': DiscussionsPage,
  'discussion_detail.html': DiscussionDetailPage,
  'discussion_create.html': DiscussionCreatePage,
  'discussion_edit.html': DiscussionEditPage,

  // Records
  'record_main.html': RecordsPage,
  'record_detail.html': RecordDetailPage,

  // Ranking
  'ranking.html': RankingPage,

  // Blog plugin
  'blog_main.html': BlogMainPage,
  'blog_detail.html': BlogDetailPage,
  'blog_edit.html': BlogEditPage,

  // Auth
  ...AUTH_PAGES,
  'user_sudo.html': SudoPage,
  'user_sudo_redirect.html': SudoRedirectPage,
  'user_delete.html': UserDeletePage,
  'user_delete_pending.html': UserDeletePendingPage,
  'user_changemail_mail_sent.html': ChangeMailSentPage,
  'contest_mode.html': ContestModePage,

  // User pages
  'user_detail.html': UserDetailPage,
  'user_solutions.html': UserSolutionsPage,
  'home_security.html': UserSecurityPage,
  'home_settings.html': UserSettingsPage,
  'home_domain.html': DomainsPage,
  'home_messages.html': UserMessagesPage,
  'home_files.html': UserFilesPage,

  // Domain admin
  'domain_create.html': DomainCreatePage,
  'domain_dashboard.html': DomainDashboardPage,
  'domain_edit.html': DomainEditPage,
  'domain_user.html': DomainUserPage,
  'domain_user_raw.html': DomainUserPage,
  'domain_permission.html': DomainPermissionPage,
  'domain_role.html': DomainRolePage,
  'domain_group.html': DomainGroupPage,
  'domain_join.html': DomainJoinPage,
  'domain_join_applications.html': DomainJoinApplicationsPage,

  // System admin
  'manage_dashboard.html': ManageDashboardPage,
  'manage_script.html': ManageScriptPage,
  'manage_setting.html': ManageSettingPage,
  'manage_config.html': ManageConfigPage,
  'manage_realpass.html': RealPassManagePage,
  'redemption_code_manage.html': RedemptionCodeManagePage,
  'redeem.html': RedeemPage,
  'admin_stats.html': AdminStatsPage,
  'admin_accounts.html': AdminAccountsPage,
  'admin_account_detail.html': AdminAccountDetailPage,
  'admin_teachers.html': AdminTeachersPage,
  'admin_exam_infrastructure.html': ExamInfrastructurePage,
  'admin_exam_event.html': ExamEventPage,
  'admin_exam_classroom.html': ExamClassroomPage,
  'admin_exam_seats.html': ExamSeatPlanPage,

  // Misc
  'status.html': StatusPage,

  // Error pages
  'error.html': ErrorPage,
  'bsod.html': BsodPage,

  // krypton-userbind admin
  'admin_userbind_overview.html': AdminUserbindOverviewPage,
  'admin_userbind_classsignin.html': AdminUserbindClasssigninPage,
  'admin_userbind_schools.html': AdminUserbindSchoolsPage,
  'admin_userbind_school_detail.html': AdminUserbindSchoolDetailPage,
  'admin_userbind_groups.html': AdminUserbindGroupsPage,
  'admin_userbind_group_detail.html': AdminUserbindGroupDetailPage,
  'admin_userbind_students.html': AdminUserbindStudentsPage,
  'admin_userbind_students_import.html': AdminUserbindStudentsImportPage,
  'admin_userbind_tokens.html': AdminUserbindTokensPage,
  'admin_userbind_requests.html': AdminUserbindRequestsPage,

  // krypton-userbind student
  'user_bind.html': UserBindPage,
  'user_bind_applications.html': UserBindApplicationsPage,
  'user_bind_landing.html': UserBindLandingPage,
  'user_bind_success.html': UserBindSuccessPage,
  'user_bind_claim.html': UserBindClaimPage,

  // krypton-userbind teacher groups
  'teacher_user_groups.html': TeacherUserGroupsPage,
  'teacher_user_group_detail.html': TeacherUserGroupDetailPage,

  // Phase 0 spike
  '_spike-webview.html': SpikeWebViewProbePage,

  // Phase 2: exam-mode (paper workflow)
  'vigil_entry.html': VigilEntryPage,
  'exam_mode_home.html': ExamModeHomePage,
  'exam_contest.html': ExamContestPage,
  'exam_paper.html': SetWorkspacePage,
  'set_workspace.html': SetWorkspacePage,
  // Phase 4: client-required workspace (all-rule contest entry)
  'contest_workspace.html': ContestWorkspacePage,
  'client_required_notice.html': ClientRequiredNoticePage,

  // Phase 3: vigil admin (S2 absorption)
  'admin_vigil_overview.html': AdminVigilOverviewPage,
  'admin_vigil_exam_detail.html': AdminVigilExamDetailPage,

  // krypton-tasks (user-facing)
  'tasks_center.html': TaskCenterPage,
  'tasks_my.html': TaskMyPage,
  'tasks_detail.html': TaskDetailPage,

  // krypton-permits (per-problem verifier ACL)
  'my_verify_inbox.html': MyVerifyInboxPage,

  // krypton-tasks (admin-facing)
  'admin_tasks.html': AdminTasksListPage,
  'admin_tasks_edit.html': AdminTasksEditPage,
  'admin_tasks_assign.html': AdminTasksAssignPage,
  'admin_tasks_stats.html': AdminTasksStatsPage,
  'admin_tasks_candidates.html': AdminTasksCandidatesPage,
  'admin_tasks_scores.html': AdminTasksScoresPage,
  'admin_tasks_settings.html': AdminTasksSettingsPage,

  // krypton-collect (user-facing)
  'collect_main.html': CollectListPage,
  'collect_sign.html': CollectSigningPage,
  'admin_collect_sign.html': AdminCollectSigningPage,
  'collect_detail.html': CollectDetailPage,

  // krypton-collect (admin-facing)
  'admin_collect.html': AdminCollectListPage,
  'admin_collect_edit.html': AdminCollectEditPage,
  'admin_collect_stats.html': AdminCollectStatsPage,

  // krypton-admin-dropbox
  'admin_dropbox.html': AdminDropboxPage,

  // krypton-announcement
  'announce_list.html': AnnounceListPage,
  'announce_detail.html': AnnounceDetailPage,
  'admin_announce_list.html': AdminAnnounceListPage,
  'admin_announce_edit.html': AdminAnnounceEditorPage,
  'admin_announce_categories.html': AdminAnnounceCategoriesPage,

  // krypton-rankboard
  'rankboard_main.html': RankBoardMainPage,
  'rankboard_gallery.html': RankBoardGalleryPage,
  'rankboard_detail.html': RankBoardDetailPage,
  'admin_rankboard.html': AdminRankBoardListPage,
  'admin_rankboard_awards.html': AdminAwardTypesPage,
  'admin_rankboard_person.html': AdminRankBoardPersonPage,

  // public contest showcase boards (/board/:series/:year)
  'public_board.html': PublicBoardPage,

  // krypton-mindmap
  'mindmap_main.html': MindmapPage,
  'admin_mindmap.html': AdminMindmapPage,
  'teach_mindmaps.html': TeachMindmapsPage,
  'teach_mindmap_edit.html': TeachMindmapEditPage,

  // auth-token admin (Krypton access tokens)
  'admin_authtoken.html': AdminAuthTokenPage,
};

export function preloadTemplate(templateName: string): void {
  const component = PAGE_MAP[templateName] || GenericPage;
  void PRELOAD_BY_COMPONENT.get(component)?.();
}

export function PageContent() {
  const bs = useBootstrap();
  const Component = PAGE_MAP[bs.page.templateName] || GenericPage;
  return <Component />;
}

export function PageResolver() {
  return (
    <Suspense fallback={<div className="min-h-screen bg-bg" aria-busy="true" />}>
      <PageContent />
    </Suspense>
  );
}
