# Agent Note：Session 删除是永久的，并且会处理引用

Status: implemented

[English](2026-12-09-session-deletion.md) | 中文

## 问题

已存储的 Session 只能归档，无法删除。归档是可恢复的，并且只是把一行藏在筛选器后面；因此对于必须真正消失的对话——一次性测试、共享机器、私人转录——没有任何离开存储的路径。持久化 seam 没有删除能力，JSONL 后端没有清理产物的方法，SQLite 后端又在 fork 之间共享 segment 行。还有若干子系统各自持有 Session id 的引用：定时任务、IM 绑定、LiveShare 记录、CUA 授权、spill 的工具输出，以及客户端草稿。

## 决策

删除会永久移除存储的日志、Workspace 记账，以及本产品自己拥有的引用。产品决策如下：

1. 没有回收站，也没有撤销。操作只确认一次，且不可逆。
2. `origin` 为 subagent 的子孙随其来源一起删除；普通 fork 与 side 会话是独立 Session，保留。
3. SQLite 做逻辑删除。身份行、路由记录、冷归档与保留的 JSONL 导入源会被移除；segment、path、event 与派生行保留，因为 fork 共享它们，且 append-only schema 拒绝删除。回收字节需要离线重建存储。
4. 仍在运行工作的 Session 会被拒绝，绝不会被停止。回合、后台任务、子代理与活动提醒会在任何写入之前检查，客户端把拒绝呈现为只读报告，而不是“停止并删除”的选项。
5. 只有 owner 可以删除。在共享观众的部署里，该端点仅限 owner。
6. 共享资产保留：附件、Git 工作树和其他应用中的聊天历史不受影响。

分层：

- **Seam。** `SessionPersistence.delete(id)` 在移除任何内容之前先取得写所有权与后端租约，绝不解码日志，对不存在的 Session 返回 `false`。JSONL 后端一步把 Session 目录原子重命名为带 marker 的墓碑，然后移除它；墓碑内带 marker 文件，保留前缀防护确保合法 id 永远不会被判定为墓碑。SQLite provider 在移除保留的 JSONL 导入源之前检查所有权与读句柄，即使 header 损坏也按 id 删除身份行，并在每条路径上移除路由记录。
- **编排。** `SessionDeletion.deleteSession` 收集子树、逐目标检查活动、通过 `session/releasing` 释放空闲 Agent 并等待它们离开存储，然后先删子后删父。每个目标先执行 `session/deleting`（可等待的预清理），再删日志，在日志消失后立即发出 `session/deleted`，最后清理记账。先发通知很重要：只有注册表有恢复日志，schedule、API 列表与投影缓存没有；即使记账清理失败、调用返回 partial，这些消费者也必须知道会话已被删除。发射器会记录并兜住监听器异常，因此已提交的删除不会表现为失败。
- **恢复。** 移除日志之前，注册表在 `pendingMutation` 中持久化 `delete-session` 意图。启动时按已存日志判定：日志仍在说明删除未提交（只清除意图），日志已消失则补全记账清理，存储不可读则保留意图等待下次尝试。与删除无关的注册表操作不会解析正在进行的意图。
- **Remote 与客户端。** `workspace/deleteSession` 返回全部被删身份与稳定错误码（`workspace/session-active`、`session/live`、`session/in-use`、`session/delete-failed`、`session/delete-partial`、`session/delete-unsupported`）。客户端在确认框中说明保留边界，报告仍在运行的工作而不是提供停止选项，用数量提示收口部分删除，并让可重试的拒绝保持对话框打开并显示错误。
- **保留引用。** `session/deleting` 是“不得比 Session 活得更久”的引用的可等待钩子；`session/deleted` 是尽力而为的通知。随附组合实现了定时任务清理；IM 绑定、LiveShare 记录、CUA 授权、spill 文件与客户端草稿被记录为保留项，由挂载这些插件的一方负责。

## Alternatives considered

- **只做软删除。** 否决：需求是移除 Session，而不是再次隐藏它。
- **SQLite 物理回收。** 推迟：fork 共享 segment 行，且 append-only 触发器拒绝删除；逻辑删除已满足“查不到”，无需重写存储。
- **停止并删除。** 否决：隐式停止回合或提醒是另一项产品决策，会让破坏性操作触及用户并不打算丢失的工作。
- **仅按名字判定墓碑。** 否决：以墓碑前缀开头的合法 Session id 会被隐藏并清扫；marker 与保留前缀防护堵住了这个洞。
- **为每个消费者建立删除日志。** 本次否决：注册表意图覆盖存储层的崩溃窗口，各插件的引用在挂载该插件时由其自行清理。

## 后果

- 带有活动提醒的 Session 会被拒绝删除，直到提醒被停止或删除；确认文案已说明这一点。
- SQLite 存储在离线重建之前会保留被删 Session 的 segment 字节。
- 部分删除会报告已删内容，剩余记账通过意图保持可恢复。
- 默认组合会保留 IM 绑定、共享、CUA 授权、spill 文件与客户端草稿；契约写明这条边界，而不是承诺清理。

## Testing

seam 由两个后端共用的契约套件覆盖，另有后端专属测试覆盖墓碑判定、损坏 header、保留导入源与路由记录，包括“路由 marker 已删、行提交失败”后会话仍可列出并重试删除的崩溃窗口。编排测试覆盖顺序、级联、进行中拒绝、失败时保留意图、部分结果仍通知消费者、被兜住的监听器异常与释放拒绝。注册表测试覆盖两种日志状态下的意图恢复、不可读存储、Workspace 已消失的意图，以及注册表从未记账的 id。控制器测试钉住每个 Remote 错误码，客户端测试覆盖确认框、运行中报告、部分删除提示、可重试错误与导航的主视图清理。运行实例上的验收覆盖了新建会话与已归档会话。