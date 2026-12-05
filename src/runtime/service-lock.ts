/**
 * 面板服务锁：整机一把，只决定谁对外服务状态面板。
 *
 * 消息消费不再受它约束——消费权由每个聊天的锁决定。
 */

import { acquireFileLock, type FileLock, serviceLockPath } from "../file-lock"
import type { Logger } from "../logger"
import { guardLockCompromise } from "./lock-guard"

/**
 * 心跳异常后，等多久再复核锁的归属。
 *
 * 接管方拿到锁后会立刻覆盖持锁者标识文件，等一小会儿再复核，
 * 才不会把"刚刚易主"误判成"还在自己手上"。
 */
const LOCK_RECHECK_DELAY_MS = 2_000

/** 锁空出来的原因。 */
export type LockGoneReason = "compromised" | "released"

export interface ServiceLockOptions {
  logger: Logger
  /**
   * 释放面板。
   *
   * 面板归持锁者所有：锁放掉时面板也得让出去。
   *
   * @returns 面板确实被让出去时返回 true。
   */
  releasePanel: () => Promise<boolean>
  /** 卸载或被接管之后不再抢锁。 */
  canStart: () => boolean
  /** 锁空出来时的回调。 */
  onLockGone?: (reason: LockGoneReason) => void
}

/**
 * 面板服务锁的持有者。
 *
 * 面板端口是全局唯一的：整机一个端口，只有一个实例能对外服务。
 */
export class ServiceLock {
  private lock: FileLock | undefined

  constructor(private readonly options: ServiceLockOptions) {}

  /** 当前是否持有服务锁（只反映内存里的引用，供重试判定使用）。 */
  get held(): boolean {
    return this.lock !== undefined
  }

  /** 是否仍真正持有服务锁：按磁盘上的持锁者标识复核，心跳复核期间不乐观报真。 */
  get isHeld(): boolean {
    return this.lock?.isHeld() ?? false
  }

  /**
   * 抢占面板服务锁。
   *
   * 锁只管状态面板：整机一个端口，只有一个实例能对外服务。
   * 消息消费由每个聊天的锁决定，与这把锁无关。
   *
   * @returns 抢到锁时返回 true。
   */
  async claim(): Promise<boolean> {
    if (this.lock) return true
    if (!this.options.canStart()) return false
    let lock: FileLock | undefined
    try {
      lock = await acquireFileLock(serviceLockPath(), {
        onCompromised: (error) => {
          // 心跳失效：先复核归属，再决定是继续持有还是真的易主。
          void this.handleCompromised(error, lock)
        },
      })
    } catch (error) {
      // 锁目录异常（tmpdir 不可写、权限不足）不能拖垮插件，退化成不服务面板，稍后重试。
      this.options.logger.error("获取面板服务锁失败，稍后重试", error)
      return false
    }
    if (!lock) return false
    if (!this.options.canStart()) {
      // 卸载与抢锁并发：立刻交回锁，不要在卸载之后再抢面板。
      await lock
        .release()
        .catch((error: unknown) => this.options.logger.error("释放面板服务锁失败", error))
      return false
    }
    this.lock = lock
    this.options.logger.info("已占用面板服务锁", serviceLockPath())
    return true
  }

  /**
   * 释放服务锁与面板。
   *
   * 初始化失败与卸载都走这一条路。
   */
  async release(): Promise<void> {
    const lock = this.lock
    this.lock = undefined
    if (!lock) return
    try {
      await lock.release()
    } catch (error) {
      this.options.logger.error("释放面板服务锁失败", error)
    } finally {
      // 面板归持锁者：锁放掉了，面板也不能再占着端口。
      const released = await this.options.releasePanel().catch(() => false)
      if (released) this.options.logger.info("已让出状态面板", "面板服务锁已释放")
      this.options.onLockGone?.("released")
    }
  }

  /**
   * 只释放锁，不动面板。
   *
   * 卸载时面板由自己的清理步骤关掉，这里只把锁交出去。
   */
  async releaseLock(): Promise<void> {
    const lock = this.lock
    this.lock = undefined
    if (!lock) return
    await lock.release()
  }

  /**
   * 心跳失效后的处理。
   *
   * 库判定失锁的依据是锁目录的修改时间，事件循环被冻住时这个判断会误报；
   * 归属的凭据是持锁者标识文件，复核之后再下结论。
   * 无论结论如何这一轮锁都不能再用了：库已经停掉心跳，留着它
   * 只会让锁在过期之后被别人抢走，期间没有人能服务面板。
   * 这里交还锁、让出面板，重新去抢。
   */
  private async handleCompromised(error: Error, lock: FileLock | undefined): Promise<void> {
    if (!lock) return
    await guardLockCompromise({
      lock,
      error,
      logger: this.options.logger,
      waitMs: LOCK_RECHECK_DELAY_MS,
      releasePanel: async () => this.options.releasePanel(),
      onLost: () => {
        this.lock = undefined
        this.options.onLockGone?.("compromised")
      },
    }).catch((guardError: unknown) => {
      this.options.logger.error("处理面板服务锁心跳异常失败", guardError)
    })
  }
}
