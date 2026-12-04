/**
 * 上下文钩子。
 *
 * 每一轮对话开始前给模型注入系统提示：角色设定、当前时间、本轮是否必须回复，
 * 并按聊天与角色收窄这一轮能看到的工具。
 */

import type { Plugin } from "@opencode/plugin"
import { parseTargetKey, targetKey, targetLabel } from "../chat"
import type { QQBotConfig } from "../config"
import type { DiarySummarizer } from "../diary/summary"
import type { EmojiLabeler } from "../emoji/label"
import type { NoticeStore } from "../events/store"
import type { Logger } from "../logger"
import { type ChatOverrides, type WakeReason } from "../overrides"
import type { SessionManager } from "../session/manager"
import { currentTimeText } from "../session/prompt"
import type { SoulLibrary } from "../session/soul"
import { QQ_REQUEST_REPLY_TOOL, TOOL_NAMESPACE } from "../tools/names"
import type { ToolPolicy } from "../tools/policy"
import type { Tracer } from "../trace"
import type { UserInjector } from "../user/inject"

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

/** 上下文钩子用到的运行时部件。 */
export interface ContextHookDeps {
  manager: SessionManager
  labeler: EmojiLabeler
  diarySummarizer: DiarySummarizer
  overrides: ChatOverrides
  souls: SoulLibrary
  userInjector: UserInjector
  noticeStore: NoticeStore
  tracer: Tracer | undefined
  policy: ToolPolicy
}

export interface ContextHookOptions {
  ctx: Plugin.Context
  config: QQBotConfig
  logger: Logger
  deps: ContextHookDeps
}

/** 注册上下文钩子，返回注销函数。 */
export async function registerContextHook(
  options: ContextHookOptions,
): Promise<Awaited<ReturnType<Plugin.Context["session"]["hook"]>>> {
  const { ctx, config, logger, deps } = options
  const {
    manager,
    labeler,
    diarySummarizer,
    overrides,
    souls,
    userInjector,
    noticeStore,
    tracer,
    policy,
  } = deps

  // 系统提示：角色设定、当前时间、本轮是否必须回复。
  return ctx.session.hook("context", async (event) => {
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
}
