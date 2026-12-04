/**
 * 专用实例认领自己的聊天。
 *
 * 专用实例：location 就是某个聊天的工作区，这个聊天归它。
 */

import { unrefTimer } from "../async"
import { targetKey, type ChatTarget } from "../chat"
import { Cleanup, CleanupOrder } from "../cleanup"
import type { Logger } from "../logger"
import type { SessionManager } from "../session/manager"
import type { ChatOwnership } from "./chat-ownership"

/**
 * 专用实例认领专属聊天时的重试轮数与间隔（毫秒）。
 *
 * 兜底实例可能正在处理这个聊天的一条消息：让出锁需要一点时间。
 */
const CHAT_CLAIM_ATTEMPTS = 12
const CHAT_CLAIM_RETRY_MS = 5_000

export interface ChatClaimOptions {
  logger: Logger
  ownership: ChatOwnership
  /** 当前这一代的会话管理器；运行时还没搭起来时是 undefined。 */
  manager: () => SessionManager | undefined
  /** 卸载或被接管后停止尝试。 */
  canContinue: () => boolean
  cleanup: Cleanup
}

/**
 * 认领到一个聊天后，接手上一个属主留下的在途状态。
 *
 * 共享存储里可能存着刚交出去的这一轮：不接过来，回复就丢了。
 *
 * @param target 刚认领到的聊天。
 * @param manager 当前这一代的会话管理器；运行时还没搭起来时是 undefined。
 * @param logger 日志器。
 */
export async function adoptPendingHandover(
  target: ChatTarget,
  manager: SessionManager | undefined,
  logger: Logger,
): Promise<void> {
  if (!manager) return
  const state = await manager.takeHandoverFor(target)
  if (!state) return
  const adopted = await manager.adoptHandover([state])
  if (adopted > 0) logger.info(`已接手让出的在途状态：${targetKey(target)}`)
}

/**
 * 专用实例认领自己的聊天。
 *
 * 先写接管意图再抢锁：兜底实例看到意图就会让出这个聊天。
 * 只立即试一次，抢不到交给定时器持续重试：不能让启动卡在等锁上，
 * 面板服务锁与消息消费都得先跑起来。
 *
 * @param target 专用实例的专属聊天。
 * @param options 认领所需的依赖。
 */
export function claimDedicatedChat(target: ChatTarget, options: ChatClaimOptions): void {
  const key = targetKey(target)
  let attempts = 0
  let timer: ReturnType<typeof setInterval> | undefined
  const stop = (): void => {
    if (timer) clearInterval(timer)
    timer = undefined
    options.ownership.clearIntent(target)
  }
  const attempt = async (): Promise<void> => {
    if (!options.canContinue()) return stop()
    attempts++
    // 每轮续一次意图：兜底实例只有看到新鲜意图才会让出。
    options.ownership.declareIntent(target)
    if (!(await options.ownership.claim(target, "dedicated"))) {
      if (attempts === CHAT_CLAIM_ATTEMPTS) {
        options.logger.warn("暂时未能认领专属聊天，继续重试", key)
      }
      return
    }
    stop()
    // 刚认领到：把上一个属主留下的在途状态接过来。
    await adoptPendingHandover(target, options.manager(), options.logger).catch(
      (error: unknown) => {
        options.logger.warn(`接手专属聊天的在途状态失败：${key}`, error)
      },
    )
  }
  timer = setInterval(() => void attempt(), CHAT_CLAIM_RETRY_MS)
  unrefTimer(timer)
  options.cleanup.add("停止认领专属聊天", stop, CleanupOrder.lock)
  void attempt()
}
