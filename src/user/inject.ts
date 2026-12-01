import type { ChatTarget } from "../chat"
import { sanitizeDocumentText } from "../model-view"
import { softTruncate } from "../text"
import type { UserStore } from "./store"

/** 读取用户档案的工具名。 */
export const READ_USER_MD_TOOL = "qq_read_user_md"

/** 读取用户画像的工具名。 */
export const USER_PROFILE_TOOL = "qq_user_profile"

/** 写入用户画像的工具名。 */
export const USER_PROFILE_WRITE_TOOL = "qq_user_profile_write"

/** 注入文本里每份文件的上限：超出的部分温和截断。 */
export const USER_CONTEXT_MAX_CHARS = 2000

/**
 * 会话开始时把用户档案与用户画像注入一次。
 *
 * 同一份档案每轮都塞一遍，模型上下文会被撑大；这里每个会话只注入一次，
 * 之后模型自己按需调用工具再取。
 */
export class UserInjector {
  /** 已经注入过的会话：每个会话只尝试一次。 */
  private readonly attempted = new Set<string>()

  constructor(private readonly store: UserStore) {}

  /**
   * 会话的第一轮把档案与画像注入一次。
   *
   * 两份文件都没有内容时不注入：这个会话也就算尝试过了，
   * 用户后来补上文件，模型可以用工具自己去读。
   *
   * @returns 注入文本；不需要注入时返回 undefined。
   */
  async injectOnce(sessionID: string, target: ChatTarget): Promise<string | undefined> {
    if (this.attempted.has(sessionID)) return undefined
    this.attempted.add(sessionID)
    const [userMd, profile] = await Promise.all([
      this.store.readUserMd(target),
      this.store.readProfile(target),
    ])
    const blocks: string[] = []
    const archive = this.prepare(userMd)
    if (archive) {
      blocks.push(`用户档案 USER.md（用户自己写的，以用户为准）：\n${archive}`)
    }
    const picture = this.prepare(profile)
    if (picture) {
      blocks.push(`用户画像（你自己维护的记忆）：\n${picture}`)
    }
    if (blocks.length === 0) return undefined
    blocks.push(
      `（档案与画像随时可以再用 ${READ_USER_MD_TOOL}、${USER_PROFILE_TOOL} 取，写画像用 ${USER_PROFILE_WRITE_TOOL}，只有主人能用。）`,
    )
    return blocks.join("\n\n")
  }

  /** 净化并截断一份文件内容；空文件按没有内容处理。 */
  private prepare(content: string | undefined): string | undefined {
    if (!content?.trim()) return undefined
    return softTruncate(sanitizeDocumentText(content).trim(), USER_CONTEXT_MAX_CHARS)
  }
}
