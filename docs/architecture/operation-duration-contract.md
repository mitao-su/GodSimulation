# operation 执行时长契约：现状盘点与收敛路径

> 概念澄清文档，**不新增、不改写任何行为约束**。行为契约的唯一权威是
> `docs/architecture/character-context-implementation-todo.md`（下称 TODO）第 1 节；编排与卡片归
> `docs/architecture/character-context-parallel-waves.md`。本文只把散落在静态说明书、运行时与规则集里的
> 事实摆在一起，供各轨在接口先行时对齐，避免"接线时才发现三处对不上"。

## 1. 为什么要写

盘点发现两处与契约不一致的事实：

- `core.speak` 的静态说明书、运行时与规则集**三处都没有固定时长**，而 TODO 约束 87 要求它声明固定时长
  （暂定 1 Tick）并把数值写入世界锁定规则集。
- `content/rules/default.json` 里 `operations.observe.durationTicks = 1` **没有任何生产代码消费**，
  运行时反而把 `0` 写死在 `observe-operation.ts`，并由 `validateRestored` 强制为 0；TODO 约束 80/81
  要求 `observe` 耗时 0。

第二处是第一处的**前车之鉴**：如果照 `observe` 的先例给 `speak` 在规则集里加一个时长字段，很容易重演
"规则集配一份、运行时另写一份"，与 AGENTS.md §6「会改变模拟行为的数值只能来自
`content/rules/default.json`」以及 TODO 约束 34「代码不得散落后备默认值」相冲突。

## 2. 权威约束与既有架构事实

与时长直接相关的约束编号（原文以 TODO 第 1 节为准）：

| 约束 | 要点 |
| --- | --- |
| 52 | 每个非空 operation 必须经公共执行时间接口解析 `fixed(totalTicks)` 或 `indeterminate`；依赖外部返回而无法预知总时长的必须声明为不确定；固定时长参数来自世界锁定的规则或内容定义 |
| 53 | 调用持久化 `startedAtTick` 与时长类型，固定调用再保存 `totalTicks`；已运行游戏时间由 `worldTick - startedAtTick` 派生，熔断期间不增长 |
| 80 | 思考类本地确定性 operation 耗时默认 `0`，放行同一 `worldTick` 内完成；`recall` 与 `speak` 不属于此类 |
| 81 | `observe` 耗时 `0`，不得声明正数固定时长或不确定时长 |
| 82 | `read` 为挂角色自身、占 `HEAD`、耗时 `0` 的只读即时操作 |
| 33 | `recall` 每次调用的查询准备固定消耗 1 个游戏 Tick，但完成时刻取决于外部返回（故仍为 `indeterminate`） |
| 87 | `speak` 不属于思考类即时操作，**必须声明固定时长**（暂定 1 Tick，具体数值写入世界锁定规则集） |

AGENTS.md 已固定的关键架构事实（本文不重新定义）：

- `proposeInteraction` 完全不解析/返回 duration；**时长所有权只归 planner**：调用创建时经 adapter
  `resolveDuration` 锁定进 `ActiveOperation.duration`，此后任何路径（含已建立调用的 `start`）绝不触碰 resolver。
- 快照恢复共享不变量：action 进度 ≤ 自身时长；`progressTicks ≥ Σ前缀贡献 + 当前 action 进度`。
- 快照 schema 每层只有唯一 owner，版本号每层只升一次。

由此得到一条本文的判据：**一个 operation 的时长只应有一个来源**——要么由 `resolveDuration` 从世界锁定的
规则/内容定义读出，要么属于协议与纯算法常量（如 `0`、数组下标、协议版本），不进规则集；不能两处都写、
更不能两处不一致。

## 3. 现状盘点

说明书列指 `plugins/starter-agents/src/operations.ts` 的 `manual.duration`；运行时列指
`packages/simulation/src/execution/agent-operation-adapter.ts` 注册的 `resolveDuration`；规则集列指
`content/rules/default.json` 的 `operations` 段。

| operation | 说明书 `duration` | 运行时 `resolveDuration` | 规则集字段 | 生产消费 | 与契约 |
| --- | --- | --- | --- | --- | --- |
| `core.move` | `indeterminate` | `indeterminate` | `move.ticksPerCell` | 是（分段轨迹时长） | 符合约束 52/56 |
| `core.observe` | `fixed` | `fixed`, `totalTicks = 0`（`observe-operation.ts:12/45`） | `observe.durationTicks = 1` | **否** | 运行时符合约束 81；规则集字段是死字段 |
| `core.read` | `fixed` | `fixed`, `totalTicks = 0`（adapter `createReadRuntime`） | 无 | — | 符合约束 80/82 |
| `core.think` | `fixed` | `fixed`, `totalTicks = 0`（adapter `createThinkRuntime`） | 无 | — | 符合约束 80/85 |
| `core.recall` | `indeterminate` | `indeterminate`（`unavailableRuntime`） | `memory.recall`（不含时长） | 部分（存储/契约测试） | 符合约束 33/52；运行时尚未接线 |
| `core.speak` | `indeterminate`（`operations.ts:116`） | `indeterminate`（adapter `unavailableRuntime`） | **无** | 否 | **不符合约束 87** |
| `core.wait` | `fixed` | `fixed`，`totalTicks` 来自参数 `durationTicks`（`wait-operation.ts:63`） | `wait.defaultDurationTicks` / `wait.maxDurationTicks` | 仅 `maxDurationTicks` 用于参数上界校验 | 符合约束 85；`defaultDurationTicks` 暂未消费 |

`core.recall` 与 `core.speak` 目前共用 `unavailableRuntime` 占位：`start` 直接返回
`technical_failure`（`recall_runtime_unavailable` / `speak_runtime_unavailable`，`retryable: false`），
`complete`/`fail` 抛错。也就是说"角色开口说话"在运行时尚未接线，声音也没有投递；这是显式阻塞，
不是静默兜底，符合 PHILOSOPHY.md 工程红线 7，但它是 L4 听觉接线必须先解决的运行时缺口。

另外，`content/rules/default.json` 的 `sound` 段（三档 `speakSourceStrength`、衰减系数、
`fullContentThreshold` / `unclearContentThreshold`）是 TODO 阶段 0 已勾选的配置成果，目前同样
**零生产消费**，等 W2-D 声音传播纯算法落地后再接线。清理规则集里的未消费字段时，不要把 `sound` 段
当作死配置一并移除。

## 4. 两处漂移的后果

### 4.1 `speak`：三处 indeterminate，规则集无字段

约束 87 要求 `speak` 固定时长且数值进规则集。若只在运行时把 `resolveDuration` 改成
`fixed(totalTicks: 1)` 而不动说明书与规则集，会同时违反：

- 说明书是模型通过 `read` 看到的静态用法（约束 73/75），它仍在告诉模型该操作时长不确定；
- 数值 `1` 散落在业务代码中，违反约束 34/52 与 AGENTS.md §6 的数值来源规范，并会被
  `pnpm lint:policy`（`scripts/check-simulation-policy-literals.mjs`）静态门禁拦截。

反过来，若只往规则集加 `operations.speak.durationTicks` 却没人消费，就是 4.2 的翻版。

### 4.2 `observe`：规则集 1 Tick 与运行时 0 Tick

`observe-operation.ts` 的 `validateRestored` 会把 `operation.duration.totalTicks !== 0`、
`action.durationTicks !== 0` 直接判为快照不兼容并抛错。因此这个死字段不只是"多余配置"：一旦将来某处
开始消费它、把 1 Tick 传给 `createPlan`，旧快照恢复会立刻失败。规则集随世界锁定并记录内容哈希
（TODO 阶段 0），改它等于动规则锁与历史回放边界，属于保存格式 owner 与当层接口先行 PR 的范围。

## 5. 建议的收敛路径（供卡片采纳，不在本文改代码）

1. **先定通路，再加字段**：在 W4-C（听觉接线）的接口先行项里明确 `speak` 时长的唯一来源——
   `rules.operations.speak.durationTicks` 经 adapter `resolveDuration` 读出并锁进
   `ActiveOperation.duration`；说明书同步声明 `fixed`。这条与留言板上已核实的建议一致。
2. **照 `wait` 的先例做消费校验**：`wait` 的 `maxDurationTicks` 是"规则集字段确实被生产消费"的正面样板，
   新增 `speak` 字段时应有对应测试证明运行时从规则锁读取、不从部署配置或散落常量读取。
3. **死字段单独处理**：`operations.observe.durationTicks` 与 `wait.defaultDurationTicks` 属规则集清理，
   需要先确认它们不参与任何世界锁/回放语义，再由规则集 owner 决定去留；不要混进 `speak` 接线 PR。
4. **别绕过 duration 所有权**：改动只能落在"调用创建时经 adapter `resolveDuration` 锁定"这一条路径上，
   `proposeInteraction`、已建立调用的 `start`、熔断中间态都不得触碰时长解析。
5. **归属**：`core.speak` 的说明书在 `plugins/starter-agents`、运行时在 `packages/simulation`、
   字段 Schema 在 `packages/protocol`、数值在 `content/rules/default.json`，跨四个包，属轨线级接口先行
   改动，不适合作为单文件修复顺手带上；W2-D（声音传播纯算法）是 W4-C 的算法前置。

## 6. 方向符合性自问

对齐 AGENTS.md §2 的事实标准：

- 世界在冻结时是否绝不偷偷推进？——时长只从 `worldTick` 与规则锁派生，熔断期间 `progressTicks` 不增长
  （约束 53），新增 `speak` 时长不得引入第二套可写时钟。
- 模型调用是否不能直接改变事实？——说明书只描述静态用法；时长由程序在放行事务中锁定，不由模型指定
  （`wait` 的 `durationTicks` 参数是既有例外，受 `maxDurationTicks` 约束）。
- 同一机制场景能否用 Mock 确定性重放、也能换真实模型运行？——固定时长调用在快照里保存
  `totalTicks`，回放消费记录而不重新等待；`validateRestored` 必须继续校验这一不变量。
- 玩家干预是否作为事件进入当前分支？——本文不涉及该链路，不构成改动理由。
