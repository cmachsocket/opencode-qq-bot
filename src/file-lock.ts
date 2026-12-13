import os from "node:os"
import path from "node:path"
import { randomBytes } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import lockfile from "@bybrave/proper-lockfile2"

/** 文件锁句柄。 */
export interface FileLock {
  /** 锁目录路径。 */
  readonly path: string
  /** 释放锁；必须等待完成，确保底层句柄真正关闭。 */
  release(): Promise<void>
  /** 锁是不是还在自己手上：被别的进程接管后为 false。 */
  isHeld(): boolean
}

/** 文件锁的可选参数。 */
export interface FileLockOptions {
  /** 心跳失效时回调：锁已无法保证独占，调用方必须停止依赖它。 */
  onCompromised?: (error: Error) => void
  /** 过期时间（毫秒），默认 {@link LOCK_STALE_MS}。 */
  staleMs?: number
  /** 心跳间隔（毫秒），默认 {@link LOCK_UPDATE_MS}。 */
  updateMs?: number
}

/**
 * 锁的过期时间：超过这么久没有心跳，锁可被其他进程接管。
 *
 * 插件与 OpenCode 同进程，事件循环被长任务阻塞时心跳会延迟，
 * 窗口太小会把"机器繁忙"误判成"锁失效"，白白停掉消息消费；
 * 更糟的是活着的锁被别的实例当成过期锁抢走，消息就没人处理了。
 *
 * 线上实测（手机 + proot）整个 opencode 进程会冻结 100–230 秒；
 * 也观察到过心跳整整五分钟没跑（锁在 18:05:07 拿到，
 * 18:10:22 被当成过期锁抢走）。300 秒的窗口不够，
 * 这里放宽到 600 秒，留出足够的心跳延迟余量。
 */
export const LOCK_STALE_MS = 600_000
/** 心跳间隔：必须明显小于过期时间，避免机器繁忙时被误判为失效。 */
export const LOCK_UPDATE_MS = 30_000

/** 持锁者标识文件路径：锁目录旁边的独立文件。 */
export function fileLockHolderPath(lockPath: string): string {
  return `${lockPath}.holder`
}

/**
 * 还在生效的锁。
 *
 * 锁被交还或释放之后，它的心跳异常说的已经不是当前这把锁了：
 * 这时再按告警处理，会把刚拿到锁的新主人一起拖下水。
 * 作废的锁从这里移出去，心跳异常就不再上报。
 */
const liveLocks = new WeakSet<FileLock>()

/** 作废一把锁：它之后再上报的心跳异常一律忽略。 */
function deactivate(lock: FileLock): void {
  liveLocks.delete(lock)
}

/**
 * 整机服务锁路径。
 *
 * 状态面板的端口整机唯一，用这把锁决定哪个进程对外服务面板；
 * 消息消费不再受它约束（那是聊天锁的事）。
 *
 * 路径按用户隔离：共享临时目录里的同名锁会被同机其他用户预建抢占，
 * 端口冲突交给面板 bind 失败处理。
 */
export function serviceLockPath(): string {
  const base = process.env.XDG_RUNTIME_DIR?.trim() || os.tmpdir()
  const uid = typeof process.getuid === "function" ? String(process.getuid()) : "user"
  return path.join(base, `opencode-qq-bot-${uid}.lock`)
}

/** 读出持锁者标识；读不到按没有持有者算。 */
function readHolder(lockPath: string): string | undefined {
  try {
    return readFileSync(fileLockHolderPath(lockPath), "utf8").trim()
  } catch {
    return undefined
  }
}

/** 写入自己的持锁者标识：先写临时文件再改名，避免别人读到半个标识。 */
function writeHolder(lockPath: string, token: string): void {
  const target = fileLockHolderPath(lockPath)
  const temp = `${target}.${process.pid}.tmp`
  writeFileSync(temp, token, { encoding: "utf8", mode: 0o600 })
  renameSync(temp, target)
}

/**
 * 独占一份路径。
 *
 * 锁本体是一个目录：库用原子 `mkdir` 抢占，心跳刷新目录的修改时间。
 * 锁不按机器人身份区分，也不按聊天区分——调用方给什么路径就锁什么路径。
 *
 * 持锁进程崩溃后，锁目录会在 {@link LOCK_STALE_MS} 内过期并被接管，不会永久卡死。
 *
 * @param lockPath 锁目录路径。
 * @param options 可选参数，`onCompromised` 用于感知心跳失效。
 * @returns 取得锁时返回释放句柄，已被占用时返回 undefined。
 */
export async function acquireFileLock(
  lockPath: string,
  options: FileLockOptions = {},
): Promise<FileLock | undefined> {
  try {
    // 锁目录的上级可能还不存在（聊天锁放在 <home>/state/chats 下）：先建出来。
    mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 })
    // 记下自己的标识：接管方拿到锁后会覆盖这个文件，
    // 旧持有者靠它立刻发现自己已经不再独占。
    const token = randomBytes(16).toString("hex")
    let handle: FileLock | undefined
    try {
      const release = await lockfile.lock(lockPath, {
        lockfilePath: lockPath,
        // 目标文件并不存在，只要锁目录即可，不需要解析真实路径。
        realpath: false,
        stale: options.staleMs ?? LOCK_STALE_MS,
        update: options.updateMs ?? LOCK_UPDATE_MS,
        onCompromised: (error) => {
          // 作废的锁不再上报：它的心跳异常说的不是当前这把锁。
          if (!handle || !liveLocks.has(handle)) return
          options.onCompromised?.(error)
        },
      })
      handle = {
        path: lockPath,
        isHeld: () => existsSync(lockPath) && readHolder(lockPath) === token,
        release: async () => {
          deactivate(handle!)
          try {
            await release()
          } catch (error) {
            // 锁已经失效时释放会报 ERELEASED，锁目录由接管方清理。
            if ((error as NodeJS.ErrnoException).code !== "ERELEASED") throw error
          } finally {
            // 标识只在自己还是持有者时才清：接管方已经写上自己的标识了。
            if (readHolder(lockPath) === token)
              rmSync(fileLockHolderPath(lockPath), { force: true })
          }
        },
      }
      writeHolder(lockPath, token)
    } catch (error) {
      // 标识写不下去就拿不到归属凭据：宁可把锁还回去，也不能占着锁却写不了共享状态。
      await handle?.release().catch(() => undefined)
      throw error
    }
    liveLocks.add(handle)
    return handle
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
 * 别人要等它过期才能接管，期间没有人能拿到它。持锁者标识还是自己的，
 * 说明锁没有易主，这时把目录清掉，下一次认领能立刻拿到锁。
 *
 * @param lock 待清理的锁。
 * @returns 目录已清掉时为 true。
 */
export async function discardFileLock(lock: FileLock): Promise<boolean> {
  // 先作废：交还之后这把锁的心跳异常说的已经不是当前这把锁了。
  deactivate(lock)
  if (!lock.isHeld()) return false
  rmSync(lock.path, { recursive: true, force: true })
  rmSync(fileLockHolderPath(lock.path), { force: true })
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
export async function revalidateFileLock(lock: FileLock, waitMs = 2_000): Promise<boolean> {
  if (waitMs > 0) {
    await new Promise((resolve) => {
      setTimeout(resolve, waitMs)
    })
  }
  return lock.isHeld()
}
