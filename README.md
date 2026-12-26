# dsh-session-record-recycle

给 DSH 的会话右键菜单增加「移入回收站…」，把会话及其递归 subagent 后代移入可恢复的回收站；用户可以恢复，也可以在二次确认后彻底删除。

![将会话移入回收站的确认对话框](assets/screenshot-delete-dialog.png)

> 社区插件，不是 DeepSeek Harness 官方组件。要求 DSH `>=0.2.2-rc.5 <0.3.0-0 || >=0.3.0-alpha.1`（7 个兼容矩阵版本均已实测：`0.2.2-rc.5`、`0.3.0-alpha.1`、`0.3.0-rc.1`、`0.3.0-rc.2`、`0.3.0-rc.3`、`0.3.0-rc.4`、`0.3.0-rc.5`），处理 JSONL v4 会话；升级 DSH 后请先跑测试并验证。

## 快速开始

安装：

```bash
dsh plugin --profile <name> add dsh-session-record-recycle
```

`<name>` 是当前 DSH profile 名（例如 `desktop`）。

> **升级可以直接走插件详情页的「版本 → 更新」入口。** 卸载、禁用或更新插件都不会清空回收站；已移入的会话仍留在本地，重新安装后可继续恢复或彻底删除。要永久删除，请在插件内手动清空回收站或彻底删除对应会话，并等待后台清理完成。

本地开发与测试：

```bash
npm test
```

安装到当前 profile：

- 用 DSH 的 `plugin_manager` 执行 `install_bundle`，目标为本仓库所在目录。
- 安装后确认 `application: applied`。

当前验证基线：DSH `0.3.0-rc.5`、Node `v24.22.3`。

## 使用

1. 在会话行上右键（或点「…」），点带垃圾桶图标的「移入回收站…」。
2. 插件检查删除组；确认框展示当前会话标题、占用空间及阻止删除的原因，不显示后代数量、成员明细或范围说明。
3. 点「移入回收站」；之后可从回收站恢复或彻底删除。
4. 删除后 Toast 提供「查看」和「撤销」，3 秒后自动消失；如果有清理 warning，Toast 不自动消失并可在「查看 N 条警告」中展开；侧栏底部始终显示「会话回收站（N）」（空时为 0）。
5. 在回收站面板可以单独「恢复」或「彻底删除」，也可以勾选条目执行「全选本页」「恢复选中」「彻底删除选中」「取消选择」。单个/多选彻底删除前会显示「确认永久删除会话？」/「确认永久删除选中的会话？」；清空时为「确认永久删除回收站内的全部会话？」。确认成功后仍停留在回收站面板，由用户自行关闭；确认后才清理数据。
6. 彻底删除在 manifest 落盘后立即返回界面；全量引用扫描和独占图片对象清理由后台串行队列继续。后台清理失败不会回滚已提交的删除，会保留候选图片并写 warning 日志。

## 删除范围

移入回收站时：

- 当前会话 + 递归的 `subagent` 后代会话目录；
- 移出 workspace 的成员关系，并暂存归档/置顶状态以便恢复；
- 回收站位于 `<DSH_HOME>/session-recycle/`（默认 `~/.dsh/session-recycle/`），包含 manifest 和会话目录。

彻底删除时额外清理：

- 回收站中的会话目录；
- `<DSH_HOME>/storages/session_projcache/sessions/<sessionId>.json`；
- 仅被该删除组引用、且仍存在于 `<DSH_HOME>/attachments/v1/objects/` 的图片对象；
- 若扫描到其他会话、其他回收站项或 storages JSON 仍引用同一图片，则保留。

始终不会触碰：

- 工作区里的源码、文档、未提交修改或 Git 历史；
- 用户原图、上传的普通文件附件（`attachments/v1/files`、`file-objects`）；
- fork、side、rewind 会话；
- 仍被其他会话共享的附件对象；
- 与本次会话无关的孤儿文件（不自动回收）。

删除组中任一成员存在活动轮次、运行中 agent、busy 状态或 workspace session activity 时，整组拒绝删除，插件不会替用户停止任务。只支持当前 JSONL v4 格式；其它版本、迁移中、非 JSONL 位置等情况都会明确阻止并保持原样。

## 安全

- 只在 Host 注册 `owner` 鉴权的 HTTP 路由，调用方必须是本地 `owner` principal；没有向模型暴露删除工具。
- 文件操作限定在 DSH 数据目录与严格校验过的会话目录内，拒绝 symlink 与越界路径。
- 预览令牌把确认框的结果与会话组当时的状态绑定；状态变化后须重新检查。
- 多目录操作先写 `journal.json`；崩溃后的下一次初始化会按日志回滚未提交的移动或续完已确认的彻底删除。
- 操作在当前 Host 内串行执行。插件不提供跨进程锁，不建议同时用两个 DSH Host 操作同一 profile。

更完整的限制（包括活动检查与文件系统操作之间的固有 TOCTOU 窗口、只支持 JSONL v4、SQLite 索引与自动恢复插件的边界）见 [docs/DETAIL.md](docs/DETAIL.md)。安全问题请按 [SECURITY.md](SECURITY.md) 私下报告；隐私与本地数据见 [PRIVACY.md](PRIVACY.md)。

## 配置

无需用户配置。插件的数据目录跟随 DSH 的 `DSH_HOME`（缺省 `~/.dsh`）。

卸载、禁用、更新或重载插件都不会自动清空或恢复回收站，也不会触发彻底删除。回收站数据仍保存在 `<DSH_HOME>/session-recycle/`，重新安装并启用插件后可继续恢复或彻底删除。若希望在卸载前清理，请在回收站面板内主动清空或彻底删除，并等待后台清理完成；直接删除 DSH 数据目录会连同其他 DSH 数据一起移除。

## 开发与测试

- `npm test`（需要 Node.js `>=22.15.0`）：单元测试 + HTTP 路由测试 + 临时目录集成测试。
- 测试不触碰真实会话：全部使用 `test/helpers.js` 创建的临时 DSH 数据目录。
- 当前 130 个用例全部通过，覆盖崩溃恢复、投影缓存迟到写入、活动竞态、鉴权、路径边界、附件引用、客户端渲染/状态机、回收站本地分页、多选批量恢复/彻底删除、卸载后保留和 engines 范围。
- `npm run test:compat -- <dsh-version>`：在临时 `DSH_HOME` 中安装该版本的真实 DSH，从本仓库的 npm tarball 安装插件，并跑 preview → move → restore → move → purge 的隔离 smoke。需要 Node.js 24.22.3 和 `pnpm@11.28.5`；不读取或修改当前 DSH profile。
- `.github/workflows/compat.yml` 对 7 个版本（`0.2.2-rc.5`、`0.3.0-alpha.1`、`0.3.0-rc.1` … `0.3.0-rc.5`）跑同一 smoke。它目前是可见诊断，未设为必需检查。

更完整的设计、数据布局、失败语义与限制见 [docs/DETAIL.md](docs/DETAIL.md)。

## 许可证

MIT
