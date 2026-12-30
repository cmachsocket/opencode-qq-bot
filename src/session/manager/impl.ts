import type { Plugin } from "@opencode/plugin"
import { Mutex } from "async-mutex"
import type { ChatTarget } from "../../chat"
import type { ModelRef, QQBotConfig } from "../../config"
import type { BotHome } from "../../home"
import type { Logger } from "../../logger"
import type { HistoryPosition, HistoryProvider } from "../../naplink/history"
import type { ChatOverrides } from "../../overrides"
import type { Tracer } from "../../trace"
import { HandoverStore } from "../handover"
import type { ChatState, FailureNotifier } from "../storage-schema"
import { writable } from "./state"
import { withStateLock } from "./handover-flow"
import type { ManagerHost } from "./host"

/**
 * 会话管理器的内部状态。
 *
 * 对外的 `SessionManager` 只做转发，真正干活的是各个功能模块里的函数，
 * 它们都以这个对象为第一参数。
 */
export class ManagerImpl implements ManagerHost {
  readonly ctx: Plugin.Context
  readonly config: QQBotConfig
  readonly logger: Logger
  readonly home: BotHome
  readonly history?: HistoryProvider
  readonly notify?: FailureNotifier
  readonly overrides?: ChatOverrides
  readonly tracer?: Tracer
  readonly canWrite?: () => boolean
  readonly ownsChat?: (target: ChatTarget) => boolean
  readonly handoverStore: HandoverStore
  readonly states = new Map<string, ChatState>()
  readonly sessions = new Map<string, ChatState>()
  readonly targetMutexes = new Map<string, Mutex>()
  readonly ensureMutexes = new Map<string, Mutex>()
  readonly verifiedSessions = new Set<string>()
  readonly outgoing = new Map<string, Set<string>>()
  readonly incoming = new Map<string, Set<string>>()
  readonly saveMutex = new Mutex()
  activity: Record<string, number> = {}
  bindingsLoaded: Promise<void> | undefined
  readonly bindingAt = new Map<string, number>()
  readonly unboundAt = new Map<string, number>()
  readonly turnClearedAt = new Map<string, number>()
  readonly inflightAt = new Map<string, number>()
  readonly positions = new Map<string, HistoryPosition>()
  readonly restoredPositions = new Map<string, HistoryPosition>()
  watchdog: ReturnType<typeof setTimeout> | undefined
  /** 每个目标连续失败时是否已提示：只提示一次，恢复处理后由 notifyRecovered 重置。 */
  readonly noticeAt = new Map<string, number>()
  readonly appliedOverrides = new Map<string, { agent?: string; model?: ModelRef }>()
  disposed = false
  writeBlocked = false
  persistRetry: ReturnType<typeof setTimeout> | undefined
  persistRetries = 0
  readonly ensuredDirectories = new Set<string>()

  constructor(options: {
    ctx: Plugin.Context
    config: QQBotConfig
    logger: Logger
    home: BotHome
    history?: HistoryProvider
    notify?: FailureNotifier
    overrides?: ChatOverrides
    tracer?: Tracer
    canWrite?: () => boolean
    ownsChat?: (target: ChatTarget) => boolean
  }) {
    this.ctx = options.ctx
    this.config = options.config
    this.logger = options.logger
    this.home = options.home
    this.history = options.history
    this.notify = options.notify
    this.overrides = options.overrides
    this.tracer = options.tracer
    this.canWrite = options.canWrite
    this.ownsChat = options.ownsChat
    this.handoverStore = new HandoverStore({
      storage: options.ctx.storage,
      logger: options.logger,
      canWrite: () => writable(this),
      withLock: (run, onLockFailure) => withStateLock(this, run, onLockFailure),
    })
  }
}
