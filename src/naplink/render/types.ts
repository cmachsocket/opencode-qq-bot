import type { OneBotApi } from "@naplink/naplink"
import type { ChatTarget } from "../../chat"
import type { Logger } from "../../logger"
import type { MediaStore, PromptFile } from "../media"

export type { PromptFile } from "../media"

/** 合并转发的解析上限，避免撑爆上下文。 */
export const MAX_FORWARD_DEPTH = 3
export const MAX_FORWARD_NODES = 50
export const MAX_FORWARD_CHARS = 4000
/** 整棵转发树最多解析的节点数，避免嵌套转发把 API 调用放大。 */
export const MAX_FORWARD_TOTAL_NODES = 100
/** 整棵转发树最多保留的字符数。 */
export const MAX_FORWARD_TOTAL_CHARS = 8000
/** 单轮提示里最多引用的图片数量，超出的图片只保留占位文本。 */
export const MAX_PROMPT_IMAGES = 8
/** 单轮提示里引用图片的原始字节总量上限，超出的图片只保留占位文本。 */
export const MAX_PROMPT_IMAGE_BYTES = 32 * 1024 * 1024
/** 单轮提示里最多附带（内联以外的）文件数量，超出的文件只保留占位文本。 */
export const MAX_PROMPT_FILES = 4
/** 单轮提示里附带文件的原始字节总量上限。 */
export const MAX_PROMPT_FILE_BYTES = 32 * 1024 * 1024
/** 单轮提示里内联文本文件的总字符数上限，超出的部分截断。 */
export const MAX_INLINE_FILE_CHARS = 8000
/**
 * 单条消息（以及合并转发节点内）最多处理多少个消息段。
 *
 * 段数没有上限时，一条消息就能塞进几十个文件段，把下载与提示词体积一起放大。
 */
export const MAX_MESSAGE_SEGMENTS = 20

export interface RenderedMessage {
  /** 纯文本版本，用于会话历史与提示词。 */
  text: string
  /** 图片与文件附件，交给 OpenCode 作为多模态输入。 */
  files: PromptFile[]
  /** 这条消息回复的是机器人自己。 */
  replyToSelf?: boolean
}

export interface RenderContext {
  api: OneBotApi
  target: ChatTarget
  logger: Logger
  /** 受控临时图片存储。 */
  media: MediaStore
  /** 机器人自己的 QQ 号，用来判断回复的是不是自己。 */
  selfId?: string
  /** 用户显示名缓存，避免每条消息都请求一次 API。 */
  names?: Map<string, { name: string; expires: number }>
}
