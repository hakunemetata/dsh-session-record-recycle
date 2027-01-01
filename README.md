# 会话回收站

给 DSH 会话列表加上可恢复的删除：把会话及其递归 subagent 后代移入回收站，随时可以恢复，只有二次确认后才会彻底删除。支持批量清理、后台清理与 7 / 14 / 30 天到期自动清理。

![将会话移入回收站的确认对话框](assets/screenshot-delete-dialog.png)

> 社区插件，不是 DeepSeek Harness 官方组件。要求 DSH `>=0.2.2-rc.5 <0.3.0-0 || >=0.3.0-alpha.1`（已实测 7 个版本：`0.2.2-rc.5`、`0.3.0-alpha.1`、`0.3.0-rc.1` … `0.3.0-rc.5`），处理 JSONL v4 会话；升级 DSH 后请先验证。

## 安装

```bash
dsh plugin --profile <name> add dsh-session-record-recycle
```

`<name>` 是当前 DSH profile（例如 `desktop`）；也可以直接在 DSH 插件市场安装。

**升级会保留回收站。** 禁用或卸载前，建议使用插件详情页的「禁用选项」/「卸载选项」，在保留数据、恢复会话或二次确认后永久删除之间选择；直接使用 DSH 原生按钮、CLI、更新或重载同样保留回收站数据，重新安装并启用后仍可继续处理。

## 性能实测

图 1、图 2 和下方两张表使用主基线 v3.0.2（commit `a44608f`）。图 3 固定对照 Git 标签 `v2.1.2`（逐条删除）与 `v3.0.2`（批量删除）。两次压测均在同一台参考机的隔离临时目录中使用合成数据。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/benchmark/cleanup-timing.dark.svg">
  <img src="assets/benchmark/cleanup-timing.light.svg" alt="不同会话规模下列表消失及空间释放所需时间">
</picture>

图 1：确认后会话从列表消失（P50 / P95），以及后台清理完成、空间释放的中位数与最短–最长范围。

| 场景 | 会话数 | 数据量 | 列表消失 P95 | 空间释放中位数（最短–最长） | 清理期间响应 P95 |
| --- | --- | --- | --- | --- | --- |
| 清空（标准日志） | 20 | 约 100 MB | 61 ms | 0.6 s（0.5–0.7） | 见下方响应对照 |
| 清空（标准日志） | 200 | 约 1 GB | 88 ms | 4.9 s（4.8–5.5） | 见下方响应对照 |
| 清空（标准日志） | 1000 | 约 5 GB | 175 ms | 30.0 s（29.7–30.1） | 见下方响应对照 |
| 清空（标准日志） | 2000 | 约 10 GB | 286 ms | 76.5 s（75.3–77.3） | 见下方响应对照 |

清理期间响应（高背景对照：10000 个存活会话与 2000 份 storage JSON；每档 3 轮；数值为 P95，单位 ms）：

| 会话数 | 数据量 | 会话操作预览（空闲→清理） | 清理进度查询（空闲→清理） | 回收站列表刷新（空闲→清理） |
| --- | --- | --- | --- | --- |
| 200 | 约 1 GB | 10.4 → 10.1 | 10.3 → 10.9 | 10.5 → 10.8 |
| 1000 | 约 5 GB | 12.9 → 16.5 | 12.4 → 17.4 | 12.9 → 17.4 |
| 2000 | 约 10 GB | 18.1 → 24.1 | 18.0 → 26.0 | 18.6 → 27.0 |

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/benchmark/responsiveness.dark.svg">
  <img src="assets/benchmark/responsiveness.light.svg" alt="清理期间 DSH 操作与状态查询的 P95 响应时间及同轮空闲基线">
</picture>

图 2：高背景场景下，清理期间与空闲参考的三路 P95 响应时间。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/benchmark/version-comparison.dark.svg">
  <img src="assets/benchmark/version-comparison.light.svg" alt="v2.1.2 逐条删除与 v3.0.2 批量删除的总耗时对比">
</picture>

图 3：历史版本对照：v2.1.2 逐条删除与 v3.0.2 批量删除，从发起到全部清理完成的中位数与最短–最长范围。

共享图片保留 100%，误删 0，残留 0；崩溃恢复与迁移由现有测试集覆盖并通过。

实测日期 2027-01-01 · 插件版本 v3.0.2（commit `a44608f5eeecc223ffe9e81420f889416f1fbb89`） · Darwin 27.3.0 arm64（内核版本） / Apple M4 × 10 逻辑核 / APFS SSD · Node v24.22.3 · zstd 1.5.7 原生多帧流式 · seed 20261231 · 大档每档 3 轮并预热，20 条档 120 次独立确认。4096 B 临时卷块大小见 [公开摘要](assets/benchmark/summary.json)。

在 Git 源码 checkout 的根目录执行下列命令。npm 包不带压测脚本。`v3.0.3` 是发布后的工具标签，发布前可将 `harness_ref` 改为已含压测脚本的完整工具提交 SHA。`target_sha` 和 `harness_sha` 分别记录被测代码和工具来源，提取到基线工作树里的工具文件保持未跟踪。

```bash
set -euo pipefail
target_sha=a44608f5eeecc223ffe9e81420f889416f1fbb89
harness_ref=v3.0.3
harness_sha=$(git rev-parse --verify "${harness_ref}^{commit}")
scratch=$(mktemp -d)
baseline_tree="$scratch/baseline"
git worktree add --detach "$baseline_tree" "$target_sha"
git archive "$harness_sha" scripts/stress-recycle.mjs scripts/lib | tar -xf - -C "$baseline_tree"
printf 'target_sha=%s\nharness_sha=%s\n' "$target_sha" "$harness_sha" | tee "$scratch/provenance.txt"
(cd "$baseline_tree" && node scripts/stress-recycle.mjs full --repeat 3 --seed 20261231 --target-ref HEAD)
```

历史对照、完整产物生成流程与环境说明见 [压测规范](docs/BENCHMARK.md#复现命令)。

## 核心能力

- **移入与恢复**：在会话行右键（或点「…」）选择「移入回收站…」，确认后整组移入；可单项恢复，也可勾选条目批量恢复。当前会话与递归 `subagent` 后代一并处理，`fork`、`side`、`rewind` 不会被当作后代连带。
- **彻底删除与清空**：支持单项「彻底删除」、「彻底删除选中」与「清空回收站」，均需二次确认；确认后条目立即从列表移除，会话目录、投影缓存与独占图片由后台队列清理，失败自动退避重试，面板显示清理进度与异常状态。
- **到期自动清理**：默认「一直保留」，可选 7 / 14 / 30 天；列表显示剩余天数，改回「一直保留」会撤销尚未执行的自动删除授权。
- **删除边界**：只清理 DSH 管理的会话数据与仅由删除组引用的图片副本；不触碰工作区源码、文档、未提交修改、Git 历史、用户原图、普通文件附件、共享图片、无关孤儿文件及搜索索引。
- **安全与恢复**：只注册本地 `owner` 鉴权路由，不向模型暴露删除工具；路径逐级校验并拒绝符号链接与越界。移入、恢复、批量删除与保留期设置先写事务日志，崩溃后按日志恢复或续办。

![会话回收站面板：到期自动清理、多选操作与会话列表](assets/screenshot-trash.png)

## 到期自动清理

![到期自动清理模块：一直保留 / 7 天 / 14 天 / 30 天](assets/screenshot-retention.png)

每次选择 7 / 14 / 30 天都会先弹出确认框；确认后，回收站内已有会话从此刻起重新计时，之后移入的会话从移入时开始计时。到期后条目先从回收站消失，再由后台永久删除并释放空间；若到期时 DSH 已关闭，会在下次启动后自动处理，无法恢复。

正常时钟下到期清理会自动执行，无需再次打开回收站确认。检测到系统时间回拨、异常前跳、非法时间或设置损坏时，会暂停新的自动清理并在面板告警：可核对时间并重新计时，或将损坏的设置重置为「一直保留」；已提交的后台清理和手动操作不受影响。单条时间信息异常的会话会被跳过并计数提示。

## 使用

1. 在会话行上右键（或点「…」），点带垃圾桶图标的「移入回收站…」。
2. 确认框会展示当前会话标题、占用空间与阻止删除的原因；点「移入回收站」。
3. 点侧栏底部「会话回收站（N）」打开面板，可恢复、彻底删除、多选批量操作，或在顶部设置「到期自动清理」。
4. 确认操作后仍停留在回收站面板，需要时点「关闭」或按 Esc 离开。

## 删除范围与数据

- **移入回收站**：移动当前会话及递归 `subagent` 后代目录，暂存 workspace 成员关系、归档与置顶状态。任一成员仍有活动轮次、运行中 agent 或无法确认空闲时，整组拒绝，插件不会替用户停止任务。
- **彻底删除**：额外清理 `<DSH_HOME>/storages/session_projcache/sessions/<sessionId>.json` 和仅由该删除组引用、仍存在于 `<DSH_HOME>/attachments/v1/objects/` 的图片对象；只要还有其他引用就保留。只支持当前 JSONL v4 会话，其它格式、迁移中或非 JSONL 位置会明确阻止并保持原样。
- **数据位置**：`<DSH_HOME>/session-recycle/`（默认 `~/.dsh/session-recycle/`），含 `manifest.json`（v2）、会话目录、清理队列 `purge-queue.json` 和启用保留期后出现的 `settings.json`。从 v2.x 升级会自动迁移并保留备份；manifest v2 不被 2.x 读取，降级前请先完成清理并备份该目录。
- **失败语义与边界**：读取、解析、路径校验或引用扫描失败时一律保守保留，不猜测删除；后台清理幂等串行并自动重试。操作在当前 Host 内串行，请只用一个 DSH Host 操作同一 profile；活动检查与文件系统操作之间、附件引用扫描与删除之间仍存在固有 TOCTOU 窗口，DSH 不提供跨进程锁或数据库级事务。

更完整的协议、失败语义与限制见 [docs/DETAIL.md](docs/DETAIL.md)。安全问题请按 [SECURITY.md](SECURITY.md) 私下报告；本地数据范围与保留策略见 [PRIVACY.md](PRIVACY.md)。

## 兼容与开发

- 兼容范围与已实测矩阵见上，当前验证基线为 DSH `0.3.0-rc.5`、Node `v24.22.3`；`engines.dsh` 范围大于已实测矩阵，未实测版本升级后请先验证。
- 本地开发：`npm test`（Node.js `>=22.15.0`），运行单元测试、HTTP 路由测试与临时目录集成测试，全部使用合成数据，不触碰真实会话。
- 真实隔离 smoke：`npm run test:compat -- <dsh-version>`，在临时 `DSH_HOME` 中安装该版本的真实 DSH 并验证移入/恢复、批量删除、保留期与旧版清理接口；仅接受矩阵内版本，不读取当前 DSH profile，需要 Node `24.22.3` 与 `pnpm@11.28.5`。
- 贡献流程见 [CONTRIBUTING.md](CONTRIBUTING.md)，版本变更见 [CHANGELOG.md](CHANGELOG.md)。

## 许可证

MIT
