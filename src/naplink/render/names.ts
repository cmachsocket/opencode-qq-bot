import { targetKey } from "../../chat"
import { sanitizeSenderName } from "../../model-view"
import type { RenderContext } from "./types"

const USER_NAME_TTL_MS = 5 * 60 * 1000

/** 查询用户显示名：群聊优先群名片，私聊使用 QQ 昵称。 */
export async function resolveUserName(ctx: RenderContext, userId: string): Promise<string> {
  if (userId === "all") return "全体成员"
  const key = `${targetKey(ctx.target)}:${userId}`
  const cached = ctx.names?.get(key)
  if (cached && cached.expires > Date.now()) return cached.name
  try {
    const info = (
      ctx.target.kind === "group"
        ? await ctx.api.getGroupMemberInfo(ctx.target.id, userId)
        : await ctx.api.getStrangerInfo(userId)
    ) as { card?: string; nickname?: string } | undefined
    // 群名片由群友自由填写，净化后才允许进入提示词或系统提示。
    const name = sanitizeSenderName(info?.card?.trim() || info?.nickname?.trim() || "未知用户")
    ctx.names?.set(key, { name, expires: Date.now() + USER_NAME_TTL_MS })
    return name
  } catch (error) {
    ctx.logger.warn(`获取用户信息失败 user_id=${userId}`, error)
    return "未知用户"
  }
}
