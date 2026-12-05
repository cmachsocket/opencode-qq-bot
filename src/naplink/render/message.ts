import type { MessageEvent, MessageSegment } from "@naplink/naplink"
import {
  neutralizeStructureTags,
  sanitizeSenderName,
  sanitizeUntrustedText,
  StructureTagGuard,
} from "../../model-view"
import type { PromptFile } from "../media"
import { createPromptBudget, type PromptBudget } from "./budget"
import {
  createForwardBudget,
  describeSegment,
  renderForward,
  renderForwardSegments,
} from "./forward"
import { resolveUserName } from "./names"
import { renderDocument, renderImage } from "./parts"
import { segments } from "./segments"
import {
  MAX_FORWARD_DEPTH,
  MAX_MESSAGE_SEGMENTS,
  type RenderContext,
  type RenderedMessage,
} from "./types"

async function fetchVoiceText(ctx: RenderContext, messageId: number | undefined): Promise<string> {
  if (messageId === undefined) return ""
  try {
    const result = await ctx.api.fetchPttText(messageId)
    return result?.text?.trim() ?? ""
  } catch (error) {
    // 转写失败只丢这一段的文本，整条消息照常渲染。
    ctx.logger.warn(`语音转文字失败 message_id=${messageId}`, error)
    return ""
  }
}

/**
 * 把引用或转发里的附件改成带序号的展示名，保留扩展名。
 *
 * 同一批附件混在一起时，模型靠名字区分来源。
 */
function renumberFile(file: PromptFile, prefix: string, index: number): PromptFile {
  const ext = file.ext ?? /\.([A-Za-z0-9]{1,10})$/u.exec(file.name)?.[1] ?? "bin"
  return { ...file, name: `${prefix}-${index}.${ext}` }
}

/**
 * 把一条 QQ 消息拆成 (纯文本, 附件)。
 *
 * 引用消息会展开成 ``<quote>`` 块，合并转发展开成 ``<forward>`` 块，
 * 图片既留占位文本又内联成附件，文本文件净化后内联，其余文件作为附件，
 * 语音先转写成文字。
 *
 * `budget` 可以和调用方共享，用于让一批消息共用同一份附件预算。
 */
export async function renderMessage(
  ctx: RenderContext,
  event: MessageEvent,
  budget: PromptBudget = createPromptBudget(),
): Promise<RenderedMessage> {
  const textBuffer: string[] = []
  const files: PromptFile[] = []
  const message = segments(event.message)
  const forwardBudget = createForwardBudget()
  const voiceCache = new Map<string, string>()
  // 插件自己生成的结构标签用占位符保护，整条消息净化完再还原。
  const guard = new StructureTagGuard()
  let fileIndex = 0

  const replySegments = message.filter((segment) => segment.type === "reply")
  let replyToSelf = false
  if (replySegments.length > 0) {
    const quoteLines = [guard.protect("<quote>")]
    for (const segment of replySegments) {
      if (!segment.data.id) continue
      try {
        const data = (await ctx.api.getMessage(segment.data.id)) as
          { sender?: { user_id?: number }; message?: MessageSegment[] } | undefined
        if (!data) continue
        const name = data.sender?.user_id
          ? sanitizeSenderName(await resolveUserName(ctx, String(data.sender.user_id)))
          : "未知用户"
        // 引用的是机器人自己：这条消息是在跟机器人说话。
        if (ctx.selfId && String(data.sender?.user_id ?? "") === ctx.selfId) replyToSelf = true
        const quoted = await renderForwardSegments(
          ctx,
          data.message ?? [],
          MAX_FORWARD_DEPTH,
          budget,
          forwardBudget,
          guard,
        )
        quoteLines.push(`${name}：${quoted.text || "[空消息]"}`)
        for (const file of quoted.files) {
          fileIndex += 1
          files.push(renumberFile(file, "qq-quote", fileIndex))
        }
      } catch (error) {
        ctx.logger.warn(`获取引用消息失败 id=${segment.data.id}`, error)
      }
    }
    quoteLines.push(guard.protect("</quote>"))
    textBuffer.push(`${quoteLines.join("\n")}\n`)
  }

  // 单条消息的段数有上限：段数无上限时，一条消息就能塞进几十个文件段。
  const capped = message.slice(0, MAX_MESSAGE_SEGMENTS)
  for (const segment of capped) {
    try {
      const described = describeSegment(segment)
      if (described !== undefined) {
        textBuffer.push(described)
        continue
      }
      switch (segment.type) {
        case "at":
          textBuffer.push(
            `@${sanitizeSenderName(await resolveUserName(ctx, String(segment.data.qq)))} `,
          )
          break
        case "image": {
          const image = await renderImage(ctx, segment, budget)
          textBuffer.push(`${image.text} `)
          if (image.file) {
            fileIndex += 1
            files.push(renumberFile(image.file, "qq-image", fileIndex))
          }
          break
        }
        case "file": {
          const document = await renderDocument(ctx, segment, budget, guard)
          textBuffer.push(document.text)
          if (document.file) files.push(document.file)
          break
        }
        case "record": {
          const rawId = (segment.data as { message_id?: number | string }).message_id
          const messageId =
            rawId === undefined
              ? event.message_id
              : Number.isFinite(Number(rawId))
                ? Number(rawId)
                : undefined
          const key = String(messageId ?? "unknown")
          let voiceText = voiceCache.get(key)
          if (voiceText === undefined) {
            voiceText = await fetchVoiceText(ctx, messageId)
            voiceCache.set(key, voiceText)
          }
          textBuffer.push(voiceText ? `[语音] ${sanitizeUntrustedText(voiceText)}` : "[语音]")
          break
        }
        case "reply":
          // 已在外层 quote 块处理过
          break
        case "forward": {
          const forward = await renderForward(ctx, segment.data.id, guard, 0, budget, forwardBudget)
          const prefix =
            textBuffer.length > 0 && !textBuffer[textBuffer.length - 1]?.endsWith("\n") ? "\n" : ""
          textBuffer.push(`${prefix}${forward.text}\n`)
          for (const file of forward.files) {
            fileIndex += 1
            files.push(renumberFile(file, "qq-forward", fileIndex))
          }
          break
        }
        default:
          ctx.logger.debug(`跳过未知消息段 type=${(segment as { type: string }).type}`)
          break
      }
    } catch (error) {
      ctx.logger.warn(`解析消息段失败 type=${segment.type}`, error)
      textBuffer.push("[无法解析的消息]")
    }
  }
  if (message.length > MAX_MESSAGE_SEGMENTS) textBuffer.push("[消息段过多，已截断]")

  // 整条消息拼好之后再整体净化：群友把结构标签拆成两段发过来，
  // 逐段净化匹配不到，只有整体净化才拦得住。
  const text = guard.restore(neutralizeStructureTags(textBuffer.join("")))
  return { text, files, ...(replyToSelf ? { replyToSelf: true } : {}) }
}
