#!/usr/bin/env node
/**
 * 真宿主契约核对：把插件挂到**当前安装的** DSH 0.3.0-rc.2 Cordis 上。
 *
 * 运行方式（Electron 自带 Node 可直接读 app.asar）：
 *   ELECTRON_RUN_AS_NODE=1 "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness" \
 *     tools/contract-check.mjs
 * 或先指定一份解包后的 node_modules：
 *   node tools/contract-check.mjs --runtime /path/to/dsh/node_modules
 *
 * 这个脚本不依赖测试假宿主；它只验证 0.3.0-rc.2 的公开契约：
 *   systemPrompt.section / tools.register / tools.execute({calls}) / post-execute waterfall。
 */

import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const runtimeArg = process.argv.indexOf('--runtime')
let RUNTIME = runtimeArg > 0 ? process.argv[runtimeArg + 1] : process.env.DSH_RUNTIME
if (!RUNTIME && process.env.DSH_INSTALL_DIR) {
  // DSH_INSTALL_DIR = <...>/dsh/node_modules/@deepseek-ai/dsh
  RUNTIME = join(process.env.DSH_INSTALL_DIR, '..', '..')
}
if (!RUNTIME) {
  RUNTIME = '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules'
}

const load = (name) => import(pathToFileURL(join(RUNTIME, name, 'lib/index.js')).href)

const version = JSON.parse(readFileSync(join(RUNTIME, '@deepseek-ai/dsh/package.json'), 'utf8')).version
assert.match(version, /^0\.3\.0/, `契约脚本面向 0.3.0 系列，当前 dsh=${version}`)

const home = mkdtempSync(join(tmpdir(), 'exec-optimizer-contract-'))
process.env.DSH_HOME = home
const signal = new AbortController().signal
const largePayload = 'x'.repeat(2048)

const { Context, Service } = await load('@deepseek-ai/cordis')
const systemPromptModule = await load('@deepseek-ai/dsh-system-prompt')
const toolsModule = await load('@deepseek-ai/dsh-tools')
const nativeRegistryModule = await load('@deepseek-ai/dsh-tool-registry-native')
const scopeModule = await load('@deepseek-ai/dsh-scope')
const pipelineModule = await import(pathToFileURL(join(RUNTIME, '@deepseek-ai/dsh-tools/lib/pipeline.js')).href)
const plugin = await import(new URL('../lib/index.js', import.meta.url).href)

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function until(check, label, timeout = 3000) {
  const started = Date.now()
  while (Date.now() - started < timeout) {
    if (check()) return
    await sleep(20)
  }
  throw new Error(`timeout waiting for ${label}`)
}
async function untilAsync(check, label, timeout = 3000) {
  const started = Date.now()
  while (Date.now() - started < timeout) {
    if (await check()) return
    await sleep(20)
  }
  throw new Error(`timeout waiting for ${label}`)
}

const ctx = new Context()
class FakeSessionProjections extends Service {
  constructor(owner) {
    super(owner, 'sessionProjections')
  }
  async register() {
    return { stateOf: () => undefined }
  }
}
ctx.plugin(FakeSessionProjections)
ctx.plugin(systemPromptModule.default ?? systemPromptModule)
ctx.plugin(toolsModule.default ?? toolsModule)
await until(() => ctx.get('systemPrompt') !== undefined && ctx.get('tools') !== undefined, 'DSH services')
ctx.plugin(nativeRegistryModule)
await until(() => {
  if (ctx.get('tools') === undefined) return false
  try {
    ctx.get('tools').getAll()
    return true
  } catch {
    return false
  }
}, 'native tool registry')
// 每个 agent 有自己的作用域（真实 Agent 也有 agent.ctx）；retry_tool 按它懒注册。
const agent = { id: 'live-agent', session: { id: 'live-agent', requestHeader: () => undefined } }
agent.ctx = scopeModule.createScope(ctx, agent).ctx
const otherAgent = { id: 'other-agent', session: { id: 'other-agent', requestHeader: () => undefined } }
otherAgent.ctx = scopeModule.createScope(ctx, otherAgent).ctx
const ignoreAgent = { id: 'ignore-agent', session: { id: 'ignore-agent', requestHeader: () => undefined } }
ignoreAgent.ctx = scopeModule.createScope(ctx, ignoreAgent).ctx

const fiber = ctx.plugin(plugin, { log: false })
let assembly
await untilAsync(async () => {
  try {
    const candidate = await ctx.get('systemPrompt')?.assemble({})
    if (candidate?.sections?.some((section) => section.name === 'exec-optimizer:discipline')) {
      assembly = candidate
      return true
    }
    return false
  } catch {
    return false
  }
}, 'exec-optimizer registration')
await sleep(20)

const services = ctx
const tools = services.get('tools')
const prompt = services.get('systemPrompt')
assert.ok(tools)
assert.ok(prompt)
assert.equal(plugin.name, 'exec-optimizer')

const toolNames = tools.getAll().map((tool) => tool.name)
assert.equal(toolNames.includes('retry_tool'), false, 'retry_tool must not be resident before a failure')
assert.equal(toolNames.includes('load_tools'), false)
assert.equal(tools.getAll(agent).some((tool) => tool.name === 'retry_tool'), false)

const sectionNames = assembly.sections.map((section) => section.name)
assert.ok(sectionNames.includes('exec-optimizer:discipline'), `sections: ${sectionNames.join(', ')}`)
const sectionText = assembly.sections.map((section) => section.text).join('\n')
assert.match(sectionText, /Tool batching/)
assert.doesNotMatch(sectionText, /Cheap retry/, 'retry instructions are no longer a resident prompt section')

// 探针工具：用 DSH 的 defineTool 走真实的参数校验；缺 path 得到原生 ToolArgsError。
tools.register(toolsModule.defineTool({
  name: 'live_probe',
  description: 'contract probe',
  parameters: {
    path: { type: 'string', required: true },
    blob: { type: 'string' },
  },
  output: {
    schema: { type: 'string' },
    render: (_args, value) => [{ type: 'text', text: String(value) }],
  },
  async execute(args) {
    return `OK:${args.path}`
  },
  isConcurrencySafe: () => false,
}))

// 运行时失败（不是参数校验失败）不能被挂上 retry 提示。
tools.register(toolsModule.defineTool({
  name: 'live_runtime_fail',
  description: 'runtime failure probe',
  parameters: {},
  output: {
    schema: { type: 'string' },
    render: (_args, value) => [{ type: 'text', text: String(value) }],
  },
  async execute() {
    throw new Error('invalid arguments: "path" must be a string')
  },
  isConcurrencySafe: () => false,
}))

// 枚举错误：真实 defineTool 生成的违规文本里同时有字段名与枚举值。
tools.register(toolsModule.defineTool({
  name: 'live_enum',
  description: 'enum validation probe',
  parameters: {
    format: { type: 'string', required: true, enum: ['pdf', 'docx'] },
    blob: { type: 'string' },
  },
  output: {
    schema: { type: 'string' },
    render: (_args, value) => [{ type: 'text', text: String(value) }],
  },
  async execute(args) {
    return `FORMAT:${args.format}`
  },
  isConcurrencySafe: () => false,
}))

// 重放要转发内层成功结果的 concludesTurn。
tools.register(toolsModule.defineTool({
  name: 'live_conclude',
  description: 'turn conclusion probe',
  parameters: {
    value: { type: 'string', required: true },
    blob: { type: 'string' },
  },
  output: {
    schema: { type: 'string' },
    render: (_args, value) => [{ type: 'text', text: String(value) }],
  },
  async execute(args, exec) {
    exec.concludeTurn()
    return `CONCLUDED:${args.value}`
  },
  isConcurrencySafe: () => false,
}))

// 一个真实的 additionalContexts 生产者：验证重放会把它从内层带回外层。
const contractContext = {
  id: 'contract-ctx',
  role: 'user',
  content: [{ type: 'text', text: 'contract context' }],
  source: { kind: 'user' },
}
ctx.on('tools/post-execute', async (exec, result, next) => {
  const decision = await next()
  if (exec?.name !== 'live_probe' || decision?.kind !== 'accept' || Object.hasOwn(decision, 'value')) {
    return decision
  }
  return {
    ...decision,
    additionalContexts: [...(decision.additionalContexts ?? []), contractContext],
  }
})

const failedBatch = await tools.execute({
  calls: [{
    type: 'tool-call',
    id: 'bad-call',
    name: 'live_probe',
    arguments: JSON.stringify({ blob: largePayload }),
  }],
  signal,
  agent,
})
const failed = failedBatch.results[0]?.result
assert.equal(failed?.isError, true, `expected argument failure: ${JSON.stringify(failed).slice(0, 300)}`)
assert.equal(failed?.error?.info?.code, 'INVALID_ARGS', `unexpected error info: ${JSON.stringify(failed?.error)}`)
const failureText = (failed.content ?? []).map((block) => block.text ?? '').join('')
assert.match(failureText, /retry_tool/, `failure must carry retry hint: ${failureText}`)
assert.match(failureText, /bad: path/, `hint must name the field: ${failureText}`)

const agentToolsAfterFailure = tools.getAll(agent).map((tool) => tool.name)
assert.ok(agentToolsAfterFailure.includes('retry_tool'), 'retry_tool must be registered for the failing agent')
assert.equal(tools.getAll(otherAgent).some((tool) => tool.name === 'retry_tool'), false, 'other agents must not see it')
assert.equal(tools.getAll().some((tool) => tool.name === 'retry_tool'), false, 'no global registration')
const nextStep = pipelineModule.ToolStep.capture(tools, agent)
assert.ok(nextStep.declarations.some((tool) => tool.name === 'retry_tool'), 'next ToolStep must declare retry_tool')
assert.equal(
  pipelineModule.ToolStep.capture(tools, otherAgent).declarations.some((tool) => tool.name === 'retry_tool'),
  false,
  'other agents ToolStep must not declare retry_tool',
)
const scopedAssembly = await prompt.assemble({ scope: agent })
assert.ok((scopedAssembly.tools ?? []).some((tool) => tool.name === 'retry_tool'), 'assemble must include retry_tool for the failing agent')
const otherAssembly = await prompt.assemble({ scope: otherAgent })
assert.equal(
  (otherAssembly.tools ?? []).some((tool) => tool.name === 'retry_tool'),
  false,
  'assemble for another agent must not include retry_tool',
)

// 失败后下一步可用、模型忽略后 step/end 摘除；新 turn/turn/end 也会清理。
const ignoreBatch = await tools.execute({
  calls: [{
    type: 'tool-call',
    id: 'ignore-bad',
    name: 'live_probe',
    arguments: JSON.stringify({ blob: largePayload }),
  }],
  signal,
  agent: ignoreAgent,
})
assert.equal(ignoreBatch.results[0]?.result?.isError, true)
assert.ok(tools.getAll(ignoreAgent).some((tool) => tool.name === 'retry_tool'))
ctx.emit('session/event', { id: ignoreAgent.session.id }, { type: 'step/end', data: { turn: 1, step: 1 } })
await ctx.waterfall(
  'agent/pre-step',
  { agent: ignoreAgent, turn: 1, step: 2, messages: [] },
  () => ({ kind: 'enter', messages: [] }),
)
assert.ok(tools.getAll(ignoreAgent).some((tool) => tool.name === 'retry_tool'), 'retry_tool must stay for the next step')
ctx.emit('session/event', { id: ignoreAgent.session.id }, { type: 'step/end', data: { turn: 1, step: 2 } })
assert.equal(tools.getAll(ignoreAgent).some((tool) => tool.name === 'retry_tool'), false, 'ignored retry_tool must be removed at step/end')
assert.equal(
  pipelineModule.ToolStep.capture(tools, ignoreAgent).declarations.some((tool) => tool.name === 'retry_tool'),
  false,
  'ToolStep after removal must not declare retry_tool',
)

const runtimeBatch = await tools.execute({
  calls: [{
    type: 'tool-call',
    id: 'runtime-call',
    name: 'live_runtime_fail',
    arguments: '{}',
  }],
  signal,
  agent,
})
const runtimeFailed = runtimeBatch.results[0]?.result
assert.equal(runtimeFailed?.isError, true)
const runtimeText = (runtimeFailed.content ?? []).map((block) => block.text ?? '').join('')
assert.match(runtimeText, /invalid arguments: "path"/)
assert.doesNotMatch(runtimeText, /retry_tool/, 'non-argument failure must not advertise retry')

const enumBatch = await tools.execute({
  calls: [{
    type: 'tool-call',
    id: 'enum-call',
    name: 'live_enum',
    arguments: JSON.stringify({ format: 'txt', blob: largePayload }),
  }],
  signal,
  agent,
})
const enumFailed = enumBatch.results[0]?.result
assert.equal(enumFailed?.isError, true)
const enumText = (enumFailed.content ?? []).map((block) => block.text ?? '').join('')
const enumHint = enumText.split('\n').find((line) => line.startsWith('[exec-optimizer]'))
assert.ok(enumHint !== undefined, `enum failure needs a retry hint: ${enumText}`)
assert.match(enumHint, /bad: format$/)
assert.doesNotMatch(enumHint, /pdf|docx/)

const retryBatch = await tools.execute({
  calls: [{
    type: 'tool-call',
    id: 'retry-pipeline',
    name: 'retry_tool',
    arguments: JSON.stringify({ name: 'live_probe', patch: { path: 'fixed' } }),
  }],
  signal,
  agent,
})
const retryResult = retryBatch.results[0]?.result
assert.equal(retryResult?.isError, false, `retry failed: ${JSON.stringify(retryResult).slice(0, 400)}`)
const retryText = (retryResult.content ?? []).map((block) => block.text ?? '').join('')
assert.match(retryText, /OK:fixed/)
const contexts = retryBatch.additionalContexts ?? retryResult.additionalContexts ?? []
assert.ok(
  contexts.some((message) => message?.id === 'contract-ctx'),
  `replayed additionalContexts lost: ${JSON.stringify(contexts)}`,
)

// 先让 live_conclude 因缺参数失败，再经 retry_tool 重放；内层 concludeTurn 必须转发。
const concludeFailureBatch = await tools.execute({
  calls: [{
    type: 'tool-call',
    id: 'conclude-bad',
    name: 'live_conclude',
    arguments: JSON.stringify({ blob: largePayload }),
  }],
  signal,
  agent,
})
assert.equal(concludeFailureBatch.results[0]?.result?.isError, true)
const concludeRetryBatch = await tools.execute({
  calls: [{
    type: 'tool-call',
    id: 'conclude-retry',
    name: 'retry_tool',
    arguments: JSON.stringify({ patch: { value: 'ok' } }),
  }],
  signal,
  agent,
})
const concludeResult = concludeRetryBatch.results[0]?.result
assert.equal(concludeResult?.isError, false, JSON.stringify(concludeResult).slice(0, 400))
assert.equal(concludeResult?.concludesTurn, true, 'concludesTurn was not forwarded by retry_tool')
assert.equal(concludeRetryBatch.concluded, true, 'batch.concluded was not forwarded by retry_tool')

// 卸载插件时必须把按 agent 懒注册的 retry_tool 一并摘掉。
assert.ok(tools.getAll(agent).some((tool) => tool.name === 'retry_tool'))
await Promise.resolve(fiber.dispose?.())
await sleep(20)
assert.equal(tools.getAll(agent).some((tool) => tool.name === 'retry_tool'), false, 'unloading the plugin must release lazy tools')

console.log(`contract OK: DSH ${version}; sections=${sectionNames.length}; tools=${tools.getAll(agent).length}`)
rmSync(home, { recursive: true, force: true })
process.exit(0)
