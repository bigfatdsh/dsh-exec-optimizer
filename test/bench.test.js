/**
 * 测评台契约：报告里的数字必须可复现，且不会把负收益藏起来。
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { buildReport, markdown } from '../tools/bench.mjs'

test('bench 报告覆盖三个功能、样本量与无损校验', async () => {
  const report = await buildReport()
  assert.ok(report.rows.length >= 20)
  assert.equal(report.details.jsonSummary.count, 16)
  assert.ok(report.details.jsonSummary.compressed >= 7)
  assert.ok(report.details.jsonSummary.afterChars < report.details.jsonSummary.beforeChars)
  for (const item of report.details.jsonCorpus) {
    assert.equal(item.lossless, true, `${item.name} 必须无损`)
    if (!item.category.startsWith('whole-json')) {
      assert.equal(item.changed, false, `${item.name} 不在整块 JSON 范围内，必须原样保留`)
    }
  }
  assert.equal(report.details.parallel.hits, 2)
  assert.equal(report.details.parallel.batchHit, null)
  const assumed = report.rows.filter((item) => item.kind === 'assumed')
  assert.ok(assumed.length >= 3, '2.0.0 历史基线必须标 assumed')
  assert.ok(assumed.every((item) => /2\.0\.0 历史/.test(item.note)))
})

test('bench 重放：可记录 fixture 的 R=4/R=10 净收益为正；小参数被跳过而不是负收益', async () => {
  const report = await buildReport()
  const recorded = report.details.retry.cases.filter((item) => item.recorded)
  assert.ok(recorded.length >= 3, `recorded=${recorded.length}`)
  for (const item of recorded) {
    assert.ok(item.fullArgsChars >= report.assumptions.retryMinArgsChars)
    assert.ok(item.fullArgsChars <= report.assumptions.retryMaxArgsChars)
    assert.ok(item.netByR['4'] > 0, `${item.name} R=4 net=${item.netByR['4']}`)
    assert.ok(item.netByR['10'] > 0, `${item.name} R=10 net=${item.netByR['10']}`)
  }
  for (const item of report.details.retry.cases.filter((entry) => !entry.recorded)) {
    assert.equal(item.netByR['4'], 0)
    assert.equal(item.netByR['10'], 0)
  }
})

test('bench 可观测样本与插件 view() 一致', async () => {
  const report = await buildReport()
  const view = report.details.observability
  assert.equal(view.toolCalls, 6)
  assert.equal(view.batchNudges, 1)
  assert.equal(view.batchSteps, 1)
  assert.equal(view.batchCalls, 3)
  assert.equal(view.batchRoundTripsSaved, 2)
  assert.equal(view.retries, 2)
  assert.equal(view.retrySuccesses, 1)
  assert.equal(view.retryFailures, 1)
  assert.equal(view.retrySuccessRate, 50)
  assert.ok(view.retryCharsSaved > 0)
  assert.ok(view.jsonCompactions >= 1)
  assert.ok(view.jsonCharsSaved > 0)
  assert.equal(view.retryActive, 0)
  assert.equal('estimatedTokensSaved' in view, false)
  assert.ok(view.grossEstimatedTokensSaved > 0)
})

test('bench-report.md/json 与 buildReport 一致（忽略生成时间）', async () => {
  const root = fileURLToPath(new URL('..', import.meta.url))
  const fresh = await buildReport()
  const disk = JSON.parse(readFileSync(join(root, 'bench-report.json'), 'utf8'))
  const strip = (report) => ({ ...report, meta: { ...report.meta, generatedAt: '<generated>' } })
  assert.deepEqual(strip(disk), strip(fresh))
  const diskMd = readFileSync(join(root, 'bench-report.md'), 'utf8')
  const norm = (text) => text.replace(/^生成于 .+?（node /m, '生成于 <generated>（node ')
  assert.equal(norm(diskMd), norm(markdown(fresh)))
})
