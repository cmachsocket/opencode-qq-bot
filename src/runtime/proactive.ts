/**
 * 主动说话与聊天让路。
 *
 * 主动说话按沉默时长决定要不要开口；兜底实例看到专用实例的接管意图就让出聊天。
 */

import { Mutex } from "async-mutex"
import { isTargetAllowed } from "../access"
import { unrefTimer } from "../async"
import { targetKey, targetLabel } from "../chat"
import { Cleanup, CleanupOrder } from "../cleanup"
import type { QQBotConfig } from "../config"
import type { Logger } from "../logger"
import type { ConnectionState } from "../naplink/client"
import { type ChatOverrides, proactiveAllowed, proactiveScopeChats } from "../overrides"
import type { SessionManager } from "../session/manager"
import { PROACTIVE_HINT } from "../session/prompt"
import { proactiveProbability } from "../session/proactive"
import type { ChatOwnership, ChatRole } from "./chat-ownership"

/** 兜底实例检查专用实例接管意图的间隔（毫秒）。 */
const CHAT_YIELD_INTERVAL_MS = 2_000

/** 主动说话依赖的连接状态。 */
export interface ProactiveConnection {
  /** NapCat 是否已经连上：没连上就发不出去。 */
  readonly connected: boolean
  /** 连接状态，用于日志说明为什么跳过。 */
  readonly connectionState: ConnectionState
}

export interface ProactiveOptions {
  config: QQBotConfig
  logger: Logger
  ownership: ChatOwnership
  manager: SessionManager
  /** 本实例是专用实例还是兜底实例。 */
  chatRole: ChatRole
  /** 覆盖配置：按聊天决定要不要主动说话。 */
  overrides: ChatOverrides
  /** NapCat 连接状态：没连上就不主动开口。 */
  connection: ProactiveConnection
  cleanup: Cleanup
  /** 登记主动说话的定时器，卸载时清掉。 */
  setProactiveTimer: (timer: ReturnType<typeof setInterval> | undefined) => void
}

/** 装上主动说话心跳与聊天让路定时器。 */
export function startProactive(options: ProactiveOptions): void {
  const { config, logger, ownership, manager, chatRole, overrides, connection, cleanup } = options

  // 主动说话心跳。
  if (config.proactive.enabled) {
    const tickMutex = new Mutex()
    const tick = async () => {
      if (tickMutex.isLocked()) return
      await tickMutex.runExclusive(async () => {
        // 没连上 NapCat 就不开口：消息发不出去，只会堆失败日志。
        // 连接恢复后下一次心跳照常进行，不需要人工干预。
        if (!connection.connected) {
          logger.info("NapCat 未连接，跳过本次主动说话", { state: connection.connectionState })
          return
        }
        for (const target of proactiveScopeChats(await overrides.current())) {
          // 聊天不归本实例管：不主动发起话题。
          if (!ownership.owns(target)) continue
          // 不在准入名单里的聊天不主动说话。
          if (!isTargetAllowed(config.access, target, config.ownerQQ)) continue
          const override = await overrides.for(target)
          // 被覆盖成不主动说话的聊天跳过。
          if (!proactiveAllowed(override, target)) continue
          // 聊天自己写了概率就用它，否则按全局公式随沉默时长增长。
          const probability = proactiveProbability(
            override,
            config.proactive,
            manager.silenceSeconds(target),
          )
          if (probability <= 0 || Math.random() >= probability) continue
          logger.info(`${targetLabel(target)} 沉默达到阈值，主动发起话题`)
          await manager.proactive(target, PROACTIVE_HINT)
        }
      })
    }
    const proactiveTimer = setInterval(() => {
      void tick().catch((error: unknown) => logger.error("主动说话心跳失败", error))
    }, config.proactive.tickSeconds * 1000)
    unrefTimer(proactiveTimer)
    options.setProactiveTimer(proactiveTimer)
  }

  // 兜底实例主动让路：专用实例启动时写接管意图，这里看到就交出聊天，
  // 不必等这个聊天再来一条消息。
  if (chatRole === "generic") {
    const yieldTimer = setInterval(() => {
      for (const target of ownership.ownedTargets()) {
        if (!ownership.hasFreshIntent(target)) continue
        void ownership.yieldToIntent(target).catch((error: unknown) => {
          logger.warn(`让出聊天失败：${targetKey(target)}`, error)
        })
      }
    }, CHAT_YIELD_INTERVAL_MS)
    unrefTimer(yieldTimer)
    cleanup.add("停止聊天让路定时器", () => clearInterval(yieldTimer), CleanupOrder.lock)
  }
}
