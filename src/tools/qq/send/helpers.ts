/**
 * 发送类工具共用的动作。
 *
 * 发消息、合并转发、戳一戳与批量发送都在这里，
 * 各工具只管自己的参数校验。
 */

import { delay } from "../../../async"
import { type ChatTarget, targetLabel } from "../../../chat"
import { sendPayload } from "../../../messaging/send"
import { segmentDelayMs, splitMessage } from "../../../outbound"
import type { ToolContext } from "../context"
import { text, type ToolResult } from "../result"
import {
  FORWARD_NODE_CHARS,
  MAX_INLINE_BYTES,
  MAX_INLINE_CHARS,
  type BatchSend,
  type ForwardNode,
  type Outgoing,
  type SendHelpers,
} from "./types"

/**
 * 造出发送类工具共用的动作。
 *
 * @param ctx 工具上下文：连接、限流与出站检查都在这里。
 */
export function createSendHelpers(ctx: ToolContext): SendHelpers {
  const send = (target: ChatTarget, payload: string | unknown[]) =>
    sendPayload(ctx.client, target, payload)

  const sendForward = (target: ChatTarget, nodes: unknown[]) =>
    target.kind === "group"
      ? ctx.client.api.sendGroupForwardMessage(target.id, nodes)
      : ctx.client.api.sendPrivateForwardMessage({ user_id: target.id, messages: nodes })

  const sendPoke = (target: ChatTarget, userId: string | number) =>
    target.kind === "group"
      ? ctx.client.api.sendGroupPoke(target.id, userId)
      : ctx.client.api.sendFriendPoke(userId)

  // 合并转发时机器人自己的昵称，取一次就够。
  let botName: string | undefined

  /** 机器人在合并转发里的身份。 */
  const botIdentity = async (): Promise<{ userId: number; nickname: string }> => {
    if (!botName) {
      const info = (await ctx.client.api.getLoginInfo().catch(() => undefined)) as
        { nickname?: string } | undefined
      botName = info?.nickname?.trim() || "机器人"
    }
    const userId = Number(ctx.client.selfId ?? 0)
    return { userId: Number.isFinite(userId) ? userId : 0, nickname: botName }
  }

  /**
   * 合并转发里的节点：发送者固定为机器人自己，正文按节点字数上限拆开。
   *
   * 一口气刷十几条会把群刷爆，合并转发只占一条消息。
   */
  const buildForwardNodes = async (plain: string): Promise<ForwardNode[]> => {
    const identity = await botIdentity()
    return splitMessage(plain, FORWARD_NODE_CHARS).map((chunk) => ({
      user_id: identity.userId,
      nickname: identity.nickname,
      content: [{ type: "text", data: { text: chunk } }],
    }))
  }

  /** 按消息类型投递出去。 */
  const deliver = async (target: ChatTarget, message: Outgoing) => {
    if (message.kind === "text") return send(target, message.text)
    if (message.kind === "segments") return send(target, message.payload)
    return sendForward(target, message.nodes)
  }

  /** base64:// 载荷是二进制数据，按文本扫描既没意义也慢。 */
  const isInlineData = (value: string): boolean => value.startsWith("base64://")

  /**
   * 内联数据的大小检查。
   *
   * 内联数据不经过路径与网络校验，超大载荷会把内存和对端一起撑爆，这里直接拒掉。
   */
  const checkInlineSize = (value: string, kind: string): string | undefined => {
    if (!isInlineData(value)) return undefined
    if (value.length <= MAX_INLINE_CHARS) return undefined
    return `error: ${kind}数据过大，超过 ${Math.floor(MAX_INLINE_BYTES / 1024 / 1024)}MB 上限`
  }

  /**
   * 按顺序发一批消息。
   *
   * 一条一次出站许可，条与条之间按节奏等待，看起来像人在分条打字；
   * 中途被限流或失败时如实报出已发出几条。
   */
  const sendOutgoing = async (
    sessionID: string,
    target: ChatTarget,
    operation: string,
    batch: BatchSend,
  ): Promise<ToolResult> => {
    const label = targetLabel(target)
    const { messages, wording } = batch
    // 段与段之间的间隔：配了随机区间就在区间里等。
    const wait = segmentDelayMs({
      sendDelayMs: ctx.config.sendDelayMs,
      minDelayMs: ctx.config.reply.minDelayMs,
      maxDelayMs: ctx.config.reply.maxDelayMs,
    })
    let sent = 0
    try {
      for (const [index, message] of messages.entries()) {
        const verdict = await ctx.permit(target, operation)
        if (!verdict.allowed) return ctx.refuse(sessionID, verdict, sent, messages.length)
        const response = await deliver(target, message)
        ctx.trackSent(target, response)
        sent += 1
        if (index < messages.length - 1 && wait > 0) {
          await delay(wait)
        }
      }
    } catch (error) {
      if (sent > 0) ctx.manager.markMessageSent(sessionID)
      ctx.logger.error(`${label} 发送${wording.noun}失败，已发送 ${sent}/${messages.length}`, error)
      // 已经发出部分消息时不要允许整条重试，否则会重复发送。
      return text(`error: ${wording.noun}只发送了 ${sent}/${messages.length} ${wording.unit}`, {
        retryable: sent === 0,
      })
    }
    ctx.manager.markMessageSent(sessionID)
    if (batch.chars !== undefined) {
      const nodes = messages.reduce(
        (sum, message) => sum + (message.kind === "forward" ? message.nodes.length : 0),
        0,
      )
      ctx.logger.info(
        nodes > 0
          ? `${label} 已发送 ${batch.chars} 字（合并转发 ${nodes} 个节点）`
          : `${label} 已发送 ${batch.chars} 字`,
        ctx.traceMeta(sessionID),
      )
      await ctx.traceSent(
        sessionID,
        target,
        nodes > 0
          ? { chars: batch.chars, mode: "forward", nodes }
          : { chars: batch.chars, mode: "plain", segments: sent },
      )
    }
    return text(batch.successText(sent))
  }

  return {
    send,
    sendForward,
    sendPoke,
    botIdentity,
    buildForwardNodes,
    isInlineData,
    checkInlineSize,
    sendOutgoing,
  }
}
