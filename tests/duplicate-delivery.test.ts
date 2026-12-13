/**
 * 重复投递的集成用例。
 *
 * 每个插件实例都自己连一条 NapCat 连接，同一条 QQ 消息每个实例都会收到一份；
 * 只有聊天锁能挡住重复处理。这里跑的是真的插件入口，
 * 假的只有传输层（`@naplink/naplink`）与宿主接口。
 *
 * 用例覆盖两件事：
 * - 属主换人后，接手方不能把同一条消息再投一遍；
 * - 空轮次不投给模型：模型会拿着只有历史的提示白跑一轮。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

/** 假的 NapCat 传输层：事件都留在进程内，用例自己投递。 */
const naplink = vi.hoisted(() => ({
  /** 事件订阅：事件名 → 回调。 */
  handlers: new Map<string, Set<(event: unknown) => void>>(),
}))

vi.mock("@naplink/naplink", () => {
  class NapLink {
    connected = false
    api = {
      getLoginInfo: async () => ({ user_id: 10000 }),
      sendGroupMessage: async () => ({ message_id: 1 }),
      sendPrivateMessage: async () => ({ message_id: 1 }),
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
import {
  createLocation,
  createMachineState,
  pushMachineEvent,
  writePluginConfig,
} from "./plugin-harness"

/** 等一小段时间：用来确认「没有发生」。 */
async function settle(ms = 300): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

/** 投一条群消息。 */
function deliverGroupMessage(messageId: number, text: string): void {
  const event = {
    message_type: "group",
    group_id: 100,
    user_id: 2001,
    message_id: messageId,
    message: [{ type: "text", data: { text } }],
  }
  for (const handler of naplink.handlers.get("message.group.normal") ?? []) handler(event)
}

describe("重复投递", () => {
  let root = ""
  let previousXdg: string | undefined
  let previousTmp: string | undefined
  let previousRuntime: string | undefined
  const disposers: Array<() => Promise<void> | void> = []

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "qq-bot-duplicate-"))
    previousXdg = process.env.XDG_DATA_HOME
    previousTmp = process.env.TMPDIR
    previousRuntime = process.env.XDG_RUNTIME_DIR
    // 工作目录、面板服务锁都挪进临时目录：别碰真实环境里的实例。
    process.env.XDG_DATA_HOME = root
    process.env.TMPDIR = root
    process.env.XDG_RUNTIME_DIR = root
    naplink.handlers.clear()
    await writePluginConfig(root, { log: { level: "info", dir: join(root, "logs") } })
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

  it("属主换人后同一条消息不会被再投一遍", async () => {
    const machine = createMachineState()
    const owner = createLocation(join(root, "location-owner"), machine)
    disposers.push((await plugin.setup(owner.ctx)) as () => Promise<void>)

    // 消息到达：属主认领这个聊天并把消息投给模型。
    deliverGroupMessage(1001, "在吗")
    await settle(500)
    expect(owner.prompts).toHaveLength(1)
    expect(owner.prompts[0]?.text).toContain("在吗")
    const sessionID = owner.created[0] ?? "session-1"

    // 属主卸载：在途状态交给共享存储，聊天锁也放掉。
    await disposers.shift()?.()
    await settle(200)

    // 另一个实例接手这个聊天。
    const next = createLocation(join(root, "location-next"), machine)
    disposers.push((await plugin.setup(next.ctx)) as () => Promise<void>)
    await settle(300)

    // NapCat 重连后把同一条消息重放一遍：接手方不能把它再投给模型。
    deliverGroupMessage(1001, "在吗")
    await settle(300)
    // 上游这一轮跑完了：攒着的消息这时候才投出去。
    machine.busy.delete(sessionID)
    pushMachineEvent(machine, "session.execution.succeeded", { sessionID })
    await settle(500)

    expect(next.prompts).toHaveLength(0)
  })

  it("让出聊天后不再把本地攒着的消息投进同一个会话", async () => {
    const machine = createMachineState()
    const generic = createLocation(join(root, "location-generic"), machine)
    disposers.push((await plugin.setup(generic.ctx)) as () => Promise<void>)

    // 第一条消息投出去了：上游这一轮一直占着（夹具里的 prompt 不结束）。
    deliverGroupMessage(1001, "在吗")
    await settle(500)
    expect(generic.prompts).toHaveLength(1)
    const sessionID = generic.created[0] ?? "session-1"

    // 第二条消息只能先攒着：上游还在跑。
    deliverGroupMessage(1002, "还在吗")
    await settle(300)

    // 专用实例起来接管这个聊天：兜底实例要让路。
    const dedicated = createLocation(
      join(root, "opencode-qq-bot", "chats", "group-100", "workspace"),
      machine,
    )
    disposers.push((await plugin.setup(dedicated.ctx)) as () => Promise<void>)
    // 让路定时器两秒一轮，等它把聊天交出去。
    await settle(4000)

    // 上游这一轮结束了：攒着的消息这时候才投。
    machine.busy.delete(sessionID)
    pushMachineEvent(machine, "session.execution.succeeded", { sessionID })
    await settle(500)

    // 聊天已经交出去了：在途状态也交给了接手方，
    // 旧属主再投一遍，同一段对话就会在同一个会话里出现两次。
    expect(generic.prompts).toHaveLength(1)
  }, 20_000)
})
