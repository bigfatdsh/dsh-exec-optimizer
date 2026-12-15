/**
 * 纯逻辑：与宿主 dsh-token-meter 同口径的 token 估算与工具 schema 成本。
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { BLOCK_OVERHEAD, CHARS_PER_TOKEN, estimateTextTokens, projectToolSchema, toolSchemaChars, toolSchemaTokens } from '../lib/metrics.js'

test('token 估算与宿主同口径：ceil(chars/4)，非正数按 0', () => {
  assert.equal(CHARS_PER_TOKEN, 4)
  assert.equal(estimateTextTokens(0), 0)
  assert.equal(estimateTextTokens(-5), 0)
  assert.equal(estimateTextTokens(1), 1)
  assert.equal(estimateTextTokens(4), 1)
  assert.equal(estimateTextTokens(5), 2)
})

test('工具 schema 只取模型看到的三个字段，token 口径带块开销', () => {
  const definition = {
    name: 'demo',
    description: 'demo tool',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: { type: 'string' }, render: () => [] },
    execute: async () => 'x',
  }
  assert.deepEqual(projectToolSchema(definition), {
    name: 'demo',
    description: 'demo tool',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
  })
  assert.equal(toolSchemaChars(definition), JSON.stringify(projectToolSchema(definition)).length)
  assert.equal(toolSchemaTokens(definition), Math.ceil(JSON.stringify([projectToolSchema(definition)]).length / 4) + BLOCK_OVERHEAD)
})
