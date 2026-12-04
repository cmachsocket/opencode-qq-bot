import { join, resolve } from "node:path"
import { Plugin } from "@opencode/plugin"
import type { GroupMessageEvent, MessageEvent, NoticeEvent } from "@naplink/naplink"
import { Mutex } from "async-mutex"
import { delay, unrefTimer } from "./async"
import { acquireFileLock, type FileLock, serviceLockPath } from "./file-lock"
import { type ChatTarget, targetKey, targetLabel } from "./chat"
import { isTargetAllowed } from "./access"
import type { QQBotConfig } from "./config"
import { ConfigController } from "./config/live"
import { ConfigStore, defaultConfigPath } from "./config/store"
import { DiaryCollector, isSelfSpeaker } from "./diary/collector"
import { createDiaryRunner, diaryCommand } from "./diary/command"
import { DiaryScheduler } from "./diary/scheduler"
import { diaryEnabled } from "./diary/scope"
import { DiaryStore } from "./diary/store"
import { DiarySummarizer } from "./diary/summary"
import { resolveHome } from "./home"
import {
  claimInstance,
  notifyLockReleased,
  onLockReleased,
  panelOwner,
  publishHandover,
  registerInstance,
  takeHandover,
} from "./instance"
import { KeepAlive } from "./keepalive"
import { createLogger, closeLogger, defaultLogDir, flushLogger, setLogLevel } from "./logger"
import { OutboundMedia } from "./media-path"
import { formatModelMessage } from "./model-view"
import { QQClient } from "./naplink/client"
import { createHistoryProvider } from "./naplink/history"
import { createMediaStore } from "./naplink/media"
import {
  describeMentions,
  extractDiaryText,
  renderMessage,
  resolveUserName,
  shouldProcess,
} from "./naplink/render"
import type { PanelAuth } from "./panel/auth"
import { PanelRuntime } from "./panel/runtime"
import { createModelProvider } from "./panel/models"
import { PanelStoppedError } from "./panel/server"
import { createToolNameProvider } from "./panel/tools"
import { RestartableSetup, type SetupGeneration } from "./restartable"
import { SendRateLimiter } from "./rate-limit"
import { startClaimTimer } from "./runtime/claim"
import { ChatOwnership, type ChatRole } from "./runtime/chat-ownership"
import { subscribeSessionEvents } from "./runtime/events"
import { registerLocalServices, type QQBotRuntime } from "./runtime/local"
import { guardLockCompromise } from "./runtime/lock-guard"
import { RuntimeStart } from "./runtime/start"
import { packageRoot, seedFile } from "./seed"
import { redactUrl, SensitiveChecker } from "./sensitive"
import { knownSecrets } from "./known-secrets"
import { SessionManager, type HandoverState } from "./session/manager"
import { PROACTIVE_HINT } from "./session/prompt"
import { proactiveProbability } from "./session/proactive"
import { packageDirectory, seedSouls, SoulLibrary } from "./session/soul"
import { COMMANDS, handleCommand, isCommandChat } from "./commands"
import {
  chatMuted,
  ChatOverrides,
  ignoredByPrefix,
  proactiveAllowed,
  proactiveScopeChats,
  resolveChatOverridesPath,
  wakeDecision,
} from "./overrides"
import { Tracer } from "./trace"
import { Cleanup, CleanupOrder } from "./cleanup"
import { resolveToolProfilesPath, roleOf, ToolPolicy } from "./tools/policy"
import { createPlainSender, sendPlainMessage } from "./tools/qq"
import { createEmojiRunner, emojiCommand } from "./emoji/command"
import { describeNotice, noticeMatches, noticeTarget } from "./events/notice"
import { NoticeStore } from "./events/store"
import { pluginVersion } from "./version"
import { FavoriteStore } from "./emoji/favorites"
import { FavoriteIndex } from "./emoji/favorite-index"
import { CollectionStore, RecentImages } from "./emoji/collection"
import { EmojiLabeler } from "./emoji/label"
import { UserInjector } from "./user/inject"
import { UserStore } from "./user/store"
import { ChatWorkspaces, chatTargetForWorkspace } from "./workspace"

/** 机器人连接被别的实例占用时，多久重试一次接管。 */
const CLAIM_RETRY_MS = 30_000

/**
 * 专用实例认领专属聊天时的重试轮数与间隔（毫秒）。
 *
 * 兜底实例可能正在处理这个聊天的一条消息：让出锁需要一点时间。
 */
const CHAT_CLAIM_ATTEMPTS = 12
const CHAT_CLAIM_RETRY_MS = 5_000

/** 兜底实例检查专用实例接管意图的间隔（毫秒）。 */
const CHAT_YIELD_INTERVAL_MS = 2_000

/**
 * 心跳异常后，等多久再复核锁的归属。
 *
 * 接管方拿到锁后会立刻覆盖持锁者标识文件，等一小会儿再复核，
 * 才不会把"刚刚易主"误判成"还在自己手上"。
 */
const LOCK_RECHECK_DELAY_MS = 2_000

/**
 * 面板端口被占用时的重试次数与间隔（毫秒）。
 *
 * 手机这类设备上进程会冻结上百秒，重试窗口要盖得住这种停顿，
 * 否则刚让出的端口还没被释放就被判定成"面板起不来"。
 */
const PANEL_RETRY_TIMES = 120
const PANEL_RETRY_INTERVAL_MS = 2_000

/**
 * 从插件选项里取 agent。
 *
 * `opencode.json` 里只有 agent 一项会被读：agent 是 OpenCode 侧的路由语义，
 * 其余插件选项一律忽略，不生效也不告警。
 */
function agentFromOptions(options: unknown): string | undefined {
  if (!options || typeof options !== "object" || Array.isArray(options)) return undefined
  const agent = (options as Record<string, unknown>).agent
  if (typeof agent !== "string") return undefined
  const trimmed = agent.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

/**
 * 已知凭证明文：日志逐行打码与出站拦截都靠它。
 *
 * 除了环境变量与 NapCat 令牌，地址查询串里挂着的 token 也要算进来，
 * 否则它会原样落进日志文件。面板令牌同样算进来：它能进日志文件就等于面板失守。
 */
export { knownSecrets }

const isGroupEvent = (event: MessageEvent): event is GroupMessageEvent =>
  event.message_type === "group"

/** 只取消息里的文本段，用于识别管理命令。 */
function messageText(event: MessageEvent): string {
  return (event.message ?? [])
    .filter((segment) => segment.type === "text")
    .map((segment) => String((segment.data as { text?: unknown }).text ?? ""))
    .join(" ")
}

function eventTarget(event: MessageEvent): ChatTarget {
  return isGroupEvent(event)
    ? { kind: "group", id: event.group_id }
    : { kind: "private", id: event.user_id }
}

/**
 * 跨重启保留的状态。
 *
 * 面板会话让已登录的浏览器不用重新登录；在途状态让重启之后还能接上
 * 上一轮还在跑的消息与投递。
 */
interface PluginCarry {
  /** 面板会话：令牌没变时浏览器不用重新登录。 */
  panel?: PanelAuth
  /** 上一代交过来的在途状态。 */
  handover?: HandoverState[]
}

/**
 * 跑一遍插件初始化。
 *
 * 面板触发重启时这一份会再跑一次：上一代先完整卸载，再从 `config/config.json`
 * 重新读取配置。`carry` 用来把面板会话与在途状态带到新一代，
 * 令牌没变的话已登录的浏览器不用重新登录。
 */
const initializer = {
  async initialize(
    ctx: Plugin.Context,
    carry?: PluginCarry,
    restart?: () => void,
  ): Promise<SetupGeneration<PluginCarry>> {
    // 配置还没解析出来，先用一个只写控制台的日志器兜底，解析完再换成正式日志器。
    const bootstrap = createLogger("[qq-bot]", { file: false })
    const version = pluginVersion()
    const warnings: string[] = []
    // 配置告警的出口：正式日志器就绪前先攒着，就绪之后直接写日志。
    const sink: { warn: (message: string) => void } = {
      warn: (message) => {
        warnings.push(message)
      },
    }
    // 工作目录固定：配置文件就在工作目录里，位置固定才不会自举。
    const home = await resolveHome(bootstrap)
    const store = new ConfigStore(defaultConfigPath(home.directory))
    const agent = agentFromOptions(ctx.options)
    const controller = new ConfigController({
      store,
      ...(agent ? { agent } : {}),
      warn: (message) => sink.warn(message),
    })

    let config: QQBotConfig
    try {
      config = await controller.load()
    } catch (error) {
      bootstrap.info(`opencode-qq-bot v${version}`)
      bootstrap.error(error instanceof Error ? error.message : String(error))
      await closeLogger(bootstrap)
      return { dispose: async () => {} }
    }

    const logger = createLogger("[qq-bot]", {
      level: config.log.level,
      dir: config.log.dir,
      maxSize: config.log.maxSize,
      maxFiles: config.log.maxFiles,
      knownSecrets: knownSecrets(config),
    })
    logger.info(`opencode-qq-bot v${version}`)
    sink.warn = (message) => logger.warn(message)
    for (const warning of warnings) logger.warn(warning)
    // 正式日志器已经接管，兜底日志器只写控制台，用完就关掉。
    await closeLogger(bootstrap)

    if (
      config.access.allow.groups.length === 0 &&
      config.access.allow.users.length === 0 &&
      !config.access.allowAllWhenEmpty
    ) {
      logger.warn(
        "未配置放行目标，插件不会响应任何消息（请在 config/config.json 里配置 access.allow）",
      )
    }

    // 状态面板：默认开启，自带 HTTP 服务，只监听本机。
    // 面板端口是全局唯一的，面板归进程所有：只有持有机器级锁的实例对外服务。
    const panelRuntime = new PanelRuntime({ config, home, logger })
    panelRuntime.version = version
    panelRuntime.agent = config.agent
    const panel = panelOwner()
    // 交给下一代的跨重启状态：面板会话换新的，在途状态由交接回调填。
    const carryOut: PluginCarry = { panel: panel.sessions() }

    // 配置文件被外部改动时热更新：日志级别这类字段改完立即生效。
    const unsubscribeLevel = controller.onChange((next) => {
      setLogLevel(logger, next.log.level)
    })
    await controller.startWatching().catch((error: unknown) => {
      logger.warn("监听配置文件失败，配置文件改动不会自动生效", error)
    })

    // 实例槽位按 location 绑定：OpenCode 会为每个用到的目录各加载一次插件。
    // 同一目录重载时新实例接管旧实例；其它目录的实例与它并存，
    // 各自在那一侧注册工具与钩子（工具表按 location 隔离）。
    const { previous, lease } = claimInstance(
      ctx.location.directory,
      `${ctx.location.directory}\n${redactUrl(config.napcat.url)}`,
    )

    // 面板服务锁：整机一把，只决定谁对外服务状态面板。
    // 消息消费不再受它约束——消费权由每个聊天的锁决定。
    let serviceLock: FileLock | undefined
    // 面板状态快照用得上：说明提供面板的实例是不是还持有服务锁。
    panelRuntime.lockHeld = () => serviceLock?.isHeld() ?? false
    // 失败后的冷却：运行时搭不起来时别再立刻重试，否则会原地打转。
    let retryNotBefore = 0
    // 卸载标记：初始化途中被接管时立刻置位，让后面的初始化步骤自己停下。
    let disposed = false
    // 主动说话的定时器：初始化没走到那一步时也是 undefined。
    let proactiveTimer: ReturnType<typeof setInterval> | undefined
    // 这一代的会话管理器：运行时搭起来之后才有，重启交接靠它导出在途状态。
    let currentManager: SessionManager | undefined

    // 聊天归属：每个聊天一把锁，谁持有谁处理这个聊天。
    const ownership = new ChatOwnership({
      home: home.directory,
      logger,
      onLost: (target) => {
        // 聊天锁易主：这个聊天不再由本实例处理。
        logger.warn(`已让出聊天：${targetKey(target)}`)
        // 这一轮可能还在上游跑：先把在途状态存下来，接手方才接得住。
        void currentManager?.handoverChat(target).catch((error: unknown) => {
          logger.warn(`保存让出聊天的在途状态失败：${targetKey(target)}`, error)
        })
      },
    })
    // 专用实例：location 就是某个聊天的工作区，这个聊天归它。
    const dedicatedTarget = chatTargetForWorkspace(home.directory, ctx.location.directory)
    const chatRole: ChatRole = dedicatedTarget ? "dedicated" : "generic"

    // 卸载步骤随资源一起登记：初始化还没结束时新实例就会来要清理函数，
    // 那时 dispose 必须已经可用，否则两份实例并存，谁的工具生效全看谁后注册。
    const cleanup = new Cleanup()
    // 实例登记：持锁者卸载时据此判断进程里还有没有别人。
    const instanceToken = {}
    const unregisterInstance = registerInstance(instanceToken)
    cleanup.add("注销实例登记", () => unregisterInstance(), CleanupOrder.lease)
    // 这个实例自己的连接：每个实例一条 NapCat 连接，互不干扰。
    let activeClient: QQClient | undefined
    cleanup.add(
      "断开 NapCat",
      () => {
        const client = activeClient
        activeClient = undefined
        client?.dispose()
      },
      CleanupOrder.napcat,
    )
    // 交出持有的聊天锁：别人才能接管这些聊天。
    cleanup.add("释放聊天锁", () => ownership.releaseAll(), CleanupOrder.lock)
    let disposeStarted = false
    const dispose = async () => {
      if (disposeStarted) return
      disposeStarted = true
      // 先让初始化停下：它会检查 disposed，不再注册工具、不再抢锁。
      disposed = true
      await cleanup.run(logger)
    }
    lease.setDispose(dispose)
    // 面板归进程所有：只有当前提供面板的持有者才能把它关掉。
    cleanup.add(
      "停止状态面板",
      async () => {
        await panel.release(instanceToken)
      },
      CleanupOrder.panel,
    )
    cleanup.add("停止配置监听", () => controller.stop(), CleanupOrder.panel)
    cleanup.add(
      "取消配置订阅",
      () => {
        unsubscribeLevel()
      },
      CleanupOrder.panel,
    )
    cleanup.add(
      "记录卸载日志",
      () =>
        logger.info(
          "插件已卸载",
          "若是被 OpenCode 卸载（长时间没有会话活动），可在 opencode.json 里设置 experimental.location_idle_timeout: false",
        ),
      CleanupOrder.logs,
    )
    cleanup.add("冲刷日志", () => flushLogger(logger), CleanupOrder.logs)
    cleanup.add("关闭日志器", () => closeLogger(logger), CleanupOrder.logs)
    cleanup.add(
      "释放面板服务锁",
      async () => {
        try {
          await serviceLock?.release()
        } finally {
          // 释放失败也要清掉句柄，否则下一次接管会被自己挡住。
          serviceLock = undefined
          // 锁空出来了：同进程里的其它实例可以立刻来接手面板。
          notifyLockReleased()
        }
      },
      CleanupOrder.lock,
    )
    cleanup.add("释放实例租约", () => lease.release(), CleanupOrder.lease)

    if (previous?.dispose) {
      logger.info("接管已有的插件实例并卸载它", previous.label)
      // 旧实例的清理可能卡在在途投递上，最多等一会儿：
      // 它释放机器级锁之后我们才能接管，等不到就按没抢到锁处理，稍后重试。
      await Promise.race([
        previous.dispose().catch((error: unknown) => {
          logger.error("卸载旧插件实例失败", error)
        }),
        delay(CLAIM_RETRY_MS),
      ])
    }

    // 保活心跳先起来：等面板的实例也得活着，持有者退出后才能接管。
    // OpenCode 按 location 统计会话活动，空闲太久会把插件卸载掉。
    const keepAlive = new KeepAlive(ctx, config, logger)
    cleanup.add("停止保活心跳", () => keepAlive.dispose(), CleanupOrder.keepAlive)
    keepAlive.start()

    /**
     * 心跳失效后的处理。
     *
     * 库判定失锁的依据是锁目录的修改时间，事件循环被冻住时这个判断会误报；
     * 归属的凭据是持锁者标识文件，复核之后再下结论。
     * 无论结论如何这一轮锁都不能再用了：库已经停掉心跳，留着它
     * 只会让锁在过期之后被别人抢走，期间没有人能服务面板。
     * 这里交还锁、让出面板，重新去抢。
     */
    const handleCompromised = async (error: Error, lock: FileLock | undefined): Promise<void> => {
      if (!lock) return
      await guardLockCompromise({
        lock,
        error,
        logger,
        waitMs: LOCK_RECHECK_DELAY_MS,
        releasePanel: async () => panel.release(instanceToken),
        onLost: () => {
          serviceLock = undefined
          // 锁空出来了：同进程里的其它实例可以立刻接手面板。
          retryNotBefore = Date.now()
          notifyLockReleased()
        },
      }).catch((guardError: unknown) => {
        logger.error("处理面板服务锁心跳异常失败", guardError)
      })
    }

    /**
     * 抢占面板服务锁。
     *
     * 锁只管状态面板：整机一个端口，只有一个实例能对外服务。
     * 消息消费由每个聊天的锁决定，与这把锁无关。
     */
    const claimServiceLock = async (): Promise<boolean> => {
      if (serviceLock) return true
      if (disposed) return false
      let lock: FileLock | undefined
      try {
        lock = await acquireFileLock(serviceLockPath(), {
          onCompromised: (error) => {
            // 心跳失效：先复核归属，再决定是继续持有还是真的易主。
            void handleCompromised(error, lock)
          },
        })
      } catch (error) {
        // 锁目录异常（tmpdir 不可写、权限不足）不能拖垮插件，退化成不服务面板，稍后重试。
        logger.error("获取面板服务锁失败，稍后重试", error)
        return false
      }
      if (!lock) return false
      if (disposed) {
        // 卸载与抢锁并发：立刻交回锁，不要在卸载之后再抢面板。
        await lock.release().catch((error: unknown) => logger.error("释放面板服务锁失败", error))
        return false
      }
      serviceLock = lock
      logger.info("已占用面板服务锁", serviceLockPath())
      return true
    }

    /** 释放面板服务锁；初始化失败和卸载都走这一条路。 */
    const releaseServiceLock = async (): Promise<void> => {
      const lock = serviceLock
      serviceLock = undefined
      if (!lock) return
      try {
        await lock.release()
      } catch (error) {
        logger.error("释放面板服务锁失败", error)
      } finally {
        // 面板归持锁者：锁放掉了，面板也不能再占着端口。
        const released = await panel.release(instanceToken).catch(() => false)
        if (released) logger.info("已让出状态面板", "面板服务锁已释放")
        // 锁空出来了：同进程里的其它实例可以立刻来接手。
        notifyLockReleased()
      }
    }

    /**
     * 让面板跟着机器级锁走：拿到锁的实例对外服务面板。
     *
     * 面板的启动不阻塞接管：端口被占着就记状态，稍后重试，
     * 消息消费不受影响。面板是进程级的，端口只有一个归属。
     */
    const ensurePanel = async (): Promise<void> => {
      if (disposed) return
      panelRuntime.panelState = "starting"
      try {
        await panel.ensure(
          {
            controller,
            runtime: panelRuntime,
            models: createModelProvider(ctx.model),
            tools: createToolNameProvider(ctx.tool),
            logger,
            ...(carry?.panel ? { auth: carry.panel } : {}),
            ...(restart ? { onRestart: restart } : {}),
            // 端口被占用时多等一会儿：手机这类设备上进程会冻结上百秒。
            retry: { times: PANEL_RETRY_TIMES, intervalMs: PANEL_RETRY_INTERVAL_MS },
          },
          instanceToken,
        )
        logger.info("本实例提供状态面板", `面板服务锁：${serviceLockPath()}`)
      } catch (error) {
        // 交接中让位是正常的：下一任持有者会接手面板。
        if (error instanceof PanelStoppedError) return
        logger.error("启动状态面板失败", error)
      }
    }

    // 运行时只在拿到锁之后才搭：工具、钩子、NapCat 连接都归持有者。
    // 启动状态由 RuntimeStart 统一保管：全部步骤成功才算启动完成。
    const runtimeStart = new RuntimeStart({
      // 卸载已经开始就不再搭运行时：这时注册会覆盖接管方的工具。
      canStart: () => !disposed,
      setup: async () => {
        // 被接管或卸载后立刻停下：继续搭运行时会和接管方抢机器人连接。
        if (disposed) return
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
        activeClient = client
        panelRuntime.client = client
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
        panelRuntime.limiter = limiter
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
          await seedFile(join(packageRoot, "tool-profiles.example.json"), profilesPath, logger)
        }
        const policy = new ToolPolicy(profilesPath, logger)
        panelRuntime.policy = policy
        // 会话行为覆盖：按聊天决定怎么唤醒、要不要主动说话。
        // 不复制随包示例：覆盖的对象就是准入放行的聊天，
        // 机器人不替用户凭空造一份默认配置，文件没有就不动。
        const overridesPath = resolveChatOverridesPath(config, home.directory)
        const overrides = new ChatOverrides(overridesPath, logger, {
          home: home.directory,
          allowedPaths: config.soul.allowedPaths,
        })
        panelRuntime.overrides = overrides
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
        panelRuntime.tracer = tracer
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
        panelRuntime.manager = manager
        cleanup.add("落盘会话状态", () => manager.flush(), CleanupOrder.persist)
        // 这一代的会话管理器：重启交接要靠它导出在途状态。
        currentManager = manager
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
        if (disposed) return
        await manager.load()
        // 接管上一实例留下的在途状态：那一轮还在上游跑，丢掉的话这轮的回复就没了。
        // 来源有三个：别的实例接管本实例时留下的，面板重启时上一代交出来的，
        // 以及另一个进程里的属主卸载时写进共享存储的。
        const handover = [
          ...takeHandover(ctx.location.directory),
          ...(carry?.handover ?? []),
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
        const favorites = new FavoriteStore(
          (method, params) => client.callApi(method, params),
          logger,
        )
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
        panelRuntime.diary = diaryScheduler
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

        const handleMessage = async (
          event: MessageEvent,
          target: ChatTarget,
          selfId: string,
          traceId?: string,
        ) => {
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
                  policy,
                  overrides,
                  target,
                  source: "qq",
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
        const collectDiaryLine = (
          event: MessageEvent,
          target: ChatTarget,
          selfId: string,
        ): void => {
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

        const scheduleMessage = (event: MessageEvent) => {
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
              await adoptPendingHandover(target)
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
          })().catch((error: unknown) =>
            logger.error(`处理 ${targetLabel(target)} 消息失败`, error),
          )
        }

        /**
         * 处理通知类事件。
         *
         * 通知只记日志并缓存起来，不自己触发一轮；下一轮该聊天的上下文里会带上摘要。
         */
        const scheduleNotice = (event: NoticeEvent) => {
          if (!noticeMatches(event, config.events.notices)) return
          const target = noticeTarget(event)
          if (!target || !isTargetAllowed(config.access, target, config.ownerQQ)) return
          // 通知只归聊天属主处理：别的实例收到同一份通知时忽略。
          if (!ownership.owns(target)) return
          void (async () => {
            try {
              const text = await describeNotice(event, {
                nameOf: async (userId) =>
                  await resolveUserName(renderContext(target), String(userId)),
              })
              if (!text) return
              logger.info(`${targetLabel(target)} 收到通知：${text}`)
              if (config.events.inject) noticeStore.push(target, text)
            } catch (error) {
              logger.error(`处理 ${targetLabel(target)} 通知失败`, error)
            }
          })()
        }

        let subscribed = false
        const startConsuming = async () => {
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
          proactiveTimer = setInterval(() => {
            void tick().catch((error: unknown) => logger.error("主动说话心跳失败", error))
          }, config.proactive.tickSeconds * 1000)
          unrefTimer(proactiveTimer)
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
        if (disposed) return
        await startConsuming()
        logger.info("机器人已接管，开始接收 QQ 消息")
      },
      // 初始化失败还占着服务锁的话，面板就没人服务了；先把锁放掉再往上抛。
      onFailure: async () => {
        // 运行时搭不起来：冷却一个周期，别原地重试打转。
        retryNotBefore = Date.now() + CLAIM_RETRY_MS
        await releaseServiceLock()
      },
    })
    const setupRuntime = (): Promise<void> => runtimeStart.run()

    // 面板服务锁：整机只有一个实例对外服务 7391 面板。
    // 先装定时器再抢锁：首次抢锁失败时要保证后面还有重试。
    const claimTimer = startClaimTimer({
      intervalMs: CLAIM_RETRY_MS,
      shouldTry: () => serviceLock === undefined && Date.now() >= retryNotBefore,
      claim: claimServiceLock,
      onClaimed: async () => {
        // 面板跟着服务锁走：拿到锁的实例对外服务面板。
        void ensurePanel()
      },
      onError: (error: unknown) => logger.error("接管面板服务锁失败", error),
    })
    // 锁空出来时同进程里的其它实例立刻去抢：不用等 30 秒一轮的轮询。
    const unsubscribeLockReleased = onLockReleased(() => claimTimer.wake())
    cleanup.add(
      "停止接管重试定时器",
      () => {
        claimTimer.stop()
        unsubscribeLockReleased()
        if (proactiveTimer) clearInterval(proactiveTimer)
      },
      CleanupOrder.events,
    )

    /**
     * 认领到一个聊天后，接手上一个属主留下的在途状态。
     *
     * 共享存储里可能存着刚交出去的这一轮：不接过来，回复就丢了。
     */
    const adoptPendingHandover = async (target: ChatTarget): Promise<void> => {
      const manager = currentManager
      if (!manager) return
      const state = await manager.takeHandoverFor(target)
      if (!state) return
      const adopted = await manager.adoptHandover([state])
      if (adopted > 0) logger.info(`已接手让出的在途状态：${targetKey(target)}`)
    }

    /**
     * 专用实例认领自己的聊天。
     *
     * 先写接管意图再抢锁：兜底实例看到意图就会让出这个聊天。
     * 只立即试一次，抢不到交给定时器持续重试：不能让启动卡在等锁上，
     * 面板服务锁与消息消费都得先跑起来。
     */
    const claimDedicatedChat = (target: ChatTarget): void => {
      const key = targetKey(target)
      let attempts = 0
      let timer: ReturnType<typeof setInterval> | undefined
      const stop = (): void => {
        if (timer) clearInterval(timer)
        timer = undefined
        ownership.clearIntent(target)
      }
      const attempt = async (): Promise<void> => {
        if (disposed) return stop()
        attempts++
        // 每轮续一次意图：兜底实例只有看到新鲜意图才会让出。
        ownership.declareIntent(target)
        if (!(await ownership.claim(target, "dedicated"))) {
          if (attempts === CHAT_CLAIM_ATTEMPTS) {
            logger.warn("暂时未能认领专属聊天，继续重试", key)
          }
          return
        }
        stop()
        // 刚认领到：把上一个属主留下的在途状态接过来。
        await adoptPendingHandover(target).catch((error: unknown) => {
          logger.warn(`接手专属聊天的在途状态失败：${key}`, error)
        })
      }
      timer = setInterval(() => void attempt(), CHAT_CLAIM_RETRY_MS)
      unrefTimer(timer)
      cleanup.add("停止认领专属聊天", stop, CleanupOrder.lock)
      void attempt()
    }

    // 每个实例都自己搭运行时、自己连 NapCat：消息按聊天归属过滤，
    // 不再靠整机锁决定谁能消费消息。
    await setupRuntime().catch((error: unknown) => {
      // 初始化失败交给上面的定时器重试，不让插件加载整个失败。
      logger.error("初始化机器人运行时失败，稍后重试", error)
    })
    // 专用实例（location 就是某个聊天的工作区）直接认领自己的聊天。
    // 不 await：抢不到就持续重试，启动不能被等锁拖住。
    if (dedicatedTarget) claimDedicatedChat(dedicatedTarget)
    // 面板服务锁：谁拿到谁对外服务 7391 面板。
    const claimed = await claimServiceLock().catch((error: unknown) => {
      logger.error("抢占面板服务锁失败，稍后重试", error)
      return false
    })
    if (claimed) {
      // 面板起不来不影响消息消费。
      void ensurePanel()
    }

    // 被接管或卸载的实例不算加载成功：它已经交棒给别的实例了。
    if (!disposed) {
      logger.info("插件已加载", {
        allowGroups: config.access.allow.groups,
        allowUsers: config.access.allow.users,
        napcat: redactUrl(config.napcat.url),
        agent: config.agent ?? "(默认)",
        chats: ownership.ownedTargets().map(targetKey),
        panel: serviceLock !== undefined,
      })
    }

    return {
      dispose,
      carry: carryOut,
      // 面板重启时把在途状态交给下一代：卸载会清掉这些状态。
      handover: async () => {
        if (!currentManager) return
        try {
          const states = await currentManager.exportHandover()
          if (states.length > 0) carryOut.handover = states
        } catch (error) {
          logger.warn("导出在途状态失败，重启后这批消息要重新排队", error)
        }
      },
    }
  },
}

export default Plugin.define({
  id: "opencode-qq-bot",
  async setup(ctx) {
    // 重启入口由面板调用：先卸载当前一代，再用最新配置重新初始化。
    let restart: () => void = () => {}
    const lifecycle = new RestartableSetup<PluginCarry>((carry) =>
      initializer.initialize(ctx, carry, () => restart()),
    )
    restart = () => {
      void lifecycle.restart().catch((error: unknown) => {
        console.error(
          "[qq-bot] 重启插件失败",
          error instanceof Error ? error.message : String(error),
        )
      })
    }
    await lifecycle.begin()
    return () => lifecycle.dispose()
  },
})
