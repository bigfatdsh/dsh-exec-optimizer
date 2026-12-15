/**
 * 交给模型的几段纪律文字（都进系统提示词，所以每一句都要挣回自己）。
 *
 * ## 为什么并行纪律不需要"批量工具"
 *
 * 宿主的循环本来就支持一条助手消息里的多个工具调用：`executeToolCalls` 会把同一
 * 组里声明了 `isConcurrencySafe` 的调用并发跑（上限 10），结果按模型顺序落库。
 * 缺的不是机制，是**让模型这么做**。所以这里只加文字，不加工具——加一个工具等于
 * 每一轮请求都多背一份 schema，反而更贵。
 *
 * 段落只在对应开关打开时出现；开关不变时逐字节稳定，不产生额外缓存失效。
 *
 * 失败重放不再有常驻说明段：`retry_tool` 只在参数失败后按需注册，工具 schema
 * 本身（description 与参数说明）在需要它的那一步才进入上下文，失败结果末尾还
 * 有一行很短的字段提示。少一段常驻文字，就少一份每轮都付的成本。
 *
 * @module dsh-exec-optimizer/sections
 */

/**
 * 并行纪律：独立调用合并成一条消息。
 *
 * 措辞刻意用"必须"和具体例子：模型对抽象原则的执行率远低于对例子的执行率。
 */
export const PARALLEL_SECTION = [
  '## Tool batching (mandatory)',
  '',
  'Independent tool calls MUST share one assistant message. Before calling, list what you need;',
  'whenever two or more calls do not depend on each other, emit them together in the same message.',
  'Typical batches: several reads, a read plus a grep plus a glob for one question, several',
  'independent greps, several unrelated shell probes.',
  'Eligible calls in one message run concurrently and their results come back in order, so',
  'batching them saves a full round trip each time.',
  'Serialize only when a later argument is literally derived from an earlier result.',
].join('\n')

/**
 * 并行纠偏：模型连着几步都只发一个**本来可以并行**的调用时，插一条提醒。
 *
 * 这段文字只在真的检测到模式之后才出现，不进常驻系统提示词；但它会作为普通 user
 * 消息保存在会话历史中，后续请求会继续重发（留存成本见 tools/bench.mjs 说明）。
 *
 * @param {number} steps - 连着几步都是一个调用。
 * @param {string} toolName - 那个工具的名字。
 * @returns {string} 提醒正文。
 */
export function batchingReminder(steps, toolName) {
  return [
    `[exec-optimizer] ${steps} steps in a row each made exactly one \`${toolName}\` call.`,
    'Independent calls like these belong in ONE assistant message — they run concurrently and the',
    'results come back in order, so batching them saves a full round trip each time.',
    'List everything you still need, then emit those calls together.',
  ].join(' ')
}

/**
 * 把启用的段落拼起来；关掉时返回空串，**不占任何 token**。
 *
 * @param {object} flags - `{ parallel }`。
 * @returns {string} 要追加到系统提示词末尾的文本。
 */
export function resolveDiscipline(flags) {
  return flags?.parallel === true ? PARALLEL_SECTION : ''
}
