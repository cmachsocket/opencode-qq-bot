import { Model } from "@opencode/schema"
import type { ModelRef } from "../types"
import type { ConfigWarning } from "./types"

export const NUMBER = /^-?(?:\d+\.?\d*|\.\d+)$/
export const TRUTHY = new Set(["1", "true", "yes", "on"])
export const BOOLEAN_SPELLINGS = ["1", "0", "true", "false", "yes", "no", "on", "off"] as const
/** 合法的时刻格式：`HH:mm`。 */
export const CLOCK = /^([01]?\d|2[0-3]):([0-5]\d)$/

/** 判断 IANA 时区名是否被运行时接受。 */
export function isTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value })
    return true
  } catch {
    return false
  }
}

/** 判断值是否算“已提供”，用于区分空值与写错的值。 */
export function present(value: unknown): boolean {
  return value !== undefined && value !== null && value !== ""
}

/** 把「数组或逗号分隔字符串」统一成数组；其它类型返回 undefined。 */
export function toSource(value: unknown): unknown[] | undefined {
  if (Array.isArray(value)) return value
  return typeof value === "string" ? value.split(",") : undefined
}

/** 把数字数组或逗号分隔字符串整理成去重后的正整数列表。 */
export function toIds(
  value: unknown,
  warn: ConfigWarning,
  label: string,
  noun: string,
): number[] | undefined {
  const source = toSource(value)
  if (!source) return undefined
  const ids: number[] = []
  const seen = new Set<number>()
  for (const entry of source) {
    const raw =
      typeof entry === "number" ? String(entry) : typeof entry === "string" ? entry.trim() : ""
    if (!raw) continue
    const parsed = Number(raw)
    if (!Number.isInteger(parsed) || parsed <= 0) {
      warn(`${label} 忽略非法${noun}：${raw}`)
      continue
    }
    if (seen.has(parsed)) continue
    seen.add(parsed)
    ids.push(parsed)
  }
  return ids
}

/** 解析 "provider/model" 或 "provider/model/variant"，复用 SDK 的模型引用解析。 */
export function parseModelRef(value: unknown): ModelRef | undefined {
  const raw = typeof value === "string" ? value.trim() : ""
  if (!raw) return undefined
  const [providerID, id, variant, ...rest] = raw.split("/").filter(Boolean)
  if (!providerID || !id || rest.length > 0) return undefined
  try {
    const ref = Model.Ref.parse(`${providerID}/${id}${variant ? `#${variant}` : ""}`)
    return {
      providerID: ref.providerID,
      id: ref.id,
      ...(ref.variant ? { variant: ref.variant } : {}),
    }
  } catch {
    return undefined
  }
}

/** 深拷贝一份默认值：catch 分支不能把默认对象本身交出去。 */
export function clone<T>(value: T): T {
  if (Array.isArray(value)) return value.map((entry) => clone(entry)) as unknown as T
  if (value && typeof value === "object") {
    const result: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      result[key] = clone(entry)
    }
    return result as T
  }
  return value
}

/** 编号名单里“群号”与“QQ 号”的叫法。 */
export function idNoun(path: string): string {
  return path.toLowerCase().includes("group") ? "群号" : "QQ 号"
}
