# dsh-session-record-recycle 设计与边界

## 目标与视觉方向

目标是让删除会话成为可恢复、可确认、可解释的操作：在会话菜单里给出垃圾桶图标的「移入回收站…」入口，有阻止原因时先展示阻止原因，再让用户决定是否移入回收站；最终清理前再次明确「不可恢复」。

视觉沿用 DSH 的暗色/浅色主题：复用 `--dsw-alias-*` 设计令牌，不引入独立配色；操作层级用主按钮、次按钮与危险按钮区分，确认框包含焦点管理、Esc 关闭与错误/加载/空状态。删除确认框只显示当前会话标题和占用空间，不显示会话数、subagent 数量、成员明细或范围说明。单条永久删除确认框只显示“将永久删除‘<会话名>’会话。”和“此操作不可恢复，删除后将无法再恢复。”。回收站列表的每个条目采用“左侧标题/元信息，右侧操作按钮”的双列布局，长标题省略而不挤压按钮；列表条目只占两行高度，窄屏下按钮仍留在右侧。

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
| POST | `/purge` | 永久删除一个回收站条目 |
| POST | `/manage` | 检查处理结果，并请求 DSH 禁用或卸载会话回收站插件 |

POST body 是 JSON 对象，上限 64 KiB；只接受 `application/json`。字段做了类型、长度、ID 模式校验。

`state` 响应和写操作返回的回收站快照包含 `cleanup.status`。值为 `idle`（暂无清理记录）、`running`（清理中）、`retry-pending`（清理失败待重试，含 `pendingCount` 和 `nextRetryAt`）、`complete`（已清理且无待重试项）或 `unavailable`（暂时无法确认清理状态）。重试队列跨重载保留，完成提示只在处理过清理的插件实例中显示。回收站面板打开时会刷新进行中的清理状态。

预览令牌由成员会话的不可变元数据、修订/大小等信息做确定性摘要得出。确认时重算；若 pending 会话组在用户查看确认框期间发生变化（例如新增 subagent 或发生写入），将拒绝并让用户重新检查。令牌不是授权凭据，真正的准入仍依赖 owner 鉴权。

## 回收站与清单

数据默认位于 `<DSH_HOME>/session-recycle/`：

- `manifest.json`：版本 1，清单条目含 `id`、`rootId`、`rootLabel`、`deletedAt`、`sessionIds`、`members`（原始相对路径与大小）、`workspaceState`（成员关系、归档、置顶状态）。
- `trash/<itemId>/<project>/<session>/`：原封不动移动过来的会话目录。
- `journal.json`：多目录操作的事务日志；在 move/restore/purge 的不可逆步骤之前写入，操作完成后清除。
- `cleanup-backlog.json`：已提交的永久删除中，后台清理（投影缓存/独占图片）尚未完成的条目。独立于 journal，避免下一次 move/restore/purge 的事务日志覆盖旧条目的清理待办。

清单、事务日志和清理队列都通过临时文件 + fsync + rename + 目录 fsync 写入，文件权限 0600；不存在的清单视为空；坏 JSON、错误版本、缺字段、坏条目都拒绝并报告为 `invalid-manifest` 或 `invalid-cleanup-backlog`，不会猜测修复。

### 回收站列表的分页与性能

回收站面板使用纯客户端本地分页：`state` 和各类 mutation 的响应本来就返回完整条目数组，`paginateTrash` 只在客户端取当前页；不增加服务端分页协议。条目按 `deletedAt` 倒序（相同时按 `id`）排序，每页 20 条，界面只为当前页渲染 `.dsr-trash-item`，这样条目的 DOM 节点数不随回收站总量增长。

`.dsr-dialog--trash` 使用 flex 布局：标题、说明、多选工具栏、分页条、底部按钮固定，只有中间 `.dsr-trash-scroll` 滚动（可聚焦，`tabIndex=0`），因此翻页和滚动不会把「清空回收站」「关闭」滚出视野。`#dsr-dialog-description` 本身也必须设为 `display:flex; flex-direction:column; flex:1 1 auto; min-height:0` 的列容器，其余子项 `flex:0 0 auto`；否则滚动容器会被内容撑高，`overflow-y:auto` 没有可滚动的高度。页码状态保存在客户端的 `trashPage`，被夹紧到存在的页；恢复或彻底删除使末页消失后自动回退到最后一页，`openTrash()` 每次重新打开都回到第 1 页。该状态不进入 Host 的 `state()` 快照。

回收站支持多选：每条前面有复选框，工具栏提供「全选本页」「恢复选中」「彻底删除选中」「取消选择」和「已选 N 项」。`trashSelected` 只属于客户端，翻页时保留；恢复、彻底删除、刷新状态或撤销后剔除已经不存在的条目，`openTrash()` 和 `closeDialog()` 会清空选择。多选操作逐条调用 Host 的 restore/purge：成功的项更新 state 并移出选择，部分失败时保留失败项的选择并在面板顶部汇总错误。单个、选中和清空回收站确认成功后都回到回收站面板（不自动关闭），由用户点「关闭」或按 Esc 离开。

### 移入回收站

1. 重新计算删除组并校验预览令牌，验证每个会话目录是根目录下严格两层的真实目录；拒绝 symlink、根外路径、重复目录。
2. 确认组内没有活动会话（见下）。
3. 暂存 workspace 成员关系/归档/置顶状态；创建回收站条目目录并释放 live session（仅对已通过的会话执行，不调用 `agent.cancel`）。
4. 释放全部成员后再次检查整组活动。通过后先持久化 `move` journal，再依次把会话目录 rename 到回收站。中途失败会在进程内回滚已移动目录。
5. 持久化 manifest 即提交；随后移出 workspace 成员关系、通知客户端，最后清 journal。workspace 清理失败只会成为 warning，条目仍可恢复。
6. 如果进程在提交前崩溃，下一次 service 初始化会按 journal 把已搬走的目录放回原处。未提交的移入或恢复操作若遇到根目录变更或位置不明确，会停止回滚并报告 `journal-recovery-ambiguous`。提交后若工作区服务未就绪，保留 journal，允许读取状态，暂停新的移入、恢复和彻底删除，直到工作区记账可以补做。

### 恢复

按 manifest 中的相对路径把整组目录移回当前会话根目录。预检和每次 rename 前都检查目标，若项目父目录为符号链接或目标已被占用则拒绝恢复。rename 前写入 `restore` journal。确认每个成员都已移回原处后，持久化 manifest 即提交。随后恢复 workspace 成员关系、归档和置顶状态，仅移除已空的回收站条目目录。状态恢复失败或空目录清理失败作为 warning 返回。崩溃时未提交的 restore 会按 journal 放回回收站，已提交的会核对成员位置并补做 workspace 恢复。如果此时缺少 manifest，或成员位置与清单不符，插件会中止收尾并保留会话目录和 journal。

### 彻底删除

1. 扫描回收站条目目录中的图片引用（`attachmentId` 结构字段），得到候选哈希。
2. 先为投影缓存建立按会话与生命周期匹配的删除 tombstone，再写入版本 2、`phase: "ready"` 的 `purge` journal，其中记录候选哈希和成员生命周期信息。tombstone 建立失败时拒绝，不写 journal、不执行任何删除。若 journal 写入抛错，会读回磁盘确认它是否已保存；确认未落盘才回滚 tombstone 并清理日志，已经落盘则继续提交。
3. 删除回收站条目目录，持久化移除 manifest 条目（提交）。`/purge` 此时立即返回 `cleanupPending: true` 的早结果：`state` 已是提交后的快照，`removedImageCount` 为 0，`skippedImageCount` 为候选数，`warnings` 为空。`state()` 在 `cleanupPending` 时直接返回内存快照，不排队等后台扫描。
4. 同一串行队列的后台任务清理缓存行及 `<DSH_HOME>/storages/session_projcache/sessions/<sessionId>.json`，保留同 ID 下已属于其他生命周期的缓存。连续批量彻底删除时，各会话组仍逐组写入日志并提交，已提交条目的候选附件会先停靠到 `cleanup-backlog.json` 并合并为一次全量引用扫描与一次独占图片删除；批量到期重试同样合并为一次扫描。每次清理（含崩溃恢复和重试）都重新解析会话根目录，以流式读取与异步 zstd 解压扫描当前会话目录、其他回收站条目目录以及 `<DSH_HOME>/storages/**/*.json` 的引用。只删除无引用且对象文件哈希与路径哈希一致的 `<DSH_HOME>/attachments/v1/objects/<2位>/<64位>` 图片对象。扫描失败时保留图片。投影缓存删除 tombstone 仅在删除完成、无在途 `cache.write`、会话已不在 `dirty` 集合且保守宽限期（默认 10 分钟）满后才按需懒回收，避免迟到写入把已删缓存重新生成。
5. 后台收尾成功时清 journal。若返回 warning（例如扫描/解压/解析失败），保守保留候选图片，把条目（item 快照、候选哈希、attempts、nextRetryAt、lastWarnings）写入 `cleanup-backlog.json`，再清 journal。后台抛出意外异常时同样写队列并清 journal；若连队列也写不进去，则保留 journal 并在下次加载时由 `_recoverPurgeJournal` 重试。
6. 自动重试由 `startCleanupRetries()` 驱动：插件 `ctx.effect` 在加载时启动，立即检查一次，之后每 60 秒检查；只处理已到 `nextRetryAt` 的条目（首次失败 +30 秒，后续按 2 倍退避，封顶 6 小时；每个会话最多重试 10 次）。重试只重复幂等的投影缓存/图片清理，不会再动会话日志或 manifest；成功则从队列移除，失败则递增 attempts 并重排下次时间；超过 10 次仍失败时记录告警并移出队列不再处理，且该条目不会重现于回收站列表。回收站显示待重试数量，详细告警保存在 Host 日志。
7. 最终计数与 warning 通过 `waitForPendingCleanup()`（测试用途）或服务实例的 `lastPurgeCleanup` 读取。后台收尾期间后续 mutation 会排队等待，但 `state()` 仍可立即返回已提交快照。
8. 崩溃后，`ready` 日志先重建投影缓存 tombstone，成功后继续完成删除和清理。若日志来自已发布旧版（版本 1 且无 `phase`），清单可读且该条目的回收站目录已不存在时才补做清单提交和清理。目录仍存在、清单缺失或日志无法识别时，保留日志并报告错误。历史开发版本的 `preparing` 日志只清日志，不删除数据。收尾产生 warning 时，同样写入 cleanup backlog。

旧版插件无法读取版本 2 的永久删除日志。需要降级时，先在新版完成待处理事务。

**早返回不等于图片清理成功**：`purge` 的 HTTP 早结果不包含后台最终计数/警告；用户已在确认框同意永久删除，manifest 提交和目录删除才是不可逆提交点。若后台引用扫描失败，会保守保留图片并记录 warning，不会误删共享对象。

如果操作可能已经写入就绪日志，接口返回 `purge-outcome-unknown` 表示暂时无法确认删除结果。客户端会暂停同一批次并提示刷新回收站，Host 按事务日志确认实际状态。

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
- DSH 当前没有公开的"删除会话"API；插件使用 Host 服务、文件布局与受控的 runtime 内部状态。因此检测到不支持的存储布局时就明确阻止，而不是尝试猜结构。
- 同一 Host 进程中，指向同一回收站数据目录的插件实例共用任务队列。旧实例开始卸载后拒绝新请求，已排队的事务和后台清理结束后，新实例才读取清单和 journal。两次相同确认只有第一次成功。插件没有跨 Host 进程锁。
- 活动检查与 live session 释放之间、附件最终引用扫描与 unlink 之间仍存在理论上的 TOCTOU 窗口：DSH 没有公开的全局删除锁/原子 GC。插件在 flush 前后重新检查，并保守拒绝或保留图片；如另一进程/新轮次恰好在写入窗口内出现，不能提供数据库事务级的保证。
- 会话搜索的 SQLite 索引是可丢弃派生数据库；本插件不直接编辑它。DSH 的对账会在它的下一次 reconcile 时根据已有的持久化列表删除已消失会话的索引行。

## 权限边界

- 路由要求 owner principal。DSH 的旧 `connection.admit(req)` 路径也会再次验证 principal。
- 不注册任何 tool 或允许模型触发的操作。
- 请求体有大小上限，所有外部输入做型别/长度校验。
- 所有 sessionId 只用于匹配，不直接拼接到任何 shell 命令。
- 文件操作前以当前 `DSH_HOME` 的实际目录为边界，对回收站数据目录及其元数据文件（`session-recycle`、`manifest.json`、`journal.json`、`cleanup-backlog.json`）、回收站条目目录（`session-recycle/trash/<itemId>`）、投影缓存（`storages/session_projcache/sessions/<sessionId>.json`）和附件对象（`attachments/v1/objects/<2位>/<64位>`）的每一级父目录及末级目标做 `lstat`/`realpath` 校验，覆盖正常删除、崩溃恢复与后台重试三条路径；拒绝任何符号链接与越界路径，同时兼容 macOS 常见路径别名（如 `/var` → `/private/var` 或 `DSH_HOME` 本身经符号链接指向实际数据目录）。回收站清单的路径在读取时重新验证，防篡改。

## 测试

`npm test` 使用 Node 内置测试运行器；全部测试数据通过临时目录构造，不触碰真实 `~/.dsh`。

- `test/graph.test.js`：subagent 后代收集、fork/side/rewind 排除、排序、环/重复、令牌敏感性。
- `test/path-guard.test.js`：两层目录边界、symlink、路径越界、哈希对象路径。
- `test/manifest.test.js`：清单读写、0600 权限、坏清单拒绝、根/成员映射与字段校验、无临时文件残留。
- `test/attachments.test.js`：zstd/JSONL 读取、结构引用扫描、storages 扫描、独占对象删除的安全条件。
- `test/service.test.js`：preview/move/restore/purge 全流程、活动判断（含 flush 后重新检查）、事务回滚、workspace 状态、manifest 损坏、扫描 fail-closed、共享图片保留、投影缓存 tombstone、卸载后保留、以及八种崩溃恢复路径和缺失 activity waterfall 的 fail-closed 行为。
- `test/index.test.js`：owner 鉴权、旧 connection.admit、请求解析、错误映射、HTTP 全链路，以及卸载/更新事件不会清空回收站。
- `test/client.test.js`：ModuleLoader 入口、slot 注册、确认/恢复/彻底删除的客户端状态机、Toast 计时与粘滞警告、菜单/弹层实际渲染结果、回收站本地分页（每页 20 条、排序、末页回退、焦点与滚动容器样式）、多选状态/批量恢复/批量彻底删除及成功后保持面板。
- `test/review-regressions.test.js` 覆盖 journal 故障、会话根目录搬迁、工作区状态、活动复查、投影缓存生命周期与兼容矩阵一致性。

当前基线为 168 个用例全部通过（`npm test`）。新增或修改行为时同时更新相应测试与本文档。

### 多版本真实 DSH smoke

`npm run test:compat -- <dsh-version>` 是独立于 `npm test` 的隔离集成测试，需要 Node.js 24.22.3 与 `pnpm@11.28.5`。它在临时 `DSH_HOME` 和临时 `HOME` 中安装该版本的 `@deepseek-ai/dsh`，用 `--profile web --dump-config` 初始化 profile，装入本仓库的 npm tarball，并写入一个仅含当前格式 header 的合成 JSONL v4 会话；随后启动真实 DSH web 服务，用 token 换 dsh-auth cookie 并依次验证：

- 首页 HTML 包含插件的 `client.js` 引用，`state` 初始为空；
- `preview` 只返回这个合成会话且 `canDelete` 为真；
- `move` 后源目录消失、回收站条目与 manifest 出现；
- `restore` 后目录和状态复原；
- 再次 `move` 并 `purge` 后等待后台清理，状态回到 0、manifest 为空、回收站目录与 journal 消失。

脚本不读取、不修改当前用户的 DSH profile；`DSH_COMPAT_KEEP_TMP=1` 可保留临时目录以便排查。`.github/workflows/compat.yml` 对 `0.2.2-rc.5`、`0.3.0-alpha.1`、`0.3.0-rc.1` 到 `0.3.0-rc.5` 的 7 个版本运行同一 smoke；目前仅作可见诊断，未设为必需检查。
