/**
 * 主动说话心跳的连接闸门：单元用例。
 *
 * 要盯住的是：没连上 NapCat 时不发起主动说话（省掉一堆发不出去的日志），
 * 连接恢复以后立刻补一次检查（不用干等下一个心跳周期）。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { startProactive } from "../src/runtime/proactive"
import type { ConnectionState } from "../src/naplink/client"
import type { QQBotConfig } from "../src/config"
import type { Cleanup } from "../src/cleanup"
import type { Logger } from "../src/logger"
import type { ChatOwnership } from "../src/runtime/chat-ownership"
import type { SessionManager } from "../src/session/manager"

/** 参与主动说话的群聊。 */
const TARGET = { kind: "group", id: 100 } as const

/** 测试里的连接状态：连上以后要能改，还要能广播状态变化。 */
interface MutableConnection {
  connected: boolean
  connectionState: ConnectionState
  onConnectionStateChange: (listener: (state: ConnectionState) => void) => () => void
  /** 广播一次连接状态变化。 */
  emit: (state: ConnectionState) => void
}

/** 记日志用的假 logger。 */
function makeLogger() {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  } satisfies Logger
}

/** 主动说话的配置：心跳 1 秒一次，沉默超过阈值就可能开口。 */
const CONFIG = {
  proactive: {
    enabled: true,
    silenceThresholdSeconds: 100,
    startProbability: 0.01,
    probabilityPerHour: 0.05,
    tickSeconds: 1,
  },
  access: {
    allow: { groups: [100], users: [] },
    deny: { groups: [], users: [] },
    allowAllWhenEmpty: false,
  },
  ownerQQ: 10001,
} as unknown as QQBotConfig

/** 造一个能改状态、能广播状态的假连接。 */
function makeConnection(connected: boolean, connectionState: ConnectionState): MutableConnection {
  const listeners = new Set<(state: ConnectionState) => void>()
  return {
    connected,
    connectionState,
    onConnectionStateChange(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    emit(state) {
      this.connected = state === "connected"
      this.connectionState = state
      for (const listener of [...listeners]) listener(state)
    },
  }
}

/** 装一个主动说话心跳，返回控制它需要的把手。 */
function startHeartbeat(connection: MutableConnection) {
  const logger = makeLogger()
  const proactive = vi.fn(async () => {})
  const ownership = { owns: () => true } as unknown as ChatOwnership
  const manager = {
    silenceSeconds: () => 10_000,
    proactive,
  } as unknown as SessionManager
  const overrides = {
    current: async () => ({
      chats: { "group:100": { "proactive.enabled": true, "proactive.startProbability": 1 } },
    }),
    for: async () => ({ "proactive.enabled": true, "proactive.startProbability": 1 }),
  }
  const cleanup = { add: vi.fn() } as unknown as Cleanup
  startProactive({
    config: CONFIG,
    logger,
    ownership,
    manager,
    chatRole: "dedicated",
    overrides: overrides as never,
    connection,
    cleanup,
    setProactiveTimer: vi.fn(),
  })
  return { logger, proactive, cleanup }
}

describe("主动说话的连接闸门", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    // 概率固定在中间值：让主动说话一定会触发。
    vi.spyOn(Math, "random").mockReturnValue(0.5)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it("没连上 NapCat 时跳过主动说话并说明原因", async () => {
    const connection = makeConnection(false, "idle")
    const { logger, proactive } = startHeartbeat(connection)

    await vi.advanceTimersByTimeAsync(1000)

    expect(proactive).not.toHaveBeenCalled()
    expect(logger.info).toHaveBeenCalledWith("NapCat 未连接，跳过本次主动说话", {
      state: "idle",
    })
  })

  it("重连过程中同样跳过主动说话", async () => {
    const connection = makeConnection(false, "connecting")
    const { logger, proactive } = startHeartbeat(connection)

    await vi.advanceTimersByTimeAsync(1000)

    expect(proactive).not.toHaveBeenCalled()
    expect(logger.info).toHaveBeenCalledWith("NapCat 未连接，跳过本次主动说话", {
      state: "connecting",
    })
  })

  it("连接恢复后自动接着主动说话", async () => {
    const connection = makeConnection(false, "backoff")
    const { logger, proactive } = startHeartbeat(connection)

    await vi.advanceTimersByTimeAsync(1000)
    expect(proactive).not.toHaveBeenCalled()

    // 连接回来了：下一次心跳照常开口。
    connection.connected = true
    connection.connectionState = "connected"
    await vi.advanceTimersByTimeAsync(1000)

    expect(proactive).toHaveBeenCalledTimes(1)
    expect(proactive).toHaveBeenCalledWith(TARGET, expect.any(String))
    expect(logger.info).toHaveBeenCalledWith("群 100 沉默达到阈值，主动发起话题")
  })

  it("连上时正常主动说话，不打跳过日志", async () => {
    const connection = makeConnection(true, "connected")
    const { logger, proactive } = startHeartbeat(connection)

    await vi.advanceTimersByTimeAsync(1000)

    expect(proactive).toHaveBeenCalledTimes(1)
    expect(logger.info).not.toHaveBeenCalledWith(
      "NapCat 未连接，跳过本次主动说话",
      expect.anything(),
    )
  })

  it("断线时错过的心跳在恢复后立刻补一次", async () => {
    const connection = makeConnection(false, "backoff")
    const { logger, proactive } = startHeartbeat(connection)

    // 断线期间这一轮心跳被跳过。
    await vi.advanceTimersByTimeAsync(1000)
    expect(proactive).not.toHaveBeenCalled()

    // 连接恢复：不用等下一个心跳周期，立刻补一次检查。
    connection.emit("connected")
    await vi.advanceTimersByTimeAsync(0)

    expect(proactive).toHaveBeenCalledTimes(1)
    expect(logger.info).toHaveBeenCalledWith("NapCat 连接已恢复，补一次主动说话检查")
  })

  it("恢复后只补一次，不重复补", async () => {
    const connection = makeConnection(false, "backoff")
    const { proactive } = startHeartbeat(connection)

    await vi.advanceTimersByTimeAsync(1000)
    connection.emit("connected")
    await vi.advanceTimersByTimeAsync(0)
    expect(proactive).toHaveBeenCalledTimes(1)

    // 再广播一次连接状态：没有新错过的心跳就不补。
    connection.emit("connected")
    await vi.advanceTimersByTimeAsync(0)
    expect(proactive).toHaveBeenCalledTimes(1)
  })

  it("卸载时取消连接状态订阅", () => {
    const connection = makeConnection(true, "connected")
    const { cleanup } = startHeartbeat(connection)

    expect(cleanup.add).toHaveBeenCalledWith(
      "取消连接状态订阅",
      expect.any(Function),
      expect.any(Number),
    )
  })
})
