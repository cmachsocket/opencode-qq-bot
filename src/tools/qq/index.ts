import { QQ_TOOL_NAMES, TOOL_NAMESPACE } from "../names"
import { ToolContext, type ToolDeps } from "./context"
import { registerDiaryTools } from "./diary"
import { registerEmojiTools } from "./emoji"
import { registerQueryTools } from "./query"
import { registerSendTools } from "./send"
import { registerUserTools } from "./user"

export type { ToolDeps } from "./context"

/**
 * 注册 QQ 命名空间下的工具。
 *
 * 全部工具都是对 NapCat OneBot API 的透传，
 * 只暴露消息收发与只读查询，不提供封禁/踢人等破坏性操作。
 */
export async function registerTools(deps: ToolDeps): Promise<{ dispose(): Promise<void> }> {
  const ctx = new ToolContext(deps)
  const result = await deps.ctx.tool.transform((editor) => {
    editor.namespace({
      name: TOOL_NAMESPACE,
      description:
        "QQ 聊天工具：发送消息、图片、语音、合并转发，以及查询用户信息。仅在 QQ 群聊或私聊会话里可用，其他会话调用会返回错误。",
    })
    // 模型按这些名字调用工具；名字对不上时模型只会说「找不到工具」。
    deps.logger.info("已注册 QQ 工具", { tools: [...QQ_TOOL_NAMES] })

    // QQ 工具必须作为独立工具暴露。Code Mode 只给模型一个 execute，
    // 按聊天配置的 qq_* 规则永远命不中，普通成员会连发消息的能力都没有。

    registerSendTools(ctx, editor, {
      favorites: deps.favorites,
      favoriteIndex: deps.favoriteIndex,
      collection: deps.collection,
    })
    registerEmojiTools(ctx, editor, {
      favorites: deps.favorites,
      favoriteIndex: deps.favoriteIndex,
      collection: deps.collection,
      recentImages: deps.recentImages,
    })
    registerQueryTools(ctx, editor)
    // 日记工具依赖日记存储；没配存储时不注册，免得模型调到一个必然失败的工具。
    if (deps.diary) {
      registerDiaryTools(ctx, editor, { diary: deps.diary, overrides: deps.overrides })
    }
    registerUserTools(ctx, editor, { users: deps.users })
  })

  // 注册完成后与清单核对一次：新增工具忘了登记，模型就会看到不存在的名字。
  try {
    const expected = new Set<string>(QQ_TOOL_NAMES)
    const actual = (await deps.ctx.tool.list())
      .map((tool) => tool.id)
      .filter((id) => id.startsWith("qq_"))
    // 清单里一个 qq_ 工具都看不到，说明这次 transform 还没落到注册表上：这时候比不出结果。
    if (actual.length === 0) return result
    const missing = [...expected].filter((id) => !actual.includes(id))
    const extra = actual.filter((id) => !expected.has(id))
    if (missing.length > 0 || extra.length > 0) {
      deps.logger.warn("QQ 工具清单与实际注册不一致", { missing, extra })
    }
  } catch (error) {
    deps.logger.warn("QQ 工具清单校验失败", error)
  }

  return result
}
