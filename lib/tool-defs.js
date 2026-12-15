/**
 * 本插件注册的工具定义。
 *
 * ## 为什么是裸定义而不是 `defineTool`
 *
 * `defineTool` 来自 `@deepseek-ai/dsh-tools`，而插件是 `link:` 进 profile 的，真实路径
 * 下解析不到宿主的 `node_modules`（同机其它插件也都只用 node 内置模块）。宿主的
 * `tools.register()` 只要求 `{name, description, parameters, output:{schema, render}, execute}`，
 * `parameters` 是**原始 JSON Schema**，所以自己拼一个对象就够了，代价是入参校验要自己做。
 *
 * ## 常驻成本
 *
 * 每个注册的工具，每一轮请求都要付它的 schema。所以描述压到最短；而且它由
 * `optimize.js` 在**参数失败被记录之后**才按 agent 注册，平时完全不占 schema 成本。
 *
 * @module dsh-exec-optimizer/tool-defs
 */

/**
 * `retry_tool`：只发改动的字段，重放上一次失败的调用。
 *
 * @param {object} handlers - `{ execute(args, exec): Promise<object> }`。
 * @returns {object} 注册表可用的工具定义。
 */
export function retryTool(handlers) {
  return {
    name: 'retry_tool',
    // 描述会随 schema 在需要重放的那一步进入上下文：一句说清"干什么"，细节放进参数说明。
    // 输出 schema **不进**模型上下文（供应商只收 name/description/input_schema），
    // 所以那里可以写清楚，不用省。
    description: 'Replay the last failed tool call with only the changed arguments.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Failed tool to replay; default: latest.' },
        patch: {
          type: 'object',
          properties: {},
          additionalProperties: true,
          description: 'Fields to change; merged; `null` deletes a field.',
        },
        args: {
          type: 'object',
          properties: {},
          additionalProperties: true,
          description: 'Replacement arguments instead of `patch`.',
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean', description: 'Whether the tool itself reported success.' },
          tool: { type: 'string', description: 'The tool that was replayed.' },
          replay: { type: 'string', description: 'What the replayed call returned.' },
          content: { type: 'array', description: 'Original non-text/text content blocks returned by the replayed call.' },
        },
        required: ['ok', 'replay'],
        additionalProperties: false,
      },
      render: (_args, value) => {
        const blocks = Array.isArray(value?.content) ? value.content : undefined
        if (blocks === undefined || blocks.length === 0) {
          return [{ type: 'text', text: String(value?.replay ?? '') }]
        }
        const prefix = `retry_tool replayed ${String(value?.tool ?? 'tool')} with the changed arguments.\n`
        return [{ type: 'text', text: prefix }, ...blocks]
      },
    },
    isConcurrencySafe: () => false,
    execute: handlers.execute,
  }
}
