/**
 * 媒体类发送工具：图片与语音。
 */

import type { ToolContext, ToolEditor } from "../context"
import { type MediaInput } from "../inputs"
import { qqToolOptions, sentImageText, sentRecordText, text, toStringList } from "../result"
import type { SendHelpers } from "./types"

/**
 * 注册图片发送工具。
 *
 * @param ctx 工具上下文。
 * @param editor 工具编辑器。
 * @param helpers 发送类工具共用的动作。
 */
export function registerImageTool(
  ctx: ToolContext,
  editor: ToolEditor,
  helpers: SendHelpers,
): void {
  const { checkInlineSize, isInlineData, sendOutgoing } = helpers

  editor.add({
    name: "send_image",
    description:
      "向当前 QQ 群聊或私聊发送图片。file 是图片来源列表（本地路径或 http(s) 地址），base64 是 base64 数据列表；两个列表合成一批图片，一条一个。本地路径：owner/admin 可取机器人工作目录、本聊天目录和配置放开的目录，普通成员只能取本聊天目录；http(s) 地址只允许公网地址。",
    input: {
      type: "object",
      properties: {
        file: {
          type: "array",
          description: "本地文件路径或图片 URL 列表，一条一个",
          items: { type: "string" },
        },
        base64: {
          type: "array",
          description: "base64 编码的图片数据列表，一条一个",
          items: { type: "string" },
        },
      },
      additionalProperties: false,
    },
    options: qqToolOptions(),
    execute: async (raw, context) => {
      const input = (raw ?? {}) as MediaInput
      const prepared = await ctx.prepareSend(context.sessionID)
      if (prepared.error) return prepared.error
      const target = prepared.target
      const denied = ctx.checkReplyPermission(context.sessionID, target)
      if (denied) return text(denied)
      const sources = [
        ...toStringList(input.file),
        ...toStringList(input.base64).map((value) =>
          isInlineData(value) ? value : `base64://${value}`,
        ),
      ]
      if (sources.length === 0) return text("error: 缺少 file 或 base64")
      // 整批先校验：一条不过关就整批不发。
      const mediaCheck = ctx.outboundFor(context.sessionID, target)
      const payloads: unknown[][] = []
      for (const source of sources) {
        const tooLarge = checkInlineSize(source, "图片")
        if (tooLarge) return text(tooLarge)
        if (!isInlineData(source)) ctx.guardOutbound(target, source)
        // 路径白名单在这里就判定：不过就不占发送额度。内联数据不涉及路径与网络。
        const plan = isInlineData(source) ? undefined : await mediaCheck.check(source)
        const media = plan ? mediaCheck.materialize(plan) : source
        payloads.push([{ type: "image", data: { file: media } }])
      }
      return await sendOutgoing(context.sessionID, target, ctx.nextOperation(), {
        messages: payloads.map((payload) => ({ kind: "segments", payload })),
        wording: { noun: "图片", unit: "张" },
        successText: sentImageText,
      })
    },
  })
}

/**
 * 注册语音发送工具。
 *
 * @param ctx 工具上下文。
 * @param editor 工具编辑器。
 * @param helpers 发送类工具共用的动作。
 */
export function registerRecordTool(
  ctx: ToolContext,
  editor: ToolEditor,
  helpers: SendHelpers,
): void {
  const { checkInlineSize, isInlineData, sendOutgoing } = helpers

  editor.add({
    name: "send_record",
    description:
      "向当前 QQ 群聊或私聊发送语音。file 是语音来源列表（本地路径、http(s) 音频地址或 base64:// 数据），一条一个。本地路径：owner/admin 可取机器人工作目录、本聊天目录和配置放开的目录，普通成员只能取本聊天目录；http(s) 地址只允许公网地址。",
    input: {
      type: "object",
      properties: {
        file: {
          type: "array",
          description: "本地文件路径、音频 URL 或 base64:// 数据列表，一条一个",
          items: { type: "string" },
        },
      },
      additionalProperties: false,
    },
    options: qqToolOptions(),
    execute: async (raw, context) => {
      const input = (raw ?? {}) as MediaInput
      const prepared = await ctx.prepareSend(context.sessionID)
      if (prepared.error) return prepared.error
      const target = prepared.target
      const denied = ctx.checkReplyPermission(context.sessionID, target)
      if (denied) return text(denied)
      const sources = toStringList(input.file)
      if (sources.length === 0) return text("error: 缺少 file")
      // 整批先校验：一条不过关就整批不发。
      const mediaCheck = ctx.outboundFor(context.sessionID, target)
      const payloads: unknown[][] = []
      for (const source of sources) {
        const tooLarge = checkInlineSize(source, "语音")
        if (tooLarge) return text(tooLarge)
        if (!isInlineData(source)) ctx.guardOutbound(target, source)
        const plan = isInlineData(source) ? undefined : await mediaCheck.check(source)
        const media = plan ? mediaCheck.materialize(plan) : source
        payloads.push([{ type: "record", data: { file: media } }])
      }
      return await sendOutgoing(context.sessionID, target, ctx.nextOperation(), {
        messages: payloads.map((payload) => ({ kind: "segments", payload })),
        wording: { noun: "语音", unit: "条" },
        successText: sentRecordText,
      })
    },
  })
}
