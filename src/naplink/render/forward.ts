import type { MessageSegment } from "@naplink/naplink"
import { sanitizeUntrustedText, type StructureTagGuard } from "../../model-view"
import { renderFace } from "../../emoji/faces"
import { sanitizeSenderName } from "../../model-view"
import { truncateCodePoints, type PromptFile } from "../media"
import { createPromptBudget, type PromptBudget } from "./budget"
import { renderDocument, renderImage } from "./parts"
import { segments, type Segment } from "./segments"
import {
  MAX_FORWARD_CHARS,
  MAX_FORWARD_DEPTH,
  MAX_FORWARD_NODES,
  MAX_FORWARD_TOTAL_CHARS,
  MAX_FORWARD_TOTAL_NODES,
  MAX_MESSAGE_SEGMENTS,
  type RenderContext,
} from "./types"

export interface ForwardContent {
  text: string
  files: PromptFile[]
}

export interface ForwardBudget {
  nodes: number
  chars: number
}

export function createForwardBudget(): ForwardBudget {
  return { nodes: MAX_FORWARD_TOTAL_NODES, chars: MAX_FORWARD_TOTAL_CHARS }
}

/**
 * 只产出文字、不涉及媒体与上游的消息段描述。
 *
 * 转发内容与普通消息共用，保证两边对同一种段落的措辞一致。
 *
 * @returns 段落文本；需要特殊处理（@、图片、语音、文件、引用、转发）时返回 `undefined`。
 */
export function describeSegment(segment: Segment): string | undefined {
  switch (segment.type) {
    case "text":
      return sanitizeUntrustedText(segment.data.text)
    case "video":
      return "[视频]"
    case "audio":
      return "[音频]"
    case "face":
      return renderFace(segment.data.id)
    case "json":
      return "[卡片消息]"
    case "xml":
      return "[XML消息]"
    case "markdown":
      return "[Markdown消息]"
    default:
      return undefined
  }
}

export async function renderForwardSegments(
  ctx: RenderContext,
  message: readonly MessageSegment[],
  depth: number,
  budget: PromptBudget,
  forwardBudget: ForwardBudget,
  guard: StructureTagGuard,
): Promise<ForwardContent> {
  const parts: string[] = []
  const files: PromptFile[] = []
  const all = segments(message)
  for (const segment of all.slice(0, MAX_MESSAGE_SEGMENTS)) {
    try {
      const described = describeSegment(segment)
      if (described !== undefined) {
        parts.push(described)
        continue
      }
      switch (segment.type) {
        case "at":
          parts.push(`@${segment.data.qq} `)
          break
        case "image": {
          const image = await renderImage(ctx, segment, budget)
          parts.push(image.text)
          if (image.file) files.push(image.file)
          break
        }
        case "file": {
          const document = await renderDocument(ctx, segment, budget, guard)
          parts.push(document.text)
          if (document.file) files.push(document.file)
          break
        }
        case "record":
          parts.push("[语音]")
          break
        case "reply":
          // 转发节点里的引用没有上下文，跳过
          break
        case "forward": {
          if (depth >= MAX_FORWARD_DEPTH) {
            parts.push("[嵌套合并转发]")
            break
          }
          const nested = await renderForward(
            ctx,
            segment.data.id,
            guard,
            depth + 1,
            budget,
            forwardBudget,
          )
          parts.push(nested.text)
          files.push(...nested.files)
          break
        }
        default:
          break
      }
    } catch (error) {
      ctx.logger.warn(`解析转发消息段失败 type=${segment.type}`, error)
      parts.push("[无法解析的消息]")
    }
  }
  if (all.length > MAX_MESSAGE_SEGMENTS) parts.push("[消息段过多，已截断]")
  return { text: parts.join("").trim(), files }
}

/**
 * 把合并转发解析成 ``<forward>`` 文本块，并附带其中的图片。
 *
 * 结构标签用占位符保护：整条消息拼好之后要整体净化，插件自己的标签要原样留下。
 */
export async function renderForward(
  ctx: RenderContext,
  id: string | undefined,
  guard: StructureTagGuard,
  depth = 0,
  budget: PromptBudget = createPromptBudget(),
  forwardBudget: ForwardBudget = createForwardBudget(),
): Promise<ForwardContent> {
  if (!id) return { text: "[合并转发]", files: [] }
  if (forwardBudget.nodes <= 0 || forwardBudget.chars <= 0) {
    return { text: "[合并转发（内容过多，已截断）]", files: [] }
  }
  let nodes: { name: string; segments: MessageSegment[] }[] = []
  try {
    const data = (await ctx.api.getForwardMessage(id)) as {
      messages?: {
        sender?: { user_id?: number; nickname?: string; card?: string }
        message?: unknown[]
      }[]
    }
    nodes = (data.messages ?? []).map((entry) => ({
      name: sanitizeSenderName(
        entry.sender?.card || entry.sender?.nickname || String(entry.sender?.user_id ?? "未知用户"),
      ),
      segments: (entry.message ?? []) as MessageSegment[],
    }))
  } catch (error) {
    ctx.logger.warn(`解析合并转发失败 id=${id}`, error)
    return { text: "[合并转发（获取失败）]", files: [] }
  }
  if (nodes.length === 0) return { text: "[合并转发]", files: [] }

  const body: string[] = []
  const files: PromptFile[] = []
  let consumed = 0
  for (const node of nodes) {
    if (consumed >= MAX_FORWARD_NODES || forwardBudget.nodes <= 0 || forwardBudget.chars <= 0) {
      break
    }
    forwardBudget.nodes -= 1
    consumed += 1
    const rendered = await renderForwardSegments(
      ctx,
      node.segments,
      depth,
      budget,
      forwardBudget,
      guard,
    )
    const line = `${node.name}：${rendered.text || "[空消息]"}`
    const limited = truncateCodePoints(line, Math.max(0, forwardBudget.chars))
    forwardBudget.chars -= Array.from(limited).length
    body.push(limited)
    files.push(...rendered.files)
  }
  if (consumed < nodes.length) {
    body.push(`...（还有 ${nodes.length - consumed} 条）`)
  }

  let rendered = body.join("\n")
  if (Array.from(rendered).length > MAX_FORWARD_CHARS) {
    rendered = `${truncateCodePoints(rendered, MAX_FORWARD_CHARS)}\n...（合并转发过长，已截断）`
  }
  return {
    text: `${guard.protect("<forward>")}\n${rendered}\n${guard.protect("</forward>")}`,
    files,
  }
}
