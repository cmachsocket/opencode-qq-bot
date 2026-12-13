import { Plugin } from "@opencode/plugin"
import { delay } from "./async"
import { targetKey } from "./chat"
import { CleanupOrder } from "./cleanup"
import type { QQBotConfig } from "./config"
import type { FileLock } from "./file-lock"
import { claimInstance, notifyLockReleased, panelOwner, type PluginInstance } from "./instance"
import { KeepAlive } from "./keepalive"
import { setLogLevel, type Logger } from "./logger"
import { knownSecrets } from "./known-secrets"
import { PanelRuntime } from "./panel/runtime"
import { RestartableSetup, type SetupGeneration } from "./restartable"
import { redactUrl } from "./sensitive"
import { bootstrapRuntime } from "./runtime/bootstrap"
import { claimDedicatedChat } from "./runtime/chat-claim"
import { ChatOwnership, type ChatRole } from "./runtime/chat-ownership"
import type { PluginCarry, ServiceLockBox } from "./runtime/carry"
import { ServiceLock } from "./runtime/service-lock"
import { registerCleanupSteps } from "./runtime/plugin-cleanup"
import { createEnsurePanel } from "./runtime/plugin-panel"
import {
  CLAIM_RETRY_MS,
  createRuntimeStart,
  registerServiceClaimTimer,
} from "./runtime/plugin-runtime"
import { type InstanceState } from "./runtime/instance-state"
import { chatTargetForWorkspace } from "./workspace"

/**
 * 已知凭证明文：日志逐行打码与出站拦截都靠它。
 *
 * 除了环境变量与 NapCat 令牌，地址查询串里挂着的 token 也要算进来，
 * 否则它会原样落进日志文件。面板令牌同样算进来：它能进日志文件就等于面板失守。
 */
export { knownSecrets }

/**
 * 接管同目录的旧实例：先把它卸载干净。
 *
 * 旧实例的清理可能卡在在途投递上，最多等一会儿：
 * 它释放机器级锁之后我们才能接管，等不到就按没抢到锁处理，稍后重试。
 */
async function disposePreviousInstance(
  previous: PluginInstance | undefined,
  logger: Logger,
): Promise<void> {
  if (!previous?.dispose) return
  logger.info("接管已有的插件实例并卸载它", previous.label)
  await Promise.race([
    previous.dispose().catch((error: unknown) => {
      logger.error("卸载旧插件实例失败", error)
    }),
    delay(CLAIM_RETRY_MS),
  ])
}

/**
 * 放掉继承来的面板服务锁。
 *
 * 初始化失败或下一代没起来时锁不能悬着：放掉并通知，
 * 同进程的其它实例才能接手面板。
 *
 * @param lock 要放掉的锁。
 */
async function releaseInheritedLock(lock: FileLock | undefined): Promise<void> {
  if (!lock) return
  const released = await lock.release().then(
    () => true,
    (error: unknown) => {
      console.error(
        "[qq-bot] 释放继承的面板服务锁失败",
        error instanceof Error ? error.message : String(error),
      )
      return false
    },
  )
  // 锁没放掉就别惊动别的实例：它们抢了也拿不到这把锁，
  // 只会让面板空着没人服务。
  if (released) notifyLockReleased()
}

/**
 * 跑一遍插件初始化。
 *
 * 面板触发重启时这一份会再跑一次：上一代先完整卸载，再从 `config/config.json`
 * 重新读取配置。`carry` 用来把面板会话、在途状态与面板服务锁带到新一代，
 * 令牌没变的话已登录的浏览器不用重新登录，锁不用交出去，
 * 同进程的其它实例也抢不走面板。
 */
const initializer = {
  /**
   * 初始化一代插件；继承来的服务锁在这一层交接。
   *
   * @param carry 上一代交过来的状态。
   * @param restart 面板触发重启的回调。
   * @param lockBox 服务锁的交接盒：交接途中没人接手时，插件卸载还能把它放掉。
   */
  async initialize(
    ctx: Plugin.Context,
    carry?: PluginCarry,
    restart?: () => void,
    lockBox?: ServiceLockBox,
  ): Promise<SetupGeneration<PluginCarry>> {
    // 上一代交过来的服务锁：这一代直接接上。
    const inherited = carry?.serviceLock
    if (carry) carry.serviceLock = undefined
    try {
      return await this.run(ctx, carry, inherited, restart, lockBox)
    } catch (error) {
      // 初始化中途失败：继承来的锁不能悬着，别的实例还得能接手面板。
      // 这一代已经接手锁时按 ServiceLock 的路子放：它知道锁是不是还在手上，
      // 直接放掉继承来的那把会让 ServiceLock 手里留着一把已经放掉的锁。
      if (lockBox?.service?.held) await lockBox.service.release()
      else await releaseInheritedLock(inherited)
      throw error
    } finally {
      // 这一代已经接手（或已经放掉）继承来的锁：交接盒里不再留它。
      if (inherited && lockBox?.lock === inherited) lockBox.lock = undefined
    }
  },

  /**
   * 跑一代插件初始化。
   *
   * @param inherited 上一代交过来的面板服务锁。
   */
  async run(
    ctx: Plugin.Context,
    carry: PluginCarry | undefined,
    inherited: FileLock | undefined,
    restart: (() => void) | undefined,
    lockBox: ServiceLockBox | undefined,
  ): Promise<SetupGeneration<PluginCarry>> {
    const boot = await bootstrapRuntime(ctx)
    if (!boot) {
      // 配置读不出来：继承来的锁不能悬着，别的实例还得能接手面板。
      await releaseInheritedLock(inherited)
      return { dispose: async () => {} }
    }
    const { config, controller, logger, home, version } = boot

    if (
      config.access.allow.groups.length === 0 &&
      config.access.allow.users.length === 0 &&
      !config.access.allowAllWhenEmpty
    ) {
      logger.warn(
        "未配置放行目标，插件不会响应任何消息（请在 config/config.json 里配置 access.allow）",
      )
    }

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

    // 这一代的共享状态：卸载标记、冷却时间、在途状态与定时器都放这里。
    const state: InstanceState = { disposed: false, retryNotBefore: 0 }
    // 实例登记：持锁者卸载时据此判断进程里还有没有别人。
    const instanceToken = {}

    // 聊天归属：每个聊天一把锁，谁持有谁处理这个聊天。
    const ownership = new ChatOwnership({
      home: home.directory,
      logger,
      onLost: async (target) => {
        // 聊天锁易主：这个聊天不再由本实例处理。
        logger.warn(`已让出聊天：${targetKey(target)}`)
        // 这一轮可能还在上游跑：先把在途状态存下来，接手方才接得住。
        // 必须在放锁之前写完：放锁之后接手方随时会来。
        await state.currentManager?.handoverChat(target).catch((error: unknown) => {
          logger.warn(`保存让出聊天的在途状态失败：${targetKey(target)}`, error)
        })
      },
    })
    // 专用实例：location 就是某个聊天的工作区，这个聊天归它。
    const dedicatedTarget = chatTargetForWorkspace(home.directory, ctx.location.directory)
    const chatRole: ChatRole = dedicatedTarget ? "dedicated" : "generic"

    // 面板服务锁：整机一把，只决定谁对外服务状态面板。
    // 消息消费不再受它约束——消费权由每个聊天的锁决定。
    const serviceLock = new ServiceLock({
      logger,
      // 面板归持锁者：锁放掉时面板也得让出去。
      releasePanel: () => panel.release(instanceToken),
      canStart: () => !state.disposed,
      onLockGone: (reason) => {
        // 锁真的易主：冷却一个周期，别原地重试打转。
        if (reason === "compromised") state.retryNotBefore = Date.now()
        // 锁空出来了：同进程里的其它实例可以立刻来接手面板。
        notifyLockReleased()
      },
    })
    // 交接盒记下这一代的服务锁：初始化中途失败时按它的口径放锁。
    if (lockBox) lockBox.service = serviceLock
    // 重启继承：上一代把面板服务锁交过来了，直接接上。
    // 锁没空出来，同进程的其它实例就抢不走这一代的面板。
    if (inherited && !serviceLock.adopt(inherited)) {
      // 锁已经易主：接过来只是一把废锁，放掉并通知别的实例接手。
      await releaseInheritedLock(inherited)
    }
    // 状态面板：默认开启，自带 HTTP 服务，只监听本机。
    // 面板端口是全局唯一的，面板归进程所有：只有持有机器级锁的实例对外服务。
    const panelRuntime = new PanelRuntime({
      config,
      home,
      logger,
      version,
      ...(config.agent ? { agent: config.agent } : {}),
      lockHeld: () => serviceLock.isHeld,
    })

    const { cleanup, dispose } = registerCleanupSteps({
      logger,
      state,
      ownership,
      panel,
      instanceToken,
      unsubscribeLevel,
      controller,
      serviceLock,
      lease,
    })

    await disposePreviousInstance(previous, logger)

    // 保活心跳先起来：等面板的实例也得活着，持有者退出后才能接管。
    // OpenCode 按 location 统计会话活动，空闲太久会把插件卸载掉。
    const keepAlive = new KeepAlive(ctx, config, logger)
    cleanup.add("停止保活心跳", () => keepAlive.dispose(), CleanupOrder.keepAlive)
    keepAlive.start()

    const ensurePanel = createEnsurePanel({
      ctx,
      controller,
      panelRuntime,
      panel,
      instanceToken,
      logger,
      state,
      ...(carry ? { carry } : {}),
      ...(restart ? { restart } : {}),
    })

    const runtimeStart = createRuntimeStart({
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
      state,
      serviceLock,
      ...(carry ? { carry } : {}),
    })
    const setupRuntime = (): Promise<void> => runtimeStart.run()

    // 面板服务锁：整机只有一个实例对外服务 7391 面板。
    registerServiceClaimTimer({ logger, serviceLock, state, ensurePanel, cleanup })

    // 每个实例都自己搭运行时、自己连 NapCat：消息按聊天归属过滤，
    // 不再靠整机锁决定谁能消费消息。
    await setupRuntime().catch((error: unknown) => {
      // 初始化失败交给上面的定时器重试，不让插件加载整个失败。
      logger.error("初始化机器人运行时失败，稍后重试", error)
    })
    // 专用实例（location 就是某个聊天的工作区）直接认领自己的聊天。
    // 不 await：抢不到就持续重试，启动不能被等锁拖住。
    if (dedicatedTarget) {
      claimDedicatedChat(dedicatedTarget, {
        logger,
        ownership,
        manager: () => state.currentManager,
        canContinue: () => !state.disposed,
        cleanup,
      })
    }
    // 面板服务锁：谁拿到谁对外服务 7391 面板。
    const claimed = await serviceLock.claim().catch((error: unknown) => {
      logger.error("抢占面板服务锁失败，稍后重试", error)
      return false
    })
    if (claimed) {
      // 面板起不来不影响消息消费。
      void ensurePanel()
    }

    // 被接管或卸载的实例不算加载成功：它已经交棒给别的实例了。
    if (!state.disposed) {
      logLoaded(logger, config, ownership, serviceLock)
    }

    return {
      dispose,
      carry: carryOut,
      // 面板重启时把在途状态与面板服务锁交给下一代：
      // 卸载会清掉这些状态，也会把锁放掉。
      handover: createHandover({ serviceLock, state, logger, carryOut, lockBox }),
    }
  },
}

/**
 * 记下插件加载完成。
 *
 * 被接管或卸载的实例不算加载成功：它已经交棒给别的实例了。
 */
function logLoaded(
  logger: Logger,
  config: QQBotConfig,
  ownership: ChatOwnership,
  serviceLock: ServiceLock,
): void {
  logger.info("插件已加载", {
    allowGroups: config.access.allow.groups,
    allowUsers: config.access.allow.users,
    napcat: redactUrl(config.napcat.url),
    agent: config.agent ?? "(默认)",
    chats: ownership.ownedTargets().map(targetKey),
    panel: serviceLock.held,
  })
}

/**
 * 造一代插件的交接回调。
 *
 * 面板服务锁与在途状态都在这里交出去：卸载会清掉这些状态，也会把锁放掉。
 */
function createHandover(options: {
  serviceLock: ServiceLock
  state: InstanceState
  logger: Logger
  carryOut: PluginCarry
  lockBox?: ServiceLockBox
}): () => Promise<void> {
  const { serviceLock, state, logger, carryOut, lockBox } = options
  return async () => {
    // 面板服务锁交给下一代：锁不空出来，同进程的其它实例就抢不走面板。
    const lock = serviceLock.handOver()
    if (lock) {
      carryOut.serviceLock = lock
      // 交接途中总有一处拿着它：下一代没起来时，插件卸载还能把它放掉。
      if (lockBox) lockBox.lock = lock
    }
    if (!state.currentManager) return
    try {
      const states = await state.currentManager.exportHandover()
      if (states.length > 0) carryOut.handover = states
    } catch (error) {
      logger.warn("导出在途状态失败，重启后这批消息要重新排队", error)
    }
  }
}

export default Plugin.define({
  id: "opencode-qq-bot",
  async setup(ctx) {
    // 重启入口由面板调用：先卸载当前一代，再用最新配置重新初始化。
    let restart: () => void = () => {}
    // 面板服务锁在重启时从一代传到下一代：交接途中没人接手也不会丢。
    const lockBox: ServiceLockBox = {}
    const lifecycle = new RestartableSetup<PluginCarry>((carry) =>
      initializer.initialize(ctx, carry, () => restart(), lockBox),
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
    return async () => {
      await lifecycle.dispose()
      // 兜底：还有没交接出去的锁，交回给别的实例。
      const lock = lockBox.lock
      lockBox.lock = undefined
      await releaseInheritedLock(lock)
    }
  },
})
