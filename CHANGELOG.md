# Changelog

## 2.2.0 — 2026-12-15

- **运行统计跨重启保留**：新增 `persistStats`（默认 false；随包/desktop profile 为 true），
  计数每 5 秒/卸载时原子写到 `<DSH_HOME>/exec-optimizer-stats-<profile>.json`（0600，仅数字；
  不保存工具参数、结果或会话内容）；Host 重启后恢复并行/重放/JSON 统计，避免重启后面板
  永远显示 0。状态文件读取失败/损坏不影响主流程。
- 版本升至 2.2.0；测试 103 项通过；bench 报告随源码长度重新生成（108,667→93,962 字符）。

## 2.1.2 — 2026-12-15

- 面板里的运行统计改为默认折叠：原生 `<details>` + `<summary>运行统计</summary>`，不再常驻三行文字；
  点开后显示并行/重放/JSON 三行，`GET /dsh-exec-optimizer` 数据口径与统计字段不变。
- 折叠摘要使用 DSH design tokens、键盘可操作；面板测试断言默认无 `open` 且正文位于折叠区。

## 2.1.1 — 2026-12-15

独立复评 P2 收口：口径诚实化、无作用域安全降级、真实契约固化与边界披露（无配置/开关接口变化）。

### 修复与口径

- **并行纠偏提醒留存口径**：提醒消息是普通 user 消息，会进入会话历史并在后续请求重发；
  `bench-report` 的并行净收益明确标为“不含纠偏提醒留存”，README 补充 N×K×77 token 的
  敏感性示例（10 次提醒×500 请求≈385k token，足以抵消 +155k 毛收益）。同时把长度阈值
  文档统一为 2048–4096 字符（代码实际按 JSON 文本 UTF-16 码元计数）。
- **benchmark 基线标注**：2.0.0 的 449 字符提示段 / 585 字符 schema / 103 字符提示来自删前
  历史记录，当前仓库没有旧实现、无法在本仓库重跑；报告与 JSON 改标 `kind: "assumed"` 并在
  说明/README 写明来源，`assumptions.baseline200Source` 记录不可复现。新增测试校验
  `bench-report.md/json` 与 `buildReport()` 一致（忽略生成时间）以及历史行必须标 `assumed`。
- **`estimatedTokensSaved` 更名**：改为 `grossEstimatedTokensSaved`，明确它只是 JSON 压缩 +
  重放参数省量的**毛收益**，不含 schema/提示/tool-addition/缓存成本；测试断言旧字段不存在。
- **去掉全局注册回退**：`retryToolsFor()` 只接受调用方 `agent.ctx` 作用域；非规范宿主没有
  `agent.ctx` 时安全降级——不注册 `retry_tool`、不挂重放提示、不写失败槽、打 warn，并记
  `retrySkipped`。真实 DSH Agent 必带 `agent.ctx`；测试与 benchmark 宿主补上作用域，另加
  无 `agent.ctx` 降级用例。
- **只保留下一步**：失败提示明确 `retry_tool (next step only)`；更晚按历史提示调用会得到
  宿主正常的 `UNKNOWN_TOOL` 工具错误（重新调用原工具即可），README 说明为何不保留多步
  （schema 135 token/步会使 R=4 净收益转负）。
- **in-history 路由限制**：README 补充 `toolUpdate: "in-history"` 下 `projectToolUpdates()`
  会因历史引用保留已移除工具声明（`dsh-llm/lib/types/content.js:237-304`、
  `dsh-llm/README.md:187`）；默认 `deepseek-flash` 的 `addition-only` 路由不保留
  （`dsh-llm-deepseek/lib/index.js:24-28`）。不再笼统承诺“平时 schema 恒为 0”。
- **真实契约测试固化**：`tools/contract-check.mjs` 新增验证失败后下一步
  `ToolStep.capture()` 与 `prompt.assemble({ scope })` 含 `retry_tool`、其它 agent 不含、
  模型忽略后 `step/end` 摘除、卸载释放。
- **净收益披露**：benchmark 增加每个 fixture 的采用率保本点（R=4/10）并声明采用率与提示
  缓存影响未离线量化；2048 字符阈值措辞改为依赖 R 与采用率的假设（保本 R ≈19/35/19，R=4/10
  采用率保本 ≈26%–41% / 40%–63%），不是跨所有会话的保证。
- **文档/版本**：`cordis.patch.yml` 顶部版本与描述更新；README 语料改写为“本插件自身
  `package.json`/`lib` 源文件 + 合成真实形状文本”；包版本升到 2.1.1；重新生成
  `bench-report.md/json`（语料 108,605 → 93,900 字符，省 14,705 / 13.5%，估算 token
  27,222 → 23,546；可记录 fixture 合计净 R=4 +1,263、R=10 +891 token）。

### 其它

- 测试 102 项全绿（含 bench 报告一致性测试），`tools/verify-client-bundle.mjs`、
  `tools/contract-check.mjs`、`tools/bench.mjs` 均通过。

## 2.1.0 — 2026-12-15

按需声明 `retry_tool`、运行统计可观测与可复现净收益 benchmark（仍只改三个开关，全部走 DSH 0.3.0-rc.2 公开契约）。

### 新增 / 增强

- **`retry_tool` 按 agent 懒注册**：只对 `isError === true` 且 `INVALID_ARGS`、参数 JSON
  为纯对象且文本长度在 2048–4096 字符的失败记账；记账后在调用方 `agent.ctx` 作用域注册
  `retry_tool`（其它 agent 看不到），下一次请求由宿主原生的 `tool-addition`/deferred
  declaration 生命周期带出；重放成功、模型忽略、重放失败再给一步、新 turn、`turn/end`、
  `agent/disposed`、卸载插件或关掉开关时按状态机摘除。平时 schema 常驻成本为 0。
- **移除常驻的失败重放提示词段**：参数语义收进工具 schema，失败结果只挂一行约 56–73
  字符的字段提示；2048 字符以下参数不记账（实测净收益为负，直接回退全量重发）。
- **可观测统计**：`view()` 新增 `toolCalls`/`singleCallSteps`/`batchSteps`/`batchCalls`/
  `batchRoundTripsSaved`/`retryAttempts`/`retrySuccesses`/`retryFailures`/`retrySuccessRate`/
  `retryRegistrations`/`retryActive`/`retrySchemaTokens`/`retrySchemaChars`/`retryCharsSaved`/
  `retryTokensSaved`/`jsonCompactions`/`jsonCharsSaved`/`jsonTokensSaved`/`estimatedTokensSaved`。
  面板底部展示摘要，`GET /dsh-exec-optimizer` 的 `optimizations` 返回同一份数据，并有测试。
- **可复现 benchmark**：新增 `tools/bench.mjs`（`npm run bench`）与 `bench-report.md`/
  `bench-report.json`。16 条语料（真实文件 + 真实形状 JSON/文本，107,961 字符）上
  JSON 压缩省 14,705 字符（13.6%，估算 token 27,061→23,385，省 3,676）；非整块/代码
  53,095 字符 0 改动；含并行命中/批量统计模拟、重放逐 fixture 净收益与保本 R（3 条
  可记录 fixture 合计净 +1,315/+1,021 token @R=4/10）、插件
  最小宿主模拟出的真实 `view()` 样本。`test/bench.test.js` 钉住报告不变量。
- **token/schema 口径模块** `lib/metrics.js`：与宿主 `dsh-token-meter` 一致的
  `CHARS_PER_TOKEN=4` / `BLOCK_OVERHEAD=4` 估算，失败后 schema 约 135 token（2.0.0 为
  约 147 token/轮常驻）。
- **前端**：面板显示运行统计块；`injectStyle()` 在已有同 id `<style>` 时更新内容，
  修复 HMR/重挂载停在旧样式的问题。

### 修复 / 测试补充

- 补充 P2 契约/单元测试：只认 `isError === true` 的 `INVALID_ARGS`；`pre-step` 状态机与
  `session/event` `step/end`/`turn/end`；`toolStep` 透传；下游 `block`/`value` 决策与
  批量异常 `partial` 转发；插件卸载/开关关闭摘除懒注册工具；端点 GET 统计与 POST 严格
  校验；`retry_tool` 入参校验；style HMR 更新；JSON 压缩返回 `count`/`tokensSaved` 统计。
- `tools/contract-check.mjs` 改用真实 `dsh-scope` 构造 agent 作用域，验证：加载时无
  `retry_tool` 常驻、失败后仅失败 agent 可见、重放成功、`additionalContexts`/
  `concludesTurn` 转发、卸载插件后懒注册工具被释放；真实 DSH 0.3.0-rc.2 上通过。
- 通用按需加载（`load_tools`/隐藏其它工具 schema）未恢复：`system-prompt/assemble`
  不再提供工具表，`deferLoading` 只有工具属主可声明，`tools.restrict` 会同时隐藏可调用性
  且 pre-step 晚于 `ToolStep.capture()`；证据与源码行号写入 README。复读抑制与提前压缩
  分别由宿主 `dsh-repeat-tool-reminder` / `dsh-compaction-basic` 负责；结果上限/落盘由
  TTO 负责，均不重复实现。

### 其它

- 测试 100 项全绿（含 bench 契约测试），`tools/verify-client-bundle.mjs` 与
  `tools/contract-check.mjs` 通过；版本升到 2.1.0。

## 2.0.0 — 2026-12-15

面向 DSH 0.3.0-rc.2 的破坏性收缩与契约修复。

### 修复

- `retry_tool` 改用 0.3.0-rc.2 的批量执行入口
  `tools.execute({ calls: [{ type: 'tool-call', id, name, arguments }], signal, agent })`；
  旧的无 `calls` 签名会直接抛出并被伪装成“重放失败”，导致重放永远不可用。
- 失败提示只在确实记录了可合并的失败后才挂出；不会再引导模型去调用
  “没有记录”的 `retry_tool`。
- pre-step 改写消息时保留决策的其它字段（`startsRequestSeries`），
  post-execute 改写内容时保留 `additionalContexts`；嵌套重放带回来的
  `additionalContexts` 也会转发到外层结果。
- 端点 POST 严格校验字段：未知键、非布尔值再也不会被静默接受。
- 状态写盘失败时不再假装成功：开关保持原值，端点返回 500。
- 移除对 `webServer` 的硬依赖，改为可选注入；无 UI 的宿主仍能加载插件。
- 失败记账只认 DSH 的 `INVALID_ARGS` 参数校验失败；失败提示的字段解析不再把枚举
  值/数组元素当字段（真实 `defineTool` 校验已用契约脚本核对）。
- `retry_tool` 手工校验入参（未知键、`patch`/`args` 同给、非法 `name` 拒绝），重放保留
  内层 text/image/file 内容块；`additionalContexts` 在 block/value 决策与批量异常
  `partial` 下也转发；并行纠偏用实际参数调用 `isConcurrencySafe(args)`，固定 false 的
  工具不再被提示合并；提醒插在 runtime-context 快照之前。

### 删除（当前宿主契约下失效或无法安全工作）

- 工具结果上限/落盘/`cacheSafe`：与 `dsh-tool-token-optimizer` 重复且旧契约设计已不成立；
  工具结果截断统一由后者负责。
- 按需加载（`load_tools`）：`system-prompt/assemble` 的瀑布入参不再包含工具列表
  （声明由 provider 在瀑布后合并且只读），`tools.schemas()` 也已不存在；该功能在
  0.3.0-rc.2 上完全失效且产生净成本。
- 提前自动压缩：`compaction.compactNow()` 只能空闲时调用，在 `agent/pre-step`
  必然抛 `already has active work`；提前压缩应通过 `dsh-compaction-basic` 的
  `thresholdRatio` 配置实现。
- 复读抑制：DSH 的每个新 turn 都从 step 1 开始，且纯文本助手输出会结束 turn，
  原判定条件在真实循环中无法成立。
- 旧的 `/tmp/dsh-fix` live-verify、benchmark 报告与对应测试/工具。

### 其它

- 版本门：`engines.dsh >=0.3.0-rc.2 <0.4.0`。
- 测试（83 项）与 `tools/contract-check.mjs` 覆盖真实契约：`defineTool` 原生参数校验
  （含 enum 字段解析）、
  批量 execute 重放、`startsRequestSeries` / `additionalContexts` 保留、block/value 决策、
  并行分类器实际参数（含超 4KB 不可判定）、写盘失败、只认结构化 `INVALID_ARGS`、
  重放转发 `concludesTurn` / `toolStep`、端点单字段严格校验、已删功能不再注册。
