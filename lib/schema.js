/**
 * 插件配置。
 *
 * 用 Standard Schema v1（`~standard.validate`）。**未知键一律拒绝**：配置写错当场报错，
 * 不会静默失效（实测教训：把 `enabled` 写错时看起来"配了却没生效"）。
 *
 * @module dsh-exec-optimizer/schema
 */

/** 字段公共部分：默认值与可选性。 */
class Field {
  /**
   * @param {object} [options] - `{ default, optional }`。
   */
  constructor(options = {}) {
    this.default = options.default
    this.optional = options.optional === true
  }

}

/** 布尔字段。 */
class BooleanField extends Field {
  check(value, path, issues) {
    if (typeof value === 'boolean') return value
    if (value === undefined && this.optional) return undefined
    if (value === undefined && this.default !== undefined) return this.default
    issues.push(`${path}: expected a boolean, got ${value === undefined ? 'nothing' : typeof value}`)
    return this.default
  }
}

/**
 * 字符串字段（允许空串）。
 *
 * 空串是合法值：`file: ''` 表示使用默认状态文件路径。
 */
class TextField extends Field {
  check(value, path, issues) {
    if (typeof value === 'string') return value
    if (value === undefined || value === null) {
      if (this.optional) return this.default
      if (this.default !== undefined) return this.default
    }
    issues.push(`${path}: expected a string`)
    return this.default
  }
}

/** 配置字段表。 */
export const Config = {
  /** 把界面开关写到 `<DSH_HOME>/exec-optimizer.json`，重启后保持上次选择。 */
  persist: new BooleanField({ default: true }),
  /** 把运行统计写到 `<DSH_HOME>/exec-optimizer-stats-<profile>.json`，重启后继续显示。 */
  persistStats: new BooleanField({ default: false }),
  /** 装配时打一行 warn，列出当前三个开关值。 */
  log: new BooleanField({ default: false }),
  /** 状态文件路径；留空就用 `<DSH_HOME>/exec-optimizer.json`。 */
  file: new TextField({ default: '', optional: true }),

  // ---- 三个开关的默认值 ---------------------------------------------
  //
  // 取舍只有一条标准：**失败方向必须是"跟原来一样"**。
  //   * 只加文字、不改任何既有行为的（并行纪律）→ 默认开；
  //   * 只做无损 JSON 空白压缩的（JSON 压缩）→ 默认开；
  //   * 失败重放只在失败被真正记录后才会给提示，不改变成功路径 → 默认开。

  /** 并行纪律：要求模型把互不依赖的工具调用合并进一条消息。 */
  parallelDefault: new BooleanField({ default: true }),
  /** 失败重放：注册 `retry_tool`，失败结果后面挂一行"只补这几个字段"。 */
  retryDefault: new BooleanField({ default: true }),
  /** JSON 压缩：纯 JSON 的结果去掉字符串之外的空白（无损，字节级保真）。 */
  jsonCompactDefault: new BooleanField({ default: true }),
}

Object.defineProperty(Config, '~standard', {
  value: {
    version: 1,
    vendor: 'dsh-exec-optimizer',
    /**
     * @param {unknown} value - 待校验配置。
     * @returns {{ value?: object, issues?: {message: string}[] }} 校验结果。
     */
    validate(value) {
      if (value === undefined || value === null) value = {}
      if (typeof value !== 'object' || Array.isArray(value)) {
        return { issues: [{ message: 'config: expected an object' }] }
      }
      const source = /** @type {Record<string, unknown>} */ (value)
      const issues = []
      const known = new Set(Object.keys(Config))
      for (const key of Object.keys(source)) {
        if (!known.has(key)) issues.push({ message: `${key}: unknown option` })
      }
      const resolved = {}
      for (const [key, field] of Object.entries(Config)) {
        resolved[key] = field.check(source[key], key, issues)
      }
      if (issues.length > 0) return { issues }
      return { value: resolved }
    },
  },
})

/**
 * 解析配置：把校验结果落成一份带默认值的完整配置。
 *
 * @param {unknown} raw - 原始配置。
 * @returns {object} 带默认值的完整配置。
 */
export function resolveConfig(raw) {
  const result = Config['~standard'].validate(raw)
  if (result.issues !== undefined || result.value === undefined) {
    // 配置非法时退回"全默认"：宁可默认行为，也不要半截配置。
    const fallback = {}
    for (const [key, field] of Object.entries(Config)) fallback[key] = field.default
    return /** @type {any} */ (fallback)
  }
  return /** @type {any} */ (result.value)
}
