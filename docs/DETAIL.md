# dsh-session-record-recycle 设计与边界

## 目标与视觉方向

目标是让删除会话成为可恢复、可确认、可解释的操作：在会话菜单里给出垃圾桶图标的「移入回收站…」入口，有阻止原因时先展示阻止原因，再让用户决定是否移入回收站；最终清理前再次明确「不可恢复」。

视觉沿用 DSH 的暗色/浅色主题：复用 `--dsw-alias-*` 设计令牌，不引入独立配色；操作层级用主按钮、次按钮与危险按钮区分，确认框包含焦点管理、Esc 关闭与错误/加载/空状态。回收站面板的「到期自动清理」设置采用轻量卡片 + 分段单选，选项为「一直保留 / 7 天 / 14 天 / 30 天」，避免「手动删除」等含混措辞；每次选择 7/14/30 天都会弹出信息确认框，确认后回收站内所有已有会话从此刻起重新计时，取消不改动任何设置。删除确认框只显示当前会话标题和占用空间，不显示会话数、subagent 数量、成员明细或范围说明。单条永久删除确认框只显示“将永久删除‘<会话名>’会话。”和“此操作不可恢复，删除后将无法再恢复。”。回收站列表的每个条目采用“左侧标题/元信息，右侧操作按钮”的双列布局，长标题省略而不挤压按钮；列表条目只占两行高度，窄屏下按钮仍留在右侧。多选工具栏的三个操作按钮（「恢复选中」「彻底删除选中」「取消选择」）常驻展示，未选中时保持禁用且计数宽度固定，选择状态切换不会移动按钮；列表条目元信息不显示会话数，面板顶部保留会话总量摘要。

字体与排版对齐 DSH 原生 Modal/Button：使用 `--dsw-font-family` 字体栈，标题 16/24/500、正文 14/22、主按钮 14/22、小按钮 12/18；宽侧栏底部「会话回收站」入口与「会话与工作区」一致为 14/22、34px 高、全宽，窄侧栏为 36×36 图标按钮；会话 ID 与代码使用 `--ds-font-family-code`。

## 实际改动面

- Host 入口 `index.js`：创建 `SessionRecycleService` 实例并注册 `/dsh-session-record-recycle/api` owner-only HTTP 路由；不注册跨插件服务或模型工具。
- 核心模块 `lib/`：会话组计算、严格路径校验、清单持久化、附件引用扫描、移除独占图片对象、事务式文件移动。
- Client 入口 `client.js`：右键菜单项、footer 入口、overlay 确认框/回收站面板/Toasts。
- locale、图标、本文档与 README。

不修改 DSH 安装文件或 profile 的 `cordis.patch.yml`；安装由 `plugin_manager install_bundle` 完成。

## 删除组规则

删除组以右键目标会话为根：

- 跟随 `header.origin === "subagent"` 且 `header.parentSession` 指向成员的子会话，递归收集。
- `fork`（普通 header、通过 parentSession 关联）、`side`、`rewind` 不进入删除组。
- subagent 自身作为根时，同样递归收集它的 subagent 后代。
- 子会话按 createdAt 和 ID 稳定排序，用于可重复的展示与预览令牌。
- 出现重复 ID、环、重复目录、缺失根等异常时拒绝操作。

`subagentCount = sessionCount - 1`；删除组顶层根不因存在 subagent 而被混同。

## API

API 前缀：`/dsh-session-record-recycle/api`，全部路由 `auth: "required"`，并额外要求 `peer.principal.kind === "owner"`。

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| GET | `/state` | 读取回收站清单与统计 |
| POST | `/preview` | 计算删除组、阻止原因、占用大小和预览令牌 |
| POST | `/move` | 校验预览令牌，将整组移入回收站 |
| POST | `/restore` | 将回收站条目整组恢复 |
| POST | `/purge` | 兼容旧客户端的单条永久删除；响应仍包含完整 `state` 与旧字段 |
| POST | `/purge-batch/plan` | `start` / `add` / `seal` 创建内存中的删除计划（非授权，TTL 10 分钟） |
| POST | `/purge-batch` | `{planId, requestId}` 一次持久化批量授权并快速隐藏条目 |
| GET | `/cleanup-status` | 轻量清理/修订号/数量/保留期状态，不返回完整列表 |
| POST | `/settings/preview` | 预览保留期对已有条目的影响 |
| POST | `/settings` | 保存保留期（一直保留/7/14/30 天），支持应用到已有条目；时钟暂停时启用返回 409 `retention-paused` |
| POST | `/retention/recover` | `{action:"recalibrate", eventId, retentionDays?}` 核对时间并重新计期；`{action:"reset-settings"}` 备份损坏设置并重置为一直保留 |
| POST | `/retention/confirm-expired` | 旧客户端兼容的幂等空操作，始终返回 `expired: 0` 与最新状态 |
| POST | `/manage` | 检查处理结果，并请求 DSH 禁用或卸载会话回收站插件 |

POST body 是 JSON 对象，上限 64 KiB；只接受 `application/json`。字段做了类型、长度、ID 模式校验。

`state` 响应和写操作返回的回收站快照包含 `revision`、`retention` 和 `cleanup`。`retention` 含 `state`（`manual` / `active` / `paused`）、`retentionDays`、`enabled`、`policyVersion`；设置损坏或时钟异常时带 `error`/`warning`、稳定的 `pauseReason` 与 `pauseEventId`，单条非法期限或未来 `deletedAt` 被隔离时带 `isolatedCount`。读取状态只做只读时钟评估，不推进水位或触发修复。`cleanup.status` 值为 `idle`、`running`、`retry-pending`（含 `pendingCount`/`nextRetryAt`）、`needs-attention`（重试超过阈值仍保留在队列，含 `stalledCount`）、`complete` 或 `unavailable`。清理队列跨重载保留，面板打开时用轻量 `/cleanup-status` 轮询，并在 `revision` 变化时重新读取 `/state`。

P1 起 `GET /cleanup-status` 使用基于 `manifest.json` / `purge-queue.json` / `settings.json` 文件签名校验的内存投影缓存：缓存命中且没有未结 journal 时直接返回已提交汇总与实时保留期评估，不进入串行队列、不重新解析完整清单或队列；文件缺失、被外部修改、路径异常、未结 journal 或 store 读取方法被覆写时回退到完整加载并保持原有错误语义。字段与 HTTP 鉴权不变。

### 后台清理、到期分片与调度（P1）

- 定时扫描不再固定每 60 秒轮询：`startCleanupRetries()` 延后首扫（默认 1500 ms，可用 `startupSweepDelayMs` 配置），单飞防重入；每次结束后按最近的到期/重试时间安排一次性唤醒，空闲兜底统一为 5 分钟（`idleSweepIntervalMs`，显式 `cleanupRetryTickMs` 仅作为唤醒上限，兼容测试时钟）；超过 Node `setTimeout` 32 位上限的等待（如 30 天保留期）按 `maxTimeoutMs` 自动分段重挂。失败重试退避仍为 `30s × 2^(attempts-1)`、上限 6 小时、最多 10 次。
- 到期自动清理按 `retentionCommitChunkSize`（默认 50，可配置/压测定稿）分片提交：每片独立进入串行队列并复核管理状态、未结 journal、设置、时钟与当前到期条目，提交后 `setImmediate` 让出事件循环；分片期间暂缓启动 worker；关闭/重载后不再取新片，剩余条目由重启后的扫描幂等续办。每片仍是独立的 v3 `purge-batch` journal。
- 后台 `pending-dir` 扫描按 `workerScanBatchSize`（默认沿用 `workerBatchSize` 20）成批进行，批内锁外扫描、一次 `_enqueue` 更新并在有变化时只写一次 `purge-queue.json`；单条失败仍独立累计 `attempts`/`nextRetryAt`/`needsAttention`，第 10 次 `retry-pending`、第 11 次 `needs-attention`、修复后自动排空语义不变。
- 本批无图片候选时跳过 `_rescanForRetainedImages()`；有候选时，在同一 worker 运行周期、同一 `mutationEpoch` 内按文件 `ino:size:mtimeNs:ctimeNs` 签名复用会话日志与 storages JSON 的扫描结果，目录/文件 symlink 检查仍在每次遍历执行，外部新增/修改/删除立即重扫，epoch 变化或 worker 结束清空缓存。最终 `mutationEpoch` 复核、独占图片删除与队列更新仍在同一个 `_enqueue` 短串行段内，批间让出事件循环。
- 新增单测见 `test/p1-performance.test.js`；千条离线积压 opt-in 验收使用 `npm run test:p1:1000`（`scripts/verify-p1-1000.mjs`，仅写临时目录与忽略的 `.benchmark/`，不读取真实 profile）。

预览令牌由成员会话的不可变元数据、修订/大小等信息做确定性摘要得出。确认时重算；若 pending 会话组在用户查看确认框期间发生变化（例如新增 subagent 或发生写入），将拒绝并让用户重新检查。令牌不是授权凭据，真正的准入仍依赖 owner 鉴权。

## 回收站与清单

数据默认位于 `<DSH_HOME>/session-recycle/`：

- `manifest.json`：版本 2，含 `revision` 和可见、可恢复的条目；条目含 `id`、`rootId`、`rootLabel`、`deletedAt`、`sessionIds`、`members`、`workspaceState`，开启保留期后新条目还可含 `expiresAt` 与 `retentionPolicyVersion`。版本 1 清单可读，首次加载会原子迁移到 v2 并保留 `manifest.v1.bak`。保留期字段不参与结构性校验：非法或不成对的期限只隔离该条并计入 `retention.isolatedCount`，不阻止清单加载或其他条目到期；成员、路径与会话映射仍严格 fail-closed。
- `trash/<itemId>/<project>/<session>/`：原封不动移动过来的会话目录。已经隐藏但仍在等待后台清理的条目目录继续留在这里，直到 worker 删除。
- `journal.json`：move/restore 使用 v1 事务日志；旧版 purge 使用 v1/v2；批量彻底删除使用 v3 `kind: "purge-batch"`、`phase: "ready"` 日志，记录 `commitId`、`source`（manual/expired）、`items` 与 `createdAt`；保留期设置、校准与坏设置重置使用 v1 `kind: "retention"`、`phase: "ready"` 日志，保存完整 `settings` 与 `manifest` 快照（不改变期限时为 null），用于幂等重放。只由 owner 确认或已启用的到期策略授权写入。
- `purge-queue.json`：版本 1 的持久化物理清理队列，条目含 `commitId`、`source`、完整 `item` 快照、`stage`（`pending-dir` / `pending-cleanup`）、`candidates`、`attempts`、`createdAt`、`nextRetryAt`、`lastWarnings`、`needsAttention`。`pending-cleanup` 必须已经记录候选哈希数组。
- `settings.json`：版本 1，保存 `retentionDays`（null/7/14/30）、`policyVersion`、`appliedAt`、`clockHighWaterMs`，以及按需出现的可信时钟暂停记录/时钟基准字段。`settings.corrupt.bak` 是坏设置重置前保存的原始字节备份，已存在时不覆盖。
- `cleanup-backlog.json`（旧版）只作为迁移来源，启动时转换为队列的 `pending-cleanup` 阶段并保留 `cleanup-backlog.v1.bak`；旧 backlog 绝不授权删除会话目录；若迁移条目对应的 `trash/<id>` 目录仍存在，worker 以 `legacy-backlog-directory-present` fail-closed 保留目录与条目。

清单、事务日志、清理队列与设置都通过临时文件 + fsync + rename + 目录 fsync 写入，权限 0600；不存在的清单视为空；坏 JSON、错误版本、缺结构字段、坏成员/路径拒绝并报告对应 `invalid-*` 错误，不猜测修复。唯一例外是保留期可选字段按单条隔离（见上）。

### 回收站列表的分页与性能

回收站面板使用纯客户端本地分页：`state` 和各类 mutation 的响应本来就返回完整条目数组，`paginateTrash` 只在客户端取当前页；不增加服务端分页协议。条目按 `deletedAt` 倒序（相同时按 `id`）排序，每页 20 条，界面只为当前页渲染 `.dsr-trash-item`，这样条目的 DOM 节点数不随回收站总量增长。

`.dsr-dialog--trash` 使用 flex 布局：标题、说明、多选工具栏、分页条、底部按钮固定，只有中间 `.dsr-trash-scroll` 滚动（可聚焦，`tabIndex=0`），因此翻页和滚动不会把「清空回收站」「关闭」滚出视野。`#dsr-dialog-description` 本身也必须设为 `display:flex; flex-direction:column; flex:1 1 auto; min-height:0` 的列容器，其余子项 `flex:0 0 auto`；否则滚动容器会被内容撑高，`overflow-y:auto` 没有可滚动的高度。页码状态保存在客户端的 `trashPage`，被夹紧到存在的页；恢复或彻底删除使末页消失后自动回退到最后一页，`openTrash()` 每次重新打开都回到第 1 页。该状态不进入 Host 的 `state()` 快照。

回收站支持多选：每条前面有复选框，工具栏提供「全选本页」「恢复选中」「彻底删除选中」「取消选择」和「已选 N 项」。三个操作按钮常驻展示；未选中时「取消选择」禁用，清除选择后焦点回到「全选本页」，已选数量使用固定最小宽度。`trashSelected` 只属于客户端，翻页时保留；恢复、彻底删除、刷新状态或撤销后剔除已经不存在的条目，`openTrash()` 和 `closeDialog()` 会清空选择。列表条目元信息为「约 X · 删除时间 删除[ · 剩 N 天]」，不显示条目内的会话数；面板顶部摘要保留会话总量。批量彻底删除与清空回收站走 `/purge-batch/plan` + `/purge-batch`，成功后按返回的 `removedIds` 本地剔除并清除选择；若新接口不存在则回退旧的逐条 `/purge` 流程。单个、选中和清空回收站确认成功后都回到回收站面板（不自动关闭），由用户点「关闭」或按 Esc 离开。面板顶部提供「到期自动清理」卡片与分段选择「一直保留 / 7 天 / 14 天 / 30 天」；未开启时说明「会话会一直留在回收站，直到你手动彻底删除」，开启后显示「保留期为 X 天：新移入的会话从移入时起计时，已有会话从确认时起重新计时；到期后先消失，再在后台永久删除并释放空间。」每次选择 7/14/30 天都会弹出确认框：已有条目时提示「已有 N 个会话将从此刻起重新计时，X 天后自动永久删除」，没有时提示之后移入的会话将在 X 天后自动永久删除；确认时以 applyToExisting: true 保存（所有已有会话统一从现在起计期），取消不发送修改请求。确认框说明 DSH 关闭期间到期会在下次启动自动处理且无法恢复。暂停时卡片显示告警：时钟类暂停提供「核对时间并重新计时」确认框，坏设置提供「重置为一直保留」确认框；暂停期间点击 7/14/30 先走预览并按 `recoveryRequired` 进入相应确认。`isolatedCount > 0` 时提示有 N 个会话的时间信息异常、已跳过自动清理。

### 移入回收站

1. 重新计算删除组并校验预览令牌，验证每个会话目录是根目录下严格两层的真实目录；拒绝 symlink、根外路径、重复目录。
2. 确认组内没有活动会话（见下）。
3. 暂存 workspace 成员关系/归档/置顶状态；创建回收站条目目录并释放 live session（仅对已通过的会话执行，不调用 `agent.cancel`）。
4. 释放全部成员后再次检查整组活动。通过后先持久化 `move` journal，再依次把会话目录 rename 到回收站。中途失败会在进程内回滚已移动目录。
5. 持久化 manifest 即提交；随后移出 workspace 成员关系、通知客户端，最后清 journal。workspace 清理失败只会成为 warning，条目仍可恢复。
6. 如果进程在提交前崩溃，下一次 service 初始化会按 journal 把已搬走的目录放回原处。未提交的移入或恢复操作若遇到根目录变更或位置不明确，会停止回滚并报告 `journal-recovery-ambiguous`。提交后若工作区服务未就绪，保留 journal，允许读取状态，暂停新的移入、恢复和彻底删除，直到工作区记账可以补做。

### 恢复

按 manifest 中的相对路径把整组目录移回当前会话根目录。预检和每次 rename 前都检查目标，若项目父目录为符号链接或目标已被占用则拒绝恢复。rename 前写入 `restore` journal。确认每个成员都已移回原处后，持久化 manifest 即提交。随后恢复 workspace 成员关系、归档和置顶状态，仅移除已空的回收站条目目录。状态恢复失败或空目录清理失败作为 warning 返回。崩溃时未提交的 restore 会按 journal 放回回收站，已提交的会核对成员位置并补做 workspace 恢复。如果此时缺少 manifest，或成员位置与清单不符，插件会中止收尾并保留会话目录和 journal。

### 彻底删除（批量）与后台清理

1. 打开确认框后，客户端通过 `/purge-batch/plan` 创建计划：`all` 由 Host 在 `start` 时冻结当前 manifest 全部条目；`selected` 按 ≤500 个 ID 分块 `add`，再 `seal` 校验目标未变化。计划只存在 Host 内存（TTL 10 分钟），不是授权；之后新移入的条目不进入冻结集合。
2. 确认时单 Host 串行队列校验计划与条目快照；为整批建立投影缓存 tombstone（批级只做一次 `pruneProjectionCacheGuards`）；校验每个条目目录路径边界；写入 `purge-batch` journal v3。
3. 将整批条目追加到 `purge-queue.json`（`pending-dir`），再从 `manifest.json` 一次移除并递增 `revision`；这是用户视角的不可逆提交点，条目立即从列表消失，但目录和图片尚未删除。写盘失败时读回确认；无法确认返回 `purge-outcome-unknown`，由 journal 恢复续完。
4. 返回紧凑结果 `{commitId, removedIds, removedSessions, removedBytes, revision, cleanup}`，不返回完整 state；旧 `/purge` 走同一提交路径但保留旧响应字段。相同 `requestId` 重放返回缓存结果；计划过期或目标变化返回 `plan-expired`/`snapshot-stale`。
5. 后台 worker 按队列阶段处理：`pending-dir` 校验目录并流式扫描会话日志得到候选哈希，**先把 candidates 与 stage 持久化到队列**，再进入 `pending-cleanup`；随后删除目录与投影缓存；多个条目按 `workerBatchSize`（默认 20）合并做**一次**保留引用扫描（当前会话根 + manifest 中仍可见的回收站条目 + storages；隐藏条目已不在 manifest 中），只删除无引用且哈希核验通过的独占图片对象。
6. 删除独占图片前重新进入短临界区核对 `mutationEpoch`；若期间发生 move/restore 导致引用范围变化，放弃本次删图、推迟条目下一轮重试，避免漏扫共享引用。扫描/解压/路径校验失败一律 fail-closed，保留目录或图片并把警告写回队列。
7. 重试采用 30s 起、2 倍退避、封顶 6 小时；超过 10 次后仍保留队列条目并标记 `needsAttention`，面板显示 `needs-attention`，不再像旧版那样移出队列。重试只重复幂等清理步骤，不再改动已隐藏的 manifest 条目。
8. 旧版 v1/v2 purge journal 的恢复分支保持不变；旧 `cleanup-backlog.json` 迁移后只进入 `pending-cleanup` 阶段，不据此删目录。旧 `purge` 相关测试通过 `waitForPendingCleanup()` 验收后台结果。

### 保留期

- 默认 `retentionDays: null`（界面显示「一直保留」，即不自动清理）。选择 7/14/30 天时递增 `policyVersion` 并经可重放 retention journal（先写日志，再保存 manifest 与 settings）持久化；之后新移入的条目在策略处于 `active` 时写入 `expiresAt = deletedAt + 天数` 与 `retentionPolicyVersion`。已有条目默认不受影响；只有 `applyToExisting: true` 才统一写入 `expiresAt = 确认时刻 + 天数`，不会立即删除已超期的旧条目。`previewRetentionSettings` 额外返回 `recoveryRequired`、`pauseReason`、`pauseEventId`、`warning`，供客户端在启用前识别需要校准或重置。
- 关闭保留期（设为 null）同样走 retention 事务，清除所有条目的 `expiresAt`/`retentionPolicyVersion`，撤销未执行的自动删除；重新开启不复活旧授权。界面每次确认 7/14/30 天都会以 `applyToExisting: true` 保存：所有已有条目的 `expiresAt` 重置为「确认时刻 + 天数」，之后移入的条目仍从移入时起算；API 仍支持 `applyToExisting: false` 让已有条目保持不变。暂停期间新移入的条目不写期限；时钟异常或设置损坏时直接启用 7/14/30 天返回 409 `retention-paused`/`invalid-settings`，不推进水位。
- 到期扫描由 `startCleanupRetries()` 的定时检查（默认 60 秒）和启动后立即检查触发：只处理合法期限且 `expiresAt <= now`、`deletedAt <= now + 5 分钟` 的条目，走同一个批量隐藏提交路径（`source: "expired"`）。正常时钟且设置完好时，启动首次检查与运行中一样直接提交到期条目，不等待面板确认；已关闭 DSH 期间到期的条目在下次启动自动处理。存在未结 journal 时返回 `transaction-pending` 并零提交，不覆盖恢复日志。
- 时间安全：可信水位使用 UTC 毫秒，只在校验通过后推进；距上次成功落盘超过 60 秒时写盘，写盘失败本轮零提交并返回 `clock-watermark-persist-failed`，下一轮重试。进程内用单调时钟核对经历时长（前跳容差 5 分钟、回拨容差 10 分钟），相对可信水位仍检测超过 1 年的前跳与超过 10 分钟的回拨；非法时间（非有限或早于 2020-01-01）暂停。暂停原因与事件编号写入 `state.retention`，同一事件跨重启稳定；正常 tick 解除瞬时暂停后换新事件编号。暂停只挡新的到期提交，已入 `purge-queue` 的清理和手动移入/恢复/彻底删除继续可用。
- 单条隔离：非法或不成对的保留期字段、`deletedAt > now + 5 分钟` 的条目跳过自动删除并计入 `retention.isolatedCount`，其余合法到期条目照常处理。`/retention/recover` 的 `recalibrate` 会校验当前 `pauseEventId`、重置水位与时钟基准、把全部可见条目从确认时刻重新计期并保留 `deletedAt`，本次零删除；`reset-settings` 仅在设置损坏时允许，先备份为 `settings.corrupt.bak`，再重置为一直保留并清除所有期限。两者均通过 retention journal 幂等重放；普通改天数与关闭策略也复用同一事务。
- `settings.json` 损坏时 `state.retention` 为 `paused`、`enabled: false` 并报告 `error`/`warning`，不阻塞手动恢复或彻底删除；`/retention/confirm-expired` 仅作为旧客户端兼容空操作，始终返回 `expired: 0` 与最新状态。
- 面板列表显示「剩 X 天」/「今日到期」，文案仍保持两行高度和 20 条/页。

### 禁用与卸载

- 通过 DSH 的 `plugins.detail.actions` 扩展点在本插件详情页提供两个向导入口。禁用可保留或永久删除回收站数据，卸载可恢复或永久删除回收站数据。永久删除需要二次确认。
- 向导逐项复用已有的恢复、永久删除接口，再通过仅允许 owner 调用的 `/manage` 操作本插件。恢复或永久删除后，Host 会核对回收站确实为空，选择永久删除还需等后台清理结束。恢复出现跨项目 ID 冲突时拒绝整组恢复。插件管理调用期间，服务会拒绝新的回收站写操作。
- 直接通过 DSH 原生按钮、CLI、更新或重载操作插件时，回收站数据会保留。插件不监听生命周期事件来清空或恢复回收站。
- 回收站数据仍保存在 `<DSH_HOME>/session-recycle/` 中；在同一 profile 重新安装并启用后，manifest 中的条目仍可继续恢复或彻底删除。
- 如果要在卸载前永久删除，请在回收站面板里主动「彻底删除」或「清空回收站」，并等待后台清理完成。直接删除 `DSH_HOME` 会连同其他 DSH 数据一起移除。
- 用户升级可以直接走插件详情页的「版本 → 更新」入口；卸载不再触发清理，因此不再需要先恢复会话再卸载。

## 附件引用格式

DSH 把图片按 `sha256:<64 hex>` 的 `attachmentId` 引用，去重存在 `<DSH_HOME>/attachments/v1/objects/<hash[0..2]>/<hash>`。本插件：

- 只从会话日志的 JSON 结构中读取名为 `attachmentId` 的字符串（以及 zstd 代际日志）；不拿普通聊天文本里的哈希当附件引用。
- 对 storages JSON 使用宽松的 `sha256:<hash>` 或裸 64 位十六进制正则，覆盖缓存里可能保存的引用。
- 不解析也不删除 `attachments/v1/files/`、`file-objects/`、用户原图与工作区文件。

## 活动会话判断

在 Host 内依次检查：

- 会话对象上是否存在活动 `activeTurn`；
- `ctx.agents.get(sessionId)` 的 `status === "running"` 或 `busy`；
- `ctx.waterfall("workspace/session-activity", { sessionId }, () => Promise.resolve([]))` 返回是否非空。

任一为真则整组拒绝；检查出错同样拒绝（不能因为拿不到状态就认为安全）。插件不会调用 agent.cancel 或停止工作来强行删除。
进入 teardown 时、以及 `sessions.flush()` 之后各重新检查一次；若轮次在等待 flush 期间才开始，立即拒绝，不等待 `whenIdle()`。

## 版本与失败语义

- 支持 DSH `>=0.2.2-rc.5 <0.3.0-0 || >=0.3.0-alpha.1`（7 个兼容矩阵版本均已通过本地 `npm run test:compat`）；仅处理 JSONL session format version 4 且 `formatStatus === "current"` 的会话。拒绝非 JSONL location、非绝对路径、损坏的压缩日志与非当前格式。
- 新版本读取并迁移旧数据：manifest v1 自动备份迁移 v2；旧 `cleanup-backlog.json` 迁移为 `purge-queue.json` 的 `pending-cleanup`；旧 purge journal v1/v2 恢复逻辑保留。manifest v2 与 v3 `purge-batch` journal / `purge-queue.json` 不被 2.x 旧插件识别，旧插件读取 manifest v2 会 fail-closed；降级前必须完成清理并备份数据目录。
- DSH 当前没有公开的"删除会话"API；插件使用 Host 服务、文件布局与受控的 runtime 内部状态。因此检测到不支持的存储布局时就明确阻止，而不是尝试猜结构。
- 同一 Host 进程中，指向同一回收站数据目录的插件实例共用任务队列。旧实例开始卸载后拒绝新请求，已排队的事务和后台清理结束后，新实例才读取清单和 journal。两次相同确认只有第一次成功。插件没有跨 Host 进程锁。
- 活动检查与 live session 释放之间、附件最终引用扫描与 unlink 之间仍存在理论上的 TOCTOU 窗口：DSH 没有公开的全局删除锁/原子 GC。插件在 flush 前后重新检查，并保守拒绝或保留图片；如另一进程/新轮次恰好在写入窗口内出现，不能提供数据库事务级的保证。
- 会话搜索的 SQLite 索引是可丢弃派生数据库；本插件不直接编辑它。DSH 的对账会在它的下一次 reconcile 时根据已有的持久化列表删除已消失会话的索引行。

## 权限边界

- 路由要求 owner principal。DSH 的旧 `connection.admit(req)` 路径也会再次验证 principal。
- 不注册任何 tool 或允许模型触发的操作。
- 请求体有大小上限，所有外部输入做型别/长度校验。
- 所有 sessionId 只用于匹配，不直接拼接到任何 shell 命令。
- 文件操作前以当前 `DSH_HOME` 的实际目录为边界，对回收站数据目录及其元数据文件（`session-recycle`、`manifest.json`、`journal.json`、`cleanup-backlog.json`、`purge-queue.json`、`settings.json` 及迁移备份）、回收站条目目录（`session-recycle/trash/<itemId>`）、投影缓存（`storages/session_projcache/sessions/<sessionId>.json`）和附件对象（`attachments/v1/objects/<2位>/<64位>`）的每一级父目录及末级目标做 `lstat`/`realpath` 校验，覆盖正常删除、崩溃恢复与后台重试三条路径；拒绝任何符号链接与越界路径，同时兼容 macOS 常见路径别名（如 `/var` → `/private/var` 或 `DSH_HOME` 本身经符号链接指向实际数据目录）。回收站清单的路径在读取时重新验证，防篡改。

## 测试

`npm test` 使用 Node 内置测试运行器；全部测试数据通过临时目录构造，不触碰真实 `~/.dsh`。

- `test/graph.test.js`：subagent 后代收集、fork/side/rewind 排除、排序、环/重复、令牌敏感性。
- `test/path-guard.test.js`：两层目录边界、symlink、路径越界、哈希对象路径。
- `test/manifest.test.js`：清单 v1/v2 读写、修订号与保留期字段隔离/校验、retention journal、purge queue/settings 往返与坏文件拒绝、批量 journal v3、0600 权限、无临时文件残留。
- `test/batch-retention.test.js`：manifest v1/旧 backlog 升级迁移、批量计划快照/幂等/过期、保留期策略与到期清理、时钟回拨/异常跳变/未来时间戳、并发 mutationEpoch 保护、重载接管与管理操作拦截、离线到期启动自动清理。
- `test/retention-safety.test.js`：暂停事件跨重启稳定、阈值等号与单调时钟、水位写失败零提交与重试、未结 journal 防护、retention journal 各写点崩溃重放、坏设置备份与重置、单条坏期限隔离、回拨时已提交清理继续推进。
- `test/attachments.test.js`：zstd/JSONL 读取、结构引用扫描、storages 扫描、独占对象删除的安全条件。
- `test/service.test.js`：preview/move/restore/purge 全流程、活动判断（含 flush 后重新检查）、事务回滚、workspace 状态、manifest 损坏、扫描 fail-closed、共享图片保留、投影缓存 tombstone、卸载后保留、以及八种崩溃恢复路径和缺失 activity waterfall 的 fail-closed 行为。
- `test/index.test.js`：owner 鉴权、旧 connection.admit、请求解析、错误映射、HTTP 全链路，以及卸载/更新事件不会清空回收站。
- `test/client.test.js`：ModuleLoader 入口、slot 注册、确认/恢复/彻底删除的客户端状态机、Toast 计时与粘滞警告、菜单/弹层实际渲染结果、回收站本地分页（每页 20 条、排序、末页回退、焦点与滚动容器样式）、多选状态/批量恢复/批量彻底删除及成功后保持面板。
- `test/review-regressions.test.js` 覆盖 journal 故障、会话根目录搬迁、工作区状态、活动复查、投影缓存生命周期与兼容矩阵一致性。

当前测试基线以 `npm test` 实际输出为准（全部通过）。新增或修改行为时同时更新相应测试与本文档。
提交前可运行 `npm run verify`；运行 `npm run hooks:install` 可启用仓库内 `.githooks/pre-commit`，每次提交前自动执行完整 `npm test` 与 `git diff --check`。

### 多版本真实 DSH smoke

`npm run test:compat -- <dsh-version>` 是独立于 `npm test` 的隔离集成测试，需要 Node.js 24.22.3 与 `pnpm@11.28.5`。它在临时 `DSH_HOME` 和临时 `HOME` 中安装该版本的 `@deepseek-ai/dsh`，用 `--profile web --dump-config` 初始化 profile，装入本仓库的 npm tarball，并写入一个仅含当前格式 header 的合成 JSONL v4 会话；随后启动真实 DSH web 服务，用 token 换 dsh-auth cookie 并依次验证：

- 首页 HTML 包含插件的 `client.js` 引用，`state` 初始为空；
- `preview` 只返回这个合成会话且 `canDelete` 为真；
- `move` 后源目录消失、回收站条目与 manifest 出现；
- `restore` 后目录和状态复原；
- 再次 `move` 并通过 `/purge-batch/plan` + `/purge-batch` 批量删除后等待后台清理，状态回到 0、manifest v2 为空、队列、回收站目录与 journal 消失；
- 旧 `/purge` 路由仍可用，保留期设置可保存并在新移入条目上生成 `expiresAt`。

脚本不读取、不修改当前用户的 DSH profile；`DSH_COMPAT_KEEP_TMP=1` 可保留临时目录以便排查。`.github/workflows/compat.yml` 对 `0.2.2-rc.5`、`0.3.0-alpha.1`、`0.3.0-rc.1` 到 `0.3.0-rc.5` 的 7 个版本运行同一 smoke；目前仅作可见诊断，未设为必需检查。
