# Krypton Agent Rules

## 全局工程规则

1. **Fail Fast / Errors Never Pass Silently**：不要用兜底逻辑吞掉错误或隐藏问题。错误必须明确暴露，并保留足够上下文供定位。
2. **Fix the Cause, Not the Symptom / Don't Paper Over Bugs**：必须定位并修复根因，不得用针对性补丁掩盖问题。
3. **Make It Observable**：关键流程必须有充分日志和可观测性。信息不足时，应补充日志并如实说明，不得假装已经修复。
4. **Design for Debugging / Traceability**：关键节点和外部写入必须可追溯，能够确认执行到了哪里、写入了什么以及验证结果。
5. **Living Documentation / Single Source of Truth**：关键技术栈、产品方向或固定工作流变化时，同步更新本文件和对应的唯一事实源，避免文档与实际实现脱节。

## 题包导入与评测

- Hydro 题包只接受一份测试配置。预检与合并共用同一份解析结果，兼容 `config.yml`、`config.yaml` 及大小写变体，统一写入 `config.yaml`。出现多份配置时在建题前拒绝。
- 直传、压缩包、改名、配置编辑和实际评测也遵守单配置约束。已有唯一旧文件时原名更新。旧数据存在多份配置时明确报错，由管理者选择保留哪份。导入预检按最终文件名检查冲突，保留显式判题器入口及语言。编辑器只修改用户编辑的字段，自动配对只补未使用的文件。评测配置编辑器、文件弹窗和直接上传共用 YAML 提示处理。共享标量分开保留提示文字与其他字段类型，整组别名无法安全拆分时标明受影响的路径，保留原文。
- 子任务缺省编号取原始位置（从 1 开始），展开后必须唯一。依赖必须存在且无环。按依赖顺序判定子任务是否有效，编号只影响缺省配分。
- 上传、批量导入与评测共用 `assignSubtaskScores`，按子任务 ID 顺序分配缺省分数。按 100 分制用整数单位计算余数，最多保留 13 位小数。余数向后分配，最后一个缺省项包含剩余小数。`min` 子任务内显式填写的测试点分值必须等于该子任务分值。
- 顶层 `cases` 固定求和。子任务用 `assignCaseScores` 计算 `sum` 的合计与 `max` 的最高分。新上传或导入时拒绝与显式非零组分冲突的配置，旧配置以实际点分为准。`max` 组有满分通过时，其余普通失败不改变结果，评测错误仍须报告。评测原始分保留小数，换算卷面分时再按题集规则取舍。
- 远端评测任务在回写成功或失败后均释放并发名额。按记录和阶段记录失败，只对尚未完成的记录写系统错误。终态已写入后，后续统计失败不得重写终态或重复计分。断线时尚未收到终态的任务回队。内置评测等待写入链结束才释放名额。
- 打开编辑页只展示当前活动。保存题面改动或转换格式时才按题面编辑权限准备赛中确认。确认绑定会话、账号、域和题目，使用现有 `token` 集合限时保存并原子消费。写入时仍核对权限、活动指纹和版本。只改元数据无需题面确认。
- 编辑题面和训练归属时先校验章节，合并为同一次版本校验与写入。编辑和赛后自动公开都遵守 `lockHidden`。题库、审核队列和编辑页只在有协作待办时确认，确认使用当次表单中的标题和可见性。
- 评测与正式答卷写入原子分母快照：`flow`/`fill_function`/`objective`/`task`/`vjudge`/`manual-grade` 经 `processPayload` 仅在终态 `end` 且 `> 0` 时写入 `record.judgeMaxScore`（终态缺有效分母时 `$unset`，`next` 不写），并按有限非负原值保留 `subtasks[id].maxScore`；`set-answer-grading` 经 `saveOfficialKind` 仅在 `> 0` 时写入 `contest.answers.judgeMaxScore`（文本填空与主观题恒 100、客观题按小题累加，更新缺有效分母时 `$unset`），`virtual.attempts.journal[]` 亦仅 `> 0` 写入。`RecordModel.reset`/`resetCanceledScore`、成绩取消与恢复回滚须同步清理或还原 `judgeMaxScore`，隐藏分数投影须同步剥离；历史记录缺失有效 `judgeMaxScore` 时经 `effectiveJudgeMax` 自动降级 `setPoints[pid].rawMax`，禁止全量回填或盲目全库重测。
- 混合分母下题集计分（`highest`/`last`/`retry_decay`/`subtask_best`）与补题最佳（`practiceBests`）均按各自有效分母归一化选优并经 `paperAwardForAttempt` 折算；`subtask_best` 混合分母按子任务占比求和并钳制上限 100%，单分母与 100 分制 `retry_decay` 保持既有精确行为。`hackRejudge` 必须同步回写清理后的 `subtasks` 与 `judgeMaxScore`，防止 `subtask_best` 残留旧 AC 分；重放投影须保留 `subtasks` 与 `judgeMaxScore`。
- `set-points-sync`、`teach-bank`、草稿复制、分享码导入与发布刷新 `rawMax` 时须解析题目 `data` 与 `reference`（含源题 `problemKind`）。组卷页向教师隐藏无旧记录漂移的 `rawMax` 噪音，仅当已开考配置化题集存在非锁定轮次（`listUnlockedSetRoundIds`）且真实存在缺少有效 `judgeMaxScore`（`$not: { $gt: 0 }`）的正式轮次正分记录（`legacyRawMaxDrift`，限定 `score > 0` 并排除自测/hack/VP/补题/取消/忽略/`STATUS_SYSTEM_ERROR`）时展示兼容同步入口。配置化考试不展示旧「批量改分」死链；工作区与补题历史区分预折算（`ws.practice` 经 `setPracticeAward` 与前端 `preScaled`）与原始分，杜绝二次折算。

## 系统消息协议

- 系统消息与私信的已读状态按接收账号持久保存在 `message.readBy`；同一群发消息的接收人互不影响。只在用户打开会话后 POST 确认已展示的消息 ID，GET/轮询不得把其它会话清为已读；浏览器会话存储不得充当已读事实源。消息列表与未读计数使用同一最近 1000 条窗口；页面只读投影实际未读数，不依赖旧 `user.unreadMsg` 计数，不回填历史已读。
- 私信草稿同时按本人 UID 和对方 UID 隔离。发送成功只清除发出时的那份草稿。发送期间继续输入、切换会话或发送失败都保留当前内容。
- 讨论草稿按域、账号、帖子和回复楼层隔离。回复须收到对应 `drid`，楼中楼还须收到 `drrid`。私信发送核对 `mdoc` 的消息 ID、收发双方，删除核对 `messageId`。登录跳转和异常响应保留草稿。
- 公开公告只取全站公告和当前域公告，隐藏状态与发布时间窗同时生效。未读弹窗共用一次已读查询，返回前 20 条和全部未读数。默认分类在插件启动时初始化。请求失败或响应无效时展示可重试的错误。

## Vigil 监考页

- 监考台按场订阅，`view=contest` 模式从确认帧开始按连接核对序号。录像就绪须核对当代发布者和写入进度。视频墙和单人播放器按场累计最多 50 个有效画面，两位老师共享名额。单人窗口同时订阅屏幕和摄像头时占两个名额。感知掉线、变更绑定与授权失效时关闭对应观看，录像继续按场调度。
- 本场调整在当前绑定上试用，按客户端上报的机型分组选择代表机。全批核实成功后才持久化为后续入场参数，回退或仅针对可用机器重新预览的批次不覆盖全场配置。空闲视频等待首次发布，自动保护后仍持续过载则写入本场异常并提醒监考老师。
- 名单与群发共用每台机器在本场的最新会话及异常口径。单发携带所选 `expectedSessionId`，换人后要求重新选择。每条命令绑定实际会话。群发按全场受众显示人数，发送时重算，结果区分目标数、推送数和执行回执。
- 先按本场、本机选最新会话，再判断状态。监测事件按发生时间归属，首次登录前的本场监测可以计入卡片，换人前的旧记录仅在全场事件表保留。学生主动结束等待 OJ 确认期间及结束后，旧作废、强制结束和转场请求不得覆盖该状态。
- 监考页通过 `/api/ws/dashboard` 订阅当前比赛和页面，协议见 [实时监考与回执](CLIENT_PROCTOR_MONITORING_DESIGN.md#9-websocket-协议)。状态消息缺少 `eventCount` 时保留现有异常数。状态更新核对 `examSessionId`，缺失时重查名单。群发分开报告已推送、离线、失败、投递未知和跳过。仅对确定未送达的原命令按 `retryCommandIds` 补发，跳过已离场或换人的目标。执行回执与监考审计一起提交。
- 监看、续租、手动录制和推流状态共用最新会话。监看与录制携带所选 `expectedSessionId`。录制请求返回 `requested`，监看响应的 `recording` 才表示已确认录制。换人后停止旧监看。
- 审批先按比赛、状态筛选再分页。一个申请只能有一次有效裁决，未知考生只能创建临时账号后批准或驳回。临时账号创建时写入申请绑定，同一申请可安全重试。

## 路径域和学生数据

- 从 `/d/:domainId/` 打开的教师工作台、考试活动、公告和评测连接保留该域。独立域名沿用根路径，已经带域的地址不重复加前缀。内嵌批改、原赛统计删除与二次身份验证也沿用当前域。
- 任务名额以同域同任务的有效认领数为准。启动时用 `unique_active_task_assignment` 约束同一用户只有一份有效认领，存量冲突报告并中止注册，禁止自动合并。任务检查在慢查询后核对当前规则和进度，留校奖励只按最终结果发放。配额任务完成确认后才能发奖。花名册绑定保留待完成的临时账号认领。
- 用户组候选人在分页前排除现有成员。成员档案和账号的组信息按学生串行更新。荣誉榜按学校和学号定位学生，缺少学校时只接受唯一匹配，导入与回滚按批次互斥。外站成绩及历史须匹配当前外站账号，公开范围沿用当前设置。荣誉榜单项分为奖项权重乘基础分。每日外站评分刷新在单个后台批次中按间隔执行，调度循环可继续处理其他任务。
- 协作分配重试只发未完成的题目和范围。无法确认响应时沿用同一请求 ID。多题剩余范围不同时使用 `scopesByPid`。
- 再次邀请验题人时先恢复本场未完成的授权，再跳过已生效且内容相同的授权。

## UINext TypeScript 与测试约束

- 个人主页的提交数按当前域、当前用户的正式 `record` 条数统计，通过数按其中 AC 的 `pid` 去重，比赛、考试及多次提交不得按题目折算为一次提交；自测、生成、作者校验和取消记录沿用既有排除口径。主页与 `problemStat` 重算共用同一聚合；主页只读原始记录并通过独立 `profileStats` 投影数值，不依赖可能滞后的 `domain.user` 计数或受查看权限过滤的题目列表，不在请求路径回填数据，也不得把缺失字段显示为 0。

- `/ranking` 默认打开本周过题榜。过题榜与新人榜按北京时间的自然日、周一开始的周、自然月统计，坚持榜按周或月统计有首过的天数。已加入本域的成员可上榜，固定系统账号 root（UID 2）从过题、成长、RP 榜及首页排名中排除。程序设计、函数和程序填空按本人在本域同一题的首次合格正式通过去重，归入原提交日。已发布作业和旧版作业的个人通过立即计入，包括有班级或学校限制的作业、题库隐藏题和延迟反馈的作业。公开榜只展示汇总数量。个人比赛和考试仍要求题目、判定和参赛范围同时向全域开放，课程结业考试沿用考试限制。团队结果、VP、自测、作者校验与生成记录不计入。新人期从第一次计入的通过当天起算 30 个自然日，同一指标相同共享名次。可缓存短期候选成绩，每次请求重查来源资格和成员资格。
- RP 总榜 `/ranking?board=rp` 及原有排序、筛选链接在当前域已加入且 RP 大于 0 的用户中筛选、排序，再分页。名次保留剔除 root 后的全域 RP 名次，筛选不重排；旧排名中与 root 同名次者保留名次，其后名次前移一位。`sort/order` 与筛选条件同步 URL。搜索用户名/UID/学号/姓名、学校、用户组、绑定状态及学号列排序只允许 `PRIV_EDIT_SYSTEM`，服务端独立校验。各榜单的「学号 / 姓名」仅对同一权限的管理员展示，取自当前域已绑定的学生目录。过题榜、新人榜和坚持榜在分页后批量查询本页身份。CF/牛客排序与显示共用公开快照投影，不得依据私有分数排序泄露相对高低，也不得在排名请求中抓取外站。
- `packages/ui-next` 使用严格 TypeScript，`noImplicitAny` 必须保持开启；`src` 禁止新增显式 `any`，不可信输入先使用 `unknown`，再通过真实的结构判断或生产者协议收窄。
- `KryptonPage.data` 是外部 bootstrap 边界，canonical 类型固定为 `unknown`。每个页面应在消费入口声明自己的最小 payload 接口，不得恢复全局 `Record<string, any>` 或用双重断言绕过建模。
- UINext 的 `tsconfig.json` 与根 `tsconfig.ui-next.json` 都由 `build/prepare.js` 生成；类型门禁只能修改生成器，禁止只改生成产物造成下次安装后回退。
- UINext 测试统一使用 Vitest；不得恢复 `node:test` 或 Chai 独立导入。覆盖率阈值是当前实测下限的 ratchet，只能随覆盖率增长而提高，不得用降阈值掩盖回归。
- 功能不变的类型重构至少验证包级与根 UI TypeScript、全量 ESLint、Vitest、覆盖率和生产构建。源码文本契约只约束真实行为表达式，不得绑定可擦除的类型别名或注解。

## UINext 发布协议

- 启用 `KRYPTON_UI_RELEASE_DIR` 后，UINext 使用 `/next/releases/<Git SHA>/` 下的不可变制品。纯前端通过 [同一发布入口](ops/ui-next-release.md) 暂存、切换和回滚，运行版本以 `krypton-ops status` 读取的主机记录和实际 HTTP 响应为准。
- 正在作答的题集按登录会话和题集固定版本，旧标签页仍可请求原版资源。切换不触发刷新、保存或交卷。发布与回滚禁止删除历史制品，后端、依赖和数据库变更走组合发布。

## 知识导图 schema 约束

- `mindmap.maps` 支持多张独立导图（`kind: 'public' | 'teacher'`），每图各自维护唯一根节点 `rootNodeId` 与 `updatedAt` 乐观锁 CAS。公共导图全局共享（无 `domainId`），采用三态 `publicVisibility`（`draft` / `teachers_only` / `public`）并可归属虚拟账号（`ownerUid`，`null` 为平台公共）；教师导图按 `(domainId, ownerUid)` 归属本域真实教师。已废除全站单树 `getMergedMap()`、旧 `courseVisibility`、旧 `ownerUids`、旧 `coursePins`、节点 `problemIds` 与 `TrainingDoc.knowledgeCourseNodeId`。
- 公共导图管理权限固定为全局特权 `PRIV_EDIT_SYSTEM || PRIV_MANAGE_PUBLIC_MINDMAP`（`1 << 26`），集中在 `/admin/mindmap` 管理；`/mindmap` 仅面向全员只读展示 `public` 公共导图（无编辑入口、不混入私人图）；课程工作台「导图」页签与 `/teach/mindmaps` 仅支持教师本人编辑自己的教师导图，`/mindmap/:nodeId/edit` 等旧共享子树路径固定返回 HTTP 410。
- 双轨挂题指针：公共轨 `ProblemDoc.knowledgeNodeIds` 仅允许指向 `kind: 'public'` 非根节点（允许多公共图挂载，废除单值 `knowledgeMapId`），且是全局 `ProblemDoc.tag` 的唯一推导源；教师轨节点仅存有序去重 `problemDocIds`（上限 500、恒无全局 `tags`、绝不写 `ProblemDoc.tag`），读取端按调用者实时 ACL 过滤并向编辑者标记 `ok | unshared | archived | deleted` 支持一键清理，且不阻断原题取消共享、归档或删除。
- 课程通过可选 `TrainingDoc.mindmapId` 绑定已发布公共导图（只读跟随）或本人教师导图；首次自定义只读公共图时触发 CoW 派生为本人教师导图（节点记录 `sourcePublicNodeId`）并原子切换课程 `mindmapId`、重映射章节 `sourceMindmapNodeId`；上游同步采用手动纯增量 Pull Diff（仅追加勾选的新增节点与可用题指针，不覆写或删除本地改动）。课程协管与 `PERM_EDIT_COURSE` 对所管课程绑定的他人教师导图仅享只读查看、生成章节与一键克隆到自己名下，禁止原地修改原图。学生 `/course/:tid?view=mindmap` 统一按本课章节内学生可见题投影授权分支；删课不删导图，复制课程按显式 `mindmapCopyMode`（`keep_public | reuse_own | clone_own | none`）处理，跨教师复制强制剥离他人教师导图与章节来源。
- 「公开到学校」（`ProblemDoc.schoolBank` 全域口径）、`teach-share` 联动共享（仅自动共享分享者本人非托管、未归档隐藏题，超管亦不得拉入他人或托管隐藏题）与公开到题库（`hidden: false`，含托管发布；赛后自动公开遇缺节点 fail-safe 保持隐藏）强制要求至少挂载 1 个已发布公共导图（`public` / `teachers_only`）非根节点（支持单题开启 `schoolBank` 原子附带挂载并保留私有节点指针）；点对点 `problem.shareGrants` 显式豁免。已共享或已公开题禁止移除最后 1 个已发布公共节点；未共享隐藏非托管私题允许 `knowledgeNodeIds: []`。公共节点删/改 `tags`/改继承标签跨父移动与公共图降级回 `draft` 仅受公开题、`schoolBank` 题或托管引用保护，支持批量迁移 `migratePublicNodeProblems` 并重算 `tag`。
- 源码与停服迁移 `mindmap:migrate-v3` 是不可拆部署单元，严格执行备份、只读 `plan`（导出孤岛 `schoolBank` 清单与 SHA-256 指纹）、人工确认、带闸门 CAS `apply`（自动下架孤岛 `schoolBank`、清理旧单树与残留字段、写入 `mindmap.migration_v3_done` 并建 8 项 v3 索引）、`verify`；未迁移或半迁移库一律 fail closed（HTTP 503 `MindmapMigrationRequiredError`），启动跳过冲突建索引，禁止请求路径静默回填。
- 真实不可登录虚拟账号取代未部署的 `krypton.virtualAttributions`：直接作为 `user` 集合中带独立正整数 UID（`> 2`）、`isVirtual: true`、`priv: 0`、保留邮箱域 `@virtual.krypton.invalid` 且不写 `domain.user` 的真实账号。仅 `PRIV_EDIT_SYSTEM` 可在 `/admin/accounts` 管理（新建/改名/改简介/启停）并经 `/p/:pid/virtual-owner` 带 CAS 与 `oplog` 转移题目 `owner`；托管题 `owner` 可指向虚拟账号，同时在 `problem.permits(role='author')` 保留真实执笔教师。
- 虚拟账号全链路 fail-closed 拦截密码登录、WebAuthn、OAuth、Vigil、找回密码、Session、API Token、代理（Impersonate）、域角色、用户组、教师/协作者指派与私信，并排除于所有排名、花名册、强制绑定、用户组候选人、任务候选人与外站评分。`/user/:uid` 展示虚拟主页（徽章、简介、公开导图与经 ACL 过滤的公开题，隐藏统计/排名/绑定徽章/私信）；`/p`、`/mindmap`、`BankPane`、`PracticeBankPane` 对教师开放 `?virtualOwnerUid=` 筛选（严格叠加在完整 ACL 之后，禁止借此探测真实教师私题）。

## 结构化代码单源码协议

- `StructuredCodeTemplate.source` 是唯一完整源码；`publicRanges` 是显式公开整行区间，`regions` 是原位作答区，剩余行默认私有。公开区和作答区必须互斥，禁止把未标记行自动公开。
- region 顺序只按 `(startLine,endLine,id)` 由服务端派生，不接受或持久化独立 `order`；代码实现题 region 只有可选 `title/description`，不恢复必填函数签名。
- 学生响应只能由共享 serializer 生成按源码顺序的公开 code block 与 region descriptor；不得下发完整 `source`、`sourceHash`、原始坐标、标准答案、cases、私有行或隐藏数量。
- 编程题、编译型程序填空与函数题的测试点文字保存在 `hint`。出题人选公开时设 `hintPublic`，允许组卷教师开放时设 `hintTeacher`，两项都是可选布尔值，不可同时为真。两项均未开启时为私有。旧视频仍由 `videoPublic ?? hintPublic` 决定公开范围。编辑往返保留这些设置，结构化题仍拒绝未知字段，上传和导入拒绝冲突或错误类型。添加提示不绕过结构锁。评测配置编辑器上传 YAML 或仅改全局参数时，普通测试点和子任务中的日期、数字形式文本提示均须保持字符串。学生题面不得包含测试数据、私有源码和标准答案。
- 作者端源码变更只使用 CodeMirror change mapping 更新整行区间；整体删除、交叠或无法确定的映射必须显式失效并阻止保存，不得靠附近文本或旧 anchor 猜测恢复。
- P3.21/P3.22/P3.23 是不可拆部署单元；生产唯一旧函数草稿只能经过备份、只读 plan、确认、精确迁移和 verify 后切换，不维护旧协议双读双写。

## 防 AI 标记协议

- `ProblemDoc.antiAiMarkers` 是隐藏复制提示的唯一 canonical 元数据；题面 Markdown/结构化题面正文不得写入真实零宽字符或隐藏文本。标记保存稳定 ID、题面字段路径、UTF-16 边界、亲和方向、短上下文和独立 revision。
- 标记与题面必须通过同一授权写入口和 `structureRevision` CAS 保存。浏览器只做确定性的单次编辑映射；删除、替换跨过边界或上下文不一致时必须阻止保存，禁止按邻近文字猜测恢复。旧题第一次添加标记只允许显式 expected revision `0` 的单题 CAS，不做批量回填。
- 作者端可读取完整标记并显式预览学生题面与复制结果；普通公开投影、比赛投影和学生题面不得包含内部上下文、亲和方向或 revision。学生端只有在当前真实性 Context 的 `antiAiCopyInjection` 生效时才能收到最小安全视图（ID、路径、位置、注入文本）。
- P1.6 仅定义标记 schema、作者维护和安全 serializer；实际 copy/cut/selection 注入属于 P1.7。未启用策略的普通题目复制行为必须保持不变，打印/PDF、屏幕阅读器和正常视觉渲染不得出现隐藏文本。

## 结构化编程题面协议

- 教师在编程题编辑页点「保存修改」时，若同时调整了知识点，先展示标签增删，确认后依次保存标签和题目。标签单独保存不推进题面版本。题面图片和代码题测试文件上传各推进一次带题型的题目版本，编辑器只接续本次上传确认的连续版本。遇到并发修改时保留输入，供教师核对，不得用新版本号自动覆盖。
- 网页新建的编程题使用 `statementFormat:'structured-v1'` 与 `programmingStatement` schema v1；canonical 固定为 `zh-CN` 的背景、描述、输入、输出、样例和总提示，区块顺序不可配置，时空限制只读取实际评测配置。
- `programmingStatement` 是结构化题面的唯一写入源；`content` 只能由服务端 compiler 在同一次 revision/CAS 写入中生成。任何直接 content 写入、未知字段/schema、canonical 与投影不一致或校验钩子改写都必须 fail closed。
- 草稿可保存 `undecided`；发布或加入正式容器前必须确认所有区块状态、非空描述、合法有序样例和有效时空限制。样例只接受服务端按数组顺序生成的严格 `inputN/outputN` 配对。
- 学生端只消费 client-safe serializer；普通题目、比赛和 Exam Mode 共用同一结构化视图，IDE 直接读取安全样例数组。不得下发作者 canonical 或把样例自动当作正式 testdata。
- 无 `statementFormat` 的既有题保持 legacy 行为。旧题转换必须由操作者显式发起，以当前 revision 与原文 fingerprint 一次性 CAS 写入；未归类内容非空时拒绝，转换后不得退回自由 Markdown。
- P2.23 schema v2 新导入必须同时提供 canonical JSON 与等值 Markdown 投影；schema v1 仅可 verify。原始 Hydro/ICPC 包显式保存为 `legacy-import-v1`，禁止请求路径回填或批量静默转换。

## 来源模板协议

- `problem.source_templates` 按域保存唯一来源模板目录；运行时只读取持久定义。旧 9 种模板仅通过显式 `problemSourceTemplates` 初始化脚本创建，先只读 plan，再以备份确认和 fingerprint apply；不得在请求或启动时回填、使用静态默认值兜底或恢复已删除模板。初始化不修改既有题目、题号和计数器，存量来源与命名空间不一致时必须中止并明确处理。
- 历史 `self` 来源与自定义命名空间混用时，只有用户确认精确范围后，才能在同一初始化工具中显式传入 `reconcileCustomSelfNamespaces`；工具为指定命名空间创建同名、同字段与标签规则的模板，并按完整题目指纹及原来源 CAS 仅替换 `sourceMeta.template`。应用必须完成备份并以 plan fingerprint 确认停服，题号、标签、题面、计数器与作答均保留；默认初始化仍拒绝不一致的数据。
- 来源模板管理页 `/p/source-templates` 的读写只允许 `PRIV_EDIT_SYSTEM`。每个模板绑定一个已有命名空间，多个模板可共用编号；字段限年份、季度、等级、场次，可都不选；标签由固定标签和可选年度规则生成，显示名与标签规则独立。编号依赖年份时必须声明年份，天梯模板必须明确全国/省级分支。
- 引用数按本域所有当前题目统计，包含草稿、隐藏与归档。存在引用时只允许改名和启停，禁止改变字段、标签规则、命名空间及删除；引用清零后解除限制。停用只拦新增引用，已有题目与草稿继续读取、编辑和发布。创建与来源纠正、模板修改/删除及命名空间删除共用既有进程内写入边界，实际写入重新查引用并校验 revision；命名空间存在绑定模板时不能删除。
- 网页、导入、审核、训练匹配与标签预览共用模板定义；训练匹配使用明确的主来源标签，模板改名不重写题目。旧格式题包导入只自动提供自命题模板声明的年份，需要额外字段时明确拒绝并引导使用带来源信息的批量导入。

## 题号命名空间协议

- Problem 归属只认显式 `pidNamespaceId`；运行时不得从 PID 前缀推断、补写或修复命名空间。P2.38 源码与 P2.39 全量迁移是不可拆部署单元。
- 内置命名空间固定为 PAT 乙级、PAT 甲级、自命题 P5、牛客、HDU、天梯赛和 CAUC；内置编号规则不可改删。自定义命名空间仅支持大写前缀加四位数字，首次分配后前缀和起始编号永久锁定，只能停用或重新启用。
- 自命题 P5 在具备基础出题权限时默认可用；其它命名空间必须同时具备基础出题权限与该命名空间 author/manager 授权，`PERM_CREATE_PROBLEM` 不得绕过 namespace gate。
- `author` 只控制该命名空间的新题创建，`manager` 只增加普通出题人并审核/退回/发布隐藏托管题，`editAll` 独立控制该命名空间全部题目的内容、数据、配置和元数据维护。manager 不隐含 editAll；仅全站管理员可授予 manager 或 editAll。
- editAll 不得绕过比赛/考试进行中保护、归档保护、首次提交结构锁、结构 revision/CAS 或专用发布流程；撤销 namespace 授权只影响后续 namespace 能力，不回收既有 per-problem 角色。
- 已审核（`metadataStatus:'confirmed'`）托管题的正式标题只允许全站题库管理员（`PRIV_EDIT_SYSTEM`）通过普通元数据写入口（编辑页的独立 `formalTitle` 字段、以管理员身份调用的 tagger 应用接口）直接修改，服务端以独立的 `formal-title` 写入能力校验，且该写入不得同时公开题目；编辑页的 `title` 字段仍只承载草稿工作标题，已审核题收到 `title` 必须拒绝；出题人、维护者、manager 与 editAll 均不得直接修改，manager 只在隐藏题目的审核发布流程中确定正式标题。
- P2.39 迁移只允许按备份、只读 plan、计数与非目标哈希、SHA fingerprint、人工确认、CAS apply、verify、审计顺序执行；禁止请求路径静默回填或修改未在计划中精确列出的题目。

## 团队 ACM 赛前组队协议

- `contest.teamBatches`、`contest.teamBatchTeams`、`contest.teamBatchInvites` 只承载比赛创建前的组队协作；每名用户在同一开放批次最多属于一支 1–3 人 active 队伍，关闭批次后所有阵容写入冻结。
- 组队能力按实际 ACM 计分规则判断，配置化比赛以 `setConfig` 为准。教师可在未排期的草稿中手动建队，排期后才能预绑定、定版批次和同步 Vigil。未发布时学生不能进入队伍、使用团队代码或提前触发浏览器封锁。
- 团队比赛可先通过 `plannedTeamBatchId` 预绑定同域开放或已关闭批次；预绑定只用于赛前管理预览，不创建临时 ContestTeam，也不参与任何运行时授权或计分。批次关闭后，管理员必须在比赛开始前、无 Record、无既有 active ContestTeam 时显式定版，整批校验后生成新的 `contest.teams` 快照并写入 finalized `teamBatchId`、清除 planned 引用。任一成员不符合目标比赛的 `assign`、`participantScope` 或账号参赛权限时整批拒绝且清理本次准备态；`_code` 是开赛入口凭据，不在赛前快照时自动代领。
- 本站单 Hydro 进程通过同一 contest 级轻量边界串行化快照激活、ContestTeam 写入及运行时队伍读取，保证多文档快照不会以半批状态对应用可见；禁止新增绕过该边界的 active team 游标或直接写入口，也不为此引入 Mongo 事务、队列或分布式锁。
- 计分、提交授权、榜单、Vigil 角色、Record 和虚拟打印只读取比赛内 finalized `ContestTeam`；打星只认该文档的可选 `unrank` 字段，不回查批次，也不从队员 `ContestStatus` 合成。存在 planned 引用但尚未定版的团队赛必须以 `team_batch_not_finalized` fail closed。禁止运行时回查批次、复用批次 teamId、自动同步或把赛内修正反写批次。一个关闭批次可用于多场比赛，但每场必须生成独立 teamId 与 snapshot hash。
- 本节的“P1.17”是团队 ACM 旧计划编号，不是 `docs/PLAN-2026-08-09-monthly.md` 中“网络锁正式控制面”的 P1.17。该旧任务不修改 Vigil Server 或 Client，不需要迁移或回填历史比赛与队伍；部署只加载 OJ/UI 源码及等值 partial/普通索引，不得顺带创建批次、绑定比赛或连接 Windows 主机。
- 赛前就绪检查只允许管理员按需执行，复用定版的 canonical 阵容校验并返回聚合诊断；结果不是授权令牌，不能缓存、自动修复、自动关批或自动定版，实际定版必须重新校验。

## Vigil 客户端发布成本

- `astra-ci/**` 只用于构建和验证。三个仓库使用同名分支，OJ 先提交公共样本，Client 与 Server 分别校验样本一致性，私有 Server 侧运行 OJ 录像进度和下载联测。这些分支不运行发布步骤。Windows CI 使用候选安装包内的 FFmpeg，机房镜像与 500 台双录另行验收。
- 同域同场的作答状态轮询最多等 40 毫秒，每批最多 64 人。只共享该批次的读取，按人核对机器绑定、检查项与例外。开卷、交卷和正式写入实时复核。草稿批量暂存在同一学生写入锁内逐项校验截止时间和版本。性能切档分批核实回执，调档或回退前重新核对权限与目标。资源验收分别按固定与更换机器标识各跑五轮，每轮 500 台。
- 制镜核对文件清单、当前启动、服务进程创建时间、已认证连接与实际能力。活动中验证身份更新须保留现有网络策略、机器密钥和命令游标，通过原登记通道复核旧授权后重连。校时前后的进程代际按系统记录的创建时间识别。

- 本轮统一升级后以独立的 `runtime_hello` v1 协商 GUI 和常驻服务能力。OJ 管理考试与授权，Vigil Server 按当前已认证连接编排操作，终端只执行随包内置的有限动作。配置、规则、提示和步骤优先由服务端维护。不得从客户端版本号、离线快照或另一个进程推断本连接的执行能力。
- 定向预登录的个人和团队启动消息共用 `vigil-launch-v1.json`。考试子页只在当前域、本场 `/exam-mode/:tid/` 下确认可见，使用新页面序号。设备变化和自检过期只重做对应项目。补传按传输开始时的命令、版本和实际限速归属，跨版本传输和实时通道不作测速样本。
- 三端协议变更须对照 `packages/common/tests/fixtures/vigil-runtime-v1.json` 与 Server、Client 的同名样本，更新真实生产者并在消费者验收。保留旧授权、在途操作与录像。历史命令公钥只核验本机、本活动、当前游标匹配的持久事实，不接受新命令或推进历史游标。
- `adjust_client_performance` 与 `approve_open_exception` 分别授权调整本场性能和批准例外开卷。复用完整所有者与管理员判定。协作者按单场显式授予，预设、作答控制和分享码的初始勾选不包含这两项。

- Windows 客户端部署成本极高：版本、完整 CI 包、下载站、母机安装、奥易推全场。能在 OJ 或 Vigil 服务端解决的，不要改客户端。
- 登录排查用匿名 `trace` 串联同一次启动，用 `page` 区分页面。OJ 分别记录会话写入、Cookie 写入、工作台处理和模板渲染耗时。受跟踪的会话更新未命中时标记失败，停止回写 Cookie。只对客户端工作台记录渲染耗时并加载首屏探针，错误页不重复计时。页面报告等待、首屏、离开和分阶段错误，不记录原始链接、凭据、异常正文或答卷。现场验收以同机首次登录后能直接作答为准。
- 任何客户端改动在写进代码之前先问两句：这个东西真的存在吗？真的能用吗？必须用将要打进安装包的那一份真实程序验证，不能只看参数字符串、假 ffmpeg 或文档里的旧选项。
- 2026-10-10 教训：0.8.5 把 `-vsync vfr` 写进录屏命令。本机 ffmpeg 9 和安装包里的 ffmpeg master 都已经删除该选项，只认 `-fps_mode`。参数测试和假 ffmpeg 都没拦住，发出去后录屏全部起不来，只能再换一遍客户端。

## SRS 停止与录像协议

- 录像及关联证据永久保留，不安装或恢复自动清理、按天 TTL 删除或自动替换后删除原录像的转码任务。旧 `vigil-cleanup`（含 7 天录像与 30 天会话清理）和 `vigil-transcode` 的 timer/service 已移除；删除录像或批量转码只能另经用户明确授权。部署必须核对 cron、systemd timer、tmpfiles 和应用内任务，不能仅注释掉清理调用。
- 录像节点的 [进度采集](ops/srs/README.md#录像写入进度) 只读取当前 SRS 发布和打开的临时文件。Vigil 以节点、会话、绑定代次、流代次及发布者核对增长。未采到、证据超时和待封装须分别展示。容量缺测时保留未知。
- 使用 `krypton-dvr-shutdown-v2`。纯监看 `live-nodvr` 在 SRS 源头关闭录像。停录不影响已产生的自动、手动录像登记。推流时保存会话归属，缺少绑定时只有唯一相交且完整覆盖片段的会话可认领。归属不明保留待核。相同来源和文件的回调重试复用原记录。
- SRS 6.0.184 的部署源码、停止修复和真实集成验收固定在 `ops/srs/README.md`；只改 systemd 信号或增加等待时间不能修复活动录像未封装。SIGTERM 必须关闭入口、结束 RTMP 发布并等待包括执行中的 DVR 回调，封装或回调失败须明确日志及非零退出。
- `srs.service` 必须在 Vigil 之前停止，停止超时不得自动 SIGKILL 丢弃录像；超时或非零退出须停止部署并排查。首次替换未修复的 SRS 前，先正常结束全部推流并核对录像和回调，不能让新 unit 被误认为已修复旧进程。任何构建都固定官方源码 SHA 与补丁，Linux 制品必须独立验收；不在停止、启动或部署中迁移、回填或猜测修复历史 `.tmp`。

## Vigil 入场、切场与作答恢复

- 身份、座位和服务器业务应答都有效时才展示网页登录。GUI、Service 各自核对本次连接和心跳序号。一次性票据只进 POST 请求体，页面独立使用临时浏览器配置。首次加载失败重新申请票据，已展示的工作台在断线时保留。自检窗口只处理当前座位、当前签名任务的固定步骤，取消以设备释放为准。
- Vigil 先记录会话切换意图。命令与会话、目标和绑定代次一致的成功回执才提交新绑定及其生效区间。审批、恢复、换机、选场与解绑共用该规则。重复请求查询原操作，切回同一场仍增加代次。客户端首次可见报告同时校验来源、域、用户、会话、场次、代次和页面序号。定向预登录只接受指定场次的候考或开卷页。
- 开卷和恢复在参与者写边界内重查本场要求、当前终端和适用的例外。服务器记录的有效网络策略覆盖时间决定能否继续作答，预定截止与已推送指令不能充当生效证明。远端调用放在写边界之外，提交本地变更前重查身份和控制版本。
- 候考、登录、自动报名和读取概况都不启动客户端个人计时。配置化题集显式创建轮次，旧式考试由 `/paper/:tid/start` 开卷，其余旧式比赛和作业由 `/exam-mode/:tid/start` 开卷。题面快照完成后、写入前重查同一用户、场次、绑定与检查状态。团队按本场正式队伍读取同一轮，队长提交补答时沿用撤销原交卷产生的控制版本。
- `contest.recoveryDrafts` 按域、本人、场次、卷、题目及版本隔离。换机后允许本人选择恢复，原机迟到写入拒绝。暂存不计分，正式保存、代码提交与交卷只读取正式记录。交卷意图绑定当次明确确认的轮次、试卷、编辑、身份和控制版本，回执不明先查原操作。
- 旧式比赛和作业在候考时退出只结束本次连接，正式开卷后按个人开卷时间绑定暂存。丢弃操作按题写入版本标记，迟到的旧请求无法覆盖标记。若其他编辑已先保存，则保留该版本供本人确认。
- 通知授权查询失败时按当前绑定重新核验，明确拒绝的通知不投递。全场网络状态与待投递版本一起保存，只有收到 OJ 确认才停止重试，已结束的场次补送最后状态时不重发网络命令。

## Vigil 普通浏览器封锁协议

- `client_required` 比赛入口 gate 与普通浏览器全站封锁是两条独立边界；前者始终要求当前比赛的有效 Client session，后者只能封锁 canonical 受众。学生 GUI 每次显式启动都必须先经固定本机 IPC、当前 Endpoint Service 连接和 OJ canonical 重新查询 active seat binding；bound 后通过已确认业务心跳的 GUI 连接申请短期票据，向同源 `/vigil-entry` POST 兑换 OJ 登录页，unbound 只显示座位码输入，查询不可用或畸形时 fail closed。Vigil Server 在普通登录、预登录兑换以及任何实际创建、恢复或人工批准 ExamSession 的写边界都必须独立重查同一 binding，不能信任 GUI 门禁或较早的审批事实。Windows 开机只启动 Service，不得自动弹出 GUI；本机不缓存 seatId，也不得让未绑定 endpoint 建立考试会话。
- 有效 Client session 只是其绑定比赛工作台的能力凭证，不是主 OJ 的全站通行证。该会话允许受控的登录兑换、选场、切场、交卷和退出接口，以及绑定域和 `tid` 的 `/exam-mode/:tid`、`/paper/:tid` 及携带同一 `tid` 且由下游再次校验的提交、题面附件和评测轮询端点；访问首页、全站记录、其它域、其它比赛或其它 `tid` 必须保留会话并重定向回绑定工作台。路由拦截必须在 `handler/before-prepare` 阶段完成，既不执行被拒绝路由的数据准备或业务逻辑，也不得在 Hydro 建立 handler 前直接返回导致重定向被改写成 500。该约束先于管理员旁路，管理员只有在普通浏览器 session 中才可旁路；考试壳内普通 HTML 表单的 4xx 错误不得退回主 OJ 壳。
- 显式学校、用户组或 legacy `assign` 受众在封锁窗口内提前封锁；邀请码继续要求 `ContestStatus.attend`。真正不限参赛的个人赛只封锁已经通过 Client 入场且存在 `attend` 的用户，不得再把域内全部已绑定学生视作受众。
- 团队赛只封锁未处于批次待定版状态且属于 active `ContestTeam` 的成员；不得用不限范围、预绑定批次或运行时批次回查扩大受众。
- Client 自动 attend 成功后必须立即精确失效 `(domainId, uid)` 封锁缓存并记录审计；团队定版、建队和成员变化必须在仍持有同一比赛轻量边界时同步失效对应域缓存，再执行邀请清理或 Vigil 网络调用。任何失效都要推进进程内 generation，禁止并发旧计算重新写回；退出 Client 不清除 attend，也不在窗口结束前恢复普通浏览器。不得为此新增数据库状态、后台任务或 Client/Vigil Server 协议。
- 题目集工作台在客户端模式下的所有请求必须落在既有白名单内，不得为工作台扩大白名单。
- 客户端登录、跳转和工作台加载使用同一次启动的匿名 `trace` 与每次页面请求的 `page` 关联。无查询参数的落地页复用 `/exam-mode/:tid` 上报计时，服务端复核域、账号、场次和会话绑定。`visible` 表示工作台内容挂载后经过两帧。只记录阶段、版本、导航类型、耗时和错误数量，不记录 URL、凭据或作答内容。

## Vigil 逐终端身份与命令协议

- OJ 的 `endpoint.registrations` 保存完整 machine fingerprint 与确定性 endpointId 的不可变一对一登记；历史 `endpoint.enrollmentBatches` 仅保留既有随机 endpoint 的 ownership 兼容，不再是安装或恢复入口。Vigil Server 保存逐终端公钥和状态；Windows 每次本地身份状态丢失后重新生成不可导出的 CNG machine key，并用稳定硬件摘要恢复既有 endpoint。Windows `machineId` 只允许由 SMBIOS System UUID（优先）或物理有线网卡永久 MAC（回退）确定性派生，禁止使用 Ghost 会复制的磁盘卷序列、MachineGuid、ProductId 或主机名兜底；没有硬件级来源必须拒绝登记。新 endpointId 由完整 machine fingerprint 确定性派生；既有随机 endpointId 不迁移，Vigil 通过 active machine fingerprint 唯一映射恢复原 endpointId。恢复只允许原地更新同一 active endpoint 的公钥并推进 credential revision，revoked/replaced/pending 身份不得自动恢复；换钥恢复时 Vigil 仍存在未到硬截止且可能已送达的网络策略、又没有之后成功 stop 事实时必须暂缓恢复。镜像带着同一密钥重连时不得暂缓上线，必须按网络策略节在本机已空且最新命令仍是成功 apply 时补发同一把锁。未知 machine fingerprint 由 Vigil 先经 service-token 让 OJ 幂等确保确定性登记，再创建同一 active credential；OJ 不可达、登记响应畸形或任一唯一性冲突时保持不可考试状态。当前机房部署明确接受 machineId 可被知情者伪造的风险；CNG 私钥证明只证明本次启动密钥持有，不把硬件摘要提升为不可伪造的密码学认证。Vigil 与 OJ 都对 active/登记硬件摘要实施唯一约束，重复硬件摘要不得生成第二个 endpoint。
- Endpoint WebSocket、截图上传和后续终端写入口只接受活动逐机凭据的短期签名证明；共享 `client_token`、空配置开放、裸 `ws://` 和只靠硬件指纹的兼容路径均禁止。客户端必须使用 `wss://` 并固定部署证书的 SPKI SHA-256；证书或固定值不匹配时 fail closed。
- Server 下发的能力命令必须是版本化 ES256 envelope，精确绑定 endpoint、activity、command、revision、签发/过期时间和显式能力名称。客户端在执行前持久化每个 activity 的最高 revision；重放、过期、错 scope、未知 schema/命令或签名失败均不得执行。协议没有 shell、脚本、任意可执行文件或任意文件写入能力。
- 新安装不创建入网批次、短码或 replacement 批次；硬件更换通过新机器的确定性登记、座位绑定换机确认与旧 endpoint 显式吊销完成。终端吊销仍只允许 `PRIV_EDIT_SYSTEM`。日志可记录 endpoint、machine fingerprint 摘要、credential revision、stage/reason，但不得记录私钥、公钥签名、token、旧完整入网码或剪贴板/文件正文。
- P1.8 只建立身份、入网、加密固定、签名命令格式和持久 replay gate；不提前实现 P1.9 的服务常驻控制连接、P1.10 的网络策略或 P1.11 的逐命令执行会话/ACK。P1.8–P1.12 是不可拆生产协议单元，独立本地提交不授权部署或连接真实 Windows 主机。

## Endpoint Service 协议边界

- Windows 常驻进程固定为 SCM 自启动的 `Krypton Endpoint Service`；沿用既有内部服务名以支持原位升级。Endpoint Service 独立持有逐机器长期身份、建立 `/api/ws/endpoints/:endpointId` 常驻连接并上报精确版本与 capability；学生 GUI 只能通过本机严格 schema IPC 请求既有 WebSocket 登录或截图上传所需的短期签名，不能直接打开长期私钥。GUI 与 Service 的短签名必须绑定不同的精确用途，禁止跨路由复用。
- Endpoint Service wire protocol 2 要求 hello/heartbeat 上报当前网络策略状态，并要求 command result 回显签名活动与命令 revision；protocol 1 只允许被严格解析并持久记录为 incompatible，不得进入命令平面。最低 Service 版本为 0.3.0，协议版本与最低版本在握手时 fail closed。Server 只能向终端已明确公布且版本精确匹配的 capability 下发命令；终端只通过编译期静态注册表分派严格 schema 命令，禁止动态 DLL、脚本、shell、任意程序启动或通用文件写入。模块尚未真实实现时不得发布空 capability；P1.9 只公布 `endpoint.status@1/ping`。
- 凭据换机或吊销必须在同一 endpoint 边界内同步关闭旧 GUI 与 Endpoint Service 连接；每条已建立连接仍逐消息重查当前 credential revision。重复连接只保留最新连接，协议不兼容终端必须出现在只读运维列表中并带稳定原因。
- Endpoint Service 的 TLS probe、WebSocket Upgrade 和 hello 协商必须异步且各自有硬截止；SPKI 匹配前不得生成或发送签名证明。双端协议只接受严格文本 JSON object，签名命令顶层与 integrityProof 也必须 exact-key，二进制、畸形、未知字段或未知消息一律 fail closed。Endpoint Service 与 GUI 使用独立的持久防重放游标；Windows 普通用户 GUI 不直接读写管理员状态，而通过受信本机 IPC 由 Service 校验并提交自己的独立游标。日志只记录 endpointId、版本、capability、commandId 和 stage，不记录签名、入网码、token、代码或截图正文。P1.8–P1.12 是首个不可拆部署单元；完成单项本地实现不得提前连接或切换真实 Windows 主机。

## Endpoint 持久网络策略协议

- `network.policy@1` 只接受编译期固定的 apply/status/stop 三种严格命令。apply 的签名 payload 必须精确绑定 activityId、单调 policyRevision、targetEndpointId、startAt、hardEndAt，以及仅含 hosts/ips/ports 的策略；同一时刻只允许一个持久活动，热更新不得改变活动时间窗。网络命令必须按“签名与语义预验、持久 pending、提交 replay、执行 WFP”顺序处理；active 只允许 revision 精确等于防重放游标，只有已完整验签且语义可重建的 pending 可在崩溃恢复时采用严格更高的已签名 revision（允许跨过未提交的拒绝命令），禁止相等、回退或从非 pending 状态推进游标。Server 对成功结果必须按 commandId 与命令类型之外，再精确核对 apply 的活动、revision、时间窗和策略；stop 结果必须回报被释放的活动与 revision，不能用另一活动的状态冒充成功。
- Service 是持久锁唯一 owner；GUI 短 lease 与持久活动冲突时 fail closed。控制面断线或 Service 停止不得解锁，恢复时先验证签名状态再恢复规则；释放只允许签名 stop（含本机无活动且 WFP 为空时认领当前签名 stop）、硬截止或提升后的本机管理员 recovery。心跳 inactive、硬截止和本机 recover 都不得冒充这条 stop ACK。首次清理失败必须保持可观测的 release_pending 并重试，不得谎报 inactive；硬截止同时使用绝对 UTC 与本次进程的单调时钟，避免墙钟回拨延长活动。
- 策略语义只包括精确域名、前导整标签通配域、IPv4/IPv6、IP/CIDR 与全局目标端口；不支持 URL path、MITM 或证书注入。Windows 规则必须以同一 WFP transaction 替换，许可地址与端口显式做笛卡尔积；活动期间 Endpoint Service 是本机唯一 DNS 出口：所有进程只能到 loopback:53 的 Service 转发器，上游真实 resolver 的 53 端口只允许 Endpoint Service 可执行文件；DHCP 只通向协议所需广播/组播目的地，隐式 Vigil 控制面只允许 Endpoint Service 可执行文件使用，最终 v4/v6 block 为硬阻断。域名规则由 Service 转发器观察 DNS 应答实现：只转发策略内精确/前导整标签通配名，其它名字回 NXDOMAIN；观察到的 A/AAAA 必须先以 WFP 事务提交为 permit，再把应答交给客户端；精确名在 apply 时预解析。活动期间网卡 DNS 被改为 loopback，原值先写入 machine trust 下的 network-dns-state 再修改，恢复验证成功后才删除该文件；过滤器、网卡覆盖、状态文件、转发器四者同生同灭。未解析主机保持阻断，并在 status/log 中明确报告。不依赖 Windows Firewall Dynamic Keyword。
- Endpoint Service 信任的控制面地址、SPKI、公钥、网络状态、Service 防重放游标与由 Service 代管的 GUI 独立游标必须位于独立的 `%ProgramData%\KryptonVigilMachineTrust`；普通 GUI 的 `config.kvs` 继续留在共享配置目录且只承载普通本机设置，不得成为 Service 或 GUI 的 endpoint 身份信任输入。GUI 每次启动必须从固定路径、LocalSystem 的 Service 严格 IPC 取得 client-safe endpointId、控制面和命令公钥投影并覆盖共享配置中的同名字段；Service 不得向用户可控共享路径写身份投影。machine trust 根及其 `ServiceState` 必须在创建调用本身携带 SYSTEM/Administrators owner 与受保护的 SYSTEM/Admin-only DACL，普通用户不得拥有父目录 `DELETE_CHILD`；预存的不可信根必须 fail closed，禁止静默接管或在共享目录下只加固子目录。每次读取前重新验证，父路径任一 reparse point/junction、符号链接或非普通文件都必须 fail closed。提升恢复可以清理 WFP，但父路径不可信时不得沿该路径删除文件，必须明确报告状态路径未修复。状态文件缺失但 WFP 中仍有 Krypton 托管过滤器时必须拒绝启动并要求提升后的恢复，禁止猜测状态或静默解锁。卸载只允许 inactive/无状态，必须先取得 SCM 删除句柄，再事务删除托管过滤器和持久子层并恢复网卡 DNS，最后删除服务；任一步失败都不得留下无 owner 的半卸载状态，原服务此前运行时必须尝试恢复。恢复工具只可查看安全摘要、导出不含签名正文的诊断或清理 Krypton 管理的规则，不提供万能密码、恢复码、通用配置编辑或远程命令。提权 WFP 集成测试必须默认不注册、显式开启，并以栈展开清理隔离的持久规则。
- Endpoint 身份轮换必须先停止既有 Service，并在联系 Server 前确认持久网络状态仅为 missing/inactive 且不存在托管过滤器；active/apply-pending/release-pending 必须拒绝轮换并恢复原 Service。新 endpointId 激活后，已验证的 inactive 状态必须幂等重绑到新身份，再初始化新 replay cursor 并重启；失败保留受保护 pending claim 供同一码重试。`RotateEndpointKey` 与 `SkipEnrollment` 必须 fail fast 互斥，既有服务轮换不得再次调用 `CreateService`。

## Endpoint 执行事实与 ACK 协议

- Vigil 以 `EndpointExecutionSession` 持久记录每次认证连接，以 `EndpointExecutionCommand` 持久记录签名 envelope、endpoint/activity/command revision、capability、预期策略 revision、连接 session、过期时间和最终结果。命令必须先与 replay cursor 在同一数据库事务中创建为 queued，才允许尝试 WebSocket 发送；随后只进入 sent、applied、failed、expired 或 offline，禁止用内存 pending 充当 canonical。Server 启动时必须把遗留 queued 明确标成未发送的 offline，允许同一不可变策略用新的 command revision 重试；sent 不得据此猜测结果。
- Endpoint 的 `command_result` 必须回显签名命令的 `activityId` 与 `revision`，并与持久 commandId、endpoint、capability、command 和预期网络身份精确核对。相同终态 ACK 幂等；冲突、未知、未发送、过期或降级结果 fail closed。已经持久接受但 WFP 首次执行失败的 apply/release pending 仍保持 sent，不得误记 failed；Endpoint 通过现有心跳和重连 hello 持续上报实际网络状态，成功重试后由原命令精确收敛为 applied，超时仍进入 expired。Server 重启把遗留连接标为断开，但不把 sent 猜成成功；apply 只有完整活动授权与唯一未决命令精确一致时才可补记 applied；stop 还必须由受保护的持久状态回报最后成功 stop 的 commandId、command revision、activityId 和 policy revision，普通 inactive 或硬截止不得冒充 stop ACK。重连对账与终态写入必须原子或 CAS，过期及并发 ACK 只能形成无副作用的 no-op，失败注册不得留下在线会话。
- 单站只使用现有数据库和 endpoint 级 asyncio 边界；不为 P1.11 引入消息队列、分布式调度或 Dashboard 共享 token 权限模型。P1.11 不提供独立网络锁管理入口、不创建 OJ 业务活动，也不复制 OJ canonical；这些仍属于 P1.12–P1.17。

## 考试网络策略与目标快照协议

- 教师从考试基础设施新建活动时可选择「创建并计划」或只保存草稿。选比赛时带入名称和时间，保留教师手填值。策略页的「用于本次考试」按需保存、发布并选用，终端页预览同时核对活动配置版本。来源、来源指纹和终端清单与本场已选快照一致时沿用原版本，否则经确认后发布并选用。每步使用前一步实际返回的修订号或预览指纹，按教师看到的活动配置做并发校验。中途失败显示已完成的步骤，禁止自动重放。历史选择保留在详情中。计划和配置均不启动、热更新网络或派发预登录。

- `exam.policyTemplates` 是学校范围内可复用的策略草稿容器；草稿可改，发布后的内嵌 revision 不可改。每个 revision 只保存 canonical 域名、IP/CIDR、端口与 fingerprint；发布与启动必须显式允许 Vigil 控制面 host/IP，隐式 service-only 许可只给 Endpoint Service，不能让学生 GUI、截图或 SRS 通。已填端口时还必须包含控制面端口和 `1935`。发布校验必须通过受信 resolver 取得本站 Endpoint Service 的实际控制面 host/port，并按终端相同的去重与端口展开语义把隐式 service-only 许可计入 4096 条规则上限。resolver 缺失或控制面无法解析时 fail closed。归档模板不得删除历史 revision，回滚只重新引用旧 revision，不生成反向 patch。
- `exam.targetAssignments` 每个 ExamEvent 最多一份动态来源草稿。教室、endpoint、seat、考试座位和 userbind 用户组必须通过受信 resolver 在确认时重新解析；resolver 未注册、来源漂移、空目标、跨学校 endpoint、重复 endpoint，或缺少精确 `network.policy@1` 的 apply/status/stop 任一固定命令时一律 fail closed。发布只保存显式、排序后的 endpoint IDs、来源 fingerprint 和目标 fingerprint；后续组、座位或绑定变化不得改写旧 revision。
- `exam.eventNetworkConfigs` 只保存当前活动引用的 policy revision 与 target revision。每次分配都重查 ExamEvent、学校、模板/目标归属和不可变 revision，并用 CAS 形成新的配置 revision；未来执行会话必须固定读取这两个引用，不能运行时回查动态来源。
- ExamEvent 学校/生命周期 mutation 与 P1.14 的事件关联写入必须共享同一 `(domainId,eventId)` 单进程轻量边界，并在取得边界后重读事件、重查权限、学校和归档状态；不得仅靠跨集合先读后写维持不变量，也不为此引入 Mongo 事务或分布式锁。P1.14 只建立 OJ canonical schema、验证/确认边界和审计，不直接调用 Vigil、不发送终端命令，也不提供正式 WebUI。目标与控制面 resolver、执行同步由 P1.15 接入，工作台属于 P1.16；P1.13–P1.17 仍是不可拆生产部署单元。

- 步骤栏与执行页共用停止状态。只有停止请求已收到回执、派发完成、终端清单非空且每台均确认停止成功，才能显示「已停止」。
## 教室终端与实体座位绑定协议

- `exam.endpointSeatBindings` 是实体座位与 Endpoint 长期一对一关系的唯一 canonical；实体身份固定为 `(domainId,classroomId,sourceSeatId)`，label、坐标和装饰变化不得改变绑定。active 座位与 active endpoint 都有域内唯一约束；解绑保留原文档和完整单调历史，禁止删除历史或按主机名/label 猜测绑定。
- `exam.seatOperationalProfiles` 是教室实体座位能否用于考试和业务朝向的唯一运行配置；revision 以 `(domainId,classroomId,layoutRevision)` 为边界不可变追加，完整绑定学校、历史布局 fingerprint、全部规范化实体座位和内容 fingerprint。某个布局尚无持久 revision 时只派生 revision `0` 的 `enabled + facing:unset` 默认投影，不在读取或部署路径写库；布局换版重新从该布局的默认投影开始，旧布局 revision 继续精确可读。每次写入必须提交当前布局、完整 seat set 与 expected revision，通过唯一索引 CAS 形成新 revision；seat entry 只允许 `enabled`、`unset|up|right|down|left`、固定禁用原因及可选备注，恢复必须清除原因和备注。该配置不得修改导入布局的 sourceSeatId/label/坐标/rotation，不得解除长期 Endpoint 绑定，也不得把离线状态自动持久化成禁用。
- 配对窗口按教室和全局单调 revision/CAS 管理；每次开窗创建新文档，旧 window、code digest、claim、decision 与 actor 事实永久保留以支持 ACK 丢失恢复，不得用“当前窗口”覆盖历史。不同实体座位 mutation 可并发，但同座位串行；开窗/关窗使用排他的教室 window transition phase，并等待该教室所有在途绑定、换机、取消与解绑完成。域删除在删除 domain 根之前建立排他 lifecycle gate，等待在途 mutation 并阻止新 mutation，直至全部 domain cleanup 完成；等待者随后必须重读教室、座位与 endpoint ownership。跨文档写入中断后只能从 binding 单调历史精确收敛对应 window，禁止把已完成绑定取消掉或覆盖首次审计；HTTP retry 只能记录显式 replay 事件并携带 canonical actor，不得冒充当前操作者完成了一次新 mutation。明文座位码 canonical 固定为 8 位 ASCII 数字，管理员页面仅显示成 `XXXX-XXXX`，终端传输与输入不含横线；同一窗口内必须唯一，Mongo 只保存 SHA-256 摘要与两位提示，日志、oplog、Vigil 和 Endpoint 均不得持久化或输出明文。码短 TTL、单 endpoint 认领并按 endpoint 限速；同一已认证 endpoint 持同一码只允许无副作用恢复既有结果，不能再次消费或改写首次审计，另一 endpoint 必须拒绝。
- OJ 保存绑定、窗口、换机与解绑事实；Vigil 只在已认证且仍为当前连接的 Endpoint Service 与 OJ service-token 路由之间转发严格协议。座位配对要求 Service `>=0.4.0`，普通 GUI 只能经受信本机 IPC 请求当前 Service 发送，且在发送配对码或查询当前绑定前必须核对命名管道服务端为固定安装路径下的 LocalSystem Service；Service 同时核对调用方来自固定 GUI 路径。配对不是远程命令 capability。任一未知字段、错 requestId、旧版本、断线、超时或畸形 OJ 响应必须 fail closed；秘密不得进入日志。奥易/Ghost 按最坏情况视为每次重启整盘还原且不提供任何穿透：固定程序目录为 `C:\Program Files\KryptonVigil`，基线只保存不含 endpointId、私钥或 seatId 的 Server URL/SPKI bootstrap。Service 缺少本地身份时必须按运行时 machine fingerprint 向固定 Vigil 执行同一个 ensure 操作：已存在 active mapping 时原地恢复 endpoint 并轮换本次凭据，未知 fingerprint 时由 OJ/Vigil 原子登记确定性 endpointId；随后重建受保护 config/replay 状态并继续使用 OJ 中原座位绑定。复制来的本地 config、私钥和 replay 只有 registered fingerprint 与当前机器精确相等时才可采用，否则必须在确认无持久网络 owner 后安全清除；Server/OJ 未确认、网络结果未知、revoked/replaced、重复或冲突身份一律保持不可考试状态。`%ProgramData%\KryptonVigilMachineTrust` 与 CNG key 在单次 Windows 运行期间仍是 Service 的受保护事实源，但不再作为跨整盘还原保持 endpointId/座位绑定的前提；本机始终禁止缓存或猜测 seatId。
- 硬件更换会按新机器的 runtime machine fingerprint 登记新的确定性 endpoint；座位换机确认前必须重读 binding/window/seat，展示旧/新 endpoint 与当前或未来活动引用并绑定 confirmation fingerprint，完成后再显式吊销旧 endpoint。换绑和解绑不得修改已发布 target revision 或进行中 execution 的 endpoint 快照。
- `classroom` 目标来源按当前 active bindings 展开；`seat` 来源 ID 固定为 `EndpointSeatBinding._id`。解析必须重查 domain/school、binding canonical、finalized endpoint ownership、Vigil credential/协议/能力，并在联系 Vigil 前拒绝重复 endpoint；发布后仍只使用冻结的 endpoint IDs。
- P2.2/P2.3 与 OJ、Vigil Server、Endpoint Service 三端配对协议是不可拆部署单元。完成本地实现不授权连接真实机房、建立生产绑定或启用旧 Vigil SQLite seat-label 子系统。

## 考试预登录票据协议

- prepare 只读取已发布的固定座位分配 revision，并重查 ExamEvent、Contest 入口资格、当前 userbind、实体座位绑定和 Vigil Endpoint 在线/版本/能力/活动会话；只返回完整逐项诊断与 preparation fingerprint，不创建票据或命令。confirm 必须在同一 ExamEvent 轻量边界内重新计算并精确匹配 fingerprint；任一硬错误阻止整批投递。
- `exam.preloginBatches`、`exam.preloginTickets` 与 Vigil 的持久 request/command/link 是响应丢失后的恢复事实。batch/request/ticket identity 必须确定且幂等；同 request 的重试只能收敛已有单调状态，已经兑换的 ticket 不得降回 issued。Vigil projection 必须按 revision 持久确认，未确认投影在启动后和固定周期内继续重发，不依赖终端再次重连或心跳。
- 明文 `KPT1-*` 只允许经 OJ→Vigil service-token material 路由交给票据绑定的当前 Endpoint；Mongo、SQLite、日志和 oplog 只保存摘要或引用。票据精确绑定 event、assignment、publication、uid、student record、seat binding、endpoint 与 workspace，并在兑换前重查这些当前事实；过期、错机、错 batch、活动或资格漂移以及不同 request 的重复兑换均 fail closed。
- 失败重试只接受当前 projection 中完整且精确的 `expired / failed / offline / rejected` 集合，保留其它成功 command facts。只有仍为 issued 的失败过期票据可 CAS 续期并把新摘要/期限精确同步给 Vigil；已兑换票据不得签发新会话，只能在 Vigil 重验原 command/link 与唯一 active session 后精确恢复。签名 launch payload 必须分别绑定 `ticketExpiresAt`、`commandExpiresAt` 与可空的 `resumeSessionId`；无精确恢复会话时两种期限必须相同且票据仍有效，过期票据不得借新的命令期限进入普通启动路径。初次 dispatch 在持久 request/link/command 前必须整批重查 active session；相同已 claim 请求的幂等读回不得被随后出现的会话改写。重试 requestId/idempotencyKey 内容冲突、投影漂移或非精确集合必须拒绝。
- `exam.prelogin@1/launch_prelogin` 必须先通过签名 envelope、endpoint/activity/ticket scope、双 expiry 与 exact payload 校验并持久提交 Service replay cursor，才允许启动固定安装目录内的 `KryptonVigilClient.exe`。启动只面向当前活动控制台用户，参数只能携带非秘密 ticketId 引用；无桌面 session、固定程序缺失或启动失败必须形成明确终态，不得循环拉起。
- 完整 `KPT1-*` 只可短暂存在于 OJ→Vigil→Endpoint Service 内存；不得进入 Service→GUI IPC、Client 命令行、普通用户文件或日志。Service 为断线精确重发可保留票据到收到确定的兑换响应，并须在兑换成功、明确失败或终态清理时清除。Service→GUI 的预登录 IPC 只传 ticketId 引用或兑换后的安全 launch/session，并同时验证固定程序路径与活动控制台；GUI 同时验证固定 LocalSystem Service。已运行 Client 的同用户接管通道也只传 ticketId 引用并复验两端程序身份。
- `launch / process_ready / redeemed / page_ready` 必须按固定 revision 持久化后逐阶段 ACK；最终成功还必须绑定 exact command、ticket、session，并验证浏览器最终主文档与严格校验过的 launch URL 同一 origin（http 或 https，scheme/host/port 必须与签名 launch URL 精确一致）、精确命中签名命令所绑定的 canonical workspace path。连接重建只重发当前 exact stage/result；跨 WebSocket 的成功 ACK 只允许在 Server 已持久保存相同 page-ready/session 事实时收敛。Service 崩溃不得猜测成功：仍为 issued 的失败过期票据只按 P2.6 规则续期，已经兑换的恢复才必须使用同 ticket 对应的唯一 active session。
- ExamSession 创建与普通登录共用 endpoint + `(contest,uid)` 轻量边界，并在边界内重读 active session；预登录还必须重验当前 Contest role 与 batch/ticket/request identity。迟到的本机 IPC 失败不得把已兑换或 page-ready 事实降级；只有已持久失败的同 ticket 项可被更高 command revision 替换，成功项和在途项不得被重启。
- P2.6 只建立 OJ/Vigil 的两阶段预检、票据、持久投递投影与精确重试；P2.7 只补 Endpoint Service/Client 拉起、兑换、分阶段 ACK 与精确恢复，不包含 P2.8 检测或 P2.9 教师联调 UI。P2.6/P2.7/P2.9 的预登录链须兼容后同批部署和回滚；本地完成不授权连接真实 Windows 主机或生产环境。

## 一键考试准备整合协议

- 座位页进入「配置网络」时自动读取设置。只有活动实际引用的终端清单 ID、修订和指纹均匹配，且唯一来源为当前已发布座位时，才显示已按座位配置。按座位配置时沿用本次保存、预览和发布的返回值，以及教师操作时看到的活动配置版本。选用失败后可手动重试选用同一份已核对的清单。
- P2.9 复用 `/admin/exam-infrastructure/events/:eventId/seats` 与现有 ExamEvent、名单、分配、网络执行、监测预检和预登录 canonical；不得新增第二套 workflow 集合、后台编排器、队列或自动发布。教师按显式步骤生成并发布座位分配、配置目标、启动网络、运行终端预检、确认预登录，只能精确重试当前投影中的失败项。
- Krypton 预登录 workflow 必须由服务端从已发布 assignment 派生 endpoint，并同时固定 preparation fingerprint、当前 active network execution revision、policy/target 完整引用、硬截止、目标覆盖和 P2.8 hard readiness。预登录 endpoint 必须全部包含在冻结 target 中，网络执行必须在硬截止前对完整目标真实 `applied`；USB/进程/检测器 warning 只展示且不进入 drift fingerprint，离线、版本/能力不兼容、目标缺失或检测不可用属于硬错误。终端预检不得把 Service 处于 Session 0、学生 GUI 未启动时的 `foreground_interactive_session_required`，以及部分系统进程路径读不到（`process_path_partial_*`）当成展示 warning；进程快照失败、USB、禁用进程和其它检测器失败仍展示。
- confirm 必须在 ExamEvent 轻量边界内重新计算并精确匹配 workflow fingerprint，之后把确认时的 execution/policy/target/window 引用写入既有 `exam.preloginBatches` canonical。已完成的同 requestId POST 只按持久批次身份读回，不因后来事实漂移重复投递或重复记录 mutation；不同 payload 复用 requestId 必须拒绝。批次列表和恢复必须显示当时固定引用，不能拿当前 config 冒充历史确认事实。
- 页面在发送 confirm 前把 requestId 写入 URL；响应未知先按同 requestId 查询，换页优先恢复 URL 指向批次，否则只读取按 `createdAt` 确定的最新批次。首轮 dispatch complete 不等于完成，仍须轮询到每项 `applied/page_ready` 或明确 `expired/failed/offline/rejected`；成功、失败、在途和未处理必须分开显示。同一发布 assignment 已有批次时不得创建第二个 requestId，只能查看结果或按原 projection revision 与完整失败 ticket 集精确重试。明确拒绝且确认未建批次时清除请求 ID，允许重新预检。旧版座位表的批次仅供查阅。
- 外部考试没有受信 Contest workspace 时明确显示预登录不适用；仍可用教室或指定终端目标执行网络控制，不得创建空 batch、伪造名单/workspace 或把无名单解释成成功。500 人保持一个 canonical batch、一次服务端预检和 O(n) Map join，前端不得私自分块。
- P2.9 的 `workflow` 字段采用同一制品的兼容 reader 与受控 writer 分阶段启用：新制品先以 `exam.preloginWorkflowWriterEnabled=false` 部署并读取全部旧批次，确认不存在无 workflow 的遗留 `dispatching` 批次后才可显式启用 writer。任一 workflow 批次写入后，允许关闭 writer，但二进制回滚下限永久提升为能严格读取可选 workflow 的兼容 reader；禁止直接回到不认识该字段的 P2.6/P2.7 旧制品。该门禁只解决存储形状兼容，不得绕过运行时 readiness 或作为长期产品开关。

## 考试基础设施活动协议

- `exam.events` 是 Krypton Contest 与纯外部考试共用的 OJ 业务根；`type:'krypton'` 可在草稿期不关联 Contest，但进入计划态前必须关联当前域内且操作者可管理的 Contest，`type:'external'` 禁止伪造空 Contest。Contest 不拥有或驱动 ExamEvent 生命周期。
- ExamEvent 写入态只使用 `draft / scheduled / archived`；`active / ended` 由已计划活动的时间窗确定性派生，不通过后台任务改写。所有 mutation 使用 `revision` CAS，活动开始后 school/type/contest/time window 冻结，title 与 collaborator 仍可维护；归档是当前唯一移除路径，不开放绕过后续引用检查的硬删除。
- 基础设施管理员是 `PRIV_EDIT_SYSTEM` 或显式 `PERM_MANAGE_EXAM_INFRASTRUCTURE` 持有者。普通教师必须持有 `PERM_CREATE_EXAM_EVENT`，并在每次请求重新满足 userbind canonical 学校范围、owner/collaborator 与关联 Contest 权限；该学校范围与教师用户组同一口径：该教师的父学校、该教师本人学生记录所在学校，以及 `staffUids` 包含该教师的学校，再去掉不存在的学校；URL、前端 capability、schoolId 或 collaborator 列表均不能自证授权。活动列表逐项排除无权管理的活动，其余读取错误照常报告。
- 每个 revision 保存确定性的 `auditRef=exam-event:<eventId>:<revision>`，并由 OJ oplog 记录 actor、event、revision、变更字段和关联身份。P1.13 不创建网络策略、终端目标、Vigil execution session 或真实考试活动；这些只能由后续任务引用 eventId。

## 考试名单与候选座位快照协议

- `exam.rosterRevisions` 只保存从 userbind 学校/用户组或 Krypton Contest audience 显式编译出的不可变名单 revision。每份 revision 固定 ExamEvent、学校、选择来源、group/source fingerprint、明确学生与绑定 UID、排除诊断和相对上一版的 UID 增删；刷新只能追加新 revision，不得改写旧名单、请求时回填或后台跟随 userbind。
- 名单生成只允许当前仍可管理 ExamEvent、持有 `PERM_USERBIND_MANAGE_STUDENTS` 且仍具有对应学校与 Contest 权限的操作者（考试基础设施管理员可按既有全域权限旁路），并在同一 ExamEvent 轻量边界内重读事件和权限。userbind source 与 OJ 用户状态必须双读一致后才可落库；跨域、跨校、缺组、重复绑定、未绑定、用户缺失或停用必须明确拒绝或进入不可变排除诊断，禁止静默创建第二套学生事实。
- `exam.seatPlans` 是严格 v1/v2 union 的不可变候选范围 revision。无 `schemaVersion` 的 v1 字节、fingerprint 与单教室 `sourceSeatId` 语义必须永久保持可读；`schemaVersion:2` 固定 event、可选 roster，以及按顺序保存的多教室 classroom/layout/运行档案引用和各教室排序候选。Krypton ExamEvent 必须引用名单；纯外部考试可显式使用空名单。人数多于候选座位只记录诊断，候选范围本身不包含 UID→座位映射。
- `exam.seatAssignments` 同样是严格 v1/v2 union 的不可变正式分配 revision。v1 继续固定单教室、候选/可用座位和 UID→`sourceSeatId` 双射；v2 以 `(classroomId,sourceSeatId)` 为唯一座位身份，并冻结名单、全部教室/layout/运行档案、座位几何/朝向/可用性、绑定历史 revision、终端状态、策略/seed/算法/约束、最终映射与解释。相同输入、seed 与算法必须得到相同结果；禁用、未绑定、未知状态、座位不足或约束冲突必须返回完整诊断且不落半份 revision。随机 seed 只在显式首次生成或“重新随机”时更换，重新随机保留锁定项；人工换位和锁定只能追加新 revision，不得修改长期 Endpoint 绑定。
- P2.11 只启用 v1/v2 reader；P2.12 开始允许模型层显式追加 v2 seat-plan 与 assignment revision，但不创建迁移、回填或双写，也不在 P2.13 前开放跨教室教师 UI、在 P2.14 前接入预登录消费者。v2 算法只在教师圈定的候选教室内工作：enabled、布局状态有效且具有完整 active binding 的座位才可分配，Endpoint 离线或在线未知只进入冻结 warning；容量不足或锁定/人工约束冲突才阻止落库，满员近邻不得成为拒绝理由。默认策略先选择容量足够的最少教室，优先间隔策略可使用更多候选教室；同队每人一座并优先同室聚集，同队之间不计抄袭风险，异队/个人按规范化几何距离与明确朝向生成高/中风险边。`spatial-best-effort-v1` 的近邻图固定为每座按规范化距离、再按结构化座位身份稳定决胜的最多八个最近座位，并保存该有界图内的全部高/中风险边；这既是可解释算法语义，也是 500 座单文档的固定容量边界。实现固定为带 seed 的确定性有限 greedy 候选，不得声称全局最优或引入通用求解器、外部优化服务。
- P2.13 在既有座位页显式开放 v2 教师工作流：老师选择一至多个当前教室后追加候选计划，再选择策略生成、跨教室换位、锁定、重新随机、保存不可变 revision 并通过 publication CAS 发布。页面只投影冻结的教室容量、风险边、拆队、跳过座位、Endpoint 在线 warning 与未设置朝向；风险边明细和连线按需展开，500 人只保留一个共享座位选择器并使用 Map/Set 连接，不为每行复制完整座位控件。任何未保存的映射或锁定变化都必须阻止发布、CSV 导出和候选计划 mutation；请求在途、响应未知、重读失败或 assignment 不再精确引用当前最新 plan 时页面必须标记事实过期并关闭全部写入/导出，老师只能显式放弃未保存草稿后重读，禁止猜测写入结果。完全公开或仅靠邀请码且参赛者仍可变化的个人赛第一版不提供自动排座，也不得用学校、用户组或瞬时 attend 绕过；只有固定受众或已定版团队名单可进入 v2 写边界。CSV 必须携带教室/座位/Endpoint 身份并中和公式。v1 历史继续只读兼容，P2.13 不修改长期绑定或运行档案；v2 预登录消费者只由后续 P2.14 兼容 reader/writer 接入。
- 自 P2.13 writer cutover 起，所有 v1 计划、生成、调整、重新随机和发布入口必须 fail closed；纯 v1 事件也只能查看或导出历史，新写入统一使用 v2。任何 v2 写入都会把二进制回滚下限永久提升到能严格读取 v2 union 的兼容 reader，禁止回到只认识 v1 exact-key 的旧制品。
- P2.14 复用同一座位页和既有网络目标、网络执行、监测预检、预登录 batch/ticket/projection/retry canonical，不增加 Client/Vigil wire 字段、第二套批次、调度器、Wake-on-LAN 或自动唤起。比赛管理页只为固定个人受众或已定版团队提供 ExamEvent 创建/选择入口；个人用户组受众必须由现有 group→school 目录完整解析到同一学校，缺组或跨校范围第一版明确拒绝并要求拆分比赛，不得创建一个必然跨校失败的 ExamEvent。零个活动需按比赛名称、学校和时间显式创建，一个活动直接进入，多个活动必须显式选择。教师在同一页按七步完成冻结名单、选择候选教室与朝向/禁用事实、选择策略并生成、解释/换位/锁定、保存并 publication CAS、终端/监测/网络预检与显式网络启动、最后显式一键预启动；10–15 分钟仅为建议，不产生定时任务。
- P2.14 在任何 v2 target 解析、prepare、新 confirm 或 retry 前共享重读当前比赛受众、名单、计划、教室 layout/运行档案和 active binding：Krypton v2 自动排座与预登录只接受同一 Contest 的 canonical `contestAudience` 名单，v2 userbind 学校/用户组来源仅保留历史只读，不得用子集漏掉参赛者；既有 v1 userbind、公开/邀请码票据与预登录兼容路径继续按 P2.6 规则读取和重验，不得被 v2 门禁误伤。比赛变为公开/仅邀请码、名单/禁用/座位删除、bindingId/revision/endpoint 漂移是 v2 整批硬错误，禁止部分投递或猜测替代座位。仅朝向变化是 `seat_facing_changed` warning，仍使用已发布分配，且该展示 warning 不得进入 preparation 的授权指纹或使已发行票据失效。已经按同一 requestId 持久 claim 的 confirm 必须继续用冻结 batch/ticket 精确收敛，不能因响应丢失后的 live drift 改写或拒绝既有请求；v2 batch 在部分票据写入后崩溃时，从 batch 精确引用的不可变 v2 assignment、canonical Contest roster 与确定性 ticketId 重建尚缺的既有 ticket 字段，恢复禁止回读当前 publication、binding、受众或其它 live readiness。P2.14 不扩展既有 batch/ticket shape，也不得建立第二套票据 canonical。内部 join 必须使用 `(classroomId,sourceSeatId)`，票据继续保存既有最小 `sourceSeatId` 与精确 binding/endpoint 身份，因此不同教室同名座位不得碰撞。P2.14 reader 只能在 `exam.preloginV2WriterEnabled=false` 时先部署并验证后显式启用；启用后允许关闭 writer，但存在活动 v2 batch 时禁止回滚到不支持 P2.14 v2 消费者的旧制品。
- `exam.seatAssignmentPublications` 只保存每个 ExamEvent 当前发布 revision 的完整 CAS 指针。发布前必须在 ExamEvent 边界内重读事件、名单、计划、当前 layout 与 active binding，并用保存的 seed/约束重建同一映射；已发布 revision 不原地改写，后续调整与重新发布继续追加 assignment/publication revision。
- 管理读取必须重新验证 roster、classroom、layout 与 seat 引用；事件学校一旦有 roster/seat-plan/assignment 事实就不得改变。操作日志只记录 event/revision、数量、诊断码与 fingerprint，不记录姓名、学号或成员明细。首次部署必须确认 PII 保存范围、四份 Mongo 集合及权限边界；加载代码不自动生成或发布真实考试分配。

## OJ 与 Vigil 考试网络执行同步协议

- OJ 的 `exam.networkExecutions` 只保存 ExamEvent 的期望执行 revision、固定 policy/target 引用、幂等 request identity 和 Vigil 返回的最小逐机投影；不得复制 Vigil 的签名 envelope、策略正文、终端结果正文或用投影改写 `exam.eventNetworkConfigs`。Vigil 继续以 P1.11 session/command 为唯一逐机执行事实，并只增加幂等请求到这些 commandId 的窄映射。
- 每次 start/update/stop 必须先在 OJ 以 ExamEvent 轻量边界、当前权限和 revision CAS 持久化 intent，再通过既有 OJ service token 发送固定 requestId/idempotencyKey/executionRevision。HTTP 超时或响应丢失只能标记 unknown；相同 payload 可重试并复用同一 command facts，idempotency key 或 requestId 内容冲突必须 fail closed。
- Vigil callback 与 OJ 主动 pull 使用同一严格最小投影 schema。OJ 仅接受精确 domain/event/execution/request/activity/policy/target identity，projection revision 单调；旧 execution callback 只作无副作用忽略，同 revision 不同 fingerprint 拒绝。callback 仍走 `/api/vigil/*` service-token 边界，不复用 Dashboard token；回调失败依靠同一持久 request pull 恢复，不引入 MQ、调度器或第二套 endpoint 状态。
- P1.15 只接入 domain-owned explicit endpoint source；classroom/seat/exam-seat/userbind-group 在各自 canonical 系统完成前明确不可用。explicit endpoint 必须存在于当前域已 finalize 的 enrollment claim，Vigil credential 仍 active，并携带完整 `network.policy@1` 三命令能力；离线不伪装在线，也不阻止冻结已知能力的目标快照。

## 考试网络策略热更新与重试协议

- 活动中的热更新或历史 revision 回滚只允许变更 policy revision，必须保持同一不可变 target revision，并在执行前展示规则收紧/放宽、旧/期望/实际 Endpoint policy revision 与精确 endpoint 差异。target revision 变化必须先停止旧快照并取得全部旧目标的完整成功释放投影，再按新快照启动；禁止把移除终端留在不可见的旧锁中。
- 传输未知或 dispatch 未完成只重试同一 requestId/idempotencyKey。只有完整投影中存在 `failed/offline/rejected/expired` 明确终态时，教师才可创建新的整批 retry execution：apply 对完整冻结目标使用更高 policy revision，stop 对完整冻结目标使用新的签名命令但保持 policy revision。不得把整批重发伪装成“只重试失败终端”，也不新增后台队列或自动解锁。
- 已经 inactive 且仍持有匹配的最后 stop proof 时，才能按原规则幂等接受同一 activity/policyRevision 的更高 command revision stop。本机没有当前活动、托管过滤器为 0，且最后 stop proof 缺失或与新命令不一致时，必须认领这条新的签名 stop，写成 `authorized_stop_empty_owner`，回显该命令的 activity/revision/commandId；这是整盘还原后的正规结清路径，不是心跳 inactive 或硬截止冒充 ACK。WFP 仍有托管规则、release_pending 未完成、或存在 legacy lease 时必须 fail closed。重复 stop 的 pending proof 必须按持久 pending → replay commit → inactive 顺序恢复，不能清除无关 legacy 网络规则。
- 新执行会话若上报 `inactive`、0 条托管规则、且该终端最新网络命令仍是未过硬截止的成功 apply，Vigil 必须用同一活动授权再发一次更高 command revision 的 apply；最新命令已是任意状态的 stop、硬截止已过、或本机仍有托管规则时不得补发。这是在兑现已持久的 apply intent，不新建 OJ execution revision，也不把心跳 inactive 记成 stop ACK。
- 浏览器预检只作展示；每次 start/hot update 的 OJ 写入口必须在 ExamEvent 轻量边界内重读当前 config revision，并重新执行服务端预检。UI 预检身份必须绑定 config revision 与 policy/target 的 ID、revision、fingerprint，任一变化后立即失效。真实 Windows 验收只在用户明确批准的非生产机器执行，不得为了本地完成状态连接生产或机房终端。

## 独立网络锁 MVP 控制协议

- P1.12 的控制入口只挂在现有 OJ→Vigil service-token 边界，固定提供终端预检、显式活动 apply/update、实时 status 查询、匹配 revision 的 stop、活动命令事实读取和单命令读取；不复用 Dashboard token，不创建 ExamEvent、定时调度器或第二套网络锁状态。
- 批量操作必须逐 endpoint 返回 P1.11 canonical command fact或明确的 pre-dispatch rejection；离线、能力缺失、旧协议、发送失败和部分成功不得折叠成整批成功。apply/update/stop 只驱动 `network.policy@1` 严格命令，status 使用 endpoint 控制 scope，不伪造活动 ACK。
- 每次 protocol 2 heartbeat 和被接受的网络命令结果都要更新当前 execution session 的 reported network state；预检和活动视图只读该状态及 P1.11 持久命令，不读取学生 GUI、本机 IPC 或测试假 ACK。真实 Windows 闭环必须在用户明确指定的非生产测试机上验收，未获范围批准时不得连接或修改生产机房终端。

## 教室与座位布局 canonical

- OJ 的教室事实只认 `exam.classrooms`；每个教室以 `sourceSystem + sourceClassroomId` 保留上游身份，并在同一文档内保存按 revision 递增的不可变布局快照。实体座位身份只认 `sourceSeatId`，label、坐标和几何变化不得触发按名称猜测重绑。
- ClassSignin 数据只通过 `classroom:migrate-classsignin validate|plan|apply|verify` 在部署时执行一次。manifest 必须显式映射 source school 到当前域的 `userbind.schools`；运行时不得连接 ClassSignin，不注册长期导入/导出 API、WebUI、后台同步或第二套学生/班级/课程/签到数据。
- 任何单条或列表读取都必须验证教室根、layout revision 与布局 item 的 exact canonical schema 及内容 fingerprint；自洽 hash 不得替代 discriminator、必填字段、数值边界、稳定身份和 grid/items 语义校验。Endpoint 绑定、永久保留的历史配对窗口、考试目标、座位计划与分配引用必须先解析到同域 active 教室及真实 current seatId，悬空、跨域或错座位事实一律 fail closed。
- apply 必须在 Hydro 停止、完成全量及目标集合备份后，由站点或考试基础设施管理员携带精确 plan fingerprint 与确认 token 执行。相同 batch 重跑幂等；本地 WAL 领先只能从记录的精确 Mongo predecessor 继续，已记录逐教室结果不得在恢复时覆写，确定性 success audit/batch 的 ACK 丢失必须读回精确事实后收敛；若读回也暂时失败，只能保留 applied/原状态重试，绝不得降级或写出非法 WAL。时钟回拨必须在写入前拒绝。非目标漂移、完整文档 CAS 竞争、被终端绑定或考试事实引用的教室删除/seatId 移除必须整批 fail closed，verify 必须从 Mongo canonical 与持久 batch/audit 重新核验。

## 题集访问权益协议

- 发现、进入内容和开始学习是三个事实。`enroll` 只是个人学习记录，不是授权。公开和 userbind 组、课程引用动态计算；兑换写入 `access.entitlements` 持久来源。多个来源取并集，撤销一个来源不得删除其它来源。
- 题集参加名单只认 `enroll: 1`。从题集入口提交的正式答案写入该题集的 enroll，学生不必再单独点「开始题集」。预测试、教师预览、比赛、VP、课程入口和没有题集入口的提交不写 enroll。历史提交不回填。
- 列表、详情、阶段、题目入口、附件和直接 URL 共用 `ProblemSetAccessService`。仅兑换可见的题集在兑换前不得泄漏标题、阶段或成员。GET 介绍页不得写库。
- 阶段进入必须同时满足来源访问权和 DAG 先修完成。兑换一个阶段只授予该阶段及其传递先修的访问权，不创建 AC、不标记完成。整集来源等价于当前全部阶段可访问。
- 兑换码只保存版本化 HMAC 摘要，明文仅创建响应出现一次。单次码和限量通用码用条件更新计数，失败不得发出 entitlement。停用只阻止未来兑换；单人撤销只删除指定兑换来源。

## 题目集 setConfig 协议

- 题目集统一配置、索引和存量迁移是同一次生产切换的不可拆部署单元。没有 `setConfig` 的存量比赛仍走原来的 `rule` 和旧字段，请求路径不得补写 `setConfig`。
- 沿用旧权重的试卷，学生工作台的单题满分为原始评测满分乘以容器题目权重 `tdoc.score[pid] / 100`。评测题和客观题读取题库解析的 `config.maxScore`，主观题和文本程序填空按各自评分器的 100 分制计算。题型分值、试卷满分与旧试卷答题格共用该口径。
- 迁移只绑定可证明的正式记录；无个人限时的旧比赛访问时间不充当开考时间。已结束场次的缺失记录、旧考试等待占位、被移除题目和有旧访问时间佐证的窗口前记录，保留原记录及原成绩并通过 `legacy.incompleteReasons/scoreLocked` 留痕锁分；进行中轮次存在缺口、非法题号或记录落在已冻结抽题卷之外时拒绝迁移。浮点运算次序差异只用于等价核验，不改写原分数。
- 练习仍是 `TrainingDoc`，不写 `setConfig`。作业、考试和比赛是 Contest。有 `setConfig` 时，计分、反馈、榜单是否公开、交卷、抽题、及格分、重做、个人限时和迟交只读 `setConfig`。`rule` 不是这些行为的运行时来源，只留给迁移和审计。用途只生成新建时的默认设置。
- 教师新建只有作业和考试。`PRIV_EDIT_SYSTEM` 还可以新建练习和比赛。新建不要求选择逐题或整卷。`POST /teach/draft` 只根据用途和标题创建草稿。
- 教师列表、日历、类型标签和复制默认用途统一读取 `setConfig.purpose`；旧数据才按 `rule` 映射。界面分类为练习、作业、考试、比赛；`quiz` 仅保留为课程选择器与旧链接的作业/考试组合查询。路由 `type` 继续用于访问权限与兼容入口，不决定用途或计分。复制比赛须保留比赛用途，并允许修改标题与说明。
- 非代码答案只在学生点击保存时写入。保存绑定域、容器、参与者、轮次、题型、操作 ID 和逐题版本；接受前调用既有首次提交结构锁，并用同一配置快照评分。相同请求重试复用已接受结果，跨范围复用或修改请求正文必须拒绝。正式答案和评分快照从 `contest.answers` 读取，文本程序填空使用同一保存协议。保存只确认点击时的快照，期间继续编辑保留为未保存修改。明确拒绝只在参与者边界内确认该完整请求尚未受理后返回 `accepted:false`；已受理或受理状态未知必须保留原请求重试。定时、失焦、切换题型、离开页面和交卷都不把尚未保存的修改写成正式答案。
- 每一轮保留自己的答案、试卷和提交。新开一轮不删除上一轮。编程题默认取本轮最高分。多轮默认取总分最高的一整轮，不把各轮各题拼成更高分。有 `setConfig` 时，教师成绩表、榜单和导出读这份已存轮次的总分和各题分数，不从 `journal` 拼分。没有 `setConfig` 的榜单仍用原来的 `rule`。
- 成绩页与榜单共用本场逐题统计：每次正式代码提交或发生变更的正式答案保存各计一次，待评计提交，取消和忽略不计；同一选手或队伍跨轮多次通过只计一次。学生表头只统计允许公开判定的轮次和封榜时点前的提交。锁定旧成绩以可核对的原始提交日志计数；明细不足时不展示次数，也不改原分。
- 个人限时和迟交都在 `setConfig` 里，可以同时打开。抽题、及格分和重做也不限于考试。新建默认关闭抽题、迟交和个人限时，重做 0 次，不设及格分。已及格仍可在剩余次数里重做。
- 随机卷沿用旧版按题型抽取的 `draw.quotas`，或选择新版命名随机池 `draw.pools`。两者互斥。新模式下每题至多属于一个池，未入池的有效题固定出卷。池内题型和卷面分值必须一致，满分按固定题与各池实际抽取数计算，旧配额未指定的题型不计入试卷。
- 每轮重抽且禁止重复时，按学生排除其历次实抽的随机题。发布前按各池每轮抽取数乘以总轮次校验，缺题须逐池报告数量。沿用首卷时只补已剔除的题。恢复作答和计分始终使用已发题单。学生投影隐藏候选名单与池名。已发布的旧配额卷在候选、配额、重抽规则和轮次上限都没变时，发布成绩等操作沿用原单轮容量校验。变更抽题条件时检查全部轮次，开卷时仍严格排除已抽题。
- 组卷及编辑题目负责抽题开关、抽取数量与池归属。按知识点加入的题在保存时固定，新增题默认进固定区。高级设置只调整重抽和重复规则，保存后同步刷新组卷页的缺题数。开启抽题时拒绝切换 ACM，固定卷切换前必须按同一版试卷确认清除配分，存在剔题时禁止切到 ACM。旧 ACM 草稿已经存在冲突时，允许教师确认关闭抽题并保留题单。草稿中同池分值不一致或候选已移出时展示具体问题，保留原归属，教师修正分值、补回候选或明确清理失效引用后才能保存。草稿和复制结果可保留候选不足的命名池，剔题时保留已发卷的题目归属，复核各学生后续轮次的剩余候选题量。直接复制和分享码复制都只保留新草稿内的候选题。ACM 与抽题冲突的源卷须先修正，复制校验在新建草稿、扣减领取次数与授予题目权限前完成。
- 作业和考试以 `Tdoc.hintOverrides` 保存本卷各题的文字提示设置。键为题目 docId，`on` 表示开启，`off` 表示关闭，省略表示跟随题库。仅允许编程题、函数题和编译型程序填空。更新时校验题单和版本，单改提示不重算成绩。旧作业和考试用题序、配分、抽题配额与提示共同确定组卷版本，保存只更新实际变动的组卷字段，保留原时区和考试时间。试卷已写入而成绩重算或可见性更新中断时，组卷页可重试未完成的操作。旧版本重试必须与已保存的题单、顺序、配分、抽题和提示一致，重算完成按本次令牌确认。配置编辑器写入 YAML 时将提示保存为字符串，包括类似日期或数字的文字。复制时仅保留实际复制的题，学生端不下发配置。
- 评测完成后，服务端只对该轮已开放反馈且允许查看的测试点按子任务和测试点编号投影提示。作答页与记录详情沿用评测端编号，兼容旧题的有限小数测试点编号。跟随题库只读公开文字，开启可再读出题人允许组卷开放的文字，关闭隐藏所有文字，私有文字始终不公开。隐藏测试点详情时作答页和记录详情均不显示提示。普通网页、考试内记录和实时更新共用此判断，讲解视频沿用原权限。每次推送前复核当前权限和提示设置。反馈到点时重新核对开放状态，忽略此前发出的聚焦查询的迟到结果。作答页恢复本题本轮最近的有效正式提交，定时反馈到点复核，手动发布后可重新聚焦或点击「刷新反馈」。
- 按分数计成绩的题目集在组卷页设置每题的卷内满分。首次主动调整时，`setPoints[pid]` 固定卷内分值与原始评分满分，题库和其它卷各自计分。学生按原始得分比例折算，每题四舍五入至 0.01 分再合计。主观题按卷内分值批改，调满分时沿用批改比例。没有 `setPoints` 的旧卷沿用历史权重并展示实际满分。已发的旧抽题卷若没有抽中任何被调整的题，保留原有得分精度。调整后新发的卷按每题两位小数结算。可选的 `setTargetScore` 供教师对照组卷总分。按通过题数和罚时排名的 ACM 沿用原赛制。
- 剔题在原卷保留题位与作答，扣除该题的得分和满分；后续开卷只从有效题中抽取。撤销后只恢复原本有该题的卷。教师可在同次剔题时补足题池或调整配额；任何受影响已发卷的可计满分须大于 0，并达到固定及格线。已有作答时先显示影响人数、满分变化及锁定轮数，再由教师填理由确认，重算沿用原发布状态。最高轮按实际总分选择，同场满分不同的成绩按该轮得分率排名。正式榜和虚拟参赛回放都把历史满分未知的记录排在其后，按原分排名。同分并列。课程画像保留这些记录的参与次数，跳过无法计算的得分率。
- 教师改分值只有一次保存。保存后 `recalcSetScores` 自动重算受影响轮次和完整的所选轮成绩、逐题明细、通过数与罚时，并发上限为 8；锁定历史轮次保留原评分并继续参与整轮选择，其他轮次正常重算，日志记录保留的锁定轮次数。失败保留待重算事实，同值重试继续收敛。设置保存使用 revision 校验；计分配置变化与现场评测共享参与者写边界。`scoreDirty` 表示正式评分事实待重算，`statusDirty` 表示整轮结果待同步，清洁读取不扫描历史提交。改说明不触发重算。
- 代码记录通过 `setRoundId` 归属正式轮次。受理时间读取 `setAcceptedAt`，历史记录使用实际 Record `_id` 时间；`judgeAt` 只表示评测完成，不能用于迟交、最后一次提交或 ACM 罚时。主观题正式保存产生绑定轮次与答案版本的人工阅卷 Record；旧版本不得覆盖新答案。个人截止在保存和代码入库前复核，到期只关闭本轮已受理答案。
- 反馈独立控制各题的分数、判定和详情。工作台、旧路由、记录、榜单和导出共用权限投影；学生不能通过原始 bootstrap、状态过滤或隐藏分排序推断成绩。抽题榜单的题目列只包含当前学生本轮试卷，未开始时只给公开总分；管理者保留全列。封榜使用既有 `lockAt`，公开统计按截止前正式事实和当时轮次状态计算；完整 Ghost 导出仅向管理者开放。
- 离线迁移使用 `set:migrate plan|apply|verify`，显式连接和数据库、完整指纹、备份确认、停服确认与原文 CAS 必须一致。保留真实参与者、轮次编号、记录、正式答案和非目标数据哈希，不提交旧草稿，不补造缺失轮次；无法重算的闭卷历史保留原有效分并锁定，无法等价的开放轮次拒绝迁移。
- 课程绑定和文件收集的「考完」，在绑定考试已经有 `setConfig` 时，只看已交卷所选轮次的总分和 `setConfig.settings.retake.passScore`。及格分为空则交卷即完成，不读 `examPassScore`。没有 `setConfig` 时仍用下面的旧考试字段。

## 课程结业考试协议

- 一门 `kind:'course'` 最多绑定一份本域题目集，一份题目集最多被一门课绑定。有 `setConfig` 时作业、考试、比赛预设共用正式轮次能力；没有 `setConfig` 时只接受旧 `rule:'exam'`。绑定唯一写在 `TrainingDoc.courseExam`：`{ contestId, gate:'percent'|'chapter'|'all', percent?, chapterId? }` exact-key。缺字段 = 未绑定。禁止 Vigil ExamEvent、第二套考试集合和解锁令牌。
- 绑定拒绝 `client_required`、非空 Hydro `assign`、空试卷、零已确认视频、`participantScopeMode:'schools'`、以及 `groups` 范围未覆盖全部 `courseGroupIds`（课程无班级 ⇒ exam 必须 unscoped）。不把课程班级复制进 `assign`。作业必须有实际可参与的用户组并覆盖全部课程班级，无班级课程不能绑定作业。候选列表与实际绑定共用这一判定。结业考试卡按服务端确认的视频进度更新。
- 门槛只认已确认视频看完（与课程视频完成口径相同），不算题目。`percent` 为 1–100 条数比 `floor`；无已确认视频对学生 fail closed。`chapter` 含该章及小节视频；`all` 为本课全部已确认视频。未知字段、不支持的旧规则、错域、缺赛、章已删、或其它课已占用同一 contestId，保存与进入都 fail closed，禁止读成未绑定。
- 进入判定唯一函数，必须在 exam-mode auto-attend 之前执行。0 门课绑定则本函数放行；>1 门 fail closed。学生还须能进该课（含未隐藏）、符合该 exam 自身时间窗与参赛范围。未 attend 每次现场算；已 attend 本场不因观看回退。课程管理者或该考试管理者旁路。课程隐藏时学生不能进绑定考试。
- 比赛列表不因门槛隐藏这场 exam。复制课程不复制绑定。删除课不删除比赛。不把课程班级同步进 assign。不改 Vigil 协议。
- 该课任一收集仍开启 `requireCourseExamComplete` 时拒绝解绑 `courseExam`。
- 学生课程页收集卡片按 live audience 过滤。
- 视频进度写入走 `courseAccessibleTo`（兑换权益可记进度）；仍须已绑定学生。
- 有 `setConfig` 的绑定题目集，课程完成与收集门槛只认已发布题目集所选正式轮次的 `setRoundId`、`setRoundClosedAt`、`setJudgePending:false` 和统一总分；`retake.passScore` 为空时，轮次结束且评测收敛即完成，否则总分须达到该线。最高整轮、最后整轮与成绩表共用选轮规则；已及格仍可按剩余次数和时间重做。课程卡片分数和通过标记遵守该轮反馈设置，教师名单同时显示当前轮次进度和所选整轮成绩。
- 有 `setConfig` 时，个人截止或最终截止只结算已受理正式答案。旧 `finalizePaperForUser` 和客户端主动结束入口也只关闭正式轮次，不读取或提交旧草稿；学生结束须遵守 `earlyHandIn`，监考强制结束只接受既有服务端授权。团队结束以 `teamId` 写入团队成绩。抽题、及格、重做、反馈和计分不读取下面的旧字段；以下旧考试条款只约束没有 `setConfig` 的对象。
- 没有 `setConfig` 时，`rule:'exam'` 可在 contest 上设可选 exact-key `examPaperQuotas`：非空 object，键只能是 `ProblemKind`，值为整数 ≥1；未知键 / 空 object / 非正整数 fail closed。缺字段 = 共用 `tdoc.pids`。非 exam 不得存此字段。
- 没有 `setConfig` 时，`rule:'exam'` 可设可选 `examShowVerdict`。缺字段或 `true` = 学生可见每题对错；`false` = 客观题只显示分数，函数题和编程题仍在提交后显示对错、测试点和作者公开的测试点提示。学生草稿 GET 与 lock-kind 在隐藏对错时不得下发客观题 `judgeResult`；函数题和编程题的 `recordStatus` 仍下发。管理员预览仍可见对错。非 exam 不得存此字段。
- 没有 `setConfig` 时，`rule:'exam'` 可设可选 `examPassScore`（整数 ≥1）与 `examAttemptLimit`（整数 ≥2）。缺字段或 `examPassScore` 为 0 = 没有及格线、不能补考，「考完」仍只认交卷。`examAttemptLimit` 缺字段或 `1` = 只能 finalize 一次。`≤0` / 非整数 fail closed。非 exam 不得存这两字段。及格判定用本轮 contest 加权总分；能算出唯一卷面满分且及格分高于该满分时拒绝保存。
- 没有 `setConfig` 时，抽卷按 `problemKind` 从 `tdoc.pids` 抽取；学生二次确认后 POST `/paper/:tid/start` 才写入 `startAt` 并冻结 `ContestStatus.examPaperPids`。同一轮不得重抽。概览、公告、排名和未开始的 exam-shell GET 不写 `startAt`，也不下发试卷。ACM/IOI 工作台不走这条路径。
- 没有 `setConfig` 时，「考完」在没有及格线时只认该场 `ContestStatus.paperFinalizedAt`（或旧 finalize 的 journal 覆盖：抽卷开启时个人 `examPaperPids`，否则 `tdoc.pids`）。配了及格线必须已有 `paperFinalizedAt`，不得用 journal 覆盖代替交卷，并且本轮评测已收敛、加权总分 ≥ `examPassScore`；评测中、不及格、次数用尽都不算考完。主观题待阅（journal `manual:true`）不算评测中，按 0 分计入。写入只走 `finalizePaperForUser`，每次成功 finalize（含 settle-on-read）把 `examAttemptsUsed` +1；缺该字段且已交卷 = 已用 1 次。已交卷后学生草稿写入 / 提交 / 交卷 POST fail closed；GET 草稿仍可读上一轮。课程卡在已及格或不可再考时不显示「进入考试」。配了及格线且不及格、次数未满、总窗还够再开一整轮时，学生可看上一轮，再次确认「开始答题」才清 `startAt` / `examPaperPids` / `paperFinalizedAt` / journal / display / 本场草稿并重抽；`examAttemptsUsed` 与 `attend` 保留。开考与补考写入 `examJournalAfter`，exam `updateStatus` 忽略不晚于该 floor 的 rid，防止上一轮 Record 回写新一轮 journal。补考必须已有及格线；没有及格线即使次数 ≥2 也不得再开一轮。补考时把当前 `examAttemptsUsed` 写回 status（缺字段的已交卷按 1），避免清掉 `paperFinalizedAt` 后把已用次数算回 0。及格或次数用尽是终态。个人停笔 +60s 之后（`duration>0` 且已 `startAt` 则为 `startAt+duration`，否则 `endAt`），若该场 `rule === 'exam'`、`ContestStatus.attend` 且已有有效 `startAt`、试卷非空、尚未 finalize，考完读路径（`hasCompletedCourseExam` / collect gate）必须调用同一 `finalizePaperForUser`（空白答卷允许）。禁止第二套完成集合、后台任务、或对未绑定考试做请求路径回填。从未 attend / 没有 `startAt` / 空试卷不得自动 finalize。文件收集可另开可选门槛 `requireCourseExamComplete`，见文件收集协议；不是每门课默认要求。及格线与次数 live 读考试文档，不写回填。未开下一轮时后到的改分会重算；已开下一轮则上一轮改分不撤回。评测尚未结束但总窗还够再开一轮时，收集仍展示「去考试」，真正开始下一轮必须等评测收敛。
- 没有 `setConfig` 且 `duration>0`：若 `now + duration小时 > endAt` 不得开考；开考后个人截止为 `startAt + duration小时`。不改 `contest.isOngoing`（ACM truncate 保持原样）。有 `setConfig` 时个人限时与迟交可以同时打开，剩余时间短于完整个人限时仍可开始，除非该项要求完整窗口。
- 学生 payload 不得含未抽题库。`courseExam` schema 不变。

## 个人 IOI / ACM 指定打星名单

- 只用于个人 `acm` 与个人 `ioi`。团队赛仍整队打星。OI、严格 IOI、作业和考试不使用这份名单。
- `unrankRosterEnabled: true` 且没有 `unrankRosterUids` = 已打开但未保存，自选打星仍有效。`unrankRosterUids` 存在，包括空数组 = 名单已保存。缺开关或 `false` 且没有名单 = 关闭。其它形状 fail closed，不在请求路径修正。
- 名单保存的是严格递增的账号。新加的人必须当时属于参赛用户组且学生记录已绑定。已在名单里的人不因退组或参赛范围变化被移除。范围不是用户组时不能新加。
- 保存后名单是唯一 `unrank` 来源：名单内强制 `true`，名单外写成 `false`，包括清掉此前自选。报名仍成功，请求里的打星参数被忽略。所有报名入口都经 `contest.attend`。尚未报名的人不提前写状态。学生报名与队伍页面只展示已指定的打星状态，管理端维护打星与正式参赛资格。
- 关掉开关删除这两个字段，不改已经写好的 `unrank`。开关打开期间不能改离个人 ACM / IOI。参赛范围可以改。
- 学生响应只含是否打开、是否已保存、当前用户是否在名单里。完整账号列表只给参赛选手管理页。日志只记比赛、操作者、名单人数和改写条数。

## 比赛列表隐藏协议

- `Tdoc.hidden` 是比赛/考试是否出现在学生列表、首页比赛条和题库按比赛筛选中的开关。缺字段或 `false` = 列出。`true` 时普通学生看不到；所有者、维护者、`PERM_EDIT_CONTEST` / `PERM_VIEW_HIDDEN_CONTEST` 仍可见。老师类的列表另受容器可见性协议约束。
- 详情 URL、课程结业入口、已 attend、邀请码和 `participantScope` 门禁不因 hidden 变成 404。hidden 不是 assign，也不写入 assign。缺字段禁止请求路径回填。
- 考试创建/编辑、以及作业设置可开关「不在列表中显示」。ACM 创建默认仍列出。作业缺字段或 `false` 同样列出；`true` 时学生题目集和课程章节都不显示，直接打开链接仍可进。

## 学校范围比赛的查看与参赛

- `participantScopeMode:'schools'` 的比赛列表、首页比赛条和题库按比赛筛选，学校集合用教师学校范围：`parentSchoolId`、本人学生记录学校，以及 `staffUids` 含本人的仍存在学校。命中任一所即可。用户组比赛、作业、课程、题集和文件收集仍只认学生 `groupIds`。
- 学生记录未命中、学校范围命中时，可以打开比赛页、题目和排行榜。响应带 `schoolScopeView`。这次查看不写 `attend`，不能报名、提交、进入参赛选手名单或考试壳。`hitsParticipantScope`、试卷和考试壳仍只认学生记录。
- 报名只在学生记录的 `schoolId` 或 `groupIds` 命中时放行。所有者、维护者和 `PERM_EDIT_CONTEST` / `PRIV_EDIT_SYSTEM` 旁路保持原样。不把教师写进学生记录或学生用户组，也不按学校新建 Hydro 域。每所学校同一规则。
- 老师类账号（有任一创建权限、且不是看全部的人）受「容器可见性协议」约束：ACM/IOI/OI 只能看自己创建或协作的，试卷考试只能看自己的、协作的、自己课程里的；学校范围只读查看不越过这条限制。

## 赛后看题、补题与提交

- `allowPostContestPractice`、`allowPostContestView`、`allowPostContestSubmit` 只在显式 `false` 时关闭。缺字段或 `true` 保持原来的赛后行为。禁止请求路径回填。
- 旧 OI 和 IOI 榜的补题列批量读取本域赛后个人练习记录，按用户和题目选最近一次通过，否则取最新有效记录。其他比赛的提交不计入补题。补题不改正式名次。
- 三个开关写在比赛设置。补题只对 `acm` / `oi` / `ioi` / `ledo` / `strictioi`。任一开关为 `false` 时，编程赛补题保持关闭，不得写成正式比赛记录。查看可以单独打开。关掉查看后，补题和提交也不开放。
- 比赛全局 `endAt` 之后，非管理者（含学校范围只读）不能打开题目列表和带 `tid` 的题面。管理者仍可看。客户端锁定期内不因查看开关提前放出隐藏题。作业和考试按下面的题集设置开放自由补题，正式交卷仍按原时间窗和权限处理。
- 编程赛拒绝文案使用「比赛结束后不能查看题目。」和「比赛结束后不能提交。」
- 作业和考试的「截止后作答」默认关闭，开启时预选自由补题，可改为迟交。二者互斥。切换保留原迟交规则及生效时间，已受理的正式成绩继续按当时的规则计算。已有题集由教师逐份开启。显式选择自由补题会同步打开旧的赛后提交开关，结束后看题与学生作答权限仍单独校验。
- 全班统一截止、机房考试监考解锁后，原受众中有作答权限的学生可使用 `/sets/:tid/practice`。固定卷作业允许漏交者补；抽题作业和所有考试只开放本人正式计分卷。编程、函数、文本及编译型程序填空可提交，其他题型只读。补题使用正式答题工作台的题目导航、作答页、提交历史和自测面板。本人可查看本卷补题记录和得分，记录详情遵守教师反馈设置。允许自测的可执行题自动载入题面样例，支持单跑、全跑和追加自定义输入。自测使用独立记录，不计补题分。
- 补题记录由服务端绑定 `setPractice` 来源，按域、题集、学生、计分卷和题号取最高分。榜单逐题显示正式分 / 补题最高分，正式总分和名次保持原口径。仅补题的学生无正式名次，教师 CSV、Excel 分列保留未交状态和数值补题成绩。

## 课程隐藏与删除协议

- `TrainingDoc.courseHidden` 是课程对学生是否可见的唯一开关。缺省或 `false` 仍按 `courseGroupIds` 发现和进入；`true` 时学生列表、详情、视频、课件、报名和真实性 Context 一律 fail closed。兑换权益不能绕过隐藏。
- 指定 `courseGroupIds` 后不展示、不写入 `enroll`；进课、视频、结业考试和花名册只认用户组（及课管 / 兑换）。无用户组的全站课仍可用报名作为个人学习记录和花名册回退。
- `courseGroupIds` 的新增项受可挂规则约束，保存时非法 id 或已删除的组 fail fast。
- 所有者、维护者和 `PERM_EDIT_COURSE` / 系统管理员仍可在列表看到「已隐藏」、进入并编辑。隐藏不是草稿态，也不改章节、视频或观看记录。
- 删除走现有 `postDelete`：删 Training 文档与 status、`course/{domain}/{tid}/` 下课件和视频 blob、观看进度。课程仍被文件收集引用时拒绝删除。不级联删作业、题集、导图或真实性历史。删除不可恢复，UI 必须二次确认。

## 教师用户组协议

- 教师用户组是普通 `userbind.user_groups` 文档，属于一所学校。成员关系只存在该校学生记录的 `groupIds` 里，不另建 uid 名单。
- 组可以有所有者 `ownerUid`。缺该字段就是学校/管理员组，存量不回填。教师用户组可以挂到所有者自己的多门课上。删除课程不删除该组。
- 学校组可以开放给教师（`teacherAttachable`）。缺字段即为不开放，不回填，由管理员逐个打开。有所有者的组上禁止写该字段。
- 学校可以列出教职工用户 `staffUids`，由管理员维护。教师的学校范围是其父学校（`user.parentSchoolId`）、本人学生记录所在学校，以及 `staffUids` 包含本人的学校，再去掉不存在的学校。考试基础设施使用同一口径。
- 教师拥有管理自己的用户组及其成员的权限 `PERM_MANAGE_OWN_USER_GROUP`，该权限属于 `PERM_TEACHER`。普通账号没有该权限。
- 只有所有者可以改名、改成员、归档、删除或清空该组。课程维护者只能挂上自己可挂的组，或把组摘掉。没有组协作者。管理员全权。
- 学校名册按学号格式识别培养层次。9 位本科学号前两位表示 20YY，10 位研究生学号前四位表示入学年。其它格式可手工填写入学年；学年筛选与任务规则都读取名册的 `enrollmentYear`。
- 教师可以从本校学生记录里勾选成员加入或移出自己的组；也可以批量粘贴「学号 姓名」：学号已存在且姓名一致就入组，姓名不一致按既有规则失败，学号不存在就新建由该教师创建的学生记录，之后照常自动绑定。不开放教师侧邀请链接。
- 教师只能删除同时满足以下全部条件的学生记录：`createdBy` 为本人、`boundUserId` 为空、`groupIds` 里只有本人拥有的组（可以为空）。教师不能编辑任何学生记录的学号、姓名、入学年或绑定关系。
- 受限执行者只能挂同时满足以下全部条件的组：组存在、未归档、组所属学校在本人学校范围内，且要么本人是所有者，要么没有所有者且已开放给教师。不受限执行者可以挂本域任意存在的组，包括已归档的组。
- 不受限执行者是：课程为系统管理员（`PRIV_EDIT_SYSTEM`）或持有课程编辑权限（`PERM_EDIT_COURSE`）；比赛为系统管理员或持有比赛编辑权限（`PERM_EDIT_CONTEST`）；作业为系统管理员或持有作业编辑权限（`PERM_EDIT_HOMEWORK`）；收集为系统管理员或持有收集管理权限（`PERM_MANAGE_COLLECT`）；任务为系统管理员。其余人都是受限执行者。
- 保存时只对新增的组 id 做可挂判断。未改变的 id 只要求组仍然存在。移除任何 id 不做检查。新建或复制的对象没有先前的 id。
- 复制课程要检查源课程上的每个组。受限执行者若有不能挂的组，保存失败并列出组名，不得静默丢弃。
- 作业与比赛的参赛范围、文件收集的受众、任务的可见范围使用同一套可挂规则。
- 删除自己的组与管理员同一规则：已归档、无成员、没有活引用。不级联删除。
- 管理员转移所有者时，目标用户必须存在，且该组所属学校在目标用户的学校范围内，否则拒绝。清除所有者后该组成为学校组，`teacherAttachable` 保持缺省（不开放）。
- 不做迁移、回填或主动清理。
- 教师打开不属于自己或不在本人学校范围内的组，一律得到「用户组不存在或不属于你」，不泄露该组是否存在。面向教师的报错都是完整中文句子。

## 教师角色与教师管理协议

- 「老师」只指当前域的域角色是内置 `teacher` 的账号（前端 `bs.user.role === 'teacher'`，后端 `domain.user.role === 'teacher'`）；管理员、root、`create_problems` 及其它角色都不算，本口径不改「学生强制绑定协议」的豁免判断，也不改下文容器可见性里按 `contestViewerClass` 判定的老师类。
- 域角色 `teacher` 的侧栏不显示「组队批次」和「协作」；路由、权限和其它角色不变，题目编辑页里指向协作页的链接保留。
- `PERM_TEACHER` 不含 `PERM_CREATE_TASK` 与 `PERM_CREATE_TRAINING`；`/teach/new` 不显示没有创建权限的类型卡片，课程章节「新建题目集并挂到这里」在没有建练习权限时不显示「练习」，「引用已有题目集」不变；`/teach/new` 一种都不能建时显示空状态，服务端照常返回全 false 的 `canCreate`，不报错。
- 「管理 › 教师」（`/admin/teachers`）只有系统管理员：名单是当前域域角色 `teacher` 的账号，列出账号、任教学校（本域学校 `staffUids` 含该账号的那些，没有则警示「未指定学校」）、名下课程 / 题目集 / 用户组数和最近登录；设为老师、改学校、取消老师（改回 `default`，默认同时从学校教职工名单移除）都要管理员密码并写操作日志，域角色 `root` 的账号不能设为老师。
- 「老师能做什么」用 `TEACHER_CAPABILITIES` 的 14 项开关作用于全部 `teacher`：保存经 `compareAndSetRolePermission` 只改这 14 位、其它位原样保留；「恢复默认」删除本域存储的 `roles.teacher` 回到代码默认，不改任何账号的角色；页面显示当前是「系统默认」还是「本域自定义」。
- `teacher` 角色的权限只经教师管理页或权限管理页修改；「恢复默认」只删本域存储的 `roles.teacher`，不改账号角色。

## 课程视频协议

- 课程视频是 `TrainingNode.videos` / `TrainingSection.videos` 上的一等槽，不塞进讲义 Markdown，不复用课件下载列表。每章/每节最多 8 条；本站只收 mp4/webm，单文件 512MiB。
- 学生完成口径：已确认视频全部看完，且若有题则题也要做完。无题无视频才是 100%。未确认片长的视频对学生不可见、不计入完成。
- 看完必须有有效播放区间，允许速度（≤1.5×）下有效覆盖 ≥95% 或未覆盖 ≤3 秒。禁止向前拖，隐藏页面时暂停。播放器按服务端确认的 `lastPosition` 依次上报并补报尾段，失败后从确认点续播。同一观看记录串行合并进度。播放事件是浏览器上报，文案不得写成「已证明看完」。
- 观看汇总唯一集合 `course.videoProgress`，身份 `(domainId, courseId, videoId, contentRevision, uid)`。不写 dag，不写 TrainingStatus。换片必须显式 `requireRewatch`；要求重看则升 revision。
- 播放走鉴权 Range、inline，禁止附件下载和 `/storage` 签名附件。统计名单只含课上班级已绑定学生；无班级拒绝出名单。复制课程复制视频文件不复制观看。
- 不进 Contest / Record / Rating / 题集 / 考试壳 / Vigil。v1 不做外链、转码、HLS。

## 课程引用题集协议

- 课程章节可保存 `{problemSetId, stageIds?}` 实时引用，不复制 pids。题集仍是阶段和成员的唯一事实源。从课程引用入口签发的 `PracticeContext` 可包含课程→题集链；从题集独立入口不得反向完成引用它的课程。
- 老师也可以通过课程编辑接口的 `attach_problem_set` 操作把自己能管理的题集单独挂到一章；一章最多一个题集引用，已有时拒绝，不自动替换。

## 学生强制绑定协议

- canonical 绑定只认 `userbind.students` 的 `boundUserId`，通过 `findStudentByUserId(domainId, uid)` 判定；禁止从资料字段 `user.studentId` 推断已绑定。
- 系统设置 `userbind.forceBind` 默认 true；Mongo 显式 `false` 才关闭。未登记不得当成关。
- 仅强制已登录且域角色为 `default` 的用户；运行时空角色归一为 `default`。
- 豁免：访客 uid 0、`isTemporary`、`PRIV_EDIT_SYSTEM`、任何非 `default` 角色（`teacher` / `root` / `create_problems` 及其它自定义教职工角色）。禁止只用 `role==='teacher'` 判断教职工。
- HTML GET（除放行的首页/绑定/登录/考试壳路径外）在 `handler/before-prepare` 返回 `'cleanup'` 并 302 到 `/userbind`，不得返回 `true`。
- 其它方法与 API fail closed：`BindingRequiredError` 403。禁止整段放行 `/api`。
- 首页 `/` 可进，强制对象看到 `bindRequired` 横幅。`/exam-mode`、`/paper`、`/client-required-notice` 不改道。首页壳还放行 `/api/collect/pending`、`/api/announce/unread`、`/api/announce/homepage` 和 `/home/messages`。
- `/userbind` POST：花名册精确命中未占用记录立即绑定；对不上进入 pending 申请；已被他人占用则拒绝。
- 老师不要求绑定学生档案。本节是 OJ 学生档案强制绑定；P1.8 式考试/Vigil 终端身份是另一套绑定，不得混用。

## 题集 TrainingDoc kind 协议

- canonical 仍是 `document` 中 `docType:40` 的 `TrainingDoc`。新建题集显式写 `kind:'problem_set'`；`kind:'course'` 只表示课程；无 `kind` 或旧 `kind:'training'` 仅在读取时解释为题集。
- 类型判断、列表过滤和写入只走共享 helper；handler 不得各自猜 kind，也不得在请求路径回填、批量迁移或另建第二套题集集合。
- 未知 kind fail closed，不得当作题集或课程。课程路由与题集路由必须分别做类型校验。

## 文件收集协议

- `collect.requests`、`collect.submissions`、`collect.files` 是唯一 canonical。blob 只走 `StorageModel` 前缀 `collect/`。禁止写入 testdata、Record、Hydro 作业附件或公开用户网盘。
- 可交受众每次请求按当前 userbind 用户组 live 计算（同校、已绑定）。新进组立即待交；退组从待交消失；已交文件不删，打包仍带。禁止考试式冻结 roster，禁止从作业或任务推断受众。
- 创建需 `PERM_CREATE_COLLECT`（教师默认位）。协作者必须显式点名且具备该权限，禁止把学生加进去。普通收集与签署先用真实账号校验全部协作者，再随主体一起写入。协作者可看进度、催未交和打包，不能改槽位或授权他人。
- 上传、替换、删除与确认按收集和学生串行，涉及活动写入时先进入学生边界。文件落盘前校验配额，确认时复核。替换回执不明时核对本次记录和旧文件状态。普通和签署催交共用冷却字段预占，发送失败撤回本次预占。
- 打包的文件、已交和未交名单共用同一批名单与提交记录。读取时发现已交文件被替换或撤回，返回 409 提示重新打包。
- `fileNameTemplate` 与 `packLayout`（`nested|flat`）存在 `collect.requests` 上。默认 `{originalName}` 与 `nested`。缺字段按默认读取，禁止请求路径回填。
- `assignedName` 只在展示、打包、下载时派生，永不持久化；blob 路径保持 `collect/{domain}/{request}/{uid}/{fileId}`。
- 首份已提交行出现后锁定模板与 layout，规则与槽位相同。
- 打包只下发签名下载 URL 与清单，由浏览器组 ZIP；禁止在请求路径把全班文件打进内存 ZIP。日志与 oplog 不记录文件正文。
- 打包 CSV：未交按每个必填槽给出预期文件名；已交含 assigned、original 与 sha256。当前文件 sha256 重复只作为教师进度提示。
- 只挂普通浏览器 `/collect`、`/admin/collect`、`/api/collect/*`。禁止考试壳、`/paper`、Vigil Client 或封锁白名单。`docs/PLAN-2026-10-08-file-collect.md` 的 P2.1–P2.15 不是 Vigil 协议单元，完成本地实现不授权部署或连接真实考试机。
- `courseRef` 可选。`{ courseId }` 挂整门课；`{ courseId, chapterId }` 挂章节。缺 `chapterId` = 整门课。禁止请求路径把缺章节回填成某一章。
- `requireCourseExamComplete` 是可选硬门槛，缺字段或 `false` 不拦截。仅当收集绑定了 `courseRef` 且该课存在 `courseExam` 时允许开启；未绑定课程或课程无结业考试时开启必须 fail closed。学生上传/替换/删除/确认都要现场重查，禁止客户端自证。
- 「考完」与结业考试协议同一口径。绑定考试已有 `setConfig` 时，只认所选轮次已交卷和 `setConfig.settings.retake.passScore`，不读 `examPassScore`，也不把 `rule` 当作计分来源。没有 `setConfig` 时仍是 settle-on-read：没有及格线时只认绑定 exam 的 `ContestStatus.paperFinalizedAt`（缺该字段时，抽卷开启则 journal 须覆盖个人 `examPaperPids`，否则覆盖 `tdoc.pids`）；配了及格线必须已交卷、评测收敛且总分达标，不得用 journal 覆盖代替 finalize。写入只走 `finalizePaperForUser`；个人停笔 +60s 后（`duration>0` 且已 `startAt` 则为 `startAt+duration`，否则 `endAt`）该场 `rule === 'exam'`、已 attend 且已有 `startAt`、试卷非空、尚未 finalize 则读路径调用同一 finalize（空白答卷允许）。窗口已到 `endAt` 或剩余时间不够开考且从未 attend → 门槛锁定，不展示「去考试」；不及格但仍可再考（含评测中、总窗还够再开一轮）时展示「去考试」。不得把时间到点当成考完。缺赛、错规则、空试卷、课程解绑均不得放行。不为此新增完成集合、后台任务或回填。已交文件不因后来开启门槛而删除。

- 学生首页通过 `GET /problem-sets?view=home` 一次取回可见的未结束活动，按同一时刻区分进行中和即将开始。保留已定版团队赛的本队进度，不混入赛前组队批次。周日历独立加载。题集列表与日历视图共用页面时钟。
## 学生端题目集入口与容器可见性协议

- 列表按时间分四个页签：进行中 N / 即将开始 N / 练习 N / 已结束（无计数）。进行中与即将开始每行：类型、标题、此刻最重要的一个时间、我的进度、唯一的行内按钮；已完成的沉到本页签底部（「已完成」分隔条）。练习固定复用旧题集卡片的信息布局并套用当前 UI 规范：标题与报名状态、全部来源徽标、两行简介、逐阶段完成/进行中/未开始/锁定色条、参与人数与阶段/题目数；已报名时显示个人完成数/总数、百分比和进度条。普通练习卡片和详情页按当前用户可见题目的实时评测状态计算，受控练习只读取对应阶段的完成记录，列表只下发阶段标题与展示状态，不下发完整 DAG。保留标题搜索与分页；不加列表/卡片切换。默认页签：进行中非空→进行中，否则即将开始非空→即将开始，否则练习。只有「已结束」有类型筛选（全部/考试及比赛/作业）、标题搜索、分页和「我的成绩」列。去掉统计卡和创建按钮。
- 学生首页、题目集列表和日历按 `setConfig.purpose` 展示已发布的作业、考试和比赛。已答题数、抽到的题和个人截止时间取当前正式轮次，正式保存和提交按题去重。团队赛读取已定版的当前成员所在队伍。考后成绩按配置取整轮最高或最后一轮，并遵循该轮的反馈、隐藏总分与用户组考后权限。
- 可见性（老师 = 侧栏有「教学」分组的非管理员，由 `contestViewerClass` 判定）：考试·ACM/IOI/OI 学生原有口径，老师只有自己创建或协作的，看全部的人全部；考试·试卷学生原有口径，老师自己的、协作的、自己课程里的，看全部的人全部；作业学生只有所在用户组（没配用户组 = 谁都看不见），老师自己布置的、协作的、自己课程章节引用的，看全部的人全部；练习沿用现有 `ProblemSetAccessService`（学生口径 + 管理者 + 课程引用）。「自己课程」= 自己是 owner 或 maintainer 的 `kind:'course'` 文档；「课程里的」= 章节 `dag[].tids` 或 `courseExam.contestId` 引用。「看不见」= 列表不出现，直接打开详情、带 tid 的题目页、榜单、记录筛选也当作不存在（`ContestNotFoundError`）。
- 容器可见性只收紧、不放宽。老师类「可见」只表示不被新的老师门禁拦下，并且等价于旧的「查看隐藏比赛/作业」旁路（只对他自己范围内的容器生效）；原有的参赛范围门禁、客户端门禁、赛后开关照旧执行。
- 老师权限包 `PERM_TEACHER` 不含 `PERM_VIEW_HIDDEN_CONTEST` 与 `PERM_VIEW_HIDDEN_HOMEWORK`。这两个权限保留为「看全部」的权限，只有管理员或显式授予的角色才有。
- 容器可见性只管容器这一层：列表、详情、带 tid 的题目页、榜单、首页、题库按比赛筛选、记录按比赛筛选、题目页的「相关比赛」。题目本身、全站记录列表、讨论区不变。这不是题目保密保证。
- 侧栏删掉「比赛」「队伍」「作业」「题集」；学生在原「比赛」的位置放「题目集」（`/problem-sets`）。能教学（`bs.user.canTeach`）的主分组不显示「题目集」；「教学」分组在「我的用户组」之后，仅对不是域角色 `teacher` 的账号显示「组队批次」（`/teams`），域角色 `teacher` 的侧栏不显示「组队批次」和「协作」。课程、任务、文件收集不动。
- 旧列表 `/contest` 与 `/homework` 的 GET 一律 302 到 `/problem-sets`（不带参数，走默认页签）。`/training` 兼容重定向不变。详情 URL `/contest/:tid`、`/homework/:tid`、`/problem-sets/:tid`、`/teams/:batchId` 不变。
- 开放中的组队批次作为「组队」行置顶在「进行中」，显示我的状态（还没有队伍 / N 个邀请 / 已组队 m/3）+「去组队」；已关闭批次不进列表。老师类不显示组队行。
- `/teams` 变成管理列表，只对能管理批次的人开放（其余人 302 到 `/problem-sets`）；老师只看到自己建的批次（`createdBy === uid`），`PRIV_EDIT_SYSTEM` 或 `PERM_EDIT_CONTEST` 看全部。批次详情的管理功能（队伍表、代建、编辑、停用、关闭、重开、复制）搬到新路由 `/teams/:batchId/manage`，页面直接复用现有 `ContestTeamsPage`。老师只能管理自己建的批次。
- 讨论入口（侧栏、题目页快捷链接、比赛详情页、考试壳导航）只在 `bs.user.canViewDiscussion === true` 时出现；该值与服务端放行一致（系统管理员，或有 `PERM_VIEW_DISCUSSION` / `PERM_EDIT_DISCUSSION` / `PERM_CREATE_DISCUSSION` 任一），不在代码里按角色写死。
- 题目集日历 `GET /problem-sets?view=calendar&from=<ISO>&to=<ISO>`（JSON）与 `/problem-sets` 列表同一套可见性，只含时间窗内的已发布考试、比赛与作业、不含练习和组队行；`from`/`to` 缺失、无法解析、顺序错或跨度超过 42 天拒绝，非 JSON 带 `view=calendar` 时 302 到 `/problem-sets`，不带 `view` 时行为不变。
- `/problem-sets` 的日历视图与列表同一数据口径：页头在「列表 | 日历」之间切换，选择记在 `localStorage['krypton:problem-sets-view']`，地址带 `#calendar` 时打开日历并覆盖记住的值，日历视图不显示四个页签。
- 日历显示已发布的考试、比赛和作业，不含练习和组队；周与月按显示范围重新请求既有 `view=calendar`，不另建数据源。

## 学生端题目集工作台协议

- 工作台用于带 `setConfig` 的作业、考试和比赛，以及旧 `homework`、`exam`、`acm`、`ioi`、`strictioi`、`oi`、`ledo` 容器，练习不进工作台。
- 作业入口是 `/homework/:tid`，ACM/IOI/OI（含 `strictioi`、`ledo`）浏览器入口是 `/contest/:tid`、客户端入口是 `/exam-mode/:tid`，试卷考试入口是 `/paper/:tid`；`/contest/:tid` 对 `rule:'exam'` 302 到 `/paper/:tid`，`/exam-mode/:tid` 对 `rule:'exam'` 维持现有重定向；分区用查询参数 `?section=overview|problems|records|ranking|notice|clar|print`，缺省 `overview`，题目区再带 `kind=<ProblemKind>`（客观组）或 `q=<pid>`（一题一页）。
- 题号固定为 1 判断（`true_false`）、2 单选（`single`）、3 多选（`multi`）、4 填空（`blank`）、5 程序填空（`program_fill`）、6 函数（`function`）、7 编程（`programming`）、8 主观（`subjective`），标签为 `{题型号}-{题型内序号}`，题型按题型号顺序、题型内按容器 pids 顺序；ACM/IOI/OI 不分题型，标签为 A、B、C…（与榜单、气球、答疑一致），题目总览只有一行「题目」；老师端作业与考试的试卷预览和组卷台使用同一题型号顺序（`TEACH_KIND_ORDER`）。
- 有 `setConfig` 时，默认仅在学生点击「保存本题型答案」后，非代码题才成为正式答案，服务端自己计分。不做输入后自动保存，离开页面也不补存。教师可显式开启 `settings.experience.autoSaveBeforeEnd`（默认关闭）：保持作答页打开时，在当前个人或统一截止前 30 秒保存当时未提交的答案；客观题和代码按同一次触发时的内容保存，队列里被手动提交取代的旧代码不再发送。之后修改仍须手动保存，失败明确提示并允许截止前重试。代码草稿和语言按域、账号、题目集、正式轮次及题目隔离，旧缓存缺少归属信息时保留原值但不自动读取。重复保存与并发手动提交使用同一请求 ID 和内容哈希，服务端在既有参与者边界内认领提交记录。未保存修改留在页面。切换题型可选保存并切换、放弃修改并切换或继续作答。交卷可以放弃未保存修改；交卷请求本身不提交浏览器里的未保存编辑。编程题仍单独提交，默认取本轮最高分。开始、保存和交卷走 `/{homework|paper|contest}/:tid/round/start|save|hand-in`。每一轮答案都保留。没有 `setConfig` 时这些 round 路由拒绝进入，旧草稿和交卷入口仍可用。
- 旧作业和旧试卷也提供手动保存，收到对应确认后才清除未保存状态。正式轮次手动提交代码独立使用 `operationId`，同一份并发提交与截止前保存共用请求标识。回执不明时重试沿用标识，已确认后再次主动提交使用新标识。只有已入队或已开始评测的依据才能确认中断的提交。
- 开始正式轮次前不下发题目池，开始后题面、附件和预检均受当前轮次试卷限制。配置化工作台固定 PTA 题型分组。工作台 DTO 显式携带 `codePolicy`，概况、题型表、答题反馈和排行榜按它展示计分；ACM 显示通过题数与罚时，不因作业/考试路由改成分数。客观题、文本程序填空、函数题和编程题的分数、判定、测试点和公开提示均按 `setConfig.settings.feedback` 投影，不由旧反馈字段决定。学生详情只下发安全工作台 DTO，不附带旧原始成绩对象；教师可在发布前只读预览。
- 工作台不显示参考答案（`clientProblemConfig` 不下发 answers）。没有 `setConfig` 的旧作业和旧试卷仍可能按 `homeworkShowObjectiveVerdict` / `examShowVerdict` 显示；那不是新的计分来源。非作业、非考试不得保存这两个旧字段。
- `client_required` 的比赛或考试在浏览器打开且未结束时，概览行动卡只显示「请在机房客户端进入」与说明「这场考试只能用机房电脑上的 Krypton 客户端参加。在浏览器里只能查看说明和公告。」且没有按钮，题目列表锁住，空状态为「请在机房客户端进入」与「这场考试只能在机房电脑上的 Krypton 客户端里作答」。
- 作业工作台有公告时显示「公告」，不显示「答疑」；试卷考试从 `workspace.announcements` 显示公告，服务端只查本场公告和本人的答疑，允许提问时才显示答疑。ACM/IOI/OI 两者都显示。
- 旧试卷和配置化试卷共用工作台响应。榜单数据只由正式榜单入口按权限提供。无正式轮次的预览跳过正式答案请求。试卷的已保存答案读取失败时允许刷新重试，读取完成前禁用交卷。
- 工作台前端只用服务端下发的 urls；客户端模式下服务端只下发既有白名单内的地址。
- 考试壳排名分区是浅底、带内边距的滚动区，里面是汇总与榜单；当前用户在榜上时该行高亮，滚出可视区时在表格底部钉一份同样的行，滚回后隐藏，不在榜上则不显示「我的名次」与「定位到我」。

## 练习详情与做题容器条协议

- 练习没有客观题，不进工作台，用主站详情页 `/problem-sets/:tid`、主站题目页和题目页顶部的容器条。
- 阶段解锁与进度只读服务端 `nsdict`，前端不推导可信完成。
- 容器条只在题目页带完整练习入口参数（`practiceContainerKind=problemSet`、`practiceContainerId`、`practiceScopeKind=stage`、`practiceScopeId`）且服务端已解析出非 bypass 的练习上下文时出现。课程入口（`practiceContainerKind=course`）不显示容器条。
- 容器条左侧「← {练习标题}」链回详情页 `?chapter={阶段 id}` 并显示阶段名；中间是同阶段内、只计当前用户可见题的上一题 / `第 i / n 题` / 下一题，链接带同样四个练习参数，边界禁用；右侧是整个练习的「已完成」与 `{done} / {total}`。
- 容器条不是授权凭据，上一题 / 下一题链接仍经题目页的访问检查。

## 教师题目集工作台协议

- 老师端「题目集」仍从 `/teach`、`/teach/new`、`/teach/:type/:id`、`/teach/:type/:id/compose` 进入，JSON 接口用 `/teach-api/...`。练习保持 `TrainingDoc`。作业、考试和比赛在有 `setConfig` 时按「题目集 setConfig 协议」计分，不按 `rule` 计分。教师新建只有作业和考试；`PRIV_EDIT_SYSTEM` 还可以建练习和比赛。新建不要求选择逐题或整卷。
- 教师题目集的「练习」筛选页使用与学生端共用的完整练习卡片，展示当前用户的阶段与个人进度，并保留受众、教师角色、创建时间和管理/复制入口；我的、全部、学校共享三种范围均使用卡片，其它类型继续使用原表格。只为当前已授权分页中的练习补充展示数据，不通过学生可见性重新筛掉教师可管理项。
- `/teach` 可切换列表与日历，复用学生端周/月日历和移动端日程样式，独立记住教师视图偏好。日历 GET `/teach?view=calendar&from=...&to=...` 沿用列表的范围、权限、类型、状态与标题筛选，最多读取 42 天相交事件，不受列表分页截断；不限时练习仍在列表。教师日历显示题数并打开工作台，学校共享事件进入复制入口，不展示个人作答进度。
- 有 `setConfig` 的设置页共用一个表单，从 `/teach/:type/:id/set-settings` 读取基本信息和独立配置。基本信息、参与范围、分组授权与高级设置经同一个带 `expectedRevision` 的请求一起校验，再由同一次 Contest 编辑写入；「学生与权限」作为顶层工作台页签统一承载参与范围与分组授权，设置页用 MiniTabs 分为基本信息、作答与时间、成绩与反馈、高级规则、协作与管理；短字段响应式并排，长编辑器独占整行。有效修改延迟 800ms 自动保存，同一编辑器串行请求，只确认发出的快照，保存期间新增编辑继续排队。失败保留输入并提供重试或显式重新读取，发布成绩仍需主动操作。尚未填写时间的草稿用显式空值表示，未改时间保留秒与毫秒。保存成功更新工作台标题、时间和摘要，进入高级页前刷新其旧协议快照。高级页按 MiniTabs 分类，配置自动保存并串行合并最新快照；邀请、定版和删除等命令保持显式执行。
- `settings.authorization` 在既有参与范围内细化题目查看/作答、他人提交列表/详情、排名和考后访问。用户组只读取学生目录的 canonical 成员关系；命中多组时每项取最高权限，无匹配使用默认权限。分组授权继续受发布、受众、时间、反馈和客户端门禁约束；设置中新增组引用必须通过现有可管理组校验。
- 尚未配置分组授权时，设置页标明「沿用题目集规则」。浏览和切换授权对象是只读操作。点「启用分组授权」、首次修改权限或添加用户组，都会通过设置页的自动保存启用授权。新添加的组复制当时的默认权限。
- 作答页按当前轮次恢复最新正式提交，翻页不影响最新结果。作答页用 `workspaceHistory=1` 查询本人或所属队伍的单题记录，先按受理时间排序再分页，老记录取记录 ID 时间。同页同毫秒的手动与自动提交按发起顺序比较，历史列表和回执共用此规则。仅显示分数时依照 `judging` 恢复当前记录，取消或忽略的记录标记 `workspaceExcluded`，不透露判定。
- 配置化正式记录详情按记录自身的 `contest` 校验参与资格，不能依赖链接是否带 `tid`；HTTP 和 WebSocket 共用参与门禁，实时列表与详情在实际发送前重查资格、记录权限并按最新反馈配置投影。每次列表批次和详情推送都在投影前后核对当前策略，即使只剩判定也要复核。策略变化时重新投影一次，再次变化则以 1013 要求重连。详情订阅生效后补读准备期间的评测结果。列表每次连接时按当前页记录 ID 分批补读，每批最多 100 条，迟到的补读不得覆盖较新的推送。实时响应省略 `testHints` 时保留原提示，明确撤回的提示、判定与得分须同步清除。旧限时作业按个人和全班截止中较早的时刻复查编译填空提示，网页和考试客户端共用正式记录详情。允许看记录但禁止看题时，列表与详情只保留答卷渲染所需的题型、题键和分值，不返回题干、选项、模板、难度或测试点提示。关闭讨论、隐藏题目或关闭考后访问后，相关帖子从全站讨论列表过滤；配置畸形和存储错误仍明确报错。
- `settings.experience` 承载讨论区、作答后公告、自测、粘贴限制、难度、榜单姓名、测试点和总分可见性。关闭能力必须在对应服务端入口或安全投影生效；公开题目集投影不下发组授权与作答公告；作答公告仅在开始后的工作台投影。隐藏总分同步删除榜单总分、名次与原始数值，并按用户 ID 排列；公开姓名仅投影学生目录姓名，不扩大其它私有用户字段。
- 作业与考试的「成绩」页按学生自己的正式轮次显示「短时多题通过 · 待核查」。每套题默认 8 分钟内至少通过 4 道不同题，可在成绩页调整或关闭。整卷统计按本轮个人开始到提交受理计时，滑动窗口仅计逐题提交代码的首次通过。批量保存不产生瞬间连过提示，缺少个人开始时间时只统计逐题提交。只读评测事实，提示不写入成绩、学生响应或导出；规则独立保存在 `contest.rapidPassPolicies`，仅题目集管理者且具备成绩页学生目录权限可读写。
- 「成绩」页内用 MiniTabs 切换成绩与批改，三种配置化用途共用既有正式轮次、评分版本和改分理由协议；锁定历史保留原分。
- 比赛与考试工作台的「管理」页用 MiniTabs 整合参赛选手、答疑与公告、指定打星名单、附件和代码导出，以及现有能力允许的队伍、气球、打印；复用原页面内容与原服务端权限，页内提交后重新读取。表单保留点击按钮的操作参数及文件；失败保留输入，操作结果不确定或刷新失败时先重新读取核对，禁止自动重放命令。
- `setAudienceConfirmed` 只作为草稿首次发布的确认条件；已发布题目集缺少该历史标记时仍可编辑，继续校验时间、题目和计分规则，不在保存时补写标记或改变受众。
- 配置化比赛和考试在学生页以 `audienceOnly` 保存受众、邀请码与参赛方式。配置化作业未提交截止日期时只更新受众。两者都保留隐藏设置和原始排期，包括未排期草稿。其余使用旧编辑表单的页签先 GET 最新快照，合并修改后 POST 完整表单，避免缺省布尔值被写成 false。
- 练习题允许被多个章节引用；编辑行、拖拽与移出操作必须按 `(stageId, docId)` 定位单个引用。读取和保存以各章有序 `pids` 为准，保留所有跨章引用、章节顺序和先修关系；不得按题目 ID 全局去重、覆盖或删除引用，也不得因跨章复用阻断工作台。移到已含同题的章节时保持原引用不变。
- 题型兼容表唯一来源是 `@hydrooj/common` 的 `TEACH_ALLOWED_KINDS`：作业与考试全部题型；练习除主观题；ACM、OI·IOI 只有程序填空、函数、编程。服务端只拦新加入的题，已有引用不动。
- 有 `setConfig` 时，个人限时和迟交都写在 `setConfig`，可以同时打开，不再互斥。没有 `setConfig` 的旧作业仍用 `tdoc.duration`，旧设置页仍把个人限时和迟交锁成互斥。设了个人限时后，学生必须显式「开始作答」才能看题和提交；`isOngoing` 对未开始的此类作业返回 false。
- 题目集的复制是快照：时间与给谁做必须重填；协作者、Vigil 与入场方式、座位、队伍、验证人、邀请码不复制；来源只记一次 `copiedFrom`。配置化题集的复制和共享预览使用 `settings.kind='configured'`，直接读取 `setConfig`，允许未排期草稿。

## 学校题库协议

- `ProblemDoc.schoolBank = { sharedBy, sharedAt }` 表示所有者把隐藏题共享到学校题库（域级生效）；缺字段即未共享，禁止回填。只有题目所有者（非托管题）或系统管理员能开关，开启及 `teach-share` 联动共享均强制要求题目已挂载至少 1 个已发布公共知识导图非根节点（点对点 `problem.shareGrants` 豁免），且已开启时禁止移除最后 1 个已发布公共节点。
- 能浏览题库且有出题权限的人，选题范围是原范围 ∪ 公开题 ∪ 已共享隐藏题，并可打开已共享隐藏题的题面；题库浏览列表口径不变。学生在容器外永远看不到共享隐藏题。共享不授予修改权。
- 组卷台的题目预览只对选题范围内的题返回，基础客观题带标准答案。

## 题目集双模式分享码与学校隔离共享协议

- 题目集复制码与协作邀请码均以带版本的 HMAC 摘要查找。系统密钥保存在 `system['teach.shareCodeHmacKeys']`。新码另用逐码派生的密钥加密保存，列表只返回标识、状态和可操作项，不返回原码、密文或完整链接。只有仍能发出该码的创建者可通过 `POST /teach/:type/:id/share-codes/:codeId/reveal` 重新复制有效原码和链接。历史码只有摘要，仍可凭原码领取或撤销，不能重新显示。创建、复制、预览、领取响应禁止缓存，领取页设置 `no-referrer`。日志与审计不得包含原码和完整链接。
- 预览、重新复制和领取均复核发码人的域访问资格（本域查看权限或全域查看特权）和当前题目集权限。协作码还要核对整份能力列表和关联验题授权。写入前重查，权限不足则拒绝整次操作并保留次数。发码人失权或撤销邀请码均不追溯已有协作者。
- **生成权限、限流与原子领取**：`copy` 码需所有者、管理员或具 `edit_content` 的协作者，`collaborate` 码需所有者、管理员或具 `manage_collaborators` 的协作者（且不得授予超出自身的能力子集或越权同步验题权）。预览 `POST /teach/share-codes/preview`（限流 `teach_share_preview` 12/60s）与领取 `POST /teach/share-codes/claim`（限流 `teach_share_claim` 8/60s）通过 POST body 传码避免泄露至 URL/Referer，落地页 `/teach/share/:code` 仅提取码值后只读预览确认。领取受共享 `withCodeGate` 与 Mongo 条件更新（`status:'active'`、`usedCount < maxUses`、`claimedByUids.$nin`、`expiresAt`）原子保护，无效/过期/撤销/超次/跨域/重复领取均返回同一通用 `NotFoundError` 防枚举；`copy` 模式在扣减名额前校验对应类型 `canCreateTeachType`，下游失败必须回滚计数；撤销码只置 `status:'revoked'`，不追溯删除已复制副本、已写入的 `problem.shareGrants` 或已加入协作者。
- **非托管隐藏题定向授权（`problem.shareGrants`）**：`copy` 码经 `classifyShareCodeProblems` 与 `expectedOwnDocIds` CAS 确认后，仅允许将分享者本人名下的非托管、未归档隐藏题写入 `grantOwnHiddenPids`；领取时二次核验并幂等写入 `problem.shareGrants`（严禁改写 `ProblemDoc.schoolBank` 或写入 `problem.permits`），托管隐藏题、他人隐藏题、已排除/未就绪题及无 `PERM_CREATE_PROBLEM` 的领取者一律跳过不写授权。`preloadProblemAcl` / `refreshProblemAcl` 预加载 `_shareGrantPids`（加载失败 fail closed），仅开放题面只读查看（`evaluateCanViewProblem`，排除托管题与 fenced 题）及本人容器选题范围（`buildProblemContainerSelectionScope`，不入全站题库列表）；受赠者严禁查看/下载测试数据、标程自检、编辑题目、开关学校题库、再次通过分享码授权或对含受赠隐藏题的副本开启学校共享。删题（`problem/before-del`）与删域（`domain/delete`）级联清理 `problem.shareGrants`。
- **真·学校隔离共享（`schoolShared.schoolIds`）**：`schoolShared = { sharedBy, sharedAt, schoolIds }` 仅所有者或 `PRIV_EDIT_SYSTEM` 可开关（协作者禁止）。开启时按 `resolveStaffSchoolScope` 校验：未绑学校的非超管抛 `NO_STAFF_SCHOOL_FOR_SHARE`（引导改用分享码），多校教师默认写全部所属学校并校验显式子集，超管必须指定非空有效学校集合；读取与复制在 `teach-list` / `teach-copy` 按 `schoolIds ∩ actorScope ≠ ∅` 隔离，存量无 `schoolIds` 二键文档保持只读兼容且禁止请求路径静默回填。
- **复制净化统一防线**：`copyConfigAsDraft`（`packages/common/set-lifecycle.ts`）必须剥离 `settings.authorization`、重置 `feedback.gradesReleased = false`、归零 `late = { enabled: false }` 并清空 `experience.announcement`；`set-draft` 与练习复制统一过滤未就绪代码评测草稿/不完整结构化题、剔除 `setPoints` 中 `excluded` 条目并经 `assertProblemBankSelection` 校验。

## 题目与题目集细粒度协作协议

- **题目 8 项原子能力与单面板合一**：`packages/common/problem-collaboration.ts` 定义 8 项原子能力（`view_statement`、`view_data`、`submit_verify`、`edit_statement`、`edit_data`、`edit_reference`、`edit_metadata_tags`、`manage_collaborators`）与 8 档预设（含 `verifier` 默认 `view_statement + view_data + submit_verify`），作为非索引可选字段平滑扩展于 `problem.permits` / `problem.permitSources`（存量缺字段行由纯函数确定性推导，不破 `krypton-permits/src/db.ts` 索引校形且不静默回填），与 `problem.contributions` 待办打卡/永久署名在 `/p/:pid/collaborators`（兼容旧 `/permits` 与 `/contributions`）与前端 `<UnifiedCollabPanel />` 合一。
- **消除隐含提权与 `view_data` 只读全链路**：`problemWriteCapabilityAllows`（`problem-access.ts`）彻底移除 `content -> [data, tag]` 与 `metadata -> [content, data, tag]` 隐含边；`view_data` 仅开放 `/config`、`/files`、`get_links`、`/file/testdata` 及标程自检只读查看/运行，严禁 POST 上传/改名/删除测试数据或保存/载入标程；`additional_file` 写操作解耦至 `edit_statement || edit_data`；`edit_statement` 严禁写 `testdata`、`config.yaml` 或篡改编译型结构化题 `config.cases`（`saveStructuredProblem` 逐项校验）；`edit_data` 可经 `saveStructuredCodeCases` + `expectedStructureRevision` CAS 维护编译型结构化代码题测试点映射（仍禁传 `config.yaml`）；`edit_reference` 写入补齐 `aclWriteClaim` 写锁且 `load_from_testdata` 需同时具备 `edit_reference && view_data`。同步修复托管题 `canManageProblemMaintainers` 限 `PRIV_EDIT_SYSTEM`、托管题唯一主创 `author` 约束、托管已审核题 `maintainer`/`edit_metadata_tags` 可改 `difficulty`（`formalTitle` 仍限 `PRIV_EDIT_SYSTEM`）；7 类结构化题编辑器全部补齐统一协作面板；教师侧栏重新开放统一「我的协作」收件箱 `/permits/inbox`（聚合题目 + 题目集）。
- **题目集细粒度协作（`teach.collaborators`）**：新建 `teach.collaborators` 覆盖作业、考试、比赛（`docType: 30`）与练习（`docType: 40`），通过唯一入口 `resolveTeachCapabilities` / `assertTeachView` / `assertTeachCapability` 派生 13 项原子能力（`view_set`、`view_grades`、`view_roster`、`view_code`、`export_answers`、`export_student_papers`、`verify_set`、`grade_manual`、`rejudge_records`、`operate_runtime`、`manage_exam_answers`、`edit_content`、`manage_collaborators`）与 4 档预设（`viewer`/`verifier`/`ta`/`manager`，`manager` 默认不含 `manage_collaborators`，全部预设、旧协作与旧分享码均不含 `manage_exam_answers`）。**删除题目集（`canDeleteTeachContainer`）、开关学校共享（`canShareTeachContainer`）与移交所有者（`canTransferTeachOwner`）永不授予协作者**，硬锁所有者或域级管理位；委派严格禁止越权提权、修改自身权限或覆盖/撤销更高权限协作者；勾选 `syncProblemVerify` 时级联 `krypton-permits` 派生单题验题源；支持本人自退（`selfRevoke`），删比赛（`contest/del`）、删练习（`training.del`）与删域（`domain/delete`）级联清理协作者、分享码及派生题目源。工作台与 `/teach` 列表按能力位呈现只读态与分权页签。
- 「导出学生答卷」只默认授予题目集所有者和具备完整管理权限的管理员。其余人必须显式勾选授权，支持直接授权、单人和多人协作邀请码。预设、旧协作和旧码不增加该权限。导出时还要同时具备本场 `view_grades`、`view_roster` 和 `view_code`。标准答案卷沿用独立的 `export_answers`。
- **学生助教 4 层隔离**：1) 禁止以正式学生身份报名、开轮、提交或创建/加入本场团队赛队伍（覆盖 `assertSetParticipation`、`contest.ts`、`homework.ts`、`homework-workspace.ts`、`paper.ts`、`problem.ts`、`training.ts`、`contest-team.ts`，试跑仅走工作台验题通道）；2) Vigil 浏览器封锁（`packages/krypton-vigilguard/src/lockout.ts`）严禁在全局中间件放行协作者，仅在单场循环按当轮 `tdoc.docId` 豁免本场活跃协作者（学生助教参加另一场 `client_required` 考试仍强制封锁），且协作变更同步调用 `invalidateLockoutCache`；3) 具备本场 `view_roster` / `view_code` 即定向放行本场花名册、速通分析与提交代码，不授全站域级权限位；4) 开放 `/teach` 与侧栏入口且仅可见本人协作项。Vigil 监考看板与审批保持 `PRIV_EDIT_SYSTEM` 独占。
- **本场单条重测 / 取消成绩（`rejudge_records`）5 步安全校验**：`canRejudgeOrCancelRecord`（`packages/hydrooj/src/handler/record.ts`）绝不依赖会被清空的 `this.tdoc`，无全局 `PERM_REJUDGE` 时必须同时满足：① `rdoc.domainId === domainId`；② `rdoc.contest` 为真实 `ObjectId` 且非哨兵（排除普通题库、pretest、generate、verify）；③ 非 VP 与非赛后补题（`!virtualAttemptId && !setPractice && !setPracticePretest`）；④ 实时读取 `contest.get` 校验同域且具本场 `rejudge_records`；⑤ 叠加既有重测资格、写边界与拒绝审计。
- **停服迁移 CLI（`teach:collab-migrate`）**：`packages/hydrooj/src/commands/teach-collab-migrate.ts` 按 `plan`（只读扫描 `Tdoc.maintainer`/`verifiers` 与非课程 `TrainingDoc.maintainer`，生成异常与 `legacyAssign`/空组作业诊断、非目标哈希及 SHA-256 `planFingerprint`）→ `apply --backup-confirmed --fingerprint <sha256>`（合并写入 `teach.collaborators`，`maintainer` 迁为不含 `manage_collaborators` 的 `manager`，`verifiers` 迁为 `verifier + syncProblemVerify`）→ `verify` 停服执行，禁止请求路径静默回填。

## 题目集统一用户组协议

- **「学生与权限」同通道 CAS 写入**：配置化题目集将参与范围（`audience`：`participantScopeMode`、`participantGroupIds`、`participantSchoolIds`、`_code`、`participationMode`）与 `setConfig.settings.authorization` 合并到 `GET/POST /teach/:type/:id/set-settings`，在 `withContestEditBoundary + withContestTeamBoundary` 与同一 `expectedRevision` CAS 内原子保存并同步置 `setAudienceConfirmed: true`；`unrestricted` 统一认 `PRIV_EDIT_SYSTEM || PERM_EDIT_CONTEST / PERM_EDIT_HOMEWORK`。当 `participantScopeMode === 'groups'` 时，服务端与前端（含旧作业/比赛编辑入口）均强制要求 `authorization.groups` 全部属于 `participantGroupIds`，移组须先联动清理残留规则；协作者仅可保留既有已挂组与挂载本人有权挂的组，不泄漏所有者其他私有组。
- **作业强制用户组与发布门禁**：所有作业创建/更新路径均禁止写入 `participantScopeMode: 'none'` 或空 `participantGroupIds`；全站课程（`courseGroupIds` 为空）在章节内建测验时解除只读锁定并强制教师选组；`assertSetPublishable`（`set_config_homework_groups_required`）与 `TeachPublishHandler.publish` 形成发布双门禁，空组作业即使传入 `confirmAudience: true` 也强制拒绝发布；前端作业受众选择器禁用「所有人」选项。
- **练习可挂校验与学校范围隔离**：`TrainingEditHandler` 接入 `listAttachableGroups`、`describeGroupRefs` 与 `assertGroupsAttachable`（`unrestricted = PRIV_EDIT_SYSTEM || PERM_EDIT_TRAINING`），并将 `{ public: false, groupIds: [] }` 拆为独立单选项「仅通过兑换码 / 课程进入」；考试/比赛的「指定学校」选项对非 `unrestricted` 教师限制在 `resolveStaffSchoolScope` 内（保留历史已挂学校不报错，禁止新增非本人所属或不存在的学校）。
- **旧 `Tdoc.assign` 退场与榜单 `userbind` 隐私投影**：工作台与 `SetSettingsHandler` 只读透出历史 `legacyAssign`，仅允许经显式 `POST /teach/:type/:id/clear-legacy-assign`（或 `operation: 'clear_legacy_assign'`，带编辑锁与 `oplog` 审计）清空并移除表单静默透传。`ContestScoreboardHandler` 榜单用户组筛选切至 `userbind.user_groups`（URL `?groupId=...`），**严格仅在 `canSeeStudents` 为真时下发 `scoreboardGroups` 与 `studentDict[uid].groupIds`**，普通学生响应 JSON 零他人用户组或学生信息。
- **全站统一 `GroupRefView`**：`StudentDirectoryGroup` 与 `GroupRefView` 补充 `origin?: 'local' | 'classsignin'`，后端各题目集入口统一返回完整 `GroupRefView`，前端抽离 `<GroupRefPicker />`（`packages/ui-next/src/components/teach/group-ref-picker.tsx`）统一渲染「学校名 · 组名」及来源/状态徽标（我的 / 学校 / 签到同步 / 已归档 / 仅可移除）。

## 组卷台知识点树协议

- 组卷台 `BankPane` 与练习 `PracticeBankPane` 左侧「公共导图 / 我的导图」双树只通过 `/teach-api/knowledge-tree` 与 `/teach-api/bank` 读取；数据源是导图插件的 `listTeachKnowledgeSources`（分别返回已发布公共导图 `publicMaps` 与本域本人教师导图 `myMaps`，并支持叠加在 ACL 之后的 `?virtualOwnerUid=` 筛选）。
- 「全选筛选结果」按当前条件读取全部分页，核对数量、重复题目与筛选条件后，用当前结果替换此前的勾选。加载失败时保留原选择。已在固定区或其它池的题保留原位置并提示跳过数量。在同一池内排序只改题序，移入已有且同分的池时采用该池分值。历史混分池保留原分并提示教师统一配分，不能靠排序消除冲突。固定题与随机池混排时，成绩页按实际试卷展示总分。
- 清空旧分配只更新分配信息。切页确认时暂停自动保存，确认放弃后立即卸载旧表单，再读取当前数据。已发出的保存完成前不接受放弃操作。旧设置只提交修改字段，保存前核对原赛制。无及格线、题单与配分均未变的混分历史卷可以改期，发布和重新组卷仍要求同池同分。切到题目页时重读当前试卷，确认切换 ACM 前核对题单版本，取消抽题后同步更新题目页和导出中心并清除旧样卷。随机卷同值跨版本重试只接受上一版、相同轮次及仍有待完成任务的请求。
- 旧组卷页和管理页保存配分时核对打开时的试卷版本，单题或批量改分都校验抽题等分和及格线。重算失败后部分改分只接受原选择和对应的完整目标卷重试。整表和组卷共用逐题显隐进度。同域共享题按题串行核对场次，锁内重读本场，公开前复查其他场次的隐藏要求。旧 OI 和 ACM 原页续办先核对原版、已存版及题序与配分，只处理未完成的显隐和重算。
- 题目归属口径与双轨指针一致：公共导图树按 `knowledgeNodeIds`（及有权草稿的 `managedAuthoring.selectedMindmapNodeIds`）统计，我的导图树按节点 `problemDocIds` 与当前用户可选范围交集统计；题数包含全部子孙，同一题只计一次，并且只计当前用户能选、当前类型能用的题。

## 真实性训练可信完成协议

- Course 与 ProblemSet 的真实性策略只认发布后不可变的 `practice.integrityRevisions`；短期 `PracticeContext` 必须绑定域、用户、题目、主容器/作用域及每个明确参与目标的容器、作用域和 revision。签发与提交都要重新读取 canonical revision 并校验当前题目/容器可见性和范围成员关系，客户端字段不得自证授权。
- Record 只能保存由服务端 Context gate 生成、并自带 canonical domain/uid/pid 绑定的 `practiceContext` 短引用；Context 的过期、revision、容器/题目可见性和 scope 成员关系必须在 `record.add` 紧前重新校验，并且只使用该次校验返回的可信引用。Record 创建和异步回写都必须把可信绑定与 Record 精确比对，禁止从请求字段拼接或把可信引用嫁接给其它用户/题目/域。携带 Context 的请求不得同时归属 Contest/VP；普通、Contest、VP、历史 AC、预评测和管理员预览不得创建真实性完成事实。
- 最终 AC 只在既有异步 `record/judge` 回写中按明确目标幂等写入 `practice.contextualCompletions`，不得为此改写普通提交、Contest/VP、预评测、Builtin Judge、VJudge、WebSocket Judge 或 Consumer 的生命周期。唯一身份包含 domain、uid、容器、作用域、pid 和 revision；并发 duplicate-key 只有精确命中该身份才可视作幂等。一个 Context 包含多个目标时必须全部尝试并 settle 后汇总失败，不得因首个目标失败留下未尝试目标；重复回调/重测不得重复计数，取消或后续非 AC 不删除既有事实，未知状态必须显式报错并记录 rid/context/目标/revision/stage。
- 启用已发布真实性策略的课程/题集进度只读 scoped `ContextualCompletion`，首页、列表、详情题目行、文件页和两套 UI 都不得回退全局 ProblemStatus/TrainingStatus；未配置策略的存量容器继续使用全局 AC。课程引用题集时同一可信 Context 可包含主课程与一个或多个明确题集目标；直接题集 Context 必须且只能包含自身目标，不得反向完成引用它的课程或携带其它容器。验题记录不得创建真实性完成事实。

## 老师验题与导出协议

- 验题覆盖老师能预览的作业、试卷考试和 ACM / OI·IOI 工作台。横幅是「验题模式：你的作答只有你自己看得到，不计成绩。」，退出按钮是「退出验题」。
- 判断、单选、多选、填空和文本模式程序填空只在页面内存里判分，不写草稿、journal 或 attend；刷新即清空。主观题显示「主观题需要人工阅卷，验题不判分。」。
- 函数题、编程题和代码模式程序填空提交一条验题记录。验题记录 `contest` 为 `RECORD_VERIFY` 哨兵，只有本人与系统管理员可看，不进任何列表与统计，不写 enroll、不签发练习上下文。
- 作业和试卷考试的成绩页可以在 CSV 旁导出一份与当前成绩表同列的 Excel。练习、ACM 和 OI·IOI 没有这个按钮。
- 工作台顶部「导出」支持单项下载和多项打包，保留页内快捷操作。成绩页筛选沿用全部命中行，用户组选并集。详细 Excel 的汇总按学生去重，逐题明细按计分轮实际题单。未开卷只在汇总标注「未开始」。每位已开卷学生生成一份 Word，作答中标注导出时间和暂计成绩。每个匹配组各放一份，未匹配放「未分组」。工作台遇到无效作答状态时报告具体原因并将汇总统计设为不可用，保留选人导出入口。旧考试仅有提交 ID 的等待占位不计为有效作答。个人卷面分导出预览只读身份和开卷状态，下载时只核验所选学生的正式保存与发卷依据。沿用的筛选结果缺人时重新选择范围。分批取数时复核权限与名单，旧考试在读取作答后复核轮次，出现缺项、换轮或异常则整包停止。
- 练习进度、ACM 与团队成绩按预览选中的行导出，下载时重查题目集与成绩权限。`grades=accounts` 仅含已参与账号，`grades=roster` 还要复核花名册权限。团队以本场队伍 ID 和成员名单核对选择，名次变化不影响匹配。未组队学生不生成队伍行。教师端个人和团队 ACM 成绩按正式计分读取，不受学生反馈时间、隐藏总分与封榜影响。仅有成绩权限时隐藏未参加的队员，成员不完整时按本场队伍版本复核。配置化个人卷面分的快捷导出也读取教师正式成绩，保留交卷状态、补题和逐题统计。快捷下载前重读成绩和名单，汇总表区分正式通过零题、缺考和统计不可用。旧个人 ACM 解榜和同秒提交沿用原日志顺序，迁移时记录 `setLegacyAcmOrder`，团队同秒按记录 ID 排序。锁分明细只从可核实的固定罚时还原错误次数，汇总缺项必须报错。
- 个人卷面分作业、考试和比赛通过 `POST /teach/:type/:id/student-export` 读取已发试卷。成绩只返回计分轮，由数据库投影是否已答，不读取作答正文与代码。旧卷重算须等本批所有写入和版本重试结束才能释放写锁。成绩读取在同一读锁内复核题单、计分规则、时间与待重算标记。重判以当前记录为准，缺少可核验日志时保留原分并报告失败。旧封榜卷按原赛制重放并核对历史成绩后，才向教师投影正式成绩。无花名册权限时限已参加的账号，省略实名、学号和用户组。答卷可切到最后一轮，末次提交分与本轮计分分开，按子任务计分时保留实际贡献的提交。只读取已正式保存的答案和正式提交，缺少还原依据时明确报错，不补写历史。
- 个人卷面分试卷新开卷时，同域同题目集的相同公开题面按版本存入 `contest.issuedStatements`。正式轮次随 `paperPids` 保存 `issuedStatements` 引用，旧式开卷在状态中同时保存 `issuedPaperPids` 和引用。题单、单题、网页及考试客户端恢复作答时都按本轮原题序、题面、选项和公开代码段显示，重做按本次发卷重新绑定。只有导出文本的早期版本按原格式核对当前题面、题型、选项和登记的附件版本，内容变化时拒绝混用。独立题单、单题、提交、赛后补题和记录筛选使用本人的原卷题序，超过 Z 后按 AA、AB 延续。正式记录详情在可见范围内按记录所属轮次读取题名。旧式个人固定卷从题单或单题首次开卷时绑定，仅有保存答案、正式提交或计分明细也不得增删、替换已发题目。教师预览和赛后首次访问不触发发卷。旧考试的开卷、保存、交卷和补考按学生串行复核轮次。开始、恢复和补考区分操作意图，恢复只限原轮。工作台和独立题页按开卷时间与已用次数绑定草稿、提交和交卷。已打开的无参数旧页按请求准备时的轮次核验。重算未完成时禁止补考。自动结束在学生锁内复核轮次，超时交卷还需复查最新截止时间。补考时旧草稿缺少本轮创建或受理依据的，不能仅凭更新时间纳入新卷。补考先随新轮次标记 `examDraftsClearing`，清稿成功后按该轮身份解除。中断时原入口可继续准备本轮，沿用题单和开卷时间，清稿完成前禁止作答和导出该生答卷。普通学生状态不下发内部引用。域或题目集删除时一并清理所属版本。
- Word 按实际题序读取发卷时的题名、题面和选项。题面附件走题目集专用入口，按当前域、题目集权限、题单和附件清单复核。支持本域数字题号、显示题号、带域路径、本站绝对地址、带标题的 Markdown 图片和 HTML 图片。跨域复制时本题附件改用相对引用。原卷图片地址按 `paperVersion` 绑定学生、轮次和题单，有归档的试卷须同时核实文件版本。赛后补题保留原卷题序，使用当前题面与附件。没有正式轮次的公开题按题库可见范围取图。物理复制后记录目标文件的实际版本，旧副本新发卷时同时绑定题库登记版本和存储版本。原卷图片的来源或文件版本不匹配时停止打包。旧卷没有题面版本时显著标注取自当前题库，已有关联但缺失、冲突时拒绝导出。分批导出逐批记录时间。
- 已剔题保留原位和作答，分值留空。已受理的保存尚未完成时提示稍后重试。锁分卷沿用原得分，无法核实的满分留空。末次提交和子任务贡献按原记录核验，缺项时拒绝以其他代码替代。旧作业按实际受理时间和提交快照绑定的记录判断最后一次作答，旧快照只有答案时须能唯一确定顺序。无法确认时提示具体学生与题目。同秒同分的旧严格 IOI 贡献按原始计分日志顺序确定。迁移卷按本轮原日志核实末次与实际贡献，证据缺失、顺序不明或重判未完成时不得用早期提交替代。旧考试和作业即时提交保留毫秒受理时间，交卷生成记录沿用正式保存时刻。迟交、等待评测占用的重试次数按原赛制计算。旧无时限作业已发卷即计为开始。仅有历史访问时间且未发卷、未作答时，学生下次实际打开才发卷，禁止把先前访问当成限时起点。已开轮有改期后窗口之前的提交时，迁移计划明确报告冲突。成绩表和个人答卷共用发卷时的题名。
- 老师可以在题目集列表勾选作业和试卷考试，导出一份总表。个人成绩按 UID 合并，团队按题目集区分。每个题目集一列，使用实际得分，零分写 0，未参加留空，学号按文本导出。任一题目集加载失败则整份不导出，并显示那一份和服务端原话。
- 空白卷要求 `view_set`，答案卷要求 `export_answers`。题目页签保留 Word 和浏览器打印。答案卷默认只含客观题答案。勾选「附参考代码」时逐题复核标程查看权限，函数和程序填空只给作答区答案，不附私有源码、测试数据或评分说明。
- 随机卷按正式规则抽一份样卷，空白卷与答案卷共用选题、顺序、编号和分值，重抽时更换样卷。组卷内容变化时拒绝沿用旧样卷。完整题池模式分别列出固定题和各池候选、抽题数与分值。导出不写学生轮次。同时导出两版 Word 时，共用一次已授权的答案卷读取和同一批题图，空白卷去掉答案与参考代码。WebP 和 BMP 按原尺寸转为 PNG。样卷与学生答卷共用卷面分判断，覆盖旧作业和 Ledo 等赛制。

## 真实性训练策略与可信上下文协议

- `practice.integrityRevisions` 是 Course/题集真实性策略的 canonical 集合；策略只归属容器，不写入 Problem。每个容器最多一个带 `draftVersion` CAS 的草稿，发布后 revision 永久不可变，后续修改只能创建下一 revision。
- 首版策略固定为禁外部代码注入、移除独立提交表单和防 AI 复制注入三个布尔项；Course 与题集的组合策略只取逻辑 OR，不支持逐题、逐章或逐阶段 override。
- `practice.contexts` 是服务端签发的短期 `PracticeContext`；必须精确绑定 domain、uid、主容器、chapter/stage、pid、模式和全部参与的已发布 revision，每个容器恰好一个 revision。主容器是题集时目标集合必须且只能包含自身；主容器是课程时只允许主课程与显式题集目标，不允许第二个课程目标。签发前必须通过容器可见性、题集 `training/get` 扩展和题目 canonical direct-view gate；URL 参数只能请求 Context，不能自证权限或真实性状态。
- Context 的 Mongo TTL 只负责清理；签发与每次读取都必须从 canonical revision 集合重取全部引用、验证不可变身份和三布尔策略并重算 OR。新签发还必须在写 Context 前重查每个参与容器的 latest published revision；已经签发的旧 Context 只校验其固定 revision，不因后续发布追溯失效。后续提交边界仍须显式校验过期、用户、容器、scope、pid、模式与适用 revision。无已发布策略的存量 Course/题集保持普通模式；受控入口缺失、伪造或过期 Context 时 fail closed，不得降级成普通提交。
- 策略管理只允许容器 owner、既有容器管理权限持有者或管理员；预览 Context 必须标记 `mode:'preview'`，不得产生学生完成事实。日志只记录 contextId、uid、容器、pid、revision、stage 和拒绝原因，不记录剪贴板、代码或隐藏提示正文。

## 个人赛虚拟参赛协议

- `virtual.attempts` 是唯一 Attempt 集合。每人每场最多一个 `active|ended` 正式 attempt；首份 VP 提交前可取消重开，作废需管理员确认口令。到时在读取路径 settle，不引入后台任务。
- VP Record 只保存 `virtualAttemptId` 与 `sourceContestId`，不得写 `contest`，不得进入 ContestStatus、正式榜单、Rating、RP、气球、虚拟打印、团队、Vigil 或 PracticeContext。
- 活跃 VP 只是普通浏览器自律计时；即使源比赛是 Vigil/`client_required` 也不启动 Client、不建 Vigil session。题目页与工作台隐藏标签/统计/题解/讨论/关联比赛/正式榜单，文案不得承诺强防作弊。
- 独立相对时间榜单；普通用户仅在本人 ended 后可见，不能看他人进行中。整题重测和 hack 连锁重测默认排除 VP；VP 重测必须精确 attempt 并展示 Record ID。
- 统一题目集的抽题 VP 在开场时按原赛题型配额一次发卷，题面、提交授权与榜单题列都使用该次实际发卷。相同题池、权重与配额的不同抽卷可以混排，每人按自己的试卷计总分。早期使用完整题池的 VP 保留原成绩，独立于抽卷成绩。新开的普通 IOI、ACM 题目集 VP 保存计分所需的题型与迟交规则，工作台、独立榜和重放共用题目集计分，迟交时间按本人开场对齐。既有 VP 沿用开场时的计分方式。
- 个人普通 IOI、ACM 的 VP 工作台另提供「榜单重放」。每次读取按本人有效 attempt、源比赛榜单权限、题目和成绩可见性投影。正式参赛、本人开场前已结束且快照相同的有效 VP 和本人按参赛次数混排，保留原赛计分、同分及打星规则。统一开赛按全场时钟、错峰按选手开考时钟对齐，原赛罚时起点独立保留。进行中只返回已经过的时刻并重演封榜，完赛后可回看整场，提前结束者的成绩停在结束时。缺失过程的旧成绩只在允许揭榜的最终帧按原分计入；重测以当前有效判定按提交时间回放。

## 赛事题目批量导入触发规则

### 何时自动触发

当用户提供或引用赛事题面 PDF/文档、评测数据 ZIP/压缩包、赛时通过量或通过率截图/表格，并要求筛选、录入题目、配置测试数据或挂入训练时，自动将请求识别为“赛事题目批量导入流水线”。同类后续请求即使来自新的会话，也应优先按本规则处理；这不是默认进入 grill 的信号。

### 固定执行方式

1. 先读取本月 `PLAN`、任务看板和 `docs/runbooks/problem-batch-import.md`，确认当前唯一事实源、PID 规则、来源模板、标签导图、权限和训练挂载规则。标准入口固定为 `hydrooj problem:batch-import <validate|preflight|apply|verify> <manifest>`。
2. 复用上述标准批量导入工具，禁止为每一场比赛临时拼接一次性生产脚本或通过前端逐题机械录入。如果 runbook/命令尚未实现或缺少当前输入格式，应先按 `PLAN` 的 P2.23 spec 实现或修复它；不得假装不存在的命令已经可用。
3. 在本地完成确定性的预处理：识别赛事、年份、场次和题号；按用户给出的筛选条件或完整题号清单选择题目；解析题面、公式、图片和 Hydro 兼容的样例格式；解包并配对输入输出文件；为每道题生成显式测试用例配置；准备来源、PID、系统标签、知识导图标签、出题人、最终可见性和待挂训练信息。只有用户提供或可核验的赛时数据才录入，缺失时不得伪造 `0/0`。需要暂不展示时必须在 manifest 中显式写 `visibility: hidden`，由 canonical 确认链保持隐藏，禁止导入公开后再补写 `hidden`。
4. 先执行 fail-fast 校验和 dry-run。至少检查题目映射、PID/计数器冲突、资源引用、每个测试文件是否存在、输入输出是否完整配对、配置是否可被当前评测链路解析、题面样例是否兼容 Hydro，并输出逐题预览和将要发生的写入。
5. 机械细节由 Agent 按现有规则决定；只有会改变题目选择、PID 命名空间、作者归属、标签语义、训练归属或生产数据结果的真实分叉才询问用户。不得因例行导入反复 grill 或进行无收益的多轮设计。
6. 任何生产写入、部署或服务切换前，都必须展示准确命令和写入范围并取得用户明确批准。批准后先按部署规范备份，再执行导入；不得把 dry-run 或本地成功等同于已经上线。
7. 导入后逐题核验题面与图片、作者与编辑权限、PID、来源与标签、赛时通过数据、测试文件、显式测试用例配置、评测可用性和训练挂载。部分成功必须明确报错并保留可恢复的执行清单，禁止静默跳过失败项。
8. 流程中断或开启新会话后，必须先读取本地执行清单并只读核对实际生产状态，再从最后一个已验证节点继续，不能仅凭旧会话描述猜测完成度。
9. 生产环境中的既有编程题及其比赛、考试引用属于受保护数据。除非用户明确指定，批量导入不得覆盖、重编号、迁移或修改这些题目。
10. 历史赛事回填只能复用 manifest 指定的精确训练章节，并对章节 ID、标题、绝对位置和待替换成员做 CAS；不得把旧赛事插到训练最前面，也不得清空未在 manifest 中逐项声明的章节成员。

schema v2 可显式声明 `training: null`，表示仅入题库；预检不查询训练，apply 不创建章节或设置挂载，verify 返回 `training: null`。省略 `training`、schema v1 使用 null，或续跑草稿带有待挂训练时必须拒绝；已有训练对象继续使用原有锚点、章节 CAS 与审计规则。 导入配置接受顶层 `cases` 或 `subtasks[].cases`，两者互斥；展平后的输入输出对必须与 manifest 完全一致，分值由配置哈希绑定。


## 文档签署协议

- 知情书复用 `collect.requests/submissions/files`，以 `kind: signing` 区分普通文件收集。创建、文档与位置编辑、发布、逐人重签只允许 `PRIV_EDIT_SYSTEM`；仅显式教师协作者可查看、提醒和下载，管理员在学生链接中只做预览。
- 发布时冻结原始文档、转换后的 PDF、中文字体及标定位置；通过内容哈希与确认指纹关联，修改正文须新建活动。DOCX 在 Linux 的隔离 LibreOffice 进程中转换，禁止网络、宏和外部引用；学生填写内容仅为手写签名，学号、姓名与时间由服务端取得。
- 签署主体是花名册 `studentRecordId`；原 submission uid 保留，每个签署版本记录实际账号与身份快照。提交必须绑定当前 generation；已接受 attempt 的重放仅返回原成功，不消耗重签许可。`signing.acceptedFileIds` 与 `currentFiles` 在同一提交中形成有效归档事实；生成中断的文件不能计入进度或导出，失败或开放重签不能清除旧有效结果或扣减已完成人数。
- 签署名单使用当前同校用户组的完整花名册，未绑定学生计入分母，离组签署仍保留。学生仅可见成功状态，所有文件下载入口均须拒绝学生取得已签 PDF。
- 手机与触摸平板通过「签字」进入横向全屏画板，页面内不能直接书写；电脑使用页内大画板。两端都必须先确认笔迹并显示预览，再由用户点击「提交签署」；取消本次书写保留已确认签名，不得自动提交。
- 管理端人数统计以完整当前应签名单为准，不随搜索或筛选变化；已签且允许重签仍计已签，待归档计未签，未签中的未绑定人数读取当前账号绑定关系。筛选结果 ZIP 只包含匹配名单及其当前签署 PDF；两种全量 ZIP 保留离组归档，不能被页面筛选条件缩小范围。
- 签署管理的用户组筛选只列活动所选组，按当前花名册组归属与搜索、签署状态、绑定状态取交集，未绑定学生同样参与，多组成员仍只占一行。管理响应只下发学生在本活动范围内的组 ID；协作者只获得活动所选组的名称，不获得其它组目录。
- 登录、注册、找回密码与 OAuth 的 `collectSign` 仅允许同域签署路径，各请求或令牌独立携带；绑定只接受目标名单的准确花名册匹配，不排申请队列，不改变普通绑定行为。

## 课程学情画像协议

- `course.portraits` 按 `(domainId, courseId)` 唯一保存最新画像配置与计算结果，不维护历史快照集合；写入经进程内单课串行边界与 `config.revision` CAS 完成，并发冲突返回 409。复制课程不复制画像，删除课程同步删除对应画像文档。
- 数据源默认汇总本课章节题目集引用、`courseExam` 及关联作业/考试，教师可额外勾选本域已发布且本人具备管理或统计查看权的题目集，越权、跨域或草稿源保存时 fail closed。正式代码 `record`、`contest.answers`、已结算轮次与 `setPractice`/赛后补题统一归并，不持久化源码或答案正文。最多选 64 个来源。超限时提示教师自行取消部分选择，候选来源批量读取。
- 统计严格区分已截止（`now >= endAt`）与进行中题集：`deadlineRush` 与必做参与率分母（`closedRequiredCount`）仅计已截止项，进行中题集不计缺交或压哨。全零或已截止源 ≥ 2 但参与 < 2 的样本隔离为 `warming_up`；其余有效样本经 Z-Score（常数维防 `NaN`）、SHA-256 确定性种子 K-Means++ 多重启与轮廓系数择优（8–19 人降阶、1–7 人 `individual_only`）、Jacobi 2D PCA 投影及 8 个善意原型的全局唯一最优匹配生成画像。
- 「光速通关特别奖」（`speed_burst`）仅统计 `lang !== '_'` 且代码长度 ≥ 120 字符的纯编程题在 180 秒滑窗内 ≥ 3 道不同题一发 AC，排除客观题与文本填空批量保存；展示受 `showSpeedBurstAward` 控制，学生端文案仅陈述客观事实且严禁出现定性词汇。
- `CoursePortraitNarrator` 仅接收脱敏聚合特征与匿名 `anonId`，严禁传入 `uid`、姓名、学号或用户名；超时、异常或输出不合法时自动回退 `LocalDeterministicNarrator` 并记录日志。文案优先级固定为教师按 `archetypeId` 的覆写 > 外部 Narrator > 本地确定性模板。
- 写配置、手动刷新与 CSV 导出（带 UTF-8 BOM 并中和公式）仅限 `canManageCourse(user, course, PERM_EDIT_COURSE)`；首次未落库打开仅返回只读预览不写库，已落库画像距上次计算超过 10 分钟时由教师打开自动刷新，界面不使用「快照」术语。「课堂投屏模式」严禁渲染任何学生姓名、学号、用户名、明细表、光速奖计数或编辑控件。
- 学生接口 `GET /course/:tid/portrait` 校验课程未隐藏、`courseAccessibleTo` 且已落库 `config.published === true`（否则 404），全程只读不触发重算，经 `serializeStudentPortrait` 白名单投影本人卡片与打乱顺序的匿名散点，严禁下发其他学生 `uid`、姓名、学号或明细行；课程管理者可通过 `?perspective=student` 预览。

## ClassSignin 双向同步与只读用户组阶段

- 默认关闭与密钥保护：`userbind.classsignin.mode` 默认 `'disabled'`（`disabled | shadow | enabled`），`userbind.classsignin.pushEnabled` 默认 `false`；`pullToken` 与 `pushToken` 带 `SettingModel.FLAG_SECRET` 存储且不向前端下发原文（仅返回 `hasPullToken` / `hasPushToken`），可选 `tlsSpkiSha256` 校验 HTTPS SPKI 公钥指纹。关闭时后台调度器不联网轮询，所有已有用户组、花名册与学生绑定流程保持原样。
- 学校 1 对 1 映射与三态投影：`userbind.classsignin_school_mappings` 按 `(sourceInstanceId, sourceSchoolId)` 与 `localSchoolId` 建立唯一映射；仅 `mode === 'enabled'` 且映射 `enabled === true` 的学校命中 `isSchoolSynced`。拉取的 `student` / `group` / `course` / `roster` 实体先落 `userbind.classsignin_mirrors`（同一 `courseId` 的 `course` 与 `roster` 合并去重为单个 `cohort` 组）；`shadow` 模式只生成 `shadowReport` 预览对账，不写业务表。
- 来自签到系统的只读用户组：同步组写入 `origin: 'classsignin'` 与 `sourceBinding`（含 `sourceKind: 'group' | 'cohort'`、`courseName`、`semester`）。管理端与教师端均禁止改名、归档、删除、增删成员、修改归属或生成 `user_group` 邀请链接，并统一提供「复制为本地组」（`copyToLocal` / `copyFromSynced`）生成可编辑本地副本。
- 已同步学校名册门禁与冲突队列：开启同步的学校禁止手工新建/批量导入学生（`importStudents`、`importUsersToSchool`）、非认领绑定申请及对同步学生改学号/改姓名/删除，仍保留解绑（`unbindStudent`）与临时账号认领（`claimTempUserId`）。自动绑定遇到多候选、已占用、学号冲突或已绑定姓名不一致时写入 `userbind.classsignin_conflicts`，由管理员通过 `accept_classsignin`、`bind_uid`、`keep_unbound`、`keep_local` 或 `dismiss` 人工裁决。
- 本地组双向推送与墓碑：开启 `pushEnabled` 后，已同步学校的学校组及勾选 `syncToClassSignin: true` 的教师组按 `syncRevision` / `lastSyncedRevision` / `lastSyncStatus` / `lastSyncSkippedLocalCount` 异步推送（跳过无 `sourceBinding` 的本地学生并记录跳过人数），删除曾推送过的本地组写入 `userbind.classsignin_push_tombstones` 推送归档。
- 前端与路由边界：`admin_userbind_classsignin.html`（`/admin/userbind/classsignin`）注册于 `packages/ui-next/src/pages/resolver.tsx`，控制台实现在 `packages/ui-next/src/pages/userbind/classsignin-panel.tsx`（保持 `userbind/index.tsx` 既有 9 个 `<ModuleWorkspace>` 契约不变）；`userbind/index.tsx` 与 `userbind/teacher-groups.tsx` 对同步相关可选字段做严格 `unknown` 收窄并按开关渲染，同步关闭或缺字段时 100% 保留原有界面与全部既有单测/设计门禁。

## 安全边界、UI-Next 单轨与 Vigil 历史行为

- **权威域与安全边界**：HTTP、API、OAuth、WebAuthn 与题目文件上传等请求统一以上下文 `domain._id` 为权威域；跨站请求或通过显式参数越权篡改 `domainId` 的一律 fail closed 拒绝。
- **UI-Next 单轨与静态排行榜导出**：启用 `ui-next` 时跳过 `ui-default` 的 `TemplateService`、`builder` 及 `/legacy`、`/media` 注册（仅在早退前保留 `/manage/config/schema.json` 与 `/markdown`），`/wiki/help`、`/wiki/about`、`/set_theme` 由 `hydrooj` 接管；`/contest/:tid/scoreboard/html` 直接返回纯自包含静态 HTML 表格（不走 SPA 壳、不注入用户态）；`/client-required-notice` 仅展示客户端登录与联系监考员的纯文本指引，不再提供 `/userbind` 跳转按钮。
- **Rating 与比赛规则约束**：基于 `setConfig`（`rule: 'contest'`）的新版题目集禁止开启 `rated`；系统仅允许旧版单域个人赛参与 Rating 重算与榜内统计，且严格按 `domainId` 隔离。
- **托管题审核发布原子性**：`ProblemReviewPage` 合并为单表单与单次「确认并发布」提交；`postManagedPublish` 支持可选 `knowledgeNodeIds` 在同次发布 CAS 内原子更新知识导图节点，与 `postManagedReview` 均支持安全同域 `problem_review` `returnTo` 回跳以保留筛选与页码。
- **Vigil 0.8.5 时期的处理与路由下线** 由本轮统一升级取代旧包兼容目标。既有记录与路由行为继续保留。截屏按 `payload.event_id`/`command_id`/`captured_at` 关联并返回真实 `screenshot_id`；锁屏态拒发单发 `critical`（409）并在群发中跳过（`target_screen_locked`）；`show_message` 的 `pending` 状态提示已送达待确认；`client_event.severity` 统一规范映射；`/api/health` 加 1–2s DB ping 缓存并保持离线 Win10 校时兼容。已永久下线独立 Dashboard 废弃路由（`POST /api/clients/{client_id}/commands`、`POST /api/retention/cleanup`、`contest_ws`）及 P1.12 独立网络锁 MVP 5 路由（保留 `/network-lock/preflight` 与内部锁函数）。

## 标程与一键自检协议

- **支持题型与唯一标程事实源**：`inspectProblemSelfCheckSupport`（`packages/hydrooj/src/lib/problem-self-check.ts`）仅支持非引用普通编程题（`solutionSource: 'reference_solution'`）、函数题与编译模式程序填空题（`solutionSource: 'structured_template'`）；显式拒绝引用题、客观题、主观题、文本或未配置编译模式的程序填空题、提交答案题、远端评测题及交互/通信题。普通编程题的私有标程存 `ProblemDoc.referenceSolution`（`lang`/`code`/`updatedAt`/`updatedBy`），并支持经 `load_from_testdata` 从单层测试数据代码文件载入（拒绝路径穿越、`config.y(a)ml`、二进制及超 `limit.codelength` 文件）。函数题与编译模式程序填空题以 `config.template` 为唯一源码事实源，运行自检须先满足 `codeEvaluationStatus === 'ready'`，严禁单独写入 `referenceSolution` 造成双份源码漂移。样例解析对 `statementFormat === 'structured-v1'` 读取 `programmingStatement.examples.items`（`examples.state === 'present'`），其余题面共用 `@hydrooj/common` 的 `extractSamples`（`packages/common/samples.ts`）。
- **私有字段防泄漏与读写边界**：`PROBLEM_SELF_CHECK_PRIVATE_FIELDS`（`referenceSolution`、`authorSelfCheck`）严禁进入 `PROJECTION_PUBLIC`、`PROJECTION_LIST`、`PROJECTION_CONTEST_*`、`PROJECTION_MANAGED_EDITOR`、`PROJECTION_MANAGED_BANK`；`ProblemModel.get`/`getMulti`/`list`/`getList`/`getViewableAuthorized`/`getListViewableAuthorized`/`getMaintainableAuthorized`/`getCapabilityAuthorized` 一律经 `stripSelfCheckFieldsFromProjection` 与 `stripSelfCheckFields` 剥离，详情页与自检页回传的 `pdoc` 同样显式删除两字段。唯一授权读入口为线性化校验的 `ProblemModel.getSelfCheckAuthorized`（`readStableSelfCheckProblem`）；比赛上下文（`this.tdoc`）访问自检路由直接抛 `ContestNotEndedError`。`ProblemModel.edit`/`editWithClaim`/`push`/`pull`/`inc` 及 `commitProblemAclGuardedUpdate`/`commitProblemWriteClaimUpdate` 一律拒绝修改两字段，只能通过 `/p/:pid/self-check` 专用操作与按 `authorSelfCheck.runId` 条件落库的对账写入。
- **权限隔离（`data` / `reference` / `view_data` / `manager`）**：`canViewProblemSelfCheck` 与 `canRunProblemSelfCheck`（`packages/hydrooj/src/model/problem-access.ts`）授予 `canEditProblemData` / `canEditProblemReferenceSolution` / `canViewProblemData`（含默认 `verifier` permit）及审阅隐藏托管题的 namespace `manager`（`publish === 'manager'`），显式排除纯 `viewer`、`statement_editor`、`tag_contributor`、`problem.shareGrants` 受赠者及学生。`canEditProblemReferenceSolution` 限定为非引用普通编程题且具备 `edit_reference`（或 `maintain`/owner/admin），严禁授予纯 `view_data`（`verifier`）与无写权的 namespace `manager`；只读运行者仅可查看并运行已保存标程（携带修改后的 `lang`/`code` 时 fail closed 抛 `ForbiddenError`），无权调用 `save_reference_solution` 或 `load_from_testdata`（后者须同时具备 `edit_reference && view_data`）。`problemAuthoringCapabilities` 统一导出 `canViewSelfCheck`、`canEditReferenceSolution`、`canRunSelfCheck`（新建页固定全 `false`）。
- **生命周期与首次提交锁豁免**：测试点自检创建 `type: 'verify'`（`RecordModel.RECORD_VERIFY`），样例自检创建 `type: 'pretest'`（`RecordModel.RECORD_PRETEST`）；`RecordModel.addInsideTeamBoundary` 对 `generate`/`pretest`/`verify` 调用 `claimStructureLockForSubmission` 时均传 `lockStructure = false`，自检豁免触发 `structureLockedAt`（`first_submission`）。`verify` 拒绝绑定任何比赛/训练上下文或 VP，与 `pretest` 共同排除出个人提交/通过统计、`problemStat`、活动排行、整题重测、hack 重测与普通提交列表；`RecordDetailHandler` 经 `assertVerifyRecordVisible` 限制 `verify` 记录仅本人或 `PRIV_EDIT_SYSTEM` 在非 `practice` 模式查看。标程与自检快照写入不推进 `structureRevision` 也不受 `structureLockedAt` 阻断；触发自检仍受 `add_record` 限频约束。
- **双通道执行与样例比对口径**：路由固定为 `GET/POST /p/:pid/self-check`（`operation` 仅限 `save_reference_solution`、`load_from_testdata`、`run_self_check`）与只读 `GET /p/:pid/self-check/status`（POST 返回 `MethodNotAllowedError`）。`run_self_check` 支持 `scope: 'all' | 'testdata' | 'samples'`：具备标程写权限且传入 `lang`/`code` 时先校验可用通道与输入再保存 `referenceSolution`；单通道运行时若另一通道对应指纹未变则保留其历史快照，否则置 `skipped`/`missing`/`no_samples`；测试点通道使用 `verify`（`missing | skipped | running | passed | failed`，仅 `STATUS_ACCEPTED` 为 `passed`），样例通道将输入经 `normalizePretestInput` 规范化后走 `pretest`（普通编程题优先 `langsConfig[lang]?.pretest || lang`，状态为 `no_samples | skipped | running | passed | failed | manual_review`），并在读取与轮询时批量异步对账。样例输出先用 `extractPretestActualOutput` 去除 `hydrojudge` 末尾单个 `\n` 拼接符：非 `STATUS_ACCEPTED` 判 `failed`；`default` 忽略行尾空白与末尾空行，`strict` 仅归一化 LF 并去至多一个尾换行，`custom`（自定义 `checker` 文件或非 `default`/`strict` 的 `checker_type`）在运行通过后标 `manual_review`（逐条 `manualReview: true`）提示人工核对而不误判失败。
- **4 因子 SHA-256 指纹与 `staleReasons`**：`computeSelfCheckFingerprints` 对 `canonicalJson` 计算 4 项独立 SHA-256 并随 `authorSelfCheck` 持久化：`solution`（`标程`：编程题 `lang`+归一化 `code`，结构化题 `lang`/`langs`/`sourceHash`+排序 region 范围）、`testdata`（`测试数据`：排除 `config.y(a)ml` 的数据文件 `name/size/etag` 与 `cases`/`subtasks` 映射及额外文件配置）、`samples`（`样例`：排序归一化样例输入输出对）与 `limits`（`时空限制与判题器`：题型/模式、全局及点/组时空限制、倍率、`checker_type`/`num_processes` 与 `checker`/`interactor`/`validator`/`manager` 引用及文件元信息）。读取时实时比对生成 `staleReasons`，非 `running` 且存在差异时将投影总状态（`not_run | running | passed | failed | stale | incomplete`）动态置为 `stale`；仅改题面正文、标题或标签不触发过期。
- **非阻断软状态与 UI-Next 接入**：自检状态仅作质量信号，绝不阻断保存、托管题审核发布（`postManagedPublish`）、退回（`postManagedReview`）或容器选入。`problem_self_check.html` 注册于 `packages/ui-next/src/pages/resolver.tsx` 并由 `packages/ui-next/src/pages/problem-self-check.tsx` 承载，`running` 态每 `1500ms` 轮询 `/p/:pid/self-check/status` 并在切题/卸载时通过 `AbortController` 清理。`ProblemEditorWorkspace`（`packages/ui-next/src/components/problem-editor-workspace.tsx`）在 `edit`/`config`/`files` 页统一提供「标程与自检」页签与紧凑 `ProblemSelfCheckBadge`；结构化代码编辑器（`packages/ui-next/src/pages/structured-code-editors.tsx`）在编译模式且非新建时于顶栏提供徽章与入口；审核队列（`packages/ui-next/src/pages/problem-review.tsx`）批量加载 `selfCheckSummaryByDocId` 展示状态、内联 `staleReasons` 与快捷链接，前端载荷统一经 `packages/ui-next/src/lib/problem-self-check.ts` 对 `unknown` 严格收窄。

## 旧版本 Chrome（86+）适配协议

- **零新依赖双轨构建与 JS 目标**：`bun.lock` 与 `packages/ui-next/package.json` 零新增依赖；`packages/ui-next/vite.config.ts` 固定 `build.target: 'chrome86'`，保持现代 `build.cssTarget` 基线（`chrome111`/`edge111`/`firefox114`/`safari16.4`/`ios16.4`）不污染现代 CSS。构建插件 `legacy-css-emit`（`closeBundle`）遍历 `outDir/assets` 下每个非 `.legacy.css` 的 `.css`，调用 `packages/ui-next/legacy-css.mjs`（经 `createRequire` 复用 `vite` 依赖树内置的 `postcss` 与 `lightningcss`）生成同名伴生 `.legacy.css`（`legacyCssFilename` 幂等且保留 query/hash）：PostCSS 阶段按 CSS Cascade Level 5 顺序展平 `@layer`（保留外层 `@media`/`@supports`/`@container` 等条件包装）、展开 `:where()`/`:is()` 与多参 `:not(a, b)`（隔离 `:popover-open`/`:open`/`:modal`/`:user-valid`/`:user-invalid`/`:focus-visible`/`:has(` 防规则整条失效）、将 `inset` / `inset|padding|margin|border-inline|block*` / 逻辑圆角 / `inline|block-size` 展开为 LTR 物理属性、将独立 `translate`/`rotate`/`scale` 合并降级为 `transform` 并归一化 `--tw-scale-[xyz]` 百分比、为 `dvh`/`svh`/`lvh` 补前置 `vh` 兜底（自定义属性内直接替换防 Chrome 86–107 IACVT）；随后由 `lightningcss`（`chrome: 86 << 16`, `minify: true`）将 `oklch()`/`oklab()` 转为 sRGB 并降级 `@media` 区间语法（保留 Chrome 85+ 可用的 `@property`，若嵌套展开再产出 `:is()`/`:where()` 则补一次选择器展开）。`packages/ui-next/release.cjs` 原生校验并预压缩 `assets/*.legacy.css` 为 `.br`/`.gz` 纳入 `artifactSha256`；`build/prepare.js` 将 `packages/ui-next/browser-compat.ts` 纳入 `UINextConfig`/`CheckConfig`/`UINextPackageConfig`。
- **三档 UA 分流、特性自救与回滚兜底**：`packages/ui-next/browser-compat.ts` 的 `classifyBrowserTier` 按 UA 分三档：`unsupported`（IE/`Trident/`、Legacy EdgeHTML `Edge/12..18`、Chromium/Chrome/HeadlessChrome/`Edg*`/`CriOS` `< 86`）、`legacy`（Chromium/Chrome/`Edg*`/`CriOS` `86..110`、Firefox/FxiOS `< 113`、Safari/iOS WebKit `< 16.4`）、`modern`（Chrome/Edg `>= 111` 含机房客户端 `QtWebEngine` Chrome 118、Firefox `>= 113`、Safari `>= 16.4`、爬虫/监控探针及空 UA，保证 `krypton-ops verify/status` 保持现代入口校验）。`packages/ui-next/index.ts` 的 `renderApp` 响应头附加 `Vary: User-Agent`，向 `window.__KRYPTON_BOOTSTRAP__` 写入清洗后的 `browserCompat`（`{ tier, win7DownloadUrl, win10DownloadUrl }`）；`resolveManifestAssets` 按 `${commit}:${artifactSha256}:${tier}`（本地模式按 `tier`）缓存，并先以磁盘 `existsSync` 检查伴生 `.legacy.css`：存在时 `tier !== 'modern'` 直出 `.legacy.css`，`modern` 保留现代 `.css` 并附 `data-krypton-legacy-href`，同时在 `<!--KRYPTON_HEAD-->` 注入纯 ES5 的 `buildLegacyCssRescueScript`（`window.__KRYPTON_LEGACY_CSS__`），在首屏前探测 `CSS.supports('color', 'oklch(0 0 0)')` 与 `CSSLayerBlockRule` 对抗国产壳伪装 UA，并用带单次 `onerror` 原链回退与防循环标记的 `MutationObserver` 将 `assetPrefix` 下懒加载 Vite `.css` 改写为 `.legacy.css`。回滚至不含 `.legacy.css` 的历史制品时，`hasSiblingLegacyCss` 返回 `null`，不输出 `.legacy.css` 也不注入自救脚本，杜绝 404。
- **离线浏览器配置与防 XSS / 防死链横幅**：`packages/hydrooj/src/model/setting.ts` 在 `setting_server` 注册 `ui.legacyBrowserDownloadUrlWin7` 与 `ui.legacyBrowserDownloadUrlWin10`（默认 `''`，`'text'`）；`sanitizeLegacyDownloadUrl` 仅允许不含空白/控制字符/引号尖括号/`..`/`//` 的单斜杠相对路径，或无内嵌凭据且具备合法主机名的 `http://`/`https://` URL，拒绝 `javascript:`、`data:`、`vbscript:`、`//` 等协议防 XSS，非法值返回 `''`。`buildUnsupportedBrowserBannerHtml` 注入 `packages/ui-next/index.html` 的 `<!--KRYPTON_BODY_TOP-->`：`unsupported` 档静态输出零依赖内联样式提示横幅与「忽略继续访问」按钮；其余档位仅注入极简 ES5 脚本，仅在运行期缺失 `script.noModule` 或 `BigInt` 时插条。下载按钮严格仅在清洗后 URL 非空时渲染，杜绝死链。
- **运行时垫片与 HTTP 剪贴板降级**：`packages/ui-next/src/lib/legacy-polyfills.ts`（零依赖、零 `any`）作为 `packages/ui-next/src/main.tsx` 第一行引入，按需挂载缺失 API：`Object.hasOwn`（93+）、`Array`/`String` 及 9 类 `TypedArray`（`Int8`–`Float64`）的 `.at()`（92+）、`Array.prototype.findLast`/`findLastIndex`（97+）、`Element`/`Document`/`DocumentFragment` 的 `replaceChildren`（86 边界）、支持循环引用/集合/二进制视图/`Error` 类型保留及 `DataCloneError` 的 `structuredClone`（98+），以及支持 `reason` 透传（兼容 Chrome < 99 无原生 `signal.reason`）与监听清理的 `AbortSignal.any`（116+）与 `AbortSignal.timeout`（103+）。`packages/ui-next/src/lib/clipboard.ts` 的 `copyTextToClipboard` 统一承接 9 处业务复制入口（`admin-accounts`、`authtoken`、`exam-event/run-step`、`messages/panel`、`teach/practice-problems-view`、`user`、`userbind`、`sample-blocks`、`records`），在非显式非安全上下文优先使用 `navigator.clipboard.writeText`，校园 HTTP（`window.isSecureContext === false`）或现代 API 不可用/拒权时自动降级为只读隐藏 `<textarea>` + `document.execCommand('copy')` 并清理节点与恢复焦点。
- **电子签拦截与样式 / 设计门禁双契约**：`packages/ui-next/src/pages/collect/signing.tsx` 因 `pdfjs-dist` worker 限制，通过 `isUnsupportedSigningBrowser`（Chrome/Chromium/`Edg*`/`Edge`/`CriOS` `< 94` 及 IE/Trident）与运行期 `isPdfWorkerCompatError` 优雅拦截：禁用签署并展示 `<Alert>` 引导升级（需 Chrome 94+），附「下载原始 PDF」及经非空校验的 `bootstrap.browserCompat` Win10/Win11 与 Win7 离线浏览器下载入口。`packages/ui-next/src/pages/problem-sets/set-row.tsx` 彻底移除 Chrome 117+ `subgrid` 改用常规嵌套 Grid + `md:contents`；`tokens.css` 保持 OKLCH 不退化，且全部兼容补丁均同步保过 `test/design/{tokens,styles-contract,polish/p09}.spec.ts` 与 `scripts/design-gate.mjs`：`src/styles.css`（`--scroll-thumb`/`.skeleton`）与 `src/components/layout/auth-shell.css`（`.auth-brand`）先写静态 token 兜底再用 `@supports (color: color-mix(...))` 覆写；`src/pages/teach/paper-print.tsx` 打印样式先声明 18 项 sRGB hex 兜底再用 `@supports (color: oklch(0 0 0))` 覆写；`src/pages/user.tsx` 热力图保留 `color-mix(in oklch, ...)` 主路径并在 `!CSS.supports` 时切明暗 4 档静态 sRGB 兜底；`src/components/krypton-ide.tsx` 与 `src/components/structured-region-author-editor.tsx` 同样按运行期 `CSS.supports` 为 CodeMirror 主题 `color-mix()` 提供静态兜底（必要 sRGB 回退均标注 `ds-allow DS003`）。回归测试固定在 `packages/ui-next/test/legacy-chrome-compat.spec.ts` 与 `packages/ui-next/test/legacy-runtime-compat.spec.tsx`。
- **组合发布与热发布边界**：本次改动触及 `packages/ui-next/{vite.config.ts,legacy-css.mjs,browser-compat.ts,index.ts,index.html}`、`packages/hydrooj/src/model/setting.ts` 与 `build/prepare.js`，超出 `ops/krypton-ops.mjs` 纯前端热发布白名单（仅限 `packages/ui-next/{src,test,public/next}/`），首次上线必须按 `docs/KRYPTON-OPS-RUNBOOK.md` §4.4 走组合发布（无 `bun.lock` 变动，无需 §4.2 离线依赖重建；需初始化独立 `ui_root` 并重启 `hydrooj` 加载新渲染器与系统设置项）。首次组合发布落地后，后续仅改 `packages/ui-next/src/` 或 `test/` 的迭代仍继续沿用 §4.3 零重启纯前端热发布，并自动产出与预压缩双轨 CSS。

## 考中作答控制、Vigil 联动、追加题目与工作台协议

- **本场作答管理独立授权与共用操作面板**：`manage_exam_answers` 是独立于 `operate_runtime` 的单场原子能力，仅允许在「学生与权限 / 本场考生名单」（`GET /teach/:type/:id/exam-roster`）与 Vigil 监考学生详情抽屉中打开共用组件 `StudentAnswerControlPanel` 执行暂停、恢复、原子恢复并延时、追加或调减截止（调减须精确保留秒/毫秒并经二次确认，不早于原截止 `D0` 且晚于当前时间）、超时恢复及撤销主动交卷（强制交卷 `admin_force_hand_in` 不可撤销/恢复）。仅具 `view_set + manage_exam_answers` 者只可见本场脱敏名单（优先级：已发布排座 > 指定组 > 实际入场，按 UID 去重并追加名单外实际入场者，真实入场仅在学生实际进入作答/候考入口记录），严禁下发成绩、代码、速通分析或参与范围编辑表单。Vigil 入口提交必须携带并核对 `expectedSessionId`，两入口按 `controlVersion` 单调更新并区分「OJ 已生效」「监考同步等待/失败」「客户端未确认」。
- **轮次时钟、正式受理、15 秒失联只读与 30 秒自动保存**：`contest.examControls`、`contest.examControlOps`、`contest.examFeedbackFacts` 与 `packages/common/exam-control.ts` 为唯一作答控制事实源（锁序严格 `withContestEditBoundary -> withContestTeamBoundary -> withSetParticipantBoundary`，严禁持锁调用 Vigil HTTP）。所有关闭路径持久化显式 `closeReason`（`student_hand_in | timeout | admin_force_hand_in | legacy_unknown`），恢复仅作用于最近开卷轮次，且只要本轮或全场曾开放新增反馈/自由补题/答案即不可逆锁存阻断恢复；已受理提交继续评测回写，未受理旧 `expectedControlVersion` 写请求即使恢复后仍拒收。普通网页与 `exam-mode`（含 `problem-detail`/`problem-submit`）每页仅维护唯一轻量轮询器请求 `GET /:prefix/:tid/round/control-status`（`Cache-Control: no-store`，不含题面与答案）：仅以 HTTP 200 OJ 确认为准，连续 15 秒未确认切只读并保留本地草稿（健康视频流或本机时钟不计确认，仅视频断流不切只读）；候考暂停与 `networkWait.obscurePaper` 在前后端双侧隐藏题面并阻断自动开卷；启用结束前自动保存时按最新 `effectiveDeadlineAt` 在 `D-30s` 执行一次，暂停跳过且在最后 30 秒恢复则补做一次，恢复同时延至新窗口则重排不补做，暂停至截止不补交。
- **个人解封、单机网络锁 `network.policy.window@1` 与换机/备用机**：`client_required` 场次按每名学生单独计算普通浏览器解封时刻 `max(T, D) + B` 并按 `(domainId, uid)` 精确失效封锁缓存（带代际防并发旧读回填，互不影响同场其他学生或并发场次）。Vigil Server 与 Client 保持既有 `network.policy@1/apply` 不可变窗口与全场不可变 `targetRef` 清单，新增独立版本化带签名能力 `network.policy.window@1`（`adjust_network_policy_window` / `release_network_policy_window`）支持单机原地延长/调减/按租约回落并受 `max(baseHardEndAt, *otherActiveLeases)` 保护；缺少该能力的旧客户端明确回报 `capability_not_supported` 且不影响原全场锁路径。单机状态机严格区分 `not_sent | sent | unknown | failed | applied | awaiting_release | released | capability_not_supported`，`clientConfirmed: true` 仅在匹配 `desiredWindowRevision` 的实时终端状态确认后成立（在线遥测优先于历史回执）。换机审批与激活入场双阶段核验同校、有效登记与有效座位绑定（`exam.endpointSeatBindings`），合格名单外备用机单独下发策略不扩大全场目标；新机确认前保持 `switch_machine_lock_pending` 遮蔽且不补时，离线旧机标 `awaiting_release` 不阻塞新机并在重连补发释放前复核当前占用。
- **机房活动开卷边界、考中追加固定题与正式补答**：仅关联未归档本域 `type:'krypton'` 机房考试活动的已发布配置化题集开放考中追加（纯课程结业考试维持原规则）；尚无人正式开卷可按原规则增删，首份开卷后仅允许通过 `contest.midExamAppendBatches` 以稳定 `batchId` 幂等全场追加固定题（支持崩溃窗口 A/B 恢复与 `persistVisibility`）或既有错题剔除，禁止删除/替换/重排或重抽已有随机池与旧配额卷。主动交卷（`closeReason === 'student_hand_in'`）、未锁分且未过有效截止的轮次在追加后进入仅补答新增题状态（强制交卷 `admin_force_hand_in`、未重开超时与 `legacy_unknown` 严禁开放补答）：锁定原题在前端与服务端对单题/混合保存、代码提交、自测及 30 秒自动保存全部原子拒绝 `exam_control_original_problem_locked`；补答交回仅清空本次 `supplementPids` 且保留原 `roundNo`、关闭时间与补考次数；计分、重算、导出、榜单、概况通过率（经 `appendedBatchOrder` 透传）与自由补题均按各轮实际发卷与补答事实保持一致。
- **任务指定建组、赛后设置与概况下钻**（原未部署 `krypton.virtualAttributions` 已由「知识导图 schema 约束」中的真实不可登录虚拟账号取代）：任务支持 `assignMode: 'self_or_admin' | 'admin_only'`、多源去重预检与限 `PRIV_EDIT_SYSTEM` 的本次名单一次性建组（`tasks.assignGroupOps` + 确定性 `plannedGroupId` 幂等重放与外部改组保护，后续与任务解耦）。新建作业/考试/比赛客观题默认 `after_deadline` 反馈，复制继承原值；普通网页 `postExamBufferMinutes` 与客户端 `clientLoginBlockAfterMinutes` 统一在「截止与赛后」面板维护并无损往返旧三态开关，全场开放条件与已开放事实由 `resolveContestAfterDeadlineState` 与 `contest.examFeedbackFacts` 统一收敛。概况页按固定题区/抽题池汇总并逐题分页（加权总题次，零尝试示「—」），点击逐题人数下钻名单与 `problemStatsFor` 共用 `problemParticipantsFor` 且严格要求同时具备 `canViewGrades && canViewRoster`。

