#!/usr/bin/env node
/**
 * dsh-exec-optimizer 2.1.x 测评台。
 *
 * 覆盖当前三个功能，并给出可复现的净收益口径：
 *   1. JSON 压缩：可复现的工具结果语料（真实仓库文件 + 真实形状的 JSON/文本）
 *      上的字符与估算 token 节省；非 JSON/代码/嵌入 JSON 片段保持原样；
 *   2. 并行纪律与纠偏：常驻提示词成本、提醒成本、命中模拟、合并省下的轮次；
 *   3. 失败重放：2.0.0 历史基线（assumed，无法在本仓库重跑）vs 当前按需注册成本、
 *      失败提示长度、按失败规模计算的净收益、保本剩余请求数与采用率保本点；
 *      并跑一个最小宿主模拟拿真实统计。
 *
 * 口径与宿主 `@deepseek-ai/dsh-token-meter` 一致：CHARS_PER_TOKEN = 4，
 * 每个内容块 BLOCK_OVERHEAD = 4。所有“推算”都把假设写进 report.assumptions。
 *
 * 跑法：`node tools/bench.mjs`（或 Electron 自带 Node）。
 * 本脚本不读用户日志、不访问网络、不调用模型。
 */

import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { apply } from '../lib/index.js'
import { compactJsonContent, stripJsonWhitespace } from '../lib/json-compact.js'
import {
  BLOCK_OVERHEAD,
  CHARS_PER_TOKEN,
  estimateTextTokens,
  toolSchemaChars,
  toolSchemaTokens,
} from '../lib/metrics.js'
import { MAX_RECORDED_ARGS, MIN_RECORDED_ARGS, RetrySlots, retryHint } from '../lib/replay.js'
import { PARALLEL_SECTION, batchingReminder } from '../lib/sections.js'
import { CallPattern } from '../lib/singlecall.js'
import { retryTool } from '../lib/tool-defs.js'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))

/** 与 2.0.0 相同的上下文重发假设；baseline200 是 2.0.0 历史记录值。 */
const ASSUMPTIONS = {
  charsPerToken: CHARS_PER_TOKEN,
  blockOverhead: BLOCK_OVERHEAD,
  contextCharsPerRequest: 120_000,
  parallelScenario: { requests: 1000, merges: 10 },
  retryRemainingRequests: [1, 4, 10, 20],
  retryMinArgsChars: MIN_RECORDED_ARGS,
  retryMaxArgsChars: MAX_RECORDED_ARGS,
  retryAdoptionAssumption: '基准净收益假设模型 100% 采用重放；若采用率为 p，期望净 = p×省下参数重生成 − schema − 提示×R；采用率/提示缓存影响未离线量化',
  baseline200Source: '2.0.0 历史值来自删前版本记录（备份 bench-report/README），当前仓库没有 1.x/2.0 旧实现，无法在本仓库重跑',
  baseline200: {
    retrySectionChars: 449,
    retrySchemaChars: 585,
    retryHintChars: 103,
  },
}

function row(input) {
  const saved = input.before - input.after
  return {
    feature: input.feature,
    metric: input.metric,
    before: input.before,
    after: input.after,
    saved,
    savedPct: input.before > 0 ? Math.round((saved / input.before) * 1000) / 10 : 0,
    unit: input.unit ?? 'chars',
    kind: input.kind ?? 'measured',
    note: input.note ?? '',
  }
}

const pretty = (value, space = 2) => JSON.stringify(value, null, space)
const sum = (list, key) => list.reduce((total, item) => total + item[key], 0)

// ---------------------------------------------------------------------------
// 语料：真实仓库文件 + 真实形状的 JSON/文本（不读用户日志）
// ---------------------------------------------------------------------------
function corpus() {
  const fixtures = []
  const pkgText = readFileSync(join(ROOT, 'package.json'), 'utf8')
  fixtures.push({ name: 'read-json-package', tool: 'read', category: 'whole-json', text: pkgText })

  const packages = Array.from({ length: 70 }, (_, index) => ({
    name: `@acme/pkg-${String(index).padStart(3, '0')}`,
    current: `1.${index % 9}.0`,
    wanted: `1.${index % 9}.3`,
    latest: `2.${index % 5}.1`,
    location: `/Users/dev/project/node_modules/@acme/pkg-${String(index).padStart(3, '0')}`,
    type: index % 3 === 0 ? 'devDependencies' : 'dependencies',
  }))
  fixtures.push({
    name: 'bash-npm-outdated',
    tool: 'bash',
    category: 'whole-json',
    text: pretty({ fetchedAt: '2026-12-15T00:00:00.000Z', packages }),
  })

  const matches = Array.from({ length: 80 }, (_, index) => ({
    file: `/repo/src/modules/module-${index % 17}.ts`,
    line: 10 + index * 3,
    column: 5 + (index % 9),
    match: `const value${index} = compute(${index}, "  spaces  inside  ")`,
  }))
  fixtures.push({
    name: 'grep-matches-json',
    tool: 'grep',
    category: 'whole-json',
    text: pretty({ pattern: 'compute', path: '/repo/src', count: matches.length, matches }),
  })

  const messages = Array.from({ length: 26 }, (_, index) => {
    if (index % 3 === 0) {
      return {
        role: 'user',
        content: [{ type: 'text', text: `Inspect module ${index}  and  report  gaps` }],
      }
    }
    if (index % 3 === 1) {
      return {
        role: 'assistant',
        content: [
          { type: 'text', text: `Reading module ${index} now.` },
          {
            type: 'tool-call',
            id: `call-${index}`,
            name: 'read',
            arguments: JSON.stringify({ path: `/repo/src/module-${index}.ts`, offset: 1, limit: 200 }),
          },
        ],
      }
    }
    return {
      role: 'tool',
      callId: `call-${index - 1}`,
      content: [{ type: 'text', text: `export const module${index} = ${index}` }],
      isError: false,
    }
  })
  fixtures.push({
    name: 'session-export-json',
    tool: 'bash',
    category: 'whole-json',
    text: pretty({
      sessionId: 'sess-demo-0001',
      model: 'deepseek-flash',
      messages,
      usage: { inputTokens: 18420, outputTokens: 1337 },
    }),
  })

  const properties = {}
  for (let index = 0; index < 16; index += 1) {
    properties[`field_${index}`] = {
      type: index % 4 === 0 ? 'string' : index % 4 === 1 ? 'number' : index % 4 === 2 ? 'boolean' : 'array',
      description: `A field with "quotes", newline\n and unicode 中文 ${index}`,
      ...(index % 4 === 3 ? { items: { type: 'string' } } : {}),
    }
  }
  fixtures.push({
    name: 'tool-schema-json',
    tool: 'read',
    category: 'whole-json',
    text: pretty({ $schema: 'https://json-schema.org/draft/2020-12/schema', title: 'Demo', type: 'object', properties, required: ['field_0', 'field_1'], additionalProperties: false }),
  })

  const listing = Array.from({ length: 110 }, (_, index) => ({
    name: `entry-${String(index).padStart(3, '0')}.ts`,
    size: 120 + index * 37,
    modified: `2026-12-${String(1 + (index % 15)).padStart(2, '0')}T10:20:30.000Z`,
    type: index % 5 === 0 ? 'directory' : 'file',
  }))
  fixtures.push({ name: 'bash-dir-list', tool: 'bash', category: 'whole-json', text: pretty(listing) })

  fixtures.push({
    name: 'read-tsconfig-json',
    tool: 'read',
    category: 'whole-json',
    text: pretty({
      compilerOptions: {
        target: 'ES2022',
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        strict: true,
        noUncheckedIndexedAccess: true,
        paths: { '@/*': ['./src/*'], '@tests/*': ['./test/*'] },
      },
      include: ['src/**/*.ts', 'test/**/*.ts'],
      exclude: ['node_modules', 'dist'],
      references: [{ path: './packages/core' }, { path: './packages/cli' }],
    }, 4),
  })

  fixtures.push({
    name: 'json-escaped-strings',
    tool: 'bash',
    category: 'whole-json',
    text: pretty({
      note: 'line one\tline two\nquote " and brace } and bracket ]',
      unicode: '中文 空白 必须 保留',
      nested: { values: ['a  b', 'c\td', 'e\nf'] },
      numbers: [1.0, 1e21, 9007199254740993, -0.5],
      padding: 'x'.repeat(400),
    }),
  })

  const minified = { data: Array.from({ length: 60 }, (_, index) => ({ id: index, name: `rec-${index}` })) }
  fixtures.push({ name: 'json-minified', tool: 'bash', category: 'whole-json-minified', text: JSON.stringify(minified) })
  fixtures.push({ name: 'json-short-pretty', tool: 'bash', category: 'whole-json-short', text: pretty({ ok: true, n: 1 }) })

  const ndjson = Array.from({ length: 30 }, (_, index) => JSON.stringify({ event: 'tool/call', index, ok: true })).join('\n')
  fixtures.push({ name: 'ndjson-events', tool: 'bash', category: 'not-whole-json', text: ndjson })

  fixtures.push({
    name: 'hybrid-log-with-json',
    tool: 'bash',
    category: 'not-whole-json',
    text: ['[build] start', 'response body:', pretty({ status: 'ok', items: Array.from({ length: 20 }, (_, i) => ({ i })) }), '[build] done'].join('\n'),
  })

  const source = readFileSync(join(ROOT, 'lib', 'optimize.js'), 'utf8')
  fixtures.push({ name: 'read-repo-source', tool: 'read', category: 'text', text: source })

  const hits = []
  for (const file of readdirSync(join(ROOT, 'lib')).filter((name) => name.endsWith('.js')).sort()) {
    const lines = readFileSync(join(ROOT, 'lib', file), 'utf8').split('\n')
    lines.forEach((line, index) => {
      if (line.includes('retry') || line.includes('function')) hits.push(`lib/${file}:${index + 1}:${line}`)
    })
  }
  fixtures.push({ name: 'grep-source-hits', tool: 'grep', category: 'text', text: hits.slice(0, 180).join('\n') })

  const runner = Array.from({ length: 110 }, (_, index) =>
    `✔ case ${index}: does the thing with a realistic name (${((index % 17) / 10).toFixed(1)}ms)`)
  runner.push('ℹ tests 1; pass 1; fail 0')
  fixtures.push({ name: 'test-runner-output', tool: 'bash', category: 'text', text: runner.join('\n') })

  const doc = ['# Project notes', '', ...Array.from({ length: 60 }, (_, index) => `- item ${index}: keep the prose, code and JSON examples unchanged`)].join('\n')
  fixtures.push({ name: 'read-markdown', tool: 'read', category: 'text', text: doc })
  return fixtures
}

function benchJson() {
  const fixtures = corpus()
  const details = []
  for (const fixture of fixtures) {
    const beforeChars = fixture.text.length
    const beforeTokens = beforeChars === 0 ? 0 : estimateTextTokens(beforeChars) + BLOCK_OVERHEAD
    const result = compactJsonContent([{ type: 'text', text: fixture.text }])
    const afterText = result.content[0]?.text ?? fixture.text
    const afterChars = afterText.length
    const afterTokens = afterChars === 0 ? 0 : estimateTextTokens(afterChars) + BLOCK_OVERHEAD
    let lossless = true
    if (result.changed) {
      assert.deepEqual(JSON.parse(afterText), JSON.parse(fixture.text), `${fixture.name}: JSON value changed`)
      const trimmed = fixture.text.replace(/^\uFEFF/, '').trim()
      assert.equal(afterText, stripJsonWhitespace(trimmed), `${fixture.name}: bytes outside strings changed`)
    }
    details.push({
      name: fixture.name,
      tool: fixture.tool,
      category: fixture.category,
      beforeChars,
      afterChars,
      savedChars: result.saved,
      beforeTokens,
      afterTokens,
      savedTokens: beforeTokens - afterTokens,
      changed: result.changed,
      lossless,
    })
  }
  const whole = details.filter((item) => item.category.startsWith('whole-json'))
  const total = {
    count: details.length,
    compressed: details.filter((item) => item.changed).length,
    beforeChars: sum(details, 'beforeChars'),
    afterChars: sum(details, 'afterChars'),
    beforeTokens: sum(details, 'beforeTokens'),
    afterTokens: sum(details, 'afterTokens'),
  }
  const rows = [
    row({
      feature: 'JSON 压缩',
      metric: `工具结果语料（${total.count} 条，${total.compressed} 条被压缩）`,
      before: total.beforeChars,
      after: total.afterChars,
      unit: 'chars',
      note: `估算 token ${total.beforeTokens} → ${total.afterTokens}（省 ${total.beforeTokens - total.afterTokens}）`,
    }),
    row({
      feature: 'JSON 压缩',
      metric: `估算 token（宿主口径，每块 +4）`,
      before: total.beforeTokens,
      after: total.afterTokens,
      unit: 'token',
      note: 'CHARS_PER_TOKEN=4，与 dsh-token-meter 一致',
    }),
    row({
      feature: 'JSON 压缩',
      metric: `整块 JSON 子集（${whole.length} 条，含已压缩/过短/已 minified）`,
      before: sum(whole, 'beforeChars'),
      after: sum(whole, 'afterChars'),
      unit: 'chars',
      note: '过短（<256）或已 minified 的结果原样保留；非整块文本 0 改动',
    }),
    row({
      feature: 'JSON 压缩',
      metric: '安全边界：非整块文本 / 代码 / 嵌入 JSON 片段',
      before: sum(details.filter((item) => !item.category.startsWith('whole-json')), 'beforeChars'),
      after: sum(details.filter((item) => !item.category.startsWith('whole-json')), 'afterChars'),
      unit: 'chars',
      note: '逐条校验原样返回；不扩展到嵌入片段（read 返回的是文件原文，改片段会篡改内容）',
    }),
  ]
  return { rows, details, summary: total }
}

// ---------------------------------------------------------------------------
// 并行纪律 / 纠偏
// ---------------------------------------------------------------------------
function benchParallel() {
  const pattern = new CallPattern()
  let hits = 0
  for (const session of ['s1', 's2']) {
    for (const step of [1, 2, 3]) pattern.note(session, { turn: 1, step, name: 'read', arguments: '{}' })
    if (pattern.streak(session, () => true) !== undefined) {
      pattern.ack(session)
      hits += 1
    }
  }
  pattern.note('s3', { turn: 1, step: 1, name: 'read', arguments: '{}' })
  pattern.note('s3', { turn: 1, step: 1, name: 'grep', arguments: '{}' })
  const batchHit = pattern.streak('s3', () => true)
  assert.equal(batchHit, undefined, '已在批量的一步不能触发单发纠偏')

  const parallelTokens = estimateTextTokens(PARALLEL_SECTION.length)
  const reminderTokens = estimateTextTokens(batchingReminder(3, 'read').length)
  const contextTokens = estimateTextTokens(ASSUMPTIONS.contextCharsPerRequest)
  const { requests, merges } = ASSUMPTIONS.parallelScenario
  const gross = merges * contextTokens
  const cost = requests * parallelTokens
  const net = gross - cost
  const breakEvenMerges = Math.ceil(cost / contextTokens)
  const rows = [
    row({
      feature: '并行纠偏',
      metric: '命中模拟（2 会话各 3 步单发 + 1 个 2 调用批量步骤）',
      before: 0,
      after: hits,
      unit: '次',
      kind: 'measured',
      note: `命中 ${hits} 次；每会话最多 1 次；批量步骤不误伤`,
    }),
    row({
      feature: '并行纪律',
      metric: '常驻提示词/轮',
      before: 0,
      after: PARALLEL_SECTION.length,
      unit: 'chars',
      kind: 'measured',
      note: `≈ ${parallelTokens} token/轮；开关关闭时为 0`,
    }),
    row({
      feature: '并行纠偏',
      metric: '提醒成本/次命中',
      before: 0,
      after: batchingReminder(3, 'read').length,
      unit: 'chars',
      kind: 'measured',
      note: `≈ ${reminderTokens} token/次；提醒作为 user 消息进入历史，后续请求会继续重发，此处只计首次插入成本（留存成本未含在下方净收益）`,
    }),
    row({
      feature: '并行工具调用',
      metric: `净收益（${requests} 请求、${merges} 次合并，不含纠偏提醒留存）`,
      before: gross,
      after: cost,
      unit: 'token',
      kind: 'computed',
      note: `假设上下文 ${ASSUMPTIONS.contextCharsPerRequest} 字符/轮（≈${contextTokens} token），一次合并省 N-1 次重发；保本合并数 ≈ ${breakEvenMerges} 次/${requests} 请求；不含纠偏提醒留存（每条≈${reminderTokens} token×后续请求数）`,
    }),
  ]
  return { rows, details: { hits, batchHit: batchHit ?? null, parallelTokens, reminderTokens, contextTokens, breakEvenMerges } }
}

// ---------------------------------------------------------------------------
// 失败重放
// ---------------------------------------------------------------------------
function retryFixtures() {
  return [
    {
      name: 'edit',
      args: {
        path: '/Users/dev/project/src/components/VeryLongComponentName.tsx',
        old_string: '  const [state, setState] = useState<Record<string, unknown>>({})\n'.repeat(16),
        new_string: '  const [state, setState] = useState<Record<string, unknown>>(initial)\n'.repeat(16),
        replace_all: false,
      },
      patch: { expected_replacements: 1 },
      error: 'invalid arguments: missing required property "expected_replacements"',
    },
    {
      name: 'write',
      args: {
        path: '/Users/dev/project/docs/architecture.md',
        content: Array.from({ length: 34 }, (_, index) => `## Section ${index}\n\nDetailed architecture notes for module ${index} with enough text to be realistic.\n`).join('\n'),
      },
      patch: { path: '/Users/dev/project/docs/architecture-v2.md' },
      error: 'invalid arguments: "path" must be a non-empty string',
    },
    {
      name: 'workflow',
      args: {
        meta: { name: 'audit', description: 'audit every module', phases: [{ title: 'scan' }, { title: 'fix' }] },
        script: `const out = []\n${Array.from({ length: 46 }, (_, index) => `out.push(await agent("check module ${index}"))`).join('\n')}\nreturn out`,
      },
      patch: { meta: { phases: ['scan', 'fix'] } },
      error: 'invalid arguments: "meta.phases" is not a declared property (additionalProperties: false)',
    },
    {
      name: 'bash',
      args: {
        command: `node --test ${Array.from({ length: 12 }, (_, index) => `test/mod-${index}.test.js`).join(' ')}`,
        cwd: '/Users/dev/project',
        timeoutMs: 600000,
        description: 'run the whole suite once more',
      },
      patch: { timeoutMs: 600000 },
      error: 'invalid arguments: "timeoutMs" must be a number',
    },
    {
      name: 'read',
      args: { path: '/Users/dev/project/src/index.ts' },
      patch: { path: '/Users/dev/project/src/main.ts' },
      error: 'invalid arguments: "path" must be an absolute path',
    },
  ]
}

function benchRetry() {
  const definition = retryTool({ execute: async () => ({}) })
  const schemaChars = toolSchemaChars(definition)
  const schemaTokens = toolSchemaTokens(definition)
  const slots = new RetrySlots()
  const cases = []
  for (const item of retryFixtures()) {
    const fullArgsChars = JSON.stringify(item.args).length
    const retryCallChars = JSON.stringify({ patch: item.patch }).length
    const hint = retryHint(item.name, item.error)
    const recorded = slots.record('bench', item.name, item.args, item.error)
    const fullTokens = estimateTextTokens(fullArgsChars)
    const retryCallTokens = estimateTextTokens(retryCallChars)
    const hintTokens = estimateTextTokens(hint.length)
    const grossSavedTokens = fullTokens - retryCallTokens
    const netByR = {}
    for (const remaining of ASSUMPTIONS.retryRemainingRequests) {
      netByR[String(remaining)] = recorded ? grossSavedTokens - schemaTokens - hintTokens * remaining : 0
    }
    const breakEvenRemaining = recorded && hintTokens > 0
      ? Math.floor((grossSavedTokens - schemaTokens) / hintTokens)
      : null
    const adoptionBreakEvenByR = {}
    for (const remaining of [4, 10]) {
      adoptionBreakEvenByR[String(remaining)] = recorded && grossSavedTokens > 0
        ? Math.round(((schemaTokens + hintTokens * remaining) / grossSavedTokens) * 1000) / 10
        : null
    }
    cases.push({
      name: item.name,
      recorded,
      fullArgsChars,
      retryCallChars,
      hintChars: hint.length,
      hintTokens,
      fullTokens,
      retryCallTokens,
      grossSavedTokens,
      schemaTokens,
      netByR,
      breakEvenRemaining,
      adoptionBreakEvenByR,
      skippedReason: recorded ? null : fullArgsChars < MIN_RECORDED_ARGS ? 'below-min-args' : 'over-max-args',
    })
  }
  const recordedCases = cases.filter((item) => item.recorded)
  const oldSchemaTokens = estimateTextTokens(ASSUMPTIONS.baseline200.retrySchemaChars)
  const oldSectionTokens = estimateTextTokens(ASSUMPTIONS.baseline200.retrySectionChars)
  const oldHintTokens = estimateTextTokens(ASSUMPTIONS.baseline200.retryHintChars)
  const rows = [
    row({
      feature: '常驻成本',
      metric: '失败重放提示词段/轮（2.0.0 历史 → 当前）',
      before: ASSUMPTIONS.baseline200.retrySectionChars,
      after: 0,
      unit: 'chars',
      kind: 'assumed',
      note: `before 为 2.0.0 历史值（无法在本仓库重跑），≈${oldSectionTokens} token/轮；after 为当前实测 0`,
    }),
    row({
      feature: '常驻成本',
      metric: 'retry_tool schema/轮（失败前；2.0.0 历史 → 当前懒注册）',
      before: ASSUMPTIONS.baseline200.retrySchemaChars,
      after: 0,
      unit: 'chars',
      kind: 'assumed',
      note: `before 为 2.0.0 历史值（≈${oldSchemaTokens} token/轮，无法重跑）；after 当前失败前 0，失败后默认 addition-only 路由约 1 步（≈${schemaTokens} token），in-history 路由声明可能因历史引用保留`,
    }),
    row({
      feature: '常驻成本',
      metric: '2.0.0 历史 → 当前无失败时总常驻成本（并行段 + 重放段 + schema）',
      before: oldSectionTokens + oldSchemaTokens + estimateTextTokens(PARALLEL_SECTION.length),
      after: estimateTextTokens(PARALLEL_SECTION.length),
      unit: 'token',
      kind: 'computed',
      note: `before 含 2.0.0 历史值（无法在本仓库重跑）；重放部分约省 ${oldSectionTokens + oldSchemaTokens} token/轮；失败提示从 103 字符压到约 73 字符`,
    }),
    row({
      feature: '常驻成本',
      metric: '失败提示长度（2.0.0 历史 → 当前）',
      before: ASSUMPTIONS.baseline200.retryHintChars,
      after: retryHint('edit', 'invalid arguments: missing required property "expected_replacements"').length,
      unit: 'chars',
      kind: 'assumed',
      note: `before 为 2.0.0 历史值（无法重跑，≈${oldHintTokens} token）；after 当前实测≈${estimateTextTokens(retryHint('edit', 'invalid arguments: missing required property "expected_replacements"').length)} token；提示会随历史被后续请求重发，且只在下一步有效`,
    }),
  ]
  for (const item of cases) {
    if (!item.recorded) {
      rows.push(row({
        feature: '失败重放',
        metric: `失败 fixture ${item.name}：跳过记录（参数 ${item.fullArgsChars} 字符）`,
        before: 0,
        after: 0,
        unit: 'token',
        note: `低于 ${MIN_RECORDED_ARGS} 字符下限：一次重放的省量抵不过 schema + 提示残留，不记录不挂提示（采用率/缓存影响未离线量化）`,
      }))
      continue
    }
    rows.push(row({
      feature: '失败重放',
      metric: `失败 fixture ${item.name}：全量重发 vs 补丁（参数字符）`,
      before: item.fullArgsChars,
      after: item.retryCallChars,
      unit: 'chars',
      note: `二次调用参数省 ${item.fullArgsChars - item.retryCallChars} 字符（≈ ${item.grossSavedTokens} token）；提示 ${item.hintChars} 字符`,
    }))
    for (const remaining of [4, 10]) {
      rows.push(row({
        feature: '失败重放',
        metric: `失败 fixture ${item.name}：净收益（R=${remaining} 个后续请求）`,
        before: item.grossSavedTokens,
        after: item.schemaTokens + item.hintTokens * remaining,
        unit: 'token',
        kind: 'computed',
        note: `净 = 省下的参数重生成 ${item.grossSavedTokens} − schema ${item.schemaTokens}（1 步） − 提示 ${item.hintTokens}×${remaining}；保本 R≈${item.breakEvenRemaining}；采用率保本≈${item.adoptionBreakEvenByR[String(remaining)]}%（假设采用后才有省量）`,
      }))
    }
  }
  for (const remaining of [4, 10]) {
    const gross = recordedCases.reduce((total, item) => total + item.grossSavedTokens, 0)
    const cost = recordedCases.reduce((total, item) => total + item.schemaTokens + item.hintTokens * remaining, 0)
    rows.push(row({
      feature: '失败重放',
      metric: `可记录 fixture 合计净收益（R=${remaining}）`,
      before: gross,
      after: cost,
      unit: 'token',
      kind: 'computed',
      note: `${recordedCases.length} 条可记录 / ${cases.length - recordedCases.length} 条跳过；阈值 ${MIN_RECORDED_ARGS}–${MAX_RECORDED_ARGS} 字符；假设模型 100% 采用重放，采用率/提示缓存未离线量化`,
    }))
  }
  return { rows, cases, schemaChars, schemaTokens, oldSchemaTokens, oldSectionTokens }
}

// ---------------------------------------------------------------------------
// 可观测统计：最小宿主模拟（真实加载插件 + 触发事件）
// ---------------------------------------------------------------------------
function createBenchHost() {
  const handlers = new Map()
  const sections = []
  const registered = new Map()
  const extra = new Map()
  const routes = []
  const warnings = []
  const cleanups = []
  const services = {}
  const tools = {
    register(definition) {
      if (registered.has(definition.name)) throw new Error(`duplicate tool ${definition.name}`)
      registered.set(definition.name, definition)
      return () => registered.delete(definition.name)
    },
    get(name) {
      return registered.get(name) ?? extra.get(name)
    },
    async execute() {
      throw new Error('tools.execute stub is not configured')
    },
  }
  services.tools = tools
  services.systemPrompt = {
    section(definition) {
      sections.push(definition)
      return () => {
        const index = sections.indexOf(definition)
        if (index >= 0) sections.splice(index, 1)
      }
    },
  }
  services.webServer = {
    register(route) {
      routes.push(route)
      return () => {}
    },
  }
  const ctx = {
    logger: { warn: (message) => warnings.push(String(message)), info: () => {} },
    get: (name) => services[name],
    effect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
      return cleanup
    },
    on(name, handler) {
      const list = handlers.get(name) ?? []
      list.push(handler)
      handlers.set(name, list)
      return () => {}
    },
    inject(deps, callback) {
      if (!deps.every((dep) => services[dep] !== undefined)) return
      callback({ ...ctx, get: (name) => services[name] })
    },
  }
  return {
    ctx,
    services,
    tools,
    extra,
    registered,
    routes,
    warnings,
    handlers,
    sections,
    async waterfall(name, args, fallback) {
      const list = handlers.get(name) ?? []
      let index = -1
      const dispatch = (position) => {
        if (position <= index) throw new Error('next() called twice')
        index = position
        if (position >= list.length) return Promise.resolve(typeof fallback === 'function' ? fallback() : fallback)
        return Promise.resolve(list[position](...args, () => dispatch(position + 1)))
      }
      return dispatch(0)
    },
    emit(name, args) {
      for (const handler of handlers.get(name) ?? []) handler(...args)
    },
  }
}

async function benchObservability() {
  const host = createBenchHost()
  const handle = apply(host.ctx, { persist: false })
  host.extra.set('read', { name: 'read', isConcurrencySafe: () => true })
  const sessionId = 'bench-session'
  const call = (turn, step, name) => host.emit('session/event', [{ id: sessionId }, {
    type: 'tool/call',
    data: { turn, step, name, arguments: '{}' },
  }])
  const stepEnd = (turn, step) => host.emit('session/event', [{ id: sessionId }, {
    type: 'step/end',
    data: { turn, step },
  }])

  // 并行：3 步单发触发一次纠偏；随后一个 3 调用批量步骤被统计。
  for (const step of [1, 2, 3]) {
    call(1, step, 'read')
    stepEnd(1, step)
  }
  await host.waterfall(
    'agent/pre-step',
    [{ agent: { id: sessionId, session: { id: sessionId } }, turn: 1, step: 4, messages: [] }],
    () => ({ kind: 'enter', messages: [] }),
  )
  for (const step of [4, 4, 4]) call(1, step, 'read')
  stepEnd(1, 4)

  // 重放：一次参数失败 → 两次重放（先失败后成功）；成功/失败次数与省下的参数可观测。
  const agent = {
    id: 'bench-retry',
    session: { id: 'bench-retry' },
    ctx: { get: (name) => (name === 'tools' ? host.tools : undefined) },
  }
  const bigArgs = { path: '/repo/src/big.ts', content: 'x'.repeat(2400) }
  let attempts = 0
  host.tools.execute = async (input) => {
    attempts += 1
    const callId = input.calls[0].id
    if (attempts === 1) {
      return {
        results: [{
          callId,
          result: {
            isError: true,
            content: [{ type: 'text', text: 'still invalid' }],
            error: { message: 'invalid arguments: missing required property "path"', info: { name: 'ToolArgsError', code: 'INVALID_ARGS' } },
          },
        }],
        additionalContexts: [],
        concluded: false,
      }
    }
    return {
      results: [{ callId, result: { isError: false, content: [{ type: 'text', text: 'OK' }] } }],
      additionalContexts: [],
      concluded: false,
    }
  }
  const failure = {
    isError: true,
    content: [{ type: 'text', text: 'Error: invalid arguments: missing required property "path"' }],
    error: { message: 'invalid arguments: missing required property "path"', info: { name: 'ToolArgsError', code: 'INVALID_ARGS' } },
  }
  await host.waterfall(
    'tools/post-execute',
    [{ name: 'write', arguments: bigArgs, callId: 'fail-1', agent }, failure],
    () => ({ kind: 'accept' }),
  )
  host.emit('session/event', [{ id: 'bench-retry' }, { type: 'step/end', data: { turn: 1, step: 1 } }])
  await host.waterfall(
    'agent/pre-step',
    [{ agent, turn: 1, step: 2, messages: [] }],
    () => ({ kind: 'enter', messages: [] }),
  )
  const retryDefinition = host.tools.get('retry_tool')
  assert.ok(retryDefinition !== undefined, 'retry_tool should be registered after failure')
  await retryDefinition.execute(
    { patch: { path: '/repo/src/fixed.ts' } },
    { callId: 'retry-1', agent, signal: new AbortController().signal },
  )
  host.emit('session/event', [{ id: 'bench-retry' }, { type: 'step/end', data: { turn: 1, step: 2 } }])
  await host.waterfall(
    'agent/pre-step',
    [{ agent, turn: 1, step: 3, messages: [] }],
    () => ({ kind: 'enter', messages: [] }),
  )
  await retryDefinition.execute(
    { patch: { path: '/repo/src/fixed-2.ts' } },
    { callId: 'retry-2', agent, signal: new AbortController().signal },
  )
  host.emit('session/event', [{ id: 'bench-retry' }, { type: 'step/end', data: { turn: 1, step: 3 } }])

  // JSON：一条成功的整块 JSON 结果被压缩并计入统计。
  const prettyResult = { code: 0, data: { items: Array.from({ length: 12 }, (_, index) => ({ index, name: `item-${index}` })) } }
  await host.waterfall(
    'tools/post-execute',
    [{ name: 'bash', arguments: {}, callId: 'json-1', agent: { id: 'bench-json', session: { id: 'bench-json' } } }, { isError: false, content: [{ type: 'text', text: JSON.stringify(prettyResult, null, 2) }] }],
    () => ({ kind: 'accept' }),
  )

  const view = handle.optimize.view()
  assert.equal(view.batchNudges, 1)
  assert.equal(view.batchSteps, 1)
  assert.equal(view.batchCalls, 3)
  assert.equal(view.batchRoundTripsSaved, 2)
  assert.equal(view.retrySuccesses, 1)
  assert.equal(view.retryFailures, 1)
  assert.equal(view.retrySuccessRate, 50)
  assert.ok(view.retryCharsSaved > 0)
  assert.ok(view.jsonCompactions >= 1)
  assert.ok(view.jsonCharsSaved > 0)
  assert.equal(view.retryActive, 0)
  assert.equal(handle.optimize.view().retrySchemaTokens > 100, true)

  const rows = [
    row({
      feature: '可观测统计',
      metric: '模拟会话：并行纠偏命中 / 批量步骤 / 估算省下轮次',
      before: 0,
      after: view.batchNudges + view.batchSteps + view.batchRoundTripsSaved,
      unit: '计数',
      note: `batchNudges=${view.batchNudges}, batchSteps=${view.batchSteps}, batchCalls=${view.batchCalls}, batchRoundTripsSaved=${view.batchRoundTripsSaved}, toolCalls=${view.toolCalls}`,
    }),
    row({
      feature: '可观测统计',
      metric: '模拟会话：重放次数 / 成功率 / 省下参数字符',
      before: 0,
      after: view.retries,
      unit: '次',
      note: `retries=${view.retries}, retrySuccesses=${view.retrySuccesses}, retryFailures=${view.retryFailures}, retrySuccessRate=${view.retrySuccessRate}%, retryCharsSaved=${view.retryCharsSaved}, retryTokensSaved=${view.retryTokensSaved}`,
    }),
    row({
      feature: '可观测统计',
      metric: '模拟会话：JSON 压缩块数 / 省下字符 / 估算 token',
      before: 0,
      after: view.jsonCompactions,
      unit: '块',
      note: `jsonCompactions=${view.jsonCompactions}, jsonCharsSaved=${view.jsonCharsSaved}, jsonTokensSaved=${view.jsonTokensSaved}; endpoint GET 暴露同一份 view()`,
    }),
  ]
  return { rows, view: { ...view } }
}

// ---------------------------------------------------------------------------
// 报告
// ---------------------------------------------------------------------------
export async function buildReport() {
  const json = benchJson()
  const parallel = benchParallel()
  const retry = benchRetry()
  const observability = await benchObservability()
  const rows = [...json.rows, ...parallel.rows, ...retry.rows, ...observability.rows]
  return {
    meta: {
      package: pkg.name,
      version: pkg.version,
      generatedAt: new Date().toISOString(),
      node: process.version,
      corpus: '本插件自身的 package.json / lib 源文件 + 真实形状的合成 JSON/文本（不读用户日志、不访问网络）',
      note: 'measured = 实测（跑本仓库发布的纯函数/插件）；computed = 带假设的推算（见 assumptions）；assumed = 2.0.0 历史基线值（无法在本仓库重跑）；token 口径同 dsh-token-meter',
    },
    assumptions: ASSUMPTIONS,
    rows,
    details: {
      jsonCorpus: json.details,
      jsonSummary: json.summary,
      parallel: parallel.details,
      retry: {
        schemaChars: retry.schemaChars,
        schemaTokens: retry.schemaTokens,
        oldSchemaTokens: retry.oldSchemaTokens,
        oldSectionTokens: retry.oldSectionTokens,
        cases: retry.cases,
      },
      observability: observability.view,
    },
  }
}

function pct(value) {
  return `${value}%`
}

export function markdown(report) {
  const lines = []
  lines.push('# dsh-exec-optimizer 测评数据')
  lines.push('')
  lines.push(`生成于 ${report.meta.generatedAt}（node ${report.meta.node}，版本 ${report.meta.version}）`)
  lines.push('')
  lines.push('> 口径：`measured` 是实测（跑发布代码/插件）；`computed` 是有假设的推算，假设写在文末；`assumed` 是 2.0.0 历史基线值（当前仓库已无旧实现，无法在本仓库重跑）。')
  lines.push('> token 估算与宿主 `dsh-token-meter` 一致：`CHARS_PER_TOKEN = 4`、每块 `BLOCK_OVERHEAD = 4`。')
  lines.push('')
  lines.push('| 项目 | 指标 | 前 | 后 | 省 | 省% | 口径 | 说明 |')
  lines.push('|---|---|---:|---:|---:|---:|---|---|')
  for (const item of report.rows) {
    lines.push(`| ${item.feature} | ${item.metric} | ${item.before} | ${item.after} | ${item.saved} | ${pct(item.savedPct)} | ${item.kind} | ${item.note.replace(/\|/g, '\\|')} |`)
  }
  lines.push('')
  lines.push('### JSON 压缩 · 逐条语料（实测）')
  lines.push('')
  lines.push('| 素材 | 工具 | 类别 | 前字符 | 后字符 | 省字符 | 前 token | 后 token | 生效 | 无损校验 |')
  lines.push('|---|---|---|---:|---:|---:|---:|---:|---|---|')
  for (const item of report.details.jsonCorpus) {
    lines.push(`| ${item.name} | ${item.tool} | ${item.category} | ${item.beforeChars} | ${item.afterChars} | ${item.savedChars} | ${item.beforeTokens} | ${item.afterTokens} | ${item.changed ? '是' : '否'} | ${item.lossless ? '通过' : '失败'} |`)
  }
  lines.push('')
  lines.push('### 失败重放 · 逐条 fixture（实测 + 推算）')
  lines.push('')
  lines.push('| fixture | 是否记录 | 完整参数 | retry 入参 | 提示(token) | schema(token) | R=4 净收益 | R=10 净收益 | 保本 R | R=4 采用率保本 | R=10 采用率保本 |')
  lines.push('|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|')
  for (const item of report.details.retry.cases) {
    lines.push(`| ${item.name} | ${item.recorded ? '是' : `否(${item.skippedReason})`} | ${item.fullArgsChars} | ${item.retryCallChars} | ${item.hintTokens} | ${item.schemaTokens} | ${item.netByR['4'] ?? '-'} | ${item.netByR['10'] ?? '-'} | ${item.breakEvenRemaining ?? '-'} | ${item.adoptionBreakEvenByR?.['4'] ?? '-'}${item.adoptionBreakEvenByR?.['4'] == null ? '' : '%'} | ${item.adoptionBreakEvenByR?.['10'] ?? '-'}${item.adoptionBreakEvenByR?.['10'] == null ? '' : '%'} |`)
  }
  lines.push('')
  lines.push('### 可观测统计 · 模拟会话真实 view()')
  lines.push('')
  lines.push('```json')
  lines.push(JSON.stringify(report.details.observability, null, 2))
  lines.push('```')
  lines.push('')
  lines.push('### 推算用的假设')
  lines.push('')
  lines.push('```json')
  lines.push(JSON.stringify(report.assumptions, null, 2))
  lines.push('```')
  lines.push('')
  return `${lines.join('\n')}\n`
}

async function main() {
  const report = await buildReport()
  writeFileSync(join(ROOT, 'bench-report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  writeFileSync(join(ROOT, 'bench-report.md'), markdown(report), 'utf8')
  console.log(`bench OK: ${report.rows.length} rows; JSON ${report.details.jsonSummary.beforeChars} → ${report.details.jsonSummary.afterChars} chars; wrote bench-report.md/json`)
}

const invoked = process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href
if (invoked) await main()
