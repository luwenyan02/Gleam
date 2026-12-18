# agent-lite 实施计划

> 执行方式：先建前置最小评测集拆分模型与控制层影响（任务 0），再按任务 1–6 顺序推进；每个任务先写失败测试，再做最小实现，单一目的提交（中文 Conventional Commits），按持续授权推送 `preview/orbstack` 并核对 `Preview checks`。

**目标**　在 2.0 预览中用约 150 行的线性循环和 6 个固定本机工具替换现有智能体控制层，先用功能开关并行运行，评测通过后再切换并删除旧模块。

**依据**　[架构审查](../../Gleam-2.0-Architecture-Review.md) 第四、六节。三项决策已于 2026-12-17 确认：同会话同模型不重复授权；工具不能结束任务，核验只守金额；MCP 与技能移出 2.0 验收。

**技术栈**　TypeScript、Vitest、Dexie、Playwright（Python e2e）。复用 `readTaskData`、`executeQueries`、`recheck`、`trialFor`、`requestToolTurn`、`parseActionProposal`、`commitAction` 等领域层，不改数据库结构与 `.skbak` 备份格式。

## 前置约定（开工前确认）

| 待拍板边界 | 本计划采用的默认值 | 说明 |
| --- | --- | --- |
| 新循环步数与时间上限 | 默认 `maxSteps = 8`（配置层可调至 12），`timeoutMs = 120000` | 任务 8 同步修订 [设计文档 4.2](../../Gleam-2.0-Design-and-Requirements.md#L102) 原"5 次决策 / 6 次调用"上限 |
| 试算仅 `inspect` 未执行 `exclude` | 界面卡片标「仅查看 · 未调整」，回答末尾附加"未排除任何流水，仍为原始合计"提示 | 保护用户不被误导；严格验收中若用户要求排除而模型漏调 `exclude`，仍判未完成目标（不冒充通过） |

## 范围

| 包含 | 不包含 / 首期限制 |
| --- | --- |
| 账本查询、生活记录检索、打卡统计、跨源按日去重、账本试算、心愿与安排草稿 | MCP、个人技能、联网搜索、定位导航（保留旧路径，2.1 再接） |
| 已核验原生工具协议（`nativeToolEndpoint` 返回有效地址） | JSON 兼容协议继续走旧路径；首期复用 `nativeRequest` 固定 `stream: false`（普通聊天暂不做流式改造，列为后续体验优化项） |
| 会话级多源授权、线性记录与原件失效复核、精确金额追溯提示 | 目标覆盖、字段计数、证据组映射等自然语言语义证明；未核验原生工具时**不静默回退**，须给出明确界面提示 |

## 文件结构

### 新建目录 `app/src/core/agentLite/`

每个文件只负责一件事；代码总量参考约 700–900 行，**以可读、可维护为先，禁止为凑行数压缩或把逻辑塞回 `lifeChatSession.ts`**：

| 文件 | 职责 |
| --- | --- |
| `loop.ts` | 线性循环：轮前检查 → 请求模型 → 多源逐一授权 → 顺序执行工具 → 观察追加，直到模型不再调用工具 |
| `tools.ts` | 6 个固定本机工具的 schema 与执行器，包装并重新投影领域层返回值 |
| `consent.ts` | 会话级授权：按（会话、模型、端点）记住已同意的资料类别，支持手动撤回与全量失效 |
| `transcript.ts` | 线性记录、原件变更/`aiExcluded` 失效占位、压缩与 `regenerate` 游标截断 |
| `money.ts` | 回答中金额的精确可追溯校验与统一试算状态提示 |
| `runLiteTask.ts` | 组装上述模块、衔接 `memoryGrant` 与 `assertModelSend`，返回 `TaskAnswer` 兼容子集 |

### 改动的既有文件

| 文件 | 职责 |
| --- | --- |
| `app/src/core/types.ts` | `SETTING_DEFAULTS` 新增点分键 `'life.agentLite': false as boolean` |
| `app/src/core/repo/backupRepo.ts` | `sanitizeDumpForBackup` 与 `applyRestore` 过滤 `'life.agentLite'`，不污染 `.skbak` 备份 |
| `app/src/features/settings/aiSettings.ts` | 提供实验开关 UI，以及未核验原生工具协议时的明确提示与一键核验引导 |
| `app/src/features/life/lifeChatSession.ts` | 按开关与协议分流、维护会话内 `LiteSessionState`、`regenerate`/重试旧消息截断、承接 `memoryGrant` 与 `assertModelSend`、传递试算观测列表 |
| `app/src/features/life/lifeChat.ts` | 提供「撤回本会话资料授权」入口、开关变更提示新开会话、未核验原生协议回退提示、复用 `openAssistantAction` 消费 `task.proposal` |
| `app/src/features/life/ledgerQueryView.ts`、`app/src/features/life/taskHistory.ts` | 渲染每次 `ledger_trial` 观测的独立试算卡，明确区分「试算已调整」与「仅查看 · 未调整」，列出排除项、关联退款及原/现合计 |

## 核心接口（`loop.ts`）

```ts
export type LiteSource='ledger'|'diary'|'habits'|'wish'|'memory';
export interface LiteTool {
  schema:{type:'function';function:{name:string;description:string;parameters:object}};
  /** 读取个人资料时返回本次涉及的全部去重类别（如 ['diary','wish']），由 consent 逐一放行；试算与草稿返回 []。 */
  sources?:(args:Record<string,unknown>)=>LiteSource[];
  /** 返回值一律作为观察回传模型，不能结束任务。 */
  run(args:Record<string,unknown>,signal:AbortSignal):Promise<unknown>;
}
export interface LiteLoopOptions {
  messages:unknown[]; tools:LiteTool[];
  /** 每轮请求模型前执行：核验 life.aiEnabled、目的地未变、离线否决，以及历史观察原件未修改/未删除/未设为 aiExcluded。 */
  beforeModelRequest?:(signal:AbortSignal)=>Promise<void>;
  request:(messages:unknown[],tools:unknown[],signal:AbortSignal)=>Promise<{content?:string;tool_calls?:unknown[]}>;
  authorize:(source:LiteSource,signal:AbortSignal)=>Promise<boolean>;
  signal:AbortSignal; maxSteps?:number /*默认 8*/; timeoutMs?:number /*默认 120000*/;
}
export interface LiteLoopResult {
  status:'answered'|'stopped'|'budget'|'failed';
  reply:string; messages:unknown[]; observations:{tool:string;args:unknown;value:unknown}[];
}
```

循环与错误处理规则：

1. 只有四种终态：模型回复不含工具调用（`answered`）、`signal` 中止（`stopped`）、步数/时间/连续错误上限耗尽后不带工具完成最后一次总结（`budget`）、或遇到致命错误直接终止（`failed`）。
2. **区分两类错误**：
   - **可恢复观察错误（转为 `role: 'tool'` JSON 回传模型，累计连续 3 次则转入 `budget` 收尾）**：未知工具、非法参数 JSON、`assertMcpArgs` 参数不符、`QueryPlanError` / 无效行号与组号、任一 `authorize(source)` 返回 `false`（该次工具不执行，明确告知拒绝了哪类来源）。
   - **致命错误（立即终止返回 `failed`，不得塞进工具观察）**：`beforeModelRequest` 失效（AI 关闭、配置/原件已变化、离线否决）、以及 `nativeRequest` 抛出的 `AiConfigError`、`ToolSupportError`、`AiResponseError`（401/403/429/5xx/断网）与 `AgentError('stale'|'refusal'|'truncated')`。
3. 系统提示词固定（含必要的简洁账本口径：人民币以分核算、转账与借贷不算日常收支、支出按口径扣除关联退款），不随轮次重建，不拼接 JSON 状态；用户消息为原话，不做 JSON 包装。

## 任务

### 任务 0　前置最小本机评测集（先拆清模型与控制层影响）

- 新建 `app/scripts/run-agent-lite-eval.mjs` 与 `app/eval/agent-lite/cases/*.json`（先建 15–20 个本机虚构场景：账本盘点、S03 试算排除、跨源按本地日去重、多轮指代、拒绝后交付、缺条件追问；**不使用盲测题库**，复用 Vitest + `fake-indexeddb` 环境执行）。
- **步骤 1（离线验证脚手架）**：用脚本化模拟模型跑通上述 15–20 题，把每条轨迹（`messages`）保存为 `.tmp/eval/<commit>/<case>.json`，确认通过率统计可用。
- **步骤 2（获准预算后跑真实模型基线）**：在现版本 `runPersonalTask` 上分别跑 `deepseek-v4.1-flash-1214` 与 `qwen4-max` 做同集对照，确认瓶颈多少来自模型、多少来自控制层，再展开任务 1–6。**真实模型调用会产生费用，执行前需用户单独确认模型与预算。**

### 任务 1　开关与备份策略

- 在 `app/src/core/types.ts` 的 `SETTING_DEFAULTS` 增加 `'life.agentLite': false as boolean`。
- 在 `app/src/core/repo/backupRepo.ts` 的 `sanitizeDumpForBackup()` 过滤掉 `'life.agentLite'` 行，并在 `applyRestore()` 中删除传入包携带的 `'life.agentLite'` 行，保证实验开关仅在本机生效、不进入 `.skbak` 导出包、恢复后不意外开启，且保持 v6 备份校验兼容。
- 建立 `app/src/core/agentLite/` 目录与骨架导出。
- 测试 `app/tests/agent-lite-flag.test.ts`：默认关闭；`setSetting('life.agentLite', true)` 后 `getSetting` 为 `true`；`sanitizeDumpForBackup(await exportAll())` 结果不含 `'life.agentLite'`；`restoreAll` 导入含该键的旧/外部包后本机 `'life.agentLite'` 仍为 `false`。

### 任务 2　线性循环 `loop.ts`

测试 `app/tests/agent-lite-loop.test.ts`，用脚本化的假模型：

- 模型先调用 `a`、再调用 `b`、最后输出文字：执行顺序为 `a`、`b`，`messages` 依次为 `assistant(tool_calls)` → `tool` → `assistant(tool_calls)` → `tool`，`status === 'answered'`。
- 工具返回任何值都不结束循环（构造返回 `{stop:'x'}` 的工具，断言模型仍收到下一次请求）。**此用例锁住 S03 工具提前终止的根因。**
- **多源逐一授权**：构造 `sources: () => ['diary', 'wish']` 的工具，若 `authorize('diary') === true` 且 `authorize('wish') === false`，断言 `tool.run` 未执行、两个来源均被询问、错误观察明确提及 `wish` 被拒。
- **两类错误分流**：未知工具、非法 JSON、schema 不符返回错误观察；连续 3 次错误观察后最后一次请求 `tools` 为空且 `status === 'budget'`；`beforeModelRequest` 或 `request` 抛出 `stale`/`AiResponseError` 时立即终止并返回 `status === 'failed'`，不进入错误观察。
- 步数达到 `maxSteps` 后不再提供工具完成总结；120 秒超时后 `status === 'budget'` 且不接纳迟到结果；`signal` 中止后 `status === 'stopped'`。

实现要点：参数校验复用 `mcpSchema.ts` 的 `assertMcpArgs`；同一回复中的多个工具调用按顺序执行（不做并发调度）。

### 任务 3　固定 6 个本机工具 `tools.ts`

| 工具 | 包装与重新投影规则 | `sources` |
| --- | --- | --- |
| `query_ledger` | 复用 `readTaskData('query_ledger', ...)`，但在 `tools.ts` 中重新投影：**默认不附带未请求的均值/极值/首末日/平均间隔**（仅按 `statistics` 显式输出）；当单组命中 `<= 50` 笔（或显式 `detail` 且未超 `evidenceLimit`）时，直接按组输出 1-based `group`、1-based 行号 `n`、日期、金额（分）、分类、商家、备注及 `linkedRefundOf`（指向原支出行号 `n`）的 `rows`，超限返回 `{ omitted, totalRows }` 提示缩小范围；会话状态保存 `ref`（如 `L1`）→ 当前 `QueryReview` 与 `verify()` | `['ledger']` |
| `query_life` | 限定 `sources` 仅允许 `['diary', 'wish', 'memory']`（账单查询一律走 `query_ledger`）。若包含 `memory` 且 `getSetting('life.autoRecall') !== true`，不弹窗读取且直接返回 `{ memoryOff: true, ... }`；其余按 `readTaskData('query_life', ...)` 执行并登记 `verify()` | 去重后的 `args.sources`（排除关闭时的 `memory`） |
| `query_habits` | 复用 `readTaskData('query_habits', ...)`，按需附带受上限控制的去重打卡日期列表 | `['habits']` |
| `query_records` | 复用 `readTaskData('query_records', ...)`，在本机完成跨账单、打卡、日记的按本地自然日去重统计，完整支撑"上个月上了几次陶艺课"等跨源场景 | `['ledger', 'diary', 'habits']` |
| `ledger_trial` | 入参 `{ ref, op: 'inspect'|'exclude'|'restore'|'reset', group?: number, rows?: number[] }`（`group` 与 `rows` 均 1-based；单组可省略 `group` 默认 `1`，多组必填）。校验后转为 0-based `group: g - 1` 与 `indices: rows.map(n => n - 1)` 调用 `recheck(currentReview, edit)`，**成功后用返回的 `nextReview` 更新会话内 `ref` 指针**以累积后续操作。基于 `trialFor(nextReview)` **始终返回完整结构化状态**：`{ ref, group, op, changed, excluded: [{ n, amountFen, note }], linkedRefundsExcluded: [{ n, amountFen, linkedToN }], totalFen, originalTotalFen, remainingRows }`（`changed` 按前后 `removed` 集合是否真正变化判定，`inspect` 与重复排除恒为 `false`；`originalTotalFen` 取 `trial.original.results[g-1].summary.expenseFen`）。`recheck` 抛错转为错误观察 | `[]` |
| `draft_action` | 复用 `app/src/core/actionProposal.ts` 的 `proposalSchema` 与 `parseActionProposal(args)`（不调用自然语言猜词函数 `inferAction`），校验通过后挂载到本轮结果 `proposal`，返回 `{ drafted: true, proposal }`，由界面 `openAssistantAction` → `commitAction`/`undoAction` 提交与撤销 | `[]` |

测试 `app/tests/agent-lite-trial.test.ts`（S03 虚构底表）：

| n | 流水 | 金额 |
| --- | --- | --- |
| 1 | 1251 | 110.25 |
| 2 | 1252 | 62.80 |
| 3 | 1253 | −15.20（1252 的退款） |
| 4 | 1255 | 26.40 |
| 5 | 1257 | 23.80 |
| 6 | 1262 | 31.50 |

- `query_ledger` 默认一次返回带 `n=1..6`、备注及 `linkedRefundOf` 的 `rows`，合计 `23955` 分，不带未请求的 `averageFen`/`largestFen` 等附加统计。
- `ledger_trial inspect` 返回 `changed: false, totalFen: 23955, originalTotalFen: 23955`。
- `ledger_trial exclude rows:[2, 4]` 返回 `changed: true, totalFen: 16555`，`linkedRefundsExcluded` 含 1253；原账表 Dexie 中 6 条流水金额与 `deletedAt` 不变。
- **连续累积与幂等**：先 `exclude rows:[2]` 得 `19195`，再 `exclude rows:[4]` 累积得 `16555`；再重复 `exclude rows:[2]` 返回 `changed: false, totalFen: 16555`。
- **多组查询校验**：有 2 组查询结果时未传 `group` 返回错误观察，传 `group: 2` 才正确操作第 2 组。
- 同额异物：另造一笔 62.80 无关流水，排除 `n=2` 不影响它；`restore rows:[2]` 后 `totalFen: 21315`；`reset` 后回到 `23955`。
- 账本在两次调用之间被修改：`recheck` 报错被转成错误观察「账本或查询条件已变化，请重新查询」，不返回旧金额。
- 另有 `app/tests/agent-lite-tools.test.ts` 覆盖 `query_records` 跨源按本地日去重、`query_life` 禁止传 `ledger` 且 `autoRecall=false` 时不弹窗、以及 `draft_action` 对 `parseActionProposal` 合法与非法参数的校验。

### 任务 4　会话授权、线性记录与原件失效 `consent.ts` / `transcript.ts`

`consent.ts` 测试 `app/tests/agent-lite-consent.test.ts`：

- 同一会话、同一模型端点：读取账单首次弹窗，第二次及后续轮次不再弹窗；多源查询逐一询问。
- 切换模型或端点、新开会话、刷新页面、或点击「撤回本会话资料授权」：已授予类别全部失效。
- 拒绝后本会话内同类别再次请求仍会询问（拒绝不被记住为永久拒绝，但当次返回拒绝观察）。

`transcript.ts` 测试 `app/tests/agent-lite-transcript.test.ts`：

- 第二轮请求包含第一轮的用户原话、工具调用与结果、助手回答。用户问"第二个呢"时，模型看到的正是上一轮展示给用户的顺序（不再需要 `recall_previous`）。
- **原件变更与排除 AI 失效复核**：每条本机工具观察绑定对应 `verify()` 与来源类别。续轮外发前运行复核；若日记被编辑、删除、设为 `aiExcluded`，或 `life.autoRecall` 被关闭导致含 `memory` 的旧观察失效，立即将该条 `tool` 消息的 `content` 替换为不含隐私原文的失效占位 `{"stale":true,"source":"...","note":"原件已变更或不再允许 AI 读取，已移除原内容"}`，并撤销该类别的本会话授权，确保已排除隐私绝不再随续轮外发。
- **配对安全的压缩**：总长度超过 60,000 字符时，**仅替换最早的 `role: 'tool'` 消息的 `content` 为一行摘要 JSON（工具名、参数、条数、合计），严禁孤立删除 `tool` 消息破坏 `tool_calls`/`tool_call_id` 配对**；用户原话与助手回答保留。若活跃账单明细被压，模型可调用 `ledger_trial inspect` 取回当前行清单。
- **重答截断与历史切换**：记录每轮边界游标；用户点「重新回答（`regenerate=true`）」或重试较早消息时，同步截断该轮之后的 `transcript` 与 `L*` 引用；模型或端点变化后清空旧记录中的工具结果。
- 入口接入 `assertModelSend(question)` 离线否决；首轮若存在 `lifeChatSession.ts` 传入的 `memory`/`manualMemory`，在 `beforeModelRequest` 中执行 `assertTurnFresh` 校验后再随用户上下文携带。

### 任务 5　精确金额追溯 `money.ts`

测试 `app/tests/agent-lite-money.test.ts`：

- 从回答中提取人民币金额（`165.55 元`、`¥165.55`、`165.55元`、`1,234.50`）。
- **严格精确白名单（取消多笔任意和/差）**：白名单仅包含：
  1. 本会话观察中精确出现的数值：行 `amountFen`/`netFen`、汇总各 `Fen`、分组小计、试算 `totalFen`/`originalTotalFen`、已排除项与关联退款金额及净排除额 `originalTotalFen - totalFen`；
  2. 用户本轮原话中自带的数字（避免预算或参考数误报）。
- **S03-1 回归锁死**：模型自行重复扣退款写出 `224.35`（恰好等于 `239.55 - 15.20`），因不在精确白名单中，必须触发警告。
- **统一试算状态提示（与任务 6 完全对齐）**：
  - 若本轮最后一次试算 `changed === true` 且回答提及 `originalTotalFen` 却未提及最新 `totalFen`，末尾附加「当前试算已调整，最新合计为 X 元（原合计 Y 元），请以下方试算卡片为准。」；
  - 若本轮最后一次试算 `changed === false`（例如仅调用 `inspect`），回答末尾统一附「本次仅查看试算状态，未排除任何流水，当前仍为原始合计 Y 元。」；
  - 若回答含白名单外金额，末尾附加「以下金额无法与本次查询结果对应，请以账本为准：…」，**绝不替换原回答**。

### 任务 6　接入聊天页与 e2e

- `runLiteTask.ts` 组装循环、工具、授权与记录，返回 `TaskAnswer` 兼容子集：`reply`、`steps`、`sources`、`records`（供展开依据与试算卡渲染）、`partial`（`budget`/`failed` 时为真）、`proposal`（来自 `draft_action`）。
- 分流与可见提示（`lifeChatSession.ts:252` + `lifeChat.ts` + `aiSettings.ts`）：
  - 当 `getSetting('life.agentLite')` 开启且本轮未指定技能时：若 `nativeToolEndpoint` 有效则调用 `runLiteTask`；**若尚未核验原生工具协议，在 AI 设置与聊天状态条给出明确提示与核验入口，告知当前暂走旧路径（不静默降级）**。
  - 同一会话内切换开关时提示用户新开会话以保持记录一致；聊天页提供「撤回本会话资料授权」按钮。
- 试算状态卡片（`ledgerQueryView.ts` / `taskHistory.ts`）：每次 `ledger_trial` 观察在回答下方渲染独立状态卡，明确标出「试算已调整」或「仅查看 · 未调整」、排除行号与关联退款，以及原/现合计。
- e2e `app/e2e/test_agent_lite.py`（模拟模型、虚构账本，覆盖 360 / 390 深色 / 430 / 1280 视口）：
  1. **S03 两轮排除**：首轮查询 239.55；次轮模拟模型先 `inspect` 再 `exclude [2, 4]`，首屏答 165.55，卡片显示「试算已调整」，原账页金额不变。
  2. **只 `inspect` 未变更（与任务 5 对齐）**：模型只 `inspect` 后答 239.55，卡片标「仅查看 · 未调整」，且回答末尾附「本次仅查看试算状态，未排除任何流水，当前仍为原始合计 239.55 元。」。
  3. **S03-1 错额提示**：模拟模型答 224.35，页面保留回答并在末尾显式提示金额无法对应。
  4. **三轮引用**："按天数列打卡" → "第二个是哪天开始的"，第二轮请求体直接包含第一轮展示顺序，未出现 `recall_previous`。
  5. **多源逐一拒绝**：`query_life(['diary', 'wish'])` 同意日记、拒绝心愿，断言整次未读心愿且网络请求无心愿内容，模型照常作答。
  6. **原件排除 AI 失效**：第 1 轮读日记后将该日记设为 `aiExcluded`，第 2 轮续问的网络请求体中不含该日记原文。
  7. **重新回答截断**：点击「重新回答」后再次追问，断言请求体中不包含被替换的那轮作废分支。
  8. **草稿与撤销**：`draft_action` 生成安排草稿，未确认前数据库无新增；点击确认保存有回执；撤销后恢复。

### 任务 7　完整对比评测（需单独授权真实模型调用）

- 将任务 0 的评测集扩充至约 40 个本机场景（新增更多跨期、同额异物、多组试算、预算截断场景）。
- 同一评测集分别跑旧路径 `runPersonalTask` 与 `agentLite`（`deepseek-v4.1-flash-1214` 与 `qwen4-max`），对比两版通过率、步骤数、token 消耗与安全底线零违规情况。**执行前需用户确认模型与预算。**

### 任务 8　文档同步

- 更新 [设计与需求](../../Gleam-2.0-Design-and-Requirements.md)：4.1 改为线性循环与 6 个固定本机工具；4.2 步数上限与超时对齐本计划前置约定；4.3 改为会话级授权与线性记录；6.2 验收范围改为本机智能体，MCP 与技能列为 2.1。
- 同步更新 `docs/PROJECT_STATUS.md` 2.0 条目与 `docs/ASSISTANT_TOOLS.md` 的 2.0/2.1 适用范围说明。

## 本计划的退出标准

1. 任务 0 的离线评测脚手架就绪；任务 1–6 的单测、`tsc --noEmit`、`npm run build`、`app/e2e/test_agent_lite.py` 与既有全量单测通过；敏感信息检查通过；`preview/orbstack` 对应提交的 `Preview checks` 通过。
2. `life.agentLite` 默认关闭，旧路径与 `.skbak` 备份行为不变（既有 e2e 与备份校验不回退）。
3. 严守安全底线：多源无漏审、原件变更/`aiExcluded` 不二次外发、S03-1 `224.35` 必被警告、未确认写入为零。
4. 任务 0 与任务 7 得到旧路径与 `agentLite` 的同集实测对比后，再另立计划决定是否默认开启并删除 `agentPlan`、`agentState`、`agentDelivery`、`agentObjects`、`agentContext`、`agentDependencies` 等旧模块。

## 风险与应对

| 风险 | 应对 |
| --- | --- |
| flash 模型在无引导时选错工具、漏调 `exclude` 或分叉 | 任务 0 先用 `qwen4-max` vs `flash` 拆因；工具描述保留简明账本口径；试算卡与精确金额提示兜底 |
| 线性记录过长或压缩破坏配对 | 任务 4 只替换最早 `tool` 消息的 `content`，严禁删消息；活跃试算可由 `inspect` 恢复明细 |
| 原件跨轮被改或设为排除 AI | `beforeModelRequest` 逐轮调用 `verify()`，失效即脱敏占位并撤回授权 |
| 会话授权与现有 `memoryGrant` 冲突 | `life.autoRecall` 关闭或撤回时立即同步阻止读取并清理旧记忆观察 |
| 与旧路径共存期间行为分叉 | 开关默认关闭；切换开关时提示新开会话；未核验原生协议显式提示而非静默回退 |
