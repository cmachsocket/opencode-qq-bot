/**
 * 撤回与文件发送工具。
 */

import { basename } from "node:path"
import type { ToolContext, ToolEditor } from "../context"
import { type FileInput, type MessageIdInput } from "../inputs"
import { qqToolOptions, sentFileText, text, toStringList, toStringSlots } from "../result"
import type { SendHelpers } from "./types"

/**
 * 注册撤回与文件发送工具。
 *
 * @param ctx 工具上下文。
 * @param editor 工具编辑器。
 * @param helpers 发送类工具共用的动作。
 */
export function registerFileTools(
  ctx: ToolContext,
  editor: ToolEditor,
  helpers: SendHelpers,
): void {
  const { sendOutgoing } = helpers

  editor.add({
    name: "delete_message",
    description: "撤回一条机器人自己发过的消息。",
    input: {
      type: "object",
      properties: {
        message_id: { type: "string", description: "要撤回的消息 ID" },
      },
      required: ["message_id"],
      additionalProperties: false,
    },
    options: qqToolOptions(),
    execute: async (raw, context) => {
      const input = (raw ?? {}) as MessageIdInput
      const prepared = await ctx.prepareSend(context.sessionID)
      if (prepared.error) return prepared.error
      const target = prepared.target
      const denied = ctx.checkReplyPermission(context.sessionID, target)
      if (denied) return text(denied)
      if (input.message_id === undefined) return text("error: 缺少 message_id")
      if (!ctx.manager.isOutgoing(target, String(input.message_id))) {
        return text("error: 只能撤回机器人自己发送过的消息")
      }
      await ctx.client.api.deleteMessage(input.message_id)
      return text("deleted")
    },
  })

  editor.add({
    name: "send_file",
    description:
      "向当前 QQ 群聊或私聊发送本地文件。file 是文件路径列表，只能是机器人允许发送的目录里的普通文件；name 是对方看到的文件名列表，与 file 一一对应，省略时用原文件名。本地路径：owner/admin 可取机器人工作目录、本聊天目录和配置放开的目录，普通成员只能取本聊天目录。",
    input: {
      type: "object",
      properties: {
        file: {
          type: "array",
          description: "本地文件路径列表（必填），一条一个",
          items: { type: "string" },
        },
        name: {
          type: "array",
          description: "对方看到的文件名列表，与 file 一一对应；省略时用原文件名",
          items: { type: "string" },
        },
      },
      required: ["file"],
      additionalProperties: false,
    },
    options: qqToolOptions(),
    execute: async (raw, context) => {
      const input = (raw ?? {}) as FileInput
      const prepared = await ctx.prepareSend(context.sessionID)
      if (prepared.error) return prepared.error
      const target = prepared.target
      const denied = ctx.checkReplyPermission(context.sessionID, target)
      if (denied) return text(denied)
      const files = toStringList(input.file)
      if (files.length === 0) return text("error: 缺少 file")
      const names = toStringSlots(input.name)
      const mediaCheck = ctx.outboundFor(context.sessionID, target)
      // 整批先校验：一条不过关就整批不发。
      const payloads: unknown[][] = []
      for (const [index, file] of files.entries()) {
        let plan
        try {
          plan = await mediaCheck.check(file)
        } catch (error) {
          return text(`error: ${error instanceof Error ? error.message : String(error)}`)
        }
        if (plan.kind !== "local") return text("error: 只能发送本地文件")
        const path = plan.path
        const name = names[index] || basename(path)
        // 文件内容没法扫描，路径与显示名同样过一遍出站检查。
        ctx.guardOutbound(target, `${name}\n${path}`)
        payloads.push([{ type: "file", data: { file: path, name } }])
      }
      return await sendOutgoing(context.sessionID, target, ctx.nextOperation(), {
        messages: payloads.map((payload) => ({ kind: "segments", payload })),
        wording: { noun: "文件", unit: "个" },
        successText: sentFileText,
      })
    },
  })
}
