/**
 * 运行时搭建：把机器人这一侧要用的东西装起来。
 *
 * 角色设定、NapCat 连接、会话管理器、工具策略、日记、表情这些都在这里
 * 组装成一份共享运行时，再按 location 注册本地的工具与钩子。
 */

import type { Plugin } from "@opencode/plugin"
import { Cleanup } from "../cleanup"
import type { QQBotConfig } from "../config"
import type { ConfigController } from "../config/live"
import type { BotHome } from "../home"
import type { InstanceLease } from "../instance"
import type { PanelRuntime } from "../panel/runtime"
import type { SessionManager } from "../session/manager"
import type { ChatOwnership, ChatRole } from "./chat-ownership"
import type { PluginCarry } from "./carry"
import { createDiaryPart } from "./diary-setup"
import { createLocalPart } from "./local-setup"
import { createMessageRouter } from "./message-router"
import { startMediaCleanup } from "./media-cleanup"
import { startProactive } from "./proactive"
import { createSessionPart } from "./session-setup"
import { createCoreServices } from "./services"

export interface RuntimeBuildOptions {
  ctx: Plugin.Context
  config: QQBotConfig
  logger: import("../logger").Logger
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
  setActiveClient: (client: import("../naplink/client").QQClient | undefined) => void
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

  const services = await createCoreServices({
    config,
    logger,
    home,
    controller,
    cleanup,
    panelRuntime,
    setActiveClient: options.setActiveClient,
  })

  const session = await createSessionPart({
    ctx,
    config,
    logger,
    home,
    services,
    ownership,
    chatRole,
    lease,
    cleanup,
    panelRuntime,
    ...(options.carry ? { carry: options.carry } : {}),
    canContinue: options.canContinue,
    setCurrentManager: options.setCurrentManager,
  })
  // 途中被卸载或被接管：后面的步骤不要再往下走。
  if (!session) return
  const { manager } = session

  // 媒体与工作目录的定期清理：跟在会话事件订阅之后登记，
  // 卸载时两者的先后顺序与原来一致。
  startMediaCleanup(services, cleanup)

  const diary = createDiaryPart({
    ctx,
    config,
    logger,
    home,
    services,
    ownership,
    cleanup,
    panelRuntime,
  })

  const { commands, replyTo } = await createLocalPart({
    ctx,
    config,
    logger,
    services,
    manager,
    diary,
    ownership,
    cleanup,
  })

  const router = createMessageRouter({
    ctx,
    config,
    logger,
    overrides: services.overrides,
    manager,
    policy: services.policy,
    ownership,
    chatRole,
    client: services.client,
    tracer: services.tracer,
    diaryCollector: diary.diaryCollector,
    commands,
    replyTo,
    renderContext: services.renderContext,
    recentImages: diary.recentImages,
    noticeStore: services.noticeStore,
  })

  startProactive({
    config,
    logger,
    ownership,
    manager,
    chatRole,
    overrides: services.overrides,
    connection: services.client,
    cleanup,
    setProactiveTimer: options.setProactiveTimer,
  })

  // 日记调度：到点生成当天的日记并推送。定时器随插件一起卸载，
  // 要保证它一直跑需要 experimental.location_idle_timeout: false。
  if (config.diary.enabled) {
    diary.diaryScheduler.start()
  }

  // 工具先注册，模型这一轮就能看到 qq_*；再连 NapCat 开始消费。
  // 工具在搭运行时时就注册好了：模型不会在工具缺位的那一轮开口。
  // 连接前再确认一次：卸载途中不能再连 NapCat。
  if (!options.canContinue()) return
  await router.startConsuming()
  logger.info("机器人已接管，开始接收 QQ 消息")
}
