# Vega 的 Dot 体验实验：用户聊事项，不管理会话

这是独立实验分支的验收约定，不是另一个调度器。主线的独立执行会话就是工作者，不新增 Agent 实体、配置或管理页面。RSI 是同一事项上的持续意图，不是另一套执行体系；既有授权、暂停、停止和恢复规则不变。

## 两条要从用户入口走通的路径

1. **多线工作不挡住对话。** 在同一 BOT 发“继续甲，另查乙”，不手选会话；马上还能问别的问题。随后引用甲补充要求，只改甲。乙先完成时只为乙回送一次有用结论；任务还没结束就不冒充交付。对照会话的实际发起、回执、用户补充版本和当前权限，不从标题猜归属。已存在的消息路由与 RSI 续作能力复用，不为通过这条路径重写。
2. **结论在前，证据在需要时可打开。** 在关联事项收到结论后打开当前版本和它的原始凭据；有缺口应看到哪一条无依据，不把“执行过”算作“结论为真”。查看旧版本仍是旧证据；共享者只见其有权看的内容。引用、修订或取消与核验重叠时，不得发布过期结果。过程在详情可见，但不需要用户逐步“登记证据链/因果链”。

## 首个有限改动：对一个版本的回执作实时核对

- 普通工具调用已有结构化回执；当前宿主门禁不是额外的审核模型，不能把删除一次模型请求当成本次收益。
- 在实际交付、提交前重检和授权读取中，既有逻辑从当前数据库逐条确认工具发起和返回。之前每对要读取两次。现在用同会话、同一条主键索引查询，同时取得这两条原始记录。依然逐项比较摘要并验证授权、版本、任务帧及原始文件可用性。彼此不同的重新核对之间**不共享缓存**。
- 在最后一次异步读取时取消也要生效；此前已检查的记录不能让已取消的最后一步报告核验成功。这是对核验返回的保证，而非声称旧版一定会发布取消的交付。
- 不在产品引入“跳过链”的开关，不改发起工具、并发调度、模型选择或事项展示。

**本地受控对照。** 一次请求中并发读取 8 个真实文件，然后提交报告；真实 Vega worker、SQLite、同一个本地 HTTP 模型替身、固定协议响应。每组先暖机，轮换顺序后保留 24 次。A 仅在测试进程以空门禁测整段宿主验收都不存在的性能下界，A **没有证据也没有已核验的结论**，省掉的不只是索引；它不是产品模式或同等交付。下表的 SQL 是在 Store one/all/run 层计数（含任务其他步骤）。

| | 处理耗时中位 / P95 | 验收与提交重检中位 | SQL 次数 | 模型 POST | 冻结回执 |
|---|---:|---:|---:|---:|---:|
| A 无宿主验收（只作下界） | 37.81 / 50.34 ms | 0.01 ms | 364 | 2 | 0 |
| B #265 基线 | 63.06 / 76.40 ms | 24.60 ms | 573 | 2 | 8 |
| C 本轮改动 | 60.40 / 76.17 ms | 23.26 ms | 549 | 2 | 8 |

这个样本证明同等真实回执下减少 24 次数据库读取，不证明所有任务已与“没有验收”一样快，也不代表生产模型、MySQL 或网络实测。完整耗时还包括本地文件、HTTP 与其他工作。4 份成对证据的单次重检固定为 8→4 次；缺少发起记录仍然拒绝。没有真实模型补证的成本数据，不把该项记为零。

## 后续实验的收口标准

- 把高频收集和按事项呈现与签发结论分开：复用现有会话回执，允许并行收集和整理；只在实质交付、需要重新授权或变更的关键边界阻塞。后台整理没完成不代表结论已通过。
- 逐一测剩余开销：构图、匹配发起记录、重读内容、授权复查；不要因为都叫“检查”就直接复用结论。只有输入、任务帧、版本、权限、取消边界等价时才可去重。
- 对照同批工具、模型响应、冷热条件和数据集，记录真实 HTTP POST、并行批大小、数据库读数、首个用户可见反馈和结论耗时分位数。分别报告普通聊天、有限多项核对、失败/无支持结论及修改/取消/共享撤权；不只比较平均耗时。
- 只有得到同样的当前来源、负面结果、覆盖分母、可点击的确切版本，且工作者不影响主对话，才算目标体验通过。主对话中不要求用户看图或指定工作会话。

## 第二阶段：一次核验内，按真实来源读取同一快照

采样优先：在阶段一实际代码上，对相同八文件任务做 11 轮暖机后观测。门禁及提交前实时复查共 23.30ms；纯因果账本重建两次合计仅 0.45ms，需求复查合计 3.26ms；三次 `hostProofCurrent` 合计 11.60ms，其中 24 次逐凭据回读占 10.09ms。冻结清单构建 9.01ms（包含第一次复查，不可相加）。因此先消除逐凭据的串行 I/O，不以删除必要检查或降低复查次数达标。

现按同一来源的连续普通绑定最多 32 个一组。查询只读当前会话、清理代际与最多 64 条确切 author/receipt 主键记录，它们处于一个数据库读取时刻；不跨来源、不读取全历史、不增事务和缓存。每次实时复查都重新执行，最终提交的原有事务与授权仍在。归档来源按原来方式逐项核对实际字节/摘要，对外原文访问也保持原来逐次授权。原报告签名、因果/事实语义、覆盖分母不变。

**24 对暖机后固定工作回放（毫秒）**

| | 任务处理，中位 / P95 | 门禁及提交时复查，中位 / P95 | SQL | POST | 正式回执 |
|---|---:|---:|---:|---:|---:|
| 无宿主验收，仅测试性能下界 | 40.58 / 48.05 | 0.01 / 0.01 | 364 | 2 | 0，非等价交付 |
| 阶段一真实分支 | 64.50 / 74.75 | 24.72 / 29.62 | 549 | 2 | 8 |
| 阶段二 | 54.48 / 68.77 | 15.32 / 19.89 | 480 | 2 | 8 |

**真实 HTTP 入口。** 用户通过 H3 的 BOT 消息接口派出事项，等真实模型替身的确认；工作执行到验收起点同时发送另一条独立聊天，最后访问确切正式版本及 8 个授权原文，访问伪引用和仅有共享只读角色时拒绝。原始模型 HTTP 传输、任务执行、SQLite、路由和权限都是真实程序；模型输出固定，测试手动启动已真实派出的工作单元，排除调度等待波动。每例 2 次派单 POST、2 次工作 POST、1 次普通聊天 POST。两组 8 个实际凭据均通过内容核对。

第一轮 24 对交叉回放，正式报告读取中位/P95 93.07/195.76→78.94/218.50ms；中途聊天 21.28/34.99→25.68/71.87ms（不利）。为区分测量扰动，追加 48 对随机 AB/BA 轮换、每个样本开始前强制 GC（两组一致），在真实 `message_end` 时点计时，不用重复读数据库等消息；样本窗口没有观察到 GC。保留不利一轮数据，不以第二轮覆盖之。

| 控制重测 | 阶段一，中位 / P95 (ms) | 阶段二，中位 / P95 (ms) |
|---|---:|---:|
| 初次派单 HTTP 响应 | 14.36 / 30.17 | 13.44 / 20.76 |
| 初次真实助手确认事件 | 33.18 / 50.90 | 32.42 / 54.15 |
| 工作执行至读取正式版本 | 86.62 / 110.04 | 78.66 / 116.69 |
| 正式版本已可读后连续打开 8 个原文 | 125.87 / 131.39 | 117.76 / 157.35 |
| 并发普通聊天 HTTP 响应 | 6.67 / 7.97 | 6.78 / 10.03 |
| 并发普通聊天确认事件 | 19.55 / 46.70 | 19.25 / 29.85 |
| 门禁及提交前复查 | 29.40 / 31.62 | 21.15 / 22.86 |

配对差：正式报告 −10.67ms（32/48 更快），门禁 −8.27ms（48/48 更快），并发聊天 −0.01ms（24/48 更快），原文连续读取 +0.72ms（22/48 更快）。只确认核验关键路径和正式报告中位改善；普通聊天未见可重复的劣化或提速，尾延迟与原文读取仍无普遍改善证据。最终候选仍比无验收性能下界多 13.90ms；并不是整体目标已经达标。MySQL 和真实付费模型未测试。

## 第三阶段（候选，HOLD）：冻结清单取材去重，不以缩短锁外时间冒充聊天改善

从阶段二真实分支取材重测：冻结前曾每条凭据在全部同帧消息中寻找原始发起/返回，然后重复读取持久会话、清理代际、作者和返回。现为已在内存、经当前任务选择的每个来源建立一次精确索引；重复 ID（包括一条助手消息内重复及已排除的结果）依然歧义。普通来源按原优先级、可展示窗口和必需/报告锚点，有界 32 个绑定/最多 64 个原始行取一致快照，无额外全历史数据库读取。一个共同作者批次的摘要只在当前快照内生成一次。缺 author 的可选观测可留但不授原文、不满足必要证据；缺返回不能形成观测。归档仍单独验证，原始数据、冻结清单及最终签名不改，提交时仍独立查实时状态。

| 24 对暖机后 | 阶段二 | 阶段三候选 |
|---|---:|---:|
| 8 文件/2 POST，任务处理中位 / P95 | 45.65 / 48.94ms | 42.17 / 47.90ms |
| 门禁及重查中位 / P95 | 13.17 / 15.10ms | 10.06 / 11.14ms |
| SQL | 480 | 449 |
| 正式回执 | 8 | 8 |
| 6096 条持久同帧消息、48 回执，仅冻结及其独立重检（中位/P95） | 35.73 / 41.38ms | 7.08 / 13.06ms |
| 该大样本 SQL | 202 | 12 |

无宿主验收仅为此轮性能下界：32.13/35.26ms，0 证据，不能交付等价成果。候选仍多 10.04ms 中位。真实同一持久来源数据对照 12 变体，9 份完整 manifest 和签名逐字一致、3 份同样拒绝（包含负面/缺失、重复、归档、多来源与清理）。取消、冻结后更改回执、48 展示窗口和两阶段前已有测试保留。

### 真实交互阻塞（为什么本轮先 HOLD）

H3 24 对随机轮换、预先 GC、真实消息确认事件及 8 个授权原文：正式版本读取中位/P95 82.39/108.72→70.09/93.44ms；并发聊天可见 20.71/30.24→24.26/34.47ms，配对中位 +1.89ms（仅 6/24 快）。追加 48 对用真实数据库事务时序测量，仍确认并发聊天变慢：

| 指标（中位 / P95） | 阶段二 | 阶段三候选 |
|---|---:|---:|
| 门禁及重检 | 21.29 / 22.71ms | 15.76 / 18.67ms |
| 正式版本读取 | 79.13 / 94.53ms | 78.16 / 93.59ms |
| 首条聊天可见 | 32.86 / 50.20ms | 31.82 / 46.28ms |
| 工作中聊天可见 | 19.82 / 42.91ms | 24.99 / 45.87ms |
| 工作中聊天发出至模型请求到达 | 17.73 / 40.48ms | 21.20 / 32.78ms |
| 工作事务与聊天窗口重叠 | 0.00 / 11.11ms | 8.62 / 25.16ms |
| 前台事务排队等待 | 0.88 / 5.31ms | 6.59 / 24.32ms |

窗内无观测 GC；并发聊天配对中位差 +4.69ms（只有 8/48 快）。阶段三的冻结在锁外更快，导致已有的全局写事务更早与聊天相撞。两版碰撞的最终完成事务均约 38 条 SQL、8–12ms：同一实时会话、退役代际、员工与任务记录重复读取，随后原子保存正式版本。不能以 sleep 或调整测试时点掩盖；也不能提前用已冻结的证据冒充最终权限核验。

此候选仅冻结备查，未作为通过交互验收。后续要让最终原子发布事务短而安全：预先做可证等价的纯计算，必要的实时权限、版本、帧、退役、取消和重复提交防护仍在提交临界区；同一次事务的一致点读应避免重复取材，而非减少证据/权限判断。MySQL 与真实商业模型未测。

## 第四阶段（候选，仍 HOLD）：最后一次实时核验缩短事务取材

交互重叠的完成事务不是外部审核模型或构图。逐条 SQL 跟踪显示同一现有 writer 原子事务约 38 条 SQL、8–12ms；多处独立守卫重复读取相同会话、退役代际、员工配置与任务记录。不能把这些读取提前到事务外当作最终授权。

限定在已开启的 writer 事务里、仅这一次 `receiptScopeCurrent`，把明确依赖的 root/child session、当前 task、employee、retirement cut、task brief 按确切主键一次读取。一致读视图只供这些特定 getter，返回独立解析值；原授权、任务/帧/版本、引用、归档字节、取消等判断仍运行，未知键仍走原读取。不存在通用 SQL 缓存，也不跨调用或事务。读围栏仅在本功能启用；任何写、嵌套保存点/回滚使它失效且本核验不能成功。闭合后原子发布写照常，重复提交仍按真实任务状态拒绝第二次完成。实际 SQLite 前台写排队、真实 worker 取消/退役/所有者变更及同版本竞争均有负控。

在排除同机其他测试的独占窗口，使用各 48 对随机 AB/BA、本地模型固定 HTTP 回放、真实 H3 消息/确认事件、正式版本及 8 个授权原文；窗内无观察 GC。与第三阶段候选配对：

| 指标（中位 / P95） | 第三阶段 | 第四阶段组合 |
|---|---:|---:|
| 正式版本读取 | 92.49 / 122.38ms | 84.38 / 121.43ms |
| 并发聊天可见 | 29.50 / 41.32ms | 26.60 / 41.65ms |
| 前台写等待 | 7.48 / 10.31ms | 5.79 / 10.27ms |

前台等待配对 −1.62ms（39/48 改善），聊天配对 −2.16ms（31/48 改善）。但与已发布的阶段二配对，同样真实路径：

| 指标（中位 / P95） | 阶段二 | 第四阶段组合 |
|---|---:|---:|
| 正式版本读取 | 83.78 / 117.04ms | 78.04 / 98.37ms |
| 并发聊天可见 | 20.48 / 62.86ms | 25.85 / 42.10ms |
| 前台写等待 | 0.88 / 10.55ms | 5.89 / 15.92ms |

配对并发聊天 +3.16ms（仅15/48更快）、前台等待仍有增加。虽然多项冻结效率和正式报告速度收益真实，仍不能解除 HOLD；没有将有利 P95 或平均值覆盖这项退化。保留同机并行回归干扰的第一轮记录但不以其作结论。

下一步不是延时让时序好看，而是单独验证前台即时局部持久化/派单的有界优先入场：已经进入的原子事务不可抢占，不等待模型，后台候选只对当时已发生的短前台需求让一次进入权， FIFO、资源限额、取消和释放确保后台不饥饿。必须用真实持续前台消息及多个后台发布同时验证，不能通过丢报告、推迟核验或放宽授权来取得聊天速度。

## Phase 5 (candidate, isolated branch): foreground local admission

After the actual phase-2 comparison, preserve the phase-3 receipt index and phase-4 transaction-scoped read view, but give already-arrived, authorized DM local writes a bounded chance before a verified background publication opens its writer transaction. This is not a new task/agent scheduler: current sessions are workers. It never preempts an active writer, never waits for a foreground model or tool, and never changes formal evidence/authority. Four short local leases globally, one per DM, fixed blockers at each FIFO publication ticket, no renewal on flood, abort/close release, bounded ticket backlog and expiry only as a recovery guard. Formal live scope, delivery frame, cancellation and ownership are still checked in the original transaction. The policy is process-local; it does not claim to schedule distributed writers.

Original Windows H3/SQLite fixed local HTTP/SSE 49 paired rounds (discarded warmup; same 2 dispatch + 2 worker + 1 concurrent message model POSTs), actual phase-2 code mirrored for delivery verification, admission disabled for the phase-2 control. Real authenticated message / streamed delta / official exact publication / eight raw source reads; median / P95 in ms:

| Measure | Actual phase 2 | Combined candidate |
|---|---:|---:|
| first acknowledgement event | 33.47 / 50.43 | 33.02 / 45.65 |
| concurrent first text delta | 18.46 / 42.52 | 17.02 / 40.50 |
| concurrent durable message | 19.75 / 45.35 | 21.86 / 42.73 |
| exact formal version GET | 82.22 / 108.08 | 78.32 / 100.22 |
| all 8 exact original source GETs | 126.56 / 161.65 | 133.06 / 173.96 |
| delivery gate | 21.85 / 23.05 | 14.33 / 15.67 |

Concurrent first text delta paired -1.45 ms (39/48 faster); durable reply +1.79 ms (12/48 faster); formal version -6.40 ms (29/48 faster). First acknowledgement HTTP median/P95 14.09/22.49 -> 14.67/23.38; writer wait 0.90/6.71 -> 4.38/5.54; publication admission wait 0 -> 1.54/18.14. Persisted reply median and original source retrieval tail are regressions, not a general speed victory. The no-validation lower bound is not quality-equivalent. Actual source coverage remains eight; wrong refs and unauthorized source read 404. Dedicated H3 scenario: authorized owner/member each use separate private DM while three background publications reach admission; two complete exactly once before either remote model is released, one canceled, four additional foreground messages are accepted, revoked member cannot submit. Unit tests exercise FIFO, fixed blockers, cap, writer non-preemption, abort, failure expiry, close/restart. No commercial model, MySQL, distributed writer scheduling, deployment or production benchmark. This phase is a candidate for independent review; further source-read optimization is needed.

Final local checks: TypeScript passed. Expanded neighboring run: 207 tests, 152 pass and 55 failures. Of these, the original 24 have identical assertion/expected/actual to the original base. The additional 31 were reproduced on actual phase-2 commit 0fa4aa13 using the same Windows dependencies and failing-scenario selection: 10 identical detailed errors, 20 same EBUSY (errno -4082) unlink errors during temporary SQLite cleanup (which temporary DB/SHM file was locked varied), and one enclosing subtest group failed in both. No candidate-exclusive failing scenario was identified in this finite run. Logs, not an all-green claim. All dedicated foreground/admission and frame/permission checks passed.
## Phase 6 (experimental only): fresh source reads and short completion transactions

The goal is a responsive conversation and an exact verified publication, not removing verification. The previous public experimental result is retained at `616316bdb44f5170846745339e97501402e9cf43`. Actual whole-product controls use published `0fa4aa13f7dc55bf4121088f4656bbbd27993ac3` (A) and `616316bdb44f5170846745339e97501402e9cf43` (B) in separate H3/SQLite processes with the same locked dependencies, randomized sequential pair order, isolated synthetic workspaces and fixed local HTTP/SSE model. No mirrored production code, paid model, MySQL server, production deployment, or claim of equivalent speed to disabling validation.

A/B 24 valid whole-product pairs diagnosed the remaining problem: 8/24 versus 24/24 overlapping worker writer/foreground reply; overlap median 0→8.75 ms, writer wait median 2.44→7.93 ms, provider-to-durable median 6.20→9.92 ms; first-text P95 74.53→124.51 ms and official-version P95 235.67→369.32 ms in this cloud run. Gate median 42.54→31.75 ms, but real tails regressed. The original source route used about 52 DB reads per page, including repeated live authority and frozen-version checks.

Three bounded changes:

* Non-default, non-group proof requests re-read the exact live user, BOT owner, task creator/version headers and same-BOT sharing in a single scoped SQL projection at **every existing authorization boundary**. The existing botAccess, version digest/owner-only, creator, account/role and deletion checks remain. No profile migration or cross-request permission cache; legacy default/group routes retain their prior path.
* The exact non-default frozen version proof envelope obtains the version row, its own retirement generation, current owner and absence of a retired task marker in one DB statement. All original signature, body-digest, owner, frame and historical-version checks are still executed each time; later exact receipt, archive, redaction, cancellation and authorizations are not bypassed. SQLite/MySQL JSON and exact-key query contracts are explicit; MySQL execution itself was not tested.
* An ordinary first owner-created, owner-executed staged host-verified completion can use the existing single-task/run row tracker if a cheap covering-index history hint is already available (at least 32 task rows or 64 run rows). The hint is never awaited, never grants authority, never delays a publication; false, failed, or not-yet-ready uses the existing full writer path. Inside the original writer transaction, re-read the live exact target, check its focused-completion eligibility and whether **any** other task has a legacy pending review. Any special or legacy case returns to the former full task/run path, including shared requesters, local/device work, chain, RSI, schedule, group, prior versions/revisions, repairs, approvals, or special staged material. The opaque task owner token, original host proof, acceptance and execution authority are untouched. Old unrelated task/run rows are not removed. The scope cutoff is a performance implementation choice, not a policy, preference, or new scheduling mechanism.

Actual H3 authorization fixture opened a shared requestor's frozen original with explicit source-session actor binding; owner, another shared user, viewer, wrong ref, wrong version, and in-flight revocation/role downgrade/disable/owner replacement or deletion/retirement/frozen-manifest mutation all remained denied; restoration returned exactly the original. Repeated fresh authority checks were retained. Per shared page statements went 54→30, full profile loads 6→1; ordinary owner pages about 52→28 with five live authority and three exact proof envelope statements. Separate real natural-message shared-member dispatch on the previous branch has a creator binding but no work-root botUserId, and the existing raw proof contract denies access (404); it was not broadened based only on creator identity.

A same-revision diagnostic seeded 200 unrelated old completed tasks and 400 historical runs (existing retention yielded 200 loaded runs in the example). Whole-BOT read under the completion writer grew to about 2.60 MB; observed lock median 10.75→25.72 ms and foreground wait 10.03→27.99 ms. The 80-history actual H3 red→green verifies that only the focused target/run are read in the validated completion writer, exact report and private proof are available and unrelated old rows are byte-identical; no-history H3 keeps the full writer. The bounded-index hint has explicit late/failure and query-plan tests. This targets substrate cost without adding new user task management, model requests or removing permission/evidence checks.

The final production-code candidate measured is `ac9ec1d4997065f1528d01f8f0e182f8d25f557f` (F). Early C `0dd298a` and E `103e4c1` checkpoints were held, not published: SQL savings were real, but total latency varied and some tails regressed. For F, finite actual B/F tests used 25 pairs for shorter/no-history BOT (24 valid after warmup) and 17 pairs for 200-history BOT (16 valid). All retained the same fixed 2 dispatch + 2 worker + 1 concurrent message model POSTs, eight exact originals, wrong-ref and unauthorized-reader 404. Times below are median / nearest-rank P95 in ms, with all valid samples including GC kept. This measures the whole application in the local cloud environment, not commercial inference.

| Measure | Short B | Short F | Long B | Long F |
|---|---:|---:|---:|---:|
| initial acknowledgement visible | 69.97 / 156.40 | 54.81 / 91.35 | 93.08 / 181.79 | 99.62 / 162.97 |
| concurrent first text | 45.89 / 66.73 | 38.53 / 61.94 | 42.09 / 83.56 | 39.05 / 67.25 |
| concurrent durable reply | 57.12 / 87.90 | 50.44 / 73.08 | 59.74 / 117.87 | 50.16 / 112.70 |
| foreground writer wait | 11.83 / 22.42 | 8.29 / 15.66 | 19.44 / 31.45 | 11.24 / 47.51 |
| worker writer overlap | 11.71 / 20.34 | 8.91 / 16.10 | 20.41 / 35.48 | 9.52 / 40.36 |
| provider arrival to durable reply | 13.92 / 21.94 | 10.36 / 18.27 | 19.78 / 39.61 | 10.34 / 46.49 |
| official exact version read | 187.40 / 265.80 | 153.70 / 241.38 | 178.29 / 363.24 | 156.40 / 321.57 |
| eight exact original GETs | 111.41 / 172.73 | 83.10 / 143.74 | 84.02 / 162.59 | 69.13 / 110.03 |
| repeated eight GETs (no query instrumentation) | 93.80 / 154.33 | 77.90 / 179.66 | 79.94 / 117.78 | 67.50 / 124.75 |

Long paired writer wait −7.35 ms (14/16 faster), worker overlap −9.77 ms (14/16), provider-to-durable −8.75 ms (13/16), durable −10.71 ms (14/16), formal version −15.98 ms (11/16), eight original GETs −13.70 ms (14/16). Long P95 with 16 pairs is the maximum, not a broad percentile guarantee; the writer/after-provider maxima and repeated original GET tails still regress. Short prepublication metrics vary due to process scheduling; that path deliberately retains the previous writer, so do not attribute its observed whole-application speed difference to the source-read optimization. Earlier E long trace had 23/24 faster writer wait and 24/24 faster provider-to-durable, yet first-visible and total durable P95 regressed. Raw query counts/byte reductions and long-writer contention are repeatable structural findings; total no-chain parity is not established. Complete this as an experimental stage only, preserve rollback point `616316b`, and do not merge to the main line or deploy as part of this test.

Final cloud regression: 203 relevant tests, 199 passed; the four legacy employee-chat failures all reproduced on actual published B with exactly matching assertion/expected/actual after excluding stack paths and durations. No candidate-exclusive failing test identified in this finite run. Dedicated focused short/long H3, index hint failures, special fallback, exact proof, committed frame, concurrent admission/cancellation, RSI and schedule tests passed. TypeScript module-marker repair in the short-test wrapper does not modify any measured production code.
