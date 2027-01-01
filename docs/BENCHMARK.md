# 性能压测与复现说明

本文说明「会话回收站」性能实测的造数方法、场景、指标口径、产物与复现方式。公开结果以 [assets/benchmark/summary.json](../assets/benchmark/summary.json) 和 README 的「性能实测」段为准。

## 范围与原则

- 测量对象是插件 Host 与本地 HTTP 接口。计时止于客户端收到并解析完可以更新列表的响应；桌面绘制与真实 DSH 兼容性由桌面验收与 compat smoke 覆盖。
- 只使用临时目录中的合成会话、图片和工作区。禁止读取、修改真实 DSH profile 或真实会话；不联网下载、不安装依赖、不启动生产 DSH。
- 单 Host、本机路径、Node.js `>=22.15.0` 内置模块与 `node --test`。压测脚本只负责造数与采集，删除仍由插件现有服务校验并执行。
- 原始数据（raw）只留在本地或 CI artifact，不进入 git、不进入 npm 包；公开摘要与图表由审核后的 raw 生成。

## 场景与配方

所有场景从 `mkdtemp` 临时根开始，每轮独立创建：

```text
<tmp>/dsh-recycle-stress-xxxx/
├── home/      # HOME / XDG 目录
├── tmp/       # TMPDIR / TMP / TEMP
├── dsh/       # DSH_HOME：session-recycle、attachments、storages
├── sessions/  # 会话根目录
└── sentinels/ # 工作区、用户原图、SQLite 哨兵
```

| 场景 | 规模 | 合成数据 |
| --- | --- | --- |
| 手动清空（标准日志） | 20 / 200 / 1000 / 2000 个已入回收站的会话 | 每个会话约 5 MB 合法 v4 JSONL 日志（合计约 100 MB / 1 GB / 5 GB / 10 GB）；100 个存活后台会话与 100 份 storage JSON |
| 清理期间响应（高背景） | 200 / 1000 / 2000 个目标会话 | 10000 个存活后台会话与 2000 份 storage JSON；对固定存活会话发预览请求、对状态接口发查询 |
| 历史版本对照 | 200 / 1000 / 2000 个目标会话，约 1 / 5 / 10 GB | 同一合成配方分别跑 v2.1.2（逐条删除）与 v3.0.2（批量删除），轮次交错 |

- 每个回收站条目含 1 个根会话，记录在 `trash/<itemId>/<project>/<session>/session.v4.jsonl`；manifest 通过 `ManifestStore` 写入。
- 共享图片被存活会话、storage JSON 引用；前 100 个目标会话各带一张独占图片；另置孤儿图片、工作区文件、用户原图与搜索索引哨兵，用于验证保留边界。
- 前 20 个目标会话带投影缓存文件，用于验证清理后的缓存与缓存文件不残留。
- 每次确认前先完成计划创建（新版）或列表预取（旧版）。手动清空场景的 `t0` 为发出最终确认请求前的单调时刻；历史对照的 `t0` 为旧版第一次确认或新版批量确认发出时刻。

## 指标口径

| 指标 | 定义 |
| --- | --- |
| 列表消失 | `tVisible - t0`：客户端完整收到并解析确认响应（含 `removedIds`）的时刻。20 条档预热后至少 120 次独立确认；大档每配方预热后 3 个正式轮次。 |
| 空间释放完成 | `tDrain - t0`：目标都已入队并离开持久化队列、最后一次队列保存成功返回的时刻。表示插件负责的文件已删除并完成记账，不等同于文件系统自由块变化。 |
| 清理期间响应 | 高背景场景下，清理窗口 `[t0, tDrain)` 内 `POST /preview`、`GET /cleanup-status`、`GET /state` 的 P95 与同轮空闲基线。探针以 50 ms 固定周期发请求，每路最多一个在途；空闲基线窗口至少 2 秒且每路至少 40 个完成样本。 |
| 额外峰值内存 | 清理窗口最大 RSS 减去同轮空闲 RSS 中位数，按 20 ms 采样。标为采样峰值，短峰可能漏采。 |
| 事件循环延迟 | Host 的 `monitorEventLoopDelay`（10 ms 分辨率），空闲与清理窗口分别读取；造数与预热不计入。 |
| 内部计数 | 队列保存次数、候选扫描次数、保留引用扫描次数、清理批次大小等仅写入 raw，用于辅助诊断。 |

- 百分位使用最近秩：`sorted[max(0, ceil(p × n) - 1)]`；偶数样本的中位数取中间两值均值。
- 小档（20 条）展示 P50/P95/P99；大档展示 P50/P95，P99 留空。默认 3 轮时 P95 为低样本描述值。
- 月响应统计先计算每轮 P95，再取合格轮次的中位数；每路每轮至少 20 个有效样本。样本不足或未测的点在图中省略，不补零、不外推。
- 公开图表与结果表对秒值保留 1 位小数、毫秒值取整展示；判定与原始统计仍用 raw 精度。

## 产物

| 路径 | 说明 |
| --- | --- |
| `.benchmark/<run-id>/raw.json` | 逐轮明细、探针样本、失败与超时证据。只留本地或 CI artifact，已被 `.gitignore` 忽略。 |
| `.benchmark/<run-id>/receipt.json` | 小体积运行回执（模式、目标 SHA、Node、通过/失败数等）。 |
| `.benchmark/history-<id>/history.json` | 历史版本对照原始记录（仅本地/CI artifact）。 |
| `assets/benchmark/summary.json` | 公开摘要，严格小于 20000 字节；含配方、目标版本与 SHA、环境、Node 与 zstd 能力、seed、样本数、三轮统计与正确性结论。 |
| `assets/benchmark/*.{light,dark}.svg` | 三张主图的浅色/深色版本，共六个确定性 SVG（约 8–20 KB，宽 860）。 |
| `README.md`「性能实测」 | 三张双主题图、结果表、正确性摘要、环境与复现命令。 |
| `docs/BENCHMARK.md` | 本文档，说明造数、指标、运行与复现方法。 |

## 复现命令

```bash
# 正确性快测（小型合成数据；CI 可调用）
npm run stress:quick

# 当前工作树基线测量（要求当前目录是干净的目标提交）
npm run stress:full -- --repeat 3 --seed 20261231 --target-ref HEAD

# 可选：历史版本对照（固定本地 tag v2.1.2 与 v3.0.2）
npm run stress:history -- --repeat 3 --seed 20261231 --sizes 200,1000,2000

# 汇总公开摘要（可附历史对照）
npm run benchmark:report -- \
  --input .benchmark/<run-id>/raw.json \
  --history .benchmark/history-<id>/history.json \
  --output assets/benchmark/summary.json

# 由公开摘要生成六个 SVG（输出目录默认为 assets/benchmark）
npm run benchmark:charts

# 默认测试包含图表/摘要/README 守卫
npm test
```

## 结果解读与限制

- 固定参考机、Node 版本与磁盘环境才能比较数值；跨机器、跨 Node 版本的数值不可直接对照。当前基线的实测环境、日期与目标 SHA 以 `summary.json` 和 README 为准。
- 合成日志是可校验的重复 JSONL 记录，用于比较不同版本在同一配方下的相对差异，不代表真实用户的分布。
- 测量包含本机 HTTP 回环、JSON 解析与队列等待；桌面绘制、真实 DSH 宿主调度与跨进程并发不在本基准范围内。
- 压测脚本使用公开 HTTP 接口与少量测试专用观测点；默认测试只运行小型守卫，不在默认 `npm test` 中运行大规模压测。
- 目前公开的基线结果覆盖手动清空与高背景响应；崩溃恢复、迁移与故障注入等正确性边界由仓库既有测试集覆盖，并将在后续压测阶段纳入同一报告口径。
