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

/** 假的 NapCat 传输层：连接与事件都留在进程内，方便数连接次数、投递消息。 */
const naplink = vi.hoisted(() => ({
  instances: [] as Array<{ connectCount: number; disposeCount: number; connected: boolean }>,
  /** 事件订阅：事件名 → 回调。 */
  handlers: new Map<string, Set<(event: unknown) => void>>(),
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
    on(event: string, handler: (event: unknown) => void): void {
      const handlers = naplink.handlers.get(event) ?? new Set()
      handlers.add(handler)
      naplink.handlers.set(event, handlers)
    }
    off(event: string, handler: (event: unknown) => void): void {
      naplink.handlers.get(event)?.delete(handler)
    }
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
import { panelOwner, runtimeChannel } from "../src/instance"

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
  /** 投进上游会话的轮次。 */
  prompts: Array<{ sessionID: string; text: string }>
  /** 新建的会话 id。 */
  created: string[]
  /** 插件存储：每个 location 一份。 */
  storage: Map<string, unknown>
  /** 注册的会话钩子：名字 → 最后注册的那个。 */
  sessionHooks: Map<string, (event: unknown) => Promise<void>>
}

/** 同一台机器上共用的状态：插件存储与上游会话都在这里。 */
interface MachineState {
  /** 插件存储：全机器共用一份。 */
  storage: Map<string, unknown>
  /** 上游会话：全机器共用一份。 */
  sessions: Map<string, Record<string, unknown>>
  /** 还在跑轮次的会话。 */
  busy: Set<string>
}

/** 造一份全机器共用的状态。 */
function createMachineState(): MachineState {
  return {
    storage: new Map<string, unknown>(),
    sessions: new Map<string, Record<string, unknown>>(),
    busy: new Set<string>(),
  }
}

/** 造一个 location 的假宿主。 */
function createLocation(directory: string, machine?: MachineState): Location {
  const location: Location = {
    directory,
    ctx: undefined as unknown as Plugin.Context,
    batches: 0,
    liveTools: 0,
    commandBatches: 0,
    prompts: [],
    created: [],
    storage: machine?.storage ?? new Map<string, unknown>(),
    sessionHooks: new Map<string, (event: unknown) => Promise<void>>(),
  }
  const sessions = machine?.sessions ?? new Map<string, Record<string, unknown>>()
  const busy = machine?.busy ?? new Set<string>()
  const storage = location.storage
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
        location.created.push(id)
        return session
      },
      get: async (input: { sessionID: string }) => {
        const session = sessions.get(input.sessionID) ?? { id: input.sessionID }
        // 还在跑轮次时上游是忙的：接手方靠这个判断那一轮还活着。
        return busy.has(input.sessionID)
          ? { ...session, time: { busy: Date.now(), idle: 0 } }
          : { ...session, time: { busy: 0, idle: Date.now() } }
      },
      list: async () => ({ data: [] }),
      prompt: async (input: { sessionID: string; text?: string }) => {
        location.prompts.push({ sessionID: input.sessionID, text: input.text ?? "" })
        busy.add(input.sessionID)
        // 这一轮一直不结束：在途状态留在这一侧，等着换手。
        await new Promise<void>(() => {})
      },
      synthetic: async () => {},
      remove: async () => {},
      interrupt: async () => ({ interrupted: true }),
      compact: async () => ({ id: "compaction" }),
      update: async () => {},
      switchAgent: async () => {},
      switchModel: async () => {},
      context: async () => ({}),
      hook: async (name: string, handler: (event: unknown) => Promise<void>) => {
        location.sessionHooks.set(name, handler)
        return { dispose: async () => {} }
      },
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

/**
 * 模拟进程边界：另一个进程里没有任何进程内状态。
 *
 * 注册表挂在 globalThis 上，删掉它就等于换了一个进程：
 * 内存通道、实例槽位、NapCat 连接属主全都重新开始，
 * 只有共享存储与上游会话还留在外面。
 */
function resetProcessState(): void {
  delete (globalThis as unknown as Record<string, unknown>).__opencodeQQBotHost__
}

/** 往假传输层投一条 @ 机器人的群消息。 */
function emitGroupMessage(): void {
  const event = {
    post_type: "message",
    message_type: "group",
    sub_type: "normal",
    group_id: 100,
    message_id: 1,
    user_id: 10001,
    self_id: 10000,
    time: 1,
    raw_message: "",
    font: 0,
    sender: { user_id: 10001 },
    message: [
      { type: "at", data: { qq: "10000" } },
      { type: "text", data: { text: "在吗" } },
    ],
  }
  for (const handler of naplink.handlers.get("message.group.normal") ?? []) handler(event)
}

describe("两个 location 之间的换手", () => {
  let root = ""
  let previousXdg: string | undefined
  let previousTmp: string | undefined
  const disposers: Array<() => Promise<void> | void> = []

  /** 写一份插件配置；测试要改配置时先写再起实例。 */
  async function writeConfig(overrides: Record<string, unknown> = {}): Promise<void> {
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
        // 不攒消息：收到就投出去，这一轮才会真的在跑。
        collect: { groupMs: 0, privateMs: 0 },
        log: { level: "error", dir: join(root, "logs") },
        ...overrides,
      }),
      "utf8",
    )
  }

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "qq-bot-handover-"))
    previousXdg = process.env.XDG_DATA_HOME
    previousTmp = process.env.TMPDIR
    // 工作目录与机器级锁都挪进临时目录：别碰真实环境里的实例。
    process.env.XDG_DATA_HOME = root
    process.env.TMPDIR = root
    naplink.instances.length = 0
    await writeConfig()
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

  it("持锁者有在途轮次时卸载，接手方接手这一轮", async () => {
    const first = createLocation(join(root, "location-a"))
    const second = createLocation(join(root, "location-b"))

    const disposeFirst = (await plugin.setup(first.ctx)) as () => Promise<void>
    disposers.push((await plugin.setup(second.ctx)) as () => Promise<void>)
    const channel = runtimeChannel<ObservedRuntime>()
    const runtime = channel.current()

    // 持锁的一侧收到一条 @ 机器人的群消息：这一轮投进上游会话后一直还没结束。
    emitGroupMessage()
    await waitFor(() => first.prompts.length === 1)
    expect(first.prompts[0]?.sessionID).toBe("session-1")

    await disposeFirst()

    // 接手方拿到机器锁，也在同一轮上接手了在途状态。
    const hookBefore = second.sessionHooks.get("context")
    await waitFor(() => channel.current() !== runtime)
    // 本地服务按新运行时重新注册：钩子换成了新的一份（对应接手方自己的管理器）。
    await waitFor(() => second.sessionHooks.get("context") !== hookBefore)
    // 接手方没有另起会话，也没有把这一轮重投一遍：它还在上游跑着。
    expect(second.created).toEqual([])
    expect(second.prompts).toEqual([])

    // 上下文钩子按在途轮次注入提示：这一轮还在跑，回复要求也带过来了。
    const contextHook = second.sessionHooks.get("context")
    expect(contextHook).toBeDefined()
    const event = {
      sessionID: "session-1",
      tools: { qq_send_message: {} },
      system: [] as Array<{ type: string; text: string }>,
    }
    await contextHook?.(event)
    // 只认唤醒提示这一条：人格设定里也有「必须回复」的字样，不能混在一起。
    expect(event.system.map((item) => item.text)).toContain("你被 @ 了，必须回复。")

    // 绑定与在途记录都指向原来那个会话：接手方把这一轮记成了自己的。
    await waitFor(() => second.storage.has("inflight"), 3_000)
    const bindings = second.storage.get("bindings") as Record<string, { sessionID: string }>
    expect(bindings["group:100"]?.sessionID).toBe("session-1")
    const inflight = second.storage.get("inflight") as Record<
      string,
      { sessionID: string; atMe: boolean; role: string }
    >
    expect(inflight["group:100"]?.sessionID).toBe("session-1")
    expect(inflight["group:100"]?.atMe).toBe(true)
    expect(inflight["group:100"]?.role).toBe("owner")
  })

  it("跨进程换手时缓冲的消息交给新进程", async () => {
    // 攒一会儿再发：消息还在收集窗口里，卸载时没投出去。
    await writeConfig({ collect: { groupMs: 1_200, privateMs: 0 } })
    const machine = createMachineState()
    const first = createLocation(join(root, "location-a"), machine)
    const second = createLocation(join(root, "location-b"), machine)

    const disposeFirst = (await plugin.setup(first.ctx)) as () => Promise<void>

    emitGroupMessage()
    // 消息到了，但还在收集窗口里：没有投出去。
    await waitFor(() => machine.storage.has("activity"))
    expect(first.prompts).toEqual([])

    await disposeFirst()
    // 交接状态落进了共享存储：另一个进程能读到。
    expect(machine.storage.has("handover")).toBe(true)

    // 换进程：进程内的注册表、连接属主全都清空。
    resetProcessState()

    disposers.push((await plugin.setup(second.ctx)) as () => Promise<void>)
    // 新进程接手后把攒着的那条消息投了出去。
    await waitFor(() => second.prompts.length === 1)
    expect(second.prompts[0]?.text).toContain("在吗")
    // 取走即删：交接记录不留给下一个实例。
    expect(machine.storage.has("handover")).toBe(false)
  })

  it("跨进程换手后在途轮次由新进程接手", async () => {
    const machine = createMachineState()
    const first = createLocation(join(root, "location-a"), machine)
    const second = createLocation(join(root, "location-b"), machine)

    const disposeFirst = (await plugin.setup(first.ctx)) as () => Promise<void>

    // 持锁的一侧收到一条 @ 机器人的群消息：这一轮投进上游会话后一直还没结束。
    emitGroupMessage()
    await waitFor(() => first.prompts.length === 1)
    expect(first.prompts[0]?.sessionID).toBe("session-1")

    await disposeFirst()
    expect(machine.storage.has("handover")).toBe(true)
    // 交接记录里带着整个在途轮次：接手方光靠它就能接着跑。
    const record = machine.storage.get("handover") as {
      states: Array<{ sessionID?: string; current?: { text: string; atMe: boolean } }>
    }
    expect(record.states[0]?.sessionID).toBe("session-1")
    expect(record.states[0]?.current?.text).toContain("在吗")
    expect(record.states[0]?.current?.atMe).toBe(true)

    // 换进程：另一个进程里的持有者拿不到内存通道里的状态。
    resetProcessState()

    // 删掉在途表与绑定表：这两张表是派生快照，
    // 接手只能靠交接记录本身，否则这条用例证明不了记录是自足的。
    machine.storage.delete("inflight")
    machine.storage.delete("bindings")

    disposers.push((await plugin.setup(second.ctx)) as () => Promise<void>)
    // 新进程没有另起会话，也没有把这一轮重投一遍：它还在上游跑着。
    expect(second.created).toEqual([])
    expect(second.prompts).toEqual([])

    // 上下文钩子按在途轮次注入提示：这一轮还在跑，回复要求也带过来了。
    await waitFor(() => second.sessionHooks.has("context"))
    const contextHook = second.sessionHooks.get("context")
    expect(contextHook).toBeDefined()
    const event = {
      sessionID: "session-1",
      tools: { qq_send_message: {} },
      system: [] as Array<{ type: string; text: string }>,
    }
    await contextHook?.(event)
    // 只认唤醒提示这一条：人格设定里也有「必须回复」的字样，不能混在一起。
    expect(event.system.map((item) => item.text)).toContain("你被 @ 了，必须回复。")

    // 绑定与在途记录都指向原来那个会话：接手方把这一轮记成了自己的。
    await waitFor(() => machine.storage.has("inflight"), 3_000)
    const bindings = machine.storage.get("bindings") as Record<string, { sessionID: string }>
    expect(bindings["group:100"]?.sessionID).toBe("session-1")
    const inflight = machine.storage.get("inflight") as Record<
      string,
      { sessionID: string; atMe: boolean; role: string }
    >
    expect(inflight["group:100"]?.sessionID).toBe("session-1")
    expect(inflight["group:100"]?.atMe).toBe(true)
    expect(inflight["group:100"]?.role).toBe("owner")
  })

  it("跨进程换手时上游已经空闲就不接那一轮", async () => {
    const machine = createMachineState()
    const first = createLocation(join(root, "location-a"), machine)
    const second = createLocation(join(root, "location-b"), machine)

    const disposeFirst = (await plugin.setup(first.ctx)) as () => Promise<void>

    emitGroupMessage()
    await waitFor(() => first.prompts.length === 1)
    expect(first.prompts[0]?.sessionID).toBe("session-1")

    // 上游把这一轮跑完了：会话空下来。
    machine.busy.delete("session-1")

    await disposeFirst()
    resetProcessState()
    machine.storage.delete("inflight")
    machine.storage.delete("bindings")

    disposers.push((await plugin.setup(second.ctx)) as () => Promise<void>)
    // 那一轮已经结束：接手方不接它，也不重投一遍。
    expect(second.created).toEqual([])
    expect(second.prompts).toEqual([])

    // 上下文钩子里没有唤醒提示：没有在途轮次可依。
    await waitFor(() => second.sessionHooks.has("context"))
    const contextHook = second.sessionHooks.get("context")
    expect(contextHook).toBeDefined()
    const event = {
      sessionID: "session-1",
      tools: { qq_send_message: {} },
      system: [] as Array<{ type: string; text: string }>,
    }
    await contextHook?.(event)
    expect(event.system.map((item) => item.text)).not.toContain("你被 @ 了，必须回复。")
  })

  describe("面板跟着机器级锁换手", () => {
    let panelPort = 0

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

    /** 等面板对外服务起来。 */
    async function waitForPanel(): Promise<void> {
      const deadline = Date.now() + 10_000
      while (Date.now() < deadline) {
        try {
          const response = await fetch(`http://127.0.0.1:${panelPort}/`)
          if (response.status === 200) return
        } catch {
          // 端口还没人监听：继续等。
        }
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
      throw new Error("等待面板就绪超时")
    }

    beforeEach(async () => {
      panelPort = await freePort()
      await writeConfig({
        panel: {
          enabled: true,
          host: "127.0.0.1",
          port: panelPort,
          token: "panel-token-for-tests",
        },
      })
    })

    it("只有持锁的 location 对外服务面板", async () => {
      const first = createLocation(join(root, "location-a"))
      const second = createLocation(join(root, "location-b"))

      disposers.push((await plugin.setup(first.ctx)) as () => Promise<void>)
      await waitForPanel()
      const provider = panelOwner().provider()
      expect(provider).toBeDefined()

      disposers.push((await plugin.setup(second.ctx)) as () => Promise<void>)
      // 第二个 location 没有机器级锁：面板的归属不变，端口不会被抢。
      expect(panelOwner().provider()).toBe(provider)
      await waitForPanel()
    })

    it("持锁者卸载后另一个 location 接手面板", async () => {
      const first = createLocation(join(root, "location-a"))
      const second = createLocation(join(root, "location-b"))

      const disposeFirst = (await plugin.setup(first.ctx)) as () => Promise<void>
      disposers.push((await plugin.setup(second.ctx)) as () => Promise<void>)
      await waitForPanel()
      const provider = panelOwner().provider()
      const sessions = panelOwner().sessions()
      expect(provider).toBeDefined()

      await disposeFirst()

      // 旧持有者先让出面板，再交出机器级锁：端口空出来之后才有人接手。
      await waitFor(() => panelOwner().provider() !== provider)
      await waitForPanel()
      // 登录会话跟着面板走：换持有者不必重新登录。
      expect(panelOwner().sessions()).toBe(sessions)
    })
  })
})
