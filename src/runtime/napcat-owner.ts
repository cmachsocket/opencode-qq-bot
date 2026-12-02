/**
 * NapCat 连接的属主。
 *
 * 机器级锁决定谁能消费 QQ 消息，连接属主决定谁负责这条连接：两者分开之后，
 * 同一进程里的连接可以交给下一任持有者，不必断开重连。
 *
 * 交出的连接先挂在属主这里等人接手：没人接手就由兜底定时器关掉，
 * 不然连接会一直挂在 NapCat 那边。
 */

import { unrefTimer } from "../async"

/** 属主只关心的连接能力。 */
export interface NapCatConnection {
  /** 关闭连接。 */
  dispose(): void
  /** 连接是否还活着；不知道时留空。 */
  readonly connected?: boolean
}

/** NapCat 连接的属主。 */
export interface NapCatOwner<T extends NapCatConnection = NapCatConnection> {
  /** 当前活着的连接：持有者手里的，或已交出等人接手的。 */
  current(): T | undefined
  /** 接手一条连接：新接手的或新建的。 */
  adopt(connection: T): void
  /** 交出连接：留着不关，等下一任接手。 */
  release(): T | undefined
  /** 彻底关闭：手里的连接与待接手的连接都关掉。 */
  dispose(): void
}

/** 属主的可选参数。 */
export interface NapCatOwnerOptions {
  /** 交出的连接没人接手时多久关掉（毫秒）。 */
  orphanTimeoutMs?: number
}

/** 交出的连接没人接手时的等待时间。 */
const DEFAULT_ORPHAN_TIMEOUT_MS = 60_000

/**
 * 建立一个 NapCat 连接属主。
 *
 * 属主本身不碰连接，只管归属：谁拿着、交给谁、没人接手时关掉。
 */
export function createNapCatOwner<T extends NapCatConnection = NapCatConnection>(
  options: NapCatOwnerOptions = {},
): NapCatOwner<T> {
  const orphanTimeoutMs = options.orphanTimeoutMs ?? DEFAULT_ORPHAN_TIMEOUT_MS
  let held: T | undefined
  let pending: T | undefined
  let orphanTimer: ReturnType<typeof setTimeout> | undefined

  const clearOrphanTimer = (): void => {
    if (!orphanTimer) return
    clearTimeout(orphanTimer)
    orphanTimer = undefined
  }

  return {
    current: () => held ?? pending,
    adopt(connection: T) {
      clearOrphanTimer()
      // 顶掉之前那条：交出来没人接手的，以及已经不用的旧连接。
      const stale = held && held !== connection ? held : undefined
      if (pending && pending !== connection) pending.dispose()
      pending = undefined
      held = connection
      if (stale) {
        try {
          stale.dispose()
        } catch {
          // 关不掉就算了：连接已经换人，不必在这里抛。
        }
      }
    },
    release() {
      const connection = held
      held = undefined
      if (!connection) return undefined
      pending = connection
      clearOrphanTimer()
      orphanTimer = setTimeout(() => {
        orphanTimer = undefined
        if (pending !== connection) return
        pending = undefined
        connection.dispose()
      }, orphanTimeoutMs)
      unrefTimer(orphanTimer)
      return connection
    },
    dispose() {
      clearOrphanTimer()
      const connections = [held, pending]
      held = undefined
      pending = undefined
      for (const connection of connections) {
        if (!connection) continue
        try {
          connection.dispose()
        } catch {
          // 关不掉就算了：连接已经交出去，不该在这里再抛。
        }
      }
    },
  }
}
