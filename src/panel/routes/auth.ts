/**
 * 登录接口。
 *
 * 用令牌换会话 Cookie：浏览器之后自动带上这个 Cookie。
 */

import { setCookie } from "hono/cookie"
import type { Hono } from "hono"
import { SESSION_COOKIE, type PanelAuth } from "../auth"
import { readJson } from "../http"

export function installAuthRoutes(app: Hono, auth: PanelAuth): void {
  // 用令牌换会话 Cookie。
  app.post("/api/login", async (c) => {
    const body = await readJson(c.req.raw)
    const token =
      body && typeof body === "object" && !Array.isArray(body)
        ? (body as Record<string, unknown>).token
        : undefined
    if (typeof token !== "string" || !auth.matches(token)) {
      return c.json({ error: "invalid_token", message: "令牌不正确" }, 401)
    }
    setCookie(c, SESSION_COOKIE, auth.issue(), {
      httpOnly: true,
      sameSite: "Strict",
      path: "/",
      maxAge: 60 * 60 * 24 * 30,
    })
    return c.json({ ok: true })
  })
}
