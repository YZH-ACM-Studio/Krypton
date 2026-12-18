# PROCTOR_DEPLOYMENT.md — 反作弊监考增强 部署 runbook

> Companion to [`CLIENT_PROCTOR_MONITORING_DESIGN.md`](../CLIENT_PROCTOR_MONITORING_DESIGN.md). Follow this runbook **after** code is built and verified; refer to
> `CLAUDE.md` for the general OJ deployment patterns.

## 0. 前置检查

监看、审批和录像更新涉及 OJ、Vigil Server、UINext 及媒体节点。选择空场维护窗口，记录四者原版本并确认有可读备份。使用已授权的运维账号，远端提权通过交互终端完成。

1. 先在隔离环境完成[媒体节点验收](srs/README.md)，包括 Linux 二进制、systemd、满载停服、纯监看和两种录像。为组合发布准备匹配的 OJ 和 UINext 制品。
2. 正常结束全部推流，核对文件和回调。先停 SRS，确认进程成功退出，再停 Vigil。任何停止或封装失败均中止切换并保留现场。
3. 部署 OJ 和 Vigil Server，确认临时用户接口识别 `approvalId`、SQLite 已创建 `DvrPublish`。启动已验收的 SRS，检查推流和封装回调，再开放配套 UINext。已打开的监考页刷新后再操作。
4. 用测试考试验证同机换人后旧窗口关闭、审批列表按场次隔离、同一申请重试不重复建号。纯监看不得生成 DVR 文件，手动录制和全程录制需能回放。关闭录制后确认最后一个已封装片段仍归原考生。


- [ ] 涉及客户端变更时，Windows CI 通过
- [ ] `packages/hydrooj/src/{interface.ts,handler/contest.ts,handler/vigil-integration.ts,service/vigil-bridge.ts}` 修改已通过 OJ build
- [ ] `packages/krypton-vigilguard/{index.ts,src/migration.ts}` 修改已通过 build
- [ ] `packages/ui-next/src/pages/{contest-manage.tsx,vigil/*}` 构建通过
- [ ] Vigil server (`ecosystems/KryptonVigilSystem/Server`) 改动通过本机 `uvicorn` 启动检查
- [ ] 涉及客户端打包时，已构建 vendor ffmpeg（按 `Client/deploy/ffmpeg-build.md`）
- [ ] **生产 mongo 与 sqlite 已备份**（按 CLAUDE.md §3 坑 11 模板）

## 1. 媒体节点

使用 [SRS 6.0.184 固定源码、补丁及部署流程](srs/README.md)，核对各节点的构建清单为 `krypton-dvr-shutdown-v2`。普通发行版和旧补丁会为 `live-nodvr` 写入录像。仅更新 [krypton.conf](srs/krypton.conf) 无法解决此问题。

在节点本机验证 SRS API 及服务状态。

```sh
curl -fsS http://127.0.0.1:1985/api/v1/summaries
systemctl status srs --no-pager
```

## 2. Vigil Server 更新

参考 CLAUDE.md §4.5 Vigil server 代码同步：

```bash
rsync -a --delete --exclude='.git' --exclude='.venv' --exclude='__pycache__' --exclude='data' --exclude='.env' \
  /Users/motricseven/Krypton/ecosystems/KryptonVigilSystem/Server/ \
  oj-vigil:/tmp/vigil-stage/

ssh -t oj-vigil 'set -e
  sudo -v
  sudo rsync -a --delete --exclude=.git --exclude=.venv --exclude=data --exclude=.env \
    /tmp/vigil-stage/ /opt/krypton-vigil/
  sudo systemctl restart krypton-vigil
'
ssh -t oj-vigil 'sudo tail -100 /var/log/krypton-vigil.log'
```

启动日志应该包含：

- `init_db()` 完成
- `start_heartbeat_watcher()` 启动
- 没有 SQLAlchemy ALTER 失败

## 3. Caddy reverse-proxy（vigil-hls + vigil-flv）

`ops/caddy/Caddyfile` 是与生产 `/root/.hydro/Caddyfile` 同步的**全量**配置（vigil-hls
HLS 反代 + vigil-flv 低延迟 HTTP-FLV 反代到 SRS:8080，ObjectId-trust，无 forward_auth）。
同步整文件 → `caddy validate` → install → 热 reload：

```bash
cat ops/caddy/Caddyfile | ssh oj 'cat > /tmp/Caddyfile.new'
ssh -t oj 'set -e
  sudo -v
  sudo cp /root/.hydro/Caddyfile /data/backup/Caddyfile.$(date +%s).bak
  sudo /root/.nix-profile/bin/caddy validate --config /tmp/Caddyfile.new --adapter caddyfile \
    && sudo install -m 644 /tmp/Caddyfile.new /root/.hydro/Caddyfile \
    && sudo /root/.nix-profile/bin/caddy reload --config /root/.hydro/Caddyfile --adapter caddyfile
'
```

> 同步生产→仓库（反向）：`ssh oj 'sudo cat /root/.hydro/Caddyfile' > ops/caddy/Caddyfile`

## 4. OJ 与 UINext

OJ 代码和前端协议变更使用[组合发布流程](ui-next-release.md)。在独立构建目录准备后端提交及对应前端制品，保留原后端和原 `ui_root`。切换后用 `krypton-ops status` 和站点实际响应核对版本。

监考接口要求所选学生的考试会话 ID。教师点手动录制时先检查 `requested`，等监看或续租响应的 `recording` 变成真再确认录制。切换后应核验媒体节点故障会撤下录制中提示。

## 5. 录像永久保留：禁止安装清理计划

`vigil-cleanup.service/.timer` 和 `vigil-transcode.service/.timer` 已删除。
旧 7 天录像清理、30 天关联会话清理及会删除原录像的夜间转码均不得恢复。
部署前核对两台主机的 systemd timers、所有用户 cron、tmpfiles 和应用定时入口；
发现旧任务时先备份其定义，再停用并移除。不要通过恢复旧配置备份重新启用它们。
现有录像及关联记录保留，删除或批量转码只能另经用户明确授权。

## 6. 防火墙配置

按 `ops/firewall/README.md` 在 oj-vigil 上配置 UFW，限制 1935/8080/1985 端口。

## 7. 客户端打包与发布（仅客户端改动时）

客户端仓库 `YZH-ACM-Studio/KryptonVigilClient` 采用单主干 `main` + 不可变 Release 流水线发版（不再维护长期 `release/0.6.x` 分支）：

1. **合入 `main` 并通过 CI**：推送或 PR 到 `main` 自动触发 `.github/workflows/ci-windows.yml`（Release 编译 + 全量 CTest + Qt/FFmpeg 打包自检）。
2. **触发正式发版（`.github/workflows/release-windows.yml`）**：
   - 在 GitHub Actions 运行 **Release Windows**（输入 `version: X.Y.Z`，支持先打 `draft: true` 草稿包预览），或直接在干净的 `main` 上执行 `./tools/release.sh <X.Y.Z> --push`。
   - 流水线强制校验 `X.Y.Z` 符合 Vigil 服务端严格三段 SemVer、`CMakeLists.txt` 版本一致、且提交位于 `main` 历史上；自动构建、跑通全量测试、打包固定校验过 SHA-256 的 `ffmpeg.exe`，并将 **`KryptonVigilClient-v<X.Y.Z>-windows-x64.zip`**、`**.zip.sha256`** 与 **`RELEASE_INFO.json`** 发布到 GitHub Releases。
3. **机房下载与部署**：从 GitHub Releases 下载对应版本压缩包与 `.sha256`，核对哈希无误后按 `Client/deploy/windows/README.md` 在母机执行 `install-service.ps1` / `upgrade-client.ps1` 并分发。

机房 GPO 配置（一次性）：

- 摄像头隐私设置全局允许
- 客户端 exe 加入杀软白名单
- ffmpeg.exe 加入杀软白名单（防止 IDS 把 H.264 编码误报为可疑活动）

## 8. 端到端验证

学生端：

1. 启动客户端 → 登录 → 进入考试 webview
2. 等 10 秒 — 检查 `tasklist | findstr ffmpeg` 应该有 2 个 ffmpeg.exe (screen + camera)
3. 在 oj-vigil 上：`ls -l /data/vigil/recordings/` （如果开了 recordEnabled）
4. 回放 URL 应该返回 `200 video/mp4`：
   `curl -I http://10.1.234.2/vigil-hls/recordings/<filename>.mp4`

> SRS 的 HTTP 根目录是 `/opt/srs/objs/nginx/html`，DVR mp4 写在
> `/data/vigil/recordings`。必须保留
> `/opt/srs/objs/nginx/html/recordings -> /data/vigil/recordings` 符号链接，
> 否则 OJ 的 `/vigil-hls/recordings/*.mp4` 会被 Caddy 转发到 SRS 后返回 404。

老师端：4. 打开 `/admin/vigil/exams/{cid}` — 学生卡片墙出现 5. 点卡片 → 右侧抽屉滑出 6. 点 "查看实时画面" — HLS 视频 < 5s 显示学生屏幕 7. 点 "实时截屏" — 5s 内卡片缩略图更新 8. 点 "锁屏" + 填 reason → 学生屏幕显示全屏遮罩 9. 点 "解锁" → 学生 unlock 10. 发 send_message critical → 学生屏幕全屏弹窗 11. 群发 "考试还有 10 分钟" → 所有学生 toast 12. 检查 `vigil.command_audit` 表中有完整审计记录

## 9. 回滚

后端和前端需配套恢复，保留新产生的录像、会话、审批和数据库记录。

- 客户端：旧版 installer 重新分发
- Vigil server: `systemctl stop krypton-vigil` + 恢复 `/opt/krypton-vigil.bak`
- SRS：停止会中断实时推流。原版 6.0.184 的 SIGTERM 会遗留未封装录像，SIGQUIT 又会等待活动推流不退出；必须先读 [SRS 停止与录像协议](srs/README.md)，使用已验证的修复制品并核对 DVR 回调完成。首次替换旧制品前必须先结束全部推流并核对录像，禁止直接停止旧 SRS。
- OJ 和 UINext 按[组合回滚流程](ui-next-release.md)恢复匹配的后端和原 `ui_root`。
