/**
 * 两个 location 之间的聊天归属与换手：集成用例。
 *
 * 跑的是真的插件入口（`src/index.ts` 的 setup）：每个 location 各起一个实例，
 * 各自一条 NapCat 连接、各自注册一份工具与钩子；消息按聊天归属派发，
 * 同一个聊天只有一个实例处理，换手时交接在途轮次。
 *
 * 只有传输层是假的：`@naplink/naplink` 换成进程内的假 NapLink，
 * 聊天锁、实例注册表、会话管理器这些全是真代码。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { existsSync } from "node:fs"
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
import { panelOwner } from "../src/instance"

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
  /** 工具的执行函数：名字 → 执行器。 */
  executors: Map<string, (raw: unknown, context: unknown) => Promise<unknown>>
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

/** 存储里有没有交接状态：新格式按聊天分键，旧格式是单独一条 handover。 */
function hasHandover(storage: Map<string, unknown>): boolean {
  return [...storage.keys()].some((key) => key === "handover" || key.startsWith("handover:"))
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
    executors: new Map(),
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
      // 按前缀翻页：和宿主的 scan 一样，after 是上一页最后一键。
      scan: async (options: { prefix: string; after?: string; limit?: number }) => {
        const keys = [...storage.keys()]
          .filter((key) => key.startsWith(options.prefix))
          .filter((key) => options.after === undefined || key > options.after)
          .sort()
        const page = keys.slice(0, options.limit ?? 100)
        const entries = page.map((key) => ({ key, value: storage.get(key) }))
        const next = keys.length > page.length ? page[page.length - 1] : undefined
        return { entries, ...(next ? { next } : {}) }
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
          add: (tool: {
            name: string
            execute?: (raw: unknown, context: unknown) => Promise<unknown>
          }) => {
            const id = `${namespace}_${tool.name}`
            tools.add(id)
            added.push(id)
            // 记下执行函数：测试要直接调工具，验证归属闸门放不放行。
            if (tool.execute) location.executors.set(id, tool.execute)
            location.liveTools = tools.size
          },
          update: () => {},
          remove: () => {},
        }
        await fn(editor)
        return {
          dispose: async () => {
            for (const id of added) {
              tools.delete(id)
              location.executors.delete(id)
            }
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

/** 取工具返回的正文：工具返回的是 { content, metadata }。 */
function toolContent(result: unknown): string {
  const value = result as { content?: string } | undefined
  return typeof value?.content === "string" ? value.content : String(result)
}

/** 往假传输层投一条 @ 机器人的群消息。 */
function emitGroupMessage(messageId = 1, text = "在吗"): void {
  const event = {
    post_type: "message",
    message_type: "group",
    sub_type: "normal",
    group_id: 100,
    message_id: messageId,
    user_id: 10001,
    self_id: 10000,
    time: 1,
    raw_message: "",
    font: 0,
    sender: { user_id: 10001 },
    message: [
      { type: "at", data: { qq: "10000" } },
      { type: "text", data: { text } },
    ],
  }
  for (const handler of naplink.handlers.get("message.group.normal") ?? []) handler(event)
}

/** 往假传输层投一条私聊消息。 */
function emitPrivateMessage(userId: number, messageId = 1, text = "在吗"): void {
  const event = {
    post_type: "message",
    message_type: "private",
    sub_type: "friend",
    user_id: userId,
    message_id: messageId,
    self_id: 10000,
    time: 1,
    raw_message: text,
    font: 0,
    sender: { user_id: userId },
    message: [{ type: "text", data: { text } }],
  }
  for (const handler of naplink.handlers.get("message.private") ?? []) handler(event)
}

describe("两个 location 之间的换手", () => {
  let root = ""
  let previousXdg: string | undefined
  let previousTmp: string | undefined
  let previousRuntime: string | undefined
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
    previousRuntime = process.env.XDG_RUNTIME_DIR
    // 工作目录、面板服务锁都挪进临时目录：别碰真实环境里的实例。
    process.env.XDG_DATA_HOME = root
    process.env.TMPDIR = root
    // 服务锁优先用 XDG_RUNTIME_DIR：测试里指到临时目录，避免抢真实实例的锁。
    process.env.XDG_RUNTIME_DIR = root
    naplink.instances.length = 0
    // 上一轮用例留下的订阅一并清掉：连接虽然关了，事件回调还挂在传输层上。
    naplink.handlers.clear()
    await writeConfig()
  })

  afterEach(async () => {
    for (const dispose of disposers.splice(0).reverse()) {
      await dispose()
    }
    // 进程内状态清干净：上一个用例留下的在途交接会被下一个用例的实例认领。
    resetProcessState()
    if (previousXdg === undefined) delete process.env.XDG_DATA_HOME
    else process.env.XDG_DATA_HOME = previousXdg
    if (previousTmp === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = previousTmp
    if (previousRuntime === undefined) delete process.env.XDG_RUNTIME_DIR
    else process.env.XDG_RUNTIME_DIR = previousRuntime
    await rm(root, { recursive: true, force: true })
  })

  it("两个 location 各自一条 NapCat 连接，各自注册工具", async () => {
    const first = createLocation(join(root, "location-a"))
    const second = createLocation(join(root, "location-b"))

    disposers.push((await plugin.setup(first.ctx)) as () => Promise<void>)
    // 每个实例都有自己的连接与工具：不再共用一条连接、一份运行时。
    expect(naplink.instances).toHaveLength(1)
    expect(naplink.instances[0]?.connectCount).toBe(1)
    expect(first.batches).toBe(1)
    expect(first.liveTools).toBeGreaterThan(0)

    disposers.push((await plugin.setup(second.ctx)) as () => Promise<void>)
    expect(naplink.instances).toHaveLength(2)
    expect(naplink.instances[1]?.connectCount).toBe(1)
    // 两个 location 各有一份工具表，互不覆盖。
    expect(second.batches).toBe(1)
    expect(second.liveTools).toBeGreaterThan(0)
    expect(first.liveTools).toBe(second.liveTools)
  })

  it("同一条群消息只有一个 location 处理", async () => {
    const first = createLocation(join(root, "location-a"))
    const second = createLocation(join(root, "location-b"))

    disposers.push((await plugin.setup(first.ctx)) as () => Promise<void>)
    disposers.push((await plugin.setup(second.ctx)) as () => Promise<void>)

    // 假传输层把事件投给所有连接：两个实例都收到了这条消息，
    // 但聊天只归一个实例，另一边必须放掉。
    emitGroupMessage()
    await waitFor(() => first.prompts.length + second.prompts.length === 1)
    const handled = [first, second].filter((location) => location.prompts.length === 1)
    expect(handled).toHaveLength(1)
    expect(handled[0]?.prompts[0]?.sessionID).toBe("session-1")
  })

  it("每个聊天一个专用实例：各自认领，各自能发", async () => {
    await writeConfig({ access: { allow: { groups: [], users: [10001, 10002] } } })
    const home = join(root, "opencode-qq-bot")
    const machine = createMachineState()
    const first = createLocation(join(home, "chats", "private-10001", "workspace"), machine)

    disposers.push((await plugin.setup(first.ctx)) as () => Promise<void>)
    // 专用实例启动即认领自己的聊天，但认领是异步的：
    // 消息可能正好落在认领完成之前，这时不能被自己的锁挡掉。
    emitPrivateMessage(10001)
    await waitFor(() => first.prompts.length === 1)
    await waitFor(() => existsSync(join(home, "state", "chats", "private-10001.lock")))
    expect(first.prompts[0]?.sessionID).toBe("session-1")

    // 属主发得出去：归属闸门放行。
    const send = first.executors.get("qq_send_message")
    expect(send).toBeDefined()
    const sent = await send?.({ content: ["在的"], reply: true }, { sessionID: "session-1" })
    expect(toolContent(sent)).not.toContain("不是这个聊天的属主")
    expect(toolContent(sent)).not.toContain("error:")

    // 第二个聊天由另一个专用实例管：它看得见第一个实例的会话，但发不出去。
    const second = createLocation(join(home, "chats", "private-10002", "workspace"), machine)
    disposers.push((await plugin.setup(second.ctx)) as () => Promise<void>)
    // 第二个专用实例同样可能在认领完成前收到消息。
    emitPrivateMessage(10002, 2)
    await waitFor(() => second.prompts.length === 1)
    await waitFor(() => existsSync(join(home, "state", "chats", "private-10002.lock")))

    const otherSend = second.executors.get("qq_send_message")
    const refused = await otherSend?.(
      { content: ["在的"], reply: true },
      { sessionID: "session-1" },
    )
    expect(toolContent(refused)).toContain("不是这个聊天的属主")

    // 两个实例各管一个聊天，可以同时收发。
    expect(first.prompts).toHaveLength(1)
    expect(second.prompts).toHaveLength(1)
  })

  it("卸载一个 location 只关它自己那条连接", async () => {
    const first = createLocation(join(root, "location-a"))
    const second = createLocation(join(root, "location-b"))

    const disposeFirst = (await plugin.setup(first.ctx)) as () => Promise<void>
    disposers.push((await plugin.setup(second.ctx)) as () => Promise<void>)

    await disposeFirst()

    // 旧实例卸载：它自己那条连接关掉，别人的不受影响。
    expect(naplink.instances[0]?.disposeCount).toBe(1)
    expect(naplink.instances[1]?.disposeCount).toBe(0)
    expect(naplink.instances[1]?.connected).toBe(true)
    // 旧实例这一侧的工具撤干净了。
    expect(first.liveTools).toBe(0)
    // 另一个 location 的工具还在。
    expect(second.liveTools).toBeGreaterThan(0)
  })

  it("最后一个实例卸载后连接被关掉", async () => {
    const first = createLocation(join(root, "location-a"))
    const second = createLocation(join(root, "location-b"))

    const disposeFirst = (await plugin.setup(first.ctx)) as () => Promise<void>
    const disposeSecond = (await plugin.setup(second.ctx)) as () => Promise<void>
    disposers.push(disposeSecond)

    await disposeFirst()
    await disposeSecond()

    // 两条连接都被各自的主人关掉了。
    expect(naplink.instances[0]?.disposeCount).toBe(1)
    expect(naplink.instances[0]?.connected).toBe(false)
    expect(naplink.instances[1]?.disposeCount).toBe(1)
    expect(naplink.instances[1]?.connected).toBe(false)
  })

  it("聊天属主卸载后在途轮次交给下一个实例", async () => {
    const machine = createMachineState()
    const first = createLocation(join(root, "location-a"), machine)
    const second = createLocation(join(root, "location-b"), machine)

    const disposeFirst = (await plugin.setup(first.ctx)) as () => Promise<void>

    // 属主收到一条 @ 机器人的群消息：这一轮投进上游会话后一直还没结束。
    emitGroupMessage()
    await waitFor(() => first.prompts.length === 1)
    expect(first.prompts[0]?.sessionID).toBe("session-1")

    await disposeFirst()
    // 交接状态落进了共享存储：下一个实例接手时能读到。
    expect(hasHandover(machine.storage)).toBe(true)

    disposers.push((await plugin.setup(second.ctx)) as () => Promise<void>)
    // 接手方没有另起会话，也没有把这一轮重投一遍：它还在上游跑着。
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

  it("跨进程换手时在途状态交给新进程", async () => {
    const machine = createMachineState()
    const first = createLocation(join(root, "location-a"), machine)
    const second = createLocation(join(root, "location-b"), machine)

    const disposeFirst = (await plugin.setup(first.ctx)) as () => Promise<void>

    // 群消息被投进上游会话：这一轮一直在跑。
    emitGroupMessage(1, "第一条")
    await waitFor(() => first.prompts.length === 1)

    await disposeFirst()
    // 交接状态落进了共享存储：另一个进程能读到。
    expect(machine.storage.has("handover:group:100")).toBe(true)
    const record = machine.storage.get("handover:group:100") as {
      state: { target: { kind: string; id: number } }
    }
    expect(`${record.state.target.kind}:${record.state.target.id}`).toBe("group:100")

    // 换进程：进程内的注册表、连接属主全都清空。
    resetProcessState()

    disposers.push((await plugin.setup(second.ctx)) as () => Promise<void>)
    // 新进程读走了交接状态：这一轮归它接着跑。
    await waitFor(() => hasHandover(machine.storage) === false, 10_000)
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
  }, 30_000)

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
    expect(machine.storage.has("handover:group:100")).toBe(true)
    // 交接记录里带着整个在途轮次：接手方光靠它就能接着跑。
    const record = machine.storage.get("handover:group:100") as {
      state: { sessionID?: string; current?: { text: string; atMe: boolean } }
    }
    expect(record.state.sessionID).toBe("session-1")
    expect(record.state.current?.text).toContain("在吗")
    expect(record.state.current?.atMe).toBe(true)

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

  describe("面板跟着面板服务锁换手", () => {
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

    it("只有拿到面板服务锁的 location 对外服务面板", async () => {
      const first = createLocation(join(root, "location-a"))
      const second = createLocation(join(root, "location-b"))

      disposers.push((await plugin.setup(first.ctx)) as () => Promise<void>)
      await waitForPanel()
      const provider = panelOwner().provider()
      expect(provider).toBeDefined()

      disposers.push((await plugin.setup(second.ctx)) as () => Promise<void>)
      // 第二个 location 没有面板服务锁：面板的归属不变，端口不会被抢。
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

      // 旧持有者先让出面板，再交出面板服务锁：端口空出来之后才有人接手。
      await waitFor(() => panelOwner().provider() !== provider)
      await waitForPanel()
      // 登录会话跟着面板走：换持有者不必重新登录。
      expect(panelOwner().sessions()).toBe(sessions)
    })
  })
})
