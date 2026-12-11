/**
 * 面板重启：集成用例。
 *
 * 跑的是真的插件入口与真的面板 HTTP 服务，假的只有传输层（`@naplink/naplink`）与宿主接口。
 *
 * 重启要保住面板：服务锁从上一代传到下一代，中间不放掉，
 * 同进程的其它实例才抢不走这一代的面板。否则面板会被别的实例接管，
 * 页面上永远看着上一轮的陈旧状态。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

vi.mock("@naplink/naplink", () => {
  class NapLink {
    connected = false
    api = {
      getLoginInfo: async () => ({ user_id: 10000 }),
      sendGroupMessage: async () => ({ message_id: 1 }),
      sendPrivateMessage: async () => ({ message_id: 1 }),
    }
    on(): void {}
    off(): void {}
    async connect(): Promise<void> {
      this.connected = true
    }
    isConnected(): boolean {
      return this.connected
    }
    async callApi(): Promise<undefined> {
      return undefined
    }
    dispose(): void {
      this.connected = false
    }
  }
  return { NapLink }
})

import plugin from "../src/index"
import { createLocation, writePluginConfig } from "./plugin-harness"

/** 面板令牌。 */
const TOKEN = "panel-token-for-tests"

/** 面板状态快照里用得上的几项。 */
interface StatusSnapshot {
  startedAt: number
  uptimeMs: number
  runtime: { panel: { lockHeld: boolean; state: string } }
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

/** 带令牌读面板状态；面板没在服务时读不到。 */
async function readStatus(port: number): Promise<StatusSnapshot | undefined> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/status`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    })
    if (!response.ok) return undefined
    return (await response.json()) as StatusSnapshot
  } catch {
    return undefined
  }
}

/** 等面板状态满足条件；重启期间端口会断开，读不到就继续等。 */
async function waitForStatus(
  port: number,
  check: (status: StatusSnapshot) => boolean,
  timeoutMs = 15_000,
): Promise<StatusSnapshot> {
  const deadline = Date.now() + timeoutMs
  let last: StatusSnapshot | undefined
  while (Date.now() < deadline) {
    const status = await readStatus(port)
    if (status) {
      last = status
      if (check(status)) return status
    }
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error(`等待面板状态超时：${JSON.stringify(last)}`)
}

/** 触发面板重启。 */
async function requestRestart(port: number): Promise<number> {
  const response = await fetch(`http://127.0.0.1:${port}/api/restart`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      Origin: `http://127.0.0.1:${port}`,
      "Sec-Fetch-Site": "same-origin",
    },
  })
  return response.status
}

describe("面板重启", () => {
  let root = ""
  let panelPort = 0
  let previousXdg: string | undefined
  let previousTmp: string | undefined
  let previousRuntime: string | undefined
  const disposers: Array<() => Promise<void> | void> = []

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "qq-bot-restart-"))
    previousXdg = process.env.XDG_DATA_HOME
    previousTmp = process.env.TMPDIR
    previousRuntime = process.env.XDG_RUNTIME_DIR
    // 工作目录、面板服务锁都挪进临时目录：别碰真实环境里的实例。
    process.env.XDG_DATA_HOME = root
    process.env.TMPDIR = root
    process.env.XDG_RUNTIME_DIR = root
    panelPort = await freePort()
    await writePluginConfig(root, {
      panel: { enabled: true, host: "127.0.0.1", port: panelPort, token: TOKEN },
    })
  })

  afterEach(async () => {
    for (const dispose of disposers.splice(0).reverse()) {
      await dispose()
    }
    delete (globalThis as unknown as Record<string, unknown>).__opencodeQQBotHost__
    if (previousXdg === undefined) delete process.env.XDG_DATA_HOME
    else process.env.XDG_DATA_HOME = previousXdg
    if (previousTmp === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = previousTmp
    if (previousRuntime === undefined) delete process.env.XDG_RUNTIME_DIR
    else process.env.XDG_RUNTIME_DIR = previousRuntime
    await rm(root, { recursive: true, force: true })
  })

  it("重启后面板由新一代继续服务，状态是新的", async () => {
    const location = createLocation(join(root, "location-a"))
    disposers.push((await plugin.setup(location.ctx)) as () => Promise<void>)

    const before = await waitForStatus(panelPort, () => true)
    expect(before.runtime.panel.lockHeld).toBe(true)

    const restartAt = Date.now()
    expect(await requestRestart(panelPort)).toBe(202)

    // 新一代的面板：启动时间落在重启之后，运行时间也归零重来。
    const after = await waitForStatus(panelPort, (status) => status.startedAt >= restartAt)
    expect(after.startedAt).toBeGreaterThan(before.startedAt)
    expect(after.uptimeMs).toBeLessThan(60_000)
    expect(after.runtime.panel.lockHeld).toBe(true)
  }, 30_000)

  it("同进程里的其它实例抢不走重启后的面板", async () => {
    const owner = createLocation(join(root, "location-a"))
    disposers.push((await plugin.setup(owner.ctx)) as () => Promise<void>)
    await waitForStatus(panelPort, () => true)

    // 另一个目录的实例：它没有服务锁，只等锁空出来时才接手。
    const sibling = createLocation(join(root, "location-b"))
    disposers.push((await plugin.setup(sibling.ctx)) as () => Promise<void>)

    const restartAt = Date.now()
    expect(await requestRestart(panelPort)).toBe(202)

    // 面板必须由重启后的这一代服务：状态里的启动时间要落在重启之后。
    // 被别的实例接管时看到的是它自己那轮的陈旧启动时间。
    const after = await waitForStatus(panelPort, (status) => status.startedAt >= restartAt)
    expect(after.runtime.panel.lockHeld).toBe(true)
  }, 30_000)
})
