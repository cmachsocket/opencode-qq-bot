/**
 * 入站消息与通知的分发。
 *
 * 这一层只管"消息进来之后怎么办"：认领聊天、去重、判唤醒、交给模型。
 * 认领聊天在前面：聊天不归本实例管就不往下走。
 */

import type { Plugin } from "@opencode/plugin"
import type { GroupMessageEvent, MessageEvent, NoticeEvent } from "@naplink/naplink"
import { Mutex } from "async-mutex"
import { isTargetAllowed } from "../access"
import { targetKey, targetLabel, type ChatTarget } from "../chat"
import { handleCommand, isCommandChat, type CommandDefinition } from "../commands"
import type { QQBotConfig } from "../config"
import { isSelfSpeaker, type DiaryCollector } from "../diary/collector"
import { diaryEnabled } from "../diary/scope"
import type { RecentImages } from "../emoji/collection"
import { describeNotice, noticeMatches, noticeTarget } from "../events/notice"
import type { NoticeStore } from "../events/store"
import type { Logger } from "../logger"
import { formatModelMessage } from "../model-view"
import type { QQClient } from "../naplink/client"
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
import type { Tracer } from "../trace"
import { adoptPendingHandover } from "./chat-claim"
import type { ChatOwnership, ChatRole } from "./chat-ownership"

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

export interface MessageRouterDeps {
  ctx: Plugin.Context
  config: QQBotConfig
  logger: Logger
  overrides: ChatOverrides
  manager: SessionManager
  policy: ToolPolicy
  ownership: ChatOwnership
  /** 本实例是专用实例还是兜底实例。 */
  chatRole: ChatRole
  client: QQClient
  tracer: Tracer | undefined
  diaryCollector: DiaryCollector
  commands: readonly CommandDefinition[]
  /** 命令结果的回发通道。 */
  replyTo: (target: ChatTarget, content: string) => Promise<void>
  /** 渲染上下文：上游 API、媒体存储与昵称缓存都在这里绑定。 */
  renderContext: (target: ChatTarget, selfId?: string) => RenderContext
  recentImages: RecentImages
  noticeStore: NoticeStore
}

export interface MessageRouter {
  /** 处理一条入站消息。 */
  scheduleMessage(event: MessageEvent): void
  /** 处理一条通知。 */
  scheduleNotice(event: NoticeEvent): void
  /** 订阅事件并连上 NapCat。 */
  startConsuming(): Promise<void>
}

/**
 * 创建消息分发器。
 *
 * @param deps 分发所需的依赖。
 */
export function createMessageRouter(deps: MessageRouterDeps): MessageRouter {
  const { config, logger, overrides, manager, ownership, chatRole, client, tracer } = deps

  const handleMessage = async (
    event: MessageEvent,
    target: ChatTarget,
    selfId: string,
    traceId?: string,
  ): Promise<void> => {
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
            policy: deps.policy,
            overrides,
            target,
            send: deps.replyTo,
            toolNames: async () => (await deps.ctx.tool.list()).map((tool) => tool.id),
          },
          deps.commands,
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

      const renderCtx = deps.renderContext(target, selfId)
      const rendered = await renderMessage(renderCtx, event)
      if (!rendered.text.trim()) return
      // 记下这张消息里的图片：收藏表情时从中挑最近收到的那张动图。
      await deps.recentImages.record(target, rendered.files, String(event.message_id))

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

  // 同一会话内串行处理，避免图片下载、成员查询等异步操作打乱消息顺序。
  const processing = new Map<string, Mutex>()
  const processingMutex = (key: string): Mutex => {
    let mutex = processing.get(key)
    if (!mutex) {
      mutex = new Mutex()
      processing.set(key, mutex)
    }
    return mutex
  }

  /**
   * 采集一条入站消息的日记素材。
   *
   * 落盘是异步的，不挡消息处理：写失败只记日志，不影响聊天。
   */
  const collectDiaryLine = (event: MessageEvent, target: ChatTarget, selfId: string): void => {
    if (!config.diary.enabled) return
    const content = extractDiaryText(event.message)
    if (!content) return
    const userId = String(event.user_id)
    void (async () => {
      // 只有会话覆盖里开了日记的聊天才采集素材。
      if (!diaryEnabled(await overrides.for(target))) return
      let name = ""
      try {
        name = await resolveUserName(deps.renderContext(target, selfId), userId)
      } catch {
        // 取不到显示名就退回 QQ 号。
      }
      await deps.diaryCollector.append(targetKey(target), {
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

  const scheduleMessage = (event: MessageEvent): void => {
    const target = eventTarget(event)
    if (!isTargetAllowed(config.access, target, config.ownerQQ)) return
    void (async () => {
      // 聊天归属：这个聊天归本实例才处理。
      // 通用实例可以兜底认领，但有专用实例正在接管时不动手。
      if (ownership.hasFreshIntent(target) && chatRole === "generic") {
        // 专用实例正在接管：先把聊天让出去，这一轮不处理。
        await ownership.yieldToIntent(target)
        logger.debug(`专用实例正在接管，忽略消息：${targetKey(target)}`)
        return
      }
      if (!ownership.owns(target)) {
        const claimed = await ownership.claim(target, chatRole)
        if (!claimed) {
          logger.debug(`聊天不属于本实例，忽略消息：${targetKey(target)}`)
          return
        }
        // 刚认领到：把上一个属主留下的在途状态接过来。
        await adoptPendingHandover(target, manager, logger)
      }
      const selfId = String(event.self_id ?? client.selfId ?? "")

      if (!manager.rememberIncoming(target, String(event.message_id))) {
        logger.debug(`忽略重复消息 ${event.message_id}`)
        return
      }
      manager.touch(target)
      // 日记素材：放在去重之后，重复投递的消息只会被记一次。
      collectDiaryLine(event, target, selfId)
      // 机器人自己说的话也要进素材，但不再交给模型处理。
      if (isSelfSpeaker(String(event.user_id), selfId)) return
      logger.info(`${targetLabel(target)} 收到 QQ 消息`, {
        user: String(event.user_id),
        message_id: String(event.message_id),
      })

      // 一条入站消息一个追踪 id，后面各个节点都挂在它下面。
      const traceId = tracer?.startTrace()
      if (traceId) {
        void tracer?.record(
          "event_received",
          traceId,
          { message_id: String(event.message_id), user_id: String(event.user_id) },
          targetKey(target),
        )
      }

      // 同一个聊天一次只处理一条：上一轮还在跑的时候，后面的消息先排队。
      await processingMutex(targetKey(target)).runExclusive(() =>
        handleMessage(event, target, selfId, traceId),
      )
    })().catch((error: unknown) => logger.error(`处理 ${targetLabel(target)} 消息失败`, error))
  }

  /**
   * 处理通知类事件。
   *
   * 通知只记日志并缓存起来，不自己触发一轮；下一轮该聊天的上下文里会带上摘要。
   */
  const scheduleNotice = (event: NoticeEvent): void => {
    if (!noticeMatches(event, config.events.notices)) return
    const target = noticeTarget(event)
    if (!target || !isTargetAllowed(config.access, target, config.ownerQQ)) return
    // 通知只归聊天属主处理：别的实例收到同一份通知时忽略。
    if (!ownership.owns(target)) return
    void (async () => {
      try {
        const text = await describeNotice(event, {
          nameOf: async (userId) =>
            await resolveUserName(deps.renderContext(target), String(userId)),
        })
        if (!text) return
        logger.info(`${targetLabel(target)} 收到通知：${text}`)
        if (config.events.inject) deps.noticeStore.push(target, text)
      } catch (error) {
        logger.error(`处理 ${targetLabel(target)} 通知失败`, error)
      }
    })()
  }

  let subscribed = false
  const startConsuming = async (): Promise<void> => {
    // 先注册监听再连接：NapCat 连接期间推送的消息也会被收到。
    if (!subscribed) {
      subscribed = true
      // 订阅类别是热配置：监听只注册一次，收到事件时再按当前配置决定要不要处理，
      // 这样改配置之后不用重连就能生效。
      client.onGroupMessage((event) => {
        if (!config.events.subscribe.includes("message")) return
        scheduleMessage(event)
      })
      client.onPrivateMessage((event) => {
        if (!config.events.subscribe.includes("message")) return
        scheduleMessage(event)
      })
      client.onNotice((event) => {
        if (!config.events.subscribe.includes("notice")) return
        scheduleNotice(event)
      })
    }
    await client.connectSafe()
  }

  return { scheduleMessage, scheduleNotice, startConsuming }
}
