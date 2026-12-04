/**
 * 面板的 HTTP 接口。
 *
 * 鉴权两条路：`Authorization: Bearer <token>` 供命令行与 curl 用，
 * 浏览器先 `POST /api/login` 换会话 Cookie，之后自动带上。
 */

import { Hono } from "hono"
import { installSecurity } from "./middleware"
import type { PanelAppOptions } from "./options"
import { installAuthRoutes } from "./routes/auth"
import { installConfigRoutes } from "./routes/config"
import { installDocumentRoutes } from "./routes/documents"
import { installRuntimeRoutes } from "./routes/runtime"
import { installStatic } from "./routes/static"
import { installUserMdRoutes } from "./routes/user-md"

export type { PanelAppOptions } from "./options"

/** 构造面板应用。 */
export function createPanelApp(options: PanelAppOptions): Hono {
  const app = new Hono()

  // 安全中间件先装：后面的接口都受它约束。
  installSecurity(app, options.auth)
  installAuthRoutes(app, options.auth)
  installConfigRoutes(app, options)
  installDocumentRoutes(app, options)
  installUserMdRoutes(app, options)
  installRuntimeRoutes(app, options)
  // 静态资源放在最后：前面的接口没匹配上才轮到它。
  installStatic(app, options)

  return app
}
