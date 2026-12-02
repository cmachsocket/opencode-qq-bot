/**
 * 两个 location 之间的换手：集成用例。
 *
 * 跑的是真的插件入口（`src/index.ts` 的 setup）：每个 location 各起一个实例，
 * 抢机器级锁、按 location 各注册一份工具与钩子、持锁者换人时交接
 * NapCat 连接与共享运行时。
 *
 * 只有传输层是假的：`@naplink/naplink` 换成进程内的假 NapLink，
 * 机器锁、实例注册表、共享运行时、会话管理器这些全是真代码。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Plugin } from "@opencode/plugin"

/** 假的 NapCat 传输层：连接与事件都留在进程内，方便数连接次数。 */
const naplink = vi.hoisted(() => ({
  instances: [] as Array<{ connectCount: number; disposeCount: number; connected: boolean }>,
}))

vi.mock("@naplink/naplink", () => {
  class NapLink {
    connected = false
    connectCount = 0
    disposeCount = 0
    api = {
      getLoginInfo: async () => ({ user_id: 10000 }),
      sendGroupMessage: async () => ({ message_id: 1 }),
      sendPrivateMessage: async () => ({ message_id: 1 }),
    }
    constructor() {
      naplink.instances.push(this)
    }
    on(): void {}
    off(): void {}
    async connect(): Promise<void> {
      // 跟真 SDK 一样：已经连上了就什么都不做，不会重连。
      if (this.connected) return
      this.connectCount += 1
      this.connected = true
    }
    isConnected(): boolean {
      return this.connected
    }
    async callApi(): Promise<undefined> {
      return undefined
    }
    dispose(): void {
      this.disposeCount += 1
      this.connected = false
    }
  }
  return { NapLink }
})

import plugin from "../src/index"
import { runtimeChannel } from "../src/instance"

/** 运行时快照里跟换手有关的部分。 */
interface ObservedRuntime {
  client: { connected: boolean }
  canSend: () => boolean
}

/** 一个 location 的假宿主：工具表按 location 隔离，各自一份。 */
interface Location {
  directory: string
  ctx: Plugin.Context
  /** 本地服务注册了几批：换代之后会再注册一批。 */
  batches: number
  /** 当前生效的工具数。 */
  liveTools: number
  /** TUI 命令注册了几批。 */
  commandBatches: number
}

/** 造一个 location 的假宿主。 */
function createLocation(directory: string): Location {
  const location: Location = {
    directory,
    ctx: undefined as unknown as Plugin.Context,
    batches: 0,
    liveTools: 0,
    commandBatches: 0,
  }
  const sessions = new Map<string, Record<string, unknown>>()
  const storage = new Map<string, unknown>()
  const tools = new Set<string>()
  let created = 0

  const ctx = {
    location: { directory },
    options: {},
    storage: {
      get: async (key: string) => storage.get(key),
      set: async (key: string, value: unknown) => {
        storage.set(key, value)
      },
      remove: async (key: string) => {
        storage.delete(key)
      },
    },
    session: {
      create: async (input: Record<string, unknown> = {}) => {
        created += 1
        const id = `session-${created}`
        const session = { id, ...input }
        sessions.set(id, session)
        return session
      },
      get: async (input: { sessionID: string }) =>
        sessions.get(input.sessionID) ?? { id: input.sessionID },
      list: async () => ({ data: [] }),
      prompt: async () => {},
      synthetic: async () => {},
      remove: async () => {},
      interrupt: async () => ({ interrupted: true }),
      compact: async () => ({ id: "compaction" }),
      update: async () => {},
      switchAgent: async () => {},
      switchModel: async () => {},
      context: async () => ({}),
      hook: async () => ({ dispose: async () => {} }),
    },
    tool: {
      list: async () => [...tools].map((id) => ({ id })),
      transform: async (fn: (editor: unknown) => unknown) => {
        location.batches += 1
        let namespace = ""
        const added: string[] = []
        const editor = {
          list: () => [],
          get: () => undefined,
          namespace: (input: { name: string }) => {
            namespace = input.name
          },
          add: (tool: { name: string }) => {
            const id = `${namespace}_${tool.name}`
            tools.add(id)
            added.push(id)
            location.liveTools = tools.size
          },
          update: () => {},
          remove: () => {},
        }
        await fn(editor)
        return {
          dispose: async () => {
            for (const id of added) tools.delete(id)
            location.liveTools = tools.size
          },
        }
      },
      hook: async () => ({ dispose: async () => {} }),
    },
    command: {
      list: async () => [],
      transform: async (fn: (editor: { add: (command: unknown) => void }) => unknown) => {
        location.commandBatches += 1
        const added: unknown[] = []
        await fn({ add: (command) => added.push(command) })
        return { dispose: async () => {} }
      },
    },
    event: {
      // 订阅一直挂着，直到宿主 abort：这样不会有事件，也不会有重连噪声。
      subscribe: async function* (input: { signal?: AbortSignal }) {
        await new Promise<void>((resolve) => {
          const signal = input.signal
          if (!signal || signal.aborted) return resolve()
          signal.addEventListener("abort", () => resolve(), { once: true })
        })
      },
    },
    model: {
      list: async () => ({ data: [] }),
      default: async () => ({ data: null }),
    },
  }
  location.ctx = ctx as unknown as Plugin.Context
  return location
}

/** 等一个条件成立；超时还没成立就失败。 */
async function waitFor(check: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error("等待条件成立超时")
}

describe("两个 location 之间的换手", () => {
  let root = ""
  let previousXdg: string | undefined
  let previousTmp: string | undefined
  const disposers: Array<() => Promise<void> | void> = []

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "qq-bot-handover-"))
    previousXdg = process.env.XDG_DATA_HOME
    previousTmp = process.env.TMPDIR
    // 工作目录与机器级锁都挪进临时目录：别碰真实环境里的实例。
    process.env.XDG_DATA_HOME = root
    process.env.TMPDIR = root
    naplink.instances.length = 0
    const home = join(root, "opencode-qq-bot")
    await mkdir(join(home, "config"), { recursive: true })
    await writeFile(
      join(home, "config", "config.json"),
      JSON.stringify({
        napcat: { url: "ws://127.0.0.1:59999" },
        ownerQQ: 10001,
        access: { allow: { groups: [100], users: [] } },
        panel: { enabled: false },
        diary: { enabled: false },
        proactive: { enabled: false },
        keepAlive: { enabled: false },
        trace: { enabled: false },
        log: { level: "error", dir: join(root, "logs") },
      }),
      "utf8",
    )
  })

  afterEach(async () => {
    for (const dispose of disposers.splice(0).reverse()) {
      await dispose()
    }
    if (previousXdg === undefined) delete process.env.XDG_DATA_HOME
    else process.env.XDG_DATA_HOME = previousXdg
    if (previousTmp === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = previousTmp
    await rm(root, { recursive: true, force: true })
  })

  it("两个 location 共用一条 NapCat 连接与一份运行时", async () => {
    const first = createLocation(join(root, "location-a"))
    const second = createLocation(join(root, "location-b"))

    disposers.push((await plugin.setup(first.ctx)) as () => Promise<void>)
    const channel = runtimeChannel<ObservedRuntime>()
    const runtime = channel.current()
    expect(runtime).toBeDefined()
    // 持锁的那一侧：本地服务注册过一批工具。
    expect(first.batches).toBe(1)
    expect(first.liveTools).toBeGreaterThan(0)

    disposers.push((await plugin.setup(second.ctx)) as () => Promise<void>)
    // 第二个 location 抢不到机器级锁，但照样按自己这一侧注册工具。
    expect(second.batches).toBe(1)
    expect(second.liveTools).toBeGreaterThan(0)
    // 两个 location 各有一份工具表，互不覆盖。
    expect(first.liveTools).toBe(second.liveTools)
    // 运行时只有一份：第二个 location 复用第一个的。
    expect(channel.current()).toBe(runtime)
    // 全程只有一条 NapCat 连接。
    expect(naplink.instances).toHaveLength(1)
    expect(naplink.instances[0]?.connectCount).toBe(1)
    expect(runtime?.client.connected).toBe(true)
  })

  it("持锁者卸载后另一个 location 接手，连接不重连", async () => {
    const first = createLocation(join(root, "location-a"))
    const second = createLocation(join(root, "location-b"))

    const disposeFirst = (await plugin.setup(first.ctx)) as () => Promise<void>
    const channel = runtimeChannel<ObservedRuntime>()
    const runtime = channel.current()
    expect(runtime).toBeDefined()
    disposers.push((await plugin.setup(second.ctx)) as () => Promise<void>)
    const batchesBefore = second.batches

    await disposeFirst()

    // 旧持有者卸载时连接不立刻关闭：它把连接交出去了。
    expect(naplink.instances[0]?.disposeCount).toBe(0)
    // 运行时留在通道上：另一个 location 的工具不会凭空消失。
    expect(channel.current()).toBe(runtime)
    expect(second.liveTools).toBeGreaterThan(0)
    // 旧持有者这一侧的工具撤干净了。
    expect(first.liveTools).toBe(0)
    // 旧持有者的运行时快照已经失效：机器锁不在它手上了。
    expect(runtime?.canSend()).toBe(false)

    // 另一个 location 接手：抢到锁之后重新搭运行时并发布。
    await waitFor(() => channel.current() !== runtime)
    const next = channel.current()
    expect(next).toBeDefined()
    // 换手期间没有第二个消费者：还是同一条连接，没有重连。
    expect(naplink.instances).toHaveLength(1)
    expect(naplink.instances[0]?.connectCount).toBe(1)
    expect(naplink.instances[0]?.disposeCount).toBe(0)
    expect(next?.client).toBe(runtime?.client)
    // 新的持有者锁在手：能发消息了。
    expect(next?.canSend()).toBe(true)
    // 本地服务按新运行时重新注册了一遍。
    expect(second.batches).toBe(batchesBefore + 1)
    expect(second.liveTools).toBeGreaterThan(0)
  })

  it("最后一个实例卸载后连接被关掉", async () => {
    const first = createLocation(join(root, "location-a"))
    const second = createLocation(join(root, "location-b"))

    const disposeFirst = (await plugin.setup(first.ctx)) as () => Promise<void>
    const disposeSecond = (await plugin.setup(second.ctx)) as () => Promise<void>
    disposers.push(disposeSecond)
    const channel = runtimeChannel<ObservedRuntime>()
    const runtime = channel.current()

    await disposeFirst()
    await waitFor(() => channel.current() !== runtime)
    // 接手的是同一个连接，没有新建。
    expect(naplink.instances).toHaveLength(1)
    expect(naplink.instances[0]?.disposeCount).toBe(0)

    // 最后一个实例卸载：没人接手了，连接由属主关掉。
    await disposeSecond()
    expect(naplink.instances[0]?.disposeCount).toBe(1)
    expect(naplink.instances[0]?.connected).toBe(false)
  })
})
