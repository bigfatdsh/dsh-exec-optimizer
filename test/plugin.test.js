/**
 * 宿主半边：登记表、配置校验、状态清理、端点协议与降级。
 */

import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { ROUTE_PATH, SWITCHES, apply, inject, name } from '../lib/index.js'
import { Config } from '../lib/schema.js'
import { createHost } from './host.js'

function request(method, body) {
  return {
    method,
    async *[Symbol.asyncIterator]() {
      if (body !== undefined) yield Buffer.from(body)
    },
  }
}

function response() {
  const out = { status: 0, headers: {}, body: '' }
  return {
    out,
    writeHead(status, headers) {
      out.status = status
      out.headers = headers
    },
    end(text) {
      out.body = text ?? ''
    },
  }
}

test('插件身份与注入：客户端 UI 不再是硬依赖，tools 必须在', () => {
  assert.equal(name, 'exec-optimizer')
  assert.deepEqual(inject, ['systemPrompt', 'tools'])
  assert.equal(SWITCHES.length, 3)
  assert.deepEqual(SWITCHES.map((item) => item.field), ['parallel', 'retry', 'jsonCompact'])
})

test('模式配置：未知键（含已删除的旧开关）一律拒绝；默认值只有当前字段', () => {
  const ok = Config['~standard'].validate({})
  assert.equal(ok.issues, undefined)
  assert.deepEqual(Object.keys(ok.value).sort(), ['file', 'jsonCompactDefault', 'log', 'parallelDefault', 'persist', 'persistStats', 'retryDefault'])
  assert.equal(ok.value.parallelDefault, true)
  for (const removed of ['resultCapDefault', 'cacheSafeDefault', 'lazyToolsDefault', 'autoCompactDefault', 'repeatGuardDefault']) {
    const bad = Config['~standard'].validate({ [removed]: true })
    assert.ok(Array.isArray(bad.issues) && bad.issues.length > 0, `${removed} 必须被拒绝`)
  }
})

test('所有 SWITCHES 字段都对应可读写开关；POST 严格拒绝未知字段与非布尔值', async () => {
  const host = createHost()
  apply(host.ctx, { persist: false })
  assert.equal(host.routes.length, 1)
  assert.equal(host.routes[0].path, ROUTE_PATH)

  const call = async (method, body) => {
    const res = response()
    await host.routes[0].handler(request(method, body), res)
    return { ...res.out, json: res.out.body === '' ? undefined : JSON.parse(res.out.body) }
  }

  const got = await call('GET')
  assert.equal(got.status, 200)
  assert.deepEqual(got.json.switches.map((item) => item.field), ['parallel', 'retry', 'jsonCompact'])
  for (const item of SWITCHES) assert.equal(typeof got.json[item.field], 'boolean')

  const accepted = await call('POST', JSON.stringify({ parallel: false }))
  assert.equal(accepted.status, 200)
  assert.equal(accepted.json.parallel, false)

  for (const payload of [
    { parallel: true, bogus: 1 },
    { parallel: false, retry: false },
    { parallel: 'yes' },
    { parallel: true, retry: 1 },
    [true],
  ]) {
    const res = await call('POST', JSON.stringify(payload))
    assert.equal(res.status, 400, JSON.stringify(payload))
  }
  const badJson = await call('POST', '{nope')
  assert.equal(badJson.status, 400)
  const method = await call('DELETE')
  assert.equal(method.status, 405)
})

test('没有 webServer 的宿主仍能加载，只是没有 UI 端点', () => {
  const host = createHost({ webServer: false })
  assert.doesNotThrow(() => apply(host.ctx, { persist: false }))
  assert.equal(host.routes.length, 0)
})

test('状态文件：保留现开关值，清掉 1.x 的旧键并且不覆盖其它合法字段', () => {
  const dir = mkdtempSync(join(tmpdir(), 'exec-optimizer-'))
  const file = join(dir, 'exec-optimizer.json')
  try {
    writeFileSync(file, JSON.stringify({
      parallel: false,
      jsonCompact: false,
      resultCap: true,
      cacheSafe: true,
      lazyTools: true,
      autoCompact: true,
      someOtherKey: 1,
    }))
    const host = createHost()
    const handle = apply(host.ctx, { persist: true, file, parallelDefault: true, jsonCompactDefault: true })
    assert.equal(handle.toggles.parallel.get(), false)
    assert.equal(handle.toggles.jsonCompact.get(), false)
    assert.equal(handle.toggles.retry.get(), true)
    const saved = JSON.parse(readFileSync(file, 'utf8'))
    assert.deepEqual(saved, { parallel: false, jsonCompact: false })
    assert.equal(host.warnings.some((line) => /state file had keys/.test(line)), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('写盘失败：端点返回 500，内存开关不被改成假成功', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'exec-optimizer-fail-'))
  const file = join(dir, 'missing-parent', 'exec-optimizer.json')
  try {
    const host = createHost()
    const handle = apply(host.ctx, {
      persist: true,
      file,
      parallelDefault: true,
    })
    const res = response()
    await host.routes[0].handler(request('POST', JSON.stringify({ parallel: false })), res)
    assert.equal(res.out.status, 500)
    assert.equal(JSON.parse(res.out.body).error, 'persist-failed')
    assert.equal(handle.toggles.parallel.get(), true)
    assert.ok(host.warnings.some((line) => /state write failed/.test(line)))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('端点 GET 带出可观测统计；POST 关掉 retry 会立即摘掉按需注册的工具', async () => {
  const host = createHost()
  const handle = apply(host.ctx, { persist: false })
  const agent = {
    id: 'sess-endpoint',
    session: { id: 'sess-endpoint' },
    ctx: { get: (name) => (name === 'tools' ? host.tools : undefined) },
  }
  const failure = {
    isError: true,
    content: [{ type: 'text', text: 'Error: invalid arguments: missing required property "path"' }],
    error: {
      message: 'invalid arguments: missing required property "path"',
      info: { name: 'ToolArgsError', code: 'INVALID_ARGS' },
    },
  }
  const args = { path: 'a', blob: 'x'.repeat(2048) }
  host.tools.execute = async () => ({ results: [], additionalContexts: [], concluded: false })
  await host.waterfall(
    'tools/post-execute',
    [{ name: 'read', arguments: args, callId: 'c1', agent }, failure],
    () => ({ kind: 'accept' }),
  )
  assert.ok(host.tools.get('retry_tool') !== undefined)

  const read = response()
  await host.routes[0].handler(request('GET'), read)
  assert.equal(read.out.status, 200)
  const body = JSON.parse(read.out.body)
  assert.equal(body.retry, true)
  assert.equal(body.optimizations.hints, 1)
  assert.equal(body.optimizations.retryActive, 1)
  assert.ok(body.optimizations.retrySchemaTokens > 100)
  assert.equal(body.optimizations.retrySuccesses, 0)
  assert.equal(body.optimizations.jsonCompactions, 0)
  assert.equal(body.optimizations.grossEstimatedTokensSaved, 0)
  assert.equal('estimatedTokensSaved' in body.optimizations, false)
  assert.equal(body.optimizations.retrySkipped, 0)

  const off = response()
  await host.routes[0].handler(request('POST', JSON.stringify({ retry: false })), off)
  assert.equal(off.out.status, 200)
  assert.equal(handle.toggles.retry.get(), false)
  assert.equal(host.tools.get('retry_tool'), undefined, '关掉开关立即释放 schema')
})
