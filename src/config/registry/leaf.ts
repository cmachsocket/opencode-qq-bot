import { z } from "zod"
import type { ConfigField } from "../fields"
import { numberConstraint } from "./constraint"
import type { ConfigWarning } from "./types"
import {
  BOOLEAN_SPELLINGS,
  CLOCK,
  NUMBER,
  TRUTHY,
  idNoun,
  isTimeZone,
  parseModelRef,
  present,
  toIds,
  toSource,
} from "./values"

function booleanSchema(path: string, fallback: unknown, warn: ConfigWarning): z.ZodTypeAny {
  const value = fallback as boolean
  return z
    .union([z.boolean(), z.string().trim().toLowerCase().pipe(z.enum(BOOLEAN_SPELLINGS))])
    .transform((entry) => (typeof entry === "boolean" ? entry : TRUTHY.has(entry)))
    .catch((ctx) => {
      if (present(ctx.value)) warn(`${path} 不是合法的布尔值：${String(ctx.value)}`)
      return value
    })
    .default(value)
}

function numberSchema(
  field: ConfigField,
  path: string,
  fallback: unknown,
  warn: ConfigWarning,
): z.ZodTypeAny {
  // 可选的单个编号：允许数字或数字字符串，非法值回退到未配置。
  if (fallback === undefined) {
    return z
      .unknown()
      .optional()
      .transform((entry) => {
        if (!present(entry)) return undefined
        const parsed =
          typeof entry === "number"
            ? entry
            : typeof entry === "string" && entry.trim() !== ""
              ? Number(entry.trim())
              : Number.NaN
        if (!Number.isInteger(parsed) || parsed <= 0) {
          warn(`${path} 不是合法的 QQ 号：${String(entry)}`)
          return undefined
        }
        return parsed
      })
  }
  const value = fallback as number
  const { check, rule } = numberConstraint(field)
  return z
    .union([z.number(), z.string().trim().regex(NUMBER).transform(Number)])
    .pipe(z.number().finite())
    .catch((ctx) => {
      if (present(ctx.value)) warn(`${path} 不是合法的数字：${String(ctx.value)}`)
      return value
    })
    .default(value)
    .pipe(check)
    .catch((ctx) => {
      if (present(ctx.value)) {
        warn(`${path} ${rule}，当前为 ${String(ctx.value)}，已回退到 ${value}`)
      }
      return value
    })
}

function enumSchema(
  field: ConfigField,
  path: string,
  fallback: unknown,
  warn: ConfigWarning,
): z.ZodTypeAny {
  const options = field.options ?? []
  return z
    .unknown()
    .optional()
    .transform((value) => {
      if (!present(value)) return fallback
      const raw = typeof value === "string" ? value.trim().toLowerCase() : ""
      if (!raw) {
        warn(`${path} 不能为空，已回退到默认值`)
        return fallback
      }
      if (!options.includes(raw)) {
        warn(`${path} 不是合法的取值：${String(value)}（可用：${options.join("/")}）`)
        return fallback
      }
      return raw
    })
}

function numberListSchema(path: string, fallback: unknown, warn: ConfigWarning): z.ZodTypeAny {
  const list = Array.isArray(fallback) ? (fallback as number[]) : []
  return z
    .unknown()
    .optional()
    .transform((entry) => {
      if (entry === undefined || entry === null) return [...list]
      const parsed = toIds(entry, warn, path, idNoun(path))
      if (!parsed) {
        if (present(entry)) warn(`${path} 解析不出${idNoun(path)}：${String(entry)}`)
        return [...list]
      }
      return parsed
    })
}

function stringListSchema(path: string, fallback: unknown, warn: ConfigWarning): z.ZodTypeAny {
  const list = Array.isArray(fallback) ? (fallback as string[]) : []
  return z
    .unknown()
    .optional()
    .transform((value) => {
      if (value === undefined || value === null) return [...list]
      const source = toSource(value)
      if (!source) {
        if (present(value)) warn(`${path} 必须是字符串或字符串数组：${String(value)}`)
        return [...list]
      }
      const items: string[] = []
      for (const entry of source) {
        const raw = typeof entry === "string" ? entry.trim() : ""
        if (!raw) continue
        if (items.includes(raw)) continue
        items.push(raw)
      }
      return items
    })
}

function clockSchema(path: string, fallback: unknown, warn: ConfigWarning): z.ZodTypeAny {
  return z
    .unknown()
    .optional()
    .transform((value) => {
      if (!present(value)) return fallback
      if (typeof value !== "string") {
        warn(`${path} 必须是字符串：${String(value)}`)
        return fallback
      }
      const trimmed = value.trim()
      if (!CLOCK.test(trimmed)) {
        warn(`${path} 不是合法的时刻：${trimmed}（应为 HH:mm）`)
        return fallback
      }
      return trimmed
    })
}

function timezoneSchema(path: string, fallback: unknown, warn: ConfigWarning): z.ZodTypeAny {
  return z
    .unknown()
    .optional()
    .transform((value) => {
      if (!present(value)) return fallback
      if (typeof value !== "string") {
        warn(`${path} 必须是字符串：${String(value)}`)
        return fallback
      }
      const trimmed = value.trim()
      if (!isTimeZone(trimmed)) {
        warn(`${path} 不是合法的 IANA 时区：${trimmed}`)
        return fallback
      }
      return trimmed
    })
}

function modelRefSchema(path: string, fallback: unknown, warn: ConfigWarning): z.ZodTypeAny {
  return z
    .unknown()
    .optional()
    .transform((value) => {
      if (!present(value)) return fallback
      const parsed = parseModelRef(value)
      if (!parsed) {
        warn(`${path} 格式无效：${String(value)}（应为 provider/model[/variant]）`)
        return fallback
      }
      return parsed
    })
}

function pathSchema(path: string, fallback: unknown, warn: ConfigWarning): z.ZodTypeAny {
  // 路径允许留空（空表示默认位置），非字符串回退到默认值。
  return z
    .unknown()
    .optional()
    .transform((value) => {
      if (value === undefined || value === null) return fallback
      if (typeof value !== "string") {
        warn(`${path} 必须是字符串：${String(value)}`)
        return fallback
      }
      return value.trim()
    })
}

function textSchema(path: string, fallback: unknown, warn: ConfigWarning): z.ZodTypeAny {
  return z
    .unknown()
    .optional()
    .transform((value) => {
      if (!present(value)) return fallback
      if (typeof value !== "string") {
        warn(`${path} 必须是字符串：${String(value)}`)
        return fallback
      }
      const trimmed = value.trim()
      if (!trimmed) {
        warn(`${path} 不能为空，已回退到默认值`)
        return fallback
      }
      return trimmed
    })
}

/** 单个字段的 zod 校验：非法值告警并回退到默认值。 */
export function leafSchema(field: ConfigField, warn: ConfigWarning): z.ZodTypeAny {
  const path = field.path
  const fallback = field.default
  switch (field.type) {
    case "boolean":
      return booleanSchema(path, fallback, warn)
    case "number":
      return numberSchema(field, path, fallback, warn)
    case "enum":
      return enumSchema(field, path, fallback, warn)
    case "numberList":
      return numberListSchema(path, fallback, warn)
    case "stringList":
      return stringListSchema(path, fallback, warn)
    case "clock":
      return clockSchema(path, fallback, warn)
    case "timezone":
      return timezoneSchema(path, fallback, warn)
    case "modelRef":
      return modelRefSchema(path, fallback, warn)
    case "path":
      return pathSchema(path, fallback, warn)
    case "text":
    case "secret":
      return textSchema(path, fallback, warn)
  }
}
