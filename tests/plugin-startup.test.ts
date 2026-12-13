/**
 * 插件启动顺序与清理链：集成用例。
 *
 * 跑的是真的插件入口（`src/index.ts` 的 setup）与真的清理链，
 * 假的只有传输层（`@naplink/naplink`）与宿主接口。
 *
 * 清理链是搬动重构里最容易丢东西的地方：某一步没登记，对应的资源就没人释放；
 * 同一步登记两次，卸载时就会重复释放。这里把每一步的登记情况钉住。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

/** 假的 NapCat 传输层：连接与事件都留在进程内，方便数连接次数、看先后顺序。 */
const naplink = vi.hoisted(() => ({
  instances: [] as Array<{ connectCount: number; disposeCount: number; connected: boolean }>,
  /** 事件订阅：事件名 → 回调。 */
  handlers: new Map<string, Set<(event: unknown) => void>>(),
  /** 传输层上发生的事：用来核对运行时与面板的先后顺序。 */
  timeline: [] as string[],
  /** 面板端口：运行时接线时探一次，看面板是不是已经在服务。 */
  panelPort: 0,
  /** 连上 NapCat 的那一刻，面板端口能不能连上。 */
  panelReachableAtConnect: undefined as boolean | undefined,
  /** 工具注册完的那一刻，面板端口能不能连上。 */
  panelReachableAtTools: undefined as boolean | undefined,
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
      naplink.timeline.push("napcat-connected")
      // 运行时接线的那一刻，面板还不该在对外服务。
      naplink.panelReachableAtConnect = await portReachable(naplink.panelPort)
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
      naplink.timeline.push("napcat-disposed")
    }
  }
  return { NapLink }
})

/**
 * 清理链的快照：生产代码不暴露它，测试在这里截住登记的返回值。
 *
 * 包装 `registerCleanupSteps` 而不是给生产模块加只读入口：
 * 插件入口不需要为测试留后门。
 */
const cleanupState = vi.hoisted(() => ({
  chain: undefined as { snapshot: ReadonlyArray<{ name: string; order: number }> } | undefined,
}))

vi.mock("../src/runtime/plugin-cleanup", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/runtime/plugin-cleanup")>()
  return {
    ...actual,
    registerCleanupSteps: (
      options: Parameters<typeof actual.registerCleanupSteps>[0],
    ): ReturnType<typeof actual.registerCleanupSteps> => {
      const result = actual.registerCleanupSteps(options)
      cleanupState.chain = result.cleanup
      return result
    },
  }
})

import plugin from "../src/index"
import { CleanupOrder } from "../src/cleanup"
import { createLocation, writePluginConfig } from "./plugin-harness"

/** 通用实例登记的清理链：按登记先后排列。 */
const GENERIC_CHAIN = [
  { name: "注销实例登记", order: CleanupOrder.lease },
  { name: "断开 NapCat", order: CleanupOrder.napcat },
  { name: "释放聊天锁", order: CleanupOrder.lock },
  { name: "停止状态面板", order: CleanupOrder.panel },
  { name: "停止配置监听", order: CleanupOrder.panel },
  { name: "取消配置订阅", order: CleanupOrder.panel },
  { name: "记录卸载日志", order: CleanupOrder.logs },
  { name: "冲刷日志", order: CleanupOrder.logs },
  { name: "关闭日志器", order: CleanupOrder.logs },
  { name: "释放面板服务锁", order: CleanupOrder.lock },
  { name: "释放实例租约", order: CleanupOrder.lease },
  { name: "停止保活心跳", order: CleanupOrder.keepAlive },
  { name: "停止接管重试定时器", order: CleanupOrder.events },
  { name: "停止角色设定热重载", order: CleanupOrder.souls },
  { name: "取消敏感检查订阅", order: CleanupOrder.panel },
  { name: "停止会话管理", order: CleanupOrder.manager },
  { name: "落盘会话状态", order: CleanupOrder.persist },
  { name: "交接在途状态", order: CleanupOrder.handover },
  { name: "停止会话事件订阅", order: CleanupOrder.events },
  { name: "停止媒体清理定时器", order: CleanupOrder.events },
  { name: "注销表情标注", order: CleanupOrder.labeler },
  { name: "注销日记生成", order: CleanupOrder.labeler },
  { name: "停止日记调度", order: CleanupOrder.events },
  { name: "注销工具", order: CleanupOrder.tools },
  { name: "停止聊天让路定时器", order: CleanupOrder.lock },
]

/** 清理链的实际执行顺序：先按 order 排，同一 order 按登记先后。 */
const EXECUTION_ORDER = [
  "交接在途状态",
  "停止保活心跳",
  "停止接管重试定时器",
  "停止会话事件订阅",
  "停止媒体清理定时器",
  "停止日记调度",
  "停止状态面板",
  "停止配置监听",
  "取消配置订阅",
  "取消敏感检查订阅",
  "停止会话管理",
  "落盘会话状态",
  "停止角色设定热重载",
  "注销工具",
  "注销表情标注",
  "注销日记生成",
  "断开 NapCat",
  "释放聊天锁",
  "释放面板服务锁",
  "停止聊天让路定时器",
  "注销实例登记",
  "释放实例租约",
  "记录卸载日志",
  "冲刷日志",
  "关闭日志器",
]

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

/** 探测端口能不能连上：面板在运行时接线之前不能已经在服务。 */
async function portReachable(port: number): Promise<boolean> {
  if (!port) return false
  const net = await import("node:net")
  return await new Promise<boolean>((resolve) => {
    const socket = net.connect({ port, host: "127.0.0.1" })
    const finish = (value: boolean): void => {
      socket.destroy()
      resolve(value)
    }
    socket.setTimeout(200, () => finish(false))
    socket.once("connect", () => finish(true))
    socket.once("error", () => finish(false))
  })
}

/** 等面板对外服务起来。 */
async function waitForPanel(port: number): Promise<void> {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/`)
      if (response.status === 200) return
    } catch {
      // 端口还没人监听：继续等。
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error("等待面板就绪超时")
}

describe("插件启动顺序与清理链", () => {
  let root = ""
  let previousXdg: string | undefined
  let previousTmp: string | undefined
  let previousRuntime: string | undefined
  const disposers: Array<() => Promise<void> | void> = []

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "qq-bot-startup-"))
    previousXdg = process.env.XDG_DATA_HOME
    previousTmp = process.env.TMPDIR
    previousRuntime = process.env.XDG_RUNTIME_DIR
    // 工作目录、面板服务锁都挪进临时目录：别碰真实环境里的实例。
    process.env.XDG_DATA_HOME = root
    process.env.TMPDIR = root
    process.env.XDG_RUNTIME_DIR = root
    naplink.instances.length = 0
    naplink.handlers.clear()
    naplink.timeline.length = 0
    naplink.panelPort = 0
    naplink.panelReachableAtConnect = undefined
    naplink.panelReachableAtTools = undefined
    await writePluginConfig(root)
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

  it("通用实例登记的清理链覆盖全部资源", async () => {
    const location = createLocation(join(root, "location-a"))
    disposers.push((await plugin.setup(location.ctx)) as () => Promise<void>)

    const chain = cleanupState.chain
    // 登记顺序与 order 都要一样：搬动重构时最容易在这里丢步骤。
    expect(chain?.snapshot).toEqual(GENERIC_CHAIN)
  })

  it("清理链的执行顺序按 order 排，同一 order 按登记先后", async () => {
    const location = createLocation(join(root, "location-a"))
    disposers.push((await plugin.setup(location.ctx)) as () => Promise<void>)

    const chain = cleanupState.chain
    const sorted = [...(chain?.snapshot ?? [])]
      .sort((left, right) => left.order - right.order)
      .map((step) => step.name)
    expect(sorted).toEqual(EXECUTION_ORDER)
  })

  it("没有重复登记的步骤", async () => {
    const location = createLocation(join(root, "location-a"))
    disposers.push((await plugin.setup(location.ctx)) as () => Promise<void>)

    const names = (cleanupState.chain?.snapshot ?? []).map((step) => step.name)
    expect(new Set(names).size).toBe(names.length)
  })

  it("专用实例多登记一步停止认领专属聊天", async () => {
    await writePluginConfig(root, { access: { allow: { groups: [], users: [10001] } } })
    const home = join(root, "opencode-qq-bot")
    const location = createLocation(join(home, "chats", "private-10001", "workspace"))
    disposers.push((await plugin.setup(location.ctx)) as () => Promise<void>)

    const chain = cleanupState.chain
    // 专用实例自己就占着这个聊天，不用让路给谁，因此没有让路定时器；
    // 多出来的是认领重试的定时器：卸载时要停掉它。
    expect(chain?.snapshot).toEqual([
      ...GENERIC_CHAIN.filter((step) => step.name !== "停止聊天让路定时器"),
      { name: "停止认领专属聊天", order: CleanupOrder.lock },
    ])
  })

  it("面板在运行时接线之后才对外服务", async () => {
    const panelPort = await freePort()
    naplink.panelPort = panelPort
    await writePluginConfig(root, {
      panel: {
        enabled: true,
        host: "127.0.0.1",
        port: panelPort,
        token: "panel-token-for-tests",
      },
    })
    const location = createLocation(join(root, "location-a"))
    // 工具注册是运行时接线的一环：注册完再探一次面板端口。
    const tool = location.ctx.tool as unknown as {
      transform: (fn: (editor: unknown) => unknown) => Promise<unknown>
    }
    const transform = tool.transform.bind(location.ctx.tool)
    tool.transform = async (fn) => {
      const result = await transform(fn)
      naplink.panelReachableAtTools = await portReachable(panelPort)
      return result
    }

    disposers.push((await plugin.setup(location.ctx)) as () => Promise<void>)

    // 运行时确实接线了：连上了 NapCat，也注册了工具。
    expect(naplink.instances[0]?.connectCount).toBe(1)
    expect(location.batches).toBe(1)
    // 接线的这两个时刻面板都还没在服务：面板要等运行时整个搭好才起。
    expect(naplink.panelReachableAtConnect).toBe(false)
    expect(naplink.panelReachableAtTools).toBe(false)
    // 面板最终会对外服务：探针认得出在监听的端口，上面的否定断言才不是空的。
    await waitForPanel(panelPort)
    expect(await portReachable(panelPort)).toBe(true)
  })
})
