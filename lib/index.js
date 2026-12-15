/**
 * dsh-exec-optimizer —— 执行优化（宿主半边）。
 *
 * 2.1.x 保留三条在 DSH 0.3.0-rc.2 上核过契约的优化（没有一处包住模型调用）：
 *
 * | 开关 | 挂的钩子 | 省什么 |
 * |---|---|---|
 * | 并行工具调用 | `systemPrompt.section` + `agent/pre-step` | 每合并一次省掉一整轮请求 |
 * | 失败重放 | `tools/post-execute` + agent 作用域 `tools.register` | 参数重发 → 只发改动字段；工具按需懒注册 |
 * | JSON 压缩 | `tools/post-execute` | 去掉整块 JSON 字符串外的空白 |
 *
 * 工具结果截断由 `dsh-tool-token-optimizer` 单独负责；通用按需加载（隐藏其它插件
 * 工具的 schema）、提前压缩、复读抑制已因当前宿主契约不可用/不安全而在 2.0.0 删除，
 * 2.1.x 只把本插件自己的 `retry_tool` 做成失败后按 agent 懒注册。具体实现在
 * `optimize.js`；这里只做三件事：**读配置、管开关、开端点**（GET 同时带出运行统计）。
 *
 * ## 与 dsh-optimizer 的关系
 *
 * 完全独立：自己的包名、自己的状态文件、自己的端点、自己的面板图标。两个插件都装也
 * 互不干扰（各自 `inject` 自己的服务，各自记自己的开关，各写各的状态文件）。
 *
 * @module dsh-exec-optimizer
 */

import { randomUUID } from 'node:crypto'
import { join } from 'node:path'

import { installOptimizations } from './optimize.js'
import { Config, resolveConfig } from './schema.js'
import { ToggleState, pruneStore, resolveDshHome, statePath } from './state.js'
import { count, dshHome, loadStatsFile, profileTag, saveStatsFile } from './stats-store.js'

/** 插件名（cordis 运行时身份，也是 bundle 补丁里的名字）。 */
export const name = 'exec-optimizer'

export { Config }

/** 需要的服务：提示词面 + 工具注册表。浏览器开关的通路可选，用 `ctx.inject` 等它就绪。 */
export const inject = ['systemPrompt', 'tools']

/** 浏览器开关的端点路径。 */
export const ROUTE_PATH = '/dsh-exec-optimizer'

/**
 * 面板登记表：三个开关的名字与说明。
 *
 * **一处定义，两处使用**：端点把它发给面板，POST 处理器按它认领字段。加一个开关只需要
 * 在这里加一行、在 `installOptimizations` 里挂上对应逻辑——不会出现"面板点得动但不生效"。
 *
 * 三段文字各有各的位置，别混：
 *   * `label` —— 面板上的名字（4 个字，一眼看懂是干什么的）；
 *   * `hint` —— 名字下面那**一行**（≤ 14 个字，大白话，绝不许换行）；
 *   * `detail` —— 鼠标停上去才出现的原生 tooltip（可以把代价和边界说全）。
 *
 * 之前把 `detail` 的内容直接摆在面板里，开关一多就堆成一堵字墙、还把面板撑出屏幕——
 * 那是这个文件里最容易再犯的错。
 */
export const SWITCHES = [
  {
    field: 'parallel',
    label: { zh: '并行调用', en: 'Batch calls' },
    hint: { zh: '一次多发几个工具，少跑几轮', en: 'Several tools in one message' },
    detail: {
      zh: '互不依赖的工具调用合并进同一条消息。宿主本来就会并发跑同一组调用，缺的只是让模型这么做——每合并一次就省掉一整轮请求（也就是重发一遍全部上下文）。只加文字、不加工具。',
      en: 'Independent tool calls share one message. The runtime already runs a batch concurrently; this only makes the model emit batches, and each batch saves one full round trip.',
    },
  },
  {
    field: 'retry',
    label: { zh: '失败重试', en: 'Cheap retry' },
    hint: { zh: '只改错的字段，不重发全部参数', en: 'Resend only the bad fields' },
    detail: {
      zh: '参数写错时，只发 {"patch":{出错的字段:新值}} 就能重放，不必把原来那一大坨参数整个重新生成。失败结果后面会挂一行字段提示（仅下一步有效），retry_tool 只在失败记录后按 agent 作用域按需注册（平时不占 schema，下一步即可调用；非规范宿主缺 agent.ctx 时安全跳过、不全局注册），成功或换轮后自动摘掉。当前 turn 只记最近 3 次失败、参数 2048–4096 字符才记（太小不划算）。',
      en: 'After an argument error, replay with only the changed fields instead of re-emitting all of it. The failure carries a short field hint (valid for the next step only); retry_tool is registered on demand in the agent scope only after a recorded failure (no resident schema until then), and is removed after success or at the next turn. Non-standard hosts without agent.ctx degrade safely instead of registering globally. Each session keeps the last 3 failures; arguments must be 2–4 KB (smaller calls are not worth the schema + hint cost).',
    },
  },
  {
    field: 'jsonCompact',
    label: { zh: 'JSON压缩', en: 'Compact JSON' },
    hint: { zh: 'JSON 去空白，字段一个不少', en: 'Drop JSON whitespace, keep every field' },
    detail: {
      zh: '工具返回的整块 JSON 会去掉字符串之外的空白（缩进、换行、键后的空格），数值与字符串一个字节都不改，因此仍然是一份合法 JSON。只做无损压缩，不截断、不落盘。',
      en: 'Whole-JSON tool results lose whitespace outside strings; numbers and strings stay byte-identical. Lossless only: no truncation, no spill files.',
    },
  },

]

/**
 * 装配插件。
 *
 * @param {object} ctx - Cordis 上下文。
 * @param {unknown} rawConfig - 插件配置（已由 `Config` 校验并补默认值）。
 * @returns {object} 控制句柄（测试用；宿主忽略）。
 */
export function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig)

  /**
   * 解析一个宿主服务。
   *
   * **必须在每次使用时重新解析**：`inject` 只保证依赖在图里，不保证 `apply` 执行时
   * 提供者已经就位。兜底那一句必须包在 try 里——cordis 的属性访问在"这个键不在 inject
   * 里"时是**抛错**而不是返回 undefined，少装一个插件就会把整个插件打掉。
   *
   * @param {string} key - 服务名。
   * @returns {object|undefined} 服务对象。
   */
  const service = (key) => {
    const fromGet = typeof ctx.get === 'function' ? ctx.get(key) : undefined
    if (fromGet !== undefined) return fromGet
    try {
      return ctx[key]
    } catch {
      return undefined
    }
  }

  const warn = (message) => ctx?.logger?.warn?.(`exec-optimizer: ${message}`)

  /**
   * 跑一段可能失败的装配：失败只降级，不牵连整个插件。
   *
   * 实测教训：宿主对"同名提示词段落"是**抛错**而不是忽略，而这个抛错发生在装配期。
   *
   * @param {string} what - 出错时点名哪一段。
   * @param {() => unknown} run - 要跑的装配。
   * @returns {unknown} `run()` 的返回值；抛错时 undefined。
   */
  const guard = (what, run) => {
    try {
      return run()
    } catch (error) {
      warn(`${what} unavailable: ${error?.message ?? error}`)
      return undefined
    }
  }

  const file = config.persist === true
    ? (typeof config.file === 'string' && config.file !== '' ? config.file : statePath(resolveDshHome()))
    : undefined

  /**
   * 建一个开关。字段名就是面板登记表里的 `field`——"面板上点了什么"与"文件里存了什么"
   * 永远同名，排查时不用猜。
   *
   * @param {string} field - 状态文件字段名。
   * @param {boolean} initial - 首次装配的默认值。
   * @returns {ToggleState} 开关。
   */
  const makeToggle = (field, initial) =>
    new ToggleState({
      field,
      initial: initial === true,
      file,
      onError: (error) => warn(`${field} state write failed: ${error?.message ?? error}`),
    })

  /** 三个开关。字段名与 `SWITCHES` 一一对应（有测试钉住这件事）。 */
  const toggles = {
    parallel: makeToggle('parallel', config.parallelDefault),
    retry: makeToggle('retry', config.retryDefault),
    jsonCompact: makeToggle('jsonCompact', config.jsonCompactDefault),
  }

  /**
   * 开关快照，摊平成 `{ [field]: boolean }`。
   *
   * 从 `toggles` 现算而不是写死字段列表：加一个开关只需要加一行。
   *
   * @returns {Record<string, boolean>} 快照。
   */
  const toggleValues = () => {
    /** @type {Record<string, boolean>} */
    const out = {}
    for (const [field, toggle] of Object.entries(toggles)) out[field] = toggle.get() === true
    return out
  }

  // 状态文件里可能还留着旧版本遗留的开关字段。删一次，
  // 免得排查时看到一个不存在的开关、怀疑"是不是没生效"。
  if (file !== undefined && pruneStore(file, Object.keys(toggles), (error) => warn(`state prune failed: ${error?.message ?? error}`))) {
    warn('state file had keys for switches that no longer exist; they were removed')
  }

  if (config.log === true) {
    warn(`loaded with ${Object.entries(toggleValues()).map(([key, on]) => `${key}=${on}`).join(' ')}`)
  }

  /**
   * 三项优化的运行时部分。挂的全是公开契约的钩子，**没有一处包住模型调用**。
   *
   * 装配失败只降级：内部每个钩子都过 `guard`，单个钩子挂不上不影响其它钩子。
   */
  const optimize = guard('optimizations', () =>
    installOptimizations({
      ctx,
      config,
      service,
      guard,
      warn,
      toggles,
      makeId: () => randomUUID(),
    }),
  )
  /** 可选：把运行统计保存到 profile 状态文件，重启后继续累计。 */
  let flushStats
  if (config.persistStats === true && optimize !== undefined && typeof optimize.stats === 'object') {
    let profileContext
    try {
      profileContext = typeof ctx.get === 'function' ? ctx.get('profileContext') : undefined
    } catch {
      profileContext = undefined
    }
    const statsFile = join(dshHome(process.env, profileContext), `exec-optimizer-stats-${profileTag(process.env, profileContext)}.json`)
    const stored = loadStatsFile(statsFile)
    if (stored !== null && stored.version === 1 && stored.stats !== null && typeof stored.stats === 'object') {
      for (const key of Object.keys(optimize.stats)) {
        if (Object.hasOwn(stored.stats, key)) optimize.stats[key] = count(stored.stats[key])
      }
    } else if (stored !== null) {
      warn('ignored exec-optimizer stats file with unsupported version')
    }
    let lastPersistedPayload = JSON.stringify(optimize.stats)
    flushStats = () => {
      const encoded = JSON.stringify(optimize.stats)
      if (encoded === lastPersistedPayload) return true
      if (!saveStatsFile(statsFile, { version: 1, savedAt: Date.now(), stats: optimize.stats })) return false
      lastPersistedPayload = encoded
      return true
    }
    if (typeof ctx.effect === 'function') {
      ctx.effect(() => {
        const timer = setInterval(flushStats, 5000)
        if (typeof timer.unref === 'function') timer.unref()
        return () => {
          clearInterval(timer)
          flushStats()
        }
      }, 'exec-optimizer: stats persistence')
    }
  }

  // 浏览器开关端点是可选能力：等 webServer 就绪后才注册，不影响其它 profile/宿主。
  try {
    ctx.inject(['webServer'], (webCtx) => {
      const webServer = typeof webCtx.get === 'function' ? webCtx.get('webServer') : undefined
      if (webServer?.register === undefined) return
      webCtx.effect(
        () =>
          guard('endpoint', () =>
            webServer.register({
            kind: 'exact',
            path: ROUTE_PATH,
            /**
             * 开关协议（与面板的约定，刻意做得跟 dsh-optimizer 一样，好让面板代码可复用）：
             *   * `GET  <path>` → `{ "<field>": boolean, switches: [...], optimizations: {...} }`
             *   * `POST <path>` body `{ "<field>": boolean }` → 同样的快照
             *
             * @param {import('node:http').IncomingMessage} req - 请求。
             * @param {import('node:http').ServerResponse} res - 响应。
             * @returns {Promise<void>} 完成。
             */
            handler: async (req, res) => {
              if (req.method === 'GET' || req.method === 'HEAD') {
                sendJson(res, 200, {
                  ...toggleValues(),
                  switches: SWITCHES.map((item) => ({ ...item, endpoint: ROUTE_PATH })),
                  optimizations: optimize?.view?.() ?? null,
                })
                return
              }
              if (req.method !== 'POST') {
                sendJson(res, 405, { error: 'method-not-allowed' })
                return
              }
              const body = await readJsonBody(req)
              if (body === undefined) {
                sendJson(res, 400, { error: 'invalid-body' })
                return
              }
              const entries = Object.entries(body)
              if (entries.length !== 1) {
                sendJson(res, 400, { error: 'invalid-body' })
                return
              }
              const [field, value] = entries[0]
              const toggle = Object.hasOwn(toggles, field) ? toggles[field] : undefined
              if (toggle === undefined || typeof value !== 'boolean') {
                sendJson(res, 400, { error: 'invalid-body' })
                return
              }
              if (toggle.set(value) === false) {
                sendJson(res, 500, { error: 'persist-failed', ...toggleValues() })
                return
              }
              sendJson(res, 200, toggleValues())
            },
            }),
          ),
        'exec-optimizer: endpoint',
      )
    })
  } catch (error) {
    warn(`webServer unavailable, running without the UI panel: ${error?.message ?? error}`)
  }

  return { toggles, optimize, config, toggleValues, flushStats }
}

/**
 * 发一段 JSON。响应头固定 `no-store`：开关状态是易变的，缓存住只会让面板显示旧值。
 *
 * @param {import('node:http').ServerResponse} res - 响应。
 * @param {number} status - 状态码。
 * @param {unknown} payload - 载荷。
 * @returns {void}
 */
function sendJson(res, status, payload) {
  const text = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
  })
  res.end(text)
}

/**
 * 读一个 JSON 请求体。**有大小上限**：开关只有几个布尔值，超过 16KB 一律当坏请求，
 * 免得插件成为别人往里灌数据的入口。
 *
 * @param {import('node:http').IncomingMessage} req - 请求。
 * @returns {Promise<Record<string, unknown>|undefined>} 解析结果；非法时 undefined。
 */
async function readJsonBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 16384) return undefined
    chunks.push(chunk)
  }
  if (size === 0) return {}
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
    return parsed
  } catch {
    return undefined
  }
}
