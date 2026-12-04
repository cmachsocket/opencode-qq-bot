/**
 * 入站消息的处理。
 *
 * 判准入、判管理命令、判忽略前缀与唤醒策略，通过后把消息交给模型；
 * 日记素材在这里顺手采集，落盘是异步的，不挡消息处理。
 */

import type { Plugin } from "@opencode/plugin"
import type { GroupMessageEvent, MessageEvent } from "@naplink/naplink"
import { isTargetAllowed } from "../access"
import { targetKey, targetLabel, type ChatTarget } from "../chat"
import { handleCommand, isCommandChat, type CommandDefinition } from "../commands"
import type { QQBotConfig } from "../config"
import { isSelfSpeaker, type DiaryCollector } from "../diary/collector"
import { diaryEnabled } from "../diary/scope"
import type { RecentImages } from "../emoji/collection"
import type { Logger } from "../logger"
import { formatModelMessage } from "../model-view"
import {
  describeMentions,
  extractDiaryText,
  renderMessage,
  resolveUserName,
  shouldProcess,
  type RenderContext,
} from "../naplink/render"
import { chatMuted, ignoredByPrefix, wakeDecision, type ChatOverrides } from "../overrides"
import type { SessionManager } from "../session/manager"
import { roleOf, type ToolPolicy } from "../tools/policy"

const isGroupEvent = (event: MessageEvent): event is GroupMessageEvent =>
  event.message_type === "group"

/** 只取消息里的文本段，用于识别管理命令。 */
export function messageText(event: MessageEvent): string {
  return (event.message ?? [])
    .filter((segment) => segment.type === "text")
    .map((segment) => String((segment.data as { text?: unknown }).text ?? ""))
    .join(" ")
}

/** 把入站事件落到它所属的聊天。 */
export function eventTarget(event: MessageEvent): ChatTarget {
  return isGroupEvent(event)
    ? { kind: "group", id: event.group_id }
    : { kind: "private", id: event.user_id }
}

/** 处理一条入站消息需要的运行时部件。 */
export interface InboundDeps {
  ctx: Plugin.Context
  config: QQBotConfig
  logger: Logger
  overrides: ChatOverrides
  manager: SessionManager
  policy: ToolPolicy
  /** 命令结果的回发通道。 */
  replyTo: (target: ChatTarget, content: string) => Promise<void>
  /** 渲染上下文：上游 API、媒体存储与昵称缓存都在这里绑定。 */
  renderContext: (target: ChatTarget, selfId?: string) => RenderContext
  recentImages: RecentImages
  diaryCollector: DiaryCollector
  commands: readonly CommandDefinition[]
}

/**
 * 把一条入站消息交给模型。
 *
 * 准入、命令、忽略前缀、唤醒策略都在这里判；判完还没被处理掉的才进模型。
 */
export async function handleInboundMessage(
  deps: InboundDeps,
  event: MessageEvent,
  target: ChatTarget,
  selfId: string,
  traceId?: string,
): Promise<void> {
  const {
    config,
    logger,
    overrides,
    manager,
    policy,
    ctx,
    commands,
    replyTo,
    renderContext,
    recentImages,
  } = deps
  try {
    if (!isTargetAllowed(config.access, target, config.ownerQQ)) return
    const override = await overrides.for(target)
    // wake=none 的群完全不理：不投递，也不回复。
    if (chatMuted(override, target)) return
    // 管理命令只在 owner / 管理员自己的私聊里生效；群聊、别人的私聊、未知命令都交给模型。
    if (isCommandChat(config, target, String(event.user_id))) {
      const handled = await handleCommand(
        messageText(event),
        {
          config,
          manager,
          policy: policy,
          overrides,
          target,
          send: replyTo,
          toolNames: async () => (await ctx.tool.list()).map((tool) => tool.id),
        },
        commands,
      )
      if (handled) return
    }
    // 命中忽略前缀的消息整条丢掉：不进上下文，也不回复。
    // 管理命令在前面已经处理过，命令不受忽略前缀影响。
    if (ignoredByPrefix(override, messageText(event), config.wake)) {
      logger.debug(`${targetLabel(target)} 消息命中忽略前缀，已忽略`, {
        user: String(event.user_id),
      })
      return
    }
    if (!shouldProcess(event.message, selfId)) return

    const renderCtx = renderContext(target, selfId)
    const rendered = await renderMessage(renderCtx, event)
    if (!rendered.text.trim()) return
    // 记下这张消息里的图片：收藏表情时从中挑最近收到的那张动图。
    await recentImages.record(target, rendered.files, String(event.message_id))

    const senderRole = roleOf(config, String(event.user_id))
    const userName = await resolveUserName(renderCtx, String(event.user_id))
    // 私聊消息默认都是对机器人说的；群里按会话覆盖与全局唤醒策略决定什么时候必须回复。
    const mentions = describeMentions(event.message, selfId)
    const decision = wakeDecision(
      override,
      target,
      {
        mentioned: mentions.mentioned,
        atAll: mentions.atAll,
        atOthersFirst: mentions.atOthersFirst,
        replyToSelf: rendered.replyToSelf === true,
        text: messageText(event),
      },
      config.wake,
    )

    logger.info(`${targetLabel(target)} 消息交给模型`, {
      user: String(event.user_id),
      role: senderRole,
      required: decision.required,
      ...(decision.reason ? { reason: decision.reason } : {}),
    })
    await manager.enqueue(target, {
      text: formatModelMessage(
        {
          sender: userName,
          userId: String(event.user_id),
          text: rendered.text,
          time: event.time,
          role: senderRole,
        },
        config.timezone,
      ),
      files: rendered.files,
      atMe: decision.required,
      ...(decision.reason ? { wake: decision.reason } : {}),
      ...(decision.suppress ? { suppress: true } : {}),
      ...(traceId ? { traceId } : {}),
      role: senderRole,
      senderId: String(event.user_id),
      source: { id: String(event.message_id), time: event.time },
    })
  } catch (error) {
    logger.error(`处理 ${targetLabel(target)} 消息失败`, error)
  }
}

/**
 * 采集一条入站消息的日记素材。
 *
 * 落盘是异步的，不挡消息处理：写失败只记日志，不影响聊天。
 */
export function collectDiaryLine(
  deps: InboundDeps,
  event: MessageEvent,
  target: ChatTarget,
  selfId: string,
): void {
  const { config, logger, overrides, renderContext, diaryCollector } = deps
  if (!config.diary.enabled) return
  const content = extractDiaryText(event.message)
  if (!content) return
  const userId = String(event.user_id)
  void (async () => {
    // 只有会话覆盖里开了日记的聊天才采集素材。
    if (!diaryEnabled(await overrides.for(target))) return
    let name = ""
    try {
      name = await resolveUserName(renderContext(target, selfId), userId)
    } catch {
      // 取不到显示名就退回 QQ 号。
    }
    await diaryCollector.append(targetKey(target), {
      id: String(event.message_id),
      time: event.time,
      userId,
      name: name || userId,
      text: content,
      self: isSelfSpeaker(userId, selfId),
      backfilled: false,
    })
  })().catch((error: unknown) => logger.error("采集日记素材失败", error))
}
