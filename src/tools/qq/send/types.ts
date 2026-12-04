/**
 * 发送类工具共用的类型与限额。
 */

import type { ChatTarget } from "../../../chat"
import type { CollectionStore } from "../../../emoji/collection"
import type { FavoriteIndex } from "../../../emoji/favorite-index"
import type { FavoriteStore } from "../../../emoji/favorites"
import type { ToolResult } from "../result"

/** 合并转发里的一个节点：发送者固定为机器人自己，正文是纯文本。 */
export interface ForwardNode {
  user_id: number
  nickname: string
  content: { type: "text"; data: { text: string } }[]
}

/** 一条待发消息：纯文本、媒体段，或要合并转发出去的节点。 */
export type Outgoing =
  | { kind: "text"; text: string }
  | { kind: "segments"; payload: unknown[] }
  | { kind: "forward"; nodes: ForwardNode[] }

/** 一批发送的文案口径：名目与量词。 */
export interface SendWording {
  /** 名目，如「消息」「图片」。 */
  noun: string
  /** 量词，如「条」「张」。 */
  unit: string
}

/** 一批发送的参数。 */
export interface BatchSend {
  /** 这批消息的出站形式，按发送顺序排列。 */
  messages: Outgoing[]
  /** 名目与量词，用于报错文案。 */
  wording: SendWording
  /** 成功文案；参数是实际发出的条数。 */
  successText: (count: number) => string
  /** 记进追踪的字数；媒体类工具没有字数，不传就不记。 */
  chars?: number
}

/** 合并转发里单个节点的字数上限，留出余量避免被 NapCat 截断。 */
export const FORWARD_NODE_CHARS = 3000

/** 内联数据解码后的大小上限：5MB。 */
export const MAX_INLINE_BYTES = 5 * 1024 * 1024

/** base64 每 4 个字符解出 3 字节，字符上限按这个比例算。 */
export const MAX_INLINE_CHARS = Math.ceil((MAX_INLINE_BYTES * 4) / 3)

/** 发送类工具用到的额外依赖。 */
export interface SendDeps {
  /** 收藏表情读写，供 qq_send_sticker 使用。 */
  favorites: FavoriteStore
  /** 收藏表情编号索引，供 qq_send_sticker 使用。 */
  favoriteIndex: FavoriteIndex
  /** 本机收集的表情清单。 */
  collection: CollectionStore
}

/** 发送类工具共用的动作。 */
export interface SendHelpers {
  /** 发一条纯文本或媒体段。 */
  send: (target: ChatTarget, payload: string | unknown[]) => Promise<unknown>
  /** 发一条合并转发。 */
  sendForward: (target: ChatTarget, nodes: unknown[]) => Promise<unknown>
  /** 戳一下某个用户。 */
  sendPoke: (target: ChatTarget, userId: string | number) => Promise<unknown>
  /** 机器人在合并转发里的身份。 */
  botIdentity: () => Promise<{ userId: number; nickname: string }>
  /** 把一段正文拆成合并转发的节点。 */
  buildForwardNodes: (plain: string) => Promise<ForwardNode[]>
  /** 载荷是不是内联的 base64 数据。 */
  isInlineData: (value: string) => boolean
  /** 内联数据的大小检查；超限返回错误文案。 */
  checkInlineSize: (value: string, kind: string) => string | undefined
  /** 按顺序发一批消息。 */
  sendOutgoing: (
    sessionID: string,
    target: ChatTarget,
    operation: string,
    batch: BatchSend,
  ) => Promise<ToolResult>
}
