import { describe, expect, it } from "vitest"
import { Cleanup, CleanupOrder } from "../src/cleanup"
import type { Logger } from "../src/logger"
import { claimDedicatedChat } from "../src/runtime/chat-claim"
import type { ChatOwnership } from "../src/runtime/chat-ownership"
import type { InstanceState } from "../src/runtime/instance-state"
import { startMediaCleanup } from "../src/runtime/media-cleanup"
import { registerCleanupSteps } from "../src/runtime/plugin-cleanup"
import { registerServiceClaimTimer } from "../src/runtime/plugin-runtime"
import type { ServiceLock } from "../src/runtime/service-lock"

const logger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
}

/** 按 order 排序后的执行顺序：order 相同则保持登记次序。 */
function runOrder(steps: ReadonlyArray<{ name: string; order: number }>): string[] {
  return [...steps].sort((left, right) => left.order - right.order).map((step) => step.name)
}

describe("清理链", () => {
  it("卸载步骤的顺序号固定不变", () => {
    expect(CleanupOrder).toEqual({
      handover: 10,
      keepAlive: 20,
      events: 30,
      panel: 35,
      runtime: 38,
      manager: 40,
      persist: 50,
      souls: 60,
      tools: 70,
      tui: 80,
      labeler: 90,
      guards: 100,
      hooks: 110,
      napcat: 120,
      lock: 130,
      lease: 140,
      logs: 150,
    })
  })

  it("插件级卸载步骤的登记顺序与顺序号不变", () => {
    const { cleanup } = registerCleanupSteps({
      logger,
      state: { disposed: false, retryNotBefore: 0 } as unknown as InstanceState,
      ownership: { releaseAll: async () => {} } as never,
      panel: { release: async () => true } as never,
      instanceToken: {},
      unsubscribeLevel: () => {},
      controller: { stop: () => {} } as never,
      serviceLock: { releaseLock: async () => {} } as unknown as ServiceLock,
      lease: { setDispose: () => {}, release: async () => {} } as never,
    })

    expect(cleanup.snapshot).toEqual([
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
    ])
  })

  it("插件级卸载步骤按顺序号执行", async () => {
    const ran: string[] = []
    const { cleanup } = registerCleanupSteps({
      logger: {
        debug: () => {},
        info: () => void ran.push("记录卸载日志"),
        warn: () => {},
        error: () => {},
      },
      state: { disposed: false, retryNotBefore: 0 } as unknown as InstanceState,
      ownership: { releaseAll: async () => void ran.push("释放聊天锁") } as never,
      panel: { release: async () => void ran.push("停止状态面板") } as never,
      instanceToken: {},
      unsubscribeLevel: () => void ran.push("取消配置订阅"),
      controller: { stop: () => void ran.push("停止配置监听") } as never,
      serviceLock: {
        releaseLock: async () => void ran.push("释放面板服务锁"),
      } as unknown as ServiceLock,
      lease: {
        setDispose: () => {},
        release: async () => void ran.push("释放实例租约"),
      } as never,
    })

    expect(runOrder(cleanup.snapshot)).toEqual([
      "停止状态面板",
      "停止配置监听",
      "取消配置订阅",
      "断开 NapCat",
      "释放聊天锁",
      "释放面板服务锁",
      "注销实例登记",
      "释放实例租约",
      "记录卸载日志",
      "冲刷日志",
      "关闭日志器",
    ])

    await cleanup.run(logger)
    expect(ran).toEqual([
      "停止状态面板",
      "停止配置监听",
      "取消配置订阅",
      "释放聊天锁",
      "释放面板服务锁",
      "释放实例租约",
      "记录卸载日志",
    ])
  })

  it("清理步骤按顺序号执行，顺序号相同则按登记次序", () => {
    const cleanup = new Cleanup()
    cleanup.add("先登记", () => {}, CleanupOrder.panel)
    cleanup.add("后登记", () => {}, CleanupOrder.panel)
    cleanup.add("更早", () => {}, CleanupOrder.events)

    expect(runOrder(cleanup.snapshot)).toEqual(["更早", "先登记", "后登记"])
  })

  it("媒体清理定时器与接管重试定时器都登记了卸载步骤", async () => {
    const media = new Cleanup()
    startMediaCleanup(
      { media: { cleanup: async () => {} }, workspaces: { cleanup: async () => {} } } as never,
      media,
    )
    expect(media.snapshot).toEqual([{ name: "停止媒体清理定时器", order: CleanupOrder.events }])

    const claim = new Cleanup()
    registerServiceClaimTimer({
      logger,
      serviceLock: { held: false, claim: async () => false } as unknown as ServiceLock,
      state: { disposed: false, retryNotBefore: 0 } as unknown as InstanceState,
      ensurePanel: async () => {},
      cleanup: claim,
    })
    expect(claim.snapshot).toEqual([{ name: "停止接管重试定时器", order: CleanupOrder.events }])
    await claim.run(logger)
  })

  it("专用实例登记认领聊天的卸载步骤", async () => {
    const cleanup = new Cleanup()
    claimDedicatedChat(
      { kind: "group", id: 100 },
      {
        logger,
        ownership: {
          declareIntent: () => {},
          claim: async () => true,
          clearIntent: () => {},
        } as unknown as ChatOwnership,
        manager: () => undefined,
        canContinue: () => true,
        cleanup,
      },
    )

    expect(cleanup.snapshot).toEqual([{ name: "停止认领专属聊天", order: CleanupOrder.lock }])
    await cleanup.run(logger)
  })
})
