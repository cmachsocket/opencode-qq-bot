/**
 * 聊天归属：谁负责处理哪个聊天。
 *
 * 锁从「整机一把」细化到「每个聊天一把」：不同聊天可以同时收发消息，
 * 同一个聊天只允许一个实例处理，避免同一条消息被重复回复。
 *
 * 归属规则：专用实例（location 就是某个聊天的工作区）启动即认领该聊天；
 * 通用实例只在该聊天无人认领、也没有专用实例正在接管时兜底。
 */

import path from "node:path"
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { type ChatTarget, targetKey } from "../chat"
import { acquireFileLock, discardFileLock, type FileLock, revalidateFileLock } from "../file-lock"
import type { Logger } from "../logger"

/** 实例在聊天上的角色。 */
export type ChatRole = "dedicated" | "generic"

export interface ChatOwnershipOptions {
  /** 插件数据目录：锁与意图文件放在它的 state 子目录里。 */
  home: string
  /** 日志。 */
  logger: Logger
  /** 意图文件的有效期（毫秒）：专用实例留下的意图，通用实例要给它留出接管窗口。 */
  intentTtlMs?: number
  /** 复核心跳误报前等待的时间（毫秒）。 */
  recheckDelayMs?: number
  /** 聊天锁的心跳间隔（毫秒）：不给就用库的默认值。 */
  lockUpdateMs?: number
  /** 失去某个聊天的归属时回调：放锁之前先把在途状态交出去。 */
  onLost?: (target: ChatTarget) => unknown
}

/** 意图文件的默认有效期：专用实例刚启动时留下的接管意向。 */
const DEFAULT_INTENT_TTL_MS = 90_000

/** 一把聊天锁：锁本身加上它对应的聊天。 */
interface ChatLock {
  target: ChatTarget
  lock: FileLock
  /** 认领这个聊天时的角色：专用实例还是兜底实例。 */
  role: ChatRole
}

/**
 * 聊天归属管理器。
 *
 * 每个聊天一把文件锁：锁在插件数据目录里，按安装隔离，
 * 多个进程（每个聊天一个 opencode server）可以各持一把、同时工作。
 */
export class ChatOwnership {
  private readonly locks = new Map<string, ChatLock>()
  /** 正在进行的认领：同一个聊天的并发认领共用一次尝试。 */
  private readonly claiming = new Map<string, Promise<boolean>>()
  private readonly home: string
  private readonly logger: Logger
  private readonly intentTtlMs: number
  private readonly recheckDelayMs: number
  private readonly lockUpdateMs: number | undefined
  private readonly onLost?: (target: ChatTarget) => unknown

  constructor(options: ChatOwnershipOptions) {
    this.home = options.home
    this.logger = options.logger
    this.intentTtlMs = options.intentTtlMs ?? DEFAULT_INTENT_TTL_MS
    this.recheckDelayMs = options.recheckDelayMs ?? 2_000
    this.lockUpdateMs = options.lockUpdateMs
    this.onLost = options.onLost
  }

  /** 某个聊天的锁目录。 */
  private lockPath(target: ChatTarget): string {
    return path.join(this.home, "state", "chats", `${target.kind}-${target.id}.lock`)
  }

  /** 某个聊天的意图文件。 */
  private intentPath(target: ChatTarget): string {
    return path.join(this.home, "state", "chats", `${target.kind}-${target.id}.intent`)
  }

  /** 本实例是不是这个聊天的归属。 */
  owns(target: ChatTarget): boolean {
    return this.locks.get(targetKey(target))?.lock.isHeld() ?? false
  }

  /** 本实例是不是至少负责一个聊天。 */
  hasOwnedChat(): boolean {
    for (const entry of this.locks.values()) {
      if (entry.lock.isHeld()) return true
    }
    return false
  }

  /** 本实例负责的聊天。 */
  ownedTargets(): ChatTarget[] {
    const owned: ChatTarget[] = []
    for (const entry of this.locks.values()) {
      if (entry.lock.isHeld()) owned.push(entry.target)
    }
    return owned
  }

  /**
   * 声明接管意向：专用实例启动时先写意图文件，
   * 通用实例看到新鲜的意图就不会抢这个聊天。
   */
  declareIntent(target: ChatTarget): void {
    const file = this.intentPath(target)
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    writeFileSync(file, `${process.pid}\n${Date.now()}\n`, { encoding: "utf8", mode: 0o600 })
  }

  /** 清掉接管意向。 */
  clearIntent(target: ChatTarget): void {
    rmSync(this.intentPath(target), { force: true })
  }

  /** 意图是不是还新鲜（专用实例可能正在启动）。 */
  private intentFresh(target: ChatTarget): boolean {
    const file = this.intentPath(target)
    if (!existsSync(file)) return false
    try {
      if (Date.now() - statSync(file).mtimeMs >= this.intentTtlMs) return false
      // 写意图的进程已经退出：这个意图不该再挡住兜底实例。
      return intentOwnerAlive(file)
    } catch {
      return false
    }
  }

  /**
   * 有没有专用实例正在接管这个聊天。
   *
   * 通用实例看到新鲜的意图就该让出：专用实例的 location 就是这个聊天。
   */
  hasFreshIntent(target: ChatTarget): boolean {
    return this.intentFresh(target)
  }

  /**
   * 让出聊天：专用实例正在接管时，通用实例主动放手。
   *
   * @returns 确实让出了锁时为 true。
   */
  async yieldToIntent(target: ChatTarget): Promise<boolean> {
    const key = targetKey(target)
    const entry = this.locks.get(key)
    if (!entry) return false
    if (!this.intentFresh(target)) return false
    this.logger.info(`专用实例正在接管，让出聊天：${target.kind}-${target.id}`)
    await this.handOver(target, entry)
    return true
  }

  /**
   * 交出一个聊天：归属先摘掉，在途状态再交出去，最后放锁。
   *
   * 归属先摘掉：本地立刻不再持有这个聊天，交接期间不会再往这个聊天投消息，
   * 同一批消息不会被投两遍；也不会在交接写完之前就把在途消息清掉。
   * 在途状态写进共享存储之后才放锁：放锁之后接手方随时会来，
   * 状态还没写完的话，接手方就接不到这一轮。
   */
  private async handOver(target: ChatTarget, entry: ChatLock): Promise<void> {
    const key = targetKey(target)
    // 归属先失效：这一轮之后本地不再持有这个聊天。
    this.locks.delete(key)
    try {
      // 在途状态交出去：接手方才接得住这一轮。
      await this.onLost?.(target)
    } finally {
      // 放锁：接手方随时会来抢这个聊天。
      await entry.lock.release().catch((error: unknown) => {
        this.logger.warn(`释放聊天锁失败：${target.kind}-${target.id}`, error)
      })
    }
  }

  /**
   * 认领一个聊天。
   *
   * 专用实例直接认领；通用实例只在聊天无人持有、也没有新鲜意图时兜底。
   * 已经在手上时返回 true；别人持有时返回 false（不抢占）。
   *
   * 同一个聊天的并发认领共用一次尝试：专用实例启动时正在抢锁，
   * 这时到达的消息要等这次抢锁的结果，而不是被自己的锁挡在门外。
   */
  async claim(target: ChatTarget, role: ChatRole): Promise<boolean> {
    const key = targetKey(target)
    const pending = this.claiming.get(key)
    if (pending) return pending
    const attempt = this.acquireChat(target, role)
    this.claiming.set(key, attempt)
    try {
      return await attempt
    } finally {
      this.claiming.delete(key)
    }
  }

  /** 真正去抢锁：只由 {@link claim} 调用，保证同一个聊天同时只有一次尝试。 */
  private async acquireChat(target: ChatTarget, role: ChatRole): Promise<boolean> {
    const key = targetKey(target)
    const existing = this.locks.get(key)
    if (existing) {
      if (existing.lock.isHeld()) return true
      // 条目还在但锁已经丢了：清掉残壳，重新抢一次。
      this.locks.delete(key)
    }
    if (role === "generic" && this.intentFresh(target)) {
      this.logger.debug(`${target.kind}-${target.id} 有专用实例正在接管，暂不认领`)
      return false
    }
    let lock: FileLock | undefined
    try {
      lock = await acquireFileLock(this.lockPath(target), {
        updateMs: this.lockUpdateMs,
        onCompromised: (error) => {
          // 心跳失效：只处理这把锁的告警。
          void this.handleCompromised(target, error, lock)
        },
      })
    } catch (error) {
      this.logger.error(`认领聊天失败：${target.kind}-${target.id}`, error)
      return false
    }
    if (!lock) return false
    this.locks.set(key, { target, lock, role })
    this.logger.info(
      `已认领聊天：${target.kind}-${target.id}`,
      role === "dedicated" ? "专用实例" : "兜底认领",
    )
    return true
  }

  /**
   * 心跳异常后的归属复核。
   *
   * 误报（令牌还是自己的）时交还锁再抢回来，聊天归属不放手：
   * 中间这一段空档会让消息被拒，归属不能丢。
   * 真的易主才放手，这个聊天交给别的实例。
   */
  private async handleCompromised(
    target: ChatTarget,
    error: Error,
    failed: FileLock | undefined,
  ): Promise<void> {
    if (!failed) return
    const key = targetKey(target)
    const entry = this.locks.get(key)
    // 只处理这把锁的告警：换过的锁失败时不动当前这把。
    if (!entry || entry.lock !== failed) return
    this.logger.warn(`聊天锁心跳异常，正在复核归属：${target.kind}-${target.id}`, error)
    const stillHeld = await revalidateFileLock(failed, this.recheckDelayMs)
    if (stillHeld) {
      this.logger.warn(`聊天锁心跳误报：交还锁后重新认领 ${target.kind}-${target.id}`)
      await discardFileLock(failed).catch(() => false)
      // 锁没有易主：马上抢回来，归属不放手。
      if (await this.reclaim(target, entry.role)) return
    } else {
      this.logger.error(`聊天锁已易主，停止处理该聊天：${target.kind}-${target.id}`, error)
    }
    // 锁已经易主：归属先摘掉，在途状态再交出去。
    // 顺序不能反：先交状态的话，本地还会再投一遍这批消息；
    // 先摘归属再交状态，本地不再投，交接也不会把这批消息提前清掉。
    await this.handOver(target, entry)
  }

  /**
   * 心跳误报后把聊天锁抢回来。
   *
   * @returns 锁抢回来了时为 true。
   */
  private async reclaim(target: ChatTarget, role: ChatRole): Promise<boolean> {
    const key = targetKey(target)
    if (role === "generic" && this.intentFresh(target)) {
      // 专用实例正在接管：兜底实例不抢这个聊天。
      return false
    }
    let lock: FileLock | undefined
    try {
      lock = await acquireFileLock(this.lockPath(target), {
        updateMs: this.lockUpdateMs,
        onCompromised: (error) => {
          void this.handleCompromised(target, error, lock)
        },
      })
    } catch (error) {
      this.logger.error(`重新认领聊天失败：${target.kind}-${target.id}`, error)
      return false
    }
    if (!lock) return false
    // 重新认领的间隙里锁目录是空的：别的实例可能趁机抢走这个聊天。
    // 复核一次，抢回来的锁还在自己手上才认下这个聊天。
    if (!lock.isHeld()) {
      this.logger.warn(`聊天锁重新认领后已易主，放弃该聊天：${target.kind}-${target.id}`)
      await lock.release().catch(() => undefined)
      return false
    }
    this.locks.set(key, { target, lock, role })
    this.logger.info(
      `已重新认领聊天：${target.kind}-${target.id}`,
      role === "dedicated" ? "专用实例" : "兜底认领",
    )
    return true
  }

  /** 释放一个聊天的归属。 */
  async release(target: ChatTarget): Promise<void> {
    const key = targetKey(target)
    const entry = this.locks.get(key)
    this.locks.delete(key)
    if (!entry) return
    await entry.lock.release().catch((error: unknown) => {
      this.logger.warn(`释放聊天锁失败：${target.kind}-${target.id}`, error)
    })
  }

  /** 释放全部聊天归属。 */
  async releaseAll(): Promise<void> {
    for (const entry of [...this.locks.values()]) {
      await this.release(entry.target)
    }
  }
}

/**
 * 写意图的进程还在不在。
 *
 * 意图文件第一行是 pid：进程已经退出时这份意图不该再挡住兜底实例，
 * 否则专用实例崩溃后这个聊天会一直没人处理。
 */
function intentOwnerAlive(file: string): boolean {
  let pid: number
  try {
    pid = Number.parseInt(readFileSync(file, "utf8").split("\n")[0] ?? "", 10)
  } catch {
    return false
  }
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM：进程在，只是没权限向它发信号。
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}
