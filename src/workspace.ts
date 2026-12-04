import { readdir } from "node:fs/promises"
import { isAbsolute, join, relative, resolve, sep } from "node:path"
import { type ChatTarget, parseTargetKey, targetKey } from "./chat"
import type { Logger } from "./logger"
import { OutboundMedia } from "./media-path"
import { MediaStore } from "./naplink/media"
import type { SafeFetcher } from "./safe-fetch"
import type { Role } from "./tools/policy"

/** 一个聊天的专属目录：会话与媒体都在这里，按聊天隔离。 */
export interface ChatWorkspace {
  /** 这个聊天的根目录，出站白名单按它授权。 */
  root: string
  /** 会话所在目录。 */
  directory: string
  /** 这个聊天的入站媒体目录。 */
  mediaDir: string
}

/** 聊天目录的固定位置：`chats/<kind>-<id>/{workspace,media}`。 */
export function chatWorkspace(home: string, target: ChatTarget): ChatWorkspace {
  const root = join(home, "chats", `${target.kind}-${target.id}`)
  return { root, directory: join(root, "workspace"), mediaDir: join(root, "media") }
}

/**
 * 工作区对应的聊天。
 *
 * location 目录就是某个聊天的工作区时返回它，否则返回 undefined：
 * 专用实例靠它认领自己的聊天，通用实例只做兜底认领。
 */
export function chatTargetForWorkspace(home: string, directory: string): ChatTarget | undefined {
  // 先归一化再比较：尾斜杠、`..`、相对路径都不该让专用实例退化成通用实例。
  const rest = relative(resolve(home, "chats"), resolve(directory))
  if (!rest || rest.startsWith("..") || isAbsolute(rest)) return undefined
  const parts = rest.split(sep)
  if (parts.length !== 2) return undefined
  const [name, child] = parts
  if (!name || child !== "workspace") return undefined
  // 聊天目录名是 `<kind>-<id>`；kind 本身不含连字符，从最后一个连字符切开。
  const dash = name.lastIndexOf("-")
  if (dash <= 0) return undefined
  return parseTargetKey(`${name.slice(0, dash)}:${name.slice(dash + 1)}`)
}

/** 出站媒体白名单：owner/admin 能用机器人工作目录与聊天目录，其他人只能用自己的聊天目录和全局媒体。 */
function allowedDirs(
  home: string,
  shared: string,
  chat: ChatWorkspace,
  role: Role,
  extra: readonly string[],
) {
  return role === "owner" || role === "admin" ? [home, chat.root, ...extra] : [chat.root, shared]
}

/**
 * 每个聊天的媒体存储与出站媒体策略。
 *
 * 存储按需创建并复用；启动时清一遍所有聊天目录里的过期媒体。
 */
export class ChatWorkspaces {
  /** 机器人共用的媒体目录：收藏表情这类不属于任何聊天的文件。 */
  readonly sharedMediaDir: string
  private readonly media = new Map<string, MediaStore>()
  private readonly outbound = new Map<string, OutboundMedia>()

  constructor(
    private readonly home: string,
    private readonly logger: Logger,
    private readonly extraDirs: readonly string[] = [],
    private readonly mediaOptions: { ttlMs?: number; fetcher?: SafeFetcher } = {},
  ) {
    this.sharedMediaDir = join(home, "media")
  }

  /** 聊天的工作目录与媒体目录。 */
  for(target: ChatTarget): ChatWorkspace {
    return chatWorkspace(this.home, target)
  }

  /** 聊天的入站媒体存储。 */
  mediaFor(target: ChatTarget): MediaStore {
    const key = targetKey(target)
    let store = this.media.get(key)
    if (!store) {
      store = new MediaStore(
        this.for(target).mediaDir,
        this.logger,
        this.mediaOptions.ttlMs,
        this.mediaOptions.fetcher,
      )
      this.media.set(key, store)
    }
    return store
  }

  /** 按角色取这个聊天的出站媒体白名单。 */
  outboundFor(target: ChatTarget, role: Role): OutboundMedia {
    const member = role !== "owner" && role !== "admin"
    const key = `${targetKey(target)}:${member ? "member" : "full"}`
    let policy = this.outbound.get(key)
    if (!policy) {
      const chat = this.for(target)
      policy = new OutboundMedia({
        workspace: chat.directory,
        allowedDirs: allowedDirs(this.home, this.sharedMediaDir, chat, role, this.extraDirs),
      })
      this.outbound.set(key, policy)
    }
    return policy
  }

  /** 清理所有聊天目录里超过保留期的媒体。 */
  async cleanup(): Promise<void> {
    const chats = join(this.home, "chats")
    let entries: string[]
    try {
      entries = await readdir(chats)
    } catch {
      return
    }
    for (const entry of entries) {
      const store = new MediaStore(
        join(chats, entry, "media"),
        this.logger,
        this.mediaOptions.ttlMs,
        this.mediaOptions.fetcher,
      )
      await store.cleanup()
    }
  }
}
