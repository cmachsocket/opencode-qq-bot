import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ConfigController } from "../src/config/live"
import { ConfigStore } from "../src/config/store"
import { type Logger } from "../src/logger"
import { ChatOverrides } from "../src/overrides"
import { createPanelApp } from "../src/panel/api"
import { PanelAuth } from "../src/panel/auth"
import { PanelRuntime } from "../src/panel/runtime"
import { ToolPolicy } from "../src/tools/policy"

// 文档锁要能单独模拟失败：锁文件建不出来时（权限不足、目录只读）保存要能降级。
vi.mock("../src/state-lock", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/state-lock")>()
  return { ...actual, acquireStateLock: vi.fn(actual.acquireStateLock) }
})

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
let controller: ConfigController
let runtime: PanelRuntime
let app: ReturnType<typeof createPanelApp>

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "qq-panel-docs-"))
  await mkdir(join(root, "config"), { recursive: true })
  const store = new ConfigStore(join(root, "config.json"), logger)
  await store.write({
    napcat: { url: "ws://127.0.0.1:3001", token: "napcat-secret" },
    panel: { token: PANEL_SECRET },
  })
  controller = new ConfigController({ store, logger })
  const config = await controller.load()
  runtime = new PanelRuntime({
    config,
    home: { directory: root },
    logger,
    version: "test",
    lockHeld: () => false,
  })
  // 运行时句柄：面板保存后要靠它确认新配置已经热加载。
  runtime.attach({
    overrides: new ChatOverrides(join(root, "config", "chat-overrides.json"), logger, {
      home: root,
    }),
    policy: new ToolPolicy(join(root, "config", "tool-profiles.json"), logger),
  })
  // 会话覆盖只对放行的聊天可写：默认放行这两个聊天，其余测试另说。
  setAccess([100], [200])
  app = createPanelApp({
    auth: new PanelAuth(TOKEN),
    controller,
    runtime,
    models: { list: async () => [] },
    tools: { list: async () => [] },
  })
})

/** 把准入名单换成给定的放行目标。 */
function setAccess(groups: number[], users: number[], allowAllWhenEmpty = false): void {
  runtime.config = {
    ...runtime.config,
    access: {
      allow: { groups, users },
      deny: { groups: [], users: [] },
      allowAllWhenEmpty,
    },
  }
}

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

/** 读一个 JSON 文件。 */
async function readJson(path: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>
}

describe("独立配置文件的鉴权", () => {
  it("未授权时两个接口都返回 401", async () => {
    expect((await app.request("/api/chat-overrides")).status).toBe(401)
    expect((await app.request("/api/tool-profiles")).status).toBe(401)
    expect((await put("/api/chat-overrides", { chats: {} }, {})).status).toBe(401)
    expect((await put("/api/tool-profiles", { chats: {} }, {})).status).toBe(401)
  })

  it("令牌不对时返回 401", async () => {
    const response = await app.request("/api/chat-overrides", {
      headers: { Authorization: "Bearer wrong" },
    })
    expect(response.status).toBe(401)
  })

  it("跨站的写请求被拒绝", async () => {
    const response = await put(
      "/api/chat-overrides",
      { chats: {} },
      { ...auth, Origin: "http://evil.example" },
    )
    expect(response.status).toBe(403)
  })

  it("带令牌的读请求放行", async () => {
    expect((await app.request("/api/chat-overrides", { headers: auth })).status).toBe(200)
    expect((await app.request("/api/tool-profiles", { headers: auth })).status).toBe(200)
  })
})

describe("会话覆盖", () => {
  it("返回文件位置、生效值与文件值", async () => {
    await writeFile(
      join(root, "config", "chat-overrides.json"),
      JSON.stringify({ chats: { "group:100": { wake: "mention" } } }),
    )
    const response = await app.request("/api/chat-overrides", { headers: auth })
    const body = (await response.json()) as {
      path: string
      exists: boolean
      value: { chats: Record<string, { wake?: string }> }
      fileValue: unknown
    }
    expect(body.path).toBe(join(root, "config", "chat-overrides.json"))
    expect(body.exists).toBe(true)
    expect(body.value.chats["group:100"]?.wake).toBe("mention")
    expect(body.fileValue).toMatchObject({ chats: { "group:100": { wake: "mention" } } })
  })

  it("保存后落盘、权限是 0600、并留下备份", async () => {
    const response = await put("/api/chat-overrides", {
      chats: { "group:100": { wake: "all", agent: "build" } },
    })
    expect(response.status).toBe(200)
    const body = (await response.json()) as { restartRequired: boolean; note: string }
    expect(body.restartRequired).toBe(false)
    expect(body.note).toContain("无需重启")
    const path = join(root, "config", "chat-overrides.json")
    expect(await readJson(path)).toEqual({
      chats: { "group:100": { wake: "all", agent: "build" } },
    })
    expect((await stat(path)).mode & 0o777).toBe(0o600)
    // 再存一次：上一份内容留在 .bak 里。
    await put("/api/chat-overrides", { chats: { "group:100": { wake: "none" } } })
    expect(await readJson(`${path}.bak`)).toEqual({
      chats: { "group:100": { wake: "all", agent: "build" } },
    })
    expect((await stat(`${path}.bak`)).mode & 0o777).toBe(0o600)
  })

  it("保存后运行时立刻用上新的覆盖", async () => {
    await put("/api/chat-overrides", {
      chats: { "private:200": { "proactive.enabled": true } },
    })
    const live = await runtime.handles.overrides?.current()
    expect(live?.chats["private:200"]?.["proactive.enabled"]).toBe(true)
  })

  it("锁文件建不出来时降级为无锁写入", async () => {
    const { acquireStateLock } = await import("../src/state-lock")
    vi.mocked(acquireStateLock).mockRejectedValueOnce(
      Object.assign(new Error("permission denied"), { code: "EACCES" }),
    )

    const response = await put("/api/chat-overrides", {
      chats: { "group:100": { wake: "all" } },
    })

    // 锁只是防并发丢改动：拿不到锁不该让保存整个不可用。
    expect(response.status).toBe(200)
    expect(await readJson(join(root, "config", "chat-overrides.json"))).toEqual({
      chats: { "group:100": { wake: "all" } },
    })
  })

  it("收集窗口也能从面板保存", async () => {
    const response = await put("/api/chat-overrides", {
      chats: { "group:100": { "collect.groupMs": 30_000 } },
    })
    expect(response.status).toBe(200)
    expect(await readJson(join(root, "config", "chat-overrides.json"))).toEqual({
      chats: { "group:100": { "collect.groupMs": 30_000 } },
    })
  })

  it("忽略前缀也能从面板保存", async () => {
    const response = await put("/api/chat-overrides", {
      chats: { "group:100": { "wake.ignorePrefixes": ["!", "bot,"] } },
    })
    expect(response.status).toBe(200)
    expect(await readJson(join(root, "config", "chat-overrides.json"))).toEqual({
      chats: { "group:100": { "wake.ignorePrefixes": ["!", "bot,"] } },
    })
  })

  it("聊天键不合法时给出具体到字段的原因", async () => {
    const response = await put("/api/chat-overrides", { chats: { abc: { wake: "all" } } })
    expect(response.status).toBe(400)
    const body = (await response.json()) as {
      error: string
      fields: Array<{ path: string; message: string }>
    }
    expect(body.error).toBe("validation_failed")
    expect(body.fields[0]?.path).toBe("chats.abc")
    expect(body.fields[0]?.message).toContain("group:")
    // 文件不该被写坏。
    await expect(stat(join(root, "config", "chat-overrides.json"))).rejects.toThrow()
  })

  it("单个字段写错只忽略这一项，其余照常生效", async () => {
    const response = await put("/api/chat-overrides", {
      chats: { "group:100": { wake: "不存在的模式", agent: "build" } },
    })
    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      warnings: string[]
      document: { value: { chats: Record<string, Record<string, unknown>> } }
    }
    expect(body.warnings.join("；")).toContain("wake")
    expect(body.document.value.chats["group:100"]).toEqual({ agent: "build" })
    expect(await readJson(join(root, "config", "chat-overrides.json"))).toEqual({
      chats: { "group:100": { agent: "build" } },
    })
  })

  it("未知字段被忽略并告警", async () => {
    const response = await put("/api/chat-overrides", {
      chats: { "group:100": { wakee: "all" } },
    })
    expect(response.status).toBe(200)
    const body = (await response.json()) as { warnings: string[] }
    expect(body.warnings.join("；")).toContain("wakee")
  })

  it("可以删掉一个聊天的覆盖", async () => {
    await put("/api/chat-overrides", { chats: { "group:100": { wake: "all" } } })
    const response = await put("/api/chat-overrides", { chats: { "group:100": null } })
    expect(response.status).toBe(200)
    expect(await readJson(join(root, "config", "chat-overrides.json"))).toEqual({ chats: {} })
  })

  it("只提交改动，没提到的字段保持原样", async () => {
    await put("/api/chat-overrides", {
      chats: { "group:100": { wake: "all" }, "private:200": { agent: "build" } },
    })
    await put("/api/chat-overrides", { chats: { "group:100": { agent: "ops" } } })
    expect(await readJson(join(root, "config", "chat-overrides.json"))).toEqual({
      chats: { "group:100": { wake: "all", agent: "ops" }, "private:200": { agent: "build" } },
    })
  })

  it("命中已知凭证的字段不回显", async () => {
    await writeFile(
      join(root, "config", "chat-overrides.json"),
      JSON.stringify({ chats: { "group:100": { soulPath: `/tmp/${PANEL_SECRET}/soul.md` } } }),
    )
    const response = await app.request("/api/chat-overrides", { headers: auth })
    const text = await response.text()
    expect(text).not.toContain(PANEL_SECRET)
    const body = JSON.parse(text) as { masked: string[] }
    expect(body.masked).toContain("chats.group:100.soulPath")
  })

  it("不能靠清空字段来新建一条覆盖", async () => {
    const response = await put("/api/chat-overrides", {
      chats: { "group:100": { wake: null, agent: null } },
    })
    expect(response.status).toBe(400)
    const body = (await response.json()) as {
      fields: Array<{ path: string; message: string }>
    }
    expect(body.fields[0]?.path).toBe("chats.group:100")
    expect(body.fields[0]?.message).toContain("不存在")
  })

  it("删掉已有覆盖的最后一项时整条被移除", async () => {
    await put("/api/chat-overrides", { chats: { "group:100": { wake: "all" } } })
    const response = await put("/api/chat-overrides", { chats: { "group:100": { wake: null } } })
    expect(response.status).toBe(200)
    expect(await readJson(join(root, "config", "chat-overrides.json"))).toEqual({ chats: {} })
  })

  it("保存时保留文件里的其他顶层键", async () => {
    await writeFile(
      join(root, "config", "chat-overrides.json"),
      JSON.stringify({ version: 2, comment: "保留我", chats: { "group:100": { wake: "all" } } }),
    )
    const response = await put("/api/chat-overrides", {
      chats: { "group:100": { agent: "build" } },
    })
    expect(response.status).toBe(200)
    expect(await readJson(join(root, "config", "chat-overrides.json"))).toEqual({
      version: 2,
      comment: "保留我",
      chats: { "group:100": { wake: "all", agent: "build" } },
    })
  })

  it("并发保存不会互相覆盖", async () => {
    const responses = await Promise.all([
      put("/api/chat-overrides", { chats: { "group:100": { wake: "all" } } }),
      put("/api/chat-overrides", { chats: { "private:200": { wake: "none" } } }),
    ])
    expect(responses.map((response) => response.status)).toEqual([200, 200])
    expect(await readJson(join(root, "config", "chat-overrides.json"))).toEqual({
      chats: { "group:100": { wake: "all" }, "private:200": { wake: "none" } },
    })
  })

  it("选前缀唤醒却不写前缀时保存被拒绝", async () => {
    const response = await put("/api/chat-overrides", {
      chats: { "group:100": { wake: "prefix", "wake.prefixes": [] } },
    })
    expect(response.status).toBe(400)
    const body = (await response.json()) as { fields: Array<{ path: string }> }
    expect(body.fields[0]?.path).toBe("chats.group:100.wake.prefixes")
  })
})

describe("会话覆盖与准入放行", () => {
  it("返回当前放行的聊天", async () => {
    setAccess([100], [200])
    const response = await app.request("/api/chat-overrides", { headers: auth })
    const body = (await response.json()) as {
      admitted: { keys: string[]; allowAll: boolean }
    }
    expect(body.admitted.keys).toEqual(["group:100", "private:200"])
    expect(body.admitted.allowAll).toBe(false)
  })

  it("还没放行的条目原样留着，等它被放行时接着用", async () => {
    setAccess([100], [])
    await writeFile(
      join(root, "config", "chat-overrides.json"),
      JSON.stringify({ chats: { "private:999": { wake: "all" } } }),
    )
    const response = await put("/api/chat-overrides", {
      chats: { "group:100": { wake: "mention" } },
    })
    expect(response.status).toBe(200)
    // 没放行的聊天不动：既不被删掉，也不被改写。
    expect(await readJson(join(root, "config", "chat-overrides.json"))).toEqual({
      chats: { "private:999": { wake: "all" }, "group:100": { wake: "mention" } },
    })
  })

  it("没放行的聊天拒绝写入覆盖", async () => {
    setAccess([100], [])
    const response = await put("/api/chat-overrides", {
      chats: { "private:200": { wake: "mention" } },
    })
    expect(response.status).toBe(400)
    const body = (await response.json()) as {
      fields: Array<{ path: string; message: string }>
    }
    expect(body.fields[0]?.path).toBe("chats.private:200")
    expect(body.fields[0]?.message).toContain("还没放行")
  })

  it("删掉没放行的条目不受放行限制", async () => {
    setAccess([100], [])
    await writeFile(
      join(root, "config", "chat-overrides.json"),
      JSON.stringify({ chats: { "private:999": { wake: "all" } } }),
    )
    const response = await put("/api/chat-overrides", {
      chats: { "private:999": null },
    })
    expect(response.status).toBe(200)
    expect(await readJson(join(root, "config", "chat-overrides.json"))).toEqual({ chats: {} })
  })

  it("名单为空且允许全部放行时，放行范围不做枚举", async () => {
    setAccess([], [], true)
    const response = await app.request("/api/chat-overrides", { headers: auth })
    const body = (await response.json()) as {
      admitted: { keys: string[]; allowAll: boolean }
    }
    expect(body.admitted.allowAll).toBe(true)
    expect(body.admitted.keys).toEqual([])
  })

  it("拒绝名单里的目标不放行", async () => {
    setAccess([100], [])
    runtime.config = {
      ...runtime.config,
      access: {
        allow: { groups: [100], users: [] },
        deny: { groups: [100], users: [] },
        allowAllWhenEmpty: false,
      },
    }
    const response = await app.request("/api/chat-overrides", { headers: auth })
    const body = (await response.json()) as { admitted: { keys: string[] } }
    expect(body.admitted.keys).toEqual([])
  })
})

describe("工具档案", () => {
  it("返回生效值：内置配置档也在里面", async () => {
    const response = await app.request("/api/tool-profiles", { headers: auth })
    const body = (await response.json()) as {
      path: string
      value: { defaultProfile: string; profiles: Record<string, unknown> }
    }
    expect(body.path).toBe(join(root, "config", "tool-profiles.json"))
    expect(body.value.defaultProfile).toBe("chat")
    expect(Object.keys(body.value.profiles)).toContain("admin")
  })

  it("保存后落盘、权限是 0600、并留下备份", async () => {
    const response = await put("/api/tool-profiles", {
      defaultProfile: "readonly",
      profiles: { readonly: { allow: ["read", "grep"], deny: ["qq_send_file"] } },
      chats: { "group:100": "readonly" },
    })
    expect(response.status).toBe(200)
    const body = (await response.json()) as { restartRequired: boolean; note: string }
    expect(body.restartRequired).toBe(false)
    expect(body.note).toContain("无需重启")
    const path = join(root, "config", "tool-profiles.json")
    expect(await readJson(path)).toEqual({
      defaultProfile: "readonly",
      profiles: { readonly: { allow: ["read", "grep"], deny: ["qq_send_file"] } },
    })
    expect((await stat(path)).mode & 0o777).toBe(0o600)
    await put("/api/tool-profiles", { defaultProfile: "chat" })
    expect(await readJson(`${path}.bak`)).toMatchObject({ defaultProfile: "readonly" })
  })

  it("保存后运行时立刻用上新的配置", async () => {
    await put("/api/tool-profiles", {
      profiles: { readonly: { allow: ["read"], deny: [] } },
    })
    const live = await runtime.handles.policy?.current()
    expect(live?.profiles.readonly?.allow).toEqual(["read"])
  })

  it("引用不存在的配置档时给出可读的错误", async () => {
    const response = await put("/api/chat-overrides", {
      chats: { "group:100": { profile: "不存在的档" } },
    })
    expect(response.status).toBe(400)
    const body = (await response.json()) as {
      fields: Array<{ path: string; message: string }>
    }
    expect(body.fields[0]?.path).toBe("chats.group:100.profile")
    expect(body.fields[0]?.message).toContain("不存在的档")
  })

  it("引用真实存在的配置档时保存成功", async () => {
    const response = await put("/api/chat-overrides", {
      chats: { "group:100": { profile: "readonly" } },
    })
    expect(response.status).toBe(200)
    const saved = await readJson(join(root, "config", "chat-overrides.json"))
    expect(saved).toMatchObject({ chats: { "group:100": { profile: "readonly" } } })
  })

  it("运行时还没接好时也能写入配置档", async () => {
    // 档名直接读工具配置文件确认：面板比运行时先监听，不能因为还没接好就拒绝写入。
    runtime.attach({ policy: undefined })
    const response = await put("/api/chat-overrides", {
      chats: { "group:100": { profile: "readonly" } },
    })
    expect(response.status).toBe(200)
  })

  it("配置档不存在时一律拒绝写入", async () => {
    runtime.attach({ policy: undefined })
    const response = await put("/api/chat-overrides", {
      chats: { "group:100": { profile: "没有这一档" } },
    })
    expect(response.status).toBe(400)
    const body = (await response.json()) as {
      fields: Array<{ path: string; message: string }>
    }
    expect(body.fields[0]?.path).toBe("chats.group:100.profile")
    expect(body.fields[0]?.message).toContain("没有这一档")
  })

  it("默认配置档不存在时被拒绝", async () => {
    const response = await put("/api/tool-profiles", { defaultProfile: "没有这一档" })
    expect(response.status).toBe(400)
    const body = (await response.json()) as { fields: Array<{ path: string; message: string }> }
    expect(body.fields[0]?.path).toBe("defaultProfile")
  })

  it("聊天映射段被忽略并给出迁移提示", async () => {
    const response = await put("/api/tool-profiles", { chats: { "群 100": "chat" } })
    expect(response.status).toBe(200)
    const body = (await response.json()) as { warnings: string[] }
    expect(body.warnings.join("\n")).toContain("chat-overrides.json")
    expect(await readJson(join(root, "config", "tool-profiles.json"))).not.toHaveProperty("chats")
  })

  it("配置档名字不合法时被拒绝", async () => {
    const response = await put("/api/tool-profiles", {
      profiles: { "带 空格的档": { allow: [], deny: [] } },
    })
    expect(response.status).toBe(400)
    const body = (await response.json()) as { fields: Array<{ path: string }> }
    expect(body.fields[0]?.path).toBe("profiles.带 空格的档")
  })

  it("内置配置档不能删", async () => {
    const response = await put("/api/tool-profiles", { profiles: { admin: null } })
    expect(response.status).toBe(400)
    const body = (await response.json()) as { fields: Array<{ message: string }> }
    expect(body.fields[0]?.message).toContain("内置")
  })

  it("可以删掉自己的配置档", async () => {
    await put("/api/tool-profiles", {
      profiles: { custom: { allow: ["read"], deny: [] } },
    })
    const response = await put("/api/tool-profiles", { profiles: { custom: null } })
    expect(response.status).toBe(200)
    expect(await readJson(join(root, "config", "tool-profiles.json"))).toMatchObject({
      profiles: {},
    })
  })

  it("工具列表写错时只丢掉这一项并告警", async () => {
    const response = await put("/api/tool-profiles", {
      profiles: { readonly: { allow: ["read", 42], deny: [] } },
    })
    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      warnings: string[]
      document: { value: { profiles: Record<string, { allow: string[] }> } }
    }
    expect(body.warnings.join("；")).toContain("allow")
    expect(body.document.value.profiles.readonly?.allow).toEqual(["read"])
  })

  it("原型上的属性名不能当配置档名", async () => {
    // JSON.parse 会把 __proto__ 变成自有属性，正好复现「面板写进原型属性名」这条路。
    const body = JSON.parse('{"profiles":{"__proto__":{"allow":["read"],"deny":[]}}}')
    const response = await put("/api/tool-profiles", body)
    expect(response.status).toBe(400)
    const payload = (await response.json()) as { fields: Array<{ path: string }> }
    expect(payload.fields[0]?.path).toBe("profiles.__proto__")
  })

  it("不能靠清空字段来新建一个配置档", async () => {
    const response = await put("/api/tool-profiles", {
      profiles: { custom: { allow: null, deny: null } },
    })
    expect(response.status).toBe(400)
    const body = (await response.json()) as {
      fields: Array<{ path: string; message: string }>
    }
    expect(body.fields[0]?.path).toBe("profiles.custom")
    expect(body.fields[0]?.message).toContain("不存在")
  })

  it("保存时保留文件里的其他顶层键", async () => {
    await writeFile(
      join(root, "config", "tool-profiles.json"),
      JSON.stringify({ version: 2, comment: "保留我", profiles: { custom: { allow: ["read"] } } }),
    )
    const response = await put("/api/tool-profiles", {
      profiles: { custom: { allow: ["read", "grep"] } },
    })
    expect(response.status).toBe(200)
    const saved = await readJson(join(root, "config", "tool-profiles.json"))
    expect(saved.version).toBe(2)
    expect(saved.comment).toBe("保留我")
  })

  it("默认配置档可以置空，回到内置默认", async () => {
    await put("/api/tool-profiles", { defaultProfile: "readonly" })
    const response = await put("/api/tool-profiles", { defaultProfile: null })
    expect(response.status).toBe(200)
    const saved = await readJson(join(root, "config", "tool-profiles.json"))
    expect(saved.defaultProfile).toBeUndefined()
  })

  it("并发保存不会互相覆盖", async () => {
    const responses = await Promise.all([
      put("/api/tool-profiles", { profiles: { custom: { allow: ["read"] } } }),
      put("/api/tool-profiles", { defaultProfile: "readonly" }),
    ])
    expect(responses.map((response) => response.status)).toEqual([200, 200])
    const saved = await readJson(join(root, "config", "tool-profiles.json"))
    expect(saved).toMatchObject({
      profiles: { custom: { allow: ["read"] } },
    })
  })
})
