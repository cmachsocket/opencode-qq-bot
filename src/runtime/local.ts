/**
 * 按 location 注册的本地服务。
 *
 * OpenCode 会为每个用到的目录各加载一次插件，工具与钩子按 location 隔离：
 * 目录里的会话只能用这一侧注册的工具。NapCat 连接只有一条：
 * 拿到机器级锁的实例搭好运行时并发布，其它 location 的实例在这里
 * 用那份运行时注册自己这一侧的工具与钩子。
 */

import type { Plugin } from "@opencode/plugin"
import { type ChatTarget } from "../chat"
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
import type { ChatOverrides } from "../overrides"
import type { SendRateLimiter } from "../rate-limit"
import type { SensitiveChecker } from "../sensitive"
import type { SessionManager } from "../session/manager"
import type { SoulLibrary } from "../session/soul"
import { registerAskGuard } from "../tools/ask-guard"
import { registerSendGuard } from "../tools/send-guard"
import type { ToolPolicy } from "../tools/policy"
import { registerToolPolicy } from "../tools/policy-guard"
import { registerTools } from "../tools/qq"
import type { Tracer } from "../trace"
import { registerTuiCommands } from "../tui-commands"
import type { UserInjector } from "../user/inject"
import type { UserStore } from "../user/store"
import type { ChatWorkspaces } from "../workspace"
import { registerContextHook } from "./context-hook"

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
  /**
   * 这个聊天能不能由本实例发送。
   *
   * 归属按聊天判定：实例持有某个聊天的锁，才有权替它发消息。
   * 别的聊天归别的实例管。
   */
  canSend: (target: ChatTarget) => boolean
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
  const cleanup = new Cleanup()
  try {
    await registerLocal(ctx, config, logger, runtime, cleanup)
  } catch (error) {
    // 注册中途失败：已经注册成功的部分先撤掉，不能留在这一侧。
    await cleanup.run(logger)
    throw error
  }
  return () => cleanup.run(logger)
}

/**
 * 把这一侧的本地服务注册上去。
 *
 * 注销动作都记在 `cleanup` 里：中途失败时调用方拿它把已注册的部分撤掉。
 */
async function registerLocal(
  ctx: Plugin.Context,
  config: QQBotConfig,
  logger: Logger,
  runtime: QQBotRuntime,
  cleanup: Cleanup,
): Promise<void> {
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
  const contextRegistration = await registerContextHook({
    ctx,
    config,
    logger,
    deps: {
      manager,
      labeler,
      diarySummarizer,
      overrides,
      souls,
      userInjector,
      noticeStore,
      tracer,
      policy,
    },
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
}
