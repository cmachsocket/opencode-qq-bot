/**
 * 会话覆盖与工具档案的接口：生效值、文件值与保存。
 */

import type { Hono } from "hono"
import {
  readChatOverrides,
  readToolProfiles,
  saveChatOverrides,
  saveToolProfiles,
} from "../documents"
import { readJsonBody } from "../http"
import type { PanelAppOptions } from "../options"

export function installDocumentRoutes(app: Hono, options: PanelAppOptions): void {
  const { runtime } = options

  // 会话覆盖文件：生效值、文件值与告警。
  app.get("/api/chat-overrides", async (c) => {
    return c.json(await readChatOverrides(runtime))
  })

  // 保存会话覆盖：稀疏改动，校验在服务端做。
  app.put("/api/chat-overrides", async (c) => {
    const parsed = await readJsonBody(c)
    if ("response" in parsed) return parsed.response
    const { problems, result } = await saveChatOverrides(runtime, parsed.body)
    if (!result) {
      return c.json(
        { error: "validation_failed", message: "会话覆盖校验不通过", fields: problems },
        400,
      )
    }
    return c.json({ ok: true, ...result })
  })

  // 工具配置文件：生效值、文件值与告警。
  app.get("/api/tool-profiles", async (c) => {
    return c.json(await readToolProfiles(runtime))
  })

  // 保存工具配置：稀疏改动，校验在服务端做。
  app.put("/api/tool-profiles", async (c) => {
    const parsed = await readJsonBody(c)
    if ("response" in parsed) return parsed.response
    const { problems, result } = await saveToolProfiles(runtime, parsed.body)
    if (!result) {
      return c.json(
        { error: "validation_failed", message: "工具配置校验不通过", fields: problems },
        400,
      )
    }
    return c.json({ ok: true, ...result })
  })
}
