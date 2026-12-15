# dsh-exec-optimizer 测评数据

生成于 2026-12-15T13:49:12.976Z（node v24.22.3，版本 2.2.0）

> 口径：`measured` 是实测（跑发布代码/插件）；`computed` 是有假设的推算，假设写在文末；`assumed` 是 2.0.0 历史基线值（当前仓库已无旧实现，无法在本仓库重跑）。
> token 估算与宿主 `dsh-token-meter` 一致：`CHARS_PER_TOKEN = 4`、每块 `BLOCK_OVERHEAD = 4`。

| 项目 | 指标 | 前 | 后 | 省 | 省% | 口径 | 说明 |
|---|---|---:|---:|---:|---:|---|---|
| JSON 压缩 | 工具结果语料（16 条，8 条被压缩） | 108667 | 93962 | 14705 | 13.5% | measured | 估算 token 27237 → 23561（省 3676） |
| JSON 压缩 | 估算 token（宿主口径，每块 +4） | 27237 | 23561 | 3676 | 13.5% | measured | CHARS_PER_TOKEN=4，与 dsh-token-meter 一致 |
| JSON 压缩 | 整块 JSON 子集（10 条，含已压缩/过短/已 minified） | 54866 | 40161 | 14705 | 26.8% | measured | 过短（<256）或已 minified 的结果原样保留；非整块文本 0 改动 |
| JSON 压缩 | 安全边界：非整块文本 / 代码 / 嵌入 JSON 片段 | 53801 | 53801 | 0 | 0% | measured | 逐条校验原样返回；不扩展到嵌入片段（read 返回的是文件原文，改片段会篡改内容） |
| 并行纠偏 | 命中模拟（2 会话各 3 步单发 + 1 个 2 调用批量步骤） | 0 | 2 | -2 | 0% | measured | 命中 2 次；每会话最多 1 次；批量步骤不误伤 |
| 并行纪律 | 常驻提示词/轮 | 0 | 577 | -577 | 0% | measured | ≈ 145 token/轮；开关关闭时为 0 |
| 并行纠偏 | 提醒成本/次命中 | 0 | 305 | -305 | 0% | measured | ≈ 77 token/次；提醒作为 user 消息进入历史，后续请求会继续重发，此处只计首次插入成本（留存成本未含在下方净收益） |
| 并行工具调用 | 净收益（1000 请求、10 次合并，不含纠偏提醒留存） | 300000 | 145000 | 155000 | 51.7% | computed | 假设上下文 120000 字符/轮（≈30000 token），一次合并省 N-1 次重发；保本合并数 ≈ 5 次/1000 请求；不含纠偏提醒留存（每条≈77 token×后续请求数） |
| 常驻成本 | 失败重放提示词段/轮（2.0.0 历史 → 当前） | 449 | 0 | 449 | 100% | assumed | before 为 2.0.0 历史值（无法在本仓库重跑），≈113 token/轮；after 为当前实测 0 |
| 常驻成本 | retry_tool schema/轮（失败前；2.0.0 历史 → 当前懒注册） | 585 | 0 | 585 | 100% | assumed | before 为 2.0.0 历史值（≈147 token/轮，无法重跑）；after 当前失败前 0，失败后默认 addition-only 路由约 1 步（≈135 token），in-history 路由声明可能因历史引用保留 |
| 常驻成本 | 2.0.0 历史 → 当前无失败时总常驻成本（并行段 + 重放段 + schema） | 405 | 145 | 260 | 64.2% | computed | before 含 2.0.0 历史值（无法在本仓库重跑）；重放部分约省 260 token/轮；失败提示从 103 字符压到约 73 字符 |
| 常驻成本 | 失败提示长度（2.0.0 历史 → 当前） | 103 | 90 | 13 | 12.6% | assumed | before 为 2.0.0 历史值（无法重跑，≈26 token）；after 当前实测≈23 token；提示会随历史被后续请求重发，且只在下一步有效 |
| 失败重放 | 失败 fixture edit：全量重发 vs 补丁（参数字符） | 2346 | 37 | 2309 | 98.4% | measured | 二次调用参数省 2309 字符（≈ 577 token）；提示 90 字符 |
| 失败重放 | 失败 fixture edit：净收益（R=4 个后续请求） | 577 | 227 | 350 | 60.7% | computed | 净 = 省下的参数重生成 577 − schema 135（1 步） − 提示 23×4；保本 R≈19；采用率保本≈39.3%（假设采用后才有省量） |
| 失败重放 | 失败 fixture edit：净收益（R=10 个后续请求） | 577 | 365 | 212 | 36.7% | computed | 净 = 省下的参数重生成 577 − schema 135（1 步） − 提示 23×10；保本 R≈19；采用率保本≈63.3%（假设采用后才有省量） |
| 失败重放 | 失败 fixture write：全量重发 vs 补丁（参数字符） | 3305 | 63 | 3242 | 98.1% | measured | 二次调用参数省 3242 字符（≈ 811 token）；提示 73 字符 |
| 失败重放 | 失败 fixture write：净收益（R=4 个后续请求） | 811 | 211 | 600 | 74% | computed | 净 = 省下的参数重生成 811 − schema 135（1 步） − 提示 19×4；保本 R≈35；采用率保本≈26%（假设采用后才有省量） |
| 失败重放 | 失败 fixture write：净收益（R=10 个后续请求） | 811 | 325 | 486 | 59.9% | computed | 净 = 省下的参数重生成 811 − schema 135（1 步） − 提示 19×10；保本 R≈35；采用率保本≈40.1%（假设采用后才有省量） |
| 失败重放 | 失败 fixture workflow：全量重发 vs 补丁（参数字符） | 2156 | 44 | 2112 | 98% | measured | 二次调用参数省 2112 字符（≈ 528 token）；提示 80 字符 |
| 失败重放 | 失败 fixture workflow：净收益（R=4 个后续请求） | 528 | 215 | 313 | 59.3% | computed | 净 = 省下的参数重生成 528 − schema 135（1 步） − 提示 20×4；保本 R≈19；采用率保本≈40.7%（假设采用后才有省量） |
| 失败重放 | 失败 fixture workflow：净收益（R=10 个后续请求） | 528 | 335 | 193 | 36.6% | computed | 净 = 省下的参数重生成 528 − schema 135（1 步） − 提示 20×10；保本 R≈19；采用率保本≈63.4%（假设采用后才有省量） |
| 失败重放 | 失败 fixture bash：跳过记录（参数 347 字符） | 0 | 0 | 0 | 0% | measured | 低于 2048 字符下限：一次重放的省量抵不过 schema + 提示残留，不记录不挂提示（采用率/缓存影响未离线量化） |
| 失败重放 | 失败 fixture read：跳过记录（参数 42 字符） | 0 | 0 | 0 | 0% | measured | 低于 2048 字符下限：一次重放的省量抵不过 schema + 提示残留，不记录不挂提示（采用率/缓存影响未离线量化） |
| 失败重放 | 可记录 fixture 合计净收益（R=4） | 1916 | 653 | 1263 | 65.9% | computed | 3 条可记录 / 2 条跳过；阈值 2048–4096 字符；假设模型 100% 采用重放，采用率/提示缓存未离线量化 |
| 失败重放 | 可记录 fixture 合计净收益（R=10） | 1916 | 1025 | 891 | 46.5% | computed | 3 条可记录 / 2 条跳过；阈值 2048–4096 字符；假设模型 100% 采用重放，采用率/提示缓存未离线量化 |
| 可观测统计 | 模拟会话：并行纠偏命中 / 批量步骤 / 估算省下轮次 | 0 | 4 | -4 | 0% | measured | batchNudges=1, batchSteps=1, batchCalls=3, batchRoundTripsSaved=2, toolCalls=6 |
| 可观测统计 | 模拟会话：重放次数 / 成功率 / 省下参数字符 | 0 | 2 | -2 | 0% | measured | retries=2, retrySuccesses=1, retryFailures=1, retrySuccessRate=50%, retryCharsSaved=4806, retryTokensSaved=1201 |
| 可观测统计 | 模拟会话：JSON 压缩块数 / 省下字符 / 估算 token | 0 | 1 | -1 | 0% | measured | jsonCompactions=1, jsonCharsSaved=431, jsonTokensSaved=107; endpoint GET 暴露同一份 view() |

### JSON 压缩 · 逐条语料（实测）

| 素材 | 工具 | 类别 | 前字符 | 后字符 | 省字符 | 前 token | 后 token | 生效 | 无损校验 |
|---|---|---|---:|---:|---:|---:|---:|---|---|
| read-json-package | read | whole-json | 1395 | 1104 | 291 | 353 | 280 | 是 | 通过 |
| bash-npm-outdated | bash | whole-json | 15257 | 11185 | 4072 | 3819 | 2801 | 是 | 通过 |
| grep-matches-json | grep | whole-json | 13458 | 10078 | 3380 | 3369 | 2524 | 是 | 通过 |
| session-export-json | bash | whole-json | 6423 | 3716 | 2707 | 1610 | 933 | 是 | 通过 |
| tool-schema-json | read | whole-json | 2391 | 1818 | 573 | 602 | 459 | 是 | 通过 |
| bash-dir-list | bash | whole-json | 13068 | 9767 | 3301 | 3271 | 2446 | 是 | 通过 |
| read-tsconfig-json | read | whole-json | 632 | 330 | 302 | 162 | 87 | 是 | 通过 |
| json-escaped-strings | bash | whole-json | 666 | 587 | 79 | 171 | 151 | 是 | 通过 |
| json-minified | bash | whole-json-minified | 1550 | 1550 | 0 | 392 | 392 | 否 | 通过 |
| json-short-pretty | bash | whole-json-short | 26 | 26 | 0 | 11 | 11 | 否 | 通过 |
| ndjson-events | bash | not-whole-json | 1279 | 1279 | 0 | 324 | 324 | 否 | 通过 |
| hybrid-log-with-json | bash | not-whole-json | 609 | 609 | 0 | 157 | 157 | 否 | 通过 |
| read-repo-source | read | text | 27886 | 27886 | 0 | 6976 | 6976 | 否 | 通过 |
| grep-source-hits | grep | text | 14236 | 14236 | 0 | 3563 | 3563 | 否 | 通过 |
| test-runner-output | bash | text | 6185 | 6185 | 0 | 1551 | 1551 | 否 | 通过 |
| read-markdown | read | text | 3606 | 3606 | 0 | 906 | 906 | 否 | 通过 |

### 失败重放 · 逐条 fixture（实测 + 推算）

| fixture | 是否记录 | 完整参数 | retry 入参 | 提示(token) | schema(token) | R=4 净收益 | R=10 净收益 | 保本 R | R=4 采用率保本 | R=10 采用率保本 |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| edit | 是 | 2346 | 37 | 23 | 135 | 350 | 212 | 19 | 39.3% | 63.3% |
| write | 是 | 3305 | 63 | 19 | 135 | 600 | 486 | 35 | 26% | 40.1% |
| workflow | 是 | 2156 | 44 | 20 | 135 | 313 | 193 | 19 | 40.7% | 63.4% |
| bash | 否(below-min-args) | 347 | 30 | 20 | 135 | 0 | 0 | - | - | - |
| read | 否(below-min-args) | 42 | 51 | 19 | 135 | 0 | 0 | - | - | - |

### 可观测统计 · 模拟会话真实 view()

```json
{
  "assemblies": 0,
  "toolCalls": 6,
  "singleCallSteps": 3,
  "batchSteps": 1,
  "batchCalls": 3,
  "batchRoundTripsSaved": 2,
  "hints": 1,
  "retries": 2,
  "retryAttempts": 2,
  "retrySuccesses": 1,
  "retryFailures": 1,
  "retryRegistrations": 1,
  "retrySkipped": 0,
  "retryCharsSaved": 4806,
  "retryTokensSaved": 1201,
  "replayErrors": 0,
  "jsonCompactions": 1,
  "jsonCharsSaved": 431,
  "jsonTokensSaved": 107,
  "batchNudges": 1,
  "retrySlots": 1,
  "retryActive": 0,
  "retrySuccessRate": 50,
  "retrySchemaTokens": 135,
  "retrySchemaChars": 522,
  "grossEstimatedTokensSaved": 1308,
  "singleCall": {
    "sessions": 1,
    "nudges": 1
  }
}
```

### 推算用的假设

```json
{
  "charsPerToken": 4,
  "blockOverhead": 4,
  "contextCharsPerRequest": 120000,
  "parallelScenario": {
    "requests": 1000,
    "merges": 10
  },
  "retryRemainingRequests": [
    1,
    4,
    10,
    20
  ],
  "retryMinArgsChars": 2048,
  "retryMaxArgsChars": 4096,
  "retryAdoptionAssumption": "基准净收益假设模型 100% 采用重放；若采用率为 p，期望净 = p×省下参数重生成 − schema − 提示×R；采用率/提示缓存影响未离线量化",
  "baseline200Source": "2.0.0 历史值来自删前版本记录（备份 bench-report/README），当前仓库没有 1.x/2.0 旧实现，无法在本仓库重跑",
  "baseline200": {
    "retrySectionChars": 449,
    "retrySchemaChars": 585,
    "retryHintChars": 103
  }
}
```

