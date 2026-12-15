/**
 * 一个最小的 Cordis 形状假宿主：只模拟本插件用到的那几个公开契约。
 *
 * 它不依赖任何外部包，测试只验证插件自己的装配逻辑；真正对 DSH 0.3.0-rc.2 的
 * 契约核对在 tools/contract-check.mjs 里（见 README）。
 */

/**
 * 建一个假宿主。
 *
 * @param {object} [options] - `{ webServer }`；webServer=false 时不提供 webServer 服务。
 * @returns {object} 宿主。
 */
export function createHost(options = {}) {
  const sections = []
  const routes = []
  const warnings = []
  const handlers = new Map()
  /** @type {Map<string, object>} */
  const registered = new Map()
  /** @type {Map<string, object>} */
  const extraTools = new Map()
  /** @type {Array<() => void>} */
  const cleanups = []

  const services = {}
  const ctx = {
    logger: { warn: (message) => warnings.push(String(message)), info: () => {} },
    get(name) {
      return services[name]
    },
    effect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
      return cleanup
    },
    on(name, handler) {
      const list = handlers.get(name) ?? []
      list.push(handler)
      handlers.set(name, list)
      return () => {
        const current = handlers.get(name) ?? []
        const index = current.indexOf(handler)
        if (index >= 0) current.splice(index, 1)
      }
    },
    inject(deps, callback) {
      if (!deps.every((dep) => services[dep] !== undefined)) return
      const child = {
        ...ctx,
        get(name) {
          return services[name]
        },
      }
      callback(child)
    },
  }

  services.systemPrompt = {
    section(definition) {
      sections.push(definition)
      return () => {
        const index = sections.indexOf(definition)
        if (index >= 0) sections.splice(index, 1)
      }
    },
  }

  const tools = {
    register(definition) {
      if (registered.has(definition.name)) throw new Error(`duplicate tool ${definition.name}`)
      registered.set(definition.name, definition)
      return () => registered.delete(definition.name)
    },
    get(name) {
      return registered.get(name) ?? extraTools.get(name)
    },
    async execute() {
      throw new Error('tools.execute is not stubbed in this test')
    },
  }
  services.tools = tools

  if (options.webServer !== false) {
    services.webServer = {
      register(route) {
        routes.push(route)
        return () => {
          const index = routes.indexOf(route)
          if (index >= 0) routes.splice(index, 1)
        }
      },
    }
  }

  /**
   * 运行一次 waterfall。监听器按登记顺序从外到内，`next()` 调用下一个，最后落到
   * `fallback`（可以是函数）。
   *
   * @param {string} name - 事件名。
   * @param {unknown[]} args - 事件参数（不含 next）。
   * @param {Function|unknown} fallback - 最内层结果。
   * @returns {Promise<unknown>} 结果。
   */
  async function waterfall(name, args, fallback) {
    const list = handlers.get(name) ?? []
    let index = -1
    const dispatch = (position) => {
      if (position <= index) throw new Error('next() called twice')
      index = position
      if (position >= list.length) {
        return Promise.resolve(typeof fallback === 'function' ? fallback() : fallback)
      }
      return Promise.resolve(list[position](...args, () => dispatch(position + 1)))
    }
    return dispatch(0)
  }

  /**
   * 触发非 waterfall 事件的所有监听器。
   *
   * @param {string} name - 事件名。
   * @param {unknown[]} args - 参数。
   * @returns {void}
   */
  function emit(name, args) {
    for (const handler of handlers.get(name) ?? []) handler(...args)
  }

  return {
    ctx,
    sections,
    routes,
    warnings,
    handlers,
    tools,
    extraTools,
    registered,
    services,
    waterfall,
    emit,
    /** 模拟宿主卸载插件：倒序执行 Cordis effect 清理。 */
    dispose() {
      for (const cleanup of cleanups.splice(0).reverse()) {
        try {
          cleanup()
        } catch {
          // 清理失败在测试里不掩盖前面的断言。
        }
      }
    },
    addHandler(name, handler) {
      return ctx.on(name, handler)
    },
  }
}

/** 造一个带会话 id 的 agent。 */
export function makeAgent(id = 'sess-test') {
  return { id, session: { id } }
}
