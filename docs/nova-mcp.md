# Nova 桌面交接的 Vega 后端

桌面交接入口仍在 Nova。Vega 复用现有对外 MCP 的 Streamable HTTP 地址、连接令牌和 Bot 归属；有授权的标准 MCP 客户端也可通过普通 `tools/list` 和 `tools/call` 发现及调用交接工具。Vega 不增加菜单、按钮、设置页或确认步骤。

## 部署授权

默认无额外权限。管理员仅为受信任的专用 MCP 连接和 Bot 设置 VEGA_NOVA_GRANTS，值为 JSON 数组。每个连接与 Bot 组合恰好一条记录。示例使用已经存在的连接和 Bot ID。

```json
[
  {
    "configId": "CONFIG_ID",
    "employeeId": "EMPLOYEE_ID",
    "repo": "https://git.example.org/team/project.git",
    "root": "/srv/vega/workspaces",
    "actions": ["read", "verify", "take"],
    "checks": ["npm test", "npm run check"]
  }
]
```

- read 可列出本连接所属 Bot 的本仓库送验任务（接回候选另外要求 take 权限）和读取本连接的送验结果。verify 允许新建验收任务。take 允许预览和封存接回。写操作和预览同时要求当前用户可管理该 Bot。非管理员可使用其本人获授权的连接。删除授权或吊销令牌可阻止后续访问。
- 不再需要 `X-Nova-Desktop`：它被网关移除也不影响发现或调用，仍发送此头的旧客户端同样兼容。已认证的连接在 MCP `initialize` 响应的 `capabilities.experimental["vega.novaDesktop"]` 中返回 `{ "version": 1, "enabled": true | false }` 作为兼容能力声明（不是身份认证）；仅当当前连接至少有一个直接绑定的 Bot 具备唯一的、包含 `read` 的匹配 `VEGA_NOVA_GRANTS` 授权时，`enabled` 为 `true` 并在普通工具清单获得这五项交接工具，具体 `read`、`verify`、`take` 权限仍在调用时逐项检查；未授权的连接 `enabled` 为 `false` 且只列出原来的三个工具。令牌要单独保管，建议用专用连接并按需授予 `read`、`verify`、`take`。
- repo 必须与双方 origin 完全一致，使用无内嵌凭据的 HTTPS 或 git@ 地址。本地隔离测试可用绝对路径。Vega 端独立配置只读 Git 访问。非云环境的 root 需已存在并只存放受信任的独立工作区。云隔离使用账号自身的工作区根目录。接回要求任务 cwd 本身为独立克隆根目录。
- verify 创建普通 Vega 任务。旧调度由内置编码阶段运行检查，不增加规划器、验证器或中途交付；新调度由主会话直接运行，并沿用该会话冻结的顾问与审计规则，不创建编码阶段。checks 只接受 1 至 10 项受支持的固定测试入口（如 npm test、npm run check 或 node --test acceptance.test.cjs）；服务端按字面参数运行，无 shell，不接受客户端填入命令、路径、终端控制、外部 CLI、直接编辑、文件交付或改用本地设备。提交、启动检查和运行后均核对授权与 Git 绑定。缺少依赖、GUI、浏览器、Windows 或实机时应标记阻塞或部分交付。预先准备执行环境。项目测试本身可执行任意仓库代码，独立检出目录不提供操作系统级隔离。应使用可信仓库和隔离运行账号或容器，限制网络，不提供生产秘密或推送权限。

## 合约与故障处理

| 工具 | 用途 |
| --- | --- |
| list_targets | 沿用现有目标发现 |
| nova_tasks | 按 Bot 和 cursor 分页取得任务、仓库、授权动作和检查清单 |
| nova_verify | requestId 绑定 Stage、repo、ref、完整 SHA、tree、criteria 和 suite。重复提交同一个请求返回同一任务，参数变化拒绝 |
| nova_result | 按 requestId 查回 taskId，已知 taskId 和 sha 时同时校验。返回结构化状态、任务阶段证据、未验证项和带 SHA-256 的 JSON 日志 |
| nova_preview | 检查工作区和远端基准，构造与任务仓库分离的临时索引及对象库，返回文件清单、基准与目标树、补丁摘要和包含证据的 revision |
| nova_take | 核对 revision 和空闲状态，在现有任务锁和事务内封存，保存带摘要的文本补丁。同一个 requestId 可读取同一份回执，其他请求不能接手 |

验收使用普通任务和阶段，检出、开始执行和取回结论时检查候选版本。完整通过需要任务完成、每项授权检查的宿主进程退出码和范围回执、完整交付、明确通过结论且无失败、改动或未做项。判断使用任务记录与阶段证据，不依赖聊天或 read_reply 的 30 条窗口。

接回支持已停止写入的个人任务，不处理群组、定时、客户端执行、后台写入或待审批任务。基准分支必须可取且指向该 SHA。支持普通 UTF-8 文本改动和未忽略的新文件，不交付部分暂存、链接、子模块、二进制、疑似秘密、超过 200 个文件或 512 KiB 的补丁。预览不改任务状态、工作区、索引或对象库；不支持自定义 Git 过滤器、配置包含或传输助手的工作区。接回会在现有任务锁和工作区租约中重新取样再封存。无法安全打包时拒绝封存。已封存的记录和验收工作区应按原服务数据与工作区策略保管，重试或验收未结束前不要手工清理。

## 本地回归

```sh
node --import tsx --test tests/external-mcp.test.ts tests/nova-schedulers.test.ts tests/handoff.test.ts tests/work-intake.test.ts
npm run build
```

tests/nova-fixture.ts 仅供配套的 Nova Rust 测试在回环地址启动。它创建临时仓库、内存数据库、临时身份和真实 Vega MCP 服务，模拟模型输出并实际运行 Node 测试。部分交付场景在聊天中追加 42 条无关消息，并确认 read_reply 最近窗口已经看不到原结果。
