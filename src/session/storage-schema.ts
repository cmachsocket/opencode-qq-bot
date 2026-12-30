/**
 * 共享存储的键名、限额与纯函数。
 *
 * 这里只有不碰外部状态的东西：解析存储里读出来的 JSON、拼装要写回去的 JSON、
 * 以及判断一份状态还新不新鲜。真正的读写与并发控制在会话管理器里。
 */

import type { ChatTarget } from "../chat"
import type { ModelRef } from "../config"
import type { HistoryPosition } from "../naplink/history"
import { type PromptFile, limitFiles } from "../naplink/render"
import type { WakeReason } from "../overrides"
import type { Role } from "../tools/policy"
import type { Plugin } from "@opencode/plugin"

/** 插件存储里保存会话与目标绑定的键。 */
export const BINDINGS_KEY = "bindings"

/** 插件存储里保存目标最近活跃时间的键。 */
export const ACTIVITY_KEY = "activity"

/** 插件存储里保存每个目标已投递到的消息位置的键。 */
export const POSITIONS_KEY = "positions"

/** 插件存储里保存重启前仍在执行的轮次的键。 */
export const INFLIGHT_KEY = "inflight"

/** 插件存储里保存解绑记录的键：明确解开的绑定不会被旧实例写回来。 */
export const UNBOUND_KEY = "unbound"

/** 单个目标最多缓存的消息条数。 */
export const MAX_BUFFER_TURNS = 100

/** 单个目标最多缓存的文本与附件字节数。 */
export const MAX_BUFFER_BYTES = 32 * 1024 * 1024

/** 每个目标最多记录的消息 ID 数量。 */
export const MAX_TRACKED_MESSAGES = 200

/** 刚投递的一轮还没在上游体现出忙碌状态，先跳过对账避免重复投递。 */
export const SUBMIT_GRACE_MS = 5_000

/** 失败批次最多重试几次；超过次数就丢弃，避免一个目标被永久堵死。 */
export const PENDING_MAX_ATTEMPTS = 3

/** 缓存里还有消息时的兜底轮询间隔：上游结束事件丢了也能把消息放出去。 */
export const RESUME_INTERVAL_MS = 30_000

/** 回合失败且模型一句话都没发出时，补到聊天里的固定文案。 */
export const FAILURE_NOTICE = "⚠️ 暂时无法处理这条消息，请稍后再试。"

/** 回合被中断时的固定文案。 */
export const INTERRUPTED_NOTICE = "⏹️ 已停止"

/** 一轮意外中断后自动续跑时补到聊天里的固定文案。 */
export const RESUME_NOTICE = "⚠️ 上一轮意外中断，正在接着完成。"

/** 连续中断到上限后停止自动续跑的固定文案。 */
export const RESUME_GIVEUP_NOTICE = "⚠️ 这一轮连续中断，已停止自动续跑，请稍后再发一条消息。"

/** 续跑指令：同一会话里让模型接着做没做完的部分。 */
export const RESUME_PROMPT =
  "[续跑] 上一轮执行被意外中断。请从中断处接着完成那一轮：已经做完的部分不要重做，该回的消息照约定发送。"

/** 失败兜底提示的冷却常量：当前实现按「连续失败只提示一次，恢复处理后重置」执行，保留导出以兼容旧调用方。 */
export const FAILURE_NOTICE_INTERVAL_MS = 5 * 60 * 1000

/** 退役会话后的冷却时间：这段时间内不再重建，避免上游整体故障时反复重建会话。 */
export const SESSION_RETIRE_COOLDOWN_MS = 10 * 60 * 1000

/** 共享状态写锁被占用时最多重试几次。 */
export const PERSIST_RETRY_LIMIT = 5

/** 第一次重试等待多久（毫秒），之后按倍数退避。 */
export const PERSIST_RETRY_BASE_MS = 200

/** 重试等待的上限（毫秒）。 */
export const PERSIST_RETRY_MAX_MS = 5_000

/** 共享绑定表最多保留多少条：超出的按写入时间淘汰。 */
export const MAX_BINDINGS = 512

/** 轮次结束记录最多保留多少条：超出的丢掉最旧的。 */
export const MAX_TURN_CLEARED = 256

/** 插件自己往聊天里补话的通道，失败兜底用。 */
export type FailureNotifier = (target: ChatTarget, text: string) => Promise<void>

export function toMillis(value: unknown): number | undefined {
  if (value instanceof Date) return value.getTime()
  if (typeof value === "number") return value
  return undefined
}

/** 存储里的角色是否合法。 */
export function isRole(value: unknown): value is Role {
  return value === "owner" || value === "admin" || value === "member" || value === "proactive"
}

/** 存储里的唤醒原因是否合法。 */
export function isWakeReason(value: unknown): value is WakeReason {
  return (
    value === "private" ||
    value === "all" ||
    value === "mention" ||
    value === "prefix" ||
    value === "at_all" ||
    value === "reply"
  )
}

/** 解析存储里的在途轮次，格式不对时忽略。 */
export function parseInflight(value: unknown): InflightTurn | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const numbers = [record.reminders, record.lastDispatchAt, record.idleAt, record.at]
  if (typeof record.sessionID !== "string" || record.sessionID.length === 0) return undefined
  if (typeof record.atMe !== "boolean" || typeof record.awaitingSend !== "boolean") return undefined
  if (!numbers.every((entry) => typeof entry === "number" && Number.isFinite(entry)))
    return undefined
  return {
    sessionID: record.sessionID,
    ...(isRole(record.role) ? { role: record.role } : {}),
    ...(typeof record.senderId === "string" ? { senderId: record.senderId } : {}),
    atMe: record.atMe,
    ...(isWakeReason(record.wake) ? { wake: record.wake } : {}),
    ...(record.suppress === true ? { suppress: true } : {}),
    ...(record.proactive === true ? { proactive: true } : {}),
    ...(typeof record.traceId === "string" ? { traceId: record.traceId } : {}),
    awaitingSend: record.awaitingSend,
    reminders: record.reminders as number,
    lastDispatchAt: record.lastDispatchAt as number,
    ...(typeof record.turnStartedAt === "number" && Number.isFinite(record.turnStartedAt)
      ? { turnStartedAt: record.turnStartedAt }
      : {}),
    // 续跑预算与 `/stop` 标记：老记录没有这两项，按没续跑过、没喊停处理。
    ...(typeof record.resumeAttempts === "number" && Number.isFinite(record.resumeAttempts)
      ? { resumeAttempts: record.resumeAttempts }
      : {}),
    ...(typeof record.stopRequestedAt === "number" && Number.isFinite(record.stopRequestedAt)
      ? { stopRequestedAt: record.stopRequestedAt }
      : {}),
    idleAt: record.idleAt as number,
    at: record.at as number,
  }
}

/** 存储里的绑定条目：绑定的会话与写入时间。 */
export interface StoredBinding {
  /** 绑定的上游会话。 */
  sessionID: string
  /** 写入时间（毫秒）：跨实例比较新旧，旧实例的滞后写入不会覆盖新绑定。 */
  at: number
}

/**
 * 解析存储里的绑定表。
 *
 * 旧格式只有会话 ID，没有版本，按版本 0 处理；写回时统一升级成新格式。
 */
export function parseBindings(stored: unknown): Map<string, StoredBinding> {
  const entries = new Map<string, StoredBinding>()
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return entries
  for (const [key, value] of Object.entries(stored)) {
    if (typeof value === "string") {
      if (value.length > 0) entries.set(key, { sessionID: value, at: 0 })
      continue
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) continue
    const record = value as { sessionID?: unknown; at?: unknown }
    if (typeof record.sessionID !== "string" || record.sessionID.length === 0) continue
    const at = typeof record.at === "number" && Number.isFinite(record.at) ? record.at : 0
    entries.set(key, { sessionID: record.sessionID, at })
  }
  return entries
}

/** 解析存储里的活跃时间表；时间戳本身就是版本。 */
export function parseActivity(stored: unknown): Map<string, number> {
  const entries = new Map<string, number>()
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return entries
  for (const [key, value] of Object.entries(stored)) {
    if (typeof value !== "number" || !Number.isFinite(value)) continue
    entries.set(key, value)
  }
  return entries
}

/** 解析存储里的消息位置表；位置时间就是版本。 */
export function parsePositions(stored: unknown): Map<string, HistoryPosition> {
  const entries = new Map<string, HistoryPosition>()
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return entries
  for (const [key, value] of Object.entries(stored)) {
    const position = parsePosition(value)
    if (!position) continue
    entries.set(key, position)
  }
  return entries
}

/** 解析存储里的在途轮次表；轮次开始时间就是版本。 */
export function parseInflightTable(stored: unknown): Map<string, InflightTurn> {
  const entries = new Map<string, InflightTurn>()
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return entries
  for (const [key, value] of Object.entries(stored)) {
    const record = parseInflight(value)
    if (!record) continue
    entries.set(key, record)
  }
  return entries
}

/** 解析存储里的解绑记录：目标键 → 被解绑那条绑定的版本。 */
export function parseTombstones(stored: unknown): Map<string, number> {
  const entries = new Map<string, number>()
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return entries
  for (const [key, value] of Object.entries(stored)) {
    if (typeof value !== "number" || !Number.isFinite(value)) continue
    entries.set(key, value)
  }
  return entries
}

/** 两份解绑记录是否一样。 */
export function sameTombstones(left: Map<string, number>, right: Map<string, number>): boolean {
  if (left.size !== right.size) return false
  for (const [key, at] of left) {
    if (right.get(key) !== at) return false
  }
  return true
}

/** 解析存储里的消息位置，格式不对时忽略。 */
export function parsePosition(value: unknown): HistoryPosition | undefined {
  if (!value || typeof value !== "object") return undefined
  const record = value as { id?: unknown; time?: unknown }
  if (typeof record.id !== "string" || record.id.length === 0) return undefined
  if (typeof record.time !== "number" || !Number.isFinite(record.time)) return undefined
  return { id: record.id, time: record.time }
}

/** 存进共享存储的轮次：只留接手时用得到的字段。 */
export function toStoredTurn(turn: Turn): Turn {
  return {
    ...(turn.id ? { id: turn.id } : {}),
    text: turn.text,
    files: turn.files,
    atMe: turn.atMe,
    ...(turn.wake ? { wake: turn.wake } : {}),
    ...(turn.proactive ? { proactive: true } : {}),
    ...(turn.source ? { source: turn.source } : {}),
    ...(turn.role ? { role: turn.role } : {}),
    ...(turn.senderId ? { senderId: turn.senderId } : {}),
    ...(turn.traceId ? { traceId: turn.traceId } : {}),
    ...(turn.suppress ? { suppress: true } : {}),
  }
}

/** 解析存储里的轮次，格式不对时忽略。 */
export function parseStoredTurn(value: unknown): Turn | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (typeof record.text !== "string" || typeof record.atMe !== "boolean") return undefined
  const source = parsePosition(record.source)
  return {
    ...(typeof record.id === "string" ? { id: record.id } : {}),
    text: record.text,
    files: parseStoredFiles(record.files),
    atMe: record.atMe,
    ...(isWakeReason(record.wake) ? { wake: record.wake } : {}),
    ...(record.proactive === true ? { proactive: true } : {}),
    ...(source ? { source } : {}),
    ...(isRole(record.role) ? { role: record.role } : {}),
    ...(typeof record.senderId === "string" ? { senderId: record.senderId } : {}),
    ...(typeof record.traceId === "string" ? { traceId: record.traceId } : {}),
    ...(record.suppress === true ? { suppress: true } : {}),
  }
}

/** 解析存储里的附件列表：只留有 uri 的那些。 */
export function parseStoredFiles(value: unknown): PromptFile[] {
  if (!Array.isArray(value)) return []
  const files: PromptFile[] = []
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue
    const record = item as Record<string, unknown>
    if (typeof record.uri !== "string" || record.uri.length === 0) continue
    files.push(record as unknown as PromptFile)
  }
  return files
}

/** 解析存储里的目标，格式不对时忽略。 */
export function parseStoredTarget(value: unknown): ChatTarget | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const record = value as { kind?: unknown; id?: unknown }
  if (record.kind !== "group" && record.kind !== "private") return undefined
  if (typeof record.id !== "number" || !Number.isInteger(record.id) || record.id <= 0)
    return undefined
  return { kind: record.kind, id: record.id }
}

export interface Turn {
  /** 投递幂等键；重试时保持不变，避免上游重复执行同一轮。 */
  id?: string
  /** 交给模型的文本。 */
  text: string
  /** 图片附件。 */
  files: PromptFile[]
  /** 本轮是否必须回复：私聊、被 @ 或命中唤醒条件时为 true。 */
  atMe: boolean
  /** 触发必回的原因，缺省按被 @ 处理。 */
  wake?: WakeReason
  /** 是否由主动说话心跳发起。 */
  proactive?: boolean
  /** 本轮最后一条 QQ 消息的位置，用来记录已经投递到哪里。 */
  source?: HistoryPosition
  /** 发送者角色；决定这一轮能用哪些工具，缺省按普通成员处理。 */
  role?: Role
  /** 发送者 QQ 号；角色缺失时据此还原，群聊也能确定是谁在说话。 */
  senderId?: string
  /** 调用链追踪 id，用来把这一轮的各个节点串起来。 */
  traceId?: string
  /** 这条消息明确不是在跟机器人说话，不要插话。 */
  suppress?: boolean
}

export interface ChatState {
  target: ChatTarget
  /** 最近一轮的发送者角色；轮次结束后保留，供工具策略继续使用。 */
  role: Role
  sessionID?: string
  /** 等上游空闲后要投递的消息。 */
  buffer: Turn[]
  /** 已经尝试投递但失败的一批：内容与 id 冻结，重试时原样重发。 */
  pending?: Turn
  /** 当前失败批次已经重试的次数；超过上限就丢弃这批。 */
  pendingAttempts: number
  /** 最近一次投递的时间戳（毫秒）。 */
  lastDispatchAt: number
  /** 当前轮次开始投递的时间戳（毫秒）；在途记录的版本。 */
  turnStartedAt?: number
  /** 最近一次上游确认空闲的时间戳（毫秒）。 */
  idleAt: number
  /** 当前轮次的消息，供系统提示注入 @ 提示。 */
  current?: Turn
  /** 当前轮次模型是否还没调用发送工具。 */
  awaitingSend: boolean
  /** 连续提醒次数，防止死循环。 */
  reminders: number
  /** 最近一次真实用户消息的时间戳（毫秒）。 */
  lastUserMessageAt: number
  /** 本次运行是否已经为该目标补过历史。 */
  historyDone?: boolean
  /** 会话是否是在本次运行中新建的。 */
  sessionCreated?: boolean
  /** 最近一次自动退役会话的时间戳（毫秒）。 */
  lastRetireAt: number
  /** 最近一次清空当前轮次的原因与时间，仅供排查。 */
  lastClear?: { reason: string; at: number; role?: Role; traceId?: string }
  /** 本轮是否已批准发送：模型先说明理由才拿到这个权限，轮次结束即失效。 */
  replyAllowed: boolean
  /** 批准发送的理由，仅供日志与排查。 */
  replyReason?: string
  /** 消息收集窗口的截止时间（毫秒）；窗口期间消息先攒着，到点再一起发。 */
  collectUntil?: number
  /** 收集窗口的定时器：到点后关闭窗口并投递攒下的消息。 */
  collectTimer?: ReturnType<typeof setTimeout>
  /** 用户执行过 `/stop`：没有活动轮次时禁止模型再往聊天里发消息。 */
  stopped?: boolean
  /** 本轮已经自动续跑过几次：连续中断到上限就不再续跑。 */
  resumeAttempts: number
  /** 重启或交接后这一轮还没跑完：实例准备就绪后再续跑。 */
  resumeNeeded?: boolean
  /** 最近一次 `/stop` 的时间戳（毫秒）：用户喊停引起的打断不续跑。 */
  stopRequestedAt?: number
}

/** 插件存储接受的值类型。 */
export type StoredJson = Parameters<Plugin.Context["storage"]["set"]>[1]

/** 重启前仍在执行的轮次：只留判定工具权限需要的字段，不保存正文与附件。 */
export interface InflightTurn {
  sessionID: string
  role?: Role
  /** 发送者 QQ 号；角色丢失时据此还原。 */
  senderId?: string
  atMe: boolean
  wake?: WakeReason
  suppress?: boolean
  proactive?: boolean
  traceId?: string
  awaitingSend: boolean
  reminders: number
  lastDispatchAt: number
  /** 轮次开始投递的时间；老记录没有这一项，按 `lastDispatchAt` 算版本。 */
  turnStartedAt?: number
  /** 本轮已经自动续跑过几次：重启后预算不能归零。 */
  resumeAttempts?: number
  /** 最近一次 `/stop` 的时间戳（毫秒）：用户喊停引起的打断不续跑。 */
  stopRequestedAt?: number
  idleAt: number
  at: number
}

/** 角色权限高低：数字越小权限越低。 */
export const ROLE_RANK: Record<Role, number> = {
  proactive: 0,
  member: 1,
  admin: 2,
  owner: 3,
}

export function mergeTurns(turns: readonly Turn[]): Turn {
  // 同一条消息重复投递时只留一份。
  const seen = new Set<string>()
  const unique = turns.filter((turn) => {
    if (!turn.source) return true
    if (seen.has(turn.source.id)) return false
    seen.add(turn.source.id)
    return true
  })
  // 必回原因跟着真正要求回复的那条消息走。
  const wake = unique.find((turn) => turn.atMe && turn.wake)?.wake
  // 追踪 id 跟着这批消息里的第一条走。
  const traceId = unique.find((turn) => turn.traceId)?.traceId
  // 只要有一条要求必回，整批都要回；否则只要有消息不是在跟机器人说话，就不要插话。
  const atMe = unique.some((turn) => turn.atMe)
  const suppress = !atMe && unique.some((turn) => turn.suppress)
  // 批次的位置取最后一条带位置的消息。
  const source = unique.reduce<HistoryPosition | undefined>(
    (latest, turn) => turn.source ?? latest,
    undefined,
  )
  // 一批消息可能来自不同的人：按最低权限执行，避免普通成员的话借到管理员的工具。
  // 主动说话没有人参与，它带进来的上下文同样不可信，权限比普通成员还低。
  // 没有携带角色的轮次不参与比较：调用方会按绑定的聊天补角色，不能在这里直接降成普通成员。
  const known = unique.flatMap((turn) => (turn.role ? [turn.role] : []))
  const role =
    known.length > 0
      ? known.reduce<Role>(
          (lowest, current) => (ROLE_RANK[current] < ROLE_RANK[lowest] ? current : lowest),
          "owner",
        )
      : undefined
  // 整批只有一个发送者时把 QQ 号带上，角色缺失时还能精确还原。
  const senders = new Set(unique.flatMap((turn) => (turn.senderId ? [turn.senderId] : [])))
  const senderId = senders.size === 1 ? senders.values().next().value : undefined
  return {
    // 合并后的批次沿用第一条消息的幂等键，重试时保持一致。
    ...(unique[0]?.id ? { id: unique[0].id } : {}),
    text: unique
      .map((turn) => turn.text.trim())
      .filter((text) => text.length > 0)
      .join("\n"),
    files: limitFiles(unique.flatMap((turn) => turn.files)),
    atMe,
    ...(wake ? { wake } : {}),
    ...(role ? { role } : {}),
    ...(senderId ? { senderId } : {}),
    ...(unique.some((turn) => turn.proactive) ? { proactive: true } : {}),
    ...(traceId ? { traceId } : {}),
    ...(suppress ? { suppress: true } : {}),
    ...(source ? { source } : {}),
  }
}

/** 判断两个模型引用是不是同一个。 */
export function sameModel(left: ModelRef | undefined, right: ModelRef | undefined): boolean {
  if (left === right) return true
  if (!left || !right) return false
  return (
    left.id === right.id && left.providerID === right.providerID && left.variant === right.variant
  )
}

export function turnBytes(turn: Turn): number {
  return (
    turn.text.length * 2 +
    turn.files.reduce((total, file) => total + (file.bytes ?? file.uri.length), 0)
  )
}
