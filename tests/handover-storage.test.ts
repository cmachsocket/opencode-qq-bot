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
import { targetKey, type ChatTarget } from "../src/chat"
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
  function createStorage(options: { scan?: boolean } = {}): {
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
      ...(options.scan === false
        ? {}
        : {
            // 按前缀翻页：和宿主的 scan 一样，after 是上一页最后一键。
            scan: async (scanOptions: { prefix: string; after?: string; limit?: number }) => {
              const keys = [...values.keys()]
                .filter((key) => key.startsWith(scanOptions.prefix))
                .filter((key) => scanOptions.after === undefined || key > scanOptions.after)
                .sort()
              const page = keys.slice(0, scanOptions.limit ?? 100)
              const entries = page.map((key) => ({ key, value: values.get(key) }))
              const next = keys.length > page.length ? page[page.length - 1] : undefined
              return { entries, ...(next ? { next } : {}) }
            },
          }),
    } as unknown as Plugin.Context["storage"]
    return { values, api }
  }

  /** 造一个只认存储与上游会话的实例。 */
  function createManager(
    storage: Plugin.Context["storage"],
    sessions: Map<string, Record<string, unknown>>,
    canWrite?: () => boolean,
    lockPath?: string,
    ownsChat?: (target: ChatTarget) => boolean,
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
      { directory: root, ...(lockPath ? { lockPath } : {}) },
      undefined,
      undefined,
      undefined,
      undefined,
      canWrite,
      ownsChat,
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
    const record = values.get("handover:group:100") as { at: number }
    values.set("handover:group:100", { ...record, at: Date.now() - 6 * 60_000 })

    const second = createManager(api, sessions)
    expect(await second.takeHandover()).toEqual([])
    expect(values.has("handover:group:100")).toBe(false)
  })

  it("格式不对的记录整份丢掉", async () => {
    const { values, api } = createStorage()
    const sessions = new Map<string, Record<string, unknown>>()

    // 半个交接状态比没有更糟：接过去只会拿到对不上的会话。
    values.set("handover:group:100", {
      at: Date.now(),
      state: { target: { kind: "group" } },
    })
    const second = createManager(api, sessions)
    expect(await second.takeHandover()).toEqual([])

    values.set("handover:group:100", "junk")
    expect(await second.takeHandover()).toEqual([])

    // 旧格式的整包记录坏掉也整份丢掉。
    values.set("handover", { at: Date.now(), states: [{ target: { kind: "group" } }] })
    expect(await second.takeHandover()).toEqual([])
  })

  it("上游已经空闲时留下没跑完的那一轮，攒着的消息还在", async () => {
    const { api } = createStorage()
    const sessions = new Map<string, Record<string, unknown>>()
    // 交接时上游已经空闲：这一轮被打断在半路，模型一句话都没发过。
    sessions.set("session-1", { id: "session-1", time: { busy: 0, idle: Date.now() } })

    const first = createManager(api, sessions)
    await first.writeHandover([
      handoverState({ buffer: [{ text: "第二条", files: [], atMe: false }] }),
    ])

    const second = createManager(api, sessions)
    const taken = await second.takeHandover()
    expect(taken).toHaveLength(1)
    // 这一轮留着：接手方补一条续跑指令接着做完，不能当成已经完成。
    expect(taken[0]?.current?.text).toBe("在吗")
    expect(taken[0]?.resumeNeeded).toBe(true)
    // 排队的那一批没有丢，由接手方接着投。
    expect(taken[0]?.buffer.map((turn) => turn.text)).toEqual(["第二条"])
  })

  it("上游已经空闲且模型发过话时，那一轮已经跑完", async () => {
    const { api } = createStorage()
    const sessions = new Map<string, Record<string, unknown>>()
    sessions.set("session-1", { id: "session-1", time: { busy: 0, idle: Date.now() } })

    const first = createManager(api, sessions)
    await first.writeHandover([handoverState({ awaitingSend: false })])

    const second = createManager(api, sessions)
    const taken = await second.takeHandover()
    expect(taken).toHaveLength(1)
    // 自动回复已经发过：这一轮没什么可续的。
    expect(taken[0]?.current).toBeUndefined()
    expect(taken[0]?.awaitingSend).toBe(false)
    expect(taken[0]?.resumeNeeded).toBeUndefined()
  })

  it("不同聊天的状态各存各的，互不覆盖", async () => {
    const { values, api } = createStorage()
    const sessions = new Map<string, Record<string, unknown>>()

    const first = createManager(api, sessions)
    await first.writeHandover([handoverState()])

    // 另一个聊天的属主也来写：只该动自己那条键。
    const other = createManager(api, sessions)
    await other.writeHandover([handoverState({ target: group(200) })])

    expect([...values.keys()].sort()).toEqual(["handover:group:100", "handover:group:200"])
  })

  it("取走只影响被接手的聊天，其余状态写回去还在", async () => {
    const { api } = createStorage()
    const sessions = new Map<string, Record<string, unknown>>()
    const first = createManager(api, sessions)
    await first.writeHandover([handoverState(), handoverState({ target: group(200) })])

    // 接手方只认领得到 100，200 归别人：认清之后把 200 原样写回。
    const second = createManager(api, sessions)
    const taken = await second.takeHandover()
    expect(taken.map((item) => item.target.id).sort()).toEqual([100, 200])
    const rest = taken.filter((item) => item.target.id === 200)
    await second.writeHandover(rest)

    const third = createManager(api, sessions)
    const left = await third.takeHandover()
    expect(left.map((item) => item.target.id)).toEqual([200])
  })

  it("旧格式的整包记录仍能接手", async () => {
    const { values, api } = createStorage()
    const sessions = new Map<string, Record<string, unknown>>()
    sessions.set("session-1", { id: "session-1", time: { busy: 100, idle: 0 } })

    // 升级前写下的记录：所有聊天挤在一条键里，升级后第一次启动要接得住。
    values.set("handover", {
      at: Date.now(),
      states: [
        {
          target: { kind: "group", id: 100 },
          sessionID: "session-1",
          current: { text: "在吗", files: [], atMe: true, wake: "mention", role: "owner" },
          awaitingSend: true,
          reminders: 0,
          lastDispatchAt: 100,
          idleAt: 0,
          buffer: [],
          pendingAttempts: 0,
        },
      ],
    })

    const second = createManager(api, sessions)
    const taken = await second.takeHandover()
    expect(taken).toHaveLength(1)
    expect(taken[0]?.current?.text).toBe("在吗")
    expect(values.has("handover")).toBe(false)
  })

  it("按聊天分键的状态优先于旧格式里的同一条", async () => {
    const { values, api } = createStorage()
    const sessions = new Map<string, Record<string, unknown>>()
    sessions.set("session-1", { id: "session-1", time: { busy: 100, idle: 0 } })
    const first = createManager(api, sessions)
    await first.writeHandover([
      handoverState({ current: { ...handoverState().current!, text: "新的" } }),
    ])

    values.set("handover", {
      at: Date.now(),
      states: [
        {
          target: { kind: "group", id: 100 },
          sessionID: "session-1",
          current: { text: "旧的", files: [], atMe: true, wake: "mention", role: "owner" },
          awaitingSend: true,
          reminders: 0,
          lastDispatchAt: 100,
          idleAt: 0,
          buffer: [],
          pendingAttempts: 0,
        },
        {
          target: { kind: "group", id: 200 },
          buffer: [{ text: "另一个聊天", files: [], atMe: false }],
          awaitingSend: false,
          reminders: 0,
          lastDispatchAt: 100,
          idleAt: 0,
          pendingAttempts: 0,
        },
      ],
    })

    const second = createManager(api, sessions)
    const taken = await second.takeHandover()
    expect(taken).toHaveLength(2)
    expect(taken.find((item) => item.target.id === 100)?.current?.text).toBe("新的")
    expect(taken.find((item) => item.target.id === 200)?.buffer[0]?.text).toBe("另一个聊天")
  })

  it("没拿到机器锁不写", async () => {
    const { values, api } = createStorage()
    const sessions = new Map<string, Record<string, unknown>>()
    const first = createManager(api, sessions, () => false)
    await first.writeHandover([handoverState()])
    // 没有锁还写，会把接管者刚建的状态盖掉。
    expect([...values.keys()].filter((key) => key.startsWith("handover"))).toEqual([])
  })

  it("没有在途状态时不写", async () => {
    const { values, api } = createStorage()
    const sessions = new Map<string, Record<string, unknown>>()
    const first = createManager(api, sessions)
    await first.writeHandover([])
    expect([...values.keys()].filter((key) => key.startsWith("handover"))).toEqual([])
  })

  it("旧宿主没有 scan 时用共享写锁合并，两个属主并发写不互相覆盖", async () => {
    const { values, api } = createStorage({ scan: false })
    const sessions = new Map<string, Record<string, unknown>>()
    const lockPath = join(root, "state.lock")

    const first = createManager(api, sessions, undefined, lockPath)
    const second = createManager(api, sessions, undefined, lockPath)
    await Promise.all([
      first.writeHandover([handoverState()]),
      second.writeHandover([handoverState({ target: group(200) })]),
    ])

    // 只有一条旧格式记录，但两个聊天的状态都在。
    expect(values.has("handover")).toBe(true)
    const record = values.get("handover") as { states: Array<{ target: { id: number } }> }
    expect(record.states.map((state) => state.target.id).sort()).toEqual([100, 200])

    // 取走即删，两个聊天都能接手。
    const third = createManager(api, sessions, undefined, lockPath)
    const taken = await third.takeHandover()
    expect(taken.map((item) => item.target.id).sort()).toEqual([100, 200])
    expect(values.has("handover")).toBe(false)
  })

  it("交出去的聊天不写：非属主不会覆盖别的聊天的记录", async () => {
    const { values, api } = createStorage()
    const sessions = new Map<string, Record<string, unknown>>()
    const owner = createManager(api, sessions)
    await owner.writeHandover([handoverState()])

    // 100 已经交给别人：本实例即使还持有别的聊天，也不能写 100。
    const yielded = createManager(
      api,
      sessions,
      undefined,
      undefined,
      (target) => target.id !== 100,
    )
    await yielded.writeHandover([
      handoverState({
        current: { text: "旧状态", files: [], atMe: true, wake: "mention", role: "owner" },
      }),
    ])
    const stored = values.get("handover:group:100") as { state: { current: { text: string } } }
    expect(stored.state.current.text).toBe("在吗")
  })

  it("放回别人的状态只补写缺失记录，不覆盖属主刚写的", async () => {
    const { values, api } = createStorage()
    const sessions = new Map<string, Record<string, unknown>>()
    const owner = createManager(api, sessions)
    await owner.writeHandover([handoverState()])

    const other = createManager(api, sessions, undefined, undefined, () => false)
    await other.writeHandover(
      [
        handoverState({
          current: { text: "别人写回", files: [], atMe: true, wake: "mention", role: "owner" },
        }),
      ],
      { unowned: "keep" },
    )
    const stored = values.get("handover:group:100") as { state: { current: { text: string } } }
    expect(stored.state.current.text).toBe("在吗")

    // 共享存储里没有记录的聊天仍然补写。
    await other.writeHandover([handoverState({ target: group(200) })], { unowned: "keep" })
    expect(values.has("handover:group:200")).toBe(true)
  })

  it("认领到聊天后只取走该聊天的交接状态", async () => {
    const { values, api } = createStorage()
    const sessions = new Map<string, Record<string, unknown>>()
    sessions.set("session-1", { id: "session-1", time: { busy: 100, idle: 0 } })
    const first = createManager(api, sessions)
    await first.writeHandover([handoverState(), handoverState({ target: group(200) })])

    const second = createManager(api, sessions)
    const taken = await second.takeHandoverFor(group(100))
    expect(taken?.current?.text).toBe("在吗")
    expect(values.has("handover:group:100")).toBe(false)
    expect(values.has("handover:group:200")).toBe(true)
  })

  it("旧宿主只有整包记录时，只取走被认领的那个聊天", async () => {
    const { values, api } = createStorage({ scan: false })
    const sessions = new Map<string, Record<string, unknown>>()
    sessions.set("session-1", { id: "session-1", time: { busy: 100, idle: 0 } })
    const lockPath = join(root, "state.lock")
    const first = createManager(api, sessions, undefined, lockPath)
    await first.writeHandover([handoverState(), handoverState({ target: group(200) })])

    const second = createManager(api, sessions, undefined, lockPath)
    const taken = await second.takeHandoverFor(group(100))
    expect(taken?.current?.text).toBe("在吗")
    const record = values.get("handover") as { states: Array<{ target: { id: number } }> }
    expect(record.states.map((state) => state.target.id)).toEqual([200])
  })

  it("让出聊天时把在途状态存进共享存储", async () => {
    const { values, api } = createStorage()
    const sessions = new Map<string, Record<string, unknown>>()
    // 消息到达时聊天还归本实例，让出之后才换成别人的。
    let owned = true
    const manager = createManager(api, sessions, undefined, undefined, () => owned)
    await manager.enqueue(group(100), {
      text: "在吗",
      files: [],
      atMe: true,
      role: "owner",
      wake: "mention",
      source: { id: "7", time: 200 },
    })
    owned = false
    await manager.handoverChat(group(100))
    expect(values.has("handover:group:100")).toBe(true)
  })

  it("易主后交出的在途消息由接手方接手，不会两边都没有", async () => {
    const { values, api } = createStorage()
    const sessions = new Map<string, Record<string, unknown>>()
    sessions.set("session-1", { id: "session-1", time: { busy: 100, idle: 0 } })
    // 消息到达时聊天还归本实例，让出之后才换成别人的。
    let owned = true
    const first = createManager(api, sessions, undefined, undefined, () => owned)
    await first.enqueue(group(100), {
      text: "还在吗",
      files: [],
      atMe: true,
      role: "owner",
      wake: "mention",
      source: { id: "8", time: 300 },
    })
    owned = false
    // 聊天易主：本地不再投递这批消息，但也不能就地清掉——
    // 清掉的是交接那一步，写进共享存储成功之后才清。
    await first.resumeBuffered()
    expect(first.snapshot()[0]?.buffered).toBe(1)
    // 在途消息先交出去。
    await first.handoverChat(group(100))
    // 交接写进了共享存储：本地这份才清掉，不会投两遍。
    expect(first.snapshot()[0]?.buffered).toBe(0)
    expect(values.has("handover:group:100")).toBe(true)

    // 接手方取走这一份：这条消息还在，不会两边都没有。
    const second = createManager(api, sessions)
    const taken = await second.takeHandoverFor(group(100))
    expect(taken?.buffer?.[0]?.text).toBe("还在吗")
  })

  it("旧宿主没有 scan 时，让出聊天也能补写在途状态", async () => {
    const { values, api } = createStorage({ scan: false })
    const sessions = new Map<string, Record<string, unknown>>()
    // 实例级闸门已经关了：让出最后一个聊天后 hasOwnedChat() 就是 false。
    let owned = true
    const manager = createManager(
      api,
      sessions,
      () => false,
      join(root, "state.lock"),
      () => owned,
    )
    await manager.enqueue(group(100), {
      text: "在吗",
      files: [],
      atMe: true,
      role: "owner",
      wake: "mention",
      source: { id: "7", time: 200 },
    })
    owned = false
    await manager.handoverChat(group(100))
    const record = values.get("handover") as {
      states: { target: ChatTarget }[]
    }
    expect(record.states.map((state) => targetKey(state.target))).toEqual(["group:100"])
  })
})
