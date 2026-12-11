/**
 * 主动说话心跳的连接闸门：单元用例。
 *
 * 要盯住的是：没连上 NapCat 时不发起主动说话（省掉一堆发不出去的日志），
 * 以及连接恢复以后自动接着说话，不需要人工干预。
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

/** 测试里的连接状态：连上以后要能改。 */
interface MutableConnection {
  connected: boolean
  connectionState: ConnectionState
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
  startProactive({
    config: CONFIG,
    logger,
    ownership,
    manager,
    chatRole: "dedicated",
    overrides: overrides as never,
    connection,
    cleanup: { add: vi.fn() } as unknown as Cleanup,
    setProactiveTimer: vi.fn(),
  })
  return { logger, proactive }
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
    const connection: MutableConnection = { connected: false, connectionState: "idle" }
    const { logger, proactive } = startHeartbeat(connection)

    await vi.advanceTimersByTimeAsync(1000)

    expect(proactive).not.toHaveBeenCalled()
    expect(logger.info).toHaveBeenCalledWith("NapCat 未连接，跳过本次主动说话", {
      state: "idle",
    })
  })

  it("重连过程中同样跳过主动说话", async () => {
    const connection: MutableConnection = { connected: false, connectionState: "connecting" }
    const { logger, proactive } = startHeartbeat(connection)

    await vi.advanceTimersByTimeAsync(1000)

    expect(proactive).not.toHaveBeenCalled()
    expect(logger.info).toHaveBeenCalledWith("NapCat 未连接，跳过本次主动说话", {
      state: "connecting",
    })
  })

  it("连接恢复后自动接着主动说话", async () => {
    const connection: MutableConnection = { connected: false, connectionState: "backoff" }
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
    const connection: MutableConnection = { connected: true, connectionState: "connected" }
    const { logger, proactive } = startHeartbeat(connection)

    await vi.advanceTimersByTimeAsync(1000)

    expect(proactive).toHaveBeenCalledTimes(1)
    expect(logger.info).not.toHaveBeenCalledWith(
      "NapCat 未连接，跳过本次主动说话",
      expect.anything(),
    )
  })
})
