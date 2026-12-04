/**
 * 命令表与本地注册。
 *
 * 命令表与管理命令、表情标注、日记共用一套实现；
 * 注册之后本地工具与钩子才在这一侧生效。
 */

import type { Plugin } from "@opencode/plugin"
import { targetLabel, type ChatTarget } from "../chat"
import { Cleanup, CleanupOrder } from "../cleanup"
import { COMMANDS, type CommandDefinition } from "../commands"
import type { QQBotConfig } from "../config"
import { createDiaryRunner, diaryCommand } from "../diary/command"
import { createEmojiRunner, emojiCommand } from "../emoji/command"
import type { Logger } from "../logger"
import { createPlainSender } from "../messaging/send"
import type { SessionManager } from "../session/manager"
import type { ChatOwnership } from "./chat-ownership"
import type { DiaryParts } from "./diary-setup"
import { registerLocalServices, type QQBotRuntime } from "./local"
import type { CoreServices } from "./services"

export interface LocalPartOptions {
  ctx: Plugin.Context
  config: QQBotConfig
  logger: Logger
  services: CoreServices
  manager: SessionManager
  diary: DiaryParts
  ownership: ChatOwnership
  cleanup: Cleanup
}

/** 装好命令表并注册本地工具与钩子。 */
export async function createLocalPart(
  options: LocalPartOptions,
): Promise<{
  commands: readonly CommandDefinition[]
  replyTo: (target: ChatTarget, content: string) => Promise<void>
}> {
  const { ctx, config, logger, manager, diary, ownership, cleanup } = options
  const {
    souls,
    client,
    workspaces,
    users,
    userInjector,
    limiter,
    sensitive,
    noticeStore,
    policy,
    overrides,
    tracer,
    outbound,
  } = options.services
  const {
    favorites,
    favoriteIndex,
    collection,
    recentImages,
    labeler,
    diaryStore,
    diaryCollector,
    diarySummarizer,
  } = diary

  // 命令表：管理命令 + 表情标注 + 日记，QQ 私聊与 TUI 共用同一套实现。
  const commands = [
    ...COMMANDS,
    emojiCommand(
      createEmojiRunner({
        config,
        logger,
        client,
        favorites,
        favoriteIndex,
        labeler,
        limiter,
      }),
    ),
    diaryCommand(
      createDiaryRunner({
        config,
        logger,
        client,
        limiter,
        outbound,
        sensitive,
        store: diaryStore,
        collector: diaryCollector,
        summarizer: diarySummarizer,
      }),
    ),
  ]
  // 命令结果统一走限流；发送失败只记日志，不影响命令本身。
  const replyTo = createPlainSender(client, {
    delayMs: config.sendDelayMs,
    limiter,
    logger,
    failure: (target) => `${targetLabel(target)} 发送命令结果失败`,
  })
  // 系统提示：角色设定、当前时间、本轮是否必须回复。
  // 共享运行时：本进程里只有一份，其它 location 的实例复用它。
  const runtime: QQBotRuntime = {
    souls,
    client,
    workspaces,
    users,
    userInjector,
    limiter,
    sensitive,
    noticeStore,
    policy,
    overrides,
    tracer,
    manager,
    favorites,
    favoriteIndex,
    collection,
    recentImages,
    labeler,
    diaryStore,
    diarySummarizer,
    commands,
    // 发送权跟着聊天走：持有这个聊天的锁才能发这个聊天的消息。
    canSend: (target: ChatTarget) => ownership.owns(target),
  }
  // 每个实例自己注册工具与钩子：工具表按 location 隔离，互不影响。
  const registration = await registerLocalServices(ctx, config, logger, runtime)
  cleanup.add("注销工具", () => registration(), CleanupOrder.tools)

  return { commands, replyTo }
}
