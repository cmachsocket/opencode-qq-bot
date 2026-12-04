/**
 * 运行时搭建：把机器人这一侧要用的东西装起来。
 *
 * 角色设定、NapCat 连接、会话管理器、工具策略、日记、表情这些都在这里
 * 组装成一份共享运行时，再按 location 注册本地的工具与钩子。
 */

import { join, resolve } from "node:path"
import type { Plugin } from "@opencode/plugin"
import { Mutex } from "async-mutex"
import { isTargetAllowed } from "../access"
import { unrefTimer } from "../async"
import { targetKey, targetLabel, type ChatTarget } from "../chat"
import { Cleanup, CleanupOrder } from "../cleanup"
import { COMMANDS } from "../commands"
import type { QQBotConfig } from "../config"
import type { ConfigController } from "../config/live"
import { DiaryCollector } from "../diary/collector"
import { createDiaryRunner, diaryCommand } from "../diary/command"
import { DiaryScheduler } from "../diary/scheduler"
import { DiaryStore } from "../diary/store"
import { DiarySummarizer } from "../diary/summary"
import { createEmojiRunner, emojiCommand } from "../emoji/command"
import { CollectionStore, RecentImages } from "../emoji/collection"
import { FavoriteIndex } from "../emoji/favorite-index"
import { FavoriteStore } from "../emoji/favorites"
import { EmojiLabeler } from "../emoji/label"
import { NoticeStore } from "../events/store"
import type { BotHome } from "../home"
import { publishHandover, takeHandover, type InstanceLease } from "../instance"
import { knownSecrets } from "../known-secrets"
import { defaultLogDir, type Logger } from "../logger"
import { createPlainSender, sendPlainMessage } from "../messaging/send"
import { OutboundMedia } from "../media-path"
import { QQClient } from "../naplink/client"
import { createHistoryProvider } from "../naplink/history"
import { createMediaStore } from "../naplink/media"
import {
  ChatOverrides,
  proactiveAllowed,
  proactiveScopeChats,
  resolveChatOverridesPath,
} from "../overrides"
import type { PanelRuntime } from "../panel/runtime"
import { SendRateLimiter } from "../rate-limit"
import { seedContent } from "../seed"
import { SensitiveChecker } from "../sensitive"
import type { HandoverState } from "../session/handover"
import { SessionManager } from "../session/manager"
import { PROACTIVE_HINT } from "../session/prompt"
import { proactiveProbability } from "../session/proactive"
import { packageDirectory, seedSouls, SoulLibrary } from "../session/soul"
import { resolveToolProfilesPath, roleOf, ToolPolicy, toolPolicyExampleJson } from "../tools/policy"
import { Tracer } from "../trace"
import { UserInjector } from "../user/inject"
import { UserStore } from "../user/store"
import { ChatWorkspaces } from "../workspace"
import type { ChatOwnership, ChatRole } from "./chat-ownership"
import type { PluginCarry } from "./carry"
import { subscribeSessionEvents } from "./events"
import { registerLocalServices, type QQBotRuntime } from "./local"
import { createMessageRouter } from "./message-router"

/** 兜底实例检查专用实例接管意图的间隔（毫秒）。 */
const CHAT_YIELD_INTERVAL_MS = 2_000

export interface RuntimeBuildOptions {
  ctx: Plugin.Context
  config: QQBotConfig
  logger: Logger
  home: BotHome
  /** 配置控制器：敏感检查开关是热字段，跟着它改。 */
  controller: ConfigController
  cleanup: Cleanup
  ownership: ChatOwnership
  /** 本实例是专用实例还是兜底实例。 */
  chatRole: ChatRole
  lease: InstanceLease
  panelRuntime: PanelRuntime
  /** 上一代交过来的在途状态。 */
  carry?: PluginCarry
  /** 卸载或被接管后停止后续步骤。 */
  canContinue: () => boolean
  /** 登记本实例的 NapCat 连接，卸载时断开。 */
  setActiveClient: (client: QQClient | undefined) => void
  /** 登记本代的会话管理器，重启交接靠它导出在途状态。 */
  setCurrentManager: (manager: SessionManager | undefined) => void
  /** 登记主动说话的定时器，卸载时清掉。 */
  setProactiveTimer: (timer: ReturnType<typeof setInterval> | undefined) => void
}

/**
 * 搭起运行时并注册本地的工具与钩子。
 *
 * @param options 搭建所需的依赖。
 */
export async function buildRuntime(options: RuntimeBuildOptions): Promise<void> {
  const {
    ctx,
    config,
    logger,
    home,
    controller,
    cleanup,
    ownership,
    chatRole,
    lease,
    panelRuntime,
  } = options

  // 角色设定：先把随包分发的初始文件补进工作目录，之后一直读工作目录里的副本，
  // 升级插件不会覆盖掉用户改过的设定。默认档之外还能按聊天覆盖，改完下一轮即生效。
  const soulOptions = {
    soulPath: config.soulPath,
    soulName: config.soulName,
    home: home.directory,
    moduleDir: packageDirectory(),
    // 允许根之外的目录要显式放开；角色设定的内容会随每一轮发给模型服务商。
    allowedPaths: config.soul.allowedPaths,
    // 已知凭证明文：人格文件里出现就拒绝加载或掩码。
    secrets: knownSecrets(config),
  }
  await seedSouls(soulOptions, logger)
  const souls = new SoulLibrary(soulOptions, logger)
  cleanup.add("停止角色设定热重载", () => souls.dispose(), CleanupOrder.souls)
  await souls.loadDefault()

  // 每个实例一条 NapCat 连接：入站消息各自收到一份，按聊天归属过滤。
  const client = new QQClient(config.napcat, logger)
  options.setActiveClient(client)
  panelRuntime.attach({ client })
  // 每个聊天各自的工作目录：会话与入站媒体都按聊天隔离，出站白名单也按角色收窄。
  const workspaces = new ChatWorkspaces(home.directory, logger, config.media.allowedDirs)
  await workspaces.cleanup()
  // 用户档案（USER.md，用户自己写）与用户画像（模型自己维护）：都按聊天隔离。
  const users = new UserStore(home.directory, logger)
  const userInjector = new UserInjector(users)
  // 机器人共用媒体目录：收藏表情这类不属于任何聊天的文件。
  const media = await createMediaStore(logger, { root: workspaces.sharedMediaDir })
  // 插件自己发的文件（日记等）不经过模型，按工作目录整体放行。
  const outbound = new OutboundMedia({
    workspace: home.directory,
    allowedDirs: [home.directory, ...config.media.allowedDirs],
  })
  const nameCache = new Map<string, { name: string; expires: number }>()
  /** 渲染上下文：上游 API、媒体存储与昵称缓存都在这里一次性绑定。 */
  const renderContext = (target: ChatTarget, selfId?: string) => ({
    api: client.api,
    target,
    logger,
    media: workspaces.mediaFor(target),
    names: nameCache,
    ...(selfId ? { selfId } : {}),
  })
  const history = createHistoryProvider({
    api: client.api,
    logger,
    mediaFor: (target) => workspaces.mediaFor(target),
    names: nameCache,
    timeZone: config.timezone,
    roleOf: (userId) => roleOf(config, userId),
  })
  // 出站限流：模型驱动的发送与插件自己发的消息共用一个限流器。
  const limiter = new SendRateLimiter(config.rateLimit)
  panelRuntime.attach({ limiter })
  // 出站敏感信息拦截：环境变量里的凭证与 NapCat 令牌都当作已知凭证。
  const sensitive = new SensitiveChecker({
    enabled: config.sensitive.enabled,
    knownSecrets: knownSecrets(config),
  })
  // 敏感拦截开关是热字段：改完立即生效。
  const unsubscribeSensitive = controller.onChange((next) => {
    sensitive.setEnabled(next.sensitive.enabled)
  })
  cleanup.add("取消敏感检查订阅", () => unsubscribeSensitive(), CleanupOrder.panel)
  // 通知缓存：通知不自己起一轮，只在下一次该聊天的上下文里附带出现。
  const noticeStore = new NoticeStore()
  // 工具配置：按聊天与角色决定模型能看到、能调用哪些工具。
  // 走默认位置时把随包的示例复制过去，占位目标得自己改成真实的群 / 私聊。
  const profilesPath = resolveToolProfilesPath(config, home.directory)
  if (!config.toolProfilesPath) {
    await seedContent(profilesPath, toolPolicyExampleJson(), logger)
  }
  const policy = new ToolPolicy(profilesPath, logger)
  panelRuntime.attach({ policy })
  // 会话行为覆盖：按聊天决定怎么唤醒、要不要主动说话。
  // 不复制随包示例：覆盖的对象就是准入放行的聊天，
  // 机器人不替用户凭空造一份默认配置，文件没有就不动。
  const overridesPath = resolveChatOverridesPath(config, home.directory)
  const overrides = new ChatOverrides(overridesPath, logger, {
    home: home.directory,
    allowedPaths: config.soul.allowedPaths,
  })
  panelRuntime.attach({ overrides })
  // 调用链追踪：一条入站消息拿一个 trace_id，事后能把这轮串起来。
  // 追踪文件与日志放在一起，容量与保留天数都有上限。
  const tracer = config.trace.enabled
    ? new Tracer({
        dir: config.trace.dir.trim() || config.log.dir.trim() || defaultLogDir(),
        maxSizeMb: config.trace.maxSizeMb,
        retentionDays: config.trace.retentionDays,
        logger,
      })
    : undefined
  await tracer?.prune()
  panelRuntime.attach({ tracer })
  const manager = new SessionManager(
    ctx,
    config,
    logger,
    home,
    history,
    async (target, text) => {
      // 失败兜底只发插件自己的固定文案，走上游异常原文永远不进聊天。
      await sendPlainMessage(client, target, text, { limiter })
    },
    overrides,
    tracer,
    // 只有持有聊天的实例才能写共享状态：本实例已经交出某个聊天时，
    // 它写出去的状态会把接管者刚建的绑定冲掉。
    () => ownership.hasOwnedChat(),
    // 单个聊天的准入：交出去的聊天不再写它的绑定与在途状态。
    (target) => ownership.owns(target),
  )
  cleanup.add("停止会话管理", () => manager.dispose(), CleanupOrder.manager)
  panelRuntime.attach({ manager })
  cleanup.add("落盘会话状态", () => manager.flush(), CleanupOrder.persist)
  // 这一代的会话管理器：重启交接要靠它导出在途状态。
  options.setCurrentManager(manager)
  // 交接在途状态最先做：接管方要拿到上一轮还在跑的状态。
  cleanup.add(
    "交接在途状态",
    async () => {
      const states = await manager.exportHandover()
      // 同一 location 的新实例接管本实例时，状态留给它；
      // 否则留给下一任持有者（别的 location 的实例接手连接时用得上）。
      if (lease.superseded()) lease.handover(states)
      else publishHandover(states)
      // 跨进程：另一个进程里的持有者拿不到内存通道里的状态，
      // 只能从共享存储接手。
      await manager.writeHandover(states)
    },
    CleanupOrder.handover,
  )
  // 被接管后共享状态归接管方写，这里再写会把它的绑定冲掉。
  if (!options.canContinue()) return
  await manager.load()
  // 接管上一实例留下的在途状态：那一轮还在上游跑，丢掉的话这轮的回复就没了。
  // 来源有三个：别的实例接管本实例时留下的，面板重启时上一代交出来的，
  // 以及另一个进程里的属主卸载时写进共享存储的。
  const handover = [
    ...takeHandover(ctx.location.directory),
    ...(options.carry?.handover ?? []),
    ...(await manager.takeHandover()),
  ]
  if (handover.length > 0) {
    // 接手在途轮次就是接手那个聊天：认领得到才接，接不到就把状态放回去。
    const claimed: HandoverState[] = []
    const rest: HandoverState[] = []
    for (const state of handover) {
      if (await ownership.claim(state.target, chatRole)) claimed.push(state)
      else rest.push(state)
    }
    if (claimed.length > 0) {
      const adopted = await manager.adoptHandover(claimed)
      logger.info(`已接管上一实例的 ${adopted} 个聊天状态`)
    }
    if (rest.length > 0) {
      // 这个聊天还归别人管：在途状态放回去，别弄丢。
      // 进程内的槽位和共享存储都按聊天分槽，放回去不会盖掉别的聊天。
      publishHandover(rest)
      await manager.writeHandover(rest, { unowned: "keep" })
    }
  }
  // 进程重启时上游可能还在跑上一轮；恢复它的状态，否则模型调用 QQ 工具会被拒绝。
  await manager.restoreInflight()
  // 上游事件流是全局的，整条链路只订阅一份：订阅放在持锁的实例里。
  const stopEvents = subscribeSessionEvents(ctx, manager, logger)
  cleanup.add("停止会话事件订阅", () => stopEvents(), CleanupOrder.events)
  const mediaCleanup = setInterval(
    () => {
      void media.cleanup()
      void workspaces.cleanup()
    },
    60 * 60 * 1000,
  )
  unrefTimer(mediaCleanup)
  cleanup.add("停止媒体清理定时器", () => clearInterval(mediaCleanup), CleanupOrder.events)
  // 收藏表情：标签只存在 NapCat 侧，插件不保存副本；编号由插件自己维护。
  const favorites = new FavoriteStore((method, params) => client.callApi(method, params), logger)
  const favoriteIndex = new FavoriteIndex(ctx.storage, logger)
  // 本机收集的表情：QQ 收藏表情写不进 NapCat，收集的动图自己存在媒体目录里。
  const collection = new CollectionStore(ctx.storage, workspaces.sharedMediaDir, logger)
  // 各聊天最近收到的图片：收藏表情时从中挑素材。
  const recentImages = new RecentImages()
  const labeler = new EmojiLabeler({ ctx, config, home, logger, media, favorites })
  cleanup.add("注销表情标注", () => labeler.dispose(), CleanupOrder.labeler)
  // 日记：素材累积在 raw/ 下，成品是按天一个的 Markdown 文件。
  // 日记目录默认落在机器人工作目录里，因此天然在出站媒体白名单内。
  const diaryRoot = config.diary.path.trim()
    ? resolve(home.directory, config.diary.path)
    : join(home.directory, "diary")
  const diaryStore = new DiaryStore({ root: diaryRoot, logger })
  const diaryCollector = new DiaryCollector({
    root: diaryRoot,
    logger,
    maxLineChars: config.diary.maxLineChars,
    maxLinesPerDay: config.diary.maxLinesPerDay,
  })
  const diarySummarizer = new DiarySummarizer({
    ctx,
    config,
    home,
    logger,
    collector: diaryCollector,
    store: diaryStore,
    timeoutMs: config.diary.timeoutMs,
  })
  cleanup.add("注销日记生成", () => diarySummarizer.dispose(), CleanupOrder.labeler)
  const diaryScheduler = new DiaryScheduler({
    config,
    logger,
    client,
    limiter,
    outbound,
    sensitive,
    store: diaryStore,
    collector: diaryCollector,
    summarizer: diarySummarizer,
    overrides,
    // 日记跟着聊天属主走：不归本实例管的聊天不生成也不推送。
    ownsChat: (target: ChatTarget) => ownership.owns(target),
  })
  cleanup.add("停止日记调度", () => diaryScheduler.dispose(), CleanupOrder.events)
  panelRuntime.attach({ diary: diaryScheduler })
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
  // 状态面板跟着面板服务锁走，由拿到锁的实例负责起（见 ensurePanel）。
  // 这里不占着启动流程：面板起不来不该拖住消息消费。

  const router = createMessageRouter({
    ctx,
    config,
    logger,
    overrides,
    manager,
    policy,
    ownership,
    chatRole,
    client,
    tracer,
    diaryCollector,
    commands,
    replyTo,
    renderContext,
    recentImages,
    noticeStore,
  })

  // 主动说话心跳。
  if (config.proactive.enabled) {
    const tickMutex = new Mutex()
    const tick = async () => {
      if (tickMutex.isLocked()) return
      await tickMutex.runExclusive(async () => {
        for (const target of proactiveScopeChats(await overrides.current())) {
          // 聊天不归本实例管：不主动发起话题。
          if (!ownership.owns(target)) continue
          // 不在准入名单里的聊天不主动说话。
          if (!isTargetAllowed(config.access, target, config.ownerQQ)) continue
          const override = await overrides.for(target)
          // 被覆盖成不主动说话的聊天跳过。
          if (!proactiveAllowed(override, target)) continue
          // 聊天自己写了概率就用它，否则按全局公式随沉默时长增长。
          const probability = proactiveProbability(
            override,
            config.proactive,
            manager.silenceSeconds(target),
          )
          if (probability <= 0 || Math.random() >= probability) continue
          logger.info(`${targetLabel(target)} 沉默达到阈值，主动发起话题`)
          await manager.proactive(target, PROACTIVE_HINT)
        }
      })
    }
    const proactiveTimer = setInterval(() => {
      void tick().catch((error: unknown) => logger.error("主动说话心跳失败", error))
    }, config.proactive.tickSeconds * 1000)
    unrefTimer(proactiveTimer)
    options.setProactiveTimer(proactiveTimer)
  }

  // 兜底实例主动让路：专用实例启动时写接管意图，这里看到就交出聊天，
  // 不必等这个聊天再来一条消息。
  if (chatRole === "generic") {
    const yieldTimer = setInterval(() => {
      for (const target of ownership.ownedTargets()) {
        if (!ownership.hasFreshIntent(target)) continue
        void ownership.yieldToIntent(target).catch((error: unknown) => {
          logger.warn(`让出聊天失败：${targetKey(target)}`, error)
        })
      }
    }, CHAT_YIELD_INTERVAL_MS)
    unrefTimer(yieldTimer)
    cleanup.add("停止聊天让路定时器", () => clearInterval(yieldTimer), CleanupOrder.lock)
  }

  // 日记调度：到点生成当天的日记并推送。定时器随插件一起卸载，
  // 要保证它一直跑需要 experimental.location_idle_timeout: false。
  if (config.diary.enabled) {
    diaryScheduler.start()
  }

  // 工具先注册，模型这一轮就能看到 qq_*；再连 NapCat 开始消费。
  // 工具在搭运行时时就注册好了：模型不会在工具缺位的那一轮开口。
  // 连接前再确认一次：卸载途中不能再连 NapCat。
  if (!options.canContinue()) return
  await router.startConsuming()
  logger.info("机器人已接管，开始接收 QQ 消息")
}
