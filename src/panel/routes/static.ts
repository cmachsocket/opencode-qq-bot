/**
 * 静态资源与单页应用。
 */

import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { serveStatic } from "@hono/node-server/serve-static"
import type { Hono } from "hono"
import type { PanelAppOptions } from "../options"

export function installStatic(app: Hono, options: PanelAppOptions): void {
  if (!options.staticDir) return
  const root = options.staticDir
  app.use("/*", serveStatic({ root, rewriteRequestPath: (path) => path }))
  app.notFound(async (c) => {
    if (c.req.path.startsWith("/api/")) {
      return c.json({ error: "not_found", message: "接口不存在" }, 404)
    }
    const index = join(root, "index.html")
    try {
      const html = await readFile(index, "utf8")
      return c.html(html)
    } catch {
      return c.text("前端构建产物不存在：请先执行 bun run web:build", 404)
    }
  })
}
