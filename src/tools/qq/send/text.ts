/**
 * 文字类发送工具：说明回复理由与发送消息。
 */

import { targetLabel } from "../../../chat"
import { splitGraphemes, splitMessage, toPlainText } from "../../../outbound"
import { modelSendScope } from "../../../rate-limit"
import type { ToolContext, ToolEditor } from "../context"
import { type SendMessageInput } from "../inputs"
import { qqToolOptions, sentMessageText, text, toStringList } from "../result"
import type { ForwardNode, Outgoing, SendHelpers } from "./types"

/**
 * 注册文字类发送工具。
 *
 * @param ctx 工具上下文。
 * @param editor 工具编辑器。
 * @param helpers 发送类工具共用的动作。
 */
export function registerTextTools(
  ctx: ToolContext,
  editor: ToolEditor,
  helpers: SendHelpers,
): void {
  const { buildForwardNodes, sendOutgoing } = helpers

  editor.add({
    name: "request_reply",
    description:
      "说明本轮为什么要回复。群里按约定不主动发言：要回复用户，先调用这个工具并说明为什么要回复，说明之后才能调用 qq_send_message；这个约定只在本轮有效，轮次结束就作废。私聊默认直接回复，不用说明。",
    input: {
      type: "object",
      properties: {
        reason: {
          type: "string",
          description: "为什么要回复这条消息（必填）：说清楚回复的理由，不要只写「需要回复」",
        },
      },
      required: ["reason"],
      additionalProperties: false,
    },
    options: qqToolOptions(),
    execute: async (raw, context) => {
      const input = (raw ?? {}) as { reason?: unknown }
      const reason = typeof input.reason === "string" ? input.reason.trim() : ""
      if (!reason) return text("error: 必须说明为什么回复（reason 不能为空）")
      const target = ctx.manager.targetForSession(context.sessionID)
      if (!target) return text("error: 当前会话没有绑定 QQ 群聊或私聊")
      const granted = ctx.manager.requestReply(context.sessionID, reason)
      if (!granted.granted) {
        return text("error: 当前没有进行中的 QQ 消息轮次，说不了回复理由")
      }
      if (target.kind === "private") {
        return text("私聊默认就直接回复，不用说明理由。")
      }
      return text(
        `已按约定说明本轮回复理由（理由：${reason}）。现在可以调用 qq_send_message 回复；这个约定只在本轮有效。`,
      )
    },
  })

  editor.add({
    name: "send_message",
    description:
      "向当前 QQ 群聊或私聊发送消息。content 是文本列表：一条内容发一条消息，要分多条说就一次给全。reply: true 表示发送，false 表示选择不发送（已读不回）；unlimit_length: 设为 true 可解除默认的长度告警限制。",
    input: {
      type: "object",
      properties: {
        content: {
          type: "array",
          description: "要发送的文本内容列表，一条内容发一条消息；reply=false 时可省略",
          items: { type: "string" },
        },
        reply: { type: "boolean", description: "true 表示发送，false 表示本轮不回复" },
        unlimit_length: { type: "boolean", description: "解除默认的消息长度限制" },
      },
      additionalProperties: false,
    },
    options: qqToolOptions(),
    execute: async (raw, context) => {
      const input = (raw ?? {}) as SendMessageInput
      const prepared = await ctx.prepareSend(context.sessionID)
      if (prepared.error) return prepared.error
      const target = prepared.target
      const label = targetLabel(target)

      if (input.reply === false) {
        ctx.logger.info(`${label} 模型选择不回复`)
        ctx.manager.markMessageSent(context.sessionID)
        return text("skipped")
      }
      // 模型偶尔不听话写 markdown，剥成纯文本再发出去。
      const plains = toStringList(input.content)
        .map((item) => toPlainText(item).trim())
        .filter((item) => item.length > 0)
      if (plains.length === 0) {
        ctx.logger.info(`${label} 回复内容为空`)
        ctx.manager.markMessageSent(context.sessionID)
        return text("skipped")
      }

      const denied = ctx.checkReplyPermission(context.sessionID, target)
      if (denied) return text(denied)
      // 整批先过出站检查：有一条命中敏感信息就整批不发。
      for (const plain of plains) ctx.guardOutbound(target, plain)

      // 长度按字素簇算，和拆段的口径一致：一个 emoji 只算一个。
      const chars = plains.reduce((sum, plain) => sum + splitGraphemes(plain).length, 0)
      for (const plain of plains) {
        const length = splitGraphemes(plain).length
        if (length > ctx.config.warnLength && input.unlimit_length !== true) {
          ctx.logger.warn(`send_message 内容长度 ${length} 超过 ${ctx.config.warnLength}`)
        }
      }

      const operation = ctx.nextOperation()
      // 太长的回复改成合并转发，别一口气刷屏。
      const forwardThreshold = ctx.config.reply.forwardThresholdChars
      const messages: Outgoing[] = []
      for (const plain of plains) {
        const length = splitGraphemes(plain).length
        if (forwardThreshold > 0 && length > forwardThreshold) {
          messages.push({ kind: "forward", nodes: await buildForwardNodes(plain) })
          continue
        }
        // 单条超过配置的字数就拆成多段发。
        for (const chunk of splitMessage(plain, ctx.config.reply.segmentChars)) {
          messages.push({ kind: "text", text: chunk })
        }
      }
      // 剩余额度不够时，宁可把整批合成一条合并转发，也不要把回复截成半截。
      if (forwardThreshold > 0 && messages.length > ctx.limiter.remaining(modelSendScope(target))) {
        const nodes: ForwardNode[] = []
        for (const plain of plains) nodes.push(...(await buildForwardNodes(plain)))
        messages.length = 0
        messages.push({ kind: "forward", nodes })
      }
      return await sendOutgoing(context.sessionID, target, operation, {
        messages,
        wording: { noun: "消息", unit: "条" },
        successText: sentMessageText,
        chars,
      })
    },
  })
}
