/**
 * 会话管理审计里确认的问题的回归用例。
 *
 * 每条用例记录的是**当前**行为，不是期望行为：断言写成现状，是为了把问题钉住，
 * 修复时用例应该跟着翻转。对应条目见 docs/known-issues.md 与 docs/session-audit.md。
 */
import { describe, expect, it, vi } from "vitest"
import type { Plugin } from "@opencode/plugin"
import { DEFAULT_CONFIG, type QQBotConfig } from "../src/config"
import type { ChatTarget } from "../src/chat"
import type { Logger } from "../src/logger"
import { INTERRUPTED_NOTICE, SessionManager } from "../src/session/manager"
import { accessConfig } from "./fixtures"

const logger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
}

const group = (id: number): ChatTarget => ({ kind: "group", id })
const turn = (text: string) => ({ text, files: [], atMe: false })

/** 存储里在途轮次的样子。 */
interface StoredInflight {
  sessionID: string
  turnStartedAt?: number
  lastDispatchAt: number
  awaitingSend: boolean
  at: number
}

/** 多个实例共用同一张存储表与同一批上游会话。 */
function createWorld() {
  const tables = new Map<string, unknown>()
  const sessions = new Set<string>()
  /** 上游正在执行的会话。 */
  const busy = new Set<string>()
  /** 每次投递记录一条；失败的也记，用来数尝试次数。 */
  const prompts: Array<{ sessionID: string; text: string }> = []
  const notices: Array<{ target: ChatTarget; text: string }> = []
  let created = 0
  /** 下一次投递失败：模拟客户端超时，但上游可能已经收到。 */
  let failPrompt = false
  /** 打断的返回值。 */
  let interruptResult: { interrupted: boolean } | undefined = { interrupted: true }

  const storage = {
    get: vi.fn(async (key: string) => tables.get(key)),
    set: vi.fn(async (key: string, value: unknown) => {
      tables.set(key, value)
    }),
  }

  const create = (options: { config?: Partial<QQBotConfig> } = {}): SessionManager => {
    const ctx = {
      location: { directory: "/tmp" },
      storage,
      session: {
        create: vi.fn(async () => {
          created += 1
          const id = `session-${created}`
          sessions.add(id)
          return { id }
        }),
        get: vi.fn(async (input: { sessionID: string }) => {
          if (!sessions.has(input.sessionID)) throw new Error("Session.NotFoundError")
          return {
            id: input.sessionID,
            time: busy.has(input.sessionID) ? { busy: Date.now() } : { idle: Date.now() },
          }
        }),
        remove: vi.fn(async () => {}),
        interrupt: vi.fn(async (_input: { sessionID: string }) => interruptResult),
        prompt: vi.fn(async (input: { sessionID: string; text: string }) => {
          prompts.push({ sessionID: input.sessionID, text: input.text })
          if (failPrompt) {
            failPrompt = false
            throw new Error("上游超时")
          }
        }),
        synthetic: vi.fn(async () => {}),
        list: vi.fn(async () => ({ data: [], cursor: {} })),
        switchAgent: vi.fn(async () => {}),
        switchModel: vi.fn(async () => {}),
      },
    } as unknown as Plugin.Context

    const config: QQBotConfig = {
      ...DEFAULT_CONFIG,
      napcat: { url: "ws://127.0.0.1:3001" },
      access: accessConfig({ groups: [100] }),
      collect: { privateMs: 0, groupMs: 0 },
      ...options.config,
    }

    return new SessionManager(
      ctx,
      config,
      logger,
      { directory: "/tmp" },
      undefined,
      async (target, text) => {
        notices.push({ target, text })
      },
    )
  }

  /** 存储里当前的在途轮次表。 */
  const inflight = (): Record<string, StoredInflight> =>
    (tables.get("inflight") ?? {}) as Record<string, StoredInflight>

  return {
    tables,
    sessions,
    busy,
    prompts,
    notices,
    inflight,
    create,
    /** 让下一次投递失败。 */
    failNextPrompt: () => {
      failPrompt = true
    },
    /** 设置打断的返回值。 */
    setInterruptResult: (value: { interrupted: boolean } | undefined) => {
      interruptResult = value
    },
  }
}

describe("重启后的第一次投递（known-issues 同名条目）", () => {
  it("接手在途轮次后，新消息仍会直接投给正在执行的上游会话", async () => {
    const world = createWorld()
    const first = world.create()
    await first.enqueue(group(100), turn("第一条"))
    await first.flush()
    expect(world.prompts).toHaveLength(1)
    // 这一轮还在上游跑着：进程这时重启。
    world.busy.add("session-1")

    const second = world.create()
    await second.load()
    expect(await second.restoreInflight()).toBe(1)
    expect(second.currentTurn("session-1")?.text).toBe("")

    // 修好后这条应该排队等上游结束；现在忙判定被整段跳过，直接又投了一轮。
    await second.enqueue(group(100), turn("第二条"))
    await second.flush()
    expect(world.prompts).toHaveLength(2)
    expect(world.prompts[1]?.text).toBe("第二条")

    // 接手时恢复的轮次被新轮次覆盖：它一调用发送工具，新轮次的真实回复就会被
    // send-guard 当成重复发送拒掉。
    expect(second.currentTurn("session-1")?.text).toBe("第二条")
    second.markMessageSent("session-1")
    expect(second.activeTurn("session-1")?.replied).toBe(true)
  })
})

describe("时钟回拨（known-issues 同名条目）", () => {
  it("回拨时钟后新一轮的在途状态写不进共享表，墓碑也清不掉旧记录", async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date(1_000_000))
      const world = createWorld()
      const first = world.create()
      await first.enqueue(group(100), turn("第一条"))
      await first.flush()
      expect(world.inflight()["group:100"]).toMatchObject({
        turnStartedAt: 1_000_000,
        lastDispatchAt: 1_000_000,
      })

      // 时钟被拨回 60 秒：新实例写出的版本比存量小。
      vi.setSystemTime(new Date(940_000))
      const second = world.create()
      await second.load()
      await second.enqueue(group(100), turn("第二条"))
      await second.flush()
      expect(world.prompts).toHaveLength(2)
      // 消息确实投出去了，但在途记录还是第一轮的：重启后会按旧轮次恢复。
      expect(world.inflight()["group:100"]).toMatchObject({
        turnStartedAt: 1_000_000,
        lastDispatchAt: 1_000_000,
      })

      // 这一轮结束写的墓碑同样盖不住旧记录，旧记录成了永久上界。
      await second.handleExecutionEnd("session-1", "session.execution.succeeded")
      await second.flush()
      expect(world.inflight()["group:100"]).toBeDefined()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe("失败批次重试（known-issues 同名条目）", () => {
  it("上游还在执行时，冻结的批次仍会被重投一次", async () => {
    const world = createWorld()
    world.failNextPrompt()
    const manager = world.create()
    await manager.enqueue(group(100), turn("第一条"))
    await manager.flush()
    expect(world.prompts).toHaveLength(1)
    expect(manager.describeTurn("session-1").pending).toBe(true)

    // 客户端超时不代表上游没收到：这一轮其实已经在执行。
    world.busy.add("session-1")
    await manager.enqueue(group(100), turn("第二条"))
    await manager.flush()

    // 修好后这里应该等上游结束；现在重试排在忙判定之前，又多投了一轮。
    expect(world.prompts).toHaveLength(2)
  })
})

describe("/stop 与 /reset 的打断判定（known-issues 同名条目）", () => {
  it("上游没给结论时 /stop 按已打断处理", async () => {
    const world = createWorld()
    const manager = world.create()
    await manager.enqueue(group(100), turn("你好"))
    world.busy.add("session-1")
    world.setInterruptResult(undefined)

    const result = await manager.stopTarget(group(100))

    expect(result.interrupted).toBe(true)
    expect(world.notices).toEqual([{ target: group(100), text: INTERRUPTED_NOTICE }])
  })

  it("上游明确说没打断时，/stop 与 /reset 给出相反的结论", async () => {
    const stopWorld = createWorld()
    const stop = stopWorld.create()
    await stop.enqueue(group(100), turn("你好"))
    stopWorld.busy.add("session-1")
    stopWorld.setInterruptResult({ interrupted: false })
    expect((await stop.stopTarget(group(100))).interrupted).toBe(false)

    const resetWorld = createWorld()
    const reset = resetWorld.create()
    await reset.enqueue(group(100), turn("你好"))
    resetWorld.busy.add("session-1")
    resetWorld.setInterruptResult({ interrupted: false })
    // 删除路径不读返回值：上游说没打断，它仍然报已打断。
    expect((await reset.resetTarget(group(100))).interrupted).toBe(true)
  })
})

describe("实例交接（known-issues 同名条目）", () => {
  it("交接状态里没有轮次开始时间，接手后在途版本退回投递时间", async () => {
    const world = createWorld()
    const first = world.create()
    await first.enqueue(group(100), turn("你好"))

    const handover = await first.exportHandover()
    expect(handover).toHaveLength(1)
    expect(handover[0]).not.toHaveProperty("turnStartedAt")
    expect(handover[0]).not.toHaveProperty("historyDone")

    const second = world.create()
    expect(await second.adoptHandover(handover)).toBe(1)
    expect(second.currentTurn("session-1")?.text).toBe("你好")
  })
})

describe("轮次结束后的状态（known-issues 同名条目）", () => {
  it("idle 结束时只清轮次，不重置 awaitingSend", async () => {
    const world = createWorld()
    const manager = world.create({ config: { reminder: { enabled: false, max: 2 } } })
    await manager.enqueue(group(100), turn("你好"))
    expect(manager.describeTurn("session-1").awaitingSend).toBe(true)

    await manager.handleIdle("session-1")

    expect(manager.hasActiveTurn("session-1")).toBe(false)
    // 现状：轮次没了但 awaitingSend 还是 true（当前无害，activeTurn 以 current 为准）。
    expect(manager.describeTurn("session-1").awaitingSend).toBe(true)
  })
})
