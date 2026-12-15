/**
 * dsh-exec-optimizer —— 执行优化（DSH 0.3.0-rc.2 公开契约）。
 *
 * 只保留三条在 0.3.0-rc.2 上经过真实契约核对、失败方向安全的优化：
 *   1. 并行工具调用纪律（systemPrompt 段落 + 单发模式提醒）
 *   2. 失败重放：用 DSH 的批量 `tools.execute({ calls })` 重放，只发改动字段
 *   3. 工具结果里的整块 JSON 去字符串外空白（无损，不改变字段/数值）
 *
 * 工具结果截断/落盘已交由 `dsh-tool-token-optimizer` 单独负责，这里绝不碰。
 * 按需加载、提前压缩、复读抑制在 0.3.0-rc.2 上没有可用的公开契约或不能安全工作，
 * 2.0.0 已经整块删除（详见 CHANGELOG.md 与 README.md）。2.1.x 用 DSH 公开的
 * agent 作用域 `tools.register` 把 `retry_tool` 做成失败后按需注册；同时移除常驻的
 * 重放提示词段，运行统计通过 `view()` 暴露给面板/端点。
 *
 * 所有跨调用状态都是有界的：失败记录按当前 turn 最多 3 条 × 64 个会话；单发模式每会话
 * 最多 4 个 step；只存字符串/数字；重放期间最多暂存 64 组 additionalContexts，
 * 随外层 post-execute 或 agent 释放清理，不持有请求或结果对象。`retry_tool` 按 agent
 * 懒注册（失败记录出现后才注册，下一次请求通过宿主原生的 tool-addition 生效，成功后
 * 或下一轮不再使用时立刻摘掉）。
 *
 * @module dsh-exec-optimizer/optimize
 */

import { CallPattern } from './singlecall.js'
import { RetrySlots, isPlainObject, planReplay, retryHint } from './replay.js'
import { batchingReminder, resolveDiscipline } from './sections.js'
import { compactJsonContent } from './json-compact.js'
import { retryTool } from './tool-defs.js'
import { estimateTextTokens, toolSchemaTokens } from './metrics.js'

/** 纪律段落的注册名。与别的插件撞名会被宿主拒绝注册，所以带插件前缀。 */
export const DISCIPLINE_SECTION = 'exec-optimizer:discipline'

/** 纪律段落顺序：排在精简化（10200）之前，好让“最后一段”仍然是精简化。 */
export const DISCIPLINE_ORDER = 10100

/** 重放工具名。 */
export const RETRY_TOOL = 'retry_tool'

/** 从工具内容中取纯文本；非文本块忽略。 */
export function textOfContent(content) {
  if (!Array.isArray(content)) return ''
  let out = ''
  for (const block of content) {
    if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      out += block.text
    }
  }
  return out
}

/** 是否全是文本块：只有这种结果才敢整体替换，含图片等富内容的一律不碰。 */
export function isPurelyText(content) {
  if (!Array.isArray(content) || content.length === 0) return false
  return content.every(
    (block) =>
      block !== null &&
      typeof block === 'object' &&
      block.type === 'text' &&
      typeof block.text === 'string',
  )
}

/**
 * 取一个稳定又便宜的 agent 键。
 *
 * @param {object|undefined} agent - agent 对象。
 * @returns {string|undefined} 会话 id（拿不到就 undefined，一切记账直接跳过）。
 */
function agentKeyOf(agent) {
  const id = agent?.session?.id ?? agent?.id
  return typeof id === 'string' && id !== '' ? id : undefined
}

/**
 * 把工具调用的参数文本解析成分类器要的对象；失败就按“不可并行”处理。
 *
 * @param {unknown} raw - `tool/call` 事件里的 arguments（JSON 文本）。
 * @returns {unknown} 解析结果；undefined 表示不可用。
 */
function parseCallArguments(raw) {
  if (raw === '') return {}
  if (typeof raw !== 'string') return undefined
  try {
    return JSON.parse(raw)
  } catch {
    return undefined
  }
}

/**
 * 这次失败是不是参数校验失败（只对这种失败给 retry 提示/记账）。
 *
 * @param {object|undefined} result - ToolExecutionResult。
 * @returns {boolean} 是参数校验失败时为 true。
 */
function isArgumentFailure(result) {
  if (result?.isError !== true) return false
  return result?.error?.info?.code === 'INVALID_ARGS'
}

/**
 * 造一条模型可见的提醒消息。形状与 `createUserMessage()` 一致（`{id, role, content, source}`），
 * 因为宿主只是把它当普通用户消息追加进会话。
 *
 * `source.kind` 必须是“生产者自有”的字符串：会话格式 v4 拒绝 `kind: 'plugin'`。
 *
 * @param {string} text - 正文。
 * @param {() => string} nextId - 生成 id 的函数。
 * @returns {object} 冻结的消息对象。
 */
function reminderMessage(text, nextId) {
  return Object.freeze({
    id: nextId(),
    role: 'user',
    content: Object.freeze([Object.freeze({ type: 'text', text })]),
    source: Object.freeze({ kind: 'plugin:exec-optimizer' }),
  })
}

/**
 * 装配全部优化。
 *
 * @param {object} input - `{ ctx, service, guard, warn, toggles, makeId }`。
 * @returns {object} 句柄：统计与状态（测试与诊断端点用）。
 */
export function installOptimizations(input) {
  const ctx = input.ctx
  const service = input.service
  const guard = typeof input.guard === 'function' ? input.guard : (_label, fn) => fn()
  const warn = typeof input.warn === 'function' ? input.warn : () => {}
  const toggles = input.toggles
  const makeId = typeof input.makeId === 'function' ? input.makeId : () => `exec-optimizer-${Date.now()}`

  /** 只存数字的计数器。 */
  const stats = {
    assemblies: 0,
    toolCalls: 0,
    singleCallSteps: 0,
    batchSteps: 0,
    batchCalls: 0,
    batchRoundTripsSaved: 0,
    hints: 0,
    retries: 0,
    retryAttempts: 0,
    retrySuccesses: 0,
    retryFailures: 0,
    retryRegistrations: 0,
    retrySkipped: 0,
    retryCharsSaved: 0,
    retryTokensSaved: 0,
    replayErrors: 0,
    jsonCompactions: 0,
    jsonCharsSaved: 0,
    jsonTokensSaved: 0,
    /** 并行纠偏插了几次话。 */
    batchNudges: 0,
  }

  const retrySlots = new RetrySlots()
  const pattern = new CallPattern()
  /**
   * 每个 agent 当前已注册的 `retry_tool`。
   * 状态机（在 step/end、pre-step、重放结果处推进）：
   *   fresh   刚因失败注册，等下一次预检；
   *   pending 注册已完成，下一步的工具表会带上它；
   *   offered 本次请求已经带上它，但还没被调用；
   *   used    本次重放成功；
   *   retry   本次重放失败/入参不对，下一步再给一次机会。
   * step/end 时：used/offered 摘掉；retry 回到 fresh；fresh 变 pending。这样它只在
   * “失败后的下一步（以及必要时再来一步）”占 schema，被忽略或成功后立刻消失。
   *
   * @type {Map<string, {dispose: (()=>void)|undefined, state: 'fresh'|'pending'|'offered'|'used'|'retry'}>}
   */
  const retryRegistrations = new Map()
  /** 正在累计工具调用数的 step；按 session 有界保存，step/end 或 turn/end 时落账。 */
  const pendingSteps = new Map()

  /**
   * 重放工具带回来的 `additionalContexts`（例如工具自己追加的提示）。
   * `tools.execute()` 的结果会在外层 `retry_tool` 的 post-execute 里转发，
   * 否则这些上下文会在嵌套调用边界丢失。
   *
   * @type {Map<string, {key: string|undefined, contexts: object[]}>}
   */
  const retryContexts = new Map()

  /**
   * 这个工具是不是“本来可以并行”。
   *
   * DSH 的 ToolDefinition.isConcurrencySafe 是可选的同步分类器 `(args) => boolean`。
   * 必须用这一步的**实际参数**调用它并得到 true 才算可并行——固定返回 false 的工具
   * （例如 retry_tool 或独占文档操作）不能被提示合并。参数解析不了时按不可并行处理。
   *
   * @param {string} name - 工具名。
   * @param {object|undefined} agent - 调用方 agent（作用域键）。
   * @param {unknown} rawArguments - 该次 tool/call 的原始参数 JSON 文本。
   * @returns {boolean} 可以并行时为 true。
   */
  function isBatchable(name, agent, rawArguments) {
    const tools = service('tools')
    if (typeof tools?.get !== 'function') return false
    try {
      const definition = tools.get(name, agent)
      if (typeof definition?.isConcurrencySafe !== 'function') return false
      const args = parseCallArguments(rawArguments)
      if (args === undefined) return false
      return definition.isConcurrencySafe(args) === true
    } catch {
      return false
    }
  }

  /**
   * 暂存内层重放带回来的 additionalContexts，等外层 post-execute 消费。
   *
   * @param {string|undefined} callId - 外层 retry_tool 的调用 id。
   * @param {object[]|undefined} contexts - 附加用户消息。
   * @returns {void}
   */
  function stashRetryContexts(callId, contexts, key) {
    if (typeof callId !== 'string' || !Array.isArray(contexts) || contexts.length === 0) return
    if (retryContexts.size >= 64) {
      const oldest = retryContexts.keys().next()
      if (oldest.done !== true) retryContexts.delete(oldest.value)
    }
    retryContexts.set(`${key ?? ''}\u0000${callId}`, { key, contexts })
  }

  /**
   * 只接受 agent 自己的作用域（真实 DSH 的 Agent 必带 `agent.ctx`），这样它只对出过
   * 参数错的会话可见，不会把 schema 带给同一宿主里的其它 agent。**绝不回退全局注册**：
   * 非规范宿主没有 agent.ctx 时安全降级（不注册、不挂提示、warn、记入 retrySkipped）。
   *
   * @param {object|undefined} agent - 调用方 agent。
   * @returns {object|undefined} 带 `register` 的 tools 服务。
   */
  function retryToolsFor(agent) {
    try {
      const scoped = agent?.ctx
      if (scoped !== null && scoped !== undefined) {
        const viaGet = typeof scoped.get === 'function' ? scoped.get('tools') : undefined
        if (typeof viaGet?.register === 'function') return viaGet
        if (typeof scoped.tools?.register === 'function') return scoped.tools
      }
    } catch {
      // agent.ctx 不可用或作用域尚未就绪：按无作用域安全降级处理。
    }
    return undefined
  }

  function skipRetryTool() {
    stats.retrySkipped += 1
    warn('retry_tool skipped: agent.ctx tools service unavailable; refusing to register globally')
    return false
  }

  function releaseRetryTool(key) {
    const entry = retryRegistrations.get(key)
    if (entry === undefined) return
    retryRegistrations.delete(key)
    try {
      entry.dispose?.()
    } catch (error) {
      warn(`tool dispose failed: ${error?.message ?? error}`)
    }
  }

  function releaseAllRetryTools() {
    for (const key of [...retryRegistrations.keys()]) releaseRetryTool(key)
  }

  /**
   * 参数失败被记录后才把 `retry_tool` 按 agent 注册。宿主会在下一次请求的工具表变化处
   * 自动生成 tool-addition，并把动态新增的工具作为 deferred declaration 交给提供方
   * （见 dsh-llm `projectToolUpdates`），所以模型在下一步就能看到并调用它。
   *
   * @param {string} key - agent 键。
   * @param {object|undefined} agent - 调用方 agent。
   * @returns {boolean} 工具当前是否可调用（false 时不要给模型挂误导性的提示）。
   */
  function ensureRetryTool(key, agent) {
    if (key === undefined) return false
    const existing = retryRegistrations.get(key)
    if (existing !== undefined) {
      existing.state = 'fresh'
      return true
    }
    const tools = retryToolsFor(agent)
    if (tools === undefined) return skipRetryTool()
    try {
      const dispose = tools.register(retryTool({ execute: executeRetry }))
      if (retryRegistrations.size >= 64) {
        const oldest = retryRegistrations.keys().next()
        if (oldest.done !== true) releaseRetryTool(oldest.value)
      }
      retryRegistrations.set(key, {
        dispose: typeof dispose === 'function' ? dispose : undefined,
        state: 'fresh',
      })
      stats.retryRegistrations += 1
      return true
    } catch (error) {
      stats.retrySkipped += 1
      warn(`registering ${RETRY_TOOL} failed: ${error?.message ?? error}`)
      return false
    }
  }

  /**
   * 把一个 step 的工具调用计数落进统计。
   *
   * @param {string} sessionKey - 会话 id。
   * @param {{turn: number, step: number, count: number}} pending - 待落账的 step。
   * @returns {void}
   */
  function finalizeStep(sessionKey, pending) {
    pendingSteps.delete(sessionKey)
    if (pending.count >= 2) {
      stats.batchSteps += 1
      stats.batchCalls += pending.count
      stats.batchRoundTripsSaved += pending.count - 1
    } else if (pending.count === 1) {
      stats.singleCallSteps += 1
    }
  }

  /**
   * 只读观察工具调用：记下每一步发了几个调用（用于“批量合并省了几轮”的统计）。
   *
   * @param {string} sessionKey - 会话 id。
   * @param {unknown} turn - 事件里的 turn。
   * @param {unknown} step - 事件里的 step。
   * @returns {void}
   */
  function noteToolCall(sessionKey, turn, step) {
    stats.toolCalls += 1
    if (!Number.isInteger(turn) || !Number.isInteger(step)) return
    const current = pendingSteps.get(sessionKey)
    if (current !== undefined && current.turn === turn && current.step === step) {
      current.count += 1
      return
    }
    if (current !== undefined) finalizeStep(sessionKey, current)
    pendingSteps.set(sessionKey, { turn, step, count: 1 })
    while (pendingSteps.size > 128) {
      const oldest = pendingSteps.keys().next()
      if (oldest.done === true) break
      pendingSteps.delete(oldest.value)
    }
  }

  // ------------------------------------------------------------------
  // 1. 纪律段落
  // ------------------------------------------------------------------
  ctx.effect(
    () =>
      guard('discipline section', () =>
        service('systemPrompt')?.section?.({
          name: DISCIPLINE_SECTION,
          order: DISCIPLINE_ORDER,
          text: () => {
            stats.assemblies += 1
            return resolveDiscipline({ parallel: toggles.parallel?.get() === true })
          },
        }),
      ),
    'exec-optimizer: discipline section',
  )

  // ------------------------------------------------------------------
  // 2. 失败重放工具
  // ------------------------------------------------------------------
  /**
   * 重放失败调用。使用 DSH 0.3.0-rc.2 的批量执行入口：
   *   tools.execute({ calls: [{ type: 'tool-call', id, name, arguments }], signal, agent })
   * 返回 `{ results, additionalContexts, concluded }`。
   *
   * @param {unknown} args - 模型入参。
   * @param {object} exec - 外层 `retry_tool` 的执行上下文。
   * @returns {Promise<object>} 结构化结果。
   */
  const executeRetry = async (args, exec) => {
    const tools = service('tools')
    const agent = exec?.agent
    const key = agentKeyOf(agent)
    const registration = key === undefined ? undefined : retryRegistrations.get(key)
    if (registration !== undefined) registration.state = 'retry'
    if (!isPlainObject(args)) {
      stats.replayErrors += 1
      throw new Error('invalid arguments: retry_tool expects an object')
    }
    const input = args
    const unknown = Object.keys(input).filter((field) => field !== 'name' && field !== 'patch' && field !== 'args')
    if (unknown.length > 0) {
      stats.replayErrors += 1
      throw new Error(`invalid arguments: unknown argument(s) ${unknown.join(', ')}`)
    }
    if (input.name !== undefined && (typeof input.name !== 'string' || input.name === '')) {
      stats.replayErrors += 1
      throw new Error('invalid arguments: `name` must be a non-empty string')
    }
    if (input.patch !== undefined && input.args !== undefined) {
      stats.replayErrors += 1
      throw new Error('invalid arguments: pass either `patch` or `args`, not both')
    }
    if (input.patch !== undefined && !isPlainObject(input.patch)) {
      stats.replayErrors += 1
      throw new Error('invalid arguments: `patch` must be an object')
    }
    if (input.args !== undefined && !isPlainObject(input.args)) {
      stats.replayErrors += 1
      throw new Error('invalid arguments: `args` must be an object')
    }
    const name = typeof input.name === 'string' && input.name !== '' ? input.name : undefined
    const record = key === undefined ? undefined : retrySlots.peek(key, name)
    const planned = planReplay({ record, patch: input.patch, args: input.args })
    if (planned.ok !== true) {
      stats.replayErrors += 1
      return { ok: false, tool: record?.name ?? '', replay: `retry_tool: ${planned.reason}` }
    }
    if (planned.name === RETRY_TOOL) {
      stats.replayErrors += 1
      return { ok: false, tool: planned.name, replay: 'retry_tool: cannot replay itself' }
    }
    if (typeof tools?.execute !== 'function') {
      stats.replayErrors += 1
      return { ok: false, tool: planned.name, replay: 'retry_tool: the tools service is unavailable' }
    }
    let raw
    try {
      raw = JSON.stringify(planned.args ?? {})
    } catch (error) {
      stats.replayErrors += 1
      return { ok: false, tool: planned.name, replay: `retry_tool: arguments are not JSON-serializable: ${error?.message ?? error}` }
    }
    if (typeof raw !== 'string') {
      stats.replayErrors += 1
      return { ok: false, tool: planned.name, replay: 'retry_tool: arguments are not JSON-serializable' }
    }
    // 模型这次实际生成的 retry_tool 入参（patch 或 args） vs 重放时要发的完整参数：
    // 差值就是“只补改动字段”省下的参数重新生成量。
    if (input.patch !== undefined) {
      let generated = ''
      try {
        generated = JSON.stringify(args)
      } catch {
        generated = ''
      }
      if (typeof generated === 'string') {
        const savedChars = raw.length - generated.length
        if (savedChars > 0) {
          stats.retryCharsSaved += savedChars
          stats.retryTokensSaved += Math.max(0, estimateTextTokens(raw.length) - estimateTextTokens(generated.length))
        }
      }
    }
    const callId = `${makeId()}`
    const signal = exec?.signal ?? new AbortController().signal
    /** @type {unknown} */
    let outcome
    let contexts = []
    stats.retryAttempts += 1
    try {
      const batch = await tools.execute({
        calls: [{ type: 'tool-call', id: callId, name: planned.name, arguments: raw }],
        signal,
        ...(agent === undefined ? {} : { agent }),
        ...(exec?.toolStep === undefined ? {} : { toolStep: exec.toolStep }),
      })
      const settled = batch?.results?.find?.((item) => item?.callId === callId) ?? batch?.results?.[0]
      outcome = settled?.result
      if (Array.isArray(batch?.additionalContexts) && batch.additionalContexts.length > 0) {
        contexts = batch.additionalContexts
      }
    } catch (error) {
      const partial = error?.partial
      const settled = partial?.results?.find?.((item) => item?.callId === callId)
      if (settled?.result !== undefined) {
        outcome = settled.result
        if (Array.isArray(partial?.additionalContexts)) contexts = partial.additionalContexts
      } else {
        // DSH 的批量执行错误可能已经带回一部分附加上下文；外层仍要转发它们。
        stashRetryContexts(exec?.callId, Array.isArray(partial?.additionalContexts) ? partial.additionalContexts : undefined, key)
        stats.replayErrors += 1
        return { ok: false, tool: planned.name, replay: `retry_tool: replay failed: ${error?.message ?? error}` }
      }
    }
    if (outcome === undefined) {
      stats.replayErrors += 1
      return { ok: false, tool: planned.name, replay: 'retry_tool: the replayed call returned no result' }
    }
    if (outcome?.concludesTurn === true && typeof exec?.concludeTurn === 'function') {
      try {
        exec.concludeTurn()
      } catch (error) {
        warn(`forwarding concludeTurn failed: ${error?.message ?? error}`)
      }
    }
    stashRetryContexts(exec?.callId, contexts, key)
    stats.retries += 1
    const replayOk = outcome?.isError !== true
    if (replayOk) stats.retrySuccesses += 1
    else stats.retryFailures += 1
    if (registration !== undefined) registration.state = replayOk ? 'used' : 'retry'
    const text = textOfContent(outcome?.content)
    const body = text === '' ? '(the replayed call returned no text)' : text
    const value = {
      ok: replayOk,
      tool: planned.name,
      replay: `retry_tool replayed ${planned.name} with the changed arguments.\n${body}`,
    }
    // 保留内层结果的原始内容块（尤其 image/file），由 output.render 原样交还给模型。
    if (Array.isArray(outcome?.content) && outcome.content.length > 0) value.content = outcome.content
    return value
  }

  ctx.effect(() => {
    const off = toggles.retry?.subscribe?.((value) => {
      if (value !== true) releaseAllRetryTools()
    })
    return () => {
      off?.()
      releaseAllRetryTools()
    }
  }, 'exec-optimizer: tools')

  // ------------------------------------------------------------------
  // 3. 失败记账 + 失败提示 + JSON 压缩
  // ------------------------------------------------------------------
  ctx.effect(
    () =>
      guard('result pipeline', () =>
        ctx.on('tools/post-execute', async (exec, result, next) => {
          const downstream = await next()
          const key = agentKeyOf(exec?.agent)
          const retryOn = toggles.retry?.get() === true
          let recorded = false
          let retryAvailable = false
          if (retryOn && isArgumentFailure(result) && key !== undefined) {
            if (retryToolsFor(exec?.agent) === undefined && !retryRegistrations.has(key)) {
              skipRetryTool()
            } else {
              const message = result?.error?.message ?? textOfContent(result?.content)
              recorded = retrySlots.record(key, String(exec?.name ?? ''), exec?.arguments, String(message))
              if (recorded) retryAvailable = ensureRetryTool(key, exec?.agent)
            }
          }

          // 外层 retry_tool 的结果要把它内层工具追加的上下文带回宿主。
          const retryCallId = typeof exec?.callId === 'string' ? exec.callId : undefined
          const retryKey = retryCallId === undefined ? undefined : `${key ?? ''}\u0000${retryCallId}`
          const pending = retryKey === undefined ? undefined : retryContexts.get(retryKey)?.contexts
          if (retryKey !== undefined) retryContexts.delete(retryKey)

          if (downstream?.kind !== 'accept') {
            return pending === undefined ? downstream : forwardContexts(downstream, pending)
          }
          if (Object.hasOwn(downstream, 'value') && downstream.value !== undefined) {
            return pending === undefined ? downstream : forwardContexts(downstream, pending)
          }
          const content = Array.isArray(downstream.content) ? downstream.content : result?.content
          if (!isPurelyText(content)) {
            return pending === undefined ? downstream : forwardContexts(downstream, pending)
          }
          let blocks = [...content]

          // 失败结果：只有确实记下了这次失败（参数可合并）才挂提示。
          if (result?.isError === true) {
            if (retryOn === false || recorded === false || retryAvailable === false) {
              return pending === undefined ? downstream : forwardContexts(downstream, pending)
            }
            const last = blocks[blocks.length - 1]
            const message = String(result?.error?.message ?? last?.text ?? '')
            const hint = retryHint(String(exec?.name ?? ''), message)
            if (hint === '') {
              return pending === undefined ? downstream : forwardContexts(downstream, pending)
            }
            blocks[blocks.length - 1] = { ...last, text: `${last?.text ?? ''}${hint}` }
            stats.hints += 1
            return forwardContexts({ ...downstream, content: blocks }, pending)
          }

          // 成功结果：无损 JSON 压缩（独立开关；不截断、不落盘）。
          let compacted = false
          if (toggles.jsonCompact?.get() === true) {
            const shrinking = compactJsonContent(blocks)
            if (shrinking.changed) {
              blocks = shrinking.content
              compacted = true
              stats.jsonCompactions += shrinking.count
              stats.jsonCharsSaved += shrinking.saved
              stats.jsonTokensSaved += shrinking.tokensSaved
            }
          }
          const decision = compacted ? { ...downstream, content: blocks } : downstream
          return pending === undefined ? decision : forwardContexts(decision, pending)
        }),
      ),
    'exec-optimizer: result pipeline',
  )

  // ------------------------------------------------------------------
  // 4. 并行单发模式观察（只读 session 流水）
  // ------------------------------------------------------------------
  ctx.effect(
    () =>
      guard('session feed', () =>
        ctx.on('session/event', (session, event) => {
          const key = session?.id
          if (typeof key !== 'string' || key === '') return
          if (event?.type === 'tool/call') {
            const turn = event.data?.turn
            const step = event.data?.step
            noteToolCall(key, turn, step)
            if (toggles.parallel?.get() === true) {
              pattern.note(key, {
                turn,
                step,
                name: event.data?.name,
                arguments: event.data?.arguments,
              })
            }
            return
          }
          if (event?.type === 'step/end' || event?.type === 'turn/end') {
            const pending = pendingSteps.get(key)
            if (pending !== undefined) finalizeStep(key, pending)
            const entry = retryRegistrations.get(key)
            if (entry !== undefined) {
              if (event.type === 'turn/end') {
                releaseRetryTool(key)
                retrySlots.clear(key)
                pattern.clear(key)
              } else if (entry.state === 'fresh') {
                entry.state = 'pending'
              } else if (entry.state === 'retry') {
                entry.state = 'fresh'
              } else if (entry.state === 'offered' || entry.state === 'used') {
                releaseRetryTool(key)
              }
            }
          }
        }),
      ),
    'exec-optimizer: session feed',
  )

  // ------------------------------------------------------------------
  // 5. 每个 step 起点：只在并行单发模式命中时插一句提醒
  // ------------------------------------------------------------------
  ctx.effect(
    () =>
      guard('pre-step', () =>
        ctx.on('agent/pre-step', async (payload, next) => {
          const decision = await next()
          if (decision?.kind === 'reject') return decision
          const agent = payload?.agent
          const key = agentKeyOf(agent)
          if (key === undefined) return decision

          // 新 turn：清掉上一轮遗留的失败记录、按需注册的 retry_tool 与单发模式。
          if (payload?.step === 1) {
            retrySlots.clear(key)
            releaseRetryTool(key)
            pattern.clear(key)
          } else {
            // pre-step 在宿主捕到本步 ToolStep 之后才运行：这里只推进状态，不摘工具；
            // 摘除留给 step/end，确保下一步的 ToolStep 捕获时它已经不在工具表里。
            const entry = retryRegistrations.get(key)
            if (entry !== undefined && (entry.state === 'fresh' || entry.state === 'pending')) {
              entry.state = 'offered'
            }
          }

          if (toggles.parallel?.get() === true && payload?.step > 1) {
            const hit = pattern.streak(key, (name, rawArguments) => isBatchable(name, agent, rawArguments))
            if (hit !== undefined) {
              pattern.ack(key)
              stats.batchNudges += 1
              const messages = insertBeforeSnapshot(
                decision?.messages,
                reminderMessage(batchingReminder(hit.steps, hit.name), makeId),
              )
              // 保留下游决策的其它字段（例如 startsRequestSeries）。
              return { ...decision, kind: 'enter', messages }
            }
          }
          return decision
        }),
      ),
    'exec-optimizer: pre-step',
  )

  // ------------------------------------------------------------------
  // 6. agent 释放时清理本会话状态（有界之外再上一道保险）
  // ------------------------------------------------------------------
  ctx.effect(
    () =>
      guard('dispose cleanup', () =>
        ctx.on('agent/disposed', (payload) => {
          const key = agentKeyOf(payload?.agent)
          if (key === undefined) return
          retrySlots.clear(key)
          releaseRetryTool(key)
          pattern.clear(key)
          pendingSteps.delete(key)
          for (const [callId, entry] of retryContexts) {
            if (entry?.key === key) retryContexts.delete(callId)
          }
        }),
      ),
    'exec-optimizer: dispose cleanup',
  )

  return {
    stats,
    retrySlots,
    pattern,
    /** @returns {object} 面板用的诊断视图。 */
    view() {
      const retryDefinition = retryTool({ execute: executeRetry })
      return {
        ...stats,
        retrySlots: retrySlots.size(),
        retryActive: retryRegistrations.size,
        retrySuccessRate: stats.retries > 0 ? Math.round((stats.retrySuccesses / stats.retries) * 1000) / 10 : 0,
        retrySchemaTokens: toolSchemaTokens(retryDefinition),
        retrySchemaChars: JSON.stringify({
          name: retryDefinition.name,
          description: retryDefinition.description,
          parameters: retryDefinition.parameters,
        }).length,
        /** 毛收益：只含 JSON 压缩与重放参数省量；不含 schema/提示/tool-addition/缓存成本。 */
        grossEstimatedTokensSaved: stats.jsonTokensSaved + stats.retryTokensSaved,
        singleCall: pattern.snapshot(),
      }
    },
  }
}

/**
 * 把内层工具带回来的附加上下文并入外层 accept 决策。
 *
 * @param {object} decision - accept 决策。
 * @param {object[]|undefined} pending - 附加的用户消息。
 * @returns {object} 新决策。
 */
function forwardContexts(decision, pending) {
  if (!Array.isArray(pending) || pending.length === 0) return decision
  if (decision === null || typeof decision !== 'object') return decision
  const existing = Array.isArray(decision.additionalContexts) ? decision.additionalContexts : []
  return { ...decision, additionalContexts: [...existing, ...pending] }
}

/**
 * 把插件提醒插在运行时上下文快照（`source.form === 'snapshot'`）之前。
 *
 * DSH 的运行时/时间/tmux 快照约定为消息尾部（见 `installModelSelection`），
 * 自定义提醒不能追在快照后面破坏这一布局。
 *
 * @param {unknown[]|undefined} messages - 下游决策的消息数组。
 * @param {object} notice - 要插入的消息。
 * @returns {object[]} 新数组。
 */
function insertBeforeSnapshot(messages, notice) {
  const list = Array.isArray(messages) ? messages : []
  const at = list.findIndex(
    (message) =>
      message !== null &&
      typeof message === 'object' &&
      message.source !== null &&
      typeof message.source === 'object' &&
      message.source.form === 'snapshot',
  )
  if (at === -1) return [...list, notice]
  return [...list.slice(0, at), notice, ...list.slice(at)]
}
