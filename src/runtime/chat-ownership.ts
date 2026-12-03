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
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs"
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
  /** 失去某个聊天的归属时回调。 */
  onLost?: (target: ChatTarget) => void
}

/** 意图文件的默认有效期：专用实例刚启动时留下的接管意向。 */
const DEFAULT_INTENT_TTL_MS = 90_000

/** 一把聊天锁：锁本身加上它对应的聊天。 */
interface ChatLock {
  target: ChatTarget
  lock: FileLock
}

/**
 * 聊天归属管理器。
 *
 * 每个聊天一把文件锁：锁在插件数据目录里，按安装隔离，
 * 多个进程（每个聊天一个 opencode server）可以各持一把、同时工作。
 */
export class ChatOwnership {
  private readonly locks = new Map<string, ChatLock>()
  private readonly home: string
  private readonly logger: Logger
  private readonly intentTtlMs: number
  private readonly recheckDelayMs: number
  private readonly onLost?: (target: ChatTarget) => void

  constructor(options: ChatOwnershipOptions) {
    this.home = options.home
    this.logger = options.logger
    this.intentTtlMs = options.intentTtlMs ?? DEFAULT_INTENT_TTL_MS
    this.recheckDelayMs = options.recheckDelayMs ?? 2_000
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
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, `${process.pid}\n${Date.now()}\n`, "utf8")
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
      return Date.now() - statSync(file).mtimeMs < this.intentTtlMs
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
    await this.release(target)
    this.onLost?.(target)
    return true
  }

  /**
   * 认领一个聊天。
   *
   * 专用实例直接认领；通用实例只在聊天无人持有、也没有新鲜意图时兜底。
   * 已经在手上时返回 true；别人持有时返回 false（不抢占）。
   */
  async claim(target: ChatTarget, role: ChatRole): Promise<boolean> {
    const key = targetKey(target)
    const existing = this.locks.get(key)
    if (existing) return existing.lock.isHeld()
    if (role === "generic" && this.intentFresh(target)) {
      this.logger.debug(`${target.kind}-${target.id} 有专用实例正在接管，暂不认领`)
      return false
    }
    let lock: FileLock | undefined
    try {
      lock = await acquireFileLock(this.lockPath(target), {
        onCompromised: (error) => {
          void this.handleCompromised(target, error)
        },
      })
    } catch (error) {
      this.logger.error(`认领聊天失败：${target.kind}-${target.id}`, error)
      return false
    }
    if (!lock) return false
    this.locks.set(key, { target, lock })
    this.logger.info(
      `已认领聊天：${target.kind}-${target.id}`,
      role === "dedicated" ? "专用实例" : "兜底认领",
    )
    return true
  }

  /** 心跳异常后的归属复核：误报就交还锁，真易主就放手。 */
  private async handleCompromised(target: ChatTarget, error: Error): Promise<void> {
    const key = targetKey(target)
    const entry = this.locks.get(key)
    if (!entry) return
    this.logger.warn(`聊天锁心跳异常，正在复核归属：${target.kind}-${target.id}`, error)
    const stillHeld = await revalidateFileLock(entry.lock, this.recheckDelayMs)
    if (stillHeld) {
      this.logger.warn(`聊天锁心跳误报：交还锁后重新认领 ${target.kind}-${target.id}`)
      await discardFileLock(entry.lock).catch(() => false)
    } else {
      this.logger.error(`聊天锁已易主，停止处理该聊天：${target.kind}-${target.id}`, error)
    }
    this.locks.delete(key)
    this.onLost?.(target)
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
