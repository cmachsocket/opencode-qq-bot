/**
 * 入站消息与通知的分发。
 *
 * 这一层只管"消息进来之后怎么办"：认领聊天、去重、判唤醒、交给模型。
 * 认领聊天在前面：聊天不归本实例管就不往下走。
 */

import type { MessageEvent, NoticeEvent } from "@naplink/naplink"
import { Mutex } from "async-mutex"
import { isTargetAllowed } from "../access"
import { targetKey, targetLabel } from "../chat"
import { isSelfSpeaker } from "../diary/collector"
import { describeNotice, noticeMatches, noticeTarget } from "../events/notice"
import type { NoticeStore } from "../events/store"
import type { QQClient } from "../naplink/client"
import { resolveUserName } from "../naplink/render"
import type { Tracer } from "../trace"
import { adoptPendingHandover } from "./chat-claim"
import type { ChatOwnership, ChatRole } from "./chat-ownership"
import {
  collectDiaryLine,
  eventTarget,
  handleInboundMessage,
  type InboundDeps,
} from "./inbound"

export { eventTarget, messageText } from "./inbound"

export interface MessageRouterDeps extends InboundDeps {
  ownership: ChatOwnership
  /** 本实例是专用实例还是兜底实例。 */
  chatRole: ChatRole
  client: QQClient
  tracer: Tracer | undefined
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
  const { config, logger, manager, ownership, chatRole, client, tracer } = deps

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
      collectDiaryLine(deps, event, target, selfId)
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
        handleInboundMessage(deps, event, target, selfId, traceId),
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
