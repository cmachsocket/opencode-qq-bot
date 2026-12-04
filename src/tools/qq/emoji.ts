import {
  checkDescription,
  type CollectionStore,
  DESCRIPTION_RULES,
  MAX_DESCRIPTION_LENGTH,
  type RecentImages,
} from "../../emoji/collection"
import type { FavoriteIndex } from "../../emoji/favorite-index"
import { type FavoriteStore, formatFavoriteList } from "../../emoji/favorites"
import { type ToolContext, type ToolEditor } from "./context"
import { qqToolOptions, text } from "./result"
import { type CollectStickerInput } from "./inputs"

/** 表情类工具用到的额外依赖。 */
export interface EmojiDeps {
  /** 收藏表情读写。 */
  favorites: FavoriteStore
  /** 收藏表情编号索引。 */
  favoriteIndex: FavoriteIndex
  /** 本机收集的表情清单。 */
  collection: CollectionStore
  /** 各聊天最近收到的图片，供 qq_collect_sticker 找素材。 */
  recentImages: RecentImages
}

/**
 * 注册表情类工具：收藏列表与收藏一张表情。
 */
export function registerEmojiTools(ctx: ToolContext, editor: ToolEditor, deps: EmojiDeps): void {
  editor.add({
    name: "favorite_list",
    description:
      "列出收藏表情（表情包）的编号与标签，编号用于 qq_send_sticker 发送。本机收集的表情也在列表里，标注为「本机收藏」。",
    input: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    options: qqToolOptions(),
    execute: async (_raw, context) => {
      const prepared = ctx.prepareQuery(context.sessionID)
      if (prepared.error) return prepared.error
      const faces = await deps.favorites.list()
      const rows = await deps.favoriteIndex.sync(faces, await deps.collection.list())
      return text(formatFavoriteList(rows))
    },
  })

  editor.add({
    name: "collect_sticker",
    description: [
      "收藏当前聊天里最近收到的一张动画表情（GIF 动图），收进收藏夹；",
      "收藏后用 qq_send_sticker 按编号把它发回聊天。",
      `description 必填：给这个表情起一个中文名字。${DESCRIPTION_RULES}`,
    ].join(""),
    input: {
      type: "object",
      properties: {
        description: {
          type: "string",
          description: `收藏描述：中文名字，最多 ${MAX_DESCRIPTION_LENGTH} 个字，只用文字和数字，不要标点、空格、引号、解释（必填）`,
        },
      },
      required: ["description"],
      additionalProperties: false,
    },
    options: qqToolOptions(),
    execute: async (raw, context) => {
      const input = (raw ?? {}) as CollectStickerInput
      const prepared = ctx.prepareQuery(context.sessionID)
      if (prepared.error) return prepared.error
      const target = prepared.target
      const checked = checkDescription(input.description)
      if (!checked.ok) return text(`error: ${checked.reason}。${DESCRIPTION_RULES}`)
      const image = deps.recentImages.latest(target, { animated: true })
      if (!image) {
        return text("error: 这个聊天最近没有收到动画表情（GIF 动图），无法收藏")
      }
      let sticker
      try {
        sticker = await deps.collection.add(image.file, checked.value)
      } catch (error) {
        ctx.logger.warn("收藏表情失败", error)
        return text(`error: 收藏失败：${error instanceof Error ? error.message : String(error)}`)
      }
      const faces = await deps.favorites.list()
      const rows = await deps.favoriteIndex.sync(faces, await deps.collection.list())
      // 同一张图本来就在 QQ 收藏里时，编号归那条收藏表情。
      const row = rows.find((item) => {
        const md5 = item.collected?.md5 ?? String(item.face.md5 ?? "").toLowerCase()
        return md5 === sticker.md5
      })
      const age = Math.max(0, Math.round((Date.now() - image.at) / 1000))
      return text(
        `已收藏「${sticker.description}」，编号 ${row?.id ?? "未知"}（来自 ${age} 秒前收到的动图），之后用 qq_send_sticker 按编号发送。`,
      )
    },
  })
}
