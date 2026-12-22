# Nova 桌面交接的 Vega 后端

桌面交接入口仍在 Nova。Vega 复用现有对外 MCP 的 Streamable HTTP 地址、连接令牌和 Bot / 群聊归属；有授权的标准 MCP 客户端可通过普通 `tools/list` 和 `tools/call` 发现及调用交接工具。Vega 不增加菜单、按钮、设置页或确认步骤。

## 文本交接，不强求 Git 仓库

交接本质上是**带上下文的文本信息**（任务说明、结论、待办、证据，以及可选的仓库地址与分支名）：

- **无 Git 仓库直接视为正常任务**：Bot 或群聊不需要绑定独立 Git 仓库，也不要求 `origin` 匹配、`checks` 验收命令白名单、远端推送或补丁打包。
- **有 Git 仓库时顺手带上仓库和分支名**：发往 Vega 时可选携带 `repo` / `branch`（或 `ref`、`sha`），写入交接任务正文；从 Vega 预览或接回时，如任务目录恰好是 Git 仓库，服务端只读探测并附带脱敏后的 `repo` / `branch` / `sha`（失败静默省略，绝不报错，也不暴露服务器本地路径或凭据）。
- **权限边界保持不变**：仅限当前连接所属账号且已绑定的 Bot / 群聊；只读账号（viewer）不可派发任务；如管理员配置了 `VEGA_NOVA_GRANTS`，仍尊重其中声明的 `actions` 权限范围。

## 合约

| 工具 | 用途 |
| --- | --- |
| list_targets | 沿用现有目标发现 |
| nova_tasks | `mode=catalog` 列出可见的 Bot 与群聊任务（支持搜索与分页，不探测文件系统）；`mode=destinations` 列出所有可派发的 Bot 与群聊；`{ target }` 兼容列举单个目标任务 |
| nova_verify | 必填 `target`、`requestId`、`stage`、`criteria`，可选 `repo`、`branch`、`ref`、`sha`、`executor`。Bot 目标创建普通 Vega 任务执行，群聊目标直接发送到群聊；同一 `requestId` 幂等返回，内容变化时拒绝 |
| nova_result | 按 `target` + `requestId` 查回任务状态、结论、待办、证据与带 SHA-256 的 JSON 回执日志 |
| nova_preview | 读取任意可见 Bot / 群聊任务的文本上下文（原任务、结论、待办、证据及可选的仓库/分支名），不改动任务或工作区 |
| nova_take | 按 `requestId` 幂等返回与预览一致的文本交接快照（非破坏性，不强求封存或补丁） |

## 本地回归

```sh
node --import tsx --test tests/external-mcp.test.ts tests/nova-handoff-catalog.test.ts tests/nova-schedulers.test.ts
npm run build
```
