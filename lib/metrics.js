/**
 * Token 估算与工具 schema 成本。
 *
 * 口径与宿主 `@deepseek-ai/dsh-token-meter` 一致（`CHARS_PER_TOKEN = 4`、
 * 每个内容块 `BLOCK_OVERHEAD = 4`），这样面板、benchmark 与宿主自己的上下文
 * 占用显示能对上，不会出现"插件说省了 100 token、宿主说只少了 60"的分裂。
 *
 * @module dsh-exec-optimizer/metrics
 */

/** 与宿主 dsh-token-meter 相同的字符/token 估算系数。 */
export const CHARS_PER_TOKEN = 4

/** 与宿主 dsh-token-meter 相同的内容块结构开销。 */
export const BLOCK_OVERHEAD = 4

/**
 * 文本字符数换算成估算 token。
 *
 * @param {number} chars - 字符数。
 * @returns {number} 估算 token；非正数按 0 处理。
 */
export function estimateTextTokens(chars) {
  if (typeof chars !== 'number' || !Number.isFinite(chars) || chars <= 0) return 0
  return Math.ceil(chars / CHARS_PER_TOKEN)
}

/**
 * 模型真正看到的工具声明（name/description/parameters），不含执行回调。
 *
 * @param {object} definition - 工具定义。
 * @returns {{name: string, description: string, parameters: Record<string, unknown>}} 声明。
 */
export function projectToolSchema(definition) {
  return {
    name: definition?.name,
    description: definition?.description,
    parameters: definition?.parameters,
  }
}

/**
 * 一个工具声明在 tools 头里的 JSON 字符数（近似增量）。
 *
 * @param {object} definition - 工具定义。
 * @returns {number} 字符数。
 */
export function toolSchemaChars(definition) {
  return JSON.stringify(projectToolSchema(definition)).length
}

/**
 * 一个工具声明的估算 token（宿主 `estimateToolsTokens` 口径）。
 *
 * @param {object} definition - 工具定义。
 * @returns {number} 估算 token。
 */
export function toolSchemaTokens(definition) {
  return Math.ceil(JSON.stringify([projectToolSchema(definition)]).length / CHARS_PER_TOKEN) + BLOCK_OVERHEAD
}
