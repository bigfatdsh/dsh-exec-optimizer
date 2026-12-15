# dsh-exec-optimizer —— 执行优化（DSH 0.3.0-rc.2）

输入栏右侧一个闪电图标，点开是三个开关和一份默认折叠的运行统计。全部挂在 DSH **公开契约**的钩子上，
**没有一处包住模型调用**，失败方向一律是「原样工作」。

| 开关 | 默认 | 作用 | 主要成本 / 收益 |
| --- | --- | --- | --- |
| 并行工具调用 | **开** | 在系统提示词里加一段纪律：互不依赖的工具调用必须放进**同一条消息**；连续三步只发一个可并行的调用时，再当面提醒一次。宿主本来就会并发执行同一组调用，每合并一次就省掉一整轮请求。 | 常驻 577 字符（≈145 token/轮）；一次合并省一整轮上下文重发 |
| 失败重放 | **开** | 工具参数失败（DSH `INVALID_ARGS` 且参数 JSON 文本长度为 2048–4096 字符）被记录后，只发 `{"patch":{出错的字段:新值}}` 就能重放。`retry_tool` **按 agent 作用域懒注册**：失败后下一步才出现，成功或不用后摘掉；非规范宿主缺 `agent.ctx` 时安全跳过。 | 2.0.0 的 449 字符常驻说明段已删（历史基线，见下）；默认 addition-only 路由失败前 schema 为 0，失败后约 1 步 ≈135 token（in-history 路由移除后声明可能因历史引用保留）；失败提示约 73–90 字符 |
| JSON 压缩 | **开** | 工具返回的整块 JSON 去掉字符串之外的空白（缩进、换行、键后的空格），字段与数值一个字节都不改，仍然是合法 JSON。只做无损压缩，**不截断、不落盘**。 | 零常驻成本；见下方实测语料 |

> 工具结果的截断/落盘/取回路径由 [`dsh-tool-token-optimizer`](../dsh-tool-token-optimizer)
> 单独负责；两者可以同时安装。本插件不截断、不落盘，只对整块 JSON 做字节保真的空白压缩。

## 为什么 2.0.0 只剩三个开关，以及 2.1.x 恢复/增强了什么

1.1.0 的另外五个功能在当前 DSH 0.3.0-rc.2 上要么契约已变、要么前提不成立；2.0.0 整块删除，
2.1.x 在此基础上做了**按需工具声明**、统计可观测与净收益量化：

| 1.x 功能 | 当前结论 |
| --- | --- |
| 工具结果上限 + `cacheSafe` | 与 `dsh-tool-token-optimizer` 的预算/落盘/恢复重复；两套裁剪叠加会出现双恢复路径、预算互相破坏。工具结果统一由 TTO 管；2.1.x 不恢复。 |
| 通用按需加载（`load_tools` 隐藏其它工具 schema） | 旧实现依赖已不存在的 `system-prompt/assemble` 工具数组改写；当前公开契约不可安全实现（证据见下）。**2.1.x 把本插件自己的 `retry_tool` 做成失败后按 agent 懒注册**，走宿主原生 `tool-addition` / deferred 声明生命周期，不新增 `load_tools`，也不需要常驻 `defer_loading` 工具声明。 |
| 提前自动压缩 | `compaction.compactNow()` 只能在 agent 空闲时调用；`agent/pre-step` 时 agent 必然在 running。提前压缩应通过 `dsh-compaction-basic` 的 `thresholdRatio` 配置（本机 profile 已设 0.3）；2.1.x 不重复实现。 |
| 复读抑制 | DSH base 已内置 `@deepseek-ai/dsh-repeat-tool-reminder`（3/5/8 次阈值，按 agent 独立记账、新用户消息清零）；旧判定条件在真实循环中不成立。2.1.x 不重复实现。 |
| `webServer` 硬依赖 | 改为可选注入，没有 UI 的宿主也能加载，只是没有面板端点。 |

### 通用按需加载为什么没有恢复（DSH 0.3.0-rc.2 源码依据）

1. **旧钩子已不给工具表**：`dsh-system-prompt/lib/index.js` 的 `assemble()` 文档写明
   `tool declarations stay provider-owned`（588–593），工具 provider 在 645–656 收集 schema，
   而 `system-prompt/assemble` 瀑布的入参只有 sections/contexts/variables（685–697）；
   插件无法在这里隐藏/改写其它插件工具的 schema。
2. **原生 `deferLoading` 只有定义属主能声明**：`defineTool()` / 注册表投影 /
   `system-prompt` 组装保留 `deferLoading: true`（`dsh-tools/README.md:212`），
   DeepSeek 提供方把它映射为 `defer_loading`（`dsh-llm-deepseek/lib/index.js:1900`），
   默认 `deepseek-flash` 路由是 `toolUpdate: "addition-only"`（同文件 24–28）。
   该标记不会产生 `tool-addition` 记录；对动态新增的工具，`dsh-llm/lib/types/content.js`
   的 `projectToolUpdates()`（237–304）会把 addition 声明为 deferred，并只保留
   能激活它的 `tool-addition` 开发者消息。**这正好是本插件 `retry_tool` 懒注册走的路径**：
   失败后在 agent 作用域注册，宿主在下一次 `request/header` 变化处自动写 `tool-addition`
   （`dsh-agent-loop/lib/index.js:1042-1070`），不需要我们自己写协议消息。
3. **`tools.restrict` 不是等价替代**：`dsh-tools/lib/index.js:573-596` 的限制会同时隐藏
   schema 和可调用性（`get`/dispatch 都看不到），要恢复可用必须额外注册 `load_tools`
   并配合 `agent/created` / 每次 `load` 重写 mask；而且 `agent/pre-step` 运行在
   `ToolStep.capture()` 之后（`dsh-agent-loop/lib/index.js:712-719`），在 pre-step 里改
   限制会慢一步。它会改变工具集/前缀缓存并强制模型先调一次 `load_tools`，没有模型 A/B
   数据前默认启用风险大于收益，因此本轮只对**自有工具**做懒注册，不引入通用 `load_tools`。

## 它挂在哪儿（以及刻意不挂哪儿）

| 钩子 | 用途 | 为什么是它 |
|---|---|---|
| `systemPrompt.section` | 并行纪律一段文字 | 只加文字，不加工具；关掉时返回空串，零成本 |
| `tools/post-execute` | 失败记账 + 失败提示 + JSON 压缩 + 统计 | 结果还没进会话、还没发出去；改写时保留 `additionalContexts` |
| `tools.register`（agent 作用域） | 失败后才注册 `retry_tool` | 宿主公开契约；只在失败被记录后按需注册，其它 agent 看不到；成功/忽略后摘除 |
| `session/event` | 并行单发模式观察 + 步骤调用计数；step/end 推进懒注册状态机 | 只读流水；每个 step 只留最多 4 个工具名与原始参数（超过 4KB 的参数不保留） |
| `agent/pre-step` | 插入并行纠正提醒；新 turn 清理状态 | 保留决策其它字段（如 `startsRequestSeries`）；提醒插在 snapshot 前 |

## 失败重放（2.1.1 按需注册）

- `retry_tool` 只在**参数校验失败**（`result.isError === true` 且 DSH
  `INVALID_ARGS`）且参数 JSON 长度在 **`MIN_RECORDED_ARGS = 2048` 到
  `MAX_RECORDED_ARGS = 4096`** 之间、参数是纯对象时记账。小于 2048 字符的参数不记也不挂提示：
  一次重放的省量抵不过 schema + 提示残留的成本（取决于后续请求数 R 与采用率，见
  benchmark 的保本 R/采用率保本点）；大于 4KB 不记以限制内存。净收益测算见
  `bench-report.md`，阈值与提示长度由 `lib/replay.js` 常量钉住。
- 失败结果末尾只挂一行很短的提示（约 73–90 字符），点名出错字段并写明
  `retry_tool (next step only)`；系统提示词里不再有
  常驻的失败重放说明段——参数语义写在 `retry_tool` 自己的 description/参数说明里，
  它只在需要时进入上下文。
- 注册**只使用**调用方 agent 的 `agent.ctx` 作用域（真实 DSH 的 `Agent` 必带 `agent.ctx`，
  `ToolsService` 按 agent 路由），只对该 agent 可见。**绝不回退全局注册**：非规范宿主
  没有 `agent.ctx` 时安全降级——不注册 `retry_tool`、不挂重放提示、打一条 warn，
  并在统计里记 `retrySkipped`（不会把 schema 污染给所有 agent）。状态机：
  失败后注册（`fresh`）→ 下一次请求前（`pending`/`offered`）→ 成功（`used`）或模型没调用
  （`offered`）在 `step/end` 摘掉；重放失败回到 `fresh` 再给一步机会；新 turn / `turn/end` /
  `agent/disposed` / 卸载插件 / 关掉开关立即释放。
- **只在下一次请求可见的取舍**：失败提示会留在会话历史里，而 `retry_tool` 只再给一步
  （成本核算见下：若保留多步，schema 135 token/步会让 R=4 的净收益转负）。提示明确
  `next step only`；如果模型在更晚时候仍按旧提示调用，宿主会返回正常的
  `UNKNOWN_TOOL` 工具错误，模型重新调用原工具即可，不会损坏状态。为了不重复常驻
  schema，这是有意选择的边界。
- **in-history 路由限制**：默认 `deepseek-flash` 是 `toolUpdate: addition-only`
  （`dsh-llm-deepseek/lib/index.js:24-28`），移除工具时重建 baseline 并不再保留声明；
  但在 `toolUpdate: "in-history"` 的路由上，`projectToolUpdates()`（`dsh-llm/lib/types/content.js:237-304`，
  另见 `dsh-llm/README.md:187`）会为历史引用保留被移除工具的声明。因此这类路由上
  “失败前 schema 为 0”成立，但失败后即使 `step/end` 摘掉注册，提供方请求的工具声明里
  仍可能保留 `retry_tool`；这是 DSH 历史重放契约的要求，不是本插件能单方面消除的。
- 重放内部用当前宿主批量入口：
  ```js
  tools.execute({
    calls: [{ type: 'tool-call', id, name, arguments: JSON.stringify(args) }],
    signal,
    agent,
  })
  ```
- 重放结果返回的 `additionalContexts` 会被转发到外层 `retry_tool` 的 post-execute
  决策（包括下游 `block` / `value` 决策与批量异常 `partial` 里的上下文）；inner
  结果的 text/image/file 内容块也会原样交给模型；保留 `concludesTurn` 并转发当前
  `toolStep`；同一个失败可以补多次，每个 turn 只留最近 3 次失败记录（step 1 开新 turn
  时清空），LRU 上限 64 个会话。

## JSON 压缩的边界与实测

- 只处理整块（trim 后首尾 `{`/`[`）合法 JSON，原文 ≥256 字符且至少省 1%；字符串内部
  与数字字面量逐字节保留（不 `parse`+`stringify` 重排），`compactJsonContent` 只动
  `type === 'text'` 块，富内容原样保留。
- **不扩展到嵌在普通文本/日志/代码里的 JSON 片段**：`read` 等工具返回的是文件原文，
  改片段会篡改文件内容；benchmark 的 `ndjson-events` / `hybrid-log-with-json` /
  `read-repo-source` 等逐条验证 0 改动。
- `tools/bench.mjs` 在 16 条可复现语料（本插件自身的 `package.json` / `lib/*.js` 等
  真实文件 + 确定性强形状生成的 JSON/文本，共 108,667 字符）上实测：8 条整块 JSON 被
  压缩，**省 14,705 字符（13.5%），估算 token 27,237 → 23,561（省 3,676）**；非整块/代码
  53,801 字符 0 改动。明细见
  [`bench-report.md`](bench-report.md) / [`bench-report.json`](bench-report.json)。

## 并行纪律的限制

- 并行纪律是“让模型做”，不是“强制模型做”。宿主只在模型已经把多个调用发进同一
  条消息时才并发；插件不能把一条消息拆开或合并。
- 纠偏会用这一步记录的**实际参数**调用工具的 `isConcurrencySafe(args)`，只有返回
  `true` 才提示；固定返回 false 的工具（如 `retry_tool`、独占文档操作）不会被提示合并。
  参数无法解析、超过 4KB 记录上限或分类器抛错时按不可并行处理。
- 运行统计按 `session/event` 的 `tool/call` + `step/end` 计数：`batchSteps` 是 ≥2 个
  调用的 step，`batchRoundTripsSaved = Σ(调用数-1)` 是“串行会多出的轮次”的**估算**；
  `batchNudges` 是实际插入的纠偏提醒数。

## 可观测统计（面板 / 端点）

`handle.optimize.view()` 的统计同时出现在面板底部默认折叠的「运行统计」块和
`GET /dsh-exec-optimizer` 的 `optimizations` 字段里（`POST` 只改开关并回读开关值）。
启用 `persistStats`（随包/desktop profile 已启用）后，计数会写入 profile 专用文件并在 Host
重启后恢复；不存参数、结果或会话正文：

| 字段 | 含义 |
|---|---|
| `assemblies` | 并行纪律段被组装次数 |
| `toolCalls` / `singleCallSteps` / `batchSteps` / `batchCalls` / `batchRoundTripsSaved` | 观察到的工具调用与批量合并统计 |
| `batchNudges` | 并行纠偏实际插入次数 |
| `hints` | 失败结果挂上重放提示次数 |
| `retries` / `retryAttempts` / `retrySuccesses` / `retryFailures` / `retrySuccessRate` | 重放次数/成功/失败/成功率（百分比） |
| `retryRegistrations` / `retryActive` / `retrySkipped` / `retrySchemaTokens` / `retrySchemaChars` | 懒注册次数、当前已注册 agent 数、无作用域/注册失败跳过次数、schema 成本 |
| `retryCharsSaved` / `retryTokensSaved` | 重放省下的参数重新生成量 |
| `jsonCompactions` / `jsonCharsSaved` / `jsonTokensSaved` | JSON 压缩块数与省量 |
| `grossEstimatedTokensSaved` | **毛收益**：`jsonTokensSaved + retryTokensSaved`；不含 schema/提示/tool-addition/缓存成本 |
| `retrySlots` / `singleCall` | 当前失败槽数、单发模式状态（有界诊断） |

测试钉住了：端点的 GET 统计字段、UI 统计块渲染且默认折叠（`<details>` 无 `open`、`<summary>` 可见）、`session/event` 批量/单发计数、
懒注册与显式开关/卸载清理、无 `agent.ctx` 的安全降级、`isError` 校验、`pre-step`/
`toolStep`/`block`/`value`/`partial` 转发、style HMR 更新。

## 配置

在 `cordis.patch.yml` 的 `exec-optimizer` 行里改（**未知键会被拒绝**，写错键插件不会加载）：

| 键 | 默认 | 说明 |
|---|---|---|
| `parallelDefault` / `retryDefault` / `jsonCompactDefault` | `true` | 三个开关的首次装配默认值 |
| `persist` | `true` | 开关写到 `<DSH_HOME>/exec-optimizer.json`，重启后保持 |
| `persistStats` | `false` | 运行统计每 5 秒/卸载时原子写到 `<DSH_HOME>/exec-optimizer-stats-<profile>.json`（0600，仅数字计数）；重启后恢复；随包/desktop profile 为 `true` |
| `file` | 空 | 状态文件路径；留空用 `<DSH_HOME>/exec-optimizer.json` |
| `log` | `false` | 装配时打一行 warn，列出当前开关 |

旧版本状态文件里的已删除键会在加载时自动清理。开关状态改完后**下一个模型步骤**生效。

## 端点

| 请求 | 作用 |
|---|---|
| `GET /dsh-exec-optimizer` | 三个开关的值、面板登记表、运行统计 `optimizations` |
| `POST /dsh-exec-optimizer { "jsonCompact": false }` | 写一个开关；未知字段、非布尔值、空对象都返回 400；写盘失败返回 500 |

端点只注册在提供 `webServer` 的宿主上；没有它时插件照常工作。

## 测试、验证与测评

```bash
# 单元/集成测试（103 项，使用 Electron 自带 Node；有普通 node 时可换 node）
ELECTRON_RUN_AS_NODE=1 "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness" \
  --test test/*.test.js
ELECTRON_RUN_AS_NODE=1 "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness" \
  tools/verify-client-bundle.mjs
# 真 DSH 0.3.0-rc.2 契约核对（Electron 自带 Node 可直接读 app.asar）：
ELECTRON_RUN_AS_NODE=1 "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness" \
  tools/contract-check.mjs
# 可复现 benchmark + 净收益报告（写 bench-report.md/json）：
ELECTRON_RUN_AS_NODE=1 "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness" \
  tools/bench.mjs
```

`contract-check.mjs` 把插件挂到当前安装的 DSH Cordis、system-prompt、tools 与 native tool
registry 上，真实执行一次参数失败 → 提示 → 按 agent 作用域懒注册 → `retry_tool` 批量重放
→ `additionalContexts`/`concludesTurn` 转发 → 插件卸载释放懒注册工具；并核对
`agent.ctx` 作用域隔离、失败后下一步 `ToolStep.capture()` 与 `prompt.assemble()` 包含
`retry_tool`、其它 agent 不含、模型忽略后 `step/end` 摘除、卸载释放。升级 DSH 后所有命令
都要重跑。

## 净收益小结与负收益处理

- 常驻成本：2.0.0 的并行段 577 + 重放说明 449 + `retry_tool` schema 585 字符
  ≈ 405 token/轮——其中 2.0.0 数字是**历史记录值（标 `assumed`，无法在本仓库重跑）**；
  2.1.1 无失败时只剩并行段 ≈145 token/轮（相对历史基线约省 260 token/轮），默认
  addition-only 路由下 `retry_tool` schema 在失败后才出现约 1 步（135 token），
  提示 73–90 字符；`in-history` 路由移除后声明可能因历史引用保留（见上）。
- JSON 压缩：语料实测省 14,705 字符 / 3,676 token（16 条样本，8 条生效），无新增常驻成本。
- 并行：常驻 145 token/轮，一次合并省一整轮 120k 字符上下文（≈30,000 token）；按假设
  模型平均每 1000 请求至少合并 5 次即保本（`bench-report.md` 按 10 次合并测算净 +155,000 token）。
  该净收益**不含并行纠偏提醒的留存成本**：提醒作为普通 user 消息进入会话历史，
  之后每次请求都会重发；若触发 N 次、每次后续留存 K 个请求，则额外成本约 N×K×77 token
  （例如 10 次 × 500 请求 ≈ 385k token，足以抵消上述毛收益）。真实触发频率/留存长度
  未离线量化，README/bench 不再把 +155k 当作扣除提醒后的完整净收益。
- 重放：`bench-report.md` 在**假设模型 100% 采用重放**、schema 只占 1 步的前提下，3 条
  可记录 fixture 合计净收益 R=4 为 **+1,263 token**、R=10 为 **+891 token**；逐条保本
  后续请求数 R ≈ 19 / 35 / 19（edit/write/workflow）。**采用率/提示缓存未在离线环境
  量化**：若采用率为 p，期望净 = p×省下参数重生成 − schema − 提示×R，按本语料
  R=4 的采用率保本点约 26%–41%，R=10 约 40%–63%；低于保本采用率或 R 更长时净收益
  会转负。2048 字符是**在“下一步会被采用、R 在上述范围”的假设下**选出的记录下限，不是
  跨所有会话的保证；**低于 2048 字符的参数不记录**，直接回退到模型全量重发（收益为 0）。
  如果某项功能在真实会话里测得净收益为负，可关掉对应开关（schema/提示零常驻），并
  优先调整阈值/提示长度而不是继续加常驻文本。

## 安装

作为 profile 的一个 bundle：

```jsonc
// ~/.dsh/profiles/<profile>/package.json
{
  "dependencies": { "dsh-exec-optimizer": "link:/path/to/dsh-exec-optimizer" },
  "dsh": { "profile": { "bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "dsh-exec-optimizer"] } }
}
```

宿主重启后，输入栏右侧出现闪电图标。

## 已知边界

- 不含：工具结果裁剪/落盘（TTO）、提前压缩（宿主 `dsh-compaction-basic`）、通用按需加载
  （见上文源码依据）、复读抑制（宿主 `dsh-repeat-tool-reminder`）。
- JSON 压缩只处理整块合法 JSON，原文至少 256 字符且至少省 1% 时生效；不解析重排、
  不改数字/字符串字面量；不处理嵌入片段。
- 并行纠偏每个 turn 最多触发一次；触发后的提醒文本作为 user 消息保存在会话历史中，
  后续请求会继续重发（直到历史被压缩/移除），并非只在当前 turn 计费。
- 重放只记录 JSON 文本长度 2048–4096 字符的纯对象参数；超过 3 条只留最近 3 条；一个 turn 内有效，新 turn 清空。
- `retry_tool` 只注册在 `agent.ctx` 作用域；没有 `agent.ctx` 的非规范宿主安全跳过，
  不注册、不提示、记 `retrySkipped`。失败提示明确只在下一步有效；更晚按历史提示再调用
  会得到宿主 `UNKNOWN_TOOL` 工具错误（重新调用原工具即可）。`in-history` 路由可能保留
  已移除工具的声明（DSH 历史契约，见上）。

## 许可

MIT。见 [`LICENSE`](LICENSE)。
