/**
 * 运行统计的安全落盘辅助：只保存数字计数器，不保存参数、工具结果或消息正文。
 *
 * 文件位置由调用方给出；写入是原子临时文件 + rename，权限 0600。
 * 读/写失败返回 null/false，绝不影响优化主流程。
 *
 * @module dsh-exec-optimizer/stats-store
 */

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** DSH 主目录（与开关状态文件同一解析规则）。 */
export function dshHome(env = process.env, profileContext = undefined) {
  const fromContext = profileContext?.home
  const configured = typeof fromContext === 'string' && fromContext !== '' ? fromContext : env?.DSH_HOME
  return typeof configured === 'string' && configured !== '' ? configured : join(homedir(), '.dsh')
}

/** 当前 profile 的稳定文件后缀；只保留安全字符。 */
export function profileTag(env = process.env, profileContext = undefined) {
  const fromContext = profileContext?.name
  const raw = typeof fromContext === 'string' && fromContext !== '' ? fromContext : env?.DSH_PROFILE
  if (typeof raw !== 'string' || raw === '') return 'default'
  const safe = raw.replace(/[^A-Za-z0-9._-]/g, '_')
  return safe === '' ? 'default' : safe
}

/** 读取统计 JSON；文件不存在/损坏/不是对象时返回 null。 */
export function loadStatsFile(file) {
  if (typeof file !== 'string' || file === '') return null
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return parsed !== null && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

/** 原子写入统计 JSON：临时文件 0600，成功后 rename。 */
export function saveStatsFile(file, payload) {
  if (typeof file !== 'string' || file === '') return false
  const temp = `${file}.${process.pid}.tmp`
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    writeFileSync(temp, JSON.stringify(payload), { encoding: 'utf8', mode: 0o600 })
    renameSync(temp, file)
    return true
  } catch {
    try {
      rmSync(temp, { force: true })
    } catch {
      // 清理临时文件失败不覆盖原错误。
    }
    return false
  }
}

/** 非负整数计数（用于读取旧状态时的防御性归一化）。 */
export function count(value) {
  const number = Number(value)
  return Number.isFinite(number) && number >= 0 ? Math.floor(number) : 0
}
