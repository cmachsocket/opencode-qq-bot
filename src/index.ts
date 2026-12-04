import { Plugin } from "@opencode/plugin"
import { delay } from "./async"
import { targetKey } from "./chat"
import { Cleanup, CleanupOrder } from "./cleanup"
import { serviceLockPath } from "./file-lock"
import {
  claimInstance,
  notifyLockReleased,
  onLockReleased,
  panelOwner,
  registerInstance,
} from "./instance"
import { KeepAlive } from "./keepalive"
import { closeLogger, flushLogger, setLogLevel } from "./logger"
import { QQClient } from "./naplink/client"
import { knownSecrets } from "./known-secrets"
import { PanelRuntime } from "./panel/runtime"
import { createModelProvider } from "./panel/models"
import { PanelStoppedError } from "./panel/server"
import { createToolNameProvider } from "./panel/tools"
import { RestartableSetup, type SetupGeneration } from "./restartable"
import { redactUrl } from "./sensitive"
import { SessionManager } from "./session/manager"
import { bootstrapRuntime } from "./runtime/bootstrap"
import { buildRuntime } from "./runtime/build"
import { startClaimTimer } from "./runtime/claim"
import { claimDedicatedChat } from "./runtime/chat-claim"
import { ChatOwnership, type ChatRole } from "./runtime/chat-ownership"
import type { PluginCarry } from "./runtime/carry"
import { ServiceLock } from "./runtime/service-lock"
import { RuntimeStart } from "./runtime/start"
import { chatTargetForWorkspace } from "./workspace"

/** 机器人连接被别的实例占用时，多久重试一次接管。 */
const CLAIM_RETRY_MS = 30_000

/**
 * 面板端口被占用时的重试次数与间隔（毫秒）。
 *
 * 手机这类设备上进程会冻结上百秒，重试窗口要盖得住这种停顿，
 * 否则刚让出的端口还没被释放就被判定成"面板起不来"。
 */
const PANEL_RETRY_TIMES = 120
const PANEL_RETRY_INTERVAL_MS = 2_000

/**
 * 已知凭证明文：日志逐行打码与出站拦截都靠它。
 *
 * 除了环境变量与 NapCat 令牌，地址查询串里挂着的 token 也要算进来，
 * 否则它会原样落进日志文件。面板令牌同样算进来：它能进日志文件就等于面板失守。
 */
export { knownSecrets }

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
    const boot = await bootstrapRuntime(ctx)
    if (!boot) return { dispose: async () => {} }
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

    // 卸载标记：初始化途中被接管时立刻置位，让后面的初始化步骤自己停下。
    let disposed = false
    // 失败后的冷却：运行时搭不起来时别再立刻重试，否则会原地打转。
    let retryNotBefore = 0
    // 主动说话的定时器：初始化没走到那一步时也是 undefined。
    let proactiveTimer: ReturnType<typeof setInterval> | undefined
    // 这一代的会话管理器：运行时搭起来之后才有，重启交接靠它导出在途状态。
    let currentManager: SessionManager | undefined
    // 这个实例自己的连接：每个实例一条 NapCat 连接，互不干扰。
    let activeClient: QQClient | undefined
    // 实例登记：持锁者卸载时据此判断进程里还有没有别人。
    const instanceToken = {}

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

    // 面板服务锁：整机一把，只决定谁对外服务状态面板。
    // 消息消费不再受它约束——消费权由每个聊天的锁决定。
    const serviceLock = new ServiceLock({
      logger,
      // 面板归持锁者：锁放掉时面板也得让出去。
      releasePanel: () => panel.release(instanceToken),
      canStart: () => !disposed,
      onLockGone: (reason) => {
        // 锁真的易主：冷却一个周期，别原地重试打转。
        if (reason === "compromised") retryNotBefore = Date.now()
        // 锁空出来了：同进程里的其它实例可以立刻来接手面板。
        notifyLockReleased()
      },
    })
    // 状态面板：默认开启，自带 HTTP 服务，只监听本机。
    // 面板端口是全局唯一的，面板归进程所有：只有持有机器级锁的实例对外服务。
    const panelRuntime = new PanelRuntime({
      config,
      home,
      logger,
      version,
      ...(config.agent ? { agent: config.agent } : {}),
      lockHeld: () => serviceLock.held,
    })

    // 卸载步骤随资源一起登记：初始化还没结束时新实例就会来要清理函数，
    // 那时 dispose 必须已经可用，否则两份实例并存，谁的工具生效全看谁后注册。
    const cleanup = new Cleanup()
    const unregisterInstance = registerInstance(instanceToken)
    cleanup.add("注销实例登记", () => unregisterInstance(), CleanupOrder.lease)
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
          await serviceLock.releaseLock()
        } finally {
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
        await buildRuntime({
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
          ...(carry ? { carry } : {}),
          canContinue: () => !disposed,
          setActiveClient: (client) => {
            activeClient = client
          },
          setCurrentManager: (manager) => {
            currentManager = manager
          },
          setProactiveTimer: (timer) => {
            proactiveTimer = timer
          },
        })
      },
      // 初始化失败还占着服务锁的话，面板就没人服务了；先把锁放掉再往上抛。
      onFailure: async () => {
        // 运行时搭不起来：冷却一个周期，别原地重试打转。
        retryNotBefore = Date.now() + CLAIM_RETRY_MS
        await serviceLock.release()
      },
    })
    const setupRuntime = (): Promise<void> => runtimeStart.run()

    // 面板服务锁：整机只有一个实例对外服务 7391 面板。
    // 先装定时器再抢锁：首次抢锁失败时要保证后面还有重试。
    const claimTimer = startClaimTimer({
      intervalMs: CLAIM_RETRY_MS,
      shouldTry: () => !serviceLock.held && Date.now() >= retryNotBefore,
      claim: () => serviceLock.claim(),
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
        manager: () => currentManager,
        canContinue: () => !disposed,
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
    if (!disposed) {
      logger.info("插件已加载", {
        allowGroups: config.access.allow.groups,
        allowUsers: config.access.allow.users,
        napcat: redactUrl(config.napcat.url),
        agent: config.agent ?? "(默认)",
        chats: ownership.ownedTargets().map(targetKey),
        panel: serviceLock.held,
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
