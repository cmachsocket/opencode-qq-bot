import { mkdir } from "node:fs/promises"
import { homedir } from "node:os"
import { isAbsolute, join } from "node:path"
import type { Logger } from "./logger"

/** 机器人固定服务的工作目录。 */
export interface BotHome {
  /** 工作目录：配置、日记、全局媒体与各聊天目录都在这里。 */
  directory: string
  /** 共享状态的跨进程写锁路径；不设就不加文件锁。 */
  lockPath?: string
}

/**
 * 默认工作目录：`$XDG_DATA_HOME/opencode-qq-bot`。
 *
 * 目录固定且不可配置：`config/` 就在这个目录里，位置固定才不会自举。
 */
export function defaultHome(): string {
  const data = process.env.XDG_DATA_HOME
  const base = data && isAbsolute(data) ? data : join(homedir(), ".local", "share")
  return join(base, "opencode-qq-bot")
}

/** 启动时就建好的基础目录：配置、角色设定、日记、全局媒体与各聊天目录。 */
const BASE_DIRS = ["config", "souls", "diary", "media", "chats", "state"] as const

/**
 * 解析机器人工作目录并确保它存在。
 *
 * 目录固定在 XDG 数据目录下，启动时把基础目录一并建好，
 * 免得第一次用到某个目录时才临时创建。
 */
export async function resolveHome(logger: Logger): Promise<BotHome> {
  const directory = defaultHome()
  await mkdir(directory, { recursive: true, mode: 0o700 })
  await Promise.all(
    BASE_DIRS.map((name) => mkdir(join(directory, name), { recursive: true, mode: 0o700 })),
  )
  // 写锁和数据目录里的其它状态放在一起，不另占 XDG 根目录。
  const lockPath = join(directory, "state.lock")
  logger.debug(`机器人工作目录：${directory}`)
  return { directory, lockPath }
}

/** 展开路径开头的 `~` 或 `~/`，其余原样返回。 */
export function expandTilde(value: string): string {
  if (value === "~") return homedir()
  if (value.startsWith("~/")) return join(homedir(), value.slice(2))
  return value
}
