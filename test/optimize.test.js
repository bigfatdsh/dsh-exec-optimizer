/**
 * 装配层：0.3.0-rc.2 公开契约上的端到端行为。
 *
 * 用最小的假宿主模拟 Cordis 的 section/effect/on/waterfall 语义。真正的 DSH
 * 契约核对由 tools/contract-check.mjs 完成；这里锁定插件自己的决策。
 */

import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { apply } from '../lib/index.js'
import { DISCIPLINE_SECTION, RETRY_TOOL } from '../lib/optimize.js'
import { MIN_RECORDED_ARGS } from '../lib/replay.js'
import { createHost, makeAgent } from './host.js'

const contextMessage = { id: 'ctx-1', role: 'user', content: [{ type: 'text', text: 'ctx' }], source: { kind: 'user' } }

function textResult(text, extra = {}) {
  return { isError: false, content: [{ type: 'text', text }], ...extra }
}

function argFailure() {
  return {
    isError: true,
    content: [{ type: 'text', text: 'Error: invalid arguments: missing required property "path"' }],
    error: {
      message: 'invalid arguments: missing required property "path"',
      info: { name: 'ToolArgsError', code: 'INVALID_ARGS' },
    },
  }
}

/** 超过记账下限的参数；重放功能只对这么大的失败生效（见 lib/replay.js）。 */
function largeArgs(extra = {}) {
  return { ...extra, blob: 'x'.repeat(MIN_RECORDED_ARGS) }
}

/** 给假 agent 挂上 agent.ctx 作用域（真实 DSH Agent 必有）；非规范宿主测试单独构造无 ctx 的 agent。 */
function scopedAgent(host, id = 'sess-test') {
  const agent = makeAgent(id)
  agent.ctx = { get: (name) => (name === 'tools' ? host.tools : undefined) }
  return agent
}

test('只注册 0.3.0-rc.2 可用的钩子与三个开关，不再注册失效特性', () => {
  const host = createHost()
  const handle = apply(host.ctx, { persist: false })
  assert.deepEqual(Object.keys(handle.toggles).sort(), ['jsonCompact', 'parallel', 'retry'])
  assert.ok(host.handlers.has('tools/post-execute'))
  assert.ok(host.handlers.has('session/event'))
  assert.ok(host.handlers.has('agent/pre-step'))
  assert.ok(host.handlers.has('agent/disposed'))
  assert.equal(host.handlers.has('system-prompt/assemble'), false)
  assert.equal(host.handlers.has('agent/request'), false)
  assert.deepEqual([...host.registered.keys()], [], 'retry_tool 平时不注册（按需才占 schema）')
  assert.equal(host.sections.length, 1)
  assert.equal(host.sections[0].name, DISCIPLINE_SECTION)
})

test('纪律段落只有并行纪律；全关时为空的零成本串（重放不再常驻提示段）', () => {
  const host = createHost()
  const handle = apply(host.ctx, { persist: false })
  const text = () => host.sections[0].text()
  assert.match(text(), /Tool batching/)
  assert.doesNotMatch(text(), /Cheap retry/)
  handle.toggles.parallel.set(false)
  assert.equal(text(), '')
  handle.toggles.retry.set(true)
  assert.equal(text(), '', 'retry 开关不改变系统提示词段落')
})

test('post-execute 成功路径：JSON 压缩保留 downstream 的 additionalContexts 与其它字段', async () => {
  const host = createHost()
  const handle = apply(host.ctx, { persist: false })
  const pad = 'x'.repeat(400)
  const downstream = {
    kind: 'accept',
    content: [{ type: 'text', text: `{\n  "a": 1,\n  "b": [1, 2],\n  "pad": "${pad}"\n}` }],
    additionalContexts: [contextMessage],
    marker: 'keep-me',
  }
  host.addHandler('tools/post-execute', async () => downstream)
  const exec = { name: 'read', arguments: {}, agent: scopedAgent(host), callId: 'c-json' }
  const decision = await host.waterfall(
    'tools/post-execute',
    [exec, textResult('raw')],
    () => ({ kind: 'accept' }),
  )
  assert.equal(decision.kind, 'accept')
  assert.equal(decision.marker, 'keep-me')
  assert.deepEqual(decision.additionalContexts, [contextMessage])
  assert.equal(decision.content[0].text, `{"a":1,"b":[1,2],"pad":"${pad}"}`)
  assert.equal(handle.optimize.stats.jsonCompactions, 1)
  assert.ok(handle.optimize.stats.jsonCharsSaved > 0)
  const view = handle.optimize.view()
  assert.ok(view.jsonTokensSaved > 0)
  assert.ok(view.retrySchemaTokens > 100)
  assert.ok(view.retrySchemaChars > 300)
  assert.equal(view.grossEstimatedTokensSaved, view.jsonTokensSaved + view.retryTokensSaved)
  assert.equal(view.retrySkipped, 0)
})

test('失败提示：只对 2KB–4KB 的可合并参数记账并挂提示；太小与超 4KB 都不挂', async () => {
  const host = createHost()
  apply(host.ctx, { persist: false })
  const agent = scopedAgent(host)
  const small = await host.waterfall(
    'tools/post-execute',
    [{ name: 'read', arguments: { path: 'a' }, callId: 'c1', agent }, argFailure()],
    () => ({ kind: 'accept' }),
  )
  assert.equal(small.kind, 'accept')
  assert.equal(small.content, undefined, '参数太小：净收益为负，不记也不挂提示')
  assert.equal(host.tools.get(RETRY_TOOL), undefined)

  const medium = await host.waterfall(
    'tools/post-execute',
    [{ name: 'read', arguments: largeArgs({ path: 'a' }), callId: 'c-medium', agent }, argFailure()],
    () => ({ kind: 'accept' }),
  )
  assert.match(medium.content[0].text, /retry_tool/)
  assert.match(medium.content[0].text, /"path"/)
  assert.ok(host.tools.get(RETRY_TOOL) !== undefined, '记录后下一步按需注册')

  const bigArgs = { path: 'a', padding: 'x'.repeat(5000) }
  const big = await host.waterfall(
    'tools/post-execute',
    [{ name: 'read', arguments: bigArgs, callId: 'c2', agent }, argFailure()],
    () => ({ kind: 'accept' }),
  )
  assert.equal(big.content, undefined, '没有记录时不应改写 downstream 决策')
  assert.equal(big.kind, 'accept')
})

test('retry_tool 使用 0.3.0-rc.2 的批量 execute 形状，并把内层 additionalContexts 带出来', async () => {
  const host = createHost()
  apply(host.ctx, { persist: false })
  const agent = scopedAgent(host)
  let captured
  host.tools.execute = async (input) => {
    captured = input
    const callId = input.calls[0].id
    return {
      results: [{
        callId,
        result: { isError: false, content: [{ type: 'text', text: 'RESTORED' }] },
      }],
      additionalContexts: [contextMessage],
      concluded: false,
    }
  }

  await host.waterfall(
    'tools/post-execute',
    [{ name: 'read', arguments: largeArgs({ path: 'old', limit: 10 }), callId: 'c1', agent }, argFailure()],
    () => ({ kind: 'accept' }),
  )
  const definition = host.tools.get(RETRY_TOOL)
  const signal = new AbortController().signal
  const replayed = await definition.execute(
    { patch: { path: 'new' } },
    { callId: 'outer-1', agent, signal },
  )
  assert.equal(replayed.ok, true)
  assert.match(replayed.replay, /RESTORED/)
  assert.ok(Array.isArray(captured.calls))
  assert.equal(captured.calls.length, 1)
  assert.equal(captured.calls[0].type, 'tool-call')
  assert.equal(captured.calls[0].name, 'read')
  assert.equal(captured.calls[0].arguments, JSON.stringify(largeArgs({ path: 'new', limit: 10 })))
  assert.equal(captured.agent, agent)
  assert.equal(captured.signal, signal)

  const outer = await host.waterfall(
    'tools/post-execute',
    [{ name: RETRY_TOOL, arguments: {}, callId: 'outer-1', agent }, textResult(JSON.stringify(replayed))],
    () => ({ kind: 'accept' }),
  )
  assert.deepEqual(outer.additionalContexts, [contextMessage])
})

test('没有记录时 retry_tool 明确失败且不调用 tools.execute；step 1 会清掉上一轮的失败记录', async () => {
  const host = createHost()
  const handle = apply(host.ctx, { persist: false })
  const agent = scopedAgent(host)
  let called = 0
  host.tools.execute = async () => {
    called += 1
    throw new Error('must not be called')
  }
  await host.waterfall(
    'tools/post-execute',
    [{ name: 'read', arguments: largeArgs({ path: 'a' }), callId: 'c1', agent }, argFailure()],
    () => ({ kind: 'accept' }),
  )
  const definition = host.tools.get(RETRY_TOOL)
  assert.ok(definition !== undefined)
  await host.waterfall(
    'agent/pre-step',
    [{ agent, turn: 2, step: 1, messages: [] }],
    () => ({ kind: 'enter', messages: [] }),
  )
  assert.equal(host.tools.get(RETRY_TOOL), undefined, '新 turn 摘掉 retry_tool，且不再占 schema')
  const failed = await definition.execute(
    { patch: { path: 'b' } },
    { callId: 'outer-2', agent, signal: new AbortController().signal },
  )
  assert.equal(failed.ok, false)
  assert.match(failed.replay, /no failed call recorded/)
  assert.equal(called, 0)
  assert.ok(handle.toggles.retry.get())
})

test('批量重放抛错被降级成 ok:false，不向宿主冒泡', async () => {
  const host = createHost()
  apply(host.ctx, { persist: false })
  const agent = scopedAgent(host)
  host.tools.execute = async () => {
    throw new Error('boom')
  }
  await host.waterfall(
    'tools/post-execute',
    [{ name: 'read', arguments: largeArgs({ path: 'a' }), callId: 'c1', agent }, argFailure()],
    () => ({ kind: 'accept' }),
  )
  const failed = await host.tools.get(RETRY_TOOL).execute(
    { patch: { path: 'b' } },
    { callId: 'outer-3', agent, signal: new AbortController().signal },
  )
  assert.equal(failed.ok, false)
  assert.match(failed.replay, /replay failed: boom/)
})

test('并行纠偏：三步单发后插提醒，并保留 downstream 的 startsRequestSeries', async () => {
  const host = createHost()
  const handle = apply(host.ctx, { persist: false })
  const agent = scopedAgent(host)
  host.extraTools.set('read', { name: 'read', isConcurrencySafe: () => true })
  for (const step of [1, 2, 3]) {
    host.emit('session/event', [{ id: 'sess-test' }, {
      type: 'tool/call',
      data: { turn: 1, step, name: 'read', arguments: '{}' },
    }])
  }
  const existing = { id: 'm1', role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } }
  const decision = await host.waterfall(
    'agent/pre-step',
    [{ agent, turn: 1, step: 4, messages: [existing] }],
    () => ({ kind: 'enter', messages: [existing], startsRequestSeries: true, extra: 7 }),
  )
  assert.equal(decision.kind, 'enter')
  assert.equal(decision.startsRequestSeries, true)
  assert.equal(decision.extra, 7)
  assert.equal(decision.messages.length, 2)
  assert.equal(decision.messages[0], existing)
  assert.match(decision.messages[1].content[0].text, /3 steps in a row/)
  assert.equal(decision.messages[1].source.kind, 'plugin:exec-optimizer')
  assert.equal(handle.optimize.stats.batchNudges, 1)

  handle.toggles.parallel.set(false)
  for (const step of [5, 6, 7]) {
    host.emit('session/event', [{ id: 'sess-test' }, {
      type: 'tool/call',
      data: { turn: 2, step, name: 'read', arguments: '{}' },
    }])
  }
  const quiet = await host.waterfall(
    'agent/pre-step',
    [{ agent, turn: 2, step: 8, messages: [] }],
    () => ({ kind: 'enter', messages: [] }),
  )
  assert.deepEqual(quiet.messages, [])
})

test('agent/disposed 清理本会话状态', async () => {
  const host = createHost()
  apply(host.ctx, { persist: false })
  const agent = scopedAgent(host, 'sess-clean')
  await host.waterfall(
    'tools/post-execute',
    [{ name: 'read', arguments: largeArgs({ path: 'a' }), callId: 'c1', agent }, argFailure()],
    () => ({ kind: 'accept' }),
  )
  const definition = host.tools.get(RETRY_TOOL)
  assert.ok(definition !== undefined)
  host.emit('agent/disposed', [{ agent }])
  assert.equal(host.tools.get(RETRY_TOOL), undefined, 'agent 释放时摘掉按需注册的工具')
  const failed = await definition.execute(
    { patch: { path: 'b' } },
    { callId: 'outer-4', agent, signal: new AbortController().signal },
  )
  assert.equal(failed.ok, false)
})

test('失败记账只认参数校验失败；枚举错误只点名字段', async () => {
  const host = createHost()
  const handle = apply(host.ctx, { persist: false })
  const agent = scopedAgent(host)
  const approval = {
    isError: true,
    content: [{ type: 'text', text: 'Error: approval for tool "bash" was denied' }],
    error: {
      message: 'approval for tool "bash" was denied',
      info: { name: 'ApprovalError', code: 'APPROVAL_REJECTED' },
    },
  }
  const rejected = await host.waterfall(
    'tools/post-execute',
    [{ name: 'bash', arguments: {}, callId: 'c-approval', agent }, approval],
    () => ({ kind: 'accept' }),
  )
  assert.equal(rejected.content, undefined, '非参数失败不改写内容')
  assert.equal(handle.optimize.retrySlots.size(), 0, '非参数失败不进入重放槽')

  const prefixTrap = {
    isError: true,
    content: [{ type: 'text', text: 'Error: invalid arguments: "path" must be a string' }],
    error: { message: 'invalid arguments: "path" must be a string' },
  }
  const trapped = await host.waterfall(
    'tools/post-execute',
    [{ name: 'bash', arguments: {}, callId: 'c-prefix', agent }, prefixTrap],
    () => ({ kind: 'accept' }),
  )
  assert.equal(trapped.content, undefined, '只有文本前缀、没有 INVALID_ARGS 的普通错误不挂提示')
  assert.equal(handle.optimize.retrySlots.size(), 0)

  const enumFailure = {
    isError: true,
    content: [{ type: 'text', text: 'Error: invalid arguments: "format" must be one of ["pdf","docx"]' }],
    error: {
      message: 'invalid arguments: "format" must be one of ["pdf","docx"]',
      info: { name: 'ToolArgsError', code: 'INVALID_ARGS' },
    },
  }
  const hinted = await host.waterfall(
    'tools/post-execute',
    [{ name: 'export', arguments: largeArgs(), callId: 'c-enum', agent }, enumFailure],
    () => ({ kind: 'accept' }),
  )
  assert.match(hinted.content[0].text, /retry_tool/)
  const hintLine = hinted.content[0].text.split('\n').find((line) => line.startsWith('[exec-optimizer]'))
  assert.ok(hintLine !== undefined)
  assert.match(hintLine, /bad: format$/)
  assert.doesNotMatch(hintLine, /pdf|docx/)
  assert.equal(handle.optimize.retrySlots.size(), 1)
})

test('retry_tool 入参校验：未知键、patch/args 同给、坏 name 都被拒绝且不执行工具', async () => {
  const host = createHost()
  apply(host.ctx, { persist: false })
  const agent = scopedAgent(host)
  let calls = 0
  host.tools.execute = async () => {
    calls += 1
    throw new Error('must not be called')
  }
  await host.waterfall(
    'tools/post-execute',
    [{ name: 'read', arguments: largeArgs({ path: 'a' }), callId: 'c-seed', agent }, argFailure()],
    () => ({ kind: 'accept' }),
  )
  const definition = host.tools.get(RETRY_TOOL)
  const exec = { callId: 'outer-invalid', agent, signal: new AbortController().signal }
  for (const args of [
    undefined,
    null,
    'not-an-object',
    [],
    { patc: { path: 'x' } },
    { patch: { path: 'x' }, args: { path: 'y' } },
    { name: 1 },
    { patch: 'not-an-object' },
    { args: [] },
  ]) {
    await assert.rejects(
      () => definition.execute(args, exec),
      /invalid arguments/,
      JSON.stringify(args),
    )
  }
  assert.equal(calls, 0)
})

test('并行纠偏：参数超过 4KB 记录上限时不再被当成 {} 而误判可并行', async () => {
  const host = createHost()
  apply(host.ctx, { persist: false })
  const agent = scopedAgent(host)
  host.extraTools.set('maybe', {
    name: 'maybe',
    isConcurrencySafe: (args) => args?.safe !== false,
  })
  const argumentsText = JSON.stringify({ safe: false, padding: 'x'.repeat(5000) })
  for (const step of [1, 2, 3]) {
    host.emit('session/event', [{ id: 'sess-test' }, {
      type: 'tool/call',
      data: { turn: 1, step, name: 'maybe', arguments: argumentsText },
    }])
  }
  const decision = await host.waterfall(
    'agent/pre-step',
    [{ agent, turn: 1, step: 4, messages: [] }],
    () => ({ kind: 'enter', messages: [] }),
  )
  assert.deepEqual(decision.messages, [])
})

test('重放转发内层 concludesTurn，并把当前 toolStep 传给嵌套批量执行', async () => {
  const host = createHost()
  apply(host.ctx, { persist: false })
  const agent = scopedAgent(host, 'sess-conclude')
  let captured
  host.tools.execute = async (input) => {
    captured = input
    const callId = input.calls[0].id
    return {
      results: [{
        callId,
        result: { isError: false, content: [{ type: 'text', text: 'DONE' }], concludesTurn: true },
      }],
      additionalContexts: [],
      concluded: true,
    }
  }
  await host.waterfall(
    'tools/post-execute',
    [{ name: 'read', arguments: largeArgs({ path: 'a' }), callId: 'c-conclude', agent }, argFailure()],
    () => ({ kind: 'accept' }),
  )
  const definition = host.tools.get(RETRY_TOOL)
  let concluded = 0
  const toolStep = { marker: true }
  const replayed = await definition.execute(
    { patch: { path: 'b' } },
    {
      callId: 'outer-conclude',
      agent,
      signal: new AbortController().signal,
      toolStep,
      concludeTurn() {
        concluded += 1
      },
    },
  )
  assert.equal(replayed.ok, true)
  assert.equal(concluded, 1)
  assert.equal(captured.toolStep, toolStep)
})

test('重放保留内层非文本内容块，render 原样带图', async () => {
  const host = createHost()
  apply(host.ctx, { persist: false })
  const agent = scopedAgent(host)
  const imageBlock = { type: 'image', attachment: { attachmentId: 'img-1' } }
  host.tools.execute = async (input) => {
    const callId = input.calls[0].id
    return {
      results: [{
        callId,
        result: {
          isError: false,
          content: [{ type: 'text', text: 'caption' }, imageBlock],
        },
      }],
      additionalContexts: [],
      concluded: false,
    }
  }
  await host.waterfall(
    'tools/post-execute',
    [{ name: 'read_image', arguments: largeArgs({ path: 'a' }), callId: 'c-rich', agent }, argFailure()],
    () => ({ kind: 'accept' }),
  )
  const definition = host.tools.get(RETRY_TOOL)
  const replayed = await definition.execute(
    { patch: { path: 'b' } },
    { callId: 'outer-rich', agent, signal: new AbortController().signal },
  )
  assert.equal(replayed.ok, true)
  assert.deepEqual(replayed.content[1], imageBlock)
  const rendered = definition.output.render({}, replayed)
  assert.match(rendered[0].text, /retry_tool replayed read_image/)
  assert.deepEqual(rendered[2], imageBlock)
})

test('并行纠偏不提示固定不安全的工具，参数相关的分类器按实际参数判断', async () => {
  const host = createHost()
  apply(host.ctx, { persist: false })
  const agent = scopedAgent(host)
  host.extraTools.set('document_recalculate', { name: 'document_recalculate', isConcurrencySafe: () => false })
  for (const step of [1, 2, 3]) {
    host.emit('session/event', [{ id: 'sess-test' }, {
      type: 'tool/call',
      data: { turn: 1, step, name: 'document_recalculate', arguments: '{}' },
    }])
  }
  const quiet = await host.waterfall(
    'agent/pre-step',
    [{ agent, turn: 1, step: 4, messages: [] }],
    () => ({ kind: 'enter', messages: [] }),
  )
  assert.deepEqual(quiet.messages, [])

  const host2 = createHost()
  apply(host2.ctx, { persist: false })
  host2.extraTools.set('maybe', {
    name: 'maybe',
    isConcurrencySafe: (args) => args?.safe === true,
  })
  for (const step of [1, 2, 3]) {
    host2.emit('session/event', [{ id: 'sess-test' }, {
      type: 'tool/call',
      data: { turn: 1, step, name: 'maybe', arguments: '{"safe":false}' },
    }])
  }
  const unsafe = await host2.waterfall(
    'agent/pre-step',
    [{ agent, turn: 1, step: 4, messages: [] }],
    () => ({ kind: 'enter', messages: [] }),
  )
  assert.deepEqual(unsafe.messages, [])
})

test('并行提醒插在 runtime-context 快照之前，并保留 startsRequestSeries', async () => {
  const host = createHost()
  apply(host.ctx, { persist: false })
  const agent = scopedAgent(host)
  host.extraTools.set('read', { name: 'read', isConcurrencySafe: () => true })
  for (const step of [1, 2, 3]) {
    host.emit('session/event', [{ id: 'sess-test' }, {
      type: 'tool/call',
      data: { turn: 1, step, name: 'read', arguments: '{}' },
    }])
  }
  const input = { id: 'u1', role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } }
  const snapshot = {
    id: 'snap',
    role: 'user',
    content: [{ type: 'text', text: 'runtime' }],
    source: { kind: 'runtime-context', form: 'snapshot', sections: [] },
  }
  const decision = await host.waterfall(
    'agent/pre-step',
    [{ agent, turn: 1, step: 4, messages: [input, snapshot] }],
    () => ({ kind: 'enter', messages: [input, snapshot], startsRequestSeries: true }),
  )
  assert.equal(decision.startsRequestSeries, true)
  assert.equal(decision.messages.length, 3)
  assert.equal(decision.messages[0], input)
  assert.match(decision.messages[1].content[0].text, /3 steps in a row/)
  assert.equal(decision.messages[2], snapshot)
})

test('重放上下文在 block/value 决策下仍转发；批量异常 partial 的上下文也不丢', async () => {
  const contextOf = (id) => ({ id, role: 'user', content: [{ type: 'text', text: id }], source: { kind: 'user' } })
  const recordFailure = async (host, agent, code = 'c-fail') => {
    await host.waterfall(
      'tools/post-execute',
      [{ name: 'read', arguments: largeArgs({ path: 'a' }), callId: code, agent }, argFailure()],
      () => ({ kind: 'accept' }),
    )
  }
  const okBatch = (input) => {
    const callId = input.calls[0].id
    return {
      results: [{ callId, result: { isError: false, content: [{ type: 'text', text: 'DONE' }] } }],
      additionalContexts: [contextMessage],
      concluded: false,
    }
  }
  const signal = new AbortController().signal

  // block 决策：下游 block 允许携带 additionalContexts
  const blockHost = createHost()
  apply(blockHost.ctx, { persist: false })
  const blockAgent = scopedAgent(blockHost, 'sess-block')
  blockHost.tools.execute = async (input) => okBatch(input)
  await recordFailure(blockHost, blockAgent)
  const blockDef = blockHost.tools.get(RETRY_TOOL)
  await blockDef.execute({ patch: { path: 'b' } }, { callId: 'outer-block', agent: blockAgent, signal })
  const other = contextOf('ctx-other')
  blockHost.addHandler('tools/post-execute', async () => ({
    kind: 'block',
    feedback: [{ type: 'text', text: 'blocked' }],
    additionalContexts: [other],
  }))
  const blocked = await blockHost.waterfall(
    'tools/post-execute',
    [{ name: RETRY_TOOL, arguments: {}, callId: 'outer-block', agent: blockAgent }, textResult('x')],
    () => ({ kind: 'accept' }),
  )
  assert.equal(blocked.kind, 'block')
  assert.deepEqual(blocked.additionalContexts, [other, contextMessage])

  // accept + value：下游用 value 替换结果，我们的上下文仍要合并
  const valueHost = createHost()
  apply(valueHost.ctx, { persist: false })
  const valueAgent = scopedAgent(valueHost, 'sess-value')
  valueHost.tools.execute = async (input) => okBatch(input)
  await recordFailure(valueHost, valueAgent)
  await valueHost.tools.get(RETRY_TOOL).execute(
    { patch: { path: 'b' } },
    { callId: 'outer-value', agent: valueAgent, signal },
  )
  valueHost.addHandler('tools/post-execute', async () => ({
    kind: 'accept',
    value: { kept: true },
    additionalContexts: [other],
  }))
  const valued = await valueHost.waterfall(
    'tools/post-execute',
    [{ name: RETRY_TOOL, arguments: {}, callId: 'outer-value', agent: valueAgent }, textResult('x')],
    () => ({ kind: 'accept' }),
  )
  assert.deepEqual(valued.value, { kept: true })
  assert.deepEqual(valued.additionalContexts, [other, contextMessage])

  // 批量 execute 抛错时 partial.additionalContexts 仍要转发
  const failHost = createHost()
  apply(failHost.ctx, { persist: false })
  const failAgent = scopedAgent(failHost, 'sess-partial')
  await recordFailure(failHost, failAgent)
  failHost.tools.execute = async () => {
    const error = new Error('batch-boom')
    error.partial = { results: [], additionalContexts: [contextMessage], concluded: false }
    throw error
  }
  const failed = await failHost.tools.get(RETRY_TOOL).execute(
    { patch: { path: 'b' } },
    { callId: 'outer-partial', agent: failAgent, signal },
  )
  assert.equal(failed.ok, false)
  const recovered = await failHost.waterfall(
    'tools/post-execute',
    [{ name: RETRY_TOOL, arguments: {}, callId: 'outer-partial', agent: failAgent }, textResult('x')],
    () => ({ kind: 'accept' }),
  )
  assert.deepEqual(recovered.additionalContexts, [contextMessage])
})

test('retryContexts 按 agent key + callId 隔离，不同 agent 相同 callId 不串话', async () => {
  const host = createHost()
  apply(host.ctx, { persist: false })
  const a = scopedAgent(host, 'agent-a')
  const b = scopedAgent(host, 'agent-b')
  host.tools.execute = async (input) => {
    const callId = input.calls[0].id
    return {
      results: [{ callId, result: { isError: false, content: [{ type: 'text', text: 'DONE' }] } }],
      additionalContexts: [contextMessage],
      concluded: false,
    }
  }
  await host.waterfall(
    'tools/post-execute',
    [{ name: 'read', arguments: largeArgs({ path: 'a' }), callId: 'fail-a', agent: a }, argFailure()],
    () => ({ kind: 'accept' }),
  )
  const definition = host.tools.get(RETRY_TOOL)
  await definition.execute(
    { patch: { path: 'b' } },
    { callId: 'shared-id', agent: a, signal: new AbortController().signal },
  )
  const foreign = await host.waterfall(
    'tools/post-execute',
    [{ name: RETRY_TOOL, arguments: {}, callId: 'shared-id', agent: b }, textResult('x')],
    () => ({ kind: 'accept' }),
  )
  assert.equal(foreign.additionalContexts, undefined, 'B 不能读到 A 的重放上下文')
  const own = await host.waterfall(
    'tools/post-execute',
    [{ name: RETRY_TOOL, arguments: {}, callId: 'shared-id', agent: a }, textResult('x')],
    () => ({ kind: 'accept' }),
  )
  assert.deepEqual(own.additionalContexts, [contextMessage])
})

test('retry_tool 按 agent 作用域懒注册、成功后摘掉，其它 agent 看不到', async () => {
  const host = createHost()
  const handle = apply(host.ctx, { persist: false })
  const makeScoped = (id) => {
    /** @type {Map<string, object>} */
    const map = new Map()
    const tools = {
      register(definition) {
        if (map.has(definition.name)) throw new Error(`duplicate tool ${definition.name}`)
        map.set(definition.name, definition)
        return () => map.delete(definition.name)
      },
      get(name) {
        return map.get(name)
      },
    }
    return {
      agent: { id, session: { id }, ctx: { get: (name) => (name === 'tools' ? tools : undefined) } },
      map,
    }
  }
  const a = makeScoped('agent-a')
  const b = makeScoped('agent-b')
  host.tools.execute = async (input) => ({
    results: [{ callId: input.calls[0].id, result: { isError: false, content: [{ type: 'text', text: 'OK' }] } }],
    additionalContexts: [],
    concluded: false,
  })
  const fail = (agent, callId) => host.waterfall(
    'tools/post-execute',
    [{ name: 'read', arguments: largeArgs({ path: 'a' }), callId, agent }, argFailure()],
    () => ({ kind: 'accept' }),
  )
  const stepEnd = (id, step) => host.emit('session/event', [{ id }, { type: 'step/end', data: { turn: 1, step } }])
  const preStep = (agent, step) => host.waterfall(
    'agent/pre-step',
    [{ agent, turn: 1, step, messages: [] }],
    () => ({ kind: 'enter', messages: [] }),
  )

  await fail(a.agent, 'fail-1')
  assert.equal(host.registered.has(RETRY_TOOL), false, '不应注册到全局作用域')
  assert.equal(a.map.has(RETRY_TOOL), true)
  assert.equal(b.map.has(RETRY_TOOL), false, '其它 agent 不承担 schema 成本')
  assert.equal(handle.optimize.view().retryActive, 1)

  // 下一步能看到它（fresh → step/end → pending → pre-step → offered），没被调用则再下一步摘掉。
  stepEnd('agent-a', 2)
  await preStep(a.agent, 3)
  stepEnd('agent-a', 3)
  assert.equal(a.map.has(RETRY_TOOL), false, '模型没调用就摘掉，schema 不再常驻')

  // 再次失败后成功重放：step/end 立刻摘掉，并记下省下的参数字符。
  await fail(a.agent, 'fail-2')
  stepEnd('agent-a', 4)
  await preStep(a.agent, 5)
  const definition = a.map.get(RETRY_TOOL)
  assert.ok(definition !== undefined)
  const replayed = await definition.execute(
    { patch: { path: 'b' } },
    { callId: 'outer', agent: a.agent, signal: new AbortController().signal },
  )
  assert.equal(replayed.ok, true)
  assert.equal(handle.optimize.stats.retrySuccesses, 1)
  assert.equal(handle.optimize.stats.retryFailures, 0)
  assert.ok(handle.optimize.stats.retryCharsSaved > 0)
  assert.equal(handle.optimize.stats.retryRegistrations, 2)
  stepEnd('agent-a', 5)
  assert.equal(a.map.has(RETRY_TOOL), false, '成功后 step/end 摘掉')
})

test('关掉 retry 开关会立即摘掉工具；再打开仍等下一次失败才注册', async () => {
  const host = createHost()
  const handle = apply(host.ctx, { persist: false })
  const agent = scopedAgent(host)
  host.tools.execute = async () => ({ results: [], additionalContexts: [], concluded: false })
  await host.waterfall(
    'tools/post-execute',
    [{ name: 'read', arguments: largeArgs({ path: 'a' }), callId: 'c1', agent }, argFailure()],
    () => ({ kind: 'accept' }),
  )
  assert.ok(host.registered.has(RETRY_TOOL))
  handle.toggles.retry.set(false)
  assert.equal(host.registered.has(RETRY_TOOL), false)
  handle.toggles.retry.set(true)
  assert.equal(host.registered.has(RETRY_TOOL), false, '打开开关不等于立刻注册 schema')
  await host.waterfall(
    'tools/post-execute',
    [{ name: 'read', arguments: largeArgs({ path: 'a' }), callId: 'c2', agent }, argFailure()],
    () => ({ kind: 'accept' }),
  )
  assert.ok(host.registered.has(RETRY_TOOL))
})

test('失败记账要求 isError=true；只有 code=INVALID_ARGS 但 isError=false 不记也不提示', async () => {
  const host = createHost()
  const handle = apply(host.ctx, { persist: false })
  const agent = scopedAgent(host)
  const fakeFailure = {
    isError: false,
    content: [{ type: 'text', text: 'Error: invalid arguments: missing required property "path"' }],
    error: {
      message: 'invalid arguments: missing required property "path"',
      info: { name: 'ToolArgsError', code: 'INVALID_ARGS' },
    },
  }
  const decision = await host.waterfall(
    'tools/post-execute',
    [{ name: 'read', arguments: largeArgs({ path: 'a' }), callId: 'c1', agent }, fakeFailure],
    () => ({ kind: 'accept' }),
  )
  assert.equal(decision.content, undefined)
  assert.equal(handle.optimize.retrySlots.size(), 0)
  assert.equal(host.registered.has(RETRY_TOOL), false)
  assert.equal(handle.optimize.stats.hints, 0)
})

test('session/event 统计：批量合并省下的轮次、单发 step 与 toolCalls', async () => {
  const host = createHost()
  const handle = apply(host.ctx, { persist: false })
  const call = (turn, step, name = 'read') => host.emit('session/event', [{ id: 'sess-test' }, {
    type: 'tool/call',
    data: { turn, step, name, arguments: '{}' },
  }])
  const stepEnd = (turn, step) => host.emit('session/event', [{ id: 'sess-test' }, {
    type: 'step/end',
    data: { turn, step },
  }])
  call(1, 1)
  call(1, 1)
  call(1, 1)
  stepEnd(1, 1)
  call(1, 2)
  stepEnd(1, 2)
  call(1, 3)
  call(1, 4)
  host.emit('session/event', [{ id: 'sess-test' }, { type: 'turn/end', data: { turn: 1 } }])
  const view = handle.optimize.view()
  assert.equal(view.toolCalls, 6)
  assert.equal(view.batchSteps, 1)
  assert.equal(view.batchCalls, 3)
  assert.equal(view.batchRoundTripsSaved, 2)
  assert.equal(view.singleCallSteps, 3)
  assert.equal(view.batchNudges, 0)
  assert.equal(view.retryActive, 0)
})

test('宿主卸载插件时摘掉按需注册的 retry_tool', async () => {
  const host = createHost()
  const handle = apply(host.ctx, { persist: false })
  const agent = scopedAgent(host, 'sess-unload')
  host.tools.execute = async () => ({ results: [], additionalContexts: [], concluded: false })
  await host.waterfall(
    'tools/post-execute',
    [{ name: 'read', arguments: largeArgs({ path: 'a' }), callId: 'c1', agent }, argFailure()],
    () => ({ kind: 'accept' }),
  )
  assert.ok(host.registered.has(RETRY_TOOL))
  host.dispose()
  assert.equal(host.registered.has(RETRY_TOOL), false)
  assert.equal(handle.optimize.view().retryActive, 0)
})

test('tools.register 失败时不挂重放提示（不能引导模型调用不存在的工具）', async () => {
  const host = createHost()
  const handle = apply(host.ctx, { persist: false })
  const agent = scopedAgent(host)
  host.tools.register = () => {
    throw new Error('duplicate tool retry_tool')
  }
  const decision = await host.waterfall(
    'tools/post-execute',
    [{ name: 'read', arguments: largeArgs({ path: 'a' }), callId: 'c1', agent }, argFailure()],
    () => ({ kind: 'accept' }),
  )
  assert.equal(decision.content, undefined)
  assert.equal(handle.optimize.retrySlots.size(), 1, '失败记录仍保留，但工具没注册成功')
  assert.ok(host.warnings.some((line) => /registering retry_tool failed/.test(line)))
  assert.equal(handle.optimize.stats.retrySkipped, 1)
})

test('没有 agent.ctx 的非规范宿主安全降级：不全局注册、不挂提示、warn 并记录跳过', async () => {
  const host = createHost()
  const handle = apply(host.ctx, { persist: false })
  const agent = makeAgent('legacy-host')
  const decision = await host.waterfall(
    'tools/post-execute',
    [{ name: 'read', arguments: largeArgs({ path: 'a' }), callId: 'c1', agent }, argFailure()],
    () => ({ kind: 'accept' }),
  )
  assert.equal(decision.content, undefined, '不能引导模型调用不存在的 retry_tool')
  assert.equal(host.registered.has(RETRY_TOOL), false, '绝不能回退全局注册')
  assert.equal(handle.optimize.retrySlots.size(), 0, '无作用域时不记无用失败槽')
  assert.equal(handle.optimize.stats.retrySkipped, 1)
  assert.equal(handle.optimize.stats.hints, 0)
  assert.ok(host.warnings.some((line) => /refusing to register globally/.test(line)))
})

test('运行统计持久化：重启后按 profile 恢复数字计数', () => {
  const dir = mkdtempSync(join(tmpdir(), 'exec-persist-'))
  const oldHome = process.env.DSH_HOME
  const oldProfile = process.env.DSH_PROFILE
  // 真实 Host 进程不继承 DSH_PROFILE；故意给错环境值，验证优先采用 profileContext。
  process.env.DSH_HOME = join(dir, 'env-home')
  process.env.DSH_PROFILE = 'env-ignored'
  const first = createHost()
  const second = createHost()
  first.services.profileContext = { name: 'persist-test', home: dir }
  second.services.profileContext = { name: 'persist-test', home: dir }
  try {
    const handle = apply(first.ctx, { persist: false, persistStats: true })
    handle.optimize.stats.jsonCompactions = 7
    handle.optimize.stats.jsonCharsSaved = 123
    handle.optimize.stats.retrySuccesses = 2
    assert.equal(handle.flushStats(), true)
    const file = join(dir, 'exec-optimizer-stats-persist-test.json')
    assert.equal(existsSync(file), true)
    assert.equal(statSync(file).mode & 0o777, 0o600, '统计文件权限 0600')
    const saved = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(saved.version, 1)
    assert.equal(saved.stats.jsonCompactions, 7)
    assert.equal(saved.stats.jsonCharsSaved, 123)
    assert.equal(Object.hasOwn(saved, 'sessions'), false, '统计文件不保存任何会话内容')
    assert.equal(existsSync(join(dir, 'env-home', 'exec-optimizer-stats-env-ignored.json')), false, '不采用错误 env profile')
    const handle2 = apply(second.ctx, { persist: false, persistStats: true })
    assert.equal(handle2.optimize.stats.jsonCompactions, 7)
    assert.equal(handle2.optimize.stats.jsonCharsSaved, 123)
    assert.equal(handle2.optimize.stats.retrySuccesses, 2)
  } finally {
    first.dispose()
    second.dispose()
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    if (oldProfile === undefined) delete process.env.DSH_PROFILE
    else process.env.DSH_PROFILE = oldProfile
    rmSync(dir, { recursive: true, force: true })
  }
})
