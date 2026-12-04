/**
 * 用户档案的接口：列出、下载原文与上传覆盖。
 */

import type { Hono } from "hono"
import { isTargetAllowed } from "../../access"
import { parseTargetKey } from "../../chat"
import { readJsonBody } from "../http"
import type { PanelAppOptions } from "../options"
import { listUserMd, readUserMdText, saveUserMd, userMdFilename } from "../user-md"

export function installUserMdRoutes(app: Hono, options: PanelAppOptions): void {
  const { runtime } = options

  // 用户档案：每个聊天一份，面板里可上传。
  app.get("/api/user-md", async (c) => {
    return c.json(await listUserMd(runtime))
  })

  // 下载档案原文：面板里显示的是掩码过的正文，这里给的是原文件。
  app.get("/api/user-md/file", async (c) => {
    const chat = c.req.query("chat") ?? ""
    const target = parseTargetKey(chat)
    if (!target) {
      return c.json(
        {
          error: "validation_failed",
          message: "用户档案校验不通过",
          fields: [{ path: "chat", message: "聊天键必须是 group:<群号> 或 private:<账号>" }],
        },
        400,
      )
    }
    // 和上传一样只认已放行的聊天：写不进去的聊天也读不出来。
    if (!isTargetAllowed(runtime.config.access, target, runtime.config.ownerQQ)) {
      return c.json(
        { error: "forbidden", message: "这个聊天还没放行：先在准入名单里放行，再下载档案" },
        403,
      )
    }
    const text = await readUserMdText(runtime, target)
    if (text === undefined) {
      return c.json({ error: "not_found", message: "这个聊天还没有 USER.md" }, 404)
    }
    return c.body(text, 200, {
      "Content-Type": "text/markdown; charset=utf-8",
      "Content-Disposition": `attachment; filename="${userMdFilename(target)}"`,
    })
  })

  // 上传用户档案：整份覆盖，只写已放行的聊天。
  app.put("/api/user-md", async (c) => {
    const parsed = await readJsonBody(c)
    if ("response" in parsed) return parsed.response
    try {
      const { problems, result } = await saveUserMd(runtime, parsed.body)
      if (!result) {
        return c.json(
          { error: "validation_failed", message: "用户档案校验不通过", fields: problems },
          400,
        )
      }
      return c.json({ ok: true, ...result })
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
