# 性能压测规范与复现说明

本文档是「会话回收站」后续性能压测的**可复用规范**：造数方法、场景、指标口径、图表规范、对比规则与产物格式以本文为准。公开结果以 [assets/benchmark/summary.json](../assets/benchmark/summary.json) 和 README 的「性能实测」段为准。

> 本文是参考规范，不是必须执行的研发流程或 CI 门禁。只在需要做性能压测/版本对比时按本文执行；不需要为普通改动强制跑压测，也不要求把压测接入 PR 流水线。

## 压测规范（spec-v1）

### 1. 定位与使用方式

- **当前规范版本：`spec-v1`**，对应固定配方 `p3-v1`（手动清空与响应）和 `p3-history-v1`（历史版本对照）。
- 做新一次压测时，优先直接复用当前固定配方与指标，不临时改口径、规模或数据量。
- 只做内部基线/回归验证：跑 `stress:full`（可在需要时加 `stress:history`）并保留 raw 即可。
- 更新公开 `summary.json` 与六张 SVG：`benchmark:report` **必须**通过 `--history "$history_path"` 传入历史原件。可重跑 `stress:history`，或复用与主基线 raw 在同一参考机上按相同环境采集口径留存的 `history.json`。报告校验完整的主基线轮次和固定历史配对，失败时保留已有摘要。随后运行 `benchmark:charts` 并由 README「性能实测」段记录环境、日期、SHA、样本数与结论。
- `stress:history` 使用下表指定的固定标签。
- 正确性快测（`stress:quick`）只用于小型冒烟，不产出性能结论，也不使用性能阈值。

### 2. 固定配方

| 项目 | 固定值 |
| --- | --- |
| seed | `20261231` |
| 单会话日志 | 约 5 MB 合法 v4 JSONL（实际字节记入摘要） |
| 手动清空规模 | 20 / 200 / 1000 / 2000 个会话（约 100 MB / 1 GB / 5 GB / 10 GB） |
| 标准背景 | 100 个存活后台会话 + 100 份 storage JSON |
| 手动清空轮次 | 预热 1 轮；20 条档正式 120 次独立确认；200/1000/2000 档正式 3 轮 |
| 响应场景规模 | 200 / 1000 / 2000 个目标会话 |
| 响应背景 | 10000 个存活后台会话 + 2000 份 storage JSON |
| 响应轮次与探针 | 预热 1 轮 + 正式 3 轮；50 ms 固定周期，每路最多一个在途；空闲窗口至少 2 秒且每路至少 40 个完成样本；清理窗口 `[t0, tDrain]` |
| 响应采样门槛 | 每路每轮分别要求清理期与空闲期各至少 20 个有效样本。两侧均达标才纳入该路聚合。图②仅绘制 `rounds >= 3` 且该侧 `n >= 20 × rounds` 的点，缺测不补零 |
| 历史对照 | 固定本地 tag `v2.1.2`（`ba94160f3da0a77e27692624911fbd4272ddfa05`，逐条删除）与 `v3.0.2`（`0799b5a68defce31bc9763877b635c9ee26c3e14`，批量删除）；200 / 1000 / 2000 档，预热 1 轮 + 正式 3 轮，轮次交错，100 ms 周期读取 `/state` |
| 统计口径 | 最近秩百分位 `sorted[max(0, ceil(p × n) - 1)]`；偶数中位数取中间两值均值；响应先算每轮 P95 再取合格轮次中位数 |
| 展示与判定 | 图①及 README 的列表消失毫秒值取整展示。图表与 README 的秒值保留 1 位小数。图②与 README 响应毫秒值保留 1 位小数，图②整数省略 `.0`。摘要毫秒值最多保留 2 位小数，回归判定按 raw 记录的 0.01 ms 精度。 |

### 3. 固定指标集

公开渠道按下表取数。定义见[指标口径](#指标口径)。

| 指标 | `summary.json` | SVG | README「性能实测」 |
| --- | --- | --- | --- |
| 列表消失 | 各档 P50、P95 和样本数，20 条档另给 P99 | 图① P50、P95 和样本数 | 主基线表只列 P95 |
| 空间释放完成 | 各档中位数、最短–最长与样本数 | 图①中位数、最短–最长和样本数 | 主基线表列中位数、最短–最长 |
| 清理期间响应 | 各档各路空闲与清理期 P95、样本数、合格轮数及逐轮清理期 P95 | 图②空闲与清理期 P95、轮数 | 响应表列三路空闲与清理期 P95，表前说明轮数 |
| 历史对照总耗时 | 两版各档中位数、最短–最长、样本数及版本 SHA | 图③中位数、最短–最长和样本数 | 嵌入图③ |
| 额外峰值内存 | 中位数、最大值与样本数 | — | — |
| 环境与来源 | OS、CPU、磁盘、块大小、Node、zstd 能力、目标 SHA、日期、seed、配方与复现命令 | — | 环境行列出临时卷块大小并链接公开摘要，复现步骤记录被测与工具 SHA |
| 正确性 | 误删、共享图片保留率、目标残留，另留崩溃恢复和迁移字段（未测为 `null`） | — | 报告误删、保留率、残留，另说明既有正确性测试 |

### 4. 基线与版本对比规则

- 只有在**同一参考机、同一 OS/CPU/磁盘/文件系统、同一 Node 与 zstd 能力、同一配方与 seed、同一轮次**下的结果才可直接比较；跨机器或跨 Node 版本只记录数值，不作回归结论。
- 当前脚本**没有 `--baseline` 自动判定 CLI**，性能回归判定基于两份 `raw.json` 人工或外置比对。轮次或报告校验失败时 CLI 返回非零退出码。`stress:full --target-ref` 当前只接受等于干净 `HEAD` 的提交，测历史/其他提交需先切到对应干净提交再跑。
- 基线取参考机上已审核的 raw，记录 `recipeId`、被测目标 SHA、harness 工具 SHA、环境、日期、run-id 与 raw 文件摘要；基线 raw 不提交到公开仓库，保存在维护者本地或受控 artifact 位置。
- 比较口径：baseline 与 candidate 各自按固定配方聚合正式轮次，范围（min–max）用于辅助看波动。
- 主判定范围：200 / 1000 档的列表消失（P50）与空间释放完成（中位数），以及同档高背景三路清理期响应 P95；2000 档与 20 条档作为报告与辅助观察；内存与事件循环延迟仅作趋势诊断，不作阈值判定。
- 判定阈值：`(candidate - baseline) / baseline > 0.30` 判为性能回归；**恰好 30% 视为通过**。基线为零、样本不足或环境不一致时标为不可比较，不返回百分比。
- 对比时同时记录两侧目标 SHA、各自的 harness SHA、recipeId、环境、样本量与每轮原始值；至少保留直到该次结论复核完成。
- 无同机基线或参考机/Node 升级时，须在新参考机上成对重跑基线 SHA 与候选 SHA 建立新基线，禁止把旧机器/旧 Node 数值直接搬用。
- 配方或测量/统计/判定口径发生变化（规模、数据量、后台规模、seed、预热/重复轮次、探针周期、统计或判定阈值）时，必须升级 `recipeId`（例如 `p3-v2`）并重新建立基线，禁止新旧配方混算。仅调整图表视觉呈现（配色、字体、版式）不改变测量与统计口径，无需升级 `recipeId` 或重跑基线，但须同步更新渲染器、正式图表、守卫测试与 `CHANGELOG.md`。

### 5. 图表规范（Console 仪器面板，2027-01-01 定稿）

**定位与生成流程**：公开图表固定为三张图 × 浅色/深色 = 六个确定性 SVG，由 `scripts/render-benchmark-charts.mjs` 从 `assets/benchmark/summary.json` 生成。`summary.json` 由 `benchmark:report` 从 `raw.json` 与历史对照原件生成；六张 SVG 必须能由正式渲染器从该摘要逐字节重新生成。禁止手工修改 `summary.json`、SVG 或脱离 `summary.json` 改写 README 数值。修改视觉方案需先评审，再同步更新渲染器、正式六图、守卫测试与 `CHANGELOG.md`。

**画布与格式**：

- 宽 860，自然高度；每个 SVG 约 8–20 KB；UTF-8/LF；原子写入。
- 每个 SVG 含 `<title>`、`<desc>` 与 `role="img"`；仅使用系统字体栈（`system-ui` / `PingFang SC` / `Microsoft YaHei`；测量值用等宽字体栈）。
- 无外部字体、脚本、位图、渐变、`url()` 或 `<style>`；确定性输出（无时间/随机数/本机路径）。

**三张图的数据映射**：

1. **图① `cleanup-timing`（列表消失与空间释放）**：顶部共享表头列出会话数、数据量、`n`；上方为列表消失 P50/P95（ms，低样本 P95 加 `†`），下方为空间释放中位数点、最短–最长范围与文字（s）；横轴按会话数升序；两面板独立零起点；不显示 P99；固定配方大档的 P95 标注低样本说明。
2. **图② `responsiveness`（清理期间的响应）**：高背景场景每档三行「会话操作预览 / 清理进度查询 / 回收站列表刷新」；清理期间用实心圆点、空闲参考用空心圆环，共享同一毫秒标尺；每档标出背景和已绘制点共用的轮数。绘制按固定配方的「响应采样门槛」执行，并在脚注注明。
3. **图③ `version-comparison`（逐条删除与批量删除）**：`v2.1.2` 逐条删除与 `v3.0.2` 批量删除；零起点的水平条形表示中位数，上方须线与左侧区间文字表示最短–最长。中位数文字在条形右侧，放不下时位于条形下方并与条形右端对齐。每档样本数在右上方。只画两版均 `n >= 3` 的档位。

**主题令牌**：

| 令牌 | 浅色 | 深色 | 用途 |
| --- | --- | --- | --- |
| `paper` | `#F5F6F4` | `#161B21` | 画布 |
| `panel` | `#FFFFFF` | `#1D242C` | 面板 |
| `panel2` | `#ECEFEC` | `#13181E` | 表头色带 / 深色内嵌 |
| `ink` | `#1E242B` | `#F2F4F6` | 主文字 |
| `ink2` | `#444E5A` | `#C8D0DA` | 次文字 |
| `muted` | `#5E6A78` | `#94A0AE` | 说明 / 刻度 |
| `rule` | `#D6DCE3` | `#333D49` | 分隔线 / 网格 |
| `rule2` | `#B7C1CC` | `#4A5767` | 次轴线 |
| `axis` | `#8B97A5` | `#5A6878` | 零轴 |
| `series1` | `#2E6FB4` | `#7BB6F2` | 冷蓝：清理期间 / 新版 / 典型值 |
| `series2` | `#A9661F` | `#F0B35C` | 琥珀：旧版 / P95 |
| `idle` | `#65768A` | `#9BA8B8` | 空闲参考 |
| `interval` | `#3C4A5A` | `#B5C1CE` | 范围线 |
| `connector` | `#AEBAC7` | `#556477` | 对照连接线 |

- 语义：冷蓝 = 清理期间 / 新版 / 典型值（P50、中位数）；琥珀 = 旧版 / P95。**每个数据点位的数值文字颜色必须与对应点位/图形标记完全一致，不能出现点位是彩色而数值文字是墨色或别的颜色**：
  - 图①：P50 圆点与 P50 数值用 `series1`；P95 菱形与 P95 数值用 `series2`；空间释放中位数点与中位数数值用 `series1`；范围线与范围文字用 `interval`。
  - 图②：清理期间实心点与对应数值用 `series1`；空闲参考空心环与对应数值用 `idle`。
  - 图③：旧版条形与中位数文字用 `series2`，新版条形与中位数文字用 `series1`；两版的范围线与范围文字用 `interval`。
  - 例：出现「200 条：4.9 s → 2.6 s（-46%）」时，`4.9 s` 文字颜色必须与旧版点位/条形颜色一致，`2.6 s` 文字颜色必须与新版点位/条形颜色一致；两者各用各自颜色，身份由颜色 + 形状（圆/菱形/空心环/条形）共同编码。
  - 图例文字、坐标轴刻度、脚注、`n`、标题等非数据点说明保持 `ink` / `ink2` / `muted`；派生差值（如 `-46%`）暂用中性色。
- 无阴影、渐变、3D、饼图或纯装饰元素；网格只做定位。
- 字号层级：主标题 38、面板标题 26、数据主标签 20–23、表头数字 31、刻度与行标签 18–21、说明与元信息 16–17（最小 16 SVG 单位）；关键数据与刻度保持在窄屏仍可读，长说明放正文。
- 对比度：正文文字 ≥ 4.5:1，数据标记相对背景 ≥ 3:1；浅色/深色两套几何与文本完全一致，仅替换颜色令牌。
- 文案：中文对外词汇；禁止出现 `manifest`、`journal`、`worker`、`epoch`、`subagent`、`清理组数`、`图片数量`；不出现绝对路径、用户名或 `示例数据` 水印；缺测/样本不足点不绘制、不补零、不外推。

**守卫测试**（`test/benchmark-report.test.js`）要求正式摘要、六图及 README 实测段存在。测试校验摘要输入与历史配对、CLI 失败时不写出或覆盖、响应按轮采样门槛及公开命令脱敏。图表校验包括真实摘要逐字节重渲染、体积 8–20 KB、主题令牌与对比度、浅深几何一致、缺测省略、两套主题下数据文字与对应标记同色及图③备用位置、非法输入、禁用词和外部资源。README 守卫覆盖图引用、用词、产品截图位置及主基线与工具来源的复现命令。打包守卫实际读取 `npm pack --dry-run --json --ignore-scripts` 的文件清单，要求包含 7 个 benchmark 资产与 `docs/DETAIL.md`、`docs/BENCHMARK.md`，并排除 `docs/design/`、`.benchmark/`、`scripts/` 和 `test/`。

### 6. 产物与仓库规则

- `raw.json`、`receipt.json`、`history.json`、临时目录与基线原件只留在本地或 CI artifact，不进入 git、不进入 npm 包。
- `assets/benchmark/summary.json`（< 20000 字节）与六张 SVG 是唯一公开结果；`summary.json` 由 `benchmark:report` 从 raw（及历史对照）生成，六张 SVG 必须由正式渲染器从该摘要确定性重新生成，守卫测试逐字节比对。
- 图表、摘要禁止手工修改；README 数值必须与 `summary.json` 一致，不得脱离摘要独立改写；涉及对外发版口径变更时同步 `CHANGELOG.md`。
- 文档与报告中的环境信息只保留 OS/CPU/磁盘/块大小/Node/zstd/seed/样本数等复现所需信息，不写入真实 profile、会话 ID、本机用户名或绝对路径。
- `docs/design/`、`.benchmark/`、参考机私密标识与基线 raw 不进入公开仓库与 npm 包。

## 场景与造数细节

所有场景从 `mkdtemp` 临时根开始，每轮独立创建：

```text
<tmp>/dsh-recycle-stress-xxxx/
├── home/      # HOME / XDG 目录
├── tmp/       # TMPDIR / TMP / TEMP
├── dsh/       # DSH_HOME：session-recycle、attachments、storages
├── sessions/  # 会话根目录
└── sentinels/ # 工作区、用户原图、SQLite 哨兵
```

各场景规模、数据量、后台负载和轮次见[固定配方](#2-固定配方)。响应探针对固定的存活会话发预览请求。

- 每个回收站条目含 1 个根会话，记录在 `trash/<itemId>/<project>/<session>/session.v4.jsonl`；manifest 通过 `ManifestStore` 写入。
- 共享图片被存活会话、storage JSON 引用；前 100 个目标会话各带一张独占图片；另置孤儿图片、工作区文件、用户原图与搜索索引哨兵，用于验证保留边界。
- 前 20 个目标会话带投影缓存文件，用于验证清理后的缓存与缓存文件不残留。
- 每次确认前先完成计划创建（新版）或列表预取（旧版）。手动清空场景的 `t0` 为发出最终确认请求前的单调时刻；历史对照的 `t0` 为旧版第一次确认或新版批量确认发出时刻。
- 临时卷应为最大档和后台数据预留至少 15–20 GB 可用空间。公开结果应基于可长期追溯的提交 SHA，避免 squash 后只剩悬空 SHA。

## 指标口径

计时使用控制器的单调时钟 `performance.now()`。统计方式、采样与展示精度见[固定配方](#2-固定配方)。

| 指标 | 定义 |
| --- | --- |
| 列表消失 | `tVisible - t0`。发出最终确认请求后，到客户端完整收到并解析带 `removedIds` 的确认响应。默认大档 P95 为低样本描述值，大档 P99 留空。 |
| 空间释放完成 | `tDrain - t0`。目标都已入队并离开持久化队列，最后一次队列保存成功返回时停止计时。该值衡量插件负责的文件删除与记账。 |
| 清理期间响应 | 高背景场景下 `POST /preview`、`GET /cleanup-status`、`GET /state` 在清理窗口内的 P95 与同轮空闲基线。 |
| 历史对照总耗时 | 从旧版第一次确认或新版批量确认发出，到轮询 `/state` 首次观察到 `totalItems === 0` 且 `cleanup.status` 为 `complete` 或 `idle`。这项观测值与 `stress:full` 的 `tDrain` 口径不同，两者不直接相减。 |
| 额外峰值内存 | 清理窗口最大 RSS 减同轮空闲 RSS 中位数，按 20 ms 采样，短峰可能漏采。 |
| 正确性 | 硬指标为误删 0、共享图片保留 100%、目标残留 0。崩溃/重启恢复、迁移与故障路径由仓库的正确性测试验证。 |
| 事件循环延迟（仅 raw） | Host 的 `monitorEventLoopDelay`（10 ms 分辨率），分别统计空闲和清理窗口，排除造数与预热。 |
| 内部计数（仅 raw） | 队列保存次数、候选扫描次数、保留引用扫描次数、清理批次大小、清理 backlog 保存调用次数用于诊断。`queueBytes`、`epochChanges` 尚未采集，保留为 `null`。 |

## 产物

| 路径 | 说明 |
| --- | --- |
| `.benchmark/<run-id>/raw.json` | 逐轮明细、探针样本、失败与超时证据。只留本地或 CI artifact，已被 `.gitignore` 忽略。 |
| `.benchmark/<run-id>/receipt.json` | 小体积运行回执（模式、目标 SHA、Node、通过/失败数等）。 |
| `.benchmark/quick-<id>/raw.json` | `stress:quick` 冒烟结果；不生成 `receipt.json`，不产出性能结论。 |
| `.benchmark/history-<id>/history.json` | 历史版本对照原始记录（仅本地/CI artifact）。 |
| `assets/benchmark/summary.json` | 公开摘要，严格小于 20000 字节；含配方、目标版本与 SHA、环境、Node 与 zstd 能力、seed、样本数、三轮统计与正确性结论。 |
| `assets/benchmark/*.{light,dark}.svg` | 三张主图的浅色/深色版本，共六个确定性 SVG（约 8–20 KB，宽 860）。 |
| `README.md`「性能实测」 | 三张双主题图、结果表、正确性摘要、环境与复现命令。 |
| `docs/BENCHMARK.md` | 本文档，压测规范与复现方法。 |

## 复现命令

从 Git 源码 checkout 的根目录开始。压测脚本随源码提供，npm 包包含公开压测文档与资产。先确保本地有被测提交和工具版本。以下示例使用发布后的 `v3.0.3`，发布前将 `harness_ref` 改为已包含脚本的工具提交 SHA。请为临时卷预留[造数所需空间](#场景与造数细节)。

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

`a44608f` 缺少压测脚本。上述归档只提取 `scripts/stress-recycle.mjs` 和 `scripts/lib/`，两个路径在基线提交中均未跟踪。`full` 要求 `--target-ref` 解析为工作树的 `HEAD`，并用 `git status --porcelain --untracked-files=no` 检查跟踪文件，因此提取出的工具不会改变被测目标或导致脏树校验失败。保留 `provenance.txt` 与 raw，分别用 `target_sha`、`harness_sha` 追溯被测目标与工具版本。旧基线原件记录了被测 SHA，历史归档未单独记录当时的工具 SHA。

使用同一台机器和同一 Node 版本，在工具提交的源码工作树读取固定历史标签。以下命令接续上面的新建临时工作树，两个 glob 各对应刚生成的一次运行。

```bash
harness_tree="$scratch/harness"
git worktree add --detach "$harness_tree" "$harness_sha"
(cd "$harness_tree" && npm run stress:history -- --repeat 3 --seed 20261231 --sizes 200,1000,2000)

set -- "$baseline_tree"/.benchmark/run-*/raw.json
raw_path="$1"
set -- "$harness_tree"/.benchmark/history-*/history.json
history_path="$1"
(cd "$harness_tree" && npm run benchmark:report -- \
  --input "$raw_path" --history "$history_path" --output assets/benchmark/summary.json)
(cd "$harness_tree" && npm run benchmark:charts && npm test)
```

`report` 在写公开摘要前检查 `full` 原件的实测日期、环境字段、预热、正式轮次和正确性。历史原件须满足固定配方并与主基线匹配 seed、正式轮数和环境。报告还会核对两版 SHA、逐轮工作负载及统计。原始命令留在 raw，公开摘要按配方生成复现命令，使用默认输出目录。

复用留存的 `history.json` 时，环境字段须和 `raw.json` 一致。新采集器单独记录 `kernelRelease`，并在可取得时将 macOS 产品版本写入 `os`。缺少 `kernelRelease`、以 Darwin 内核版本填写 `os` 的旧历史原件可与同口径的旧 raw 配对。将这类旧 history 与新 raw 混用会被报告的环境校验拒绝。

测量带脚本的当前源码提交可在其干净工作树运行 `npm run stress:full -- --seed 20261231 --target-ref HEAD`。小型合成数据正确性冒烟可单独运行 `npm run stress:quick`。

## 结果解读与限制

- 固定参考机、Node 版本与磁盘环境才能比较数值；跨机器、跨 Node 版本的数值不可直接对照。当前基线的实测环境、日期与目标 SHA 以 `summary.json` 和 README 为准。旧原件记录的是 Darwin 内核版本，未采集 macOS 产品版本。旧磁盘类型来自根卷，4096 B 块大小来自临时卷。新采集分别记录 macOS 产品版本（可取得时）与内核版本，并从压测临时卷获取磁盘类型和块大小。
- 合成日志是可校验的重复 JSONL 记录，用于比较不同版本在同一配方下的相对差异，不代表真实用户的分布。
- 测量包含本机 HTTP 回环、JSON 解析与队列等待；桌面绘制、真实 DSH 宿主调度与跨进程并发不在本基准范围内。
- 压测脚本使用公开 HTTP 接口与少量测试专用观测点；默认测试只运行小型守卫，不在默认 `npm test` 中运行大规模压测。
- 崩溃恢复、迁移、故障注入等正确性边界由仓库既有测试集覆盖；`stress:quick` 目前是清空冒烟，完整的压测内故障矩阵尚未迁入 harness。
