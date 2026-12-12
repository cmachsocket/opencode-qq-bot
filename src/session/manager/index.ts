import type { Plugin } from "@opencode/plugin"
import type { ChatTarget } from "../../chat"
import type { QQBotConfig } from "../../config"
import type { BotHome } from "../../home"
import type { Logger } from "../../logger"
import type { HistoryProvider } from "../../naplink/history"
import type { ChatOverrides } from "../../overrides"
import type { Tracer } from "../../trace"
import type { Role } from "../../tools/policy"
import type { HandoverState } from "../handover"
import type { FailureNotifier, Turn } from "../storage-schema"
import { ManagerImpl } from "./impl"
import { ensureSession } from "./bindings"
import { flushBuffered, enqueue } from "./buffer"
import {
  adoptHandover,
  exportHandover,
  handoverChat,
  takeHandover,
  takeHandoverFor,
  writeHandover,
} from "./handover-flow"
import { handleExecutionEnd, handleIdle, resumeBuffered, resumeInflight } from "./delivery"
import { compactTarget, dispose, proactive, resetTarget, snapshot, stopTarget } from "./lifecycle"
import {
  canReply,
  isKnownMessage,
  isOutgoing,
  markMessageSent,
  rememberIncoming,
  rememberOutgoing,
  requestReply,
  silenceSeconds,
  touch,
} from "./messages"
import { load, restoreInflight } from "./restore"
import { activeTurn, currentRole, currentTurn, isStopped, targetForSession } from "./state"
import { flush } from "./storage"
import { describeTurn, hasActiveTurn } from "./turns"

export {
  FAILURE_NOTICE,
  FAILURE_NOTICE_INTERVAL_MS,
  INTERRUPTED_NOTICE,
  MAX_BUFFER_TURNS,
  PENDING_MAX_ATTEMPTS,
  RESUME_GIVEUP_NOTICE,
  RESUME_INTERVAL_MS,
  RESUME_NOTICE,
  SESSION_RETIRE_COOLDOWN_MS,
  SUBMIT_GRACE_MS,
  type FailureNotifier,
  type Turn,
  mergeTurns,
} from "../storage-schema"

export { type HandoverState } from "../handover"

/**
 * 管理 QQ 群聊/私聊与 OpenCode 会话的映射。
 *
 * 一个目标固定对应一个会话，一个会话只能绑定一个目标；
 * 会话忙碌时新到的消息先缓存，等会话真正空闲之后再合并成新的一轮 prompt 发进去。
 *
 * 实现拆在同目录的各个模块里：这个类只做对外的转发。
 */
export class SessionManager {
  private readonly impl: ManagerImpl

  constructor(
    ctx: Plugin.Context,
    config: QQBotConfig,
    logger: Logger,
    /** 机器人固定服务的工作目录，所有 QQ 会话都建在这里。 */
    home: BotHome,
    history?: HistoryProvider,
    /** 失败兜底通道；不传就只写日志。 */
    notify?: FailureNotifier,
    /** 按聊天覆盖 agent / 模型；不传就只用全局配置。 */
    overrides?: ChatOverrides,
    /** 调用链追踪器；不传就不记追踪。 */
    tracer?: Tracer,
    /** 共享状态的写入准入；返回 false 表示本实例已不独占机器，不再写。 */
    canWrite?: () => boolean,
    /** 单个聊天的写入准入；返回 false 表示这个聊天已经交给别的实例。 */
    ownsChat?: (target: ChatTarget) => boolean,
  ) {
    this.impl = new ManagerImpl({
      ctx,
      config,
      logger,
      home,
      history,
      notify,
      overrides,
      tracer,
      canWrite,
      ownsChat,
    })
  }

  /** 载入上次运行时保存的目标与会话绑定。 */
  async load(): Promise<void> {
    return load(this.impl)
  }

  /** 恢复上次运行中断掉的在途轮次。 */
  async restoreInflight(): Promise<number> {
    return restoreInflight(this.impl)
  }

  /** 把待写入的共享状态落盘。 */
  async flush(): Promise<void> {
    return flush(this.impl)
  }

  /** 会话 ID 反查目标。 */
  targetForSession(sessionID: string): ChatTarget | undefined {
    return targetForSession(this.impl, sessionID)
  }

  /** 当前轮次的消息。 */
  currentTurn(sessionID: string): Turn | undefined {
    return currentTurn(this.impl, sessionID)
  }

  /** 该会话当前生效的发送者角色；有在途轮次时以轮次为准。 */
  currentRole(sessionID: string): Role {
    return currentRole(this.impl, sessionID)
  }

  /**
   * 正在执行的 QQ 轮次：目标、轮次本身与发送者角色。
   *
   * 没有轮次（TUI 里人工驱动）或会话没有绑定 QQ 目标时返回 undefined。
   */
  activeTurn(
    sessionID: string,
  ): { target: ChatTarget; turn: Turn; role: Role; replied: boolean } | undefined {
    return activeTurn(this.impl, sessionID)
  }

  /**
   * 这个会话是否被 `/stop` 停过。
   *
   * 没有活动轮次时用它拦住发送：上游那一轮可能还在跑，`/stop` 之后不该再发消息。
   */
  isStopped(sessionID: string): boolean {
    return isStopped(this.impl, sessionID)
  }

  /** 导出所有聊天的在途状态。 */
  async exportHandover(): Promise<HandoverState[]> {
    return exportHandover(this.impl)
  }

  /** 把在途状态写进共享存储。 */
  async writeHandover(
    states: readonly HandoverState[],
    options: { unowned?: "skip" | "keep" } = {},
  ): Promise<void> {
    return writeHandover(this.impl, states, options)
  }

  /** 交出一个聊天的在途状态。 */
  async handoverChat(target: ChatTarget): Promise<void> {
    return handoverChat(this.impl, target)
  }

  /** 取走全部聊天的交接状态。 */
  async takeHandover(): Promise<HandoverState[]> {
    return takeHandover(this.impl)
  }

  /**
   * 取走一个聊天的交接状态：认领到聊天之后单独接手它。
   *
   * 只影响这一个聊天，别的聊天留在存储里等各自的属主。
   *
   * @returns 可以接手的聊天状态；没有记录或已过期时为 undefined。
   */
  async takeHandoverFor(target: ChatTarget): Promise<HandoverState | undefined> {
    return takeHandoverFor(this.impl, target)
  }

  /** 接手别的实例交出来的在途轮次。 */
  async adoptHandover(handover: readonly HandoverState[]): Promise<number> {
    return adoptHandover(this.impl, handover)
  }

  /** 重置一个聊天：解绑会话并丢掉排队中的消息。 */
  async resetTarget(target: ChatTarget): Promise<{ sessionID?: string; interrupted: boolean }> {
    return resetTarget(this.impl, target)
  }

  /**
   * 停止一个聊天的当前回合：打断上游执行，并丢掉排队中的消息。
   *
   * 会话与历史都保留，下一条消息接着原会话继续。
   */
  async stopTarget(
    target: ChatTarget,
  ): Promise<{ interrupted: boolean; dropped: number; droppedPending: boolean }> {
    return stopTarget(this.impl, target)
  }

  /** 压缩一个聊天的会话上下文。 */
  async compactTarget(
    target: ChatTarget,
  ): Promise<{ compacted: boolean; reason?: "no-session" | "busy" | "failed" }> {
    return compactTarget(this.impl, target)
  }

  /** 所有聊天的当前状态快照。 */
  snapshot(): Array<{
    target: ChatTarget
    sessionID?: string
    busy: boolean
    buffered: number
    pending: boolean
    /** 消息收集窗口的截止时间（毫秒）；有值说明还在攒消息。 */
    collectUntil?: number
  }> {
    return snapshot(this.impl)
  }

  /** 这个会话有没有正在执行的轮次。 */
  hasActiveTurn(sessionID: string): boolean {
    return hasActiveTurn(this.impl, sessionID)
  }

  /** 这个会话当前轮次的快照。 */
  describeTurn(sessionID: string): Record<string, unknown> {
    return describeTurn(this.impl, sessionID)
  }

  /** 记录一条机器人发出的消息已经送达。 */
  markMessageSent(sessionID: string): void {
    return markMessageSent(this.impl, sessionID)
  }

  /**
   * 模型申请本轮的发送权限。
   *
   * 默认不给发送权限：模型得先说明为什么回复，拿到权限后才能调用发送工具。
   * 权限只在本轮有效，轮次结束就失效。
   *
   * @returns 是否批准。会话没有绑定或已经有权限时不算失败。
   */
  requestReply(sessionID: string, reason: string): { granted: boolean; reason: string } {
    return requestReply(this.impl, sessionID, reason)
  }

  /** 这个会话当前有没有发送权限。 */
  canReply(sessionID: string): boolean {
    return canReply(this.impl, sessionID)
  }

  /** 记录一条机器人发出的消息，撤回工具只能操作这些消息。 */
  rememberOutgoing(target: ChatTarget, messageId: string): void {
    return rememberOutgoing(this.impl, target, messageId)
  }

  /** 判断消息是否是机器人发出的。 */
  isOutgoing(target: ChatTarget, messageId: string): boolean {
    return isOutgoing(this.impl, target, messageId)
  }

  /**
   * 记录一条收到的消息，语音转写工具只能操作这些消息。
   *
   * 返回该 ID 是否首次出现，用于忽略 NapCat 重连后重放的同一条消息。
   */
  rememberIncoming(target: ChatTarget, messageId: string): boolean {
    return rememberIncoming(this.impl, target, messageId)
  }

  /**
   * 判断消息是否是本轮见过的。
   */
  isKnownMessage(target: ChatTarget, messageId: string): boolean {
    return isKnownMessage(this.impl, target, messageId)
  }

  /** 记录一次真实用户消息的时间。 */
  touch(target: ChatTarget): void {
    return touch(this.impl, target)
  }

  /** 距上次用户消息的沉默时长（秒）。 */
  silenceSeconds(target: ChatTarget): number {
    return silenceSeconds(this.impl, target)
  }

  /** 收到一条消息：先入队，再尝试投递；上游忙时留在队列里。 */
  async enqueue(target: ChatTarget, turn: Turn): Promise<void> {
    return enqueue(this.impl, target, turn)
  }

  /** 会话空闲下来时把攒着的消息合并成新的一轮。 */
  async handleIdle(
    sessionID: string,
    background: ReadonlyArray<{ sessionID: string }> = [],
  ): Promise<void> {
    return handleIdle(this.impl, sessionID, background)
  }

  /** 上游那一轮结束时收尾。 */
  async handleExecutionEnd(sessionID: string, reason: string, detail?: string): Promise<void> {
    return handleExecutionEnd(this.impl, sessionID, reason, detail)
  }

  /** 把缓存的消息重新投出去。 */
  async resumeBuffered(): Promise<void> {
    return resumeBuffered(this.impl)
  }

  /** 重启或交接后把没能跑完的轮次接着跑；返回续跑的次数。 */
  async resumePending(): Promise<number> {
    return resumeInflight(this.impl)
  }

  /** 释放资源：停掉兜底定时器。 */
  dispose(): void {
    return dispose(this.impl)
  }

  /** 立刻把某个会话缓存的消息投出去。 */
  async flushBuffered(sessionID: string): Promise<void> {
    return flushBuffered(this.impl, sessionID)
  }

  /** 找到（或建立）目标对应的会话。 */
  ensureSession(target: ChatTarget): Promise<string | undefined> {
    return ensureSession(this.impl, target)
  }

  /** 主动说一句话。 */
  async proactive(target: ChatTarget, text: string): Promise<void> {
    return proactive(this.impl, target, text)
  }
}
