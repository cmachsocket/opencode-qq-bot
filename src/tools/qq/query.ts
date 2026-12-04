import { type ToolContext, type ToolEditor } from "./context"
import { qqToolOptions, text } from "./result"
import { type UserInput, type MessageIdInput, type DownloadFileInput } from "./inputs"

/**
 * 注册只读查询类工具：群成员、语音文本、文件下载与登录信息。
 */
export function registerQueryTools(ctx: ToolContext, editor: ToolEditor): void {
  editor.add({
    name: "get_group_member_info",
    description: "查询用户资料：群聊返回群名片与昵称，私聊返回 QQ 昵称。",
    input: {
      type: "object",
      properties: {
        user_id: { type: "string", description: "QQ 号" },
      },
      required: ["user_id"],
      additionalProperties: false,
    },
    options: qqToolOptions(),
    execute: async (raw, context) => {
      const input = (raw ?? {}) as UserInput
      const prepared = ctx.prepareQuery(context.sessionID)
      if (prepared.error) return prepared.error
      const target = prepared.target
      if (!input.user_id) return text("error: 缺少 user_id")
      const info =
        target.kind === "group"
          ? await ctx.client.api.getGroupMemberInfo(target.id, input.user_id)
          : await ctx.client.api.getStrangerInfo(input.user_id)
      return text(JSON.stringify(info))
    },
  })

  editor.add({
    name: "fetch_ptt_text",
    description: "把一条语音消息转写成文字。",
    input: {
      type: "object",
      properties: {
        message_id: { type: "string", description: "语音消息的 ID" },
      },
      required: ["message_id"],
      additionalProperties: false,
    },
    options: qqToolOptions(),
    execute: async (raw, context) => {
      const input = (raw ?? {}) as MessageIdInput
      const prepared = ctx.prepareQuery(context.sessionID)
      if (prepared.error) return prepared.error
      const target = prepared.target
      if (input.message_id === undefined) return text("error: 缺少 message_id")
      if (!ctx.manager.isKnownMessage(target, String(input.message_id))) {
        return text("error: 只能转写当前会话最近收到的消息")
      }
      const result = await ctx.client.api.fetchPttText(input.message_id)
      return text(result?.text ?? "")
    },
  })

  editor.add({
    name: "download_file",
    description: [
      "定位聊天里收到的文件并返回本地路径；文件在收到时已经落盘，这里不会再下载一次。",
      "id 取文件占位文本里的「文件 id」；文本与二进制文件都能取，取到后用 read 工具读取。",
      "文件保留 7 天，过期或找不到会返回错误。",
    ].join(""),
    input: {
      type: "object",
      properties: {
        id: { type: "string", description: "文件 id（占位文本里的十六进制串）" },
      },
      required: ["id"],
      additionalProperties: false,
    },
    options: qqToolOptions(),
    execute: async (raw, context) => {
      const input = (raw ?? {}) as DownloadFileInput
      const prepared = ctx.prepareQuery(context.sessionID)
      if (prepared.error) return prepared.error
      const id = typeof input.id === "string" ? input.id.trim().toLowerCase() : ""
      if (!/^[0-9a-f]{8,64}$/u.test(id)) return text("error: 文件 id 无效")
      const found = await ctx.workspaces.mediaFor(prepared.target).locate(id)
      if (!found) return text(`error: 没有找到文件 id=${id}；可能已过期（文件保留 7 天）`)
      return text(
        `文件已保存到 ${found.path}（${found.ext}，${found.size} 字节），可以直接用 read 工具读取。`,
      )
    },
  })

  editor.add({
    name: "get_login_info",
    description: "获取机器人自身的 QQ 号与昵称。",
    input: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    options: qqToolOptions(),
    execute: async (_raw, context) => {
      const prepared = ctx.prepareQuery(context.sessionID)
      if (prepared.error) return prepared.error
      const info = await ctx.client.api.getLoginInfo()
      return text(JSON.stringify(info))
    },
  })
}
