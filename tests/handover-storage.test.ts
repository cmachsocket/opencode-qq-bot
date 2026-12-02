/**
 * 交接状态落进共享存储：跨进程接手在途轮次的单元用例。
 *
 * 进程内的交接走内存通道，这里只看落盘那条路：
 * 写进去的状态要能被另一个实例原样取走，取走即删，坏记录与过期记录直接丢掉。
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Plugin } from "@opencode/plugin"
import { SessionManager, type HandoverState } from "../src/session/manager"
import { DEFAULT_CONFIG, type QQBotConfig } from "../src/config"
import type { ChatTarget } from "../src/chat"
import type { Logger } from "../src/logger"
import { accessConfig } from "./fixtures"

const logger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
}

const group = (id: number): ChatTarget => ({ kind: "group", id })

describe("交接状态写进共享存储", () => {
  let root = ""

  /** 假插件存储：挂在一个 Map 上，两个实例共用就相当于全机器共用。 */
  function createStorage(): {
    values: Map<string, unknown>
    api: Plugin.Context["storage"]
  } {
    const values = new Map<string, unknown>()
    const api = {
      get: async (key: string) => values.get(key),
      set: async (key: string, value: unknown) => {
        values.set(key, value)
      },
      remove: async (key: string) => {
        values.delete(key)
      },
    } as unknown as Plugin.Context["storage"]
    return { values, api }
  }

  /** 造一个只认存储与上游会话的实例。 */
  function createManager(
    storage: Plugin.Context["storage"],
    sessions: Map<string, Record<string, unknown>>,
    canWrite?: () => boolean,
  ): SessionManager {
    const config: QQBotConfig = {
      ...DEFAULT_CONFIG,
      napcat: { url: "ws://127.0.0.1:3001" },
      access: accessConfig({ groups: [100] }),
      // 攒着消息：这一批留在队列里，导出时能看见。
      collect: { privateMs: 0, groupMs: 60_000 },
    }
    const ctx = {
      location: { directory: "/tmp" },
      storage,
      session: {
        create: async () => ({ id: "session-1" }),
        get: async (input: { sessionID: string }) =>
          sessions.get(input.sessionID) ?? { id: input.sessionID },
        prompt: async () => {},
        list: async () => ({ data: [] }),
      },
    } as unknown as Plugin.Context
    return new SessionManager(
      ctx,
      config,
      logger,
      { directory: root },
      undefined,
      undefined,
      undefined,
      undefined,
      canWrite,
    )
  }

  /** 一条可接手的在途状态。 */
  function handoverState(overrides: Partial<HandoverState> = {}): HandoverState {
    return {
      target: group(100),
      sessionID: "session-1",
      current: { text: "在吗", files: [], atMe: true, wake: "mention", role: "owner" },
      awaitingSend: true,
      reminders: 0,
      lastDispatchAt: 100,
      idleAt: 0,
      buffer: [],
      pendingAttempts: 0,
      ...overrides,
    }
  }

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "qq-handover-storage-"))
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it("写进去的状态由另一个实例取走并接手", async () => {
    const { api } = createStorage()
    const sessions = new Map<string, Record<string, unknown>>()
    // 上游还在跑这一轮：接手方靠它判断那一轮还活着。
    sessions.set("session-1", { id: "session-1", time: { busy: 100, idle: 0 } })

    const first = createManager(api, sessions)
    await first.writeHandover([handoverState()])

    const second = createManager(api, sessions)
    const taken = await second.takeHandover()
    expect(taken).toHaveLength(1)
    expect(taken[0]?.sessionID).toBe("session-1")
    expect(taken[0]?.current?.text).toBe("在吗")
    expect(taken[0]?.current?.wake).toBe("mention")
    expect(taken[0]?.current?.atMe).toBe(true)

    expect(await second.adoptHandover(taken)).toBe(1)
    expect(second.hasActiveTurn("session-1")).toBe(true)
    expect(second.activeTurn("session-1")?.role).toBe("owner")
  })

  it("导出的状态落盘再取走，内容不丢", async () => {
    const { api } = createStorage()
    const sessions = new Map<string, Record<string, unknown>>()
    const first = createManager(api, sessions)
    // 消息攒在收集窗口里：还没投递，导出的是排队的那一批。
    await first.enqueue(group(100), {
      text: "在吗",
      files: [],
      atMe: true,
      role: "admin",
      wake: "mention",
      source: { id: "7", time: 200 },
    })

    await first.writeHandover(await first.exportHandover())

    const second = createManager(api, sessions)
    const taken = await second.takeHandover()
    expect(taken).toHaveLength(1)
    expect(taken[0]?.buffer).toHaveLength(1)
    expect(taken[0]?.buffer[0]?.text).toBe("在吗")
    expect(taken[0]?.buffer[0]?.role).toBe("admin")
    expect(taken[0]?.buffer[0]?.wake).toBe("mention")
    expect(taken[0]?.buffer[0]?.source).toEqual({ id: "7", time: 200 })
  })

  it("取走即删：第二个实例拿不到同一份", async () => {
    const { api } = createStorage()
    const sessions = new Map<string, Record<string, unknown>>()
    const first = createManager(api, sessions)
    await first.writeHandover([handoverState()])

    const second = createManager(api, sessions)
    expect(await second.takeHandover()).toHaveLength(1)

    const third = createManager(api, sessions)
    expect(await third.takeHandover()).toEqual([])
  })

  it("过期的交接记录丢掉", async () => {
    const { values, api } = createStorage()
    const sessions = new Map<string, Record<string, unknown>>()
    const first = createManager(api, sessions)
    await first.writeHandover([handoverState()])

    // 机器被占住、接班进程迟迟没起来：记录过期之后不能再拿。
    const record = values.get("handover") as { at: number }
    values.set("handover", { ...record, at: Date.now() - 6 * 60_000 })

    const second = createManager(api, sessions)
    expect(await second.takeHandover()).toEqual([])
    expect(values.has("handover")).toBe(false)
  })

  it("格式不对的记录整份丢掉", async () => {
    const { values, api } = createStorage()
    const sessions = new Map<string, Record<string, unknown>>()

    // 半个交接状态比没有更糟：接过去只会拿到对不上的会话。
    values.set("handover", { at: Date.now(), states: [{ target: { kind: "group" } }] })
    const second = createManager(api, sessions)
    expect(await second.takeHandover()).toEqual([])

    values.set("handover", "junk")
    expect(await second.takeHandover()).toEqual([])
  })

  it("上游已经空闲时丢掉那一轮，攒着的消息还在", async () => {
    const { api } = createStorage()
    const sessions = new Map<string, Record<string, unknown>>()
    // 交接时上游已经把这一轮跑完了。
    sessions.set("session-1", { id: "session-1", time: { busy: 0, idle: Date.now() } })

    const first = createManager(api, sessions)
    await first.writeHandover([
      handoverState({ buffer: [{ text: "第二条", files: [], atMe: false }] }),
    ])

    const second = createManager(api, sessions)
    const taken = await second.takeHandover()
    expect(taken).toHaveLength(1)
    // 这一轮不接：接着一个已经结束的轮次只会留下假的在途状态。
    expect(taken[0]?.current).toBeUndefined()
    expect(taken[0]?.awaitingSend).toBe(false)
    // 排队的那一批没有丢，由接手方接着投。
    expect(taken[0]?.buffer.map((turn) => turn.text)).toEqual(["第二条"])
  })

  it("没拿到机器锁不写", async () => {
    const { values, api } = createStorage()
    const sessions = new Map<string, Record<string, unknown>>()
    const first = createManager(api, sessions, () => false)
    await first.writeHandover([handoverState()])
    // 没有锁还写，会把接管者刚建的状态盖掉。
    expect(values.has("handover")).toBe(false)
  })

  it("没有在途状态时不写", async () => {
    const { values, api } = createStorage()
    const sessions = new Map<string, Record<string, unknown>>()
    const first = createManager(api, sessions)
    await first.writeHandover([])
    expect(values.has("handover")).toBe(false)
  })
})
