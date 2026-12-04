import { mkdtemp, rm } from "node:fs/promises"
import { randomUUID } from "node:crypto"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { ConfigController } from "../src/config/live"
import { ConfigStore } from "../src/config/store"
import type { Logger } from "../src/logger"
import { createPanelOwner, type PanelOwner } from "../src/panel/owner"
import { PanelRuntime } from "../src/panel/runtime"

const TOKEN = "panel-token-for-tests"

const logger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
}

/** 找一个没人占用的端口。 */
async function freePort(): Promise<number> {
  const { createServer } = await import("node:http")
  return await new Promise<number>((resolve, reject) => {
    const probe = createServer()
    probe.on("error", reject)
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address()
      const port = typeof address === "object" && address !== null ? address.port : 0
      probe.close(() => resolve(port))
    })
  })
}

let root: string
let controller: ConfigController
let runtime: PanelRuntime
let owner: PanelOwner
let port: number

/** 用当前配置与运行时组装一份面板参数。 */
function options(): Parameters<PanelOwner["ensure"]>[0] {
  return {
    controller,
    runtime,
    models: { list: async () => [] },
    tools: { list: async () => [] },
    logger,
  }
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "qq-panel-owner-"))
  port = await freePort()
  const store = new ConfigStore(join(root, `config-${randomUUID()}.json`), logger)
  await store.write({
    napcat: { url: "ws://127.0.0.1:3001", token: "napcat-secret" },
    access: { allow: { groups: [123] } },
    panel: { enabled: true, host: "127.0.0.1", port, token: TOKEN },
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
  owner = createPanelOwner()
})

afterEach(async () => {
  await owner.release({}).catch(() => {})
  await rm(root, { recursive: true, force: true })
})

describe("面板属主", () => {
  it("同一个进程里只保留一个面板服务", async () => {
    const first = {}
    const second = {}
    await owner.ensure(options(), first)
    expect(owner.provider()).toBe(first)
    const response = await fetch(`http://127.0.0.1:${port}/`)
    expect(response.status).toBe(200)

    // 换一个持有者：旧服务先关掉，新服务再占同一个端口。
    await owner.ensure(options(), second)
    expect(owner.provider()).toBe(second)
    const after = await fetch(`http://127.0.0.1:${port}/`)
    expect(after.status).toBe(200)
  })

  it("只有当前持有者能释放面板", async () => {
    const holder = {}
    await owner.ensure(options(), holder)
    await expect(owner.release({})).resolves.toBe(false)
    const response = await fetch(`http://127.0.0.1:${port}/`)
    expect(response.status).toBe(200)

    await expect(owner.release(holder)).resolves.toBe(true)
    await expect(fetch(`http://127.0.0.1:${port}/`)).rejects.toThrow()
  })

  it("换持有者时保留登录会话", async () => {
    const first = {}
    await owner.ensure(options(), first)
    const sessions = owner.sessions()
    expect(sessions).toBeDefined()
    await owner.ensure(options(), {})
    expect(owner.sessions()).toBe(sessions)
  })

  it("把面板状态写进运行时", async () => {
    expect(runtime.panelState).toBe("starting")
    await owner.ensure(options(), {})
    expect(runtime.panelState).toBe("ready")
  })

  it("端口被占用时标记为不可用并说明原因", async () => {
    const { createServer } = await import("node:http")
    const blocker = createServer()
    await new Promise<void>((resolve) => blocker.listen(port, "127.0.0.1", resolve))
    try {
      await expect(
        owner.ensure({ ...options(), retry: { times: 0, intervalMs: 0 } }, {}),
      ).rejects.toThrow()
      expect(runtime.panelState).toBe("unavailable")
      expect(runtime.panelReason).toContain("不可用")
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()))
    }
  })
})
