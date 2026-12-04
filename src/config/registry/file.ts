import { CONFIG_FIELDS, type ConfigField } from "../fields"
import type { QQBotConfig } from "../types"
import { TREE, getConfigValue, nodeDefaults, setPath } from "./tree"
import type { ConfigWarning } from "./types"
import { clone } from "./values"

/** 除 NapCat 连接信息外的全部默认值。 */
export const DEFAULT_CONFIG: Omit<QQBotConfig, "napcat"> = nodeDefaults(TREE) as Omit<
  QQBotConfig,
  "napcat"
>

/** NapCat 连接信息的默认值（URL 必填，因此没有默认值）。 */
export const DEFAULT_NAPCAT: { url?: string; token?: string } = {}

/**
 * 配置文件里允许出现的键：路径前缀 → 该层的合法子键。
 *
 * 键集合由注册表生成：注册表里没有的键就是未知键，读文件时告警但保留原样。
 */
export const FILE_KEYS: ReadonlyMap<string, ReadonlySet<string>> = (() => {
  const keys = new Map<string, Set<string>>()
  for (const field of CONFIG_FIELDS) {
    const segments = field.path.split(".")
    for (let index = 0; index < segments.length; index += 1) {
      const prefix = segments.slice(0, index).join(".")
      const key = segments[index]
      if (key === undefined) continue
      const allowed = keys.get(prefix) ?? new Set<string>()
      allowed.add(key)
      keys.set(prefix, allowed)
    }
  }
  return keys
})()

/**
 * 报告配置文件里被 schema 忽略的未知键。
 *
 * 按层级逐层检查：`access.allow.groups` 这类嵌套路径也能报出来。
 */
export function warnUnknownFileKeys(raw: Record<string, unknown>, warn: ConfigWarning): void {
  const walk = (value: Record<string, unknown>, path: string): void => {
    const allowed = FILE_KEYS.get(path)
    for (const key of Object.keys(value)) {
      const childPath = path ? `${path}.${key}` : key
      if (allowed && !allowed.has(key)) {
        warn(`配置文件 未知配置项：${childPath}`)
        continue
      }
      const child = value[key]
      if (!child || typeof child !== "object" || Array.isArray(child)) continue
      walk(child as Record<string, unknown>, childPath)
    }
  }
  walk(raw, "")
}

/**
 * 删掉配置文件里与默认值相同的项。
 *
 * 配置文件只保留主人改过的值：默认值以后调整，已经装好的机器也跟着变。
 * `keep` 里的路径原样留下，首次启动生成的模板就靠它们提示主人该填哪几项。
 */
export function pruneDefaultEntries(
  raw: Record<string, unknown>,
  keep: readonly string[] = [],
): Record<string, unknown> {
  const kept = new Set(keep)
  const result = structuredClone(raw) as Record<string, unknown>
  for (const field of CONFIG_FIELDS) {
    if (field.default === undefined) continue
    if (kept.has(field.path)) continue
    const value = getConfigValue(result, field.path)
    if (value === undefined) continue
    if (!sameValue(value, field.default)) continue
    deletePath(result, field.path)
  }
  return result
}

/** 值是否与默认值相同：数组逐项比较，其余按引用比。 */
function sameValue(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (!Array.isArray(left) || !Array.isArray(right)) return false
  return left.length === right.length && left.every((item, index) => sameValue(item, right[index]))
}

/** 删掉一个路径，顺手清掉因此变空的上层对象。 */
function deletePath(target: Record<string, unknown>, path: string): void {
  const segments = path.split(".")
  const parents: Array<{ parent: Record<string, unknown>; key: string }> = []
  let current = target
  for (const segment of segments.slice(0, -1)) {
    const child = current[segment]
    if (!child || typeof child !== "object" || Array.isArray(child)) return
    parents.push({ parent: current, key: segment })
    current = child as Record<string, unknown>
  }
  const leaf = segments[segments.length - 1]
  if (leaf === undefined) return
  delete current[leaf]
  for (let index = parents.length - 1; index >= 0; index -= 1) {
    const entry = parents[index]
    if (!entry) continue
    const child = entry.parent[entry.key]
    if (!child || typeof child !== "object" || Array.isArray(child)) break
    if (Object.keys(child).length > 0) break
    delete entry.parent[entry.key]
  }
}

/** 注册表里声明为热更新的字段。 */
export const HOT_FIELDS: readonly ConfigField[] = CONFIG_FIELDS.filter((field) => field.hot)

/**
 * 把新配置里的热字段写进正在生效的配置对象。
 *
 * 只改叶子值，中间对象保持同一个引用：运行中的模块早就抓住了这些对象，
 * 换掉对象它们就看不到新值了。
 */
export function applyHotFields(live: QQBotConfig, next: QQBotConfig): void {
  for (const field of HOT_FIELDS) {
    const value = getConfigValue(next, field.path)
    setPath(live as unknown as Record<string, unknown>, field.path, clone(value))
  }
}
