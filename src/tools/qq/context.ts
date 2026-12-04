import type { Plugin } from "@opencode/plugin"
import { isTargetAllowed } from "../../access"
import { type ChatTarget, targetKey, targetLabel } from "../../chat"
import type { QQBotConfig } from "../../config"
import type { DiaryStore } from "../../diary/store"
import type { CollectionStore, RecentImages } from "../../emoji/collection"
import type { FavoriteIndex } from "../../emoji/favorite-index"
import type { FavoriteStore } from "../../emoji/favorites"
import type { Logger } from "../../logger"
import type { OutboundMedia } from "../../media-path"
import { messageIdOf } from "../../messaging/send"
import type { QQClient } from "../../naplink/client"
import type { ChatOverrides } from "../../overrides"
import { modelSendScope, type RateLimitVerdict, type SendRateLimiter } from "../../rate-limit"
import type { SensitiveChecker } from "../../sensitive"
import type { SessionManager } from "../../session/manager"
import type { Tracer } from "../../trace"
import type { UserStore } from "../../user/store"
import type { ChatWorkspaces } from "../../workspace"
import { QQ_REQUEST_REPLY_TOOL } from "../names"
import { text, type ToolResult } from "./result"

/** 工具编辑器的类型。 */
export type ToolEditor = Parameters<Parameters<Plugin.Context["tool"]["transform"]>[0]>[0]

export interface ToolDeps {
  ctx: Plugin.Context
  config: QQBotConfig
  logger: Logger
  manager: SessionManager
  client: QQClient
  /** 收藏表情读写，供 qq_send_sticker 使用。 */
  favorites: FavoriteStore
  /** 收藏表情编号索引，供 qq_send_sticker 与 qq_favorite_list 使用。 */
  favoriteIndex: FavoriteIndex
  /** 本机收集的表情清单，供 qq_collect_sticker 使用。 */
  collection: CollectionStore
  /** 各聊天最近收到的图片，供 qq_collect_sticker 找素材。 */
  recentImages: RecentImages
  /** 出站限流器，所有发送类工具共用一个实例。 */
  limiter: SendRateLimiter
  /** 出站敏感信息检查，命中时整条消息不发送。 */
  sensitive: SensitiveChecker
  /** 每个聊天各自的工作目录、媒体存储与出站白名单。 */
  workspaces: ChatWorkspaces
  /** 日记读写，供 qq_diary_* 使用；不传就不注册日记工具。 */
  diary?: DiaryStore
  /** 用户档案与用户画像的存取，供 qq_read_user_md / qq_user_profile / qq_user_profile_write 使用。 */
  users: UserStore
  /** 会话覆盖：决定哪些聊天开着日记。 */
  overrides: ChatOverrides
  /** 调用链追踪器；不传就不记追踪。 */
  tracer?: Tracer
  /**
   * 这个聊天能不能由本实例发送。
   *
   * 归属按聊天判定：实例持有某个聊天的锁，才有权替它发消息。
   */
  canSend?: (target: ChatTarget) => boolean
}

/**
 * QQ 工具共享的运行时上下文。
 *
 * 目标解析、权限闸门、限流与追踪都在这里收口：
 * 每个工具族只管自己的参数校验与业务动作。
 */
export class ToolContext {
  readonly ctx: Plugin.Context
  readonly config: QQBotConfig
  readonly logger: Logger
  readonly manager: SessionManager
  readonly client: QQClient
  readonly limiter: SendRateLimiter
  readonly sensitive: SensitiveChecker
  readonly workspaces: ChatWorkspaces
  readonly tracer?: Tracer
  private readonly canSend?: (target: ChatTarget) => boolean
  /** 同一次工具调用拆出的多段共用一个操作 id。 */
  private operationSeq = 0

  constructor(deps: ToolDeps) {
    this.ctx = deps.ctx
    this.config = deps.config
    this.logger = deps.logger
    this.manager = deps.manager
    this.client = deps.client
    this.limiter = deps.limiter
    this.sensitive = deps.sensitive
    this.workspaces = deps.workspaces
    this.tracer = deps.tracer
    this.canSend = deps.canSend
  }

  /** 按会话角色取这个聊天的出站媒体范围：只有 owner/admin 能碰整个工作区。 */
  outboundFor(sessionID: string, target: ChatTarget): OutboundMedia {
    return this.workspaces.outboundFor(target, this.manager.currentRole(sessionID))
  }

  /** 解析这个会话对应的聊天目标；不在放行名单里就拒绝。 */
  requireTarget(sessionID: string): ChatTarget | undefined {
    const target = this.manager.targetForSession(sessionID)
    if (!target) return undefined
    if (!isTargetAllowed(this.config.access, target, this.config.ownerQQ)) {
      this.logger.warn(`${targetLabel(target)} 已不在放行名单里，拒绝工具调用`)
      return undefined
    }
    return target
  }

  /**
   * 只给 owner 用的工具：角色不够就拒绝。
   *
   * owner 与 admin 共用 admin 配置档，只靠配置里的 deny 收不住
   * 「admin 也能用日记」这类要求，所以这类工具在工具层再按角色判一次。
   */
  requireOwner(sessionID: string, target: ChatTarget): boolean {
    if (this.manager.currentRole(sessionID) === "owner") return true
    this.logger.warn(`${targetLabel(target)} 不是 owner，拒绝工具调用`)
    return false
  }

  /**
   * 发送前的检查：不是聊天属主、没连接都不发。
   *
   * 不是属主说明这个聊天归别的实例管，本实例不该替它回话。
   * 连接断掉时先重连一次，重连不上就明确告诉模型。
   *
   * @returns 可以发送时返回 undefined，否则返回给模型的错误文案。
   */
  async checkSendable(target: ChatTarget): Promise<string | undefined> {
    if (this.canSend && !this.canSend(target)) {
      this.logger.warn(`${targetLabel(target)} 不属于本实例，拒绝发送`)
      return "error: 本实例不是这个聊天的属主（这个聊天归另一个实例管），消息未发送"
    }
    if (!(await this.client.ensureConnected())) {
      this.logger.error("NapCat 未连接，放弃发送")
      return "error: NapCat 未连接，消息未发送；请稍后重试"
    }
    return undefined
  }

  /**
   * 群里发消息前的权限检查。
   *
   * 默认没有发送权限：模型先说明理由才拿得到，权限只在本轮有效。
   * 私聊默认开放，不用申请；选择不回复（`reply=false`）也不需要权限。
   *
   * @returns 可以发送时返回 undefined，否则返回给模型的错误文案。
   */
  checkReplyPermission(sessionID: string, target: ChatTarget): string | undefined {
    if (!this.config.reply.requirePermission) return undefined
    if (target.kind === "private") return undefined
    if (this.manager.canReply(sessionID)) return undefined
    this.logger.warn(
      `${targetLabel(target)} 本轮还没有说明回复理由，拒绝发送`,
      this.traceMeta(sessionID),
    )
    return `error: 本轮还没有说明回复理由。要回复用户，先调用 ${QQ_REQUEST_REPLY_TOOL} 说明为什么要回复；说明之后才能调用 qq_send_message。`
  }

  /**
   * 发送类工具的统一前置：解析目标，并确认本实例可以发送。
   *
   * 返回 `error` 时调用方直接把它交给模型；否则 `target` 一定存在。
   */
  async prepareSend(
    sessionID: string,
  ): Promise<
    { target: ChatTarget; error?: undefined } | { target?: undefined; error: ToolResult }
  > {
    const target = this.requireTarget(sessionID)
    if (!target) return { error: text("error: 当前会话没有绑定 QQ 群聊或私聊") }
    const blocked = await this.checkSendable(target)
    if (blocked) return { error: text(blocked) }
    return { target }
  }

  /**
   * 只读类工具的统一前置：只解析目标，不要求连接可用。
   *
   * 查资料不需要发消息，连接断着也能回答。
   */
  prepareQuery(
    sessionID: string,
  ): { target: ChatTarget; error?: undefined } | { target?: undefined; error: ToolResult } {
    const target = this.requireTarget(sessionID)
    if (!target) return { error: text("error: 当前会话没有绑定 QQ 群聊或私聊") }
    return { target }
  }

  /** 当前轮次的追踪 id，用于把这次发送记进调用链。 */
  traceIdOf(sessionID: string): string | undefined {
    return this.manager.activeTurn(sessionID)?.turn.traceId
  }

  /** 日志里带上追踪 id，方便按一轮排查。 */
  traceMeta(sessionID: string): Record<string, unknown> {
    const traceId = this.traceIdOf(sessionID)
    return traceId ? { trace_id: traceId } : {}
  }

  /** 记一个“回复已发出”的追踪节点。 */
  async traceSent(
    sessionID: string,
    target: ChatTarget,
    attributes: Record<string, unknown>,
  ): Promise<void> {
    const traceId = this.traceIdOf(sessionID)
    if (!traceId) return
    await this.tracer?.record("response_sent", traceId, attributes, targetKey(target))
  }

  /** 记下机器人自己发出的消息 ID，供撤回与重复检测使用。 */
  trackSent(target: ChatTarget, response: unknown): void {
    const messageId = messageIdOf(response)
    if (messageId) this.manager.rememberOutgoing(target, messageId)
  }

  /**
   * 申请一次出站发送许可。
   *
   * 超出每分钟 / 每小时上限时拒绝这次发送，并把原因回给模型，
   * 让它立刻停下，而不是把群刷爆。
   */
  async permit(target: ChatTarget, operation: string): Promise<RateLimitVerdict> {
    const verdict = await this.limiter.acquire(modelSendScope(target), operation)
    if (!verdict.allowed) this.logger.warn(`${targetLabel(target)} 出站限流：${verdict.reason}`)
    return verdict
  }

  /** 限流拒绝时的工具返回值：本轮算已回复，避免模型被反复提醒补发。 */
  refuse(sessionID: string, verdict: RateLimitVerdict, sent = 0, total = 0): ToolResult {
    this.manager.markMessageSent(sessionID)
    const progress = total > 0 ? `（已发送 ${sent}/${total} 条）` : ""
    // 限流拒绝是“请停止发送”，不要因为它允许模型立刻重试。
    return text(`error: ${verdict.reason}${progress}`, { retryable: false })
  }

  /**
   * 出站前的敏感信息检查。
   *
   * 命中时抛错而不是返回 error 文本：发送守卫会因此解除“已发送”标记，
   * 本轮也不会算作已回复，模型可以删掉凭证后立刻重发。
   */
  guardOutbound(target: ChatTarget, content: string): void {
    const verdict = this.sensitive.check(content)
    if (verdict.allowed) return
    const detectors = verdict.hits.map((hit) => hit.detector).join("、")
    this.logger.warn(`${targetLabel(target)} 出站消息包含敏感信息，已拦截：${detectors}`)
    throw new Error(verdict.reason)
  }

  /** 同一次工具调用拆出的多段共用一个操作 id：段与段之间不再额外等间隔。 */
  nextOperation(): string {
    return `send-${++this.operationSeq}`
  }
}
