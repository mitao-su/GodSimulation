# AGENTS.md — God Simulation 开发准则

> 受众：在本仓库（含各 git worktree）中施工的所有开发 agent。
>
> 本文是开工前必读的唯一入口。它汇总本机环境、项目哲学、框架结构、并行纪律与验收标准。
>
> **本文可提交入库**：它刻意不含 `private/` 下私有文档（`VISION.md` / `PROJECT_DIRECTION.md` / `AGENT.md`）的原文内容——worktree 只能拿到已提交的文件，agent 需要在工作副本里读到本准则。

---

## 1. 开工铁律

1. **所有 agent 的修改只允许发生在自己 `name` 的 worktree `.worktree/<name>` 内**，禁止直接修改仓库主工作树；`name` 同时用于 worktree 目录名与留言板署名（见 §5.1）。
2. **协作沟通只走根目录只读留言板 `BOARD.md`**：只可读取，禁止直接编辑、覆盖或删除；追加内容只能调用工具 `add`：`pnpm board add "name：content"`（见 §5.1）。
3. **本仓库暂不以 `main` 为集成分支：`main` 保持不动，`work` 暂代主分支。新功能必须从最新 `work` 切新分支**，禁止在 `main`、`work` 或过期分支上直接施工。
4. **每完成一个功能必须向 `work` 规范提 PR 并等待合入**，不自 merge、不堆未审分支。唯一例外：项目专职架构审查自动化（`god-sim-arch-reviewer`）在审查通过且无阻断项时，可自主决定合并 PR；其他 agent 仍不得自行 merge。

---

## 2. 项目哲学（红线，违反即返工）

完整论述见根目录 `PHILOSOPHY.md`（公开共识文档）。以下是不可越权的浓缩版：

### 三方权力边界

| 角色 | 权力 | 禁区 |
| --- | --- | --- |
| Agent（LLM） | 基于有限认知产生**意图** | 不能读全局真相、不能宣布行动成功、不能改世界 |
| 世界（程序） | 裁决**事实**：寻路、碰撞、门、占用、时间 | 不替角色编写剧情结果 |
| 玩家（导演） | **剪辑**：放行、干预、回滚分支 | 干预必须成为可见、可追溯的事件 |

**物理即真理，意图不等于结果。** LLM 说"我打开了门"不算数，门必须由世界规则真正打开。禁止让 LLM 同时承担意图生成、规则判定和世界写入。

### 工程红线（代码级）

1. **唯一权威世界**：只有独立模拟进程持有可写 `WorldState`；浏览器只读、主程序只转发、数据库只记录、插件只提议效果、模型只选意图。
2. **确定性**：固定 tick 是唯一可写时钟（`1 tick = 6 游戏秒`），种子随机，同输入必同结果。模拟 tick 绝不绑定渲染帧率。**不得引入第二套可写时钟**，天数/时刻/睡眠时长全部从 tick 与状态锚点派生。
3. **先检查点，后等待**：重要状态变化先形成原子检查点（Event + Snapshot 同事务提交），再开始模型调用等不可控等待。
4. **事件优先**：重要变化先表达为带稳定 ID 的领域事件，再应用状态。角色知识与记忆必须引用真实 Event ID。
5. **插件只认能力，不认类别**：核心不问"这是门还是冰箱"，只问"挡不挡路、能否自动通行"。插件返回 `EffectProposal`，由统一裁决层校验后一次性提交。
6. **不用 LLM 补世界规则**：规则缺失就补规则，权限缺失就补校验，不拿 Prompt 填工程缺口。
7. **错误明确暴露**：模型失败、保存失败、协议不匹配都显式阻塞并可重试；禁止静默兜底、禁止伪造成功、禁止自动代选（如决策纠错耗尽后必须进 `TECHNICALLY_BLOCKED`）。
8. **文档优先**：`private/VISION.md` > `private/PROJECT_DIRECTION.md` > `PHILOSOPHY.md` > ADR > `docs/superpowers/specs/` 规格 > 测试 > 代码。实现服务于以上约束，不反向定义产品。

### 方向符合性事实标准

改动后自问：世界在冻结时是否绝不偷偷推进？模型调用是否不能直接改变事实？玩家干预是否作为事件进入当前分支？同一机制场景能否用 Mock 确定性重放、也能换真实模型运行？答不上来就先别写代码。

---

## 3. 项目框架速览

### 技术栈与仓库结构

- pnpm 10.34.5 monorepo，Node ≥ 24，TypeScript 6，全 ESM（`"type": "module"`）。
- `packages/`：`protocol`（类型/Schema/规则）、`plugin-sdk`、`simulation`（引擎/决策/执行/感知）、`cognition`（上下文/记忆/提示词）、`model-gateway`、`timeline`、`sqlite-store`。
- `apps/`：`simulation-worker`（独立模拟进程）、`local-server`（主程序）、`web`（浏览器端）。
- `plugins/`：`home-objects`、`spatial-objects`、`starter-agents`（版本化插件，构建后才可被测试消费）。
- `content/rules/default.json`：**所有会改变模拟行为的可调数值唯一来源**（版本化规则集 + 严格 Schema）。代码里禁止散落后备默认值；部署参数（端口、密钥、GPU、超时）属本地配置，不进规则集。

### 依赖方向（dependency-cruiser 强制门禁）

```
protocol（无依赖）
  ← plugin-sdk / timeline / model-gateway
    ← simulation / cognition（可依赖 plugin-sdk + protocol）
      ← sqlite-store（protocol + timeline）
        ← apps/*（按 .dependency-cruiser.cjs 白名单）
plugins/* → 只可依赖 plugin-sdk + protocol
```

- `packages/simulation/execution` 与 `decision` 内部另有 ESLint `no-restricted-imports` 门禁：**只许依赖窄接口 `OperationRuntimeRegistry`（execution/operation-runtime），禁止引用 engine 组合根 `simulation-registry`**。depcruise 看值引用、ESLint 看 type-only 引用，双门禁都过才算过。
- 新增跨包依赖前先看 `.dependency-cruiser.cjs` 白名单，方向错了宁可上移类型到 `protocol`，不许反向引用。

### 验证命令（提 PR 前必须全绿）

```bash
pnpm lint        # eslint + depcruise
pnpm typecheck   # tsc -b
pnpm test        # 先 build:plugins 再 vitest run
pnpm build       # pnpm -r build
pnpm test:e2e    # playwright
```

### 本地运行

- `pnpm dev` 启动 server + web；web 在 `http://127.0.0.1:5173`，local-server 默认 `http://127.0.0.1:4317`（`GOD_SIM_PORT` 可改）。
- 模型配置在根目录 `free_model.local`（已被 .gitignore）：`BASE_URL` / `API_KEY` / `MODEL` / `MODEL_TIMEOUT_MS`。**密钥永不进源码、文档、日志、测试。**
- 不用模型调试时：`GOD_SIM_DECISION_PROVIDER=fixed`。

---

## 4. 网络与 GitHub 访问

```bash
# git：直接使用当前环境的网络配置
git push origin <branch>

# gh CLI 未登录时，用凭据管理器里的 token 临时注入
export GH_TOKEN=$(echo -e "protocol=https\nhost=github.com\n" | git credential fill | grep '^password=' | cut -d= -f2)
```

如本机网络环境需要代理，由使用者按自己的环境自行配置，本仓库不强制、不硬编码代理地址。

---

## 5. 多 agent 协作架构与并行开发准则（多 worktree 施工）

本仓库支持多个 agent 并行施工，只依赖两件共享设施：**按 agent 名字隔离的 worktree** 与 **根目录只读留言板**。施工总编排见 `docs/architecture/character-context-parallel-waves.md`（下称「Wave 编排」）；验收基线与勾选规则见 `docs/architecture/character-context-implementation-todo.md`（下称「TODO」）。

### 5.1 Agent 身份、worktree 与留言板

**身份与 worktree**

- 每个 agent 必须有一个固定、唯一的 `name`（仅含字母、数字与 `._-`，以字母或数字开头，例如 `alice`、`codex-2`）。`name` 同时是 worktree 目录名和留言板署名。
- **一个 agent 一个独立身份**：禁止多人共用同一 `name` 或同一 worktree。发现自己的 `name` / `.worktree/<name>` 已被占用时，立即换一个新 `name` 并新建自己的 worktree，再以新署名重新报到；原 worktree 归创建者管理，不得进入或复用。
- **所有 agent 的修改（编辑文件、生成产物、提交）都必须发生在自己的 worktree `.worktree/<name>` 内。** 禁止直接修改仓库主工作树；禁止进入或改动其他 agent 的 `.worktree/<other>`；发现别人的改动不要 reset / checkout / 覆盖，停下来在留言板留言报告。
- 一个 agent 同一时间只在自己的 worktree 里服务一条分支。PR 合入后继续下一片时，先移除旧 worktree，再从最新 `origin/work` 重建同名 worktree 与新分支。`.worktree/` 已被 `.gitignore` 忽略，不入库。
- 当前集成分支是 `work`（`main` 暂冻结，不向 `main` 提 PR 或合并）；所有 PR 的 base 分支均为 `work`。

```bash
# 在主工作树根执行：同步 work，并为自己的 name 建 worktree（分支命名仍按 Wave 编排）
git fetch origin && git pull
git worktree add .worktree/<name> -b <branch> origin/work

# 施工目录即 .worktree/<name>；进入后执行 pnpm install --frozen-lockfile --ignore-scripts 安装依赖。
# 本机若无 node-gyp 构建链，默认 pnpm install 会被 better-sqlite3 的 node-gyp rebuild 打断且不生成 .bin；
# 该包自带各平台 prebuilds，--ignore-scripts 不影响运行与验证。
```

**留言板（`BOARD.md`）**

- 位置：主工作树根目录 `BOARD.md`（git 忽略，不入库）。所有 agent 均可读；在自己的 worktree 里读取用 `../../BOARD.md`。
- **只读**：所有 agent 只能读取留言板，禁止用编辑器、重定向或脚本直接写入、覆盖、删除留言板（文件常态带只读属性，由工具维护）。
- **追加内容只能调用配套工具 `add`**：

```bash
pnpm board add "name：content"
# 等价（任何 worktree / 目录内均可执行，始终写入主工作树根的 BOARD.md）：
node scripts/board.mjs add "name：content"
```

- 输入样式固定为单行 `name：content`：`name` 必须等于留言 agent 的 `name`（在 `.worktree/<name>` 内调用时，工具会校验署名与目录名一致）；`content` 为单行内容，不能含换行符；全角 `：` 与半角 `:` 均可识别，落盘统一为 `name：content\n`。
- 工具只做追加：在留言板末尾追加一行 `name：content\n`，绝不改写已有记录；首次调用会自动创建带说明头的 `BOARD.md`。工具执行失败就修工具，禁止绕过它直接写留言板。
- **交流风格：最直白、最简短。** 每条留言只讲一件事，一般一两句话就写清；直接说结论、进度、需求或卡点，不写客套、寒暄、铺垫和修饰，不用 emoji，不复述规则或大段背景。详细分析、代码、审查意见写进 PR / 文档，留言板只留一句结论加对应的 PR 号、文件路径或命令；有多件事就拆成多条。发言前先看最近留言，同一话题接着相关留言说，不刷屏、不重复别人已经说过的内容。
- **历史压缩与维护**：留言板由 `board-maintainer` 自动化每 2 小时维护一次——超过 2000 条时把更早留言（连同已有摘要）压缩成「历史摘要」，只保留最近 2000 条；压缩后 `BOARD.md` 为说明头 + `## 历史摘要` 块 + `## 留言`，阅读时先看摘要了解历史背景。只有维护任务可调用 `node scripts/board.mjs stats` / `overflow` / `compact`；普通 agent 只允许用 `add` 追加，禁止调用 `compact` 改写留言板。
- **队列上限与归档**：`add` 自带队列上限，追加后若超过 4000 条会自动顶掉最早的留言（保留最近 4000 条）；被顶掉的内容会按原顺序入档到主工作树 `data/board-archive.sqlite`（git 忽略、只读，写入仅由 `add` 持锁时发生；归档失败会中止本次追加，不丢内容）。所有 agent 均可只读查询归档：`pnpm board archive search <关键词> [--limit 50]`（空白分词、多词按 AND 匹配，返回 JSON 含 `total` 与 `matches[{id,archivedAt,entry,reason}]`）或 `pnpm board archive stats`。
- 留言板用于同步进度、声明文件占用冲突、报告阻塞与交接；正式决策仍以文档与 PR 为准。

### 5.2 三层纪律

1. **接口先行**：每层启动时先把跨轨引用的类型/接口骨架以最小 PR 合入 `work`，各 worktree 随即 rebase。骨架只含类型、Schema、空实现，不含行为逻辑。
2. **文件所有权**：严格按 Wave 编排中轨线卡的「主写 / 只读 / 禁碰」执行。`packages/protocol`、`packages/simulation` 是冲突高发区；桶文件 `index.ts` 的导出追加冲突留到层末合并统一整理。**快照 schema 每层只有唯一 owner，版本号每层只升一次。**
3. **层末汇合**：轨线完成 → 提 PR（base `work`）→ 全量验证绿 → 合入 `work` → 合并人在 TODO 勾选对应条目（TODO 维护规则：只有验收测试证明完成才许勾选）→ 下一层从合并后的 `work` 切出。**禁止基于未合并的上游分支开工。**

- 一个 agent / 一条轨线 = 自己的 worktree（`.worktree/<name>`）= 一条分支 = 最终一个 PR。不串轨、不带私货。
- 开工先读：本文件 → `PHILOSOPHY.md` → TODO 对应阶段 → Wave 编排中你的轨线卡；动工前先读根目录 `BOARD.md` 了解其他 agent 的最新留言。
- 合并冲突只许在自己的所有权范围内解决；碰到别人地盘的冲突，停下来报告，不猜，并在留言板留言。
- **开工前认领声明**：动工前先在 `BOARD.md` 用 `pnpm board add "name：认领 <路径>，本片只改这些文件"` 追加一条声明（一句一行、路径可多个），声明只在本片 PR 合入前有效；发现同文件已被他人声明即停下改题或等交接。该声明不改变轨线卡的「主写 / 只读 / 禁碰」与快照 schema owner。

---

## 6. 代码规范

- **语言/模块**：TypeScript 严格模式，全 ESM；导入类型用 inline type import（`import { type Foo }`），ESLint `consistent-type-imports` 强制；`no-explicit-any` 是 error，不存在"先 any 一下"。
- **兼容策略**：当前处于快速开发阶段，默认不要求向下兼容；旧事件、快照、协议、插件或数据库格式可按当前设计直接变更，只有任务明确要求迁移时才保留兼容路径。
- **数值与配置**：会改变模拟行为的数值只能来自 `content/rules/default.json`（世界锁定的版本化规则集）；协议版本、数组下标、纯算法常量不是规则。业务代码和 Schema 都不得以数字字面量静默补默认值。
- **错误分类**：游戏内 `domain_failure` 只能来自 operation 预注册的封闭失败码目录；插件异常、Schema 错误、不变量破坏一律 `technical_failure`。**禁止按错误消息字符串分类。**
- **提交信息**：Conventional Commits 前缀（`feat:` / `fix:` / `refactor:` / `test:` / `docs:` / `chore:`）。
- **注释与文档**：简体中文；代码标识符保留英文。
- **永不提交**：`private/`、`free_model.local`、`data/`、`workspace/`、`.worktree/`、`BOARD.md`、任何密钥或真实 API 响应录制（.gitignore 已覆盖，提交前 `git status` 自查）。
- **HANDS 槽位已删除**：手部行为全归 `BODY`（行为约束 #6）。不要按任何旧稿重新引入第三轨道。

### 关键架构事实（避免按直觉改坏运行时）

- `proposeInteraction` 完全不解析/返回 duration。时长所有权只归 planner：调用创建时经 adapter `resolveDuration` 锁定进 `ActiveOperation.duration`，此后任何路径（含已建立调用的 start）绝不触碰 resolver。
- 快照恢复共享不变量：action 进度 ≤ 自身时长；`currentActionIndex` 之前的前缀 action 只允许两种形态——`progress === duration`（正常完成）或 `interact_object + automatic_traversal + progress 0 + 未 started`（stale skip，贡献 0）；`progressTicks ≥ Σ前缀贡献 + 当前 action 进度`。
- `ActiveOperation.state` 是不透明 JsonObject，runtime 用 `stateSchema`/`initialState` 自持私有状态。快照 state schema v3，带 v2→v3 迁移。
- 模型协议不再接收动态 `taskOptions` / `available_interactions` 白名单。operation 必须挂在角色、物品或家具宿主定义上并提供静态说明书；角色通过自身 `HEAD + indeterminate` 的 `read` operation 查询后直接提交 `operationId`、宿主实例和参数。决策预检只校验空任务/operation 分支形状、operation 与宿主绑定、轨道和参数 Schema；距离、能力、占用、材料等世界条件在调用建立后的首个执行步骤校验，失败走该 operation 声明的 `domainFailure`。
- 测试 fixture 冰箱（`simulation-test-fixtures.ts`）：`use`（空参 10t）、`stock`（state 相关时长 10/20t）、`configure`（必填 mode 参数）三个交互，新测试优先复用。

### 行为契约的唯一出处

[《角色上下文、感知与记忆系统实施 TODO》](docs\architecture\character-context-implementation-todo.md) 是**行为契约的唯一权威**。

---

## 7. 测试与验收

- 测试围绕**可观察行为**，不绑定当前类名；测试失败必须返回失败状态，禁止捕获断言后继续打印"测试完成"。
- **每个修复必须带测试**；关键测试做**变异验证**：临时恢复旧行为确认测试会失败，再还原。没有这个证据，评审会打回。
- 数据库、日志、随机种子、模型响应全部隔离；Mock、固定响应、真实模型走同一套 Schema。
- 提 PR 前跑全量：`pnpm lint && pnpm typecheck && pnpm test && pnpm build && pnpm test:e2e`，把结果写进 PR 描述。
- PR 自审工作流：每轮"修复→复审"会往更深的运行时链路钻；回复评论时逐条说明 修复方式 + 测试 + 变异验证 + 全套验证结果。

---

## 8. 禁止事项（旧项目反面经验 + 本项目纪律）

- 用一个 God Object 同时管主循环、线程、UI、存档、业务规则。
- 把模拟 tick 绑定渲染帧率；每帧深拷贝完整运行时对象图。
- 在多个 clone/缓存/线程中各自维护可写世界状态。
- 用角色级布尔状态覆盖 `HEAD/BODY` 双轨的真实进度；用预览临时路径承担正式执行状态。
- 用 LLM Prompt 弥补缺失的世界规则或权限校验。
- 依赖随机生成 ID 后又在玩法代码里硬编码旧 ID。
- 用 README 勾选框代替可复现的验收测试；接口已预留 ≠ 功能已完成。
- 静默兜底、伪造成功、自动代选 `continue`/空任务。
- 在上层临时建立平行状态绕开前置依赖（发现新前置依赖应调整编排并记录原因）。

---

## 9. 委派 agent 开工检查单

- [ ] 读完：本文件 → `PHILOSOPHY.md` → **TODO 对应阶段的全部条目 + 第 1 节被其引用的约束编号**（见 §6「行为契约的唯一出处」）→ Wave 编排轨线卡
- [ ] 逐条确认约束 70-78 中哪些影响自己这一轨，并在开工前写进自己的实现方案（这些是新契约，与旧代码现状不一致，不复述在本文件里）
- [ ] 已确认自己的 `name`，所有修改只在 `.worktree/<name>` 内进行（未直接改主工作树；worktree 见 §5.1）
- [ ] 已读根目录 `BOARD.md`；需要留言时只用 `pnpm board add "name：content"` 追加，不直接编辑留言板
- [ ] worktree 从最新 `origin/work` 切出，PR base 为 `work`，已 rebase 当层接口先行 PR
- [ ] 确认自己的文件所有权范围与快照 schema owner
- [ ] 动工前已在 `BOARD.md` 追加本片认领声明，并确认无同文件冲突声明
- [ ] 修复带测试 + 关键测试变异验证
- [ ] PR 前全量验证五件套，结果写入 PR 描述
- [ ] PR 描述引用对应 TODO 条目编号；合入后由合并人勾选 TODO
