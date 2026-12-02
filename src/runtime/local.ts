/**
 * 按 location 注册的本地服务。
 *
 * OpenCode 会为每个用到的目录各加载一次插件，工具与钩子按 location 隔离：
 * 目录里的会话只能用这一侧注册的工具。NapCat 连接只有一条：
 * 拿到机器级锁的实例搭好运行时并发布，其它 location 的实例在这里
 * 用那份运行时注册自己这一侧的工具与钩子。
 */

import type { Plugin } from "@opencode/plugin"
import { delay } from "../async"
import { parseTargetKey, targetKey, targetLabel } from "../chat"
import { Cleanup, CleanupOrder } from "../cleanup"
import type { CommandDefinition } from "../commands"
import type { QQBotConfig } from "../config"
import type { DiaryStore } from "../diary/store"
import type { DiarySummarizer } from "../diary/summary"
import type { CollectionStore, RecentImages } from "../emoji/collection"
import type { FavoriteIndex } from "../emoji/favorite-index"
import type { FavoriteStore } from "../emoji/favorites"
import type { EmojiLabeler } from "../emoji/label"
import type { NoticeStore } from "../events/store"
import type { Logger } from "../logger"
import type { QQClient } from "../naplink/client"
import { type ChatOverrides, type WakeReason } from "../overrides"
import type { SendRateLimiter } from "../rate-limit"
import type { SensitiveChecker } from "../sensitive"
import type { SessionManager } from "../session/manager"
import { currentTimeText } from "../session/prompt"
import type { SoulLibrary } from "../session/soul"
import { registerAskGuard } from "../tools/ask-guard"
import { registerSendGuard } from "../tools/send-guard"
import type { ToolPolicy } from "../tools/policy"
import { registerToolPolicy } from "../tools/policy-guard"
import { QQ_REQUEST_REPLY_TOOL, registerTools, TOOL_NAMESPACE } from "../tools/qq"
import type { Tracer } from "../trace"
import { registerTuiCommands } from "../tui-commands"
import type { UserInjector } from "../user/inject"
import type { UserStore } from "../user/store"
import type { ChatWorkspaces } from "../workspace"

/** 事件订阅断了以后，隔多久重连。 */
const RETRY_DELAY_MS = 1000

/** 必回原因对应给模型的一句话。 */
function wakeHint(reason: WakeReason | undefined): string {
  switch (reason) {
    case "private":
      return "这是一条私聊消息，必须回复。"
    case "all":
      return "这个群要求每条消息都回复，必须回复。"
    case "mention":
      return "你被 @ 了，必须回复。"
    case "prefix":
      return "这条消息命中了唤醒前缀，必须回复。"
    case "at_all":
      return "这条消息 @ 了全体成员，必须回复。"
    case "reply":
      return "这条消息回复了你，必须回复。"
    default:
      return "这条消息没有要求你回复，可以选择不回复。"
  }
}

/**
 * 进程内共享的运行时。
 *
 * 持有机器级锁的实例搭好它并发布：NapCat 连接、会话管理器、角色设定这些
 * 全机器只有一份，其它 location 的实例复用同一份。
 */
export interface QQBotRuntime {
  souls: SoulLibrary
  client: QQClient
  workspaces: ChatWorkspaces
  users: UserStore
  userInjector: UserInjector
  limiter: SendRateLimiter
  sensitive: SensitiveChecker
  noticeStore: NoticeStore
  policy: ToolPolicy
  overrides: ChatOverrides
  tracer: Tracer | undefined
  manager: SessionManager
  favorites: FavoriteStore
  favoriteIndex: FavoriteIndex
  collection: CollectionStore
  recentImages: RecentImages
  labeler: EmojiLabeler
  diaryStore: DiaryStore
  diarySummarizer: DiarySummarizer
  commands: readonly CommandDefinition[]
  /** 机器级锁还在不在：不在就不能发送。 */
  canSend: () => boolean
}

/**
 * 在当前 location 注册工具与钩子。
 *
 * 注册的是这一侧的工具表：目录里的会话因此能用 QQ 工具。
 * 返回注销函数：运行时换代时先撤掉这一份，再按新运行时注册一遍。
 */
export async function registerLocalServices(
  ctx: Plugin.Context,
  config: QQBotConfig,
  logger: Logger,
  runtime: QQBotRuntime,
): Promise<() => Promise<void>> {
  const {
    manager,
    client,
    policy,
    overrides,
    limiter,
    souls,
    labeler,
    diarySummarizer,
    userInjector,
    noticeStore,
    tracer,
    favorites,
    favoriteIndex,
    collection,
    recentImages,
    sensitive,
    workspaces,
    diaryStore,
    users,
    commands,
  } = runtime

  const cleanup = new Cleanup()

  const registration = await registerTools({
    ctx,
    config,
    logger,
    manager,
    client,
    favorites,
    favoriteIndex,
    collection,
    recentImages,
    limiter,
    sensitive,
    workspaces,
    diary: diaryStore,
    users,
    overrides,
    tracer,
    // 没有机器级锁就发不出去：那是别的实例的机器人。
    canSend: runtime.canSend,
  })
  cleanup.add("注销工具", () => registration.dispose(), CleanupOrder.tools)

  const tuiCommands = await registerTuiCommands({
    ctx,
    config,
    logger,
    manager,
    policy,
    overrides,
    client,
    limiter,
    commands,
  })
  cleanup.add("注销 TUI 命令", () => tuiCommands.dispose(), CleanupOrder.tui)

  // QQ 会话里禁止模型调用内置 question 工具，改用 qq_send_message 询问用户。
  const askGuard = await registerAskGuard({ ctx, logger, manager })
  // 禁止连续调用发送工具，避免同一条消息被重复发送。
  const sendGuard = await registerSendGuard({ ctx, logger, manager })
  // 按聊天与角色收窄工具：上下文里先删，执行前再挡一次。
  const toolPolicy = await registerToolPolicy({ ctx, logger, manager, policy, overrides })
  cleanup.add(
    "注销工具守卫",
    async () => {
      await askGuard.dispose()
      await sendGuard.dispose()
      await toolPolicy.dispose()
    },
    CleanupOrder.guards,
  )

  // 系统提示：角色设定、当前时间、本轮是否必须回复。
  const contextRegistration = await ctx.session.hook("context", async (event) => {
    const target = manager.targetForSession(event.sessionID)
    if (target === undefined) {
      // 表情标签会话不绑定 QQ 目标，拿不到按聊天的工具限制；
      // 它的输入是一张图片，工具一律摘掉，只让模型输出标签。
      if (await labeler.isLabelSession(event.sessionID)) {
        for (const name of Object.keys(event.tools)) delete event.tools[name]
        return
      }
      // 日记生成会话的输入是群友可控的聊天记录，同样不带任何工具；
      // 但它仍是一轮正常对话，先注入角色设定，日记才有人格。
      if (await diarySummarizer.isSummarySession(event.sessionID)) {
        // 人格取这个生成会话所属聊天上的覆盖，没有覆盖就用默认档。
        const chat = await diarySummarizer.chatForSession(event.sessionID)
        const scopeTarget = chat ? parseTargetKey(chat) : undefined
        const override = scopeTarget ? await overrides.for(scopeTarget) : undefined
        const soul = await souls.at(override?.soulPath, override?.soulName)
        // 只注入角色设定正文：`soul.prompt` 还带着「必须调用 qq_send_message」
        // 的 QQ 守则，而生成会话没有任何工具，带上会让模型无所适从。
        const persona = soul.text.trim()
        if (persona) event.system.push({ type: "text", text: persona })
        for (const name of Object.keys(event.tools)) delete event.tools[name]
      }
      return
    }
    // 角色设定可以按聊天覆盖：先看覆盖里写的 soulPath / soulName，没有就用默认档。
    const override = await overrides.for(target)
    const soul = await souls.at(override.soulPath, override.soulName)
    event.system.push({ type: "text", text: soul.prompt })
    event.system.push({
      type: "text",
      text: `当前时间：${currentTimeText(config.timezone)}`,
    })
    // 用户档案与画像：每个会话只在开头注入一次，之后模型自己按需用工具取。
    const userContext = await userInjector.injectOnce(event.sessionID, target)
    if (userContext) {
      event.system.push({ type: "text", text: userContext })
    }
    const active = manager.activeTurn(event.sessionID)
    const turn = active?.turn
    const role = active?.role ?? manager.currentRole(event.sessionID)
    logger.debug(`上下文钩子：会话 ${event.sessionID}`, {
      target: targetLabel(target),
      role,
      proactive: turn?.proactive === true,
      atMe: turn?.atMe,
      suppress: turn?.suppress,
      tools: Object.keys(event.tools).length,
      ...(turn?.traceId ? { trace_id: turn.traceId } : {}),
    })
    const destination = target.kind === "group" ? "群里" : "私聊里"
    // 模型开始处理这一轮：记一个追踪节点。
    if (turn?.traceId) {
      await tracer?.record(
        "handler_start",
        turn.traceId,
        { session_id: event.sessionID },
        targetKey(target),
      )
    }
    event.system.push({
      type: "text",
      text: turn?.proactive
        ? `这是一次主动发起话题，必须调用 qq_send_message 把话题发到${destination}。${target.kind === "group" && config.reply.requirePermission ? "群里要先调用 qq_request_reply 说明为什么要回复，说明之后才能发送。" : ""}`
        : turn?.atMe
          ? wakeHint(turn.wake)
          : turn?.suppress
            ? "这条消息不是在跟你说话，不要回复。"
            : wakeHint(undefined),
    })
    // 待注入的通知：作为附带信息出现，不要求模型回复。
    const notices = noticeStore.take(target)
    if (notices.length > 0) {
      event.system.push({
        type: "text",
        text: `聊天里发生过的通知（不需要回复）：\n${notices.map((item) => `- ${item}`).join("\n")}`,
      })
    }
    // 群里默认不主动发言：模型得先想清楚该不该回复，说明理由才发。
    if (target.kind === "group" && config.reply.requirePermission) {
      event.system.push({
        type: "text",
        text: `按约定，你在群里不会主动发消息。要回复，先判断该不该回复，再调用 ${QQ_REQUEST_REPLY_TOOL} 说明为什么要回复；说明之后才能调用 qq_send_message，这个约定只在本轮有效。`,
      })
    }
    // 本轮发送者的角色决定工具档：owner / admin 全开，其他按聊天配置。
    // 角色按会话保留，没有在途轮次（重启、TUI 驱动）时也照样收窄。
    {
      const allowed = await policy.allow(role, override.profile, Object.keys(event.tools))
      const removed: string[] = []
      for (const name of Object.keys(event.tools)) {
        // 申请回复权限的工具必须一直留着：不然模型永远拿不到发送权限。
        if (name === QQ_REQUEST_REPLY_TOOL) continue
        if (!allowed.has(name)) {
          removed.push(name)
          delete event.tools[name]
        }
      }
      const profile = await policy.profileOf(role, override.profile)
      // 模型这一轮实际能用的 QQ 工具：模型只认这些名字，缺一个就发不出消息。
      const qqTools = Object.keys(event.tools).filter((name) =>
        name.startsWith(`${TOOL_NAMESPACE}_`),
      )
      logger.debug(`上下文钩子：按角色收窄工具`, {
        target: targetLabel(target),
        role,
        profile,
        removed,
        qqTools,
      })
      if (!qqTools.includes("qq_send_message")) {
        logger.warn(`${targetLabel(target)} 模型这一轮看不到 qq_send_message，发不出消息`, {
          role,
          profile,
          removed,
        })
      }
    }
  })
  cleanup.add("注销上下文钩子", () => contextRegistration.dispose(), CleanupOrder.hooks)

  // 会话空闲：冲刷缓存消息，或提醒模型补一次发送。
  const idleRegistration = await ctx.session.hook("experimental.idle", async (event) => {
    logger.debug(`experimental.idle 钩子：会话 ${event.sessionID}`, {
      background: event.background.map((task) => task.sessionID),
    })
    await manager.handleIdle(event.sessionID, event.background)
  })
  cleanup.add("注销空闲钩子", () => idleRegistration.dispose(), CleanupOrder.hooks)

  // 会话空闲后，把队列里缓存的消息合并成新的一轮。
  // `session.status` 是官方推荐的状态信号；2.2.5 实际只在执行结束时发
  // `session.execution.succeeded`，所以两者都要监听。失败或中断单独结束轮次。
  // 订阅断掉后自动重连。
  const idleAbort = new AbortController()
  cleanup.add("中断事件订阅", () => idleAbort.abort(), CleanupOrder.events)
  void (async () => {
    while (!idleAbort.signal.aborted) {
      try {
        for await (const event of ctx.event.subscribe({
          types: [
            "session.status",
            "session.execution.succeeded",
            "session.execution.failed",
            "session.execution.interrupted",
          ],
          signal: idleAbort.signal,
        })) {
          // 单条事件处理失败只记日志：连带把订阅循环拆掉会让缓存消息再也发不出去。
          try {
            const sessionID = event.data.sessionID
            logger.debug(`上游事件：${event.type}`, {
              sessionID,
              ...(event.type === "session.status" ? { status: event.data.status.type } : {}),
            })
            if (event.type === "session.status") {
              if (event.data.status.type === "idle") await manager.flushBuffered(sessionID)
            } else if (event.type === "session.execution.succeeded") {
              await manager.flushBuffered(sessionID)
            } else {
              // 失败事件带上游错误信息，只进日志（logger 会脱敏），不进聊天。
              const detail =
                event.type === "session.execution.failed" ? event.data.error.message : undefined
              await manager.handleExecutionEnd(sessionID, event.type, detail)
            }
          } catch (error) {
            logger.warn("处理会话事件失败", error)
          }
        }
      } catch (error) {
        if (idleAbort.signal.aborted) break
        logger.error("订阅会话事件失败，稍后重试", error)
      }
      if (!idleAbort.signal.aborted) await delay(RETRY_DELAY_MS)
    }
  })()

  return () => cleanup.run(logger)
}
