import type { Plugin } from "@opencode/plugin"
import type { Mutex } from "async-mutex"
import type { ChatTarget } from "../../chat"
import type { ModelRef, QQBotConfig } from "../../config"
import type { BotHome } from "../../home"
import type { Logger } from "../../logger"
import type { HistoryPosition, HistoryProvider } from "../../naplink/history"
import type { ChatOverrides } from "../../overrides"
import type { Tracer } from "../../trace"
import type { HandoverStore } from "../handover"
import type { ChatState, FailureNotifier } from "../storage-schema"

/**
 * 会话管理器内部状态的持有者。
 *
 * 各个功能模块的函数都以它为第一参数：模块之间只通过这个对象打交道，
 * 不互相持有引用，因此拆分后的模块依赖是单向的。
 */
export interface ManagerHost {
  readonly ctx: Plugin.Context
  readonly config: QQBotConfig
  readonly logger: Logger
  /** 机器人固定服务的工作目录，所有 QQ 会话都建在这里。 */
  readonly home: BotHome
  readonly history?: HistoryProvider
  /** 失败兜底通道；不传就只写日志。 */
  readonly notify?: FailureNotifier
  /** 按聊天覆盖 agent / 模型；不传就只用全局配置。 */
  readonly overrides?: ChatOverrides
  /** 调用链追踪器；不传就不记追踪。 */
  readonly tracer?: Tracer
  /** 共享状态的写入准入；返回 false 表示本实例已不独占机器，不再写。 */
  readonly canWrite?: () => boolean
  /** 单个聊天的写入准入；返回 false 表示这个聊天已经交给别的实例。 */
  readonly ownsChat?: (target: ChatTarget) => boolean
  /** 交接状态在共享存储里的读写。 */
  readonly handoverStore: HandoverStore
  /** 目标与聊天状态；键是目标键。 */
  readonly states: Map<string, ChatState>
  /** 会话与聊天状态；键是会话 ID。 */
  readonly sessions: Map<string, ChatState>
  readonly targetMutexes: Map<string, Mutex>
  readonly ensureMutexes: Map<string, Mutex>
  readonly verifiedSessions: Set<string>
  readonly outgoing: Map<string, Set<string>>
  readonly incoming: Map<string, Set<string>>
  readonly saveMutex: Mutex
  activity: Record<string, number>
  bindingsLoaded: Promise<void> | undefined
  /** 每个目标的绑定版本：最后一次改绑的时间（毫秒）。 */
  readonly bindingAt: Map<string, number>
  /** 明确解绑的目标：被解绑那条绑定的版本，写回时据此删掉存储里不比它新的条目。 */
  readonly unboundAt: Map<string, number>
  /** 轮次结束的目标：那一轮的版本，写回时据此删掉存储里不比它新的在途记录。 */
  readonly turnClearedAt: Map<string, number>
  /** 每个目标的在途版本下限：在途记录靠版本比较新旧，版本必须单调递增。 */
  readonly inflightAt: Map<string, number>
  /** 每个目标已经投递到的位置。 */
  readonly positions: Map<string, HistoryPosition>
  /** 启动时读到的位置快照，用于补齐重启期间错过的消息。 */
  readonly restoredPositions: Map<string, HistoryPosition>
  /** 兜底轮询定时器：上游结束事件丢失时把缓存的消息投出去。 */
  watchdog: ReturnType<typeof setTimeout> | undefined
  /** 每个目标是否已经补过失败提示：连续失败只提示一次，恢复处理后再重置。 */
  readonly noticeAt: Map<string, number>
  /** 每个会话已经应用过的 agent / 模型覆盖，避免每条消息都切一次。 */
  readonly appliedOverrides: Map<string, { agent?: string; model?: ModelRef }>
  disposed: boolean
  /** 已经因为失去机器锁而停止写共享状态：只告警一次。 */
  writeBlocked: boolean
  /** 写锁没拿到时排的延迟重试。 */
  persistRetry: ReturnType<typeof setTimeout> | undefined
  /** 已经重试过几次：超过上限就放弃，等下一次业务触发。 */
  persistRetries: number
  /** 已经建过盘的聊天目录。 */
  readonly ensuredDirectories: Set<string>
}
