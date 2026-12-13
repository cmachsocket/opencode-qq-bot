/**
 * 面板服务锁心跳异常时的归属复核。
 *
 * 心跳判定的是锁目录的修改时间：目录被重建过就当成锁易主了。
 * 但设备上进程被冻住、别的工具碰过目录都可能造成误报，
 * 归属的凭据其实是持有者令牌文件——复核之后才决定要不要放手。
 *
 * 这把锁只决定谁对外服务状态面板，与 QQ 消息消费无关。
 */

import { discardFileLock, revalidateFileLock, type FileLock } from "../file-lock"
import type { Logger } from "../logger"

/** 复核结果：`held` 表示锁还在自己手上，`lost` 表示锁已经不在自己手上。 */
export type LockCompromiseOutcome = "held" | "lost"

export interface LockGuardOptions {
  /** 心跳失效时正在持有的锁。 */
  lock: FileLock
  /** 心跳失效的原因。 */
  error?: Error
  /** 复核归属前等待的时间（毫秒）：给新持有者写令牌留出时间。 */
  waitMs?: number
  /** 放手时把状态面板让出去。 */
  releasePanel?: () => Promise<boolean>
  /** 复核归属。 */
  revalidate?: (lock: FileLock, waitMs: number) => Promise<boolean>
  /** 交还仍然属于自己的锁。 */
  discard?: (lock: FileLock) => Promise<boolean>
  /**
   * 误报后把锁拿回来。
   *
   * 返回 true 表示锁已经回到本实例手上：面板继续由本实例服务，
   * 不用让给同进程的其它实例。
   */
  onHeld?: () => Promise<boolean>
  /** 日志。 */
  logger: Logger
  /** 确认易主之后要做的事：清掉本地状态、通知同进程里的其它实例。 */
  onLost: () => void
}

/**
 * 处理一次面板服务锁心跳失效。
 *
 * 误报（令牌还是自己的）时交还锁再抢回来，抢回来了就继续服务面板；
 * 真的易主时本实例不再是持锁者：状态面板要让出去，端口才能被下一任绑定。
 *
 * @returns 复核结果：锁仍在手上（误报且抢回来了）或已经不在手上。
 */
export async function guardLockCompromise(
  options: LockGuardOptions,
): Promise<LockCompromiseOutcome> {
  const { lock, logger } = options
  const revalidate = options.revalidate ?? revalidateFileLock
  const discard = options.discard ?? discardFileLock
  logger.warn("面板服务锁心跳异常，正在复核归属", options.error)
  const stillHeld = await revalidate(lock, options.waitMs ?? 2_000)
  if (stillHeld) {
    // 误报：锁没有易主，但心跳已经停了。目录还是自己的标识：
    // 清掉它，下一次认领立刻就能拿到锁，不用等过期。
    logger.warn("面板服务锁心跳误报：锁未易主，交还锁后重新认领")
    await discard(lock).catch(() => false)
    // 锁拿回来了：面板继续由本实例服务，不用让出去。
    const recovered = await options.onHeld?.().catch(() => false)
    if (recovered) return "held"
    // 没抢回来：锁已经交还出去了，面板得让出去，
    // 这一轮的结果由调用方按「手上还有没有锁」判断。
  } else {
    logger.warn("面板服务锁已易主，本实例不再提供状态面板", options.error)
  }
  // 面板归持锁者：锁要放手了，面板也得让出去。
  const released = await options.releasePanel?.().catch(() => false)
  if (released) logger.info("已让出状态面板", "面板服务锁不再归本实例所有")
  options.onLost()
  // 锁已经交还出去了：不管它原本是不是还归本实例，这里都拿不住它了。
  return "lost"
}
