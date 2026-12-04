import { targetLabel } from "../../chat"
import { sanitizeDocumentText } from "../../model-view"
import type { UserStore } from "../../user/store"
import { type ToolContext, type ToolEditor } from "./context"
import { qqToolOptions, text } from "./result"
import { type UserProfileWriteInput } from "./inputs"

/** 用户类工具用到的额外依赖。 */
export interface UserDeps {
  /** 用户档案与用户画像的存取。 */
  users: UserStore
}

/**
 * 注册用户档案与画像类工具。
 */
export function registerUserTools(ctx: ToolContext, editor: ToolEditor, deps: UserDeps): void {
  editor.add({
    name: "read_user_md",
    description:
      "读取当前 QQ 群聊或私聊的 USER.md：用户自己写的档案（称呼、偏好、约定等）。需要按用户写下的资料回答、或回看这份资料时使用；USER.md 由用户维护，插件与模型都不会改它。文件还没有时只回报一句，不会替用户创建。",
    input: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    options: qqToolOptions(),
    execute: async (_raw, context) => {
      const prepared = ctx.prepareQuery(context.sessionID)
      if (prepared.error) return prepared.error
      const content = await deps.users.readUserMd(prepared.target)
      if (!content?.trim()) return text("当前聊天还没有 USER.md，用户还没写过档案。")
      // 文件正文进模型前先净化：结构标签、零宽字符都不能带进去。
      return text(sanitizeDocumentText(content))
    },
  })

  editor.add({
    name: "user_profile",
    description:
      "读取当前 QQ 群聊或私聊的用户画像：你自己维护的长期记忆（用户的偏好、习惯、正在做的事）。要回看或修正之前的判断时使用。要写入新内容时改用 qq_user_profile_write。画像与 USER.md 是两回事，这个工具不会碰 USER.md。",
    input: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    options: qqToolOptions(),
    execute: async (_raw, context) => {
      const prepared = ctx.prepareQuery(context.sessionID)
      if (prepared.error) return prepared.error
      const target = prepared.target
      const profile = await deps.users.readProfile(target)
      if (!profile?.trim()) return text("当前聊天还没有用户画像。")
      // 画像里可能有群友可控的原文，回给模型前先净化。
      return text(sanitizeDocumentText(profile))
    },
  })

  editor.add({
    name: "user_profile_write",
    description:
      "更新当前 QQ 群聊或私聊的用户画像：你自己维护的长期记忆（用户的偏好、习惯、正在做的事）。要记住新信息时用它写入。写入默认整份覆盖（mode=replace），只想追加一条用 mode=append。只对主人开放；画像与 USER.md 是两回事，这个工具不会碰 USER.md。",
    input: {
      type: "object",
      properties: {
        content: { type: "string", description: "要写入画像的内容（必填）" },
        mode: {
          type: "string",
          description: "写入方式：replace 整份覆盖（默认），append 追加到末尾",
        },
      },
      required: ["content"],
      additionalProperties: false,
    },
    options: qqToolOptions(),
    execute: async (raw, context) => {
      const input = (raw ?? {}) as UserProfileWriteInput
      const prepared = ctx.prepareQuery(context.sessionID)
      if (prepared.error) return prepared.error
      const target = prepared.target
      // 画像正文会以系统提示的身份回到模型上下文：只有主人能写。
      if (!ctx.requireOwner(context.sessionID, target)) {
        return text("error: 只有主人能写用户画像")
      }
      const content = typeof input.content === "string" ? input.content : ""
      if (!content.trim()) return text("error: 缺少 content")
      const mode = input.mode === "append" ? "append" : "replace"
      try {
        await deps.users.writeProfile(target, content, mode)
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        ctx.logger.warn(`${targetLabel(target)} 写用户画像失败`, { reason })
        return text(`error: 写用户画像失败：${reason}`)
      }
      return text(
        mode === "append" ? "已把内容追加到当前聊天的用户画像。" : "已更新当前聊天的用户画像。",
      )
    },
  })
}
