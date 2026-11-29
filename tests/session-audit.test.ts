/**
 * 会话管理审计里确认的问题的回归用例。
 *
 * 每条用例断言的是**修复后**的行为，对应 docs/reviews/session-audit.md 里的一条结论：
 * 修复前这些用例会失败。对应条目见 docs/reference/known-issues.md。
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
        compact: vi.fn(async () => ({ id: "compaction-1" })),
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
  it("接手在途轮次后，新消息要等上游结束才投递", async () => {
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

    // 上游还在执行：新消息留在队列里，不往同一个会话上再投一轮。
    await second.enqueue(group(100), turn("第二条"))
    await second.flush()
    expect(world.prompts).toHaveLength(1)
    // 恢复出来的那轮没有被新轮次覆盖：它的角色与发送权限都还在。
    expect(second.currentTurn("session-1")?.text).toBe("")

    // 上游这一轮结束之后，队列里的消息才投出去。
    world.busy.delete("session-1")
    await second.handleExecutionEnd("session-1", "session.execution.succeeded")
    await second.flush()
    expect(world.prompts).toHaveLength(2)
    expect(world.prompts[1]?.text).toBe("第二条")
  })
})

describe("时钟回拨（known-issues 同名条目）", () => {
  it("回拨时钟后新一轮的在途版本仍然比存量新，墓碑也清得掉旧记录", async () => {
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
      // 版本不再退回回拨后的时间：新记录比存量的那条新，重启后能恢复出这一轮。
      expect(world.inflight()["group:100"]?.turnStartedAt).toBe(1_000_001)

      // 这一轮结束写的墓碑同样盖得住旧记录，旧记录不会变成永久上界。
      await second.handleExecutionEnd("session-1", "session.execution.succeeded")
      await second.flush()
      expect(world.inflight()["group:100"]).toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe("失败批次重试（known-issues 同名条目）", () => {
  it("上游还在执行时，冻结的批次不会被重投", async () => {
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

    // 上游还在跑：重试排队等着，不往同一个会话上再投一轮。
    expect(world.prompts).toHaveLength(1)
    expect(manager.describeTurn("session-1").pending).toBe(true)
  })
})

describe("/stop 与 /reset 的打断判定（known-issues 同名条目）", () => {
  it("上游没给结论时 /stop 按没打断处理", async () => {
    const world = createWorld()
    const manager = world.create()
    await manager.enqueue(group(100), turn("你好"))
    world.busy.add("session-1")
    world.setInterruptResult(undefined)

    const result = await manager.stopTarget(group(100))

    expect(result.interrupted).toBe(false)
    // 没打断就不发「已停止」的通知：上游那一轮可能还在跑。
    expect(world.notices).toEqual([])
  })

  it("上游明确说没打断时，/stop 与 /reset 给出相同的结论", async () => {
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
    // 两处口径一致：上游说没打断，就都按没打断算。
    expect((await reset.resetTarget(group(100))).interrupted).toBe(false)
  })

  it("上游打断成功时 /stop 仍然补一句已停止", async () => {
    const world = createWorld()
    const manager = world.create()
    await manager.enqueue(group(100), turn("你好"))
    world.busy.add("session-1")

    const result = await manager.stopTarget(group(100))

    expect(result.interrupted).toBe(true)
    expect(world.notices).toEqual([{ target: group(100), text: INTERRUPTED_NOTICE }])
  })
})

describe("用户停止后的发送限制", () => {
  it("/stop 之后拦下上游那一轮的发送，上游结束后恢复", async () => {
    const world = createWorld()
    const manager = world.create()
    await manager.enqueue(group(100), turn("你好"))
    world.busy.add("session-1")

    await manager.stopTarget(group(100))
    expect(manager.isStopped("session-1")).toBe(true)

    // 上游这一轮结束：限制随之撤掉，人工在 TUI 里驱动会话不受影响。
    await manager.handleExecutionEnd("session-1", "session.execution.interrupted")
    expect(manager.isStopped("session-1")).toBe(false)
  })

  it("轮次已经结束后再 /stop 不留下停止标记", async () => {
    const world = createWorld()
    const manager = world.create()
    await manager.enqueue(group(100), turn("你好"))
    await manager.handleExecutionEnd("session-1", "session.execution.succeeded")

    await manager.stopTarget(group(100))
    expect(manager.isStopped("session-1")).toBe(false)
  })
})

describe("实例交接（known-issues 同名条目）", () => {
  it("交接带上轮次开始时间与历史补齐标记", async () => {
    const world = createWorld()
    const first = world.create()
    await first.enqueue(group(100), turn("你好"))

    const handover = await first.exportHandover()
    expect(handover).toHaveLength(1)
    expect(handover[0]).toHaveProperty("turnStartedAt")
    expect(handover[0]?.historyDone).toBe(false)

    const second = world.create()
    expect(await second.adoptHandover(handover)).toBe(1)
    expect(second.currentTurn("session-1")?.text).toBe("你好")
  })
})

describe("轮次结束后的状态（known-issues 同名条目）", () => {
  it("idle 结束时轮次与 awaitingSend 一起清掉", async () => {
    const world = createWorld()
    const manager = world.create({ config: { reminder: { enabled: false, max: 2 } } })
    await manager.enqueue(group(100), turn("你好"))
    expect(manager.describeTurn("session-1").awaitingSend).toBe(true)

    await manager.handleIdle("session-1")

    expect(manager.hasActiveTurn("session-1")).toBe(false)
    // 轮次没了就不该再等着模型发消息：不留「没有轮次却还在等回复」的非法组合。
    expect(manager.describeTurn("session-1").awaitingSend).toBe(false)
  })
})

describe("/compact 的判忙（known-issues 同名条目）", () => {
  it("只按上游状态判忙：上游空闲就压缩，上游在跑就说忙", async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date(1_700_000_000_000))
      const world = createWorld()
      const manager = world.create()
      await manager.enqueue(group(100), turn("你好"))

      // 刚投递完还在宽限期内，先把时间推过去。
      vi.setSystemTime(new Date(1_700_000_000_000 + 10_000))
      // 上游空闲：本地还有轮次状态也照样压缩，压缩这条路不能跟着消息投递一起失效。
      expect(await manager.compactTarget(group(100))).toEqual({ compacted: true })

      world.busy.add("session-1")
      expect(await manager.compactTarget(group(100))).toEqual({ compacted: false, reason: "busy" })
    } finally {
      vi.useRealTimers()
    }
  })
})
