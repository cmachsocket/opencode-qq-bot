/**
 * 面板的安全中间件。
 *
 * 安全头、Origin 校验、CSRF 与鉴权都在这里装一次。
 */

import type { Hono } from "hono"
import { getCookie } from "hono/cookie"
import { csrf } from "hono/csrf"
import { secureHeaders } from "hono/secure-headers"
import { SESSION_COOKIE, type PanelAuth } from "./auth"

/** 安全的方法：不需要 CSRF 校验。 */
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"])

/** 装上安全头、Origin 校验、CSRF 与鉴权。 */
export function installSecurity(app: Hono, auth: PanelAuth): void {
  // 静态资源带安全响应头：面板是本地工具，但浏览器照样要按 CSP 走。
  app.use(
    "*",
    secureHeaders({
      contentSecurityPolicy: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", "data:"],
        fontSrc: ["'self'", "data:"],
        connectSrc: ["'self'"],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        frameAncestors: ["'none'"],
      },
      // 面板走本机 http，HSTS 没有意义。
      strictTransportSecurity: false,
    }),
  )

  // 写接口校验 Origin：带 Origin 的请求必须同源。
  // 带会话 Cookie 的请求必须带 Origin：Cookie 会被浏览器自动带上，
  // 没有 Origin 的请求才可能是脚本伪造的。Bearer 令牌走命令行，不带 Origin 是正常的。
  app.use("/api/*", async (c, next) => {
    if (SAFE_METHODS.has(c.req.method)) return await next()
    const origin = c.req.header("Origin")
    let expected = ""
    try {
      expected = new URL(c.req.url).origin
    } catch {
      expected = ""
    }
    if (origin) {
      if (origin !== expected) {
        return c.json({ error: "forbidden", message: "跨站请求已被拒绝" }, 403)
      }
    } else if (getCookie(c, SESSION_COOKIE)) {
      return c.json({ error: "forbidden", message: "缺少 Origin 头，请求已被拒绝" }, 403)
    }
    return await next()
  })
  // 表单类内容类型再过一遍 hono 自带的 CSRF 校验。
  app.use("/api/*", csrf({ origin: (origin, c) => origin === new URL(c.req.url).origin }))

  // 鉴权：Bearer 令牌或会话 Cookie。
  app.use("/api/*", async (c, next) => {
    if (c.req.path === "/api/login") return await next()
    const header = c.req.header("Authorization")
    if (header?.startsWith("Bearer ")) {
      if (auth.matches(header.slice("Bearer ".length).trim())) return await next()
      return c.json({ error: "unauthorized", message: "令牌不正确" }, 401)
    }
    if (auth.valid(getCookie(c, SESSION_COOKIE))) return await next()
    return c.json({ error: "unauthorized", message: "未授权：请先登录" }, 401)
  })
}
