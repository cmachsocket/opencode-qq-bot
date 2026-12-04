import { mkdirSync } from "node:fs"
import { resolve } from "node:path"
import type { Plugin, StorageScanOptions, StorageScanResult } from "@opencode/plugin"
import type { Location } from "@opencode/schema"
import { SessionMessage } from "@opencode/schema"
import { Mutex } from "async-mutex"
import { isTargetAllowed } from "../access"
import { unrefTimer } from "../async"
import {
  type ChatTarget,
  parseTargetKey,
  targetKey,
  targetLabel,
  targetSessionTitle,
} from "../chat"
import type { ModelRef, QQBotConfig } from "../config"
import type { BotHome } from "../home"
import type { Logger } from "../logger"
import type { HistoryPosition, HistoryProvider } from "../naplink/history"
import { collectWindowMs, type ChatOverrides } from "../overrides"
import type { Tracer } from "../trace"
import { acquireStateLock, type StateLock } from "../state-lock"
import { limitFiles, type PromptFile } from "../naplink/render"
import type { WakeReason } from "../overrides"
import { roleForChat, roleOf, type Role } from "../tools/policy"
import { chatWorkspace } from "../workspace"
import { findSessions, type ListedSession } from "./find"

/** 插件存储里保存会话与目标绑定的键。 */
const BINDINGS_KEY = "bindings"
/** 插件存储里保存目标最近活跃时间的键。 */
const ACTIVITY_KEY = "activity"
/** 插件存储里保存每个目标已投递到的消息位置的键。 */
const POSITIONS_KEY = "positions"
/** 插件存储里保存重启前仍在执行的轮次的键。 */
const INFLIGHT_KEY = "inflight"
/** 插件存储里保存解绑记录的键：明确解开的绑定不会被旧实例写回来。 */
const UNBOUND_KEY = "unbound"
/** 插件存储里保存交接状态的键：旧格式，所有聊天挤在一条记录里。 */
const HANDOVER_KEY = "handover"
/**
 * 交接状态按聊天分键的键前缀：`handover:group:100` 只属于那个聊天。
 *
 * 分键之后各聊天的属主各写各的：谁写都不会盖掉别人的在途状态，
 * 取走也只影响被取的那个聊天。
 */
const HANDOVER_PREFIX = "handover:"
/** 扫描交接状态键时每页取多少条。 */
const HANDOVER_SCAN_LIMIT = 100
/** 扫描交接状态键时最多翻多少页：防止游标异常时一直翻下去。 */
const HANDOVER_SCAN_PAGES = 50
/**
 * 共享状态里的交接记录多久算过期。
 *
 * 记录是卸载时刚写下的，下一个持锁者通常在半分钟内接手。
 * 机器被占住、接班进程迟迟没起来时记录会一直留着：
 * 过期之后不能再拿，那一轮多半早就结束，接着它只会留下一个假的在途轮次。
 */
const HANDOVER_TTL_MS = 5 * 60_000
/** 单个目标最多缓存的消息条数。 */
export const MAX_BUFFER_TURNS = 100
/** 单个目标最多缓存的文本与附件字节数。 */
const MAX_BUFFER_BYTES = 32 * 1024 * 1024
/** 每个目标最多记录的消息 ID 数量。 */
const MAX_TRACKED_MESSAGES = 200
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
/** 同一目标两次失败提示的最小间隔，连续失败不会刷屏。 */
export const FAILURE_NOTICE_INTERVAL_MS = 5 * 60 * 1000
/** 退役会话后的冷却时间：这段时间内不再重建，避免上游整体故障时反复重建会话。 */
export const SESSION_RETIRE_COOLDOWN_MS = 10 * 60 * 1000
/** 交接时等在途投递落地的最长时间（毫秒）。 */
const HANDOVER_WAIT_MS = 3_000
/** 找回历史会话时最多比较几个候选。 */
const SESSION_CANDIDATES = 5
/** 共享状态写锁被占用时最多重试几次。 */
const PERSIST_RETRY_LIMIT = 5
/** 第一次重试等待多久（毫秒），之后按倍数退避。 */
const PERSIST_RETRY_BASE_MS = 200
/** 重试等待的上限（毫秒）。 */
const PERSIST_RETRY_MAX_MS = 5_000
/** 共享绑定表最多保留多少条：超出的按写入时间淘汰。 */
const MAX_BINDINGS = 512
/** 轮次结束记录最多保留多少条：超出的丢掉最旧的。 */
const MAX_TURN_CLEARED = 256

/** 插件自己往聊天里补话的通道，失败兜底用。 */
export type FailureNotifier = (target: ChatTarget, text: string) => Promise<void>
function toMillis(value: unknown): number | undefined {
  if (value instanceof Date) return value.getTime()
  if (typeof value === "number") return value
  return undefined
}

/** 存储里的角色是否合法。 */
function isRole(value: unknown): value is Role {
  return value === "owner" || value === "admin" || value === "member" || value === "proactive"
}

/** 存储里的唤醒原因是否合法。 */
function isWakeReason(value: unknown): value is WakeReason {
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
function parseInflight(value: unknown): InflightTurn | undefined {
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
    idleAt: record.idleAt as number,
    at: record.at as number,
  }
}

/** 存储里的绑定条目：绑定的会话与写入时间。 */
interface StoredBinding {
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
function parseBindings(stored: unknown): Map<string, StoredBinding> {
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
function parseActivity(stored: unknown): Map<string, number> {
  const entries = new Map<string, number>()
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return entries
  for (const [key, value] of Object.entries(stored)) {
    if (typeof value !== "number" || !Number.isFinite(value)) continue
    entries.set(key, value)
  }
  return entries
}

/** 解析存储里的消息位置表；位置时间就是版本。 */
function parsePositions(stored: unknown): Map<string, HistoryPosition> {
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
function parseInflightTable(stored: unknown): Map<string, InflightTurn> {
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
function parseTombstones(stored: unknown): Map<string, number> {
  const entries = new Map<string, number>()
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return entries
  for (const [key, value] of Object.entries(stored)) {
    if (typeof value !== "number" || !Number.isFinite(value)) continue
    entries.set(key, value)
  }
  return entries
}

/** 两份解绑记录是否一样。 */
function sameTombstones(left: Map<string, number>, right: Map<string, number>): boolean {
  if (left.size !== right.size) return false
  for (const [key, at] of left) {
    if (right.get(key) !== at) return false
  }
  return true
}

/** 解析存储里的消息位置，格式不对时忽略。 */
function parsePosition(value: unknown): HistoryPosition | undefined {
  if (!value || typeof value !== "object") return undefined
  const record = value as { id?: unknown; time?: unknown }
  if (typeof record.id !== "string" || record.id.length === 0) return undefined
  if (typeof record.time !== "number" || !Number.isFinite(record.time)) return undefined
  return { id: record.id, time: record.time }
}

/** 存进共享存储的轮次：只留接手时用得到的字段。 */
function toStoredTurn(turn: Turn): Turn {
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

/** 存进共享存储的交接状态。 */
function toStoredState(state: HandoverState): HandoverState {
  return {
    target: state.target,
    ...(state.sessionID ? { sessionID: state.sessionID } : {}),
    ...(state.current ? { current: toStoredTurn(state.current) } : {}),
    awaitingSend: state.awaitingSend,
    reminders: state.reminders,
    lastDispatchAt: state.lastDispatchAt,
    idleAt: state.idleAt,
    buffer: state.buffer.map(toStoredTurn),
    ...(state.pending ? { pending: toStoredTurn(state.pending) } : {}),
    pendingAttempts: state.pendingAttempts,
    ...(state.collectUntil !== undefined ? { collectUntil: state.collectUntil } : {}),
    ...(state.turnStartedAt !== undefined ? { turnStartedAt: state.turnStartedAt } : {}),
    ...(state.historyDone !== undefined ? { historyDone: state.historyDone } : {}),
  }
}

/** 解析存储里的轮次，格式不对时忽略。 */
function parseStoredTurn(value: unknown): Turn | undefined {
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
function parseStoredFiles(value: unknown): PromptFile[] {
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
function parseStoredTarget(value: unknown): ChatTarget | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const record = value as { kind?: unknown; id?: unknown }
  if (record.kind !== "group" && record.kind !== "private") return undefined
  if (typeof record.id !== "number" || !Number.isFinite(record.id)) return undefined
  return { kind: record.kind, id: record.id }
}

/** 解析存储里的交接状态，格式不对时忽略这一条。 */
function parseStoredState(value: unknown): HandoverState | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const target = parseStoredTarget(record.target)
  if (!target) return undefined
  const numbers = [record.reminders, record.lastDispatchAt, record.idleAt, record.pendingAttempts]
  if (!numbers.every((entry) => typeof entry === "number" && Number.isFinite(entry)))
    return undefined
  const current = record.current === undefined ? undefined : parseStoredTurn(record.current)
  const pending = record.pending === undefined ? undefined : parseStoredTurn(record.pending)
  const buffer: Turn[] = []
  if (Array.isArray(record.buffer)) {
    for (const item of record.buffer) {
      const turn = parseStoredTurn(item)
      if (turn) buffer.push(turn)
    }
  }
  return {
    target,
    ...(typeof record.sessionID === "string" ? { sessionID: record.sessionID } : {}),
    ...(current ? { current } : {}),
    awaitingSend: record.awaitingSend === true,
    reminders: record.reminders as number,
    lastDispatchAt: record.lastDispatchAt as number,
    idleAt: record.idleAt as number,
    buffer,
    ...(pending ? { pending } : {}),
    pendingAttempts: record.pendingAttempts as number,
    ...(typeof record.collectUntil === "number" && Number.isFinite(record.collectUntil)
      ? { collectUntil: record.collectUntil }
      : {}),
    ...(typeof record.turnStartedAt === "number" && Number.isFinite(record.turnStartedAt)
      ? { turnStartedAt: record.turnStartedAt }
      : {}),
    ...(record.historyDone === true ? { historyDone: true } : {}),
  }
}

/**
 * 解析存储里的交接记录。
 *
 * 记录是本插件自己写下的，格式不对就整份丢掉：
 * 半个交接状态比没有更糟，接手方会拿到对不上的会话。
 */
function parseHandover(stored: unknown): { at: number; states: HandoverState[] } | undefined {
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return undefined
  const record = stored as { at?: unknown; states?: unknown }
  if (typeof record.at !== "number" || !Number.isFinite(record.at)) return undefined
  if (!Array.isArray(record.states)) return undefined
  const states: HandoverState[] = []
  for (const item of record.states) {
    const state = parseStoredState(item)
    if (state) states.push(state)
  }
  return { at: record.at, states }
}

/**
 * 交接状态的键：每个聊天一条。
 *
 * 分键之后各聊天的属主各写各的：谁写都不会盖掉别人的在途状态，
 * 取走也只影响被取的那个聊天。
 */
function handoverKey(target: ChatTarget): string {
  return `${HANDOVER_PREFIX}${targetKey(target)}`
}

/**
 * 解析按聊天分键的交接记录。
 *
 * 记录是本插件自己写下的，格式不对就整条丢掉：
 * 半个交接状态比没有更糟，接手方会拿到对不上的会话。
 */
function parseHandoverEntry(value: unknown): { at: number; state: HandoverState } | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const record = value as { at?: unknown; state?: unknown }
  if (typeof record.at !== "number" || !Number.isFinite(record.at)) return undefined
  const state = parseStoredState(record.state)
  if (!state) return undefined
  return { at: record.at, state }
}

/** 上游会话是否仍在执行；依据 `time.busy` 是否晚于 `time.idle`。 */
function upstreamRunning(time: unknown): boolean {
  if (!time || typeof time !== "object") return false
  const { busy, idle } = time as { busy?: unknown; idle?: unknown }
  const busyAt = toMillis(busy)
  if (busyAt === undefined) return false
  const idleAt = toMillis(idle)
  return idleAt === undefined || busyAt > idleAt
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

interface ChatState {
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
}

/** 插件存储接受的值类型。 */
type StoredJson = Parameters<Plugin.Context["storage"]["set"]>[1]

/** 重启前仍在执行的轮次：只留判定工具权限需要的字段，不保存正文与附件。 */
interface InflightTurn {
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
  idleAt: number
  at: number
}

/** 实例交接时移交的会话状态。 */
export interface HandoverState {
  /** 这个聊天对应的目标。 */
  target: ChatTarget
  /** 绑定的上游会话。 */
  sessionID?: string
  /** 正在执行的一轮；为空表示上游已经空闲。 */
  current?: Turn
  /** 当前轮次模型是否还没调用发送工具。 */
  awaitingSend: boolean
  /** 连续提醒次数，防止死循环。 */
  reminders: number
  /** 最近一次投递的时间戳（毫秒）。 */
  lastDispatchAt: number
  /** 最近一次上游确认空闲的时间戳（毫秒）。 */
  idleAt: number
  /** 上游还在跑时排队的消息。 */
  buffer: Turn[]
  /** 已经尝试投递但失败的一批。 */
  pending?: Turn
  /** 当前失败批次已经重试的次数。 */
  pendingAttempts: number
  /** 消息收集窗口的截止时间（毫秒）；还没到点就由新实例接着等。 */
  collectUntil?: number
  /** 当前轮次开始投递的时间戳（毫秒）；在途记录的版本，接手后不能倒退。 */
  turnStartedAt?: number
  /** 接手前是否已经补过历史；补过就不用再补一次。 */
  historyDone?: boolean
}

/** 角色权限高低：数字越小权限越低。 */
const ROLE_RANK: Record<Role, number> = {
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
function sameModel(left: ModelRef | undefined, right: ModelRef | undefined): boolean {
  if (left === right) return true
  if (!left || !right) return false
  return (
    left.id === right.id && left.providerID === right.providerID && left.variant === right.variant
  )
}

function turnBytes(turn: Turn): number {
  return (
    turn.text.length * 2 +
    turn.files.reduce((total, file) => total + (file.bytes ?? file.uri.length), 0)
  )
}

/**
 * 管理 QQ 群聊/私聊与 OpenCode 会话的映射。
 *
 * 一个目标固定对应一个会话，一个会话只能绑定一个目标；
 * 会话忙碌时新到的消息先缓存，等会话真正空闲之后再合并成新的一轮 prompt 发进去。
 */
export class SessionManager {
  private readonly states = new Map<string, ChatState>()
  private readonly sessions = new Map<string, ChatState>()
  private readonly targetMutexes = new Map<string, Mutex>()
  private readonly ensureMutexes = new Map<string, Mutex>()
  private readonly verifiedSessions = new Set<string>()
  private readonly outgoing = new Map<string, Set<string>>()
  private readonly incoming = new Map<string, Set<string>>()
  private readonly saveMutex = new Mutex()
  private activity: Record<string, number> = {}
  private bindingsLoaded: Promise<void> | undefined
  /** 每个目标的绑定版本：最后一次改绑的时间（毫秒）。 */
  private readonly bindingAt = new Map<string, number>()
  /** 明确解绑的目标：被解绑那条绑定的版本，写回时据此删掉存储里不比它新的条目。 */
  private readonly unboundAt = new Map<string, number>()
  /** 轮次结束的目标：那一轮的版本，写回时据此删掉存储里不比它新的在途记录。 */
  private readonly turnClearedAt = new Map<string, number>()
  /** 每个目标的在途版本下限：在途记录靠版本比较新旧，版本必须单调递增。 */
  private readonly inflightAt = new Map<string, number>()
  /** 每个目标已经投递到的位置。 */
  private readonly positions = new Map<string, HistoryPosition>()
  /** 启动时读到的位置快照，用于补齐重启期间错过的消息。 */
  private readonly restoredPositions = new Map<string, HistoryPosition>()
  /** 兜底轮询定时器：上游结束事件丢失时把缓存的消息投出去。 */
  private watchdog: ReturnType<typeof setTimeout> | undefined
  /** 每个目标上一次失败提示的时间戳。 */
  private readonly noticeAt = new Map<string, number>()
  /** 每个会话已经应用过的 agent / 模型覆盖，避免每条消息都切一次。 */
  private readonly appliedOverrides = new Map<string, { agent?: string; model?: ModelRef }>()
  private disposed = false
  /** 已经因为失去机器锁而停止写共享状态：只告警一次。 */
  private writeBlocked = false
  /** 写锁没拿到时排的延迟重试。 */
  private persistRetry: ReturnType<typeof setTimeout> | undefined
  /** 已经重试过几次：超过上限就放弃，等下一次业务触发。 */
  private persistRetries = 0

  constructor(
    private readonly ctx: Plugin.Context,
    private readonly config: QQBotConfig,
    private readonly logger: Logger,
    /** 机器人固定服务的工作目录，所有 QQ 会话都建在这里。 */
    private readonly home: BotHome,
    private readonly history?: HistoryProvider,
    /** 失败兜底通道；不传就只写日志。 */
    private readonly notify?: FailureNotifier,
    /** 按聊天覆盖 agent / 模型；不传就只用全局配置。 */
    private readonly overrides?: ChatOverrides,
    /** 调用链追踪器；不传就不记追踪。 */
    private readonly tracer?: Tracer,
    /** 共享状态的写入准入；返回 false 表示本实例已不独占机器，不再写。 */
    private readonly canWrite?: () => boolean,
    /** 单个聊天的写入准入；返回 false 表示这个聊天已经交给别的实例。 */
    private readonly ownsChat?: (target: ChatTarget) => boolean,
  ) {}

  /**
   * 聊天目录是会话的工作目录，创建会话之前必须先落到磁盘上。
   *
   * 目录建过一次就不再重复建：消息热路径上不再有文件系统调用，
   * 只有这个聊天第一次用到时才落一次盘。
   */
  private ensureChatDirectory(target: ChatTarget): void {
    const directory = this.locationFor(target).directory
    if (this.ensuredDirectories.has(directory)) return
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    this.ensuredDirectories.add(directory)
  }

  /** 已经建好的聊天目录。 */
  private readonly ensuredDirectories = new Set<string>()

  /** 每个聊天的会话各自落在自己的工作目录里。 */
  private locationFor(target: ChatTarget): Location.PublicRef {
    const { directory } = chatWorkspace(this.home.directory, target)
    // 目录由聊天目标拼出来，这里只是把字符串还原成品牌类型。
    return { directory: directory as Location.PublicRef["directory"] }
  }

  /** 载入上次运行时保存的目标与会话绑定。 */
  async load(): Promise<void> {
    await this.ensureBindings()
    await this.raiseStoredTurnVersions()
  }

  /**
   * 用存储里已有的在途记录抬高版本下限。
   *
   * 共享表里那条记录的版本是别的实例写下的：本地时钟比它慢时（校时回拨、
   * 虚拟机快照恢复），新一轮的版本必须比它大才盖得住，否则这一轮的在途状态
   * 永远写不进共享表，重启后又按旧记录恢复。
   */
  private async raiseStoredTurnVersions(): Promise<void> {
    const stored = await this.readStored(INFLIGHT_KEY, "读取在途轮次失败")
    if (!stored || typeof stored !== "object" || Array.isArray(stored)) return
    for (const [key, value] of Object.entries(stored)) {
      const target = parseTargetKey(key)
      if (!target || !isTargetAllowed(this.config.access, target, this.config.ownerQQ)) continue
      const record = parseInflight(value)
      if (!record) continue
      this.raiseTurnVersion(target, record.turnStartedAt ?? record.lastDispatchAt)
    }
  }

  /**
   * 恢复重启前仍在执行的轮次。
   *
   * 上游会把没跑完的轮次接着跑；插件这边不恢复的话，模型再调用 QQ 工具
   * 就会被当成「没有轮次」而拒绝。只有上游确实还在执行时才恢复。
   */
  async restoreInflight(): Promise<number> {
    let stored: unknown
    try {
      stored = await this.ctx.storage.get(INFLIGHT_KEY)
    } catch (error) {
      this.logger.warn("读取在途轮次失败", error)
      return 0
    }
    const records =
      stored && typeof stored === "object" && !Array.isArray(stored)
        ? (stored as Record<string, unknown>)
        : {}
    let restored = 0
    for (const [key, value] of Object.entries(records)) {
      const target = parseTargetKey(key)
      if (!target || !isTargetAllowed(this.config.access, target, this.config.ownerQQ)) continue
      const record = parseInflight(value)
      if (!record) continue
      // 存储里的版本就是下限：新一轮的版本必须比它大，时钟回拨也一样。
      // 不管这一轮要不要恢复，下限都得先抬起来。
      this.raiseTurnVersion(target, record.turnStartedAt ?? record.lastDispatchAt)
      const state = this.states.get(targetKey(target))
      // 已经有这一轮的状态（例如刚从上一个实例接手）就不要覆盖。
      if (!state || state.current || state.sessionID !== record.sessionID) continue
      if (!(await this.sessionRunning(record.sessionID))) continue
      const role = record.role ?? this.roleFor(target, record.senderId)
      state.current = {
        text: "",
        files: [],
        atMe: record.atMe,
        role,
        ...(record.senderId ? { senderId: record.senderId } : {}),
        ...(record.wake ? { wake: record.wake } : {}),
        ...(record.proactive ? { proactive: true } : {}),
        ...(record.suppress ? { suppress: true } : {}),
        ...(record.traceId ? { traceId: record.traceId } : {}),
      }
      state.awaitingSend = record.awaitingSend
      state.reminders = record.reminders
      state.lastDispatchAt = record.lastDispatchAt
      state.turnStartedAt = record.turnStartedAt
      state.idleAt = record.idleAt
      state.role = role
      restored += 1
      this.logger.warn(`${targetLabel(target)} 恢复重启前仍在执行的一轮，角色 ${role}`)
    }
    // 老版本或落盘失败时没有记录，但上游确实还在跑：按聊天恢复角色，
    // 至少别让这一轮调用 QQ 工具时被当成「没有轮次」。
    for (const state of this.states.values()) {
      if (!state.sessionID || state.current) continue
      if (records[targetKey(state.target)] !== undefined) continue
      if (!(await this.sessionRunning(state.sessionID))) continue
      const role = this.defaultRole(state.target)
      state.current = { text: "", files: [], atMe: false, role }
      state.role = role
      // 不知道模型是否已经发过，按还没发送处理：否则发送守卫会把第一次发送也拒掉。
      state.awaitingSend = true
      restored += 1
      this.logger.warn(`${targetLabel(state.target)} 上游仍在执行，按 ${role} 恢复这一轮的工具权限`)
    }
    return restored
  }

  private ensureBindings(): Promise<void> {
    this.bindingsLoaded ??= this.readBindings()
    return this.bindingsLoaded
  }

  /** 从插件存储恢复绑定；读取失败只告警，不影响正常使用。 */
  private async readBindings(): Promise<void> {
    // 解绑记录先读：明确解开的绑定恢复出来之后也不该再被写回去。
    const tombstones = parseTombstones(await this.readStored(UNBOUND_KEY, "读取解绑记录失败"))
    for (const [key, at] of tombstones) this.unboundAt.set(key, at)
    let stored: unknown
    try {
      stored = await this.ctx.storage.get(BINDINGS_KEY)
    } catch (error) {
      this.logger.warn("读取会话绑定失败", error)
    }
    let restored = 0
    for (const [key, entry] of parseBindings(stored)) {
      const target = parseTargetKey(key)
      if (!target || !isTargetAllowed(this.config.access, target, this.config.ownerQQ)) continue
      const tombstone = this.unboundAt.get(key)
      if (tombstone !== undefined) {
        // 解绑之后才有的绑定：墓碑过期，清掉后照常恢复。
        if (entry.at > tombstone) this.unboundAt.delete(key)
        // 否则这条绑定已经被明确解开，不能再恢复出来。
        else continue
      }
      if (!this.bindSession(this.state(target), entry.sessionID)) continue
      // 版本沿用存储里的值：写回时不能宣称自己比存储里那条更新。
      this.bindingAt.set(key, entry.at)
      restored += 1
    }
    if (restored > 0) this.logger.debug(`已恢复 ${restored} 个目标的会话绑定`)

    try {
      const activity = await this.ctx.storage.get(ACTIVITY_KEY)
      if (activity && typeof activity === "object" && !Array.isArray(activity)) {
        for (const [key, value] of Object.entries(activity)) {
          const target = parseTargetKey(key)
          if (!target || typeof value !== "number" || !Number.isFinite(value)) continue
          if (!isTargetAllowed(this.config.access, target, this.config.ownerQQ)) continue
          this.activity[targetKey(target)] = value
          const state = this.states.get(targetKey(target))
          if (state) state.lastUserMessageAt = value
        }
      }
    } catch (error) {
      this.logger.warn("读取目标活跃时间失败", error)
    }

    await this.readPositions()
  }

  /** 从插件存储恢复每个目标已投递到的位置。 */
  private async readPositions(): Promise<void> {
    let stored: unknown
    try {
      stored = await this.ctx.storage.get(POSITIONS_KEY)
    } catch (error) {
      this.logger.warn("读取消息位置失败", error)
      return
    }
    if (!stored || typeof stored !== "object" || Array.isArray(stored)) return
    for (const [key, value] of Object.entries(stored)) {
      const target = parseTargetKey(key)
      if (!target || !isTargetAllowed(this.config.access, target, this.config.ownerQQ)) continue
      const position = parsePosition(value)
      if (!position) continue
      this.positions.set(key, position)
      this.restoredPositions.set(key, position)
    }
  }

  /** 绑定或活跃时间变化后写回插件存储，串行执行避免互相覆盖。 */
  private scheduleSave(): void {
    if (!this.writable()) return
    void this.saveMutex
      .runExclusive(() => this.persist())
      .catch((error: unknown) => this.logger.error("保存会话状态失败", error))
  }

  /**
   * 落盘会话状态。
   *
   * 共享状态是全机器共用的：写之前先拿跨进程写锁，
   * 让读-改-写落在同一段临界区里，两个实例不会各写一份整表互相覆盖。
   */
  private async persist(): Promise<void> {
    const lockPath = this.home.lockPath
    if (!lockPath) {
      await this.persistTables()
      return
    }
    let lock: StateLock | undefined
    try {
      lock = await acquireStateLock(lockPath, {
        // 锁只持有几毫秒，多等一会儿通常就能拿到。
        retries: { retries: 5, factor: 2, minTimeout: 50, maxTimeout: 400 },
        onCompromised: (error) => this.logger.error("共享状态写锁失效", error),
      })
    } catch (error) {
      // 拿不到锁就不能硬写：写出去可能把别的实例的状态盖掉。
      this.logger.error("获取共享状态写锁失败，本轮状态不落盘", error)
      return
    }
    if (!lock) {
      this.logger.warn("共享状态写锁被占用，将稍后重试保存")
      this.schedulePersistRetry()
      return
    }
    try {
      // 等锁期间可能已经失去机器锁：这时写出去只会覆盖接管者的状态。
      if (!this.writable()) return
      await this.persistTables()
      this.persistRetries = 0
    } finally {
      await lock.release()
    }
  }

  /**
   * 写锁没拿到时排一次延迟重试。
   *
   * 状态不能因为一次抢锁失败就没了：绑定表是跨重启存活的，
   * 丢一次就等于白做。退避重试几次，还是拿不到就等下一次业务触发。
   */
  private schedulePersistRetry(): void {
    if (this.persistRetry) return
    if (this.persistRetries >= PERSIST_RETRY_LIMIT) {
      this.logger.error("共享状态写锁一直被占用，本轮状态未落盘")
      return
    }
    this.persistRetries += 1
    const delay = Math.min(
      PERSIST_RETRY_MAX_MS,
      PERSIST_RETRY_BASE_MS * 2 ** (this.persistRetries - 1),
    )
    this.persistRetry = setTimeout(() => {
      this.persistRetry = undefined
      void this.saveMutex
        .runExclusive(() => this.persist())
        .catch((error: unknown) => this.logger.error("保存会话状态失败", error))
    }, delay)
    unrefTimer(this.persistRetry)
  }

  /** 把四张状态表写回插件存储。 */
  private async persistTables(): Promise<void> {
    await this.writeBindings()
    await this.writeActivity()
    await this.writePositions()
    await this.writeInflight()
  }

  /**
   * 本实例还能不能写共享状态。
   *
   * 聊天归属是「这个聊天归我处理」的凭据：全部交出去之后别的实例已经接管，
   * 写出去的状态会把接管者的新状态盖掉。
   */
  private writable(): boolean {
    if (this.canWrite?.() ?? true) return true
    if (!this.writeBlocked) {
      this.writeBlocked = true
      this.logger.warn("已不再持有任何聊天归属，不再写共享会话状态")
    }
    return false
  }

  /** 写插件存储；失败只记日志，不影响主流程。 */
  private async store(key: string, value: StoredJson, failure: string): Promise<void> {
    if (!this.writable()) return
    try {
      await this.ctx.storage.set(key, value)
    } catch (error) {
      this.logger.error(failure, error)
    }
  }

  /** 读插件存储里的原始值；失败只告警，按空表继续。 */
  private async readStored(key: string, failure: string): Promise<unknown> {
    try {
      return await this.ctx.storage.get(key)
    } catch (error) {
      this.logger.warn(failure, error)
      return undefined
    }
  }

  /**
   * 合并写插件存储里的一张表。
   *
   * 插件存储是全机器共享的：两个实例各写一份整表，后写的会把先写的条目冲掉。
   * 旧实例卸载时把旧表冲回去、新实例刚建的绑定就这么没了。
   * 这里逐条比较版本：本地更新的条目才覆盖，存储里更新的原样保留。
   *
   * @param key 存储键。
   * @param local 本实例维护的条目。
   * @param version 取条目的版本，版本大的更新。
   * @param parse 解析存储里的旧值。
   * @param cleared 本实例明确清掉的条目：存储里那条不比它新就删掉。
   * @param failure 写失败时的日志文案。
   */
  private async mergeTable<T>(
    key: string,
    local: Map<string, T>,
    version: (value: T) => number,
    parse: (stored: unknown) => Map<string, T>,
    cleared: Map<string, number>,
    failure: string,
  ): Promise<void> {
    const stored = parse(await this.readStored(key, `读取 ${key} 失败`))
    const merged: Record<string, T> = {}
    // 存储里已有的先留着：本实例没有的条目是别的实例写的，不该被冲掉。
    for (const [entryKey, value] of stored) merged[entryKey] = value
    for (const [entryKey, value] of local) {
      const current = stored.get(entryKey)
      if (!current || version(value) > version(current)) merged[entryKey] = value
    }
    for (const [entryKey, at] of cleared) {
      // 本实例还维护着这个条目时不删：清掉的是上一版。
      if (local.has(entryKey)) continue
      const current = stored.get(entryKey)
      if (current && version(current) <= at) delete merged[entryKey]
    }
    await this.store(key, merged as StoredJson, failure)
  }

  /**
   * 写会话绑定：只覆盖自己更新过的条目，别的实例写的条目原样保留。
   *
   * 解绑记录（墓碑）一起合并：明确解开的绑定不能被旧实例写回来，
   * 否则用户刚删掉的会话又会在下次重启后复活。
   */
  private async writeBindings(): Promise<void> {
    const local = new Map<string, StoredBinding>()
    for (const state of this.states.values()) {
      if (!state.sessionID) continue
      const key = targetKey(state.target)
      local.set(key, { sessionID: state.sessionID, at: this.bindingAt.get(key) ?? 0 })
    }
    const stored = parseBindings(await this.readStored(BINDINGS_KEY, "读取会话绑定失败"))
    const storedTombstones = parseTombstones(await this.readStored(UNBOUND_KEY, "读取解绑记录失败"))
    // 两边的解绑记录取更新的那条：谁都可能解过同一个目标。
    const tombstones = new Map<string, number>(storedTombstones)
    for (const [key, at] of this.unboundAt) {
      const current = tombstones.get(key)
      if (current === undefined || at > current) tombstones.set(key, at)
    }

    const merged = new Map<string, StoredBinding>(stored)
    for (const [key, entry] of local) {
      const current = stored.get(key)
      const tombstone = tombstones.get(key)
      if (tombstone !== undefined) {
        // 已经有比墓碑新的绑定：解绑之后才有的，墓碑过期。
        if ((current && current.at > tombstone) || entry.at > tombstone) {
          tombstones.delete(key)
        } else {
          // 墓碑不比这条绑定旧：这条绑定已经被明确解开，不能再写回去。
          this.logger.warn(`${key} 的绑定已被解绑，不再写回共享状态`)
          this.dropBinding(key)
          continue
        }
      }
      if (!current || entry.at > current.at) merged.set(key, entry)
    }
    // 墓碑盖住的存储条目删掉：解开的绑定不能留在表里。
    for (const [key, at] of tombstones) {
      const current = merged.get(key)
      if (current && current.at <= at) merged.delete(key)
    }
    // 不再放行的目标不留绑定：被移出白名单的聊天会一直占着表，
    // 共享状态文件就单调增长了。
    for (const key of [...merged.keys()]) {
      const target = parseTargetKey(key)
      if (!target || !isTargetAllowed(this.config.access, target, this.config.ownerQQ)) {
        merged.delete(key)
      }
    }
    // 表还有上限：超出后按写入时间淘汰最旧的，别让它无界增长。
    if (merged.size > MAX_BINDINGS) {
      const ordered = [...merged.entries()].sort((left, right) => left[1].at - right[1].at)
      for (const [key] of ordered.slice(0, merged.size - MAX_BINDINGS)) merged.delete(key)
    }

    // 墓碑先落盘：绑定还没删干净时，墓碑也拦得住别的实例把绑定写回来。
    if (!sameTombstones(storedTombstones, tombstones)) {
      await this.store(
        UNBOUND_KEY,
        Object.fromEntries(tombstones) as StoredJson,
        "保存解绑记录失败",
      )
    }
    await this.store(
      BINDINGS_KEY,
      Object.fromEntries(merged) as unknown as StoredJson,
      "保存会话绑定失败",
    )
    // 合并后的墓碑留在内存里：下一次写之前还用得上。
    this.unboundAt.clear()
    for (const [key, at] of tombstones) this.unboundAt.set(key, at)
  }

  /** 写目标活跃时间：时间戳更新的一方为准。 */
  private async writeActivity(): Promise<void> {
    const local = new Map<string, number>()
    for (const [key, at] of Object.entries(this.activity)) local.set(key, at)
    await this.mergeTable(
      ACTIVITY_KEY,
      local,
      (value) => value,
      parseActivity,
      new Map<string, number>(),
      "保存目标活跃时间失败",
    )
  }

  /** 写消息位置：位置时间更新的一方为准。 */
  private async writePositions(): Promise<void> {
    const local = new Map<string, HistoryPosition>()
    for (const [key, position] of this.positions) local.set(key, position)
    await this.mergeTable(
      POSITIONS_KEY,
      local,
      (value) => value.time,
      parsePositions,
      new Map<string, number>(),
      "保存消息位置失败",
    )
  }

  /** 把正在执行的轮次写回存储，重启后据此恢复工具权限。 */
  private async writeInflight(): Promise<void> {
    const local = new Map<string, InflightTurn>()
    const now = Date.now()
    for (const state of this.states.values()) {
      const turn = state.current
      if (!turn || !state.sessionID) continue
      local.set(targetKey(state.target), {
        sessionID: state.sessionID,
        // 轮次没带角色时用会话角色，重启后不要丢掉 owner / 管理员。
        role: turn.role ?? state.role,
        ...(turn.senderId ? { senderId: turn.senderId } : {}),
        atMe: turn.atMe,
        ...(turn.wake ? { wake: turn.wake } : {}),
        ...(turn.suppress ? { suppress: true } : {}),
        ...(turn.proactive ? { proactive: true } : {}),
        ...(turn.traceId ? { traceId: turn.traceId } : {}),
        awaitingSend: state.awaitingSend,
        reminders: state.reminders,
        lastDispatchAt: state.lastDispatchAt,
        ...(state.turnStartedAt ? { turnStartedAt: state.turnStartedAt } : {}),
        idleAt: state.idleAt,
        at: now,
      })
    }
    // 存储里已有的版本也要算进下限：别的实例写的版本更晚时，
    // 本地下一轮的版本必须比它大才盖得住，不能被时钟差永久压住。
    const stored = parseInflightTable(await this.readStored(INFLIGHT_KEY, "读取在途轮次失败"))
    for (const [key, record] of stored) {
      const target = parseTargetKey(key)
      if (target) this.raiseTurnVersion(target, record.turnStartedAt ?? record.lastDispatchAt)
    }
    await this.mergeTable(
      INFLIGHT_KEY,
      local,
      // 版本取轮次开始时间：旧实例残留的在途记录不会盖掉新一轮。
      (value) => value.turnStartedAt ?? value.lastDispatchAt,
      parseInflightTable,
      this.turnClearedAt,
      "保存在途轮次失败",
    )
  }

  /** 等待所有待写入的绑定落盘。 */
  async flush(): Promise<void> {
    if (!this.writable()) return
    await this.saveMutex.runExclusive(() => this.persist())
  }

  /** 取（必要时创建）某个键对应的互斥锁。 */
  private mutexFor(map: Map<string, Mutex>, key: string): Mutex {
    let mutex = map.get(key)
    if (!mutex) {
      mutex = new Mutex()
      map.set(key, mutex)
    }
    return mutex
  }

  /** 取目标对应的互斥锁，保证同一目标的状态变更与投递串行执行。 */
  private targetMutex(target: ChatTarget): Mutex {
    return this.mutexFor(this.targetMutexes, targetKey(target))
  }

  /** 建会话专用的锁，不能和投递锁共用：`Mutex` 不可重入，投递中建会话会死锁。 */
  private ensureMutex(target: ChatTarget): Mutex {
    return this.mutexFor(this.ensureMutexes, targetKey(target))
  }

  /**
   * 没有任何发送者信息时的角色：私聊按对方的 QQ 号判断，群聊只能按普通成员。
   *
   * 群聊消息入队时都带发送者 QQ 号，只有历史遗留或合成轮次才会走到这里；
   * 能拿到发送者时用 `roleFor` 精确判定。
   */
  private defaultRole(target: ChatTarget): Role {
    return roleForChat(this.config, target)
  }

  /** 按发送者 QQ 号还原角色；没有发送者时回退到聊天本身。 */
  private roleFor(target: ChatTarget, senderId?: string): Role {
    if (senderId) return roleOf(this.config, senderId)
    return this.defaultRole(target)
  }

  private state(target: ChatTarget): ChatState {
    const key = targetKey(target)
    let state = this.states.get(key)
    if (!state) {
      state = {
        target,
        role: this.defaultRole(target),
        buffer: [],
        pendingAttempts: 0,
        lastDispatchAt: 0,
        idleAt: 0,
        awaitingSend: false,
        reminders: 0,
        lastUserMessageAt: this.activity[key] ?? Date.now(),
        lastRetireAt: 0,
        replyAllowed: false,
      }
      this.states.set(key, state)
    }
    return state
  }

  /** 会话 ID 反查目标。 */
  targetForSession(sessionID: string): ChatTarget | undefined {
    return this.sessions.get(sessionID)?.target
  }

  /** 当前轮次的消息。 */
  currentTurn(sessionID: string): Turn | undefined {
    return this.sessions.get(sessionID)?.current
  }

  /** 该会话当前生效的发送者角色；有在途轮次时以轮次为准。 */
  currentRole(sessionID: string): Role {
    const state = this.sessions.get(sessionID)
    if (!state) return "member"
    return state.current?.role ?? state.role
  }

  /**
   * 正在执行的 QQ 轮次：目标、轮次本身与发送者角色。
   *
   * 没有轮次（TUI 里人工驱动）或会话没有绑定 QQ 目标时返回 undefined。
   */
  activeTurn(
    sessionID: string,
  ): { target: ChatTarget; turn: Turn; role: Role; replied: boolean } | undefined {
    const state = this.sessions.get(sessionID)
    if (!state?.current) return undefined
    return {
      target: state.target,
      turn: state.current,
      role: state.current.role ?? state.role,
      // 这一轮已经调用过发送工具（含被限流拒绝），别再发一遍。
      replied: !state.awaitingSend,
    }
  }

  /**
   * 这个会话是否被 `/stop` 停过。
   *
   * 没有活动轮次时用它拦住发送：上游那一轮可能还在跑，`/stop` 之后不该再发消息。
   */
  isStopped(sessionID: string): boolean {
    return this.sessions.get(sessionID)?.stopped === true
  }

  /**
   * 导出一个聊天的在途状态。
   *
   * @returns 没有事情要做时是 undefined。
   */
  private async exportChatState(state: ChatState): Promise<HandoverState | undefined> {
    if (!state.current && state.buffer.length === 0 && !state.pending) return undefined
    // 轮次挂上了但会话还没定下来：说明正卡在投递中途。等它落地再导出，
    // 否则接手的实例拿到的是一个投不到上游的空壳轮次。
    if (state.current && !state.sessionID) {
      await this.waitDispatch(state.target)
      if (!state.current && state.buffer.length === 0 && !state.pending) return undefined
    }
    return {
      target: state.target,
      ...(state.sessionID ? { sessionID: state.sessionID } : {}),
      ...(state.current ? { current: state.current } : {}),
      awaitingSend: state.awaitingSend,
      reminders: state.reminders,
      lastDispatchAt: state.lastDispatchAt,
      idleAt: state.idleAt,
      buffer: [...state.buffer],
      ...(state.pending ? { pending: state.pending } : {}),
      pendingAttempts: state.pendingAttempts,
      ...(state.collectUntil !== undefined ? { collectUntil: state.collectUntil } : {}),
      // 在途版本一起交接：接手方拿它当版本下限，在途状态才写得回去。
      ...(state.turnStartedAt !== undefined ? { turnStartedAt: state.turnStartedAt } : {}),
      // 历史补没补齐要跟着交接走：接手方不该再补一次同样的历史。
      historyDone: state.historyDone === true,
    }
  }

  /**
   * 导处在途状态，供实例交接时交给新实例。
   *
   * 只导出还有事情要做的聊天：正在执行的一轮、排队的消息、冻结的失败批次。
   */
  async exportHandover(): Promise<HandoverState[]> {
    const handover: HandoverState[] = []
    for (const state of this.states.values()) {
      const item = await this.exportChatState(state)
      if (item) handover.push(item)
    }
    return handover
  }

  /**
   * 把在途状态写进共享存储，让另一个进程里的属主接手。
   *
   * 进程内的交接走内存通道，跨进程只能靠共享存储：
   * 插件存储是全机器共用的，接手那个聊天的实例启动时会读走这份状态。
   *
   * 默认只写本实例还持有的聊天：已经交出去的聊天再写，会把接管者刚建的状态盖掉。
   *
   * @param states 导出的在途状态。
   * @param options.unowned 不属于本实例的聊天怎么处理：`skip` 跳过（默认），
   *   `keep` 只在共享存储里还没有这条记录时补写（放回别人的状态时用）。
   */
  async writeHandover(
    states: readonly HandoverState[],
    options: { unowned?: "skip" | "keep" } = {},
  ): Promise<void> {
    if (states.length === 0) return
    if (!this.writable()) return
    await this.storeHandover(states, options.unowned ?? "skip")
  }

  /**
   * 把一个聊天的在途状态写进共享存储。
   *
   * 让出聊天时调用：接手方可能还没启动，本实例先把这一轮存下来。
   * 只补写共享存储里还没有的记录，绝不盖掉真正属主刚写的那份。
   */
  async handoverChat(target: ChatTarget): Promise<void> {
    const state = this.states.get(targetKey(target))
    if (!state) return
    const item = await this.exportChatState(state)
    if (!item) return
    // 这个聊天刚交出去，实例级闸门可能已经关了；按聊天补写仍然安全。
    await this.storeHandover([item], "keep")
  }

  /** 真正落盘；调用方已经处理过实例级准入。 */
  private async storeHandover(
    states: readonly HandoverState[],
    unowned: "skip" | "keep",
  ): Promise<void> {
    const owned = (target: ChatTarget): boolean => this.ownsChat?.(target) ?? true
    const at = Date.now()
    const scan = this.scanStorage()
    if (scan) {
      // 按聊天分键：每个聊天一条，各属主各写各的，互不覆盖。
      for (const state of states) {
        const mine = owned(state.target)
        if (!mine && unowned === "skip") continue
        try {
          // keep：别人的聊天已经有记录就不动，那多半是属主刚写的。
          if (!mine && (await this.ctx.storage.get(handoverKey(state.target))) !== undefined) {
            continue
          }
          await this.ctx.storage.set(handoverKey(state.target), {
            at,
            state: toStoredState(state),
          } as unknown as StoredJson)
        } catch (error) {
          this.logger.error("保存交接状态失败", error)
        }
      }
      return
    }
    // 宿主不支持按前缀扫描：退回整包一条。多个属主同时读-改-写会互相覆盖，
    // 用共享状态的跨进程写锁把整段串行化。
    await this.withStateLock(async () => {
      // 等锁期间可能已经失去聊天属主：这时写出去只会覆盖接管者的状态。
      // keep 只补缺失记录、不会覆盖，所以即使实例级闸门已关也允许写。
      if (unowned === "skip" && !this.writable()) return
      const merged = new Map<string, HandoverState>()
      try {
        const existing = parseHandover(await this.ctx.storage.get(HANDOVER_KEY))
        for (const item of existing?.states ?? []) merged.set(targetKey(item.target), item)
      } catch (error) {
        this.logger.warn("读取交接状态失败", error)
      }
      for (const state of states) {
        const key = targetKey(state.target)
        if (!owned(state.target)) {
          if (unowned === "skip") continue
          // keep：已经有记录就不动。
          if (merged.has(key)) continue
        }
        merged.set(key, toStoredState(state))
      }
      const record = {
        at: Date.now(),
        states: [...merged.values()],
      }
      try {
        await this.ctx.storage.set(HANDOVER_KEY, record as unknown as StoredJson)
      } catch (error) {
        this.logger.error("保存交接状态失败", error)
      }
    })
  }

  /**
   * 取走共享存储里的交接状态：跨进程接手在途轮次时用。
   *
   * 取走即删：这份状态只交给一个接手方，第二个来拿的只能拿到空表。
   * 过期的那份也一并清掉，别留给后面的实例。
   *
   * @returns 可以接手的聊天状态。
   */
  async takeHandover(): Promise<HandoverState[]> {
    const scan = this.scanStorage()
    if (scan) {
      const states: HandoverState[] = []
      const seen = new Set<string>()
      for (const key of await this.handoverKeys(scan)) {
        let stored: unknown
        try {
          stored = await this.ctx.storage.get(key)
        } catch (error) {
          this.logger.warn("读取交接状态失败", error)
          continue
        }
        // 取走即删：只影响这一个聊天。
        try {
          await this.ctx.storage.remove(key)
        } catch (error) {
          this.logger.warn("清理交接状态失败", error)
        }
        const entry = parseHandoverEntry(stored)
        if (!entry) continue
        if (Date.now() - entry.at > HANDOVER_TTL_MS) {
          this.logger.warn("共享状态里的交接状态已过期，丢弃")
          continue
        }
        seen.add(targetKey(entry.state.target))
        states.push(await this.settleHandoverState(entry.state))
      }
      // 旧版本把全部聊天挤在一条记录里：升级后的第一次启动仍要接得住。
      // 已经按聊天分键取到的状态优先，同一聊天不重复接手。
      let legacy: unknown
      try {
        legacy = await this.ctx.storage.get(HANDOVER_KEY)
      } catch (error) {
        this.logger.warn("读取交接状态失败", error)
        return states
      }
      if (legacy === undefined) return states
      await this.clearHandover()
      const record = parseHandover(legacy)
      if (!record) return states
      if (Date.now() - record.at > HANDOVER_TTL_MS) {
        this.logger.warn("共享状态里的交接状态已过期，丢弃")
        return states
      }
      for (const item of record.states) {
        const key = targetKey(item.target)
        if (seen.has(key)) continue
        seen.add(key)
        states.push(await this.settleHandoverState(item))
      }
      return states
    }
    // 旧宿主只有一条键：取走与删除要放进写锁，否则可能删掉属主刚合并进来的记录。
    const stored = await this.withStateLock(
      async () => {
        let raw: unknown
        try {
          raw = await this.ctx.storage.get(HANDOVER_KEY)
        } catch (error) {
          this.logger.warn("读取交接状态失败", error)
          return undefined
        }
        await this.clearHandover()
        return raw
      },
      // 拿不到锁也照读：丢一次接手比卡住启动更糟，归属认领会挡住误接。
      "unlocked",
    )
    if (stored === undefined) return []
    const record = parseHandover(stored)
    if (!record) return []
    if (Date.now() - record.at > HANDOVER_TTL_MS) {
      this.logger.warn("共享状态里的交接状态已过期，丢弃")
      return []
    }
    const states: HandoverState[] = []
    for (const item of record.states) {
      states.push(await this.settleHandoverState(item))
    }
    return states
  }

  /**
   * 取走一个聊天的交接状态：认领到聊天之后单独接手它。
   *
   * 只影响这一个聊天，别的聊天留在存储里等各自的属主。
   *
   * @returns 可以接手的聊天状态；没有记录或已过期时为 undefined。
   */
  async takeHandoverFor(target: ChatTarget): Promise<HandoverState | undefined> {
    const scan = this.scanStorage()
    if (scan) {
      const key = handoverKey(target)
      let stored: unknown
      try {
        stored = await this.ctx.storage.get(key)
      } catch (error) {
        this.logger.warn("读取交接状态失败", error)
        return undefined
      }
      try {
        await this.ctx.storage.remove(key)
      } catch (error) {
        this.logger.warn("清理交接状态失败", error)
      }
      const entry = parseHandoverEntry(stored)
      if (!entry) return undefined
      if (Date.now() - entry.at > HANDOVER_TTL_MS) {
        this.logger.warn("共享状态里的交接状态已过期，丢弃")
        return undefined
      }
      return this.settleHandoverState(entry.state)
    }
    // 旧宿主只有一条键：拿走这个聊天，其余的放回去。
    const found = await this.withStateLock(async () => {
      let raw: unknown
      try {
        raw = await this.ctx.storage.get(HANDOVER_KEY)
      } catch (error) {
        this.logger.warn("读取交接状态失败", error)
        return undefined
      }
      const record = parseHandover(raw)
      if (!record) {
        await this.clearHandover()
        return undefined
      }
      const key = targetKey(target)
      const item = record.states.find((state) => targetKey(state.target) === key)
      const rest = record.states.filter((state) => targetKey(state.target) !== key)
      if (rest.length === 0) {
        await this.clearHandover()
      } else {
        try {
          await this.ctx.storage.set(HANDOVER_KEY, {
            at: record.at,
            states: rest,
          } as unknown as StoredJson)
        } catch (error) {
          this.logger.error("保存交接状态失败", error)
        }
      }
      return item ? { at: record.at, state: item } : undefined
    }, "unlocked")
    if (!found) return undefined
    if (Date.now() - found.at > HANDOVER_TTL_MS) {
      this.logger.warn("共享状态里的交接状态已过期，丢弃")
      return undefined
    }
    return this.settleHandoverState(found.state)
  }

  /**
   * 在共享状态的跨进程写锁里跑一段读-改-写。
   *
   * 旧宿主的交接记录只有一条键，两个属主同时读-改-写会互相覆盖；
   * 拿同一把写锁把整段串行化。没有配置锁路径时直接跑（测试与单机场景）。
   *
   * @param run 临界区。
   * @param onLockFailure `skip` 表示拿不到锁就不跑；`unlocked` 表示照跑。
   * @returns `run` 的返回值；按 `onLockFailure` 跳过时是 undefined。
   */
  private async withStateLock<T>(
    run: () => Promise<T>,
    onLockFailure: "skip" | "unlocked" = "skip",
  ): Promise<T | undefined> {
    const lockPath = this.home.lockPath
    if (!lockPath) return run()
    let lock: StateLock | undefined
    try {
      lock = await acquireStateLock(lockPath, {
        retries: { retries: 5, factor: 2, minTimeout: 50, maxTimeout: 400 },
        onCompromised: (error) => this.logger.error("共享状态写锁失效", error),
      })
    } catch (error) {
      this.logger.error("获取共享状态写锁失败", error)
      return onLockFailure === "unlocked" ? run() : undefined
    }
    if (!lock) {
      this.logger.warn("共享状态写锁被占用，交接状态暂缓处理")
      return onLockFailure === "unlocked" ? run() : undefined
    }
    try {
      return await run()
    } finally {
      await lock.release()
    }
  }

  /**
   * 宿主能不能按前缀扫描存储键。
   *
   * 旧版本的宿主没有 scan，只能退回「所有聊天挤在一条记录里」的老格式。
   */
  private scanStorage(): ((options: StorageScanOptions) => Promise<StorageScanResult>) | undefined {
    const storage = this.ctx.storage as {
      scan?: (options: StorageScanOptions) => Promise<StorageScanResult>
    }
    return typeof storage.scan === "function" ? storage.scan.bind(this.ctx.storage) : undefined
  }

  /** 列出交接状态用到的键：每个聊天一条。 */
  private async handoverKeys(
    scan: (options: StorageScanOptions) => Promise<StorageScanResult>,
  ): Promise<string[]> {
    const keys: string[] = []
    let after: string | undefined
    for (let page = 0; page < HANDOVER_SCAN_PAGES; page++) {
      let result: StorageScanResult
      try {
        result = await scan({
          prefix: HANDOVER_PREFIX,
          ...(after ? { after } : {}),
          limit: HANDOVER_SCAN_LIMIT,
        })
      } catch (error) {
        this.logger.warn("扫描交接状态失败", error)
        return keys
      }
      for (const entry of result.entries) keys.push(entry.key)
      const next = result.next
      if (!next || next === after) break
      after = next
    }
    return keys
  }

  /**
   * 接上一轮之前先确认上游还在跑：跑完了就别接。
   *
   * 接着一个已经结束的轮次只会留下一个假的在途轮次，发送工具也会被白白拒掉；
   * 排队的那一批不受影响，交给接手方接着投。
   */
  private async settleHandoverState(item: HandoverState): Promise<HandoverState> {
    if (item.current && item.sessionID && !(await this.sessionRunning(item.sessionID))) {
      this.logger.warn(`${targetLabel(item.target)} 交接时上游已经空闲，丢弃这一轮`)
      return { ...item, current: undefined, awaitingSend: false }
    }
    return item
  }

  /** 清掉共享存储里的旧格式交接状态。 */
  private async clearHandover(): Promise<void> {
    try {
      await this.ctx.storage.remove(HANDOVER_KEY)
    } catch (error) {
      this.logger.warn("清理交接状态失败", error)
    }
  }

  /** 等这个聊天正在进行的投递结束，最多等 HANDOVER_WAIT_MS。 */
  private async waitDispatch(target: ChatTarget): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, HANDOVER_WAIT_MS)
      unrefTimer(timer)
    })
    try {
      await Promise.race([this.targetMutex(target).runExclusive(async () => {}), timeout])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  /**
   * 接管上一实例留下的状态。
   *
   * 实例被接管时，正在执行的一轮还在上游跑着；不接手的话，
   * 这一轮模型再调用发送工具就会被当成没有轮次而拒绝，回复直接丢掉。
   *
   * @returns 实际接手的聊天数量。
   */
  async adoptHandover(handover: readonly HandoverState[]): Promise<number> {
    let adopted = 0
    let changed = false
    // 接手后要立刻发出去的聊天：收集窗口已经过了（或本来就没有）的那几批。
    const ready: ChatTarget[] = []
    for (const item of handover) {
      // 配置里已经移除的目标不再接管，避免旧状态继续获得工具权限。
      if (!isTargetAllowed(this.config.access, item.target, this.config.ownerQQ)) continue
      const state = this.state(item.target)
      // 已经有在途的事情就不接手，别把新实例自己的轮次顶掉。
      if (state.current || state.buffer.length > 0 || state.pending) continue
      if (state.sessionID && item.sessionID && state.sessionID !== item.sessionID) {
        this.logger.warn(
          `${targetLabel(item.target)} 交接时会话不一致（${state.sessionID} / ${item.sessionID}），保留原绑定`,
        )
        continue
      }
      if (item.sessionID && !(await this.sessionExists(item.target, item.sessionID))) {
        this.logger.warn(
          `${targetLabel(item.target)} 交接时会话 ${item.sessionID} 已不存在，丢弃这轮状态`,
        )
        continue
      }
      if (item.sessionID && !this.bindSession(state, item.sessionID)) continue
      // 没有会话的轮次根本没投到上游，接过来也只是个空壳。
      const current = item.current && item.sessionID ? item.current : undefined
      if (item.current && !current) {
        this.logger.warn(`${targetLabel(item.target)} 交接的轮次没有绑定会话，丢弃这一轮`)
      }
      state.current = current
      state.role = current?.role ?? this.defaultRole(item.target)
      state.awaitingSend = current ? item.awaitingSend : false
      state.reminders = current ? item.reminders : 0
      state.lastDispatchAt = item.lastDispatchAt
      state.idleAt = item.idleAt
      state.turnStartedAt = item.turnStartedAt
      state.historyDone = item.historyDone
      // 接手方的在途版本不能比旧实例的小：否则这一轮的在途状态写不回共享表。
      this.raiseTurnVersion(item.target, item.turnStartedAt ?? item.lastDispatchAt)
      state.buffer = [...item.buffer]
      state.pending = item.pending
      state.pendingAttempts = item.pendingAttempts
      // 收集窗口还没到点：新实例接着等，别让这批消息提前发出去。
      if (item.collectUntil !== undefined && item.collectUntil > Date.now()) {
        this.startCollectWindow(state, item.collectUntil)
      } else {
        // 窗口已经过了（或本来就没有）：这批消息现在就投出去。
        // 不在这里放行的话，只能等下一条 QQ 消息进来才会动，
        // 而那一条又会开一个全新的窗口，把这批一起压住。
        ready.push(item.target)
      }
      // 缓存里的消息已经收过，补历史时别再重复一遍。
      for (const turn of state.buffer) {
        if (turn.source) this.rememberIncoming(item.target, turn.source.id)
      }
      // 这一轮已经投递过，位置跟着走，别再补一次同样的历史。
      const source = current?.source
      if (source) {
        const key = targetKey(item.target)
        this.positions.set(key, source)
        this.restoredPositions.set(key, source)
      }
      if (item.sessionID || source) changed = true
      adopted += 1
    }
    // 接手的绑定与位置要落盘，重启后才知道这一轮已经投递到哪里。
    if (changed) this.scheduleSave()
    // 窗口已过的批次立刻投递：接手的聊天不能干等着新消息。
    for (const target of ready) {
      await this.targetMutex(target).runExclusive(() => this.drain(this.state(target)))
    }
    return adopted
  }

  /**
   * 重置一个聊天：先打断正在执行的回合，再解绑并删除会话。
   *
   * 下一条消息会新建会话并正常补历史；返回是否真的打断过。
   */
  async resetTarget(target: ChatTarget): Promise<{ sessionID?: string; interrupted: boolean }> {
    const state = this.state(target)
    const { sessionID, interrupted } = await this.detachSession(state)
    state.buffer = []
    state.pending = undefined
    state.pendingAttempts = 0
    state.idleAt = Date.now()
    this.clearCollectWindow(state)
    this.resetTurnState(state, "resetTarget")
    return { sessionID, interrupted }
  }

  /**
   * 停止一个聊天的当前回合：打断上游执行，并丢掉排队中的消息。
   *
   * 会话与历史都保留，下一条消息接着原会话继续。
   */
  async stopTarget(
    target: ChatTarget,
  ): Promise<{ interrupted: boolean; dropped: number; droppedPending: boolean }> {
    const state = this.states.get(targetKey(target))
    if (!state) return { interrupted: false, dropped: 0, droppedPending: false }
    return this.targetMutex(target).runExclusive(async () => {
      const dropped = state.buffer.length
      const droppedPending = state.pending !== undefined
      // 模型还没往群里发过东西：停下之后要补一句交代。
      const noReply = state.awaitingSend && !state.current?.proactive
      state.buffer = []
      state.pending = undefined
      state.pendingAttempts = 0
      this.clearCollectWindow(state)
      let interrupted = false
      const sessionID = state.sessionID
      // 上游还在跑时打断它；打断后它可能还会调发送工具，先记下来。
      const running = sessionID ? await this.sessionRunning(sessionID) : false
      if (sessionID && running) {
        try {
          const result = await this.ctx.session.interrupt({ sessionID })
          // 只有上游明确说打断了才算打断：没给结论按没打断处理（与 `/reset` 同一口径）。
          interrupted = result?.interrupted === true
        } catch (error) {
          this.logger.warn(`${targetLabel(target)} 打断会话 ${sessionID} 失败`, error)
        }
      }
      // 轮次就地结束：上游的中断事件可能迟到，不能让这个聊天一直显示执行中。
      const hadTurn = state.current !== undefined
      this.endTurn(state, "stopTarget")
      state.reminders = 0
      state.idleAt = Date.now()
      // 用户喊停了：上游那一轮可能还在跑，它再调发送工具时一律拒绝。
      // 没有正在跑的轮次就不标记：否则人工在 TUI 里驱动会话时也会被拦。
      if (running || hadTurn) state.stopped = true
      this.scheduleSave()
      // 队列清空了，兜底轮询不用再跑。
      this.syncWatchdog()
      if (interrupted && noReply) {
        await this.notifyFailure(state, INTERRUPTED_NOTICE)
      }
      return { interrupted, dropped, droppedPending }
    })
  }

  /**
   * 让上游压缩一个聊天的会话上下文。
   *
   * 压缩要额外跑一次模型，只有空闲且已绑定会话的聊天才做得了。
   */
  async compactTarget(
    target: ChatTarget,
  ): Promise<{ compacted: boolean; reason?: "no-session" | "busy" | "failed" }> {
    const state = this.states.get(targetKey(target))
    if (!state) return { compacted: false, reason: "no-session" }
    return this.targetMutex(target).runExclusive(async () => {
      const sessionID = state.sessionID
      if (!sessionID) return { compacted: false, reason: "no-session" }
      // 只认上游：本地轮次状态可能与上游对不上（重启、接管、事件丢失）。
      if (await this.upstreamBusy(state)) {
        return { compacted: false, reason: "busy" }
      }
      try {
        await this.ctx.session.compact({ sessionID })
      } catch (error) {
        this.logger.warn(`${targetLabel(target)} 压缩会话 ${sessionID} 失败`, error)
        return { compacted: false, reason: "failed" }
      }
      return { compacted: true }
    })
  }

  /**
   * 清掉一个聊天的轮次运行时状态并落盘。
   *
   * 排队消息与待重试批次由调用方决定是否一起清掉。
   */
  private resetTurnState(state: ChatState, reason: string): void {
    this.endTurn(state, reason)
    state.reminders = 0
    state.historyDone = false
    state.sessionCreated = false
    // 重置之后这个聊天重新开始：不再受之前 `/stop` 的限制。
    state.stopped = false
    this.scheduleSave()
  }

  /**
   * 退役绑定的会话：先打断，再删掉上游会话。
   *
   * 会话删掉后，下一条消息会新建会话并重新补历史。
   */
  private async detachSession(
    state: ChatState,
  ): Promise<{ sessionID?: string; interrupted: boolean }> {
    const sessionID = state.sessionID
    if (!sessionID) return { interrupted: false }
    let interrupted = false
    if (await this.sessionRunning(sessionID)) {
      try {
        const result = await this.ctx.session.interrupt({ sessionID })
        // 只有上游明确说打断了才算打断：没给结论按没打断处理（与 `/stop` 同一口径）。
        interrupted = result?.interrupted === true
      } catch (error) {
        this.logger.warn(`${targetLabel(state.target)} 打断会话 ${sessionID} 失败`, error)
      }
    }
    this.clearBinding(state)
    await this.ctx.session.remove({ sessionID }).catch((error: unknown) => {
      this.logger.warn(`${targetLabel(state.target)} 删除会话 ${sessionID} 失败`, error)
    })
    return { sessionID, interrupted }
  }

  /**
   * 连续投递失败后退役会话，让这个聊天重新能说话。
   *
   * 缓存里新到的消息保留：退役后由新会话接手，历史照常补齐。
   * 冷却时间内的重复失败不再重建，避免上游整体故障时反复新建会话。
   */
  private async retireSession(state: ChatState): Promise<void> {
    const sessionID = state.sessionID
    if (!sessionID) return
    const label = targetLabel(state.target)
    const now = Date.now()
    if (now - state.lastRetireAt < SESSION_RETIRE_COOLDOWN_MS) {
      this.logger.warn(`${label} 会话 ${sessionID} 刚退役过，暂时不再重建`)
      return
    }
    state.lastRetireAt = now
    await this.detachSession(state)
    // 新会话是空的，历史要重新补一次。
    this.resetTurnState(state, "retireSession")
    this.logger.warn(`${label} 会话 ${sessionID} 连续投递失败，已退役，下一条消息会新建会话`)
  }

  /** 各聊天当前状态的快照，供管理命令展示。 */
  snapshot(): Array<{
    target: ChatTarget
    sessionID?: string
    busy: boolean
    buffered: number
    pending: boolean
    /** 消息收集窗口的截止时间（毫秒）；有值说明还在攒消息。 */
    collectUntil?: number
  }> {
    return [...this.states.values()]
      .map((state) => ({
        target: state.target,
        ...(state.sessionID ? { sessionID: state.sessionID } : {}),
        busy: state.current !== undefined,
        buffered: state.buffer.length,
        pending: state.pending !== undefined,
        ...(state.collectUntil !== undefined ? { collectUntil: state.collectUntil } : {}),
      }))
      .sort((left, right) => targetKey(left.target).localeCompare(targetKey(right.target)))
  }

  /**
   * 抬高某个目标的在途版本下限。
   *
   * 存储里已有的版本也要算进来：别的实例写的版本更晚时，本地版本必须更大才盖得住。
   */
  private raiseTurnVersion(target: ChatTarget, version: number | undefined): void {
    if (version === undefined || !Number.isFinite(version)) return
    const key = targetKey(target)
    const current = this.inflightAt.get(key) ?? 0
    if (version > current) this.inflightAt.set(key, version)
  }

  /**
   * 取一个新的在途版本：严格大于这个目标已经见过的所有版本。
   *
   * 在途记录靠版本比较新旧（见 `mergeTable`），版本直接用墙上时钟的话，
   * 时钟一回拨（校时、虚拟机快照、NTP 回跳）新轮次的版本就比存量小，
   * 那一轮的在途状态再也写不进共享表。这里给每个目标维护一个下限。
   */
  private nextTurnVersion(target: ChatTarget): number {
    const key = targetKey(target)
    const previous = this.inflightAt.get(key) ?? 0
    const version = Math.max(Date.now(), previous + 1)
    this.inflightAt.set(key, version)
    return version
  }

  /**
   * 结束当前轮次，并记下是哪条路径清的。
   *
   * 所有清空 `current` 的地方都走这里，线上排查时能看出轮次是何时、被谁清掉的。
   */
  private endTurn(state: ChatState, reason: string): void {
    if (!state.current) {
      // 不清空也要保留上一次真正的原因，别让空跑覆盖掉关键证据。
      this.logger.debug(`${targetLabel(state.target)} 清轮次时已经没有轮次：${reason}`)
      // 轮次没了就不该再等着模型发消息：否则会留下「没有轮次却还在等回复」的非法组合。
      state.awaitingSend = false
      return
    }
    const now = Date.now()
    state.lastClear = {
      reason,
      at: now,
      role: state.current.role ?? "member",
      ...(state.current.traceId ? { traceId: state.current.traceId } : {}),
    }
    this.logger.debug(`${targetLabel(state.target)} 清空当前轮次：${reason}`, {
      role: state.lastClear.role,
      ...(state.lastClear.traceId ? { trace_id: state.lastClear.traceId } : {}),
    })
    state.current = undefined
    // 轮次结束了：墓碑记下这一轮的版本，写回时把存储里不比它新的在途记录删掉。
    // 墓碑与在途记录用同一个版本，写回时墓碑才盖得住自己写的那条。
    this.turnClearedAt.set(
      targetKey(state.target),
      state.turnStartedAt ?? state.lastDispatchAt ?? this.nextTurnVersion(state.target),
    )
    // 墓碑只用来盖掉存储里的旧记录，留最近这些就够：留着不清理会一直涨。
    while (this.turnClearedAt.size > MAX_TURN_CLEARED) {
      const oldest = this.turnClearedAt.keys().next()
      if (oldest.done) break
      this.turnClearedAt.delete(oldest.value)
    }
    state.turnStartedAt = undefined
    // 轮次结束了就不该再等模型发消息：等回复的标记只在本轮有效。
    state.awaitingSend = false
    // 发送权限只在本轮有效：轮次结束就收回，下一轮要重新说明理由。
    state.replyAllowed = false
    state.replyReason = undefined
    // 在途轮次落盘，重启后不会把已经结束的一轮又恢复出来。
    this.scheduleSave()
  }

  /** 当前是否有 QQ 消息轮次正在执行；仅用于查询与诊断，不再作为工具门禁。 */
  hasActiveTurn(sessionID: string): boolean {
    const active = this.sessions.get(sessionID)?.current !== undefined
    if (!active) {
      this.logger.debug(`会话 ${sessionID} 没有在执行的 QQ 轮次`, this.describeTurn(sessionID))
    }
    return active
  }

  /** 当前轮次的状态快照，供拒绝工具调用时定位原因。 */
  describeTurn(sessionID: string): Record<string, unknown> {
    const state = this.sessions.get(sessionID)
    if (!state) return { bound: false, now: Date.now() }
    return {
      bound: true,
      target: targetLabel(state.target),
      current: state.current
        ? {
            role: state.current.role ?? "member",
            proactive: state.current.proactive === true,
            ...(state.current.traceId ? { traceId: state.current.traceId } : {}),
          }
        : undefined,
      awaitingSend: state.awaitingSend,
      reminders: state.reminders,
      buffer: state.buffer.length,
      pending: state.pending !== undefined,
      lastDispatchAt: state.lastDispatchAt,
      idleAt: state.idleAt,
      lastClear: state.lastClear,
      replyAllowed: state.replyAllowed,
      replyReason: state.replyReason,
      now: Date.now(),
    }
  }

  /** 标记模型已经调用过发送工具。 */
  markMessageSent(sessionID: string): void {
    const state = this.sessions.get(sessionID)
    if (!state) return
    state.awaitingSend = false
    state.reminders = 0
    this.scheduleSave()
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
    const state = this.sessions.get(sessionID)
    if (!state) return { granted: false, reason }
    // 权限只在本轮有效：没有进行中的轮次就不给。
    if (!state.current) {
      this.logger.warn(`${targetLabel(state.target)} 没有进行中的轮次，不给发送权限`)
      return { granted: false, reason }
    }
    state.replyAllowed = true
    state.replyReason = reason
    this.logger.info(`${targetLabel(state.target)} 模型申请本轮发送权限：${reason}`)
    return { granted: true, reason }
  }

  /** 本轮是否已经拿到发送权限。 */
  canReply(sessionID: string): boolean {
    return this.sessions.get(sessionID)?.replyAllowed === true
  }

  /** 记录一条机器人发出的消息，撤回工具只能操作这些消息。 */
  rememberOutgoing(target: ChatTarget, messageId: string): void {
    this.track(this.outgoing, target, messageId)
  }

  /** 判断消息是否是机器人发出的。 */
  isOutgoing(target: ChatTarget, messageId: string): boolean {
    return this.outgoing.get(targetKey(target))?.has(messageId) ?? false
  }

  /**
   * 记录一条收到的消息，语音转写工具只能操作这些消息。
   *
   * 返回该 ID 是否首次出现，用于忽略 NapCat 重连后重放的同一条消息。
   */
  rememberIncoming(target: ChatTarget, messageId: string): boolean {
    return this.track(this.incoming, target, messageId)
  }

  /**
   * 把消息 ID 记进目标的集合，超出上限时丢弃最旧的一条。
   *
   * @returns 该 ID 是否是首次记录。
   */
  private track(map: Map<string, Set<string>>, target: ChatTarget, messageId: string): boolean {
    const key = targetKey(target)
    const ids = map.get(key) ?? new Set<string>()
    const isNew = !ids.has(messageId)
    ids.add(messageId)
    while (ids.size > MAX_TRACKED_MESSAGES) {
      const oldest = ids.values().next().value
      if (oldest === undefined) break
      ids.delete(oldest)
    }
    map.set(key, ids)
    return isNew
  }

  /** 判断消息是否属于当前目标最近收到的消息。 */
  isKnownMessage(target: ChatTarget, messageId: string): boolean {
    return (
      this.isOutgoing(target, messageId) ||
      (this.incoming.get(targetKey(target))?.has(messageId) ?? false)
    )
  }

  /** 记录一次真实用户消息的时间。 */
  touch(target: ChatTarget): void {
    const state = this.state(target)
    state.lastUserMessageAt = Date.now()
    this.activity[targetKey(target)] = state.lastUserMessageAt
    this.scheduleSave()
  }

  /** 距上次用户消息的沉默时长（秒）。 */
  silenceSeconds(target: ChatTarget): number {
    return (Date.now() - this.state(target).lastUserMessageAt) / 1000
  }

  /** 收到一条消息：先入队，再尝试投递；上游忙时留在队列里。 */
  async enqueue(target: ChatTarget, turn: Turn): Promise<void> {
    const state = this.state(target)
    const queued = turn.id ? turn : { ...turn, id: SessionMessage.ID.create() }
    await this.targetMutex(target).runExclusive(async () => {
      this.pushBuffered(state, queued)
      await this.openCollectWindow(state)
      await this.drain(state)
    })
  }

  /**
   * 打开消息收集窗口：窗口期间的消息先攒着，到点再合并成一轮发出去。
   *
   * 窗口从第一条消息开始计时，后续消息不重置；聊天自己的覆盖优先于全局配置。
   * 窗口为 0 表示不收集，收到消息就按原来的节奏走。
   */
  private async openCollectWindow(state: ChatState): Promise<void> {
    if (state.collectUntil !== undefined) return
    const override = await this.overrides?.for(state.target)
    const window = collectWindowMs(override ?? {}, state.target, this.config.collect)
    if (window <= 0) return
    this.startCollectWindow(state, Date.now() + window)
    this.logger.info(`${targetLabel(state.target)} 消息收集窗口 ${window}ms 已开启`)
  }

  /** 开启收集窗口：到点后关闭窗口，把攒下的消息一起投出去。 */
  private startCollectWindow(state: ChatState, deadline: number): void {
    state.collectUntil = deadline
    const timer = setTimeout(
      () => {
        state.collectTimer = undefined
        void this.closeCollectWindow(state, deadline)
      },
      Math.max(0, deadline - Date.now()),
    )
    unrefTimer(timer)
    state.collectTimer = timer
  }

  /** 收集窗口到点：关掉窗口，把攒下的消息一起投出去。 */
  private async closeCollectWindow(state: ChatState, deadline: number): Promise<void> {
    try {
      await this.targetMutex(state.target).runExclusive(async () => {
        // 窗口已经被换过（重置、停止或又开了一个）：这一批交给新窗口处理。
        if (state.collectUntil !== deadline) return
        this.clearCollectTimer(state)
        state.collectUntil = undefined
        await this.drain(state)
      })
    } catch (error) {
      this.logger.warn(`${targetLabel(state.target)} 收集窗口到期后投递失败`, error)
    }
  }

  /** 关掉收集窗口的定时器；已经开了的窗口不受影响。 */
  private clearCollectTimer(state: ChatState): void {
    if (!state.collectTimer) return
    clearTimeout(state.collectTimer)
    state.collectTimer = undefined
  }

  /** 丢掉收集窗口：攒着的消息不再等窗口，直接按正常节奏走。 */
  private clearCollectWindow(state: ChatState): void {
    this.clearCollectTimer(state)
    state.collectUntil = undefined
  }

  /** 消息收集窗口是否还开着。 */
  private collectOpen(state: ChatState): boolean {
    return state.collectUntil !== undefined && state.collectUntil > Date.now()
  }

  private pushBuffered(state: ChatState, turn: Turn): void {
    state.buffer.push(turn)
    let bytes = state.buffer.reduce((total, item) => total + turnBytes(item), 0)
    while (
      state.buffer.length > 1 &&
      (state.buffer.length > MAX_BUFFER_TURNS || bytes > MAX_BUFFER_BYTES)
    ) {
      const dropped = state.buffer.shift()
      if (!dropped) break
      bytes -= turnBytes(dropped)
      this.logger.warn(`${targetLabel(state.target)} 缓存已满，丢弃最早的一条消息`)
    }
    if (state.buffer.length === 1 && bytes > MAX_BUFFER_BYTES) {
      this.logger.warn(`${targetLabel(state.target)} 单条消息超过缓存上限，仍保留该消息`)
    }
    this.logger.info(`${targetLabel(state.target)} 消息已入队（累计 ${state.buffer.length} 条）`)
  }

  /** 上游会话是否仍在执行。 */
  private async sessionRunning(sessionID: string): Promise<boolean> {
    try {
      const info = await this.ctx.session.get({ sessionID })
      return upstreamRunning((info as { time?: unknown }).time)
    } catch (error) {
      this.logger.debug(`查询会话 ${sessionID} 状态失败`, error)
      return false
    }
  }

  /**
   * 上游是不是还在跑这个会话。
   *
   * 只认上游：本地轮次状态可能与上游对不上（重启、接管、事件丢失）。
   * 刚投递的轮次可能还没在上游留下忙碌时间，先给它一点时间。
   */
  private async upstreamBusy(state: ChatState): Promise<boolean> {
    if (!state.sessionID) return false
    if (await this.sessionRunning(state.sessionID)) return true
    const idleConfirmed = state.idleAt > 0 && state.idleAt >= state.lastDispatchAt
    if (!idleConfirmed && Date.now() - state.lastDispatchAt < SUBMIT_GRACE_MS) return true
    return false
  }

  /**
   * 结束信号是否属于更早的轮次。
   *
   * 上游 `time.idle` 只在执行结束时更新；它早于本次投递时间，说明这是上一轮
   * 迟到的 idle/结束事件，不能用来清理当前轮次的状态。
   */
  private async idleIsStale(state: ChatState): Promise<boolean> {
    if (!state.sessionID || state.lastDispatchAt === 0) return false
    try {
      const info = await this.ctx.session.get({ sessionID: state.sessionID })
      const time = (info as { time?: { idle?: unknown } }).time
      const idleAt = toMillis(time?.idle)
      const stale = idleAt !== undefined && idleAt < state.lastDispatchAt
      this.logger.debug(`${targetLabel(state.target)} 结束信号时间比对`, {
        idleAt,
        lastDispatchAt: state.lastDispatchAt,
        stale,
      })
      return stale
    } catch (error) {
      this.logger.debug(`${targetLabel(state.target)} 查询会话结束时间失败`, error)
      return false
    }
  }

  /**
   * 每次投递前都以上游状态为准：上游仍在跑就留在队列里，空闲才合并投递。
   * `force` 仅用于上游已经明确发出结束事件的场景。
   */
  private async drain(state: ChatState, force = false): Promise<void> {
    try {
      await this.deliver(state, force)
    } finally {
      // 缓存状态变了，重新决定要不要继续兜底轮询。
      this.syncWatchdog()
    }
  }

  /** 把缓存里的消息投进上游会话。 */
  private async deliver(state: ChatState, force = false): Promise<void> {
    // 没有要投的东西就到此为止：省掉一次上游状态查询。
    if (state.buffer.length === 0 && !state.pending) return
    // 上游还在执行时什么都不投：冻结批次的重试与新批次走同一条判定。
    // 判定放在投递入口，重试就不会排在判定之前，把又一轮塞进正在跑的会话。
    if (!force && (await this.upstreamBusy(state))) {
      this.logger.info(
        `${targetLabel(state.target)} 上游仍在执行，保留 ${state.buffer.length} 条消息`,
      )
      return
    }
    // 上一批投递失败时，原样重试：内容与 id 都不能变。
    // 上游按 id 判定重复，同样的 id 带上不同内容会被判为冲突，那一批就永远送不进去。
    if (state.pending) {
      if (!(await this.dispatch(state, state.pending))) {
        state.pendingAttempts += 1
        if (state.pendingAttempts < PENDING_MAX_ATTEMPTS) {
          this.logger.warn(
            `${targetLabel(state.target)} 第 ${state.pendingAttempts} 次投递失败，仍会保留这批消息`,
          )
          return
        }
        // 重试到上限：上游可能永久拒绝这批内容，丢掉它，别把目标堵死。
        this.logger.error(
          `${targetLabel(state.target)} 连续 ${PENDING_MAX_ATTEMPTS} 次投递失败，丢弃这批消息`,
        )
        state.pending = undefined
        state.pendingAttempts = 0
        // 这批消息再也进不了会话，群里得有个交代。
        await this.notifyFailure(state, FAILURE_NOTICE)
        // 连着几轮都收不下消息的会话已经废了，继续绑着只会让这个聊天一直不回话。
        await this.retireSession(state)
      } else {
        state.pending = undefined
        state.pendingAttempts = 0
        // 重试这一批已经开了一轮新的上游执行：新到的消息等它结束再投，
        // 不能在同一个上游会话上并行跑两轮。
        return
      }
    }
    if (state.buffer.length === 0) return
    // 收集窗口还没到点：先攒着，等窗口关闭再把这一批一起发出去。
    // 这个闸门与上游忙不忙无关：窗口就是用来拖住回复的。
    if (this.collectOpen(state)) {
      this.logger.debug(
        `${targetLabel(state.target)} 消息收集窗口未到，保留 ${state.buffer.length} 条消息`,
      )
      return
    }

    const turns = state.buffer
    state.buffer = []
    // 历史在冻结 pending 之前拼好，重试时内容保持不变。
    const batch = await this.prepareTurn(state, mergeTurns(turns))
    if (!(await this.dispatch(state, batch))) {
      // 冻结这一批：重试时用同一个 id、同一段内容。
      state.pending = batch
      // 这次投递已经失败，算作第一次尝试。
      state.pendingAttempts = 1
    }
  }

  /**
   * 在本次运行的第一轮消息前面拼上历史记录。
   *
   * 新建会话补最近 N 条；复用上次的会话时只补上次投递位置之后的增量，
   * 这样重启期间错过的消息不会丢。历史已经实时收过的消息会被排除。
   */
  private async prepareTurn(state: ChatState, turn: Turn): Promise<Turn> {
    const count = Math.max(0, Math.floor(this.config.history.count))
    if (!this.history || count === 0 || state.historyDone) return turn

    const key = targetKey(state.target)
    const sessionID = await this.ensureSession(state.target)
    if (!sessionID) return turn
    const since = state.sessionCreated ? undefined : this.restoredPositions.get(key)
    try {
      const history = await this.history.fetch(state.target, {
        count,
        ...(since ? { since } : {}),
        exclude: this.incoming.get(key),
      })
      // 补过才算补齐：失败时不留下标记，下一轮还会重试。
      state.historyDone = true
      if (!history.text) return turn
      return {
        ...turn,
        text: `${history.text}\n${turn.text}`,
        files: limitFiles([...turn.files, ...history.files]),
      }
    } catch (error) {
      this.logger.warn(`${targetLabel(state.target)} 补齐历史失败`, error)
      return turn
    }
  }

  /** 把一轮消息投进 OpenCode 会话；失败时由调用方放回队列。 */
  private async dispatch(state: ChatState, turn: Turn): Promise<boolean> {
    // 轮次没带角色时按发送者 QQ 号补；没有发送者时再按聊天本身补。
    const role = turn.role ?? this.roleFor(state.target, turn.senderId)
    state.current = turn
    state.role = role
    state.awaitingSend = true
    // 新的用户轮次重新给一份提醒预算，否则连续几轮不调工具就再也提醒不了。
    state.reminders = 0
    // 轮次边界：发送许可只在本轮有效。新一轮无条件收回上一轮的许可，
    // 免得缓冲消息触发的新一轮带着上一轮的许可开跑。
    state.replyAllowed = false
    state.replyReason = undefined
    const label = targetLabel(state.target)
    this.logger.debug(`${label} 开始投递一轮`, {
      role,
      proactive: turn.proactive === true,
      atMe: turn.atMe,
      ...(turn.traceId ? { trace_id: turn.traceId } : {}),
      ...(turn.source ? { source: turn.source } : {}),
    })
    // 轮次开始时间单独记一份：在途记录拿它当版本，落后一轮的记录盖不掉这一轮。
    // 版本单调递增：时钟回拨时靠下限兜住，新一轮照样写得进共享表。
    state.turnStartedAt = this.nextTurnVersion(state.target)
    // 新的一轮开始：之前 `/stop` 留下的标记失效，模型又可以发消息了。
    state.stopped = false
    let sessionID: string | undefined
    try {
      sessionID = await this.ensureSession(state.target)
      if (!sessionID) {
        this.endTurn(state, "dispatch: 没有会话")
        return false
      }
      // 先把在途状态落盘：进程在模型执行期间重启时，下一实例据此恢复工具权限。
      this.scheduleSave()
      // 模型起跑：从这里开始计时，看这一轮花了多久。
      if (turn.traceId) {
        await this.tracer?.record(
          "agent_start",
          turn.traceId,
          { session_id: sessionID, chars: turn.text.length },
          targetKey(state.target),
        )
      }
      await this.ctx.session.prompt({
        sessionID,
        ...(turn.id ? { id: turn.id } : {}),
        text: turn.text,
        ...(turn.files.length > 0 ? { files: turn.files } : {}),
      })
      state.lastDispatchAt = Date.now()
      if (turn.source) {
        const key = targetKey(state.target)
        this.positions.set(key, turn.source)
        // restoredPositions 是启动时的快照，用来算重启期间的增量，不能被本轮的投递改写。
        this.scheduleSave()
      }
      this.logger.info(`${label} 已投递消息到会话 ${sessionID}`, {
        ...(turn.traceId ? { trace_id: turn.traceId } : {}),
      })
      return true
    } catch (error) {
      this.endTurn(state, "dispatch: 投递失败")
      this.logger.error(`${label} 投递消息失败${sessionID ? `（会话 ${sessionID}）` : ""}`, error)
      return false
    }
  }

  /**
   * 会话即将空闲：有缓存就等结束事件再投递；否则按需提醒模型补一次发送。
   *
   * `background` 只统计本会话自己的后台任务；子会话遗留的任务不会唤醒本会话。
   */
  async handleIdle(
    sessionID: string,
    background: ReadonlyArray<{ sessionID: string }> = [],
  ): Promise<void> {
    const state = this.sessions.get(sessionID)
    if (!state) return
    await this.targetMutex(state.target).runExclusive(async () => {
      const label = targetLabel(state.target)
      this.logger.debug(`${label} 收到 idle 钩子`, this.describeTurn(sessionID))

      if (background.some((task) => task.sessionID === sessionID)) {
        this.logger.debug(`${label} 仍有后台任务，暂不投递缓存`)
        return
      }

      if (await this.idleIsStale(state)) {
        this.logger.debug(`${label} 忽略上一轮迟到的 idle 信号`)
        return
      }

      if (state.buffer.length > 0 || state.pending) {
        // 在 idle 钩子里投递会被并入旧的一轮；等结束事件后再作为新的一轮投递。
        const waiting = state.pending ? "重试上一批" : `投递 ${state.buffer.length} 条缓存消息`
        this.logger.debug(`${label} 空闲，等待${waiting}`)
        return
      }

      // 提醒沿用它正在提醒的那一轮的角色，别把 owner / 管理员降成普通成员。
      const reminderRole = state.current?.role ?? this.defaultRole(state.target)
      // endTurn 会把「等回复」的标记收掉，提醒的判定要用清轮次之前的值。
      const awaitingSend = state.awaitingSend
      this.endTurn(state, "handleIdle")

      if (
        !awaitingSend ||
        !this.config.reminder.enabled ||
        state.reminders >= this.config.reminder.max
      ) {
        this.logger.debug(`${label} 空闲结束，不再提醒`, {
          awaitingSend,
          reminderEnabled: this.config.reminder.enabled,
          reminders: state.reminders,
        })
        state.idleAt = Date.now()
        return
      }

      state.reminders += 1
      state.idleAt = 0
      state.lastDispatchAt = Date.now()
      state.turnStartedAt = this.nextTurnVersion(state.target)
      state.current = {
        text: "[提醒]",
        files: [],
        atMe: false,
        ...(reminderRole ? { role: reminderRole } : {}),
      }
      // 提醒是新的一轮：模型还没发过东西，发送许可要重新给。
      state.awaitingSend = true
      this.logger.warn(`${label} 模型未调用发送工具，提醒第 ${state.reminders} 次`)
      // 群里按约定不主动发言，提醒里得说清楚先说明理由再发。
      const permissionHint =
        this.config.reply.requirePermission && state.target.kind === "group"
          ? "群里要先调用 qq_request_reply 说明为什么要回复，说明之后才能发送。"
          : ""
      try {
        await this.ctx.session.synthetic({
          sessionID,
          text: `[提醒] 你这一轮没有调用任何发送工具，直接输出的文字会被丢弃。请调用 qq_send_message 工具：想回复就 reply=true 并给出 content，不想回复就 reply=false；发送图片、语音、转发或戳一戳也视为已回复。${permissionHint}`,
        })
      } catch (error) {
        state.awaitingSend = false
        this.logger.error(`${label} 发送提醒失败`, error)
      }
    })
  }

  /**
   * 往聊天里补一条固定提示。
   *
   * 同一目标有冷却，连续失败只提示一次；发送失败也只写日志，不影响接下来的缓存投递。
   */
  private async notifyFailure(state: ChatState, text: string): Promise<void> {
    if (!this.notify) return
    const key = targetKey(state.target)
    const now = Date.now()
    const last = this.noticeAt.get(key)
    if (last !== undefined && now - last < FAILURE_NOTICE_INTERVAL_MS) return
    this.noticeAt.set(key, now)
    try {
      await this.notify(state.target, text)
      this.logger.debug(`${targetLabel(state.target)} 已补发失败提示`)
    } catch (error) {
      this.logger.warn(`${targetLabel(state.target)} 补发失败提示失败`, error)
    }
  }

  /**
   * 回合失败或被中断：结束事件之后直接放行缓存。
   *
   * 模型一句话都没发出时往聊天里补一条固定提示，否则群里表现为「不回话」。
   * 上游异常原文只进日志，绝不发到 QQ。
   */
  async handleExecutionEnd(sessionID: string, reason: string, detail?: string): Promise<void> {
    const state = this.sessions.get(sessionID)
    if (!state) return
    await this.targetMutex(state.target).runExclusive(async () => {
      this.logger.debug(
        `${targetLabel(state.target)} 收到执行结束事件（${reason}）`,
        this.describeTurn(sessionID),
      )
      if (await this.idleIsStale(state)) {
        this.logger.debug(`${targetLabel(state.target)} 忽略上一轮迟到的结束事件（${reason}）`)
        return
      }
      const label = targetLabel(state.target)
      const interrupted = reason === "session.execution.interrupted"
      this.logger.warn(`${label} 会话执行结束（${reason}）${detail ? `：${detail}` : ""}`)
      // 模型已经发过东西就不用再补提示；主动搭话失败也不往群里道歉。
      if (state.awaitingSend && !state.current?.proactive) {
        await this.notifyFailure(state, interrupted ? INTERRUPTED_NOTICE : FAILURE_NOTICE)
      }
      this.endTurn(state, `handleExecutionEnd: ${reason}`)
      // 轮次已经结束：被 `/stop` 拦下的那一轮不会再发消息了，限制可以撤掉。
      state.stopped = false
      state.idleAt = Date.now()
      await this.drain(state, true)
    })
  }

  /**
   * 执行结束事件丢失时，用上游会话状态兜底放行缓存。
   * 只在上游确认空闲且本轮确实结束后投递，不会打断仍在运行的长轮次。
   */
  async resumeBuffered(): Promise<void> {
    // 按目标遍历：还没绑定会话的目标同样可能有消息等着投递。
    for (const state of this.states.values()) {
      if (state.buffer.length === 0 && !state.pending) continue
      await this.targetMutex(state.target).runExclusive(() => this.drain(state))
    }
  }

  /** 是否还有消息等着投递。 */
  private hasPendingWork(): boolean {
    for (const state of this.states.values()) {
      if (state.buffer.length > 0 || state.pending) return true
    }
    return false
  }

  /**
   * 缓存里还有消息就保持兜底轮询，全部投出去后立刻停掉。
   *
   * 上游的结束事件可能丢失（断线、事件过期），没有这层兜底缓存的消息会一直压着。
   */
  private syncWatchdog(): void {
    if (this.disposed) return
    if (!this.hasPendingWork()) {
      if (this.watchdog) {
        clearTimeout(this.watchdog)
        this.watchdog = undefined
      }
      return
    }
    if (this.watchdog) return
    this.watchdog = setTimeout(() => {
      this.watchdog = undefined
      void this.runWatchdog()
    }, RESUME_INTERVAL_MS)
    unrefTimer(this.watchdog)
  }

  /** 兜底轮询一轮：按上游会话状态把缓存的消息放出去。 */
  private async runWatchdog(): Promise<void> {
    if (this.disposed) return
    try {
      await this.resumeBuffered()
    } catch (error) {
      this.logger.warn("兜底轮询缓存消息失败", error)
    } finally {
      this.syncWatchdog()
    }
  }

  /** 释放定时器等资源。 */
  dispose(): void {
    this.disposed = true
    if (this.watchdog) {
      clearTimeout(this.watchdog)
      this.watchdog = undefined
    }
    for (const state of this.states.values()) this.clearCollectTimer(state)
  }

  /** 会话状态变为 idle 后，把缓存的消息合并成新的一轮投递。 */
  async flushBuffered(sessionID: string): Promise<void> {
    const state = this.sessions.get(sessionID)
    if (!state) return
    await this.targetMutex(state.target).runExclusive(async () => {
      this.logger.debug(
        `${targetLabel(state.target)} 收到空闲状态事件`,
        this.describeTurn(sessionID),
      )
      if (await this.idleIsStale(state)) {
        this.logger.debug(`${targetLabel(state.target)} 忽略上一轮迟到的结束信号`)
        return
      }
      // 上游已经空闲：被 `/stop` 拦下的那一轮也结束了，限制可以撤掉。
      state.stopped = false
      if (state.buffer.length === 0 && !state.pending) {
        // 只有没有新轮次时，idle 时间才代表当前状态；投递缓存时若也写入，
        // 会与紧接着的 dispatch 落在同一毫秒，误判为新一轮已经结束。
        state.idleAt = Date.now()
        this.endTurn(state, "flushBuffered: 空闲且无缓存")
        return
      }
      this.logger.debug(`${targetLabel(state.target)} 空闲，投递 ${state.buffer.length} 条缓存消息`)
      await this.drain(state, true)
    })
  }

  /** 取得（必要时创建）目标对应的会话；并发调用串行执行，避免重复建会话。 */
  ensureSession(target: ChatTarget): Promise<string | undefined> {
    return this.ensureMutex(target).runExclusive(() => this.resolveSession(target))
  }

  private async resolveSession(target: ChatTarget): Promise<string | undefined> {
    await this.ensureBindings()
    this.ensureChatDirectory(target)
    const state = this.state(target)
    const label = targetLabel(target)
    // 覆盖优先于全局配置；没写覆盖就用全局的。
    const override = await this.overrides?.for(target)
    const agent = override?.agent ?? this.config.agent
    const model = override?.model ?? this.config.model
    // 已经失效的会话：复用时也不能再选它，否则会绑到一个不存在的会话上。
    let stale: string | undefined
    if (state.sessionID) {
      if (await this.sessionExists(target, state.sessionID)) {
        await this.applyOverride(state.sessionID, label, agent, model)
        return state.sessionID
      }
      // 绑定的会话取不到了：先把同一个聊天上还在的历史会话找回，找不到才新建。
      // 直接新建等于把上百条历史留在库里当孤儿，机器人再也看不见。
      stale = state.sessionID
      const recovered = await this.recoverSession(state, target, stale)
      if (recovered) {
        this.logger.info(`${label} 旧会话 ${stale} 不可用，已改用 ${recovered}`)
        await this.applyOverride(recovered, label, agent, model)
        return recovered
      }
      // 旧会话确实没了：先松开绑定（不落盘），新建成功后一次性写回，避免中途存下空绑定。
      this.clearBinding(state)
    }

    if (this.config.reuseSession) {
      const reused = await this.findExistingSession(target, stale)
      // 会话已经绑给别的目标时不能复用，改为新建一个会话。
      if (reused && this.bindSession(state, reused)) {
        this.verifiedSessions.add(reused)
        this.scheduleSave()
        this.logger.info(`${label} 复用已有会话 ${reused}`)
        await this.applyOverride(reused, label, agent, model)
        return reused
      }
    }

    const createOptions = {
      title: targetSessionTitle(target),
      location: this.locationFor(target),
      ...(agent ? { agent } : {}),
      ...(model ? { model } : {}),
      metadata: {
        qqTargetKind: target.kind,
        qqTargetId: target.id,
      },
    }
    let created: Awaited<ReturnType<typeof this.ctx.session.create>>
    try {
      created = await this.ctx.session.create(createOptions)
    } catch {
      // 聊天目录可能在运行期间被手工删掉：补建一次再试。
      this.ensuredDirectories.delete(createOptions.location.directory)
      this.ensureChatDirectory(target)
      created = await this.ctx.session.create(createOptions)
    }
    if (!this.bindSession(state, created.id)) {
      this.logger.error(`${label} 新建会话 ${created.id} 已被其他目标占用`)
      await this.ctx.session.remove({ sessionID: created.id }).catch((error: unknown) => {
        this.logger.warn(`清理冲突会话 ${created.id} 失败`, error)
      })
      return undefined
    }
    this.verifiedSessions.add(created.id)
    state.sessionCreated = true
    // 新建时已经带上覆盖值，记下来就不必再切一次。
    this.appliedOverrides.set(created.id, { agent, model })
    this.scheduleSave()
    this.logger.info(`${label} 新建会话 ${created.id}`)
    return created.id
  }

  /**
   * 找回出问题时仍然存在的历史会话。
   *
   * 绑定的会话读不到时，如果直接解绑并新建，这个聊天之前积累的上下文就断了；
   * 历史会话其实还在库里，只要按 QQ 标记在同一目录里找回来就能接上。
   *
   * @returns 找回的会话 ID；没有可用的历史会话时返回 `undefined`。
   */
  private async recoverSession(
    state: ChatState,
    target: ChatTarget,
    stale: string,
  ): Promise<string | undefined> {
    const candidates = await this.findSessionCandidates(target, stale)
    if (candidates.length === 0) return undefined
    // 消息最多的那条才是真正聊过的会话：重建出来的空会话消息更少。
    const best = await this.pickRichestSession(candidates)
    if (!best) return undefined
    // 旧绑定先松开，但不能顺手把存储里的绑定抹掉：抹掉就再也找不回来了。
    this.clearBinding(state)
    if (!this.bindSession(state, best.id)) return undefined
    this.verifiedSessions.add(best.id)
    this.scheduleSave()
    return best.id
  }

  /**
   * 同一个聊天上仍然存在的历史会话。
   *
   * 先按会话标记匹配；老版本建的会话没有标记，退回按标题匹配。
   * 标题能被用户改过，跨目录又容易撞名，所以标题只在本工作目录里认，
   * 跨目录一律按标记匹配，免得把别的项目里的会话接管过来。
   */
  private async findSessionCandidates(
    target: ChatTarget,
    exclude?: string,
  ): Promise<ListedSession[]> {
    this.ensureChatDirectory(target)
    const byMetadata = (session: ListedSession) => {
      const metadata = session.metadata
      if (!metadata) return false
      if (metadata["qqTargetKind"] !== target.kind) return false
      if (metadata["qqTargetId"] !== target.id) return false
      return session.id !== exclude
    }
    const collect = async (
      directory: string,
      failure: string,
      options: { limit: number; maxPages?: number },
      match: (session: ListedSession) => boolean,
    ): Promise<ListedSession[]> =>
      await findSessions(this.ctx, directory, match, this.logger, failure, options)
    return await collect(
      this.locationFor(target).directory,
      `查找历史会话失败 ${targetLabel(target)}`,
      { limit: SESSION_CANDIDATES },
      byMetadata,
    )
  }

  /** 选出消息最多的那条会话。 */
  private async pickRichestSession(
    candidates: ListedSession[],
  ): Promise<ListedSession | undefined> {
    let best: ListedSession | undefined
    let bestCount = -1
    for (const candidate of candidates) {
      const count = await this.countMessages(candidate.id)
      if (count > bestCount) {
        best = candidate
        bestCount = count
      }
    }
    return best
  }

  /** 会话里的消息条数；读不到时按 0 算。 */
  private async countMessages(sessionID: string): Promise<number> {
    try {
      const messages = await this.ctx.session.context({ sessionID })
      return Array.isArray(messages) ? messages.length : 0
    } catch (error) {
      this.logger.warn(`读取会话 ${sessionID} 的消息失败`, error)
      return 0
    }
  }

  /**
   * 把 agent / 模型覆盖应用到已有会话。
   *
   * 只在覆盖真的变了的时候切换，避免每条消息都动一次会话。
   */
  private async applyOverride(
    sessionID: string,
    label: string,
    agent: string | undefined,
    model: ModelRef | undefined,
  ): Promise<void> {
    const applied = this.appliedOverrides.get(sessionID)
    if (applied?.agent === agent && sameModel(applied?.model, model)) return
    if (agent !== undefined && applied?.agent !== agent) {
      try {
        await this.ctx.session.switchAgent({ sessionID, agent })
        this.logger.info(`${label} 会话 ${sessionID} 切换到 agent ${agent}`)
      } catch (error) {
        this.logger.warn(`${label} 切换 agent ${agent} 失败`, error)
      }
    }
    if (model !== undefined && !sameModel(applied?.model, model)) {
      try {
        await this.ctx.session.switchModel({ sessionID, model })
        this.logger.info(`${label} 会话 ${sessionID} 切换到模型 ${model.providerID}/${model.id}`)
      } catch (error) {
        this.logger.warn(`${label} 切换模型失败`, error)
      }
    }
    this.appliedOverrides.set(sessionID, { agent, model })
  }

  /** 确认绑定仍存在，并且确实属于这个聊天的工作目录。 */
  private async sessionExists(target: ChatTarget, sessionID: string): Promise<boolean> {
    if (this.verifiedSessions.has(sessionID)) return true
    const directory = this.locationFor(target).directory
    try {
      const info = await this.ctx.session.get({ sessionID })
      const actual = (info as { location?: { directory?: unknown } }).location?.directory
      // 旧布局里的会话不在聊天目录下：不做兼容，按过期绑定处理。
      if (typeof actual === "string" && resolve(actual) !== resolve(directory)) {
        this.logger.warn(`会话 ${sessionID} 不在 ${targetLabel(target)} 的工作目录，将重新建立绑定`)
        return false
      }
      this.verifiedSessions.add(sessionID)
      return true
    } catch (error) {
      // 直查只认 sessionID，列表查询才按目录过滤：两种口径不一致时，
      // 明明还在的会话会被当成已删除。直查失败后再按目录确认一次。
      if (await this.sessionInDirectory(target, sessionID)) {
        this.logger.warn(`会话 ${sessionID} 直查失败，但目录列表里仍然存在，继续沿用`)
        this.verifiedSessions.add(sessionID)
        return true
      }
      this.logger.warn(`会话 ${sessionID} 已不存在，将重新建立绑定`, error)
      return false
    }
  }

  /** 会话是否还在这个聊天的工作目录里；直查口径不一致时的兜底判断。 */
  private async sessionInDirectory(target: ChatTarget, sessionID: string): Promise<boolean> {
    this.ensureChatDirectory(target)
    const found = await findSessions(
      this.ctx,
      this.locationFor(target).directory,
      (session) => session.id === sessionID,
      this.logger,
      `查找会话 ${sessionID} 失败`,
      { limit: 1 },
    )
    return found.length > 0
  }

  /** 松开本地绑定：会话不再属于这个目标。 */
  private detachBinding(state: ChatState): void {
    if (!state.sessionID) return
    this.sessions.delete(state.sessionID)
    this.verifiedSessions.delete(state.sessionID)
    this.appliedOverrides.delete(state.sessionID)
    state.sessionID = undefined
  }

  /** 清掉会话绑定，不动上游会话。 */
  private clearBinding(state: ChatState): void {
    if (!state.sessionID) return
    const key = targetKey(state.target)
    const version = this.bindingAt.get(key) ?? Date.now()
    this.detachBinding(state)
    // 墓碑记下被解绑那条绑定的版本：写回时只取消自己这一条，
    // 别的实例在这之后写的新绑定不受影响。
    this.unboundAt.set(key, version)
    this.bindingAt.delete(key)
  }

  /** 丢掉被别的实例解开的绑定：那条绑定已经被明确作废。 */
  private dropBinding(key: string): void {
    const state = this.states.get(key)
    if (!state?.sessionID) return
    this.detachBinding(state)
    this.bindingAt.delete(key)
  }

  /** 绑定会话到目标；一个会话只能绑定一个目标，已有绑定不能被覆盖。 */
  private bindSession(state: ChatState, sessionID: string): boolean {
    if (state.sessionID && state.sessionID !== sessionID) {
      this.logger.error(
        `${targetLabel(state.target)} 已绑定会话 ${state.sessionID}，拒绝覆盖为 ${sessionID}`,
      )
      return false
    }
    const owner = this.sessions.get(sessionID)
    if (owner && targetKey(owner.target) !== targetKey(state.target)) {
      this.logger.error(
        `会话 ${sessionID} 已绑定 ${targetLabel(owner.target)}，不能再次绑定 ${targetLabel(state.target)}`,
      )
      return false
    }
    state.sessionID = sessionID
    this.sessions.set(sessionID, state)
    const key = targetKey(state.target)
    // 绑定版本跟着这次改绑走：写回时只有更新的版本才盖过存储里的那条。
    // 版本单调递增：同一毫秒里反复改绑也不会撞版本，更不会被墓碑误判成旧绑定。
    const previous = Math.max(this.bindingAt.get(key) ?? 0, this.unboundAt.get(key) ?? 0)
    this.bindingAt.set(key, Math.max(Date.now(), previous + 1))
    this.unboundAt.delete(key)
    return true
  }

  /** 查找带相同目标标记的历史会话，取最近的那一条。 */
  private async findExistingSession(
    target: ChatTarget,
    exclude?: string,
  ): Promise<string | undefined> {
    const candidates = await this.findSessionCandidates(target, exclude)
    if (candidates.length === 0) return undefined
    // 列表按创建时间倒序，第一条就是上一次的会话：
    // 复用要的是「接着上次聊」，不是消息最多的那条（那是找回路径要的）。
    return candidates[0]?.id
  }

  /** 主动说话：向目标对应的会话投递一条合成消息。 */
  async proactive(target: ChatTarget, text: string): Promise<void> {
    const state = this.state(target)
    await this.targetMutex(target).runExclusive(async () => {
      if (state.buffer.length > 0 || state.current) return
      const traceId = this.tracer?.startTrace()
      // 先占位，避免用户消息或下一次心跳同时投递。
      state.idleAt = 0
      state.lastDispatchAt = Date.now()
      state.turnStartedAt = this.nextTurnVersion(state.target)
      state.current = {
        text,
        files: [],
        atMe: true,
        proactive: true,
        // 主动说话没有人参与，上下文完全来自聊天内容，权限按最低算。
        role: "proactive",
        ...(traceId ? { traceId } : {}),
      }
      state.role = "proactive"
      state.awaitingSend = true
      state.reminders = 0
      try {
        if (state.sessionID && (await this.sessionRunning(state.sessionID))) {
          this.endTurn(state, "proactive: 上游仍在执行")
          return
        }
        const sessionID = await this.ensureSession(target)
        if (!sessionID) {
          this.endTurn(state, "proactive: 没有会话")
          return
        }
        this.scheduleSave()
        state.lastUserMessageAt = Date.now()
        this.activity[targetKey(target)] = state.lastUserMessageAt
        this.scheduleSave()
        if (traceId) {
          await this.tracer?.record(
            "agent_start",
            traceId,
            { session_id: sessionID, proactive: true },
            targetKey(target),
          )
        }
        await this.ctx.session.synthetic({ sessionID, text })
      } catch (error) {
        state.awaitingSend = false
        this.endTurn(state, "proactive: 投递失败")
        this.logger.error(`${targetLabel(target)} 主动说话失败`, error)
      }
    })
  }
}
