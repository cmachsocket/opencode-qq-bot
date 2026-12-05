import type { MessageSegment } from "@naplink/naplink"
import { isCustomFaceImage } from "../../emoji/favorites"
import { sanitizeUntrustedText } from "../../model-view"

/** NapCat 的 forward 段不在 SDK 类型里，这里补进判别联合。 */
interface ForwardSegment {
  type: "forward"
  data: { id?: string }
}

export type Segment = MessageSegment | ForwardSegment

export function segments(message: readonly MessageSegment[]): readonly Segment[] {
  return message as readonly Segment[]
}

/** 图片段的占位文本；收藏表情保留 NapCat 给的 summary，普通图片用 `[图片]`。 */
export function imagePlaceholder(segment: MessageSegment): string {
  const data = segment.data as { summary?: string; sub_type?: unknown }
  if (!isCustomFaceImage(data)) return "[图片]"
  // summary 由表情主人撰写，属于不受信任文本，进提示词前先净化。
  const summary = typeof data.summary === "string" ? sanitizeUntrustedText(data.summary).trim() : ""
  return summary ? summary : "[收藏表情]"
}

/**
 * 渲染器能产出文本的段类型。
 *
 * 与 renderMessage / renderForwardSegments 的分支保持一致：门卫放行的类型必须能被渲染出来，
 * 否则消息会带着空文本进会话。
 */
const RENDERABLE_SEGMENT_TYPES: ReadonlySet<string> = new Set([
  "text",
  "at",
  "face",
  "reply",
  "image",
  "record",
  "audio",
  "video",
  "file",
  "json",
  "xml",
  "markdown",
  "forward",
])

/** 判断消息是否含有值得交给模型的内容。 */
export function shouldProcess(message: readonly MessageSegment[], userId?: string): boolean {
  if (userId && mentionsUser(message, userId)) return true
  return segments(message).some((segment) => {
    if (segment.type === "text") return segment.data.text.trim().length > 0
    return RENDERABLE_SEGMENT_TYPES.has(segment.type)
  })
}

/**
 * 轻量提取一条消息的文本。
 *
 * 日记素材用：只出占位文本，不下载图片、不转写语音，
 * 因此不需要任何 API 调用，可以在入站链路上同步跑完。
 */
export function extractDiaryText(message: readonly MessageSegment[]): string {
  const parts: string[] = []
  for (const segment of segments(message)) {
    switch (segment.type) {
      case "text": {
        const content = sanitizeUntrustedText(segment.data.text ?? "").trim()
        if (content) parts.push(content)
        break
      }
      case "at":
        parts.push(`@${String(segment.data.qq)}`)
        break
      case "face":
        parts.push("[表情]")
        break
      case "image":
        parts.push("[图片]")
        break
      case "record":
      case "audio":
        parts.push("[语音]")
        break
      case "video":
        parts.push("[视频]")
        break
      case "file":
        parts.push("[文件]")
        break
      default:
        // 引用、转发与结构化段不进素材。
        break
    }
  }
  return parts.join(" ").trim()
}

/** 判断消息里是否 @ 了指定 QQ 号。 */
export function mentionsUser(
  message: readonly MessageSegment[],
  userId: string | undefined,
): boolean {
  if (!userId) return false
  return segments(message).some(
    (segment) => segment.type === "at" && String(segment.data.qq) === userId,
  )
}

/** 消息里的 @ 指向谁。 */
export interface MentionInfo {
  /** @ 了机器人自己。 */
  mentioned: boolean
  /** @ 了全体成员。 */
  atAll: boolean
  /** 第一个 @ 指向的是别人。 */
  atOthersFirst: boolean
}

/**
 * 看清消息里的 @ 指向谁。
 *
 * @全体成员 在 NapCat 里是 `qq = "all"`；第一个 @ 指向别人时，
 * 这条消息多半不是在跟机器人说话。
 */
export function describeMentions(
  message: readonly MessageSegment[],
  selfId: string | undefined,
): MentionInfo {
  let mentioned = false
  let atAll = false
  let atOthersFirst = false
  let seen = false
  for (const segment of segments(message)) {
    if (segment.type !== "at") continue
    const qq = String(segment.data.qq)
    if (!seen) {
      seen = true
      if (qq !== "all" && (!selfId || qq !== selfId)) atOthersFirst = true
    }
    if (qq === "all") atAll = true
    else if (selfId && qq === selfId) mentioned = true
  }
  return { mentioned, atAll, atOthersFirst }
}
