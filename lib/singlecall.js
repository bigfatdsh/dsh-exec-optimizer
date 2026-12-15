/**
 * 并行纠偏：认出"连着几步都只发一个本来可以并行的调用"，好在下一步插一句提醒。
 *
 * ## 为什么需要这个
 *
 * 系统提示词里已经写了"独立调用要合并"，但那是**常驻的抽象原则**，模型在长会话里
 * 会漂。真正有用的是**它刚刚这么干了**的时候当面说一句——那一条只在检测到模式时才
 * 出现；提醒消息会进入会话历史并在后续请求重发，留存成本见 tools/bench.mjs。
 *
 * ## 判定口径（窄到不会误伤）
 *
 *   1. 只看**同一个 turn** 内相邻的 step；
 *   2. 每个 step 恰好**一个**工具调用；
 *   3. 用这一步记录的原始参数调用那个工具的 `isConcurrencySafe(args)`，**返回 true**
 *      才算；参数解析不了或超过记录上限时按不可并行处理；
 *   4. 连着 3 步才触发；一个 turn 最多提醒一次。
 *
 * ## 内存纪律
 *
 * 每个会话只留最近 4 个 step，每个 step 最多 4 个工具名与对应参数；会话数有上限，超了丢最旧的。
 * 参数只保留不超过 MAX_KEPT_ARGS 的字符串，其它只存数字/名字。
 *
 * @module dsh-exec-optimizer/singlecall
 */

/** 连着几步单发就提醒。 */
export const STREAK_TRIGGER = 3

/** 每个会话留几个 step 的记录。 */
export const KEPT_STEPS = 4

/** 每个 step 最多记几个工具名（只用来判断"是不是恰好一个"）。 */
export const KEPT_NAMES = 4

/** 同时跟踪多少个会话。 */
export const TRACKED_SESSIONS = 64

/** 单步单发时保存的原始参数字符串上限；超过就不把它当作可验证的参数。 */
export const MAX_KEPT_ARGS = 4096

/**
 * 单发模式记账。
 */
export class CallPattern {
  /**
   * @param {object} [options] - `{ maxSessions, trigger }`。
   */
  constructor(options = {}) {
    /** @type {number} */
    this.maxSessions = Number.isInteger(options.maxSessions) && options.maxSessions > 0 ? options.maxSessions : TRACKED_SESSIONS
    /** @type {number} */
    this.trigger = Number.isInteger(options.trigger) && options.trigger > 0 ? options.trigger : STREAK_TRIGGER
    /** @type {Map<string, {turn: number, steps: Array<{step: number, names: string[], args: Array<string|undefined>}>, nudgedTurn: number}>} */
    this.sessions = new Map()
    /** @type {number} */
    this.nudges = 0
  }

  /**
   * @param {string} sessionKey - 会话 id。
   * @returns {object} 该会话的状态（不存在就建）。
   */
  #state(sessionKey) {
    const found = this.sessions.get(sessionKey)
    if (found !== undefined) {
      this.sessions.delete(sessionKey)
      this.sessions.set(sessionKey, found)
      return found
    }
    const fresh = { turn: -1, steps: [], nudgedTurn: -1 }
    this.sessions.set(sessionKey, fresh)
    while (this.sessions.size > this.maxSessions) {
      const oldest = this.sessions.keys().next()
      if (oldest.done === true) break
      this.sessions.delete(oldest.value)
    }
    return fresh
  }

  /**
   * 记一次工具调用。
   *
   * @param {string} sessionKey - 会话 id。
   * @param {object} input - `{ turn, step, name, arguments? }`（arguments 是原始 JSON 文本）。
   * @returns {void}
   */
  note(sessionKey, input) {
    const turn = Number(input?.turn)
    const step = Number(input?.step)
    const name = typeof input?.name === 'string' ? input.name : ''
    if (typeof sessionKey !== 'string' || sessionKey === '') return
    if (!Number.isInteger(turn) || !Number.isInteger(step) || name === '') return
    const state = this.#state(sessionKey)
    if (state.turn !== turn) {
      state.turn = turn
      state.steps = []
    }
    let entry = state.steps.find((item) => item.step === step)
    if (entry === undefined) {
      entry = { step, names: [], args: [] }
      state.steps.push(entry)
      while (state.steps.length > KEPT_STEPS) state.steps.shift()
    }
    if (entry.names.length < KEPT_NAMES) {
      entry.names.push(name)
      entry.args.push(
        typeof input?.arguments === 'string' && input.arguments.length <= MAX_KEPT_ARGS
          ? input.arguments
          : undefined,
      )
    }
  }

  /**
   * 看现在是不是"连着几步单发"。
   *
   * @param {string} sessionKey - 会话 id。
   * @param {(name: string, args: string|undefined) => boolean} isBatchable - 以这一步的原始参数判断
   *   这个工具此刻是否确实可并行（必须调用宿主的 isConcurrencySafe(args) 得到 true）。
   * @returns {{steps: number, name: string}|undefined} 命中时给出连了几步、是哪个工具。
   */
  streak(sessionKey, isBatchable) {
    const state = this.sessions.get(sessionKey)
    if (state === undefined || typeof isBatchable !== 'function') return undefined
    if (state.nudgedTurn === state.turn) return undefined
    let count = 0
    let name = ''
    for (let index = state.steps.length - 1; index >= 0; index -= 1) {
      const entry = state.steps[index]
      if (entry.names.length !== 1) break
      if (isBatchable(entry.names[0], entry.args?.[0]) !== true) break
      count += 1
      name = entry.names[0]
    }
    if (count < this.trigger) return undefined
    return { steps: count, name }
  }

  /**
   * 记下"这一轮已经提醒过"，同一条连击不再重复插话。
   *
   * @param {string} sessionKey - 会话 id。
   * @returns {void}
   */
  ack(sessionKey) {
    const state = this.sessions.get(sessionKey)
    if (state === undefined) return
    state.nudgedTurn = state.turn
    state.steps = []
    this.nudges += 1
  }

  /**
   * 丢掉一个会话（新用户输入或会话结束）。
   *
   * @param {string} sessionKey - 会话 id。
   * @returns {void}
   */
  clear(sessionKey) {
    this.sessions.delete(sessionKey)
  }

  /** @returns {{sessions: number, nudges: number}} 诊断快照。 */
  snapshot() {
    return { sessions: this.sessions.size, nudges: this.nudges }
  }
}
