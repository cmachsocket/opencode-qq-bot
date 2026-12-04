/**
 * 配置相关的接口：字段元数据、生效值与提交变更。
 */

import type { Hono } from "hono"
import { CONFIG_FIELDS, CONFIG_GROUPS } from "../../config/fields"
import type { ConfigController } from "../../config/live"
import {
  configJsonSchema,
  createStrictFieldSchema,
  getConfigValue,
  requiredFieldProblem,
} from "../../config/registry"
import { readJsonBody } from "../http"
import type { PanelAppOptions } from "../options"

/** 单个配置项在接口里的样子。 */
interface ConfigFieldView {
  /** 配置路径。 */
  path: string
  /** 生效值；敏感字段没有这一项。 */
  value?: unknown
  /** 文件里写的值；敏感字段没有这一项。 */
  fileValue?: unknown
  /** 值来自哪里：`file` 或 `default`。 */
  source: "file" | "default"
  /** 是否敏感字段。 */
  secret: boolean
  /** 是否热更新。 */
  hot: boolean
  /** 敏感字段只给这个：有没有值。 */
  hasValue?: boolean
}

/** 逐字段的生效值视图。 */
export function configView(controller: ConfigController): ConfigFieldView[] {
  const config = controller.current
  const raw = controller.file
  return CONFIG_FIELDS.map((field) => {
    const value = config ? getConfigValue(config, field.path) : undefined
    const fileValue = getConfigValue(raw, field.path)
    const fromFile = fileValue !== undefined
    const base = {
      path: field.path,
      source: fromFile ? ("file" as const) : ("default" as const),
      secret: field.secret === true,
      hot: field.hot === true,
    }
    if (field.secret) {
      const hasValue =
        typeof value === "string" ? value.length > 0 : value !== undefined && value !== null
      return { ...base, hasValue }
    }
    return {
      ...base,
      value,
      ...(fromFile ? { fileValue } : {}),
    }
  })
}

/** 校验稀疏补丁：字段必须存在，值必须合法。 */
function validatePatch(patch: Record<string, unknown>): Array<{ path: string; message: string }> {
  const problems: Array<{ path: string; message: string }> = []
  for (const [path, value] of Object.entries(patch)) {
    const field = CONFIG_FIELDS.find((entry) => entry.path === path)
    if (!field) {
      problems.push({ path, message: "未知配置项" })
      continue
    }
    if (value === null) {
      const problem = requiredFieldProblem(path, value)
      if (problem) problems.push({ path, message: problem })
      continue
    }
    const schema = createStrictFieldSchema(field)
    const result = schema.safeParse(value)
    if (!result.success) {
      const message = result.error.issues
        .map((issue) => issue.message)
        .filter((text) => text.length > 0)
        .join("；")
      problems.push({ path, message: message.length > 0 ? message : "取值不合法" })
    }
  }
  return problems
}

export function installConfigRoutes(app: Hono, options: PanelAppOptions): void {
  const { controller } = options

  // 字段元数据与 JSON Schema：前端据此渲染表单。
  app.get("/api/config/schema", (c) => {
    return c.json({
      version: 1,
      groups: CONFIG_GROUPS,
      fields: CONFIG_FIELDS,
      jsonSchema: configJsonSchema(),
    })
  })

  // 生效值、文件值与每字段来源。
  app.get("/api/config", (c) => {
    return c.json({ fields: configView(controller) })
  })

  // 提交变更：后端用同一份规则校验后落盘。
  app.put("/api/config", async (c) => {
    const parsed = await readJsonBody(c)
    if ("response" in parsed) return parsed.response
    const body = parsed.body
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return c.json({ error: "invalid_body", message: "请求体必须是一个 JSON 对象" }, 400)
    }
    const patch = body as Record<string, unknown>
    const problems = validatePatch(patch)
    if (problems.length > 0) {
      return c.json(
        { error: "validation_failed", message: "配置校验不通过", fields: problems },
        400,
      )
    }
    try {
      const result = await controller.applyPatch(patch)
      return c.json({
        ok: true,
        restartRequired: result.restartRequired,
        fields: configView(controller),
      })
    } catch (error) {
      return c.json(
        {
          error: "write_failed",
          message: error instanceof Error ? error.message : String(error),
        },
        500,
      )
    }
  })
}
