import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { ConfigController } from "../src/config/live"
import { ConfigStore } from "../src/config/store"
import { type Logger } from "../src/logger"
import { createPanelApp } from "../src/panel/api"
import { PanelAuth } from "../src/panel/auth"
import { PanelRuntime } from "../src/panel/runtime"

const TOKEN = "panel-token-for-tests"
/** 放在配置里的面板令牌：面板不回显它。 */
const PANEL_SECRET = "panel-secret-token-123456"

const logger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
}

let root: string
let runtime: PanelRuntime
let app: ReturnType<typeof createPanelApp>

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "qq-panel-user-md-"))
  await mkdir(join(root, "config"), { recursive: true })
  const store = new ConfigStore(join(root, "config.json"), logger)
  await store.write({
    napcat: { url: "ws://127.0.0.1:3001", token: "napcat-secret" },
    panel: { token: PANEL_SECRET },
    access: { allow: { groups: [100], users: [200] } },
  })
  const controller = new ConfigController({ store, logger })
  const config = await controller.load()
  runtime = new PanelRuntime({
    config,
    home: { directory: root },
    logger,
    version: "test",
    lockHeld: () => false,
  })
  app = createPanelApp({
    auth: new PanelAuth(TOKEN),
    controller,
    runtime,
    models: { list: async () => [] },
    tools: { list: async () => [] },
  })
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

/** 带令牌的请求头。 */
const auth = { Authorization: `Bearer ${TOKEN}` }

/** JSON 写请求。 */
function put(path: string, body: unknown, headers: Record<string, string> = auth) {
  return app.request(path, {
    method: "PUT",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  })
}

/** 档案列表的返回。 */
interface ArchiveView {
  chat: string
  path: string
  exists: boolean
  bytes: number
  admitted: boolean
  content?: string
  oversized?: boolean
}

async function list(): Promise<ArchiveView[]> {
  const response = await app.request("/api/user-md", { headers: auth })
  const body = (await response.json()) as { chats: ArchiveView[] }
  return body.chats
}

describe("用户档案接口的鉴权", () => {
  it("未授权时两个接口都返回 401", async () => {
    expect((await app.request("/api/user-md")).status).toBe(401)
    expect((await put("/api/user-md", { chat: "group:100", content: "档案" }, {})).status).toBe(401)
  })

  it("跨站的写请求被拒绝", async () => {
    const response = await put(
      "/api/user-md",
      { chat: "group:100", content: "档案" },
      { ...auth, Origin: "http://evil.example" },
    )
    expect(response.status).toBe(403)
  })
})

describe("用户档案列表", () => {
  it("列出当前放行的聊天", async () => {
    const chats = await list()
    expect(chats.map((item) => item.chat)).toEqual(["group:100", "private:200"])
    expect(chats.every((item) => item.admitted)).toBe(true)
    expect(chats.every((item) => !item.exists)).toBe(true)
  })

  it("磁盘上已经写好的档案原样列出，没放行的只标出来、不给正文", async () => {
    await mkdir(join(root, "chats", "group-999"), { recursive: true })
    await writeFile(join(root, "chats", "group-999", "USER.md"), "手写的档案", "utf8")
    const chats = await list()
    const parked = chats.find((item) => item.chat === "group:999")
    expect(parked?.exists).toBe(true)
    expect(parked?.admitted).toBe(false)
    // 没放行的聊天只报元信息：正文不给。
    expect(parked?.content).toBeUndefined()
  })

  it("过大的档案只报元信息，不回传正文", async () => {
    await mkdir(join(root, "chats", "group-100"), { recursive: true })
    await writeFile(join(root, "chats", "group-100", "USER.md"), "字".repeat(64 * 1024 + 1), "utf8")
    const item = (await list()).find((entry) => entry.chat === "group:100")
    expect(item?.oversized).toBe(true)
    expect(item?.content).toBeUndefined()
  })

  it("列表里带上单份档案的上限", async () => {
    const response = await app.request("/api/user-md", { headers: auth })
    const body = (await response.json()) as { maxBytes: number }
    expect(body.maxBytes).toBe(64 * 1024)
  })

  it("档案里的已知凭证不回显", async () => {
    await mkdir(join(root, "chats", "group-100"), { recursive: true })
    await writeFile(join(root, "chats", "group-100", "USER.md"), `令牌：${PANEL_SECRET}`, "utf8")
    const chats = await list()
    const item = chats.find((entry) => entry.chat === "group:100")
    expect(item?.content).not.toContain(PANEL_SECRET)
    expect(item?.content).toContain("[REDACTED]")
  })
})

describe("下载用户档案", () => {
  it("返回档案原文并带上下载文件名", async () => {
    await mkdir(join(root, "chats", "group-100"), { recursive: true })
    await writeFile(join(root, "chats", "group-100", "USER.md"), "称呼：老王", "utf8")
    const response = await app.request("/api/user-md/file?chat=group:100", { headers: auth })
    expect(response.status).toBe(200)
    expect(response.headers.get("Content-Type")).toContain("text/markdown")
    expect(response.headers.get("Content-Disposition")).toContain(
      'attachment; filename="group-100-USER.md"',
    )
    expect(await response.text()).toBe("称呼：老王")
  })

  it("档案里的已知凭证按原文下载，不做掩码", async () => {
    await mkdir(join(root, "chats", "group-100"), { recursive: true })
    await writeFile(join(root, "chats", "group-100", "USER.md"), `令牌：${PANEL_SECRET}`, "utf8")
    const response = await app.request("/api/user-md/file?chat=group:100", { headers: auth })
    expect(await response.text()).toBe(`令牌：${PANEL_SECRET}`)
  })

  it("聊天键不合法时拒绝", async () => {
    const response = await app.request("/api/user-md/file?chat=abc", { headers: auth })
    expect(response.status).toBe(400)
  })

  it("档案不存在时返回 404", async () => {
    const response = await app.request("/api/user-md/file?chat=group:100", { headers: auth })
    expect(response.status).toBe(404)
  })

  it("未授权时不给出档案", async () => {
    const response = await app.request("/api/user-md/file?chat=group:100")
    expect(response.status).toBe(401)
  })

  it("没放行的聊天不给下载", async () => {
    await mkdir(join(root, "chats", "group-999"), { recursive: true })
    await writeFile(join(root, "chats", "group-999", "USER.md"), "手写的档案", "utf8")
    const response = await app.request("/api/user-md/file?chat=group:999", { headers: auth })
    expect(response.status).toBe(403)
    const body = (await response.json()) as { error: string; message: string }
    expect(body.error).toBe("forbidden")
    expect(body.message).toContain("还没放行")
  })
})

describe("上传用户档案", () => {
  it("整份写入聊天目录下的 USER.md", async () => {
    const response = await put("/api/user-md", { chat: "group:100", content: "称呼：老王" })
    expect(response.status).toBe(200)
    const body = (await response.json()) as { ok: boolean; bytes: number; note: string }
    expect(body.ok).toBe(true)
    expect(body.bytes).toBe(Buffer.byteLength("称呼：老王"))
    expect(body.note).toContain("qq_read_user_md")

    const path = join(root, "chats", "group-100", "USER.md")
    expect(await readFile(path, "utf8")).toBe("称呼：老王")
    expect((await stat(path)).mode & 0o777).toBe(0o600)
    expect((await stat(join(root, "chats", "group-100"))).mode & 0o777).toBe(0o700)
  })

  it("上传后列表里能看到内容", async () => {
    await put("/api/user-md", { chat: "group:100", content: "称呼：老王" })
    const item = (await list()).find((entry) => entry.chat === "group:100")
    expect(item?.exists).toBe(true)
    expect(item?.content).toBe("称呼：老王")
  })

  it("没放行的聊天不给写，档案原样留着", async () => {
    const response = await put("/api/user-md", { chat: "group:999", content: "档案" })
    expect(response.status).toBe(400)
    const body = (await response.json()) as { fields: Array<{ path: string; message: string }> }
    expect(body.fields[0]?.path).toBe("chat")
    expect(body.fields[0]?.message).toContain("还没放行")
    expect(existsSync(join(root, "chats", "group-999"))).toBe(false)
  })

  it("聊天键不合法时拒绝", async () => {
    const response = await put("/api/user-md", { chat: "abc", content: "档案" })
    expect(response.status).toBe(400)
    const body = (await response.json()) as { fields: Array<{ path: string }> }
    expect(body.fields[0]?.path).toBe("chat")
  })

  it("内容为空或不是字符串时拒绝", async () => {
    const empty = await put("/api/user-md", { chat: "group:100", content: "   " })
    expect(empty.status).toBe(400)
    const wrong = await put("/api/user-md", { chat: "group:100", content: 42 })
    expect(wrong.status).toBe(400)
  })

  it("内容太大时拒绝", async () => {
    const response = await put("/api/user-md", {
      chat: "group:100",
      content: "字".repeat(64 * 1024 + 1),
    })
    expect(response.status).toBe(400)
    const body = (await response.json()) as { fields: Array<{ path: string; message: string }> }
    expect(body.fields[0]?.path).toBe("content")
    expect(body.fields[0]?.message).toContain("64 KiB")
  })

  it("只接受 JSON 请求体", async () => {
    const response = await app.request("/api/user-md", {
      method: "PUT",
      headers: { ...auth, "Content-Type": "application/xml" },
      body: "<user-md/>",
    })
    expect(response.status).toBe(415)
  })
})
