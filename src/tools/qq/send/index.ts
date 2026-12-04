/**
 * 发送类工具的注册入口。
 *
 * 文字、媒体、收藏表情、合并转发与撤回各占一个模块，
 * 共用的发送动作收在 helpers 里。
 */

import type { ToolContext, ToolEditor } from "../context"
import { registerFileTools } from "./file"
import { registerForwardTools } from "./forward"
import { createSendHelpers } from "./helpers"
import { registerImageTool, registerRecordTool } from "./media"
import { registerStickerTool } from "./sticker"
import { registerTextTools } from "./text"
import type { SendDeps } from "./types"

export type { SendDeps } from "./types"

/**
 * 注册发送类工具：文字、媒体、合并转发与撤回。
 *
 * @param ctx 工具上下文。
 * @param editor 工具编辑器。
 * @param deps 发送类工具用到的额外依赖。
 */
export function registerSendTools(ctx: ToolContext, editor: ToolEditor, deps: SendDeps): void {
  const helpers = createSendHelpers(ctx)
  registerTextTools(ctx, editor, helpers)
  registerImageTool(ctx, editor, helpers)
  registerStickerTool(ctx, editor, helpers, deps)
  registerRecordTool(ctx, editor, helpers)
  registerForwardTools(ctx, editor, helpers)
  registerFileTools(ctx, editor, helpers)
}
