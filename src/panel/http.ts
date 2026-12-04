/**
 * 面板的 HTTP 小工具。
 */

import type { Context } from "hono"

/** 读取 JSON 请求体；解析失败返回 undefined。 */
export async function readJson(request: Request): Promise<unknown> {
  try {
    return await request.json()
  } catch {
    return undefined
  }
}

/** 读 JSON 请求体的结果：要么拿到正文，要么拿到该回应的响应。 */
export type JsonBody = { body: unknown } | { response: Response }

/**
 * 读 JSON 请求体。
 *
 * 内容类型不是 JSON 就回 415；解析失败返回 undefined 由调用方自己判断。
 */
export async function readJsonBody(c: Context): Promise<JsonBody> {
  const contentType = c.req.header("Content-Type") ?? ""
  if (!contentType.toLowerCase().includes("application/json")) {
    return {
      response: c.json({ error: "unsupported_media_type", message: "只接受 JSON 请求体" }, 415),
    }
  }
  return { body: await readJson(c.req.raw) }
}
