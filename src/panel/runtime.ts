import type { QQBotConfig } from "../config"
import type { BotHome } from "../home"
import type { Logger } from "../logger"
import type { DiaryScheduler } from "../diary/scheduler"
import type { ChatOverrides } from "../overrides"
import type { QQClient } from "../naplink/client"
import type { SendRateLimiter } from "../rate-limit"
import type { SessionManager } from "../session/manager"
import type { ToolPolicy } from "../tools/policy"
import type { Tracer } from "../trace"

/** 面板对外服务状态。 */
export type PanelState = "starting" | "ready" | "unavailable" | "disabled"

/**
 * 面板能看到的运行时句柄。
 *
 * 插件的运行时是逐步搭起来的（连接、会话、追踪、日记……），
 * 这里把已经就绪的句柄聚在一起，状态快照按需取用。
 */
export interface PanelHandles {
  /** NapCat 连接。 */
  client?: QQClient
  /** 会话管理。 */
  manager?: SessionManager
  /** 出站限流。 */
  limiter?: SendRateLimiter
  /** 调用链追踪。 */
  tracer?: Tracer
  /** 日记调度。 */
  diary?: DiaryScheduler
  /** 工具策略。 */
  policy?: ToolPolicy
  /** 会话行为覆盖。 */
  overrides?: ChatOverrides
}

export class PanelRuntime {
  /** 进程启动时间（毫秒）。 */
  readonly startedAt = Date.now()
  /** 插件版本。 */
  readonly version: string
  /** 生效中的配置。 */
  config: QQBotConfig
  /** 机器人工作目录。 */
  home: BotHome
  /** 日志器。 */
  logger: Logger
  /** 面板对外服务状态。 */
  panelState: PanelState = "starting"
  /** 面板不可用的原因。 */
  panelReason?: string
  /** 本实例是否还持有机器级锁：面板据此说明自己是否已经不该对外服务。 */
  readonly lockHeld: () => boolean
  /** `opencode.json` 里的 agent，只读展示。 */
  readonly agent?: string
  /** 已经就绪的运行时句柄。 */
  readonly handles: PanelHandles = {}

  constructor(options: {
    config: QQBotConfig
    home: BotHome
    logger: Logger
    version: string
    agent?: string
    lockHeld: () => boolean
  }) {
    this.config = options.config
    this.home = options.home
    this.logger = options.logger
    this.version = options.version
    this.lockHeld = options.lockHeld
    if (options.agent) this.agent = options.agent
  }

  /**
   * 登记已经就绪的运行时句柄。
   *
   * 运行时是逐步搭起来的：就绪一个登记一个，面板按需取用，
   * 没搭好的部分就是 undefined，不会读到半成品。
   *
   * @param handles 这一轮就绪的句柄。
   */
  attach(handles: PanelHandles): void {
    Object.assign(this.handles, handles)
  }
}
