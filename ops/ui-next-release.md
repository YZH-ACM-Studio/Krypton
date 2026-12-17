# UINext 无重启发布

人工和 Agent 使用 `node ops/krypton-ops.mjs`。`status` 输出后端基线、当前与上一个前端 SHA、制品 SHA-256、切换和核验时间，以及站点实际返回的 SHA。发布脚本写入 `active.json`，每个制品自带 `release.json`。发布过程无需手写版本记录。

## OJ 上的入口

从具有团队 SSH 权限的终端运行 `ssh oj krypton-ops status`。目标机的 `/etc/krypton-ui-release.conf` 提供生产入口、版本目录和 Nix Node 的路径，仅含非敏感配置。以下命令在 OJ 上执行，`ui_sha` 为已审查的 40 位 Git 提交。

```sh
sudo krypton-ops build "$ui_sha"
sudo krypton-ops stage --artifact "/var/lib/krypton-build/artifacts/$ui_sha"
sudo krypton-ops publish --release "$ui_sha"
krypton-ops status
# 需要回退时
sudo krypton-ops rollback

# 需要重启 OJ 或做大升级时（先切临时维护页再停服，完成后关闭）
sudo krypton-ops maintenance on --reason "OJ 升级维护"
# ... 停止并升级 hydrooj ...
sudo krypton-ops maintenance off
krypton-ops maintenance status
```

源码保存在 OJ 的 `/var/lib/krypton-build/source.git`。后续提交可通过团队仓库生成 Git bundle，复制到 OJ 后，由维护者执行 `sudo git -C /var/lib/krypton-build/source.git fetch /path/to/update.bundle refs/heads/krypton:refs/heads/krypton` 并核对目标提交。构建在专用非登录账号、独立网络和临时目录中运行，从锁文件 SHA-256 对应的只读 Linux 依赖副本准备 checkout。更改锁文件时，先在团队管理的联网 Linux x86_64 环境准备相应的 Bun 依赖，核对工具链、工作区链接及锁文件后再导入。正式应用账号和构建账号各自使用自己的目录。

## 首次接入

1. 在获准且无人作答的维护窗口部署带版本化路由的后端。使用团队维护账号和既有锁文件，在 OJ 的独立构建 checkout 安装依赖并执行构建。Bun 使用仓库声明的版本，发布命令使用 Node.js 22 或更新版本。
2. 用计划部署的完整后端提交作为 `backend_sha`。在该提交的 checkout 运行 `build`，然后在目标主机运行 `stage` 和 `init --release "$backend_sha"`。`ui_root` 是独立于源码的绝对路径，Hydro 账号有读权限，发布账号有写权限。`ui_artifact` 是位于 checkout 外的新目录。
3. 为 Hydro 设置 `KRYPTON_UI_RELEASE_DIR`，值与 `ui_root` 相同。若需 Caddy 预压缩直出 `/next/releases/` 静态资产，同时将 `/data/krypton-ui/current` 符号链接指向当前 `ui_root`（`ln -sfn "$ui_root" /data/krypton-ui/current`）；`build` 会为可压缩资源生成 `.br`/`.gz` 并纳入 `release.json` 校验，后续纯前端 `publish`/`rollback` 无需重载 Caddy。保留原有 `/next/` 文件并按既有后端部署流程重启一次。Hydro 接管 `/next/releases/` 兜底路由。用站点根地址 `ui_origin` 执行 `verify` 和 `status`，确认首页和入口脚本均返回这次部署的 SHA。

后续组合发布在维护窗口为新后端 SHA 准备独立的 `ui_root`，按相同步骤初始化并随服务切换。组合回滚同时恢复后端及原 `ui_root`。

## 日常发布与回滚

先在目标主机查 `status`，取 `backendCommit` 作为 `backend_sha`。在支持该基线的干净 build checkout 切到目标提交并构建。`build` 只接受 `packages/ui-next/` 下 `src/`、`test/` 和旧 `public/next/` 产物与基线的差异。其余变更走后端或组合发布。

```sh
# 构建 checkout
node ops/krypton-ops.mjs build --base "$backend_sha" --out "$ui_artifact"

# OJ 发布入口，ui_sha 取自 build 输出的 commit
node ops/krypton-ops.mjs stage --root "$ui_root" --artifact "$ui_artifact"
node ops/krypton-ops.mjs publish --root "$ui_root" --origin "$ui_origin" --release "$ui_sha"
node ops/krypton-ops.mjs status --root "$ui_root" --origin "$ui_origin"

# 需要恢复上一已验证版时
node ops/krypton-ops.mjs rollback --root "$ui_root" --origin "$ui_origin"
```

构建和发布可在同一台 OJ 主机执行。构建用独立 checkout 和输出目录，使用团队可用的依赖缓存。暂存校验入口、懒加载依赖、PDF 资源及制品摘要。发布原子更新指针，核对首页实际脚本和响应头，失败时恢复旧指针并记录原因。

作答页面在原标签内继续使用原版资源。已进入限时题集的会话在同一题集内整页导航时沿用原版，固定期限跟随题集结束时间。切换期间开始作答的会话先使用上一已验证版。回滚之后两代资源仍可读。首批保留全部已暂存版本。

`status` 退出码为零表示当前指针经过核验，且站点返回同一版本。`verifiedAt` 为空表示切换尚未确认。遇到命令中断，先查 `status`，再以 `verify` 核验当前版或用 `rollback` 恢复上一版。`.writer` 是发布写锁。只在确认上一个发布进程已退出后清理残留锁目录，再重试核验或回滚。
