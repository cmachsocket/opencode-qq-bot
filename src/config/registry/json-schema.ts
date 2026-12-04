import { z } from "zod"
import { CONFIG_FIELDS, type ConfigField } from "../fields"
import { numberConstraint } from "./constraint"
import { TREE, type SchemaNode } from "./tree"
import { BOOLEAN_SPELLINGS, CLOCK, NUMBER, TRUTHY, isTimeZone, parseModelRef } from "./values"

/**
 * 单个字段的严格校验 schema。
 *
 * 与解析用的 schema 不同：这里不会把非法值回退成默认值，而是直接报错，
 * 面板保存时才能把「哪个字段写错了」告诉用户。
 */
export function createStrictFieldSchema(field: ConfigField): z.ZodType {
  const strictId = z
    .union([z.number(), z.string().trim().regex(/^\d+$/).transform(Number)])
    .pipe(z.number().int().positive())
  const strictIdFromText = z
    .string()
    .regex(/^\d+$/)
    .transform((value) => Number(value))
    .pipe(z.number().int().positive())
  switch (field.type) {
    case "boolean":
      return z
        .union([z.boolean(), z.string().trim().toLowerCase().pipe(z.enum(BOOLEAN_SPELLINGS))])
        .transform((value) => (typeof value === "boolean" ? value : TRUTHY.has(value)))
    case "number": {
      const { check } = numberConstraint(field)
      if (field.default === undefined) return strictId
      return z
        .union([z.number(), z.string().trim().regex(NUMBER).transform(Number)])
        .pipe(z.number().finite())
        .pipe(check)
    }
    case "enum": {
      const options = field.options ?? []
      return z
        .string()
        .trim()
        .toLowerCase()
        .refine((value) => options.includes(value), {
          message: `必须是 ${options.join("/")} 之一`,
        })
    }
    case "numberList":
      return z.union([
        z.array(strictId),
        z
          .string()
          .transform((value) =>
            value
              .split(",")
              .map((entry) => entry.trim())
              .filter((entry) => entry.length > 0),
          )
          .pipe(z.array(strictIdFromText)),
      ])
    case "stringList":
      return z
        .union([
          z.array(z.string()),
          z.string().transform((value) =>
            value
              .split(",")
              .map((entry) => entry.trim())
              .filter((entry) => entry.length > 0),
          ),
        ])
        .pipe(z.array(z.string().min(1)))
    case "clock":
      return z.string().trim().regex(CLOCK, "必须是 HH:mm 格式的时刻")
    case "timezone":
      return z
        .string()
        .trim()
        .refine(isTimeZone, { message: "必须是合法的 IANA 时区，例如 Asia/Shanghai" })
    case "modelRef":
      return z
        .string()
        .trim()
        .refine((value) => parseModelRef(value) !== undefined, {
          message: "格式应为 provider/model[/variant]",
        })
    case "path":
      return z.string().trim()
    case "text":
    case "secret":
      return z.string().trim().min(1, "不能为空")
  }
}

/** JSON Schema 里每个字段的取值规则。 */
function jsonSchemaFor(field: ConfigField): Record<string, unknown> {
  const base: Record<string, unknown> = {}
  switch (field.type) {
    case "boolean":
      base.type = "boolean"
      break
    case "number":
      base.type = "number"
      if (field.min !== undefined) {
        if (field.exclusiveMin) {
          base.exclusiveMinimum = field.min
          if (field.min === 0) base.exclusiveMinimum = 0
        } else {
          base.minimum = field.min
        }
      }
      if (field.max !== undefined) base.maximum = field.max
      if (field.step === 1) base.type = "integer"
      break
    case "enum":
      base.type = "string"
      base.enum = [...(field.options ?? [])]
      break
    case "numberList":
      base.type = "array"
      base.items = { type: "integer", minimum: 1 }
      break
    case "stringList":
      base.type = "array"
      base.items = { type: "string" }
      break
    case "clock":
      base.type = "string"
      base.pattern = "^([01]?\\d|2[0-3]):([0-5]\\d)$"
      break
    case "modelRef":
      base.type = "string"
      break
    default:
      base.type = "string"
      break
  }
  base["x-label"] = field.label
  if (field.description) base["x-description"] = field.description
  if (field.required && base.type === "string") base.minLength = 1
  base["x-ui"] = {
    type: field.type,
    group: field.group,
    hot: field.hot === true,
    secret: field.secret === true,
    ...(field.options ? { options: [...field.options] } : {}),
    ...(field.min !== undefined ? { min: field.min } : {}),
    ...(field.max !== undefined ? { max: field.max } : {}),
    ...(field.step !== undefined ? { step: field.step } : {}),
  }
  return base
}

/** 递归生成 JSON Schema。 */
function jsonSchemaNode(node: SchemaNode): Record<string, unknown> {
  const properties: Record<string, unknown> = {}
  const required: string[] = []
  for (const [key, child] of node.children) {
    if (child.field) {
      properties[key] = jsonSchemaFor(child.field)
      if (child.field.required) required.push(key)
      continue
    }
    properties[key] = jsonSchemaNode(child)
  }
  return required.length > 0
    ? { type: "object", properties, required }
    : { type: "object", properties }
}

/**
 * 生成 JSON Schema：前端用它做校验，规则只有一份。
 *
 * 面板用 ajv 直接校验这份 schema，不在前端另写一套 min/max/enum 判断。
 */
export function configJsonSchema(): Record<string, unknown> {
  return {
    $schema: "http://json-schema.org/draft-07/schema#",
    title: "opencode-qq-bot 配置",
    ...jsonSchemaNode(TREE),
    additionalProperties: true,
  }
}

/** 判定配置里某个字段是否敏感。 */
export function isSecretField(path: string): boolean {
  return CONFIG_FIELDS.find((field) => field.path === path)?.secret === true
}

/**
 * 必填项能不能被删掉。
 *
 * 值为 `null` 表示删键；必填项删掉之后配置文件就装不起来，
 * 所以这里直接给出原因，由调用方拒绝这次改动。
 *
 * @returns 出问题的说明；没问题时返回 undefined。
 */
export function requiredFieldProblem(path: string, value: unknown): string | undefined {
  if (value !== null) return undefined
  const field = CONFIG_FIELDS.find((entry) => entry.path === path)
  if (!field?.required) return undefined
  return `${field.label}（${path}）必填，不能删除`
}
