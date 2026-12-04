/**
 * 收藏表情发送工具。
 */

import { CUSTOM_FACE_SUB_TYPE, formatFavoriteIds } from "../../../emoji/favorites"
import type { ToolContext, ToolEditor } from "../context"
import { type StickerInput } from "../inputs"
import { qqToolOptions, text, toNumberList } from "../result"
import type { SendDeps, SendHelpers } from "./types"

/**
 * 注册收藏表情发送工具。
 *
 * @param ctx 工具上下文。
 * @param editor 工具编辑器。
 * @param helpers 发送类工具共用的动作。
 * @param deps 收藏表情与本机收集的表情清单。
 */
export function registerStickerTool(
  ctx: ToolContext,
  editor: ToolEditor,
  helpers: SendHelpers,
  deps: SendDeps,
): void {
  const { sendOutgoing } = helpers

  editor.add({
    name: "send_sticker",
    description:
      "发送收藏表情（表情包）。id 是收藏表情编号列表，一条编号发一张；先用 qq_favorite_list 查看编号与标签的对应关系。",
    input: {
      type: "object",
      properties: {
        id: {
          type: "array",
          description: "收藏表情编号列表，一条编号发一张",
          items: { type: "number" },
        },
      },
      required: ["id"],
      additionalProperties: false,
    },
    options: qqToolOptions(),
    execute: async (raw, context) => {
      const input = (raw ?? {}) as StickerInput
      const prepared = await ctx.prepareSend(context.sessionID)
      if (prepared.error) return prepared.error
      const target = prepared.target
      const denied = ctx.checkReplyPermission(context.sessionID, target)
      if (denied) return text(denied)
      const ids = toNumberList(input.id)
      if (ids.length === 0) {
        return text("error: 缺少 id（收藏表情编号）")
      }
      const faces = await deps.favorites.list()
      const rows = await deps.favoriteIndex.sync(faces, await deps.collection.list())
      // 整批先校验：编号有一个对不上就整批不发。
      const mediaCheck = ctx.outboundFor(context.sessionID, target)
      const stickers: { id: number; tag: string; payload: unknown[] }[] = []
      for (const id of ids) {
        const row = rows.find((item) => item.id === id)
        if (!row) {
          return text(`error: 没有找到编号 ${id} 的收藏表情，可用编号：${formatFavoriteIds(rows)}`)
        }
        const url = typeof row.face.url === "string" ? row.face.url : undefined
        if (!url) return text(`error: 编号 ${id} 的收藏表情缺少可用地址`)
        ctx.guardOutbound(target, url)
        // 收藏表情的地址同样来自外部，要走和图片一致的路径与地址白名单。
        let plan
        try {
          plan = await mediaCheck.check(url)
        } catch (error) {
          return text(`error: ${error instanceof Error ? error.message : String(error)}`)
        }
        // QQ 收藏表情带 sub_type=1（KCUSTOM）；本机收集的表情不在 QQ 收藏里，按普通图片发。
        const data: { file: string; sub_type?: number } = { file: mediaCheck.materialize(plan) }
        if (!row.collected) data.sub_type = CUSTOM_FACE_SUB_TYPE
        stickers.push({ id, tag: row.tag || "未标注", payload: [{ type: "image", data }] })
      }
      return await sendOutgoing(context.sessionID, target, ctx.nextOperation(), {
        messages: stickers.map((sticker) => ({ kind: "segments", payload: sticker.payload })),
        wording: { noun: "收藏表情", unit: "个" },
        successText: (count) =>
          count === 1
            ? `你已成功发送收藏表情 ${stickers[0]?.id}「${stickers[0]?.tag}」，可以选择结束对话`
            : `你已成功发送 ${count} 个收藏表情，可以选择结束对话`,
      })
    },
  })
}
