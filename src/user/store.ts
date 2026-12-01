import { readFile } from "node:fs/promises"
import { join } from "node:path"
import type { ChatTarget } from "../chat"
import { writeTextAtomic } from "../fs/atomic"
import type { Logger } from "../logger"
import { chatWorkspace } from "../workspace"

/** 用户自己写的档案文件名：放在聊天目录根部。 */
export const USER_MD_NAME = "USER.md"

/** 模型自己维护的画像文件名：放在会话工作目录里。 */
export const USER_PROFILE_NAME = "PROFILE.md"

/** 画像的写入方式：整份覆盖，或追加到末尾。 */
export type ProfileWriteMode = "replace" | "append"

/**
 * 用户档案的路径：`<home>/chats/<kind>-<id>/USER.md`。
 *
 * 单独成函数：面板上传档案时要算出同一个路径，
 * 路径只在这里定一次，别处不再拼 `chats/<kind>-<id>/USER.md`。
 */
export function userMdPath(home: string, target: ChatTarget): string {
  return join(chatWorkspace(home, target).root, USER_MD_NAME)
}

/**
 * 用户档案（USER.md）与用户画像的存取。
 *
 * 两份文件各管各的，互不覆盖：
 * - `USER.md` 在聊天目录根部，由用户自己写，插件只读，从不修改；
 * - 画像在会话工作目录里，由模型维护，插件负责落盘。
 *
 * 分处两个目录：插件的画像写入动不到用户档案。
 * 但模型自带的文件工具不受插件约束：上游默认权限放行工作目录外的读写，
 * 所以「模型够不着 `USER.md`」只在插件这一侧成立。
 */
export class UserStore {
  constructor(
    private readonly home: string,
    private readonly logger: Logger,
  ) {}

  /** 用户档案的路径：`<home>/chats/<kind>-<id>/USER.md`。 */
  userMdPath(target: ChatTarget): string {
    return userMdPath(this.home, target)
  }

  /** 用户画像的路径：`<home>/chats/<kind>-<id>/workspace/PROFILE.md`。 */
  profilePath(target: ChatTarget): string {
    return join(chatWorkspace(this.home, target).directory, USER_PROFILE_NAME)
  }

  /**
   * 读用户档案。
   *
   * 文件不存在按「用户还没写」处理；读不出来时记一条警告，同样按没有档案处理。
   */
  async readUserMd(target: ChatTarget): Promise<string | undefined> {
    return await this.read(this.userMdPath(target))
  }

  /** 读用户画像；文件不存在返回 undefined。 */
  async readProfile(target: ChatTarget): Promise<string | undefined> {
    return await this.read(this.profilePath(target))
  }

  /**
   * 写用户画像。
   *
   * `replace` 整份覆盖，`append` 追加到末尾；目录不存在时按 `0700` 建好。
   * 走原子写：中途失败不会留下半截画像。
   */
  async writeProfile(
    target: ChatTarget,
    content: string,
    mode: ProfileWriteMode = "replace",
  ): Promise<void> {
    const body = content.trim()
    if (!body) return
    const path = this.profilePath(target)
    if (mode === "append") {
      const existing = await this.readProfile(target)
      const merged = existing?.trim() ? `${existing.trimEnd()}\n${body}\n` : `${body}\n`
      await writeTextAtomic(path, merged)
      return
    }
    await writeTextAtomic(path, `${body}\n`)
  }

  /** 读一个文件；不存在返回 undefined，其它读错误记一条警告。 */
  private async read(path: string): Promise<string | undefined> {
    try {
      return await readFile(path, "utf8")
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== "ENOENT") {
        this.logger.warn(`读取用户文件失败：${path}`, { code })
      }
      return undefined
    }
  }
}
