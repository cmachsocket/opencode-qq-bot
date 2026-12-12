/**
 * NapCat 连接失败的退避：单元与集成用例。
 *
 * 假的只有传输层（`@naplink/naplink`），退避阶梯、连接状态机都是真代码。
 *
 * 要盯住的是两件事：连接失败时不会没完没了地快速重连，
 * 以及连上以后退避归零，下次失败从头开始等。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

/** 假的 NapCat 传输层：连接成败可控，能模拟运行中掉线。 */
const naplink = vi.hoisted(() => ({
  instances: [] as Array<{ connectCount: number; connected: boolean; drop: () => void }>,
  /** 下一次连接是否成功。 */
  connectSucceeds: false,
}))

vi.mock("@naplink/naplink", () => {
  class NapLink {
    connected = false
    connectCount = 0
    api = {
      getLoginInfo: async () => ({ user_id: 10000 }),
      sendGroupMessage: async () => ({ message_id: 1 }),
      sendPrivateMessage: async () => ({ message_id: 1 }),
    }
    private readonly handlers = new Map<string, Set<(event: unknown) => void>>()

    constructor() {
      naplink.instances.push(this)
    }

    on(event: string, handler: (event: unknown) => void): void {
      const handlers = this.handlers.get(event) ?? new Set()
      handlers.add(handler)
      this.handlers.set(event, handlers)
    }

    off(event: string, handler: (event: unknown) => void): void {
      this.handlers.get(event)?.delete(handler)
    }

    async connect(): Promise<void> {
      this.connectCount += 1
      if (!naplink.connectSucceeds) throw new Error("NapCat 未启动")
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

    /** 模拟运行中掉线：SDK 会先抛 disconnect 事件。 */
    drop(): void {
      this.connected = false
      for (const handler of this.handlers.get("disconnect") ?? []) handler({ code: 1006 })
    }
  }
  return { NapLink }
})

import { QQClient } from "../src/naplink/client"
import { Backoff, DEFAULT_BACKOFF, backoffDelay } from "../src/naplink/backoff"
import type { Logger } from "../src/logger"

/** 记日志用的假 logger。 */
function makeLogger() {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  } satisfies Logger
}

/** 取出日志里记录的每一次退避等待时间。 */
function retryDelays(logger: ReturnType<typeof makeLogger>): number[] {
  return logger.info.mock.calls
    .filter((call) => call[0] === "NapCat 将重连")
    .map((call) => (call[1] as { delayMs: number }).delayMs)
}

describe("NapCat 连接退避", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    // 抖动取上界，等待时间就是基准值，序列好核对。
    vi.spyOn(Math, "random").mockReturnValue(1)
    naplink.instances.length = 0
    naplink.connectSucceeds = false
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it("等待时间按倍数增长并封顶", () => {
    const delays = [1, 2, 3, 4, 5, 6, 7].map((attempt) =>
      backoffDelay(attempt, { ...DEFAULT_BACKOFF, jitter: 0 }),
    )
    expect(delays).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000])
  })

  it("抖动让等待时间落在基准的一半到基准之间", () => {
    const options = { ...DEFAULT_BACKOFF, jitter: 0.5 }
    expect(backoffDelay(1, options, () => 0)).toBe(500)
    expect(backoffDelay(1, options, () => 1)).toBe(1000)
    expect(backoffDelay(1, options, () => 0.5)).toBe(750)
  })

  it("连上以后退避归零，下次失败从头开始等", () => {
    const backoff = new Backoff()
    expect(backoff.fail(() => 1)).toBe(1000)
    expect(backoff.fail(() => 1)).toBe(2000)
    expect(backoff.attempts).toBe(2)
    backoff.reset()
    expect(backoff.attempts).toBe(0)
    expect(backoff.fail(() => 1)).toBe(1000)
  })

  it("首次连接失败也会进入退避重试", async () => {
    const logger = makeLogger()
    const client = new QQClient({ url: "ws://127.0.0.1:59999" }, logger)

    expect(await client.connectSafe()).toBe(false)
    expect(client.connected).toBe(false)
    expect(client.connectionState).toBe("backoff")
    expect(naplink.instances[0]?.connectCount).toBe(1)

    await vi.advanceTimersByTimeAsync(1000)
    expect(naplink.instances[0]?.connectCount).toBe(2)
    expect(retryDelays(logger)).toEqual([1000, 2000])
  })

  it("重连失败按退避序列重试并封顶", async () => {
    const logger = makeLogger()
    const client = new QQClient({ url: "ws://127.0.0.1:59999" }, logger)

    await client.connectSafe()
    await vi.advanceTimersByTimeAsync(200_000)

    const delays = retryDelays(logger)
    expect(delays.slice(0, 7)).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000])
    // 封顶之后一直按上限等，不会变快。
    expect(delays.slice(7).every((delay) => delay === 30000)).toBe(true)
    expect(client.connected).toBe(false)
  })

  it("退避期间发送不会立刻补一次连接", async () => {
    const logger = makeLogger()
    const client = new QQClient({ url: "ws://127.0.0.1:59999" }, logger)

    await client.connectSafe()
    const attempts = naplink.instances[0]?.connectCount

    expect(await client.ensureConnected()).toBe(false)
    expect(naplink.instances[0]?.connectCount).toBe(attempts)
  })

  it("连接恢复后主动说话用的连接状态跟着恢复", async () => {
    const logger = makeLogger()
    const client = new QQClient({ url: "ws://127.0.0.1:59999" }, logger)

    await client.connectSafe()
    naplink.connectSucceeds = true
    await vi.advanceTimersByTimeAsync(1000)

    expect(client.connected).toBe(true)
    expect(client.connectionState).toBe("connected")
  })

  it("运行中掉线会重新排一次退避，连上后退避归零", async () => {
    const logger = makeLogger()
    const client = new QQClient({ url: "ws://127.0.0.1:59999" }, logger)

    await client.connectSafe()
    naplink.connectSucceeds = true
    await vi.advanceTimersByTimeAsync(1000)
    expect(client.connected).toBe(true)

    // 运行中掉线：重新排一次退避，连上过一次所以从 1 秒开始等。
    naplink.connectSucceeds = false
    naplink.instances[0]?.drop()
    expect(client.connectionState).toBe("backoff")
    expect(retryDelays(logger).at(-1)).toBe(1000)

    // 这次重试也失败：等待时间按倍数涨。
    await vi.advanceTimersByTimeAsync(1000)
    expect(retryDelays(logger).at(-1)).toBe(2000)
    expect(client.connected).toBe(false)

    // 再连上，退避归零：下次掉线还是从 1 秒开始等。
    naplink.connectSucceeds = true
    await vi.advanceTimersByTimeAsync(2000)
    expect(client.connected).toBe(true)

    naplink.connectSucceeds = false
    naplink.instances[0]?.drop()
    expect(retryDelays(logger).at(-1)).toBe(1000)
  })

  it("释放之后不再重连", async () => {
    const logger = makeLogger()
    const client = new QQClient({ url: "ws://127.0.0.1:59999" }, logger)

    await client.connectSafe()
    const attempts = naplink.instances[0]?.connectCount
    client.dispose()

    await vi.advanceTimersByTimeAsync(60_000)
    expect(naplink.instances[0]?.connectCount).toBe(attempts)
    expect(client.connectionState).toBe("closed")
  })

  it("退避等待中给出下一次重连的时刻，连上后清掉", async () => {
    vi.setSystemTime(new Date("2026-12-12T00:00:00Z"))
    const logger = makeLogger()
    const client = new QQClient({ url: "ws://127.0.0.1:59999" }, logger)

    await client.connectSafe()
    expect(client.nextRetryAt).toBe(Date.now() + 1000)

    naplink.connectSucceeds = true
    await vi.advanceTimersByTimeAsync(1000)
    expect(client.connected).toBe(true)
    expect(client.nextRetryAt).toBeUndefined()
  })

  it("连接状态变化会通知订阅者", async () => {
    const logger = makeLogger()
    const client = new QQClient({ url: "ws://127.0.0.1:59999" }, logger)
    const states: string[] = []
    const unsubscribe = client.onConnectionStateChange((state) => states.push(state))

    await client.connectSafe()
    expect(states).toContain("backoff")

    naplink.connectSucceeds = true
    await vi.advanceTimersByTimeAsync(1000)
    expect(states).toContain("connected")

    unsubscribe()
    naplink.connectSucceeds = false
    naplink.instances[0]?.drop()
    expect(states.at(-1)).toBe("connected")
  })
})
