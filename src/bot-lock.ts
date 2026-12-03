import os from "node:os"
import path from "node:path"
import { randomBytes } from "node:crypto"
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import lockfile from "@bybrave/proper-lockfile2"

/** 机器人连接的机器级锁。 */
export interface BotLock {
  /** 释放锁；必须等待完成，确保底层句柄真正关闭。 */
  release(): Promise<void>
  /** 锁是不是还在自己手上：被别的进程接管后为 false。 */
  isHeld(): boolean
}

/** 机器级锁的可选参数。 */
export interface BotLockOptions {
  /** 心跳失效时回调：锁已无法保证独占，调用方必须停止消费消息。 */
  onCompromised?: (error: Error) => void
  /** 过期时间（毫秒），默认 {@link BOT_LOCK_STALE_MS}。 */
  staleMs?: number
  /** 心跳间隔（毫秒），默认 {@link BOT_LOCK_UPDATE_MS}。 */
  updateMs?: number
}

/**
 * 锁的过期时间：超过这么久没有心跳，锁可被其他进程接管。
 *
 * 插件与 OpenCode 同进程，事件循环被长任务阻塞时心跳会延迟，
 * 窗口太小会把"机器繁忙"误判成"锁失效"，白白停掉消息消费。
 *
 * 线上实测（手机 + proot）整个 opencode 进程会冻结 100–230 秒，
 * 120 秒的窗口不够用，这里放宽到 300 秒，覆盖最坏停顿。
 */
export const BOT_LOCK_STALE_MS = 300_000
/** 心跳间隔：必须明显小于过期时间，避免机器繁忙时被误判为失效。 */
export const BOT_LOCK_UPDATE_MS = 30_000

/**
 * 锁目录路径。
 *
 * 同一台机器只允许一个插件实例，锁不按机器人身份区分：
 * 目录本身就是互斥凭据，库用原子 `mkdir` 抢占，心跳刷新目录的修改时间。
 */
export function botLockPath(): string {
  return path.join(os.tmpdir(), "opencode-qq-bot.lock")
}

/**
 * 持锁者标识文件：锁目录旁边的独立文件，写着当前持有者的随机标识。
 *
 * 锁目录的身份（inode）不能用来判断归属：接管方删掉旧目录再重建时，
 * 新目录很可能拿到同一个 inode，比对不出来。标识文件由持有者写入，
 * 接管方拿到锁后会覆盖它，旧持有者一比对就知道自己已经被接管，
 * 不必等下一个心跳周期才发现。
 */
export function botLockHolderPath(): string {
  return `${botLockPath()}.holder`
}

/** 读出持锁者标识；读不到按没有持有者算。 */
function readHolder(): string | undefined {
  try {
    return readFileSync(botLockHolderPath(), "utf8").trim()
  } catch {
    return undefined
  }
}

/** 写入自己的持锁者标识：先写临时文件再改名，避免别人读到半个标识。 */
function writeHolder(token: string): void {
  const target = botLockHolderPath()
  const temp = `${target}.${process.pid}.tmp`
  writeFileSync(temp, token, "utf8")
  renameSync(temp, target)
}

/**
 * 独占一台机器上的插件实例。
 *
 * 同一台机器上可能有多个 OpenCode 实例加载插件（不同进程或不同工作区），
 * 每个实例都会向 NapCat 建立反向 WebSocket，而 NapCat 会把同一条消息推给
 * 所有连接，导致同一条 QQ 消息被重复投递给模型。这里做跨进程互斥，保证
 * 同一时间只有一个实例消费消息流。
 *
 * 锁基于文件系统，Windows、macOS、Linux 行为一致。持锁进程崩溃后，锁目录
 * 会在 `BOT_LOCK_STALE_MS` 内过期并被接管，不会永久卡死。
 *
 * @param options 可选参数，`onCompromised` 用于感知心跳失效。
 * @returns 取得锁时返回释放句柄，已被占用时返回 undefined。
 */
export async function acquireBotLock(options: BotLockOptions = {}): Promise<BotLock | undefined> {
  const lockPath = botLockPath()
  try {
    const release = await lockfile.lock(lockPath, {
      lockfilePath: lockPath,
      // 目标文件并不存在，只要锁目录即可，不需要解析真实路径。
      realpath: false,
      stale: options.staleMs ?? BOT_LOCK_STALE_MS,
      update: options.updateMs ?? BOT_LOCK_UPDATE_MS,
      onCompromised: (error) => options.onCompromised?.(error),
    })
    // 记下自己的标识：接管方拿到锁后会覆盖这个文件，
    // 旧持有者靠它立刻发现自己已经不再独占这台机器。
    const token = randomBytes(16).toString("hex")
    try {
      writeHolder(token)
    } catch (error) {
      // 标识写不下去就拿不到归属凭据：宁可把锁还回去，也不能占着锁却写不了共享状态。
      await release().catch(() => undefined)
      throw error
    }
    return {
      isHeld: () => existsSync(lockPath) && readHolder() === token,
      release: async () => {
        try {
          await release()
        } catch (error) {
          // 锁已经失效时释放会报 ERELEASED，锁目录由接管方清理。
          if ((error as NodeJS.ErrnoException).code !== "ERELEASED") throw error
        } finally {
          // 标识只在自己还是持有者时才清：接管方已经写上自己的标识了。
          if (readHolder() === token) rmSync(botLockHolderPath(), { force: true })
        }
      },
    }
  } catch (error) {
    // 锁被占用是正常情况，其它错误交给调用方处理。
    if ((error as NodeJS.ErrnoException).code === "ELOCKED") return undefined
    throw error
  }
}

/**
 * 清掉仍然属于自己、但已经失去心跳的锁目录。
 *
 * 库判定失锁后会停掉心跳，这一轮锁不会再被刷新：目录留着，
 * 别人要等它过期才能接管，期间没有人消费消息。持锁者标识还是自己的，
 * 说明锁没有易主，这时把目录清掉，下一次认领能立刻拿到锁。
 *
 * @param lock 待清理的锁。
 * @returns 目录已清掉时为 true。
 */
export async function discardBotLock(lock: BotLock): Promise<boolean> {
  if (!lock.isHeld()) return false
  rmSync(botLockPath(), { recursive: true, force: true })
  rmSync(botLockHolderPath(), { force: true })
  return true
}

/**
 * 心跳失效后的归属复核。
 *
 * 库判定失锁的依据是锁目录的修改时间：目录被重建（过期锁被接管）后修改时间就变了。
 * 但事件循环被冻住时，目录的修改时间也可能被别的东西改动，而锁其实没易主。
 * 归属的凭据是持锁者标识文件：标识还是自己的，就说明锁没被接管，这次是误报。
 *
 * @param lock 待复核的锁。
 * @param waitMs 复核前等待的时间（毫秒），给接管方写入标识留出时间。
 * @returns 锁仍归本实例所有时为 true（心跳误报）。
 */
export async function revalidateBotLock(lock: BotLock, waitMs = 2_000): Promise<boolean> {
  if (waitMs > 0) {
    await new Promise((resolve) => {
      setTimeout(resolve, waitMs)
    })
  }
  return lock.isHeld()
}
