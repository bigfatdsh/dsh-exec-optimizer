/**
 * 纯逻辑：交给模型的几段文字。
 *
 * 这些文字常驻系统提示词，所以同时盯住两件事：说清了该说的，以及足够短。
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import {
  batchingReminder,
  PARALLEL_SECTION,
  resolveDiscipline,
} from '../lib/sections.js'
import * as sections from '../lib/sections.js'

test('并行纪律：说清"合并进一条消息"，并给出具体例子', () => {
  assert.match(PARALLEL_SECTION, /one assistant message/)
  assert.match(PARALLEL_SECTION, /several reads/)
  assert.match(PARALLEL_SECTION, /results come back in order/)
  assert.match(PARALLEL_SECTION, /Serialize only when/)
})

test('常驻文字足够短，且重放不再有常驻提示段', () => {
  assert.ok(PARALLEL_SECTION.length < 700, `并行段落 ${PARALLEL_SECTION.length} 字符，太长了`)
  assert.equal(Object.hasOwn(sections, 'RETRY_SECTION'), false)
})

test('resolveDiscipline：只有并行段，关掉时是空串，字节稳定', () => {
  assert.equal(resolveDiscipline({}), '')
  assert.equal(resolveDiscipline({ parallel: false, retry: false }), '')
  assert.equal(resolveDiscipline(undefined), '')
  assert.equal(resolveDiscipline({ parallel: true }), PARALLEL_SECTION)
  const all = resolveDiscipline({ parallel: true, retry: true })
  assert.equal(all, PARALLEL_SECTION)
  assert.equal(all, resolveDiscipline({ parallel: true }))
})

test('并行纠偏提醒：点名工具与步数，要求"列清单再一次发"', () => {
  const text = batchingReminder(3, 'read')
  assert.match(text, /3 steps in a row/)
  assert.match(text, /`read` call/)
  assert.match(text, /ONE assistant message/)
  assert.ok(text.length < 420)
})
