/**
 * 意外中断后的自动续跑。
 *
 * 覆盖四条路径：意外中断接着跑、用户 `/stop` 不跑、续跑次数用尽后停下、
 * 重启交接后把被打断的一轮接着跑。
 */

import { describe, expect, it, vi } from "vitest"
import type { Plugin } from "@opencode/plugin"
import { DEFAULT_CONFIG, type QQBotConfig } from "../src/config"
import type { ChatTarget } from "../src/chat"
import type { Logger } from "../src/logger"
import {
  INTERRUPTED_NOTICE,
  RESUME_GIVEUP_NOTICE,
  RESUME_NOTICE,
  SessionManager,
} from "../src/session/manager"
import { accessConfig } from "./fixtures"

const logger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
}

const group = (id: number): ChatTarget => ({ kind: "group", id })
const turn = (text: string) => ({ text, files: [], atMe: true })

/** 同一张存储表、同一批上游会话，用来模拟重启与交接。 */
function createWorld() {
  const tables = new Map<string, unknown>()
  const sessions = new Set<string>()
  /** 上游正在执行的会话。 */
  const busy = new Set<string>()
  const prompts: Array<{ sessionID: string; text: string }> = []
  const synthetics: Array<{ sessionID: string; text: string }> = []
  const notices: Array<{ target: ChatTarget; text: string }> = []
  let created = 0

  const storage = {
    get: vi.fn(async (key: string) => tables.get(key)),
    set: vi.fn(async (key: string, value: unknown) => {
      tables.set(key, value)
    }),
  }

  const create = (overrides: Partial<QQBotConfig> = {}): SessionManager => {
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
        interrupt: vi.fn(async () => ({ interrupted: true })),
        prompt: vi.fn(async (input: { sessionID: string; text: string }) => {
          prompts.push({ sessionID: input.sessionID, text: input.text })
        }),
        synthetic: vi.fn(async (input: { sessionID: string; text: string }) => {
          synthetics.push({ sessionID: input.sessionID, text: input.text })
        }),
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
      ...overrides,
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

  return { tables, sessions, busy, prompts, synthetics, notices, create }
}

describe("意外中断后的自动续跑", () => {
  it("在同一会话里补一条续跑指令，这一轮不结束", async () => {
    const world = createWorld()
    const manager = world.create()
    await manager.enqueue(group(100), turn("把这段分析写完"))

    world.busy.add("session-1")
    await manager.handleExecutionEnd("session-1", "session.execution.interrupted")

    expect(world.synthetics).toHaveLength(1)
    expect(world.synthetics[0]?.sessionID).toBe("session-1")
    expect(world.synthetics[0]?.text).toContain("[续跑]")
    // 续跑就是这一轮：轮次与发送权限都还在。
    expect(manager.hasActiveTurn("session-1")).toBe(true)
    expect(manager.describeTurn("session-1").awaitingSend).toBe(true)
    expect(world.notices).toEqual([{ target: group(100), text: RESUME_NOTICE }])
    // 不另开新会话。
    expect(world.sessions.size).toBe(1)
  })

  it("模型已经发过消息时中断就是结束，不续跑", async () => {
    const world = createWorld()
    const manager = world.create()
    await manager.enqueue(group(100), turn("你好"))
    manager.markMessageSent("session-1")

    await manager.handleExecutionEnd("session-1", "session.execution.interrupted")

    expect(world.synthetics).toEqual([])
    expect(manager.hasActiveTurn("session-1")).toBe(false)
    expect(world.notices).toEqual([])
  })

  it("用户 /stop 引起的打断不续跑", async () => {
    const world = createWorld()
    const manager = world.create()
    await manager.enqueue(group(100), turn("你好"))
    world.busy.add("session-1")

    await manager.stopTarget(group(100))
    // 上游随后才把中断事件送上来：这是用户喊停的，不能再接着跑。
    await manager.handleExecutionEnd("session-1", "session.execution.interrupted")

    expect(world.synthetics).toEqual([])
    expect(manager.hasActiveTurn("session-1")).toBe(false)
    // 只补一句「已停止」，没有续跑提示。
    expect(world.notices).toEqual([{ target: group(100), text: INTERRUPTED_NOTICE }])
    expect(manager.isStopped("session-1")).toBe(false)
  })

  it("连续中断到次数上限后停下并告知用户", async () => {
    const world = createWorld()
    const manager = world.create({ resume: { enabled: true, maxAttempts: 2 } })
    await manager.enqueue(group(100), turn("你好"))

    world.busy.add("session-1")
    await manager.handleExecutionEnd("session-1", "session.execution.interrupted")
    await manager.handleExecutionEnd("session-1", "session.execution.interrupted")
    expect(world.synthetics).toHaveLength(2)

    // 第三次中断：预算用尽，不再续跑。
    await manager.handleExecutionEnd("session-1", "session.execution.interrupted")
    expect(world.synthetics).toHaveLength(2)
    expect(manager.hasActiveTurn("session-1")).toBe(false)
    // 用尽的提示不受失败提示冷却限制：用户一定看得到。
    expect(world.notices.at(-1)).toEqual({ target: group(100), text: RESUME_GIVEUP_NOTICE })
  })

  it("关掉续跑时退回只补一条中断提示", async () => {
    const world = createWorld()
    const manager = world.create({ resume: { enabled: false, maxAttempts: 3 } })
    await manager.enqueue(group(100), turn("你好"))

    await manager.handleExecutionEnd("session-1", "session.execution.interrupted")

    expect(world.synthetics).toEqual([])
    expect(manager.hasActiveTurn("session-1")).toBe(false)
    expect(world.notices).toEqual([{ target: group(100), text: INTERRUPTED_NOTICE }])
  })
})

describe("重启交接后的续跑", () => {
  it("接手被打断的轮次后补续跑指令，并把缓存的消息留着", async () => {
    const world = createWorld()
    const first = world.create()
    await first.enqueue(group(100), turn("把报告写完"))
    expect(world.prompts).toHaveLength(1)

    // 进程在这里退出：模型还没发过话，上游已经空闲。
    const handover = await first.exportHandover()
    expect(handover).toHaveLength(1)

    const second = world.create()
    await second.load()
    expect(await second.adoptHandover(handover)).toBe(1)
    // 接手方不等新消息，立刻把这一轮接着跑。
    expect(await second.resumePending()).toBe(1)

    expect(world.synthetics).toHaveLength(1)
    expect(world.synthetics[0]?.sessionID).toBe("session-1")
    expect(world.synthetics[0]?.text).toContain("[续跑]")
    expect(second.hasActiveTurn("session-1")).toBe(true)
    // 续跑没有重投原消息，也没有另开会话。
    expect(world.prompts).toHaveLength(1)
    expect(world.sessions.size).toBe(1)
  })

  it("交接时模型已经发过话，这一轮按完成处理", async () => {
    const world = createWorld()
    const first = world.create()
    await first.enqueue(group(100), turn("你好"))
    first.markMessageSent("session-1")

    const handover = await first.exportHandover()
    expect(handover).toHaveLength(1)
    expect(handover[0]?.awaitingSend).toBe(false)

    const second = world.create()
    await second.load()
    expect(await second.adoptHandover(handover)).toBe(1)
    // 模型发过话：这一轮没什么可续的，也不留下假的在途轮次。
    expect(await second.resumePending()).toBe(0)
    expect(world.synthetics).toEqual([])
    expect(second.hasActiveTurn("session-1")).toBe(false)
  })

  it("续跑预算跨重启不归零", async () => {
    const world = createWorld()
    const first = world.create({ resume: { enabled: true, maxAttempts: 1 } })
    await first.enqueue(group(100), turn("把报告写完"))

    world.busy.add("session-1")
    await first.handleExecutionEnd("session-1", "session.execution.interrupted")
    // 第一次中断：续跑一次，预算用掉。
    expect(world.synthetics).toHaveLength(1)
    await first.flush()

    // 进程在这里重启：预算不能因为重启归零，否则上限可以被重启绕过。
    const second = world.create({ resume: { enabled: true, maxAttempts: 1 } })
    await second.load()
    expect(await second.restoreInflight()).toBe(1)

    await second.handleExecutionEnd("session-1", "session.execution.interrupted")
    // 预算已经用完：不再续跑。
    expect(world.synthetics).toHaveLength(1)
    expect(world.notices.at(-1)).toEqual({ target: group(100), text: RESUME_GIVEUP_NOTICE })
  })

  it("用户喊停后重启不续跑", async () => {
    const world = createWorld()
    const first = world.create()
    await first.enqueue(group(100), turn("你好"))
    world.busy.add("session-1")

    await first.stopTarget(group(100))
    await first.flush()

    // 进程在这里重启：上游那一轮还在跑，中断事件随后才到。
    const second = world.create()
    await second.load()
    await second.restoreInflight()
    // 喊停的限制跟着恢复：上游那一轮不许再往群里发消息。
    expect(second.isStopped("session-1")).toBe(true)

    await second.handleExecutionEnd("session-1", "session.execution.interrupted")
    // 用户喊停过：这一轮不续跑。
    expect(world.synthetics).toEqual([])
  })
})
