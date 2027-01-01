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

## 核心能力

- **移入与恢复**：在会话行右键（或点「…」）选择「移入回收站…」，确认后整组移入；可单项恢复，也可勾选条目批量恢复。当前会话与递归 `subagent` 后代一并处理，`fork`、`side`、`rewind` 不会被当作后代连带。
- **彻底删除与清空**：支持单项「彻底删除」、「彻底删除选中」与「清空回收站」，均需二次确认；确认后条目立即从列表移除，会话目录、投影缓存与独占图片由后台队列清理，失败自动退避重试，面板显示清理进度与异常状态。
- **到期自动清理**：默认「一直保留」，可选 7 / 14 / 30 天；列表显示剩余天数，改回「一直保留」会撤销尚未执行的自动删除授权。
- **删除边界**：只清理 DSH 管理的会话数据与仅由删除组引用的图片副本；不触碰工作区源码、文档、未提交修改、Git 历史、用户原图、普通文件附件、共享图片、无关孤儿文件及搜索索引。
- **安全与恢复**：只注册本地 `owner` 鉴权路由，不向模型暴露删除工具；路径逐级校验并拒绝符号链接与越界。移入、恢复、批量删除与保留期设置先写事务日志，崩溃后按日志恢复或续办。

![会话回收站面板：到期自动清理、多选操作与会话列表](assets/screenshot-trash.png)

## 到期自动清理

每次选择 7 / 14 / 30 天都会先弹出确认框；确认后，回收站内已有会话从此刻起重新计时，之后移入的会话从移入时开始计时。到期后条目先从回收站消失，再由后台永久删除并释放空间；若到期时 DSH 已关闭，会在下次启动后自动处理，无法恢复。

正常时钟下到期清理会自动执行，无需再次打开回收站确认。检测到系统时间回拨、异常前跳、非法时间或设置损坏时，会暂停新的自动清理并在面板告警：可核对时间并重新计时，或将损坏的设置重置为「一直保留」；已提交的后台清理和手动操作不受影响。单条时间信息异常的会话会被跳过并计数提示。

## 性能实测

上个压测版本 v3.0.2（commit `a44608f`），当前版本 v3.1.0（以 `f4574a6` 为基点的工作树快照）。两版均于 2027-01-01 在同一台机器的隔离临时目录中用合成数据实测。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/benchmark/v3.1.0/cleanup-timing.dark.svg">
  <img src="assets/benchmark/v3.1.0/cleanup-timing.light.svg" alt="v3.0.2 与 v3.1.0 的列表消失时间和后台清理时间">
</picture>

图 1 比较清空后条目从列表消失的 P50、P95，以及后台清理完成的中位数和最快–最慢范围。表格按「上个压测版本 → 当前版本」列出用时，变化百分比按舍入前的用时计算。

| 会话数 | 数据量 | 列表消失 P50（ms） | 列表消失 P95（ms） | 后台清理完成中位数 [最快–最慢]（s） |
| ---: | --- | --- | --- | --- |
| 20 | 约 100 MB | 55 → 56（+2.4%） | 61 → 62（+2.0%） | 0.6 [0.5–0.7] → 0.4 [0.3–0.4]（−36.4%） |
| 200 | 约 1 GB | 82 → 84（+3.0%） | 88 → 87（−1.1%） | 4.9 [4.8–5.5] → 2.5 [2.5–2.5]（−49.4%） |
| 1000 | 约 5 GB | 172 → 176（+2.3%） | 175 → 183（+4.7%） | 30.0 [29.7–30.1] → 12.1 [12.1–12.3]（−59.6%） |
| 2000 | 约 10 GB | 285 → 284（减少 <0.1%） | 286 → 288（+0.9%） | 76.5 [75.3–77.3] → 25.6 [25.5–26.4]（−66.5%） |

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/benchmark/v3.1.0/responsiveness.dark.svg">
  <img src="assets/benchmark/v3.1.0/responsiveness.light.svg" alt="v3.0.2 与 v3.1.0 在空闲和后台清理时的三路 P95 响应时间">
</picture>

图 2 比较两版在空闲和后台清理时的三路 P95。下表列出后台清理时的用时。测试背景为 10000 个存活会话和 2000 份存储记录，每版每档 3 轮。

| 会话数 | 数据量 | 打开移入回收站确认框 P95（ms） | 查看后台清理进度 P95（ms） | 刷新回收站列表 P95（ms） |
| ---: | --- | --- | --- | --- |
| 200 | 约 1 GB | 10 → 8（−22.5%） | 11 → 2（−78.8%） | 11 → 8（−27.9%） |
| 1000 | 约 5 GB | 16 → 9（−44.0%） | 17 → 3（−83.4%） | 17 → 9（−46.5%） |
| 2000 | 约 10 GB | 24 → 13（−46.5%） | 26 → 4（−83.6%） | 27 → 13（−51.2%） |

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/benchmark/v3.1.0/version-comparison.dark.svg">
  <img src="assets/benchmark/v3.1.0/version-comparison.light.svg" alt="v3.1.0 比上个压测版本 v3.0.2 的五项用时变化">
</picture>

图 3 显示 200 和 1000 个会话两档中，当前版本比上个压测版本快还是慢。五项指标为列表消失 P50、后台清理完成中位数及后台清理时的三路 P95。v2.1.2 与 v3.0.2 的历史数据见 [逐条删除与批量删除对照](docs/BENCHMARK.md#附录逐条删除与批量删除)。

本次 145 轮全部通过。共享图片保留 100%，误删 0，残留 0。崩溃恢复与迁移由仓库测试覆盖。

参考机为 macOS 27.3.1 arm64（Darwin 内核 27.3.0），Apple M4 × 10 逻辑核，APFS SSD · 4096 B 块。使用 Node v24.22.3、zstd 1.5.7 原生多帧流式和 seed `20261231`。20 条清空档正式测量 120 次，其余各档正式测量 3 轮，各档均预热 1 轮。完整 SHA、工作树指纹、日期和读数见 [当前压测摘要](assets/benchmark/v3.1.0/summary.json)与[上个压测版本摘要](assets/benchmark/v3.0.2/summary.json)。

在含压测脚本的干净 Git 源码工作树根目录复测。以下命令记录被测代码与工具共用的提交 SHA，在临时目录生成结果和图表。公开的 v3.1.0 读数来自上述工作树快照。

```bash
set -euo pipefail
scratch=$(mktemp -d)
git rev-parse HEAD > "$scratch/target-and-harness-sha.txt"
node scripts/stress-recycle.mjs full --repeat 3 --seed 20261231 --target-ref HEAD --out "$scratch"
set -- "$scratch"/run-*/raw.json
npm run benchmark:report -- --input "$1" \
  --baseline assets/benchmark/v3.0.2/summary.json --output "$scratch/preview/summary.json"
npm run benchmark:charts -- --input "$scratch/preview/summary.json"
```

基线复测、归档规则与环境说明见 [压测规范](docs/BENCHMARK.md#复现命令)。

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
