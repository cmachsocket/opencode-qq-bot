/**
 * 合并转发与互动类工具。
 */

import { toPlainText } from "../../../outbound"
import type { ToolContext, ToolEditor } from "../context"
import { type ForwardInput, type UserInput } from "../inputs"
import { qqToolOptions, text } from "../result"
import type { ForwardNode, SendHelpers } from "./types"

/**
 * 注册合并转发与戳一戳工具。
 *
 * @param ctx 工具上下文。
 * @param editor 工具编辑器。
 * @param helpers 发送类工具共用的动作。
 */
export function registerForwardTools(
  ctx: ToolContext,
  editor: ToolEditor,
  helpers: SendHelpers,
): void {
  const { botIdentity, sendForward, sendPoke } = helpers

  editor.add({
    name: "send_forward",
    description:
      "向当前 QQ 群聊或私聊发送一条合并转发消息。nodes 为节点列表，每个节点只包含纯文本 content；发送者统一显示为机器人自己。",
    input: {
      type: "object",
      properties: {
        nodes: {
          type: "array",
          description: "合并转发的节点列表",
          items: {
            type: "object",
            properties: {
              content: { type: "string", description: "节点文本内容" },
            },
            required: ["content"],
            additionalProperties: false,
          },
        },
      },
      required: ["nodes"],
      additionalProperties: false,
    },
    options: qqToolOptions(),
    execute: async (raw, context) => {
      const input = (raw ?? {}) as ForwardInput
      const prepared = await ctx.prepareSend(context.sessionID)
      if (prepared.error) return prepared.error
      const target = prepared.target
      const denied = ctx.checkReplyPermission(context.sessionID, target)
      if (denied) return text(denied)
      const identity = await botIdentity()
      const nodes: ForwardNode[] = []
      for (const node of input.nodes ?? []) {
        const body = toPlainText(node.content ?? "").trim()
        // 合并转发里每段都要扫：昵称由插件固定，模型只能控制正文。
        ctx.guardOutbound(target, body)
        nodes.push({
          user_id: identity.userId,
          nickname: identity.nickname,
          content: [{ type: "text", data: { text: body } }],
        })
      }
      if (nodes.length === 0) return text("error: nodes 为空")
      const verdict = await ctx.permit(target, ctx.nextOperation())
      if (!verdict.allowed) return ctx.refuse(context.sessionID, verdict)
      const response = await sendForward(target, nodes)
      ctx.trackSent(target, response)
      ctx.manager.markMessageSent(context.sessionID)
      await ctx.traceSent(context.sessionID, target, { mode: "forward", nodes: nodes.length })
      return text("你已成功发送合并转发消息，可以选择结束对话")
    },
  })

  editor.add({
    name: "send_poke",
    description: "在当前 QQ 会话戳一下某个用户。",
    input: {
      type: "object",
      properties: {
        user_id: { type: "string", description: "被戳的 QQ 号" },
      },
      required: ["user_id"],
      additionalProperties: false,
    },
    options: qqToolOptions(),
    execute: async (raw, context) => {
      const input = (raw ?? {}) as UserInput
      const prepared = await ctx.prepareSend(context.sessionID)
      if (prepared.error) return prepared.error
      const target = prepared.target
      const denied = ctx.checkReplyPermission(context.sessionID, target)
      if (denied) return text(denied)
      if (!input.user_id) return text("error: 缺少 user_id")
      const verdict = await ctx.permit(target, ctx.nextOperation())
      if (!verdict.allowed) return ctx.refuse(context.sessionID, verdict)
      await sendPoke(target, input.user_id)
      ctx.manager.markMessageSent(context.sessionID)
      return text("你已成功戳一下用户，可以选择结束对话")
    },
  })
}
