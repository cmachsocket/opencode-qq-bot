/**
 * 交接状态：实例换人时移交的会话状态，以及它在共享存储里的编码。
 *
 * 交接分两条通道：进程内的那条由实例注册表传给同机上接管本实例的新实例，
 * 跨进程的那条走插件存储、键按聊天分开。两条通道共用同一份状态结构。
 */

import type { Plugin, StorageScanOptions, StorageScanResult } from "@opencode/plugin"
import { type ChatTarget, targetKey } from "../chat"
import type { Logger } from "../logger"
import {
  type StoredJson,
  type Turn,
  parseStoredTarget,
  parseStoredTurn,
  toMillis,
  toStoredTurn,
} from "./storage-schema"

/** 插件存储里保存交接状态的键：旧格式，所有聊天挤在一条记录里。 */
export const HANDOVER_KEY = "handover"

/**
 * 交接状态按聊天分键的键前缀：`handover:group:100` 只属于那个聊天。
 *
 * 分键之后各聊天的属主各写各的：谁写都不会盖掉别人的在途状态，
 * 取走也只影响被取的那个聊天。
 */
export const HANDOVER_PREFIX = "handover:"

/** 扫描交接状态键时每页取多少条。 */
export const HANDOVER_SCAN_LIMIT = 100

/** 扫描交接状态键时最多翻多少页：防止游标异常时一直翻下去。 */
export const HANDOVER_SCAN_PAGES = 50

/**
 * 共享状态里的交接记录多久算过期。
 *
 * 记录是卸载时刚写下的，下一个持锁者通常在半分钟内接手。
 * 机器被占住、接班进程迟迟没起来时记录会一直留着：
 * 过期之后不能再拿，那一轮多半早就结束，接着它只会留下一个假的在途轮次。
 */
export const HANDOVER_TTL_MS = 5 * 60_000

/** 交接时等在途投递落地的最长时间（毫秒）。 */
export const HANDOVER_WAIT_MS = 3_000

/** 存进共享存储的交接状态。 */
export function toStoredState(state: HandoverState): HandoverState {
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
    ...(state.resumeNeeded ? { resumeNeeded: true } : {}),
    ...(state.resumeAttempts !== undefined ? { resumeAttempts: state.resumeAttempts } : {}),
    ...(state.stopRequestedAt !== undefined ? { stopRequestedAt: state.stopRequestedAt } : {}),
  }
}

/** 解析存储里的交接状态，格式不对时忽略这一条。 */
export function parseStoredState(value: unknown): HandoverState | undefined {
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
    ...(record.resumeNeeded === true ? { resumeNeeded: true } : {}),
    // 续跑预算与 `/stop` 标记：接手方接着用这个预算，喊停过的轮次不再续跑。
    ...(typeof record.resumeAttempts === "number" && Number.isFinite(record.resumeAttempts)
      ? { resumeAttempts: record.resumeAttempts }
      : {}),
    ...(typeof record.stopRequestedAt === "number" && Number.isFinite(record.stopRequestedAt)
      ? { stopRequestedAt: record.stopRequestedAt }
      : {}),
  }
}

/**
 * 解析存储里的交接记录。
 *
 * 记录是本插件自己写下的，格式不对就整份丢掉：
 * 半个交接状态比没有更糟，接手方会拿到对不上的会话。
 */
export function parseHandover(
  stored: unknown,
): { at: number; states: HandoverState[] } | undefined {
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
export function handoverKey(target: ChatTarget): string {
  return `${HANDOVER_PREFIX}${targetKey(target)}`
}

/**
 * 解析按聊天分键的交接记录。
 *
 * 记录是本插件自己写下的，格式不对就整条丢掉：
 * 半个交接状态比没有更糟，接手方会拿到对不上的会话。
 */
export function parseHandoverEntry(
  value: unknown,
): { at: number; state: HandoverState } | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const record = value as { at?: unknown; state?: unknown }
  if (typeof record.at !== "number" || !Number.isFinite(record.at)) return undefined
  const state = parseStoredState(record.state)
  if (!state) return undefined
  return { at: record.at, state }
}

/** 上游会话是否仍在执行；依据 `time.busy` 是否晚于 `time.idle`。 */
export function upstreamRunning(time: unknown): boolean {
  if (!time || typeof time !== "object") return false
  const { busy, idle } = time as { busy?: unknown; idle?: unknown }
  const busyAt = toMillis(busy)
  if (busyAt === undefined) return false
  const idleAt = toMillis(idle)
  return idleAt === undefined || busyAt > idleAt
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
  /** 这一轮交出去时还没跑完：接手方要发一条续跑指令，不能当成已经完成。 */
  resumeNeeded?: boolean
  /** 本轮已经自动续跑过几次：接手方接着用这个预算。 */
  resumeAttempts?: number
  /** 最近一次 `/stop` 的时间戳（毫秒）：用户喊停过的轮次接手后不再续跑。 */
  stopRequestedAt?: number
}

/** 在共享状态的跨进程写锁里跑一段读-改-写。 */
export type StateLockRunner = <T>(
  run: () => Promise<T>,
  onLockFailure?: "skip" | "unlocked",
) => Promise<T | undefined>

export interface HandoverStoreOptions {
  /** 插件存储：交接状态存在这里，跨进程的属主都看同一份。 */
  storage: Plugin.Context["storage"]
  /** 日志。 */
  logger: Logger
  /** 共享状态的写入准入；返回 false 表示本实例已不独占机器。 */
  canWrite?: () => boolean
  /** 跨进程写锁；不传就直接跑（单机与测试场景）。 */
  withLock?: StateLockRunner
}

/**
 * 一次交接写入的结果。
 *
 * 调用方靠它判断本地那份在途状态能不能清掉：写失败时本地还得留着，
 * 写进去了才轮到接手方接手。
 */
export interface HandoverStoreResult {
  /** 写进共享存储的状态数。 */
  stored: number
  /** 共享存储里已经有记录、没动的状态数。 */
  kept: number
  /** 写失败的状态数。 */
  failed: number
}

/**
 * 交接状态在共享存储里的读写。
 *
 * 新版的宿主支持按前缀扫描存储，交接状态按聊天分键：一个聊天一条，
 * 各属主各写各的，谁都不会盖掉别人的在途状态。
 *
 * 旧版的宿主只有一条键，所有聊天挤在一条记录里；这条路径要放进共享状态的
 * 跨进程写锁，否则两个属主同时读-改-写会互相覆盖。
 */
export class HandoverStore {
  private readonly storage: Plugin.Context["storage"]
  private readonly logger: Logger
  private readonly canWrite: () => boolean
  private readonly withLock: StateLockRunner

  constructor(options: HandoverStoreOptions) {
    this.storage = options.storage
    this.logger = options.logger
    this.canWrite = options.canWrite ?? (() => true)
    this.withLock = options.withLock ?? (async (run) => run())
  }

  /**
   * 把在途状态写进共享存储。
   *
   * @param states 要写进去的状态。
   * @param unowned 不属于本实例的聊天怎么处理：`skip` 跳过，`keep` 只在还没有记录时补写。
   * @param owned 判断某个聊天是不是还归本实例管着。
   * @returns 写入结果：写进去、没动、写失败各有多少条。
   */
  async store(
    states: readonly HandoverState[],
    unowned: "skip" | "keep",
    owned: (target: ChatTarget) => boolean,
  ): Promise<HandoverStoreResult> {
    const at = Date.now()
    const scan = this.scanStorage()
    if (scan) {
      // 按聊天分键：每个聊天一条，各属主各写各的，互不覆盖。
      const result: HandoverStoreResult = { stored: 0, kept: 0, failed: 0 }
      for (const state of states) {
        const mine = owned(state.target)
        if (!mine && unowned === "skip") continue
        try {
          // keep：别人的聊天已经有记录就不动，那多半是属主刚写的。
          if (!mine && (await this.storage.get(handoverKey(state.target))) !== undefined) {
            result.kept += 1
            continue
          }
          await this.storage.set(handoverKey(state.target), {
            at,
            state: toStoredState(state),
          } as unknown as StoredJson)
          result.stored += 1
        } catch (error) {
          this.logger.error("保存交接状态失败", error)
          result.failed += 1
        }
      }
      return result
    }
    // 宿主不支持按前缀扫描：退回整包一条。多个属主同时读-改-写会互相覆盖，
    // 用共享状态的跨进程写锁把整段串行化。
    const result = await this.withLock(async () => {
      // 等锁期间可能已经失去聊天属主：这时写出去只会覆盖接管者的状态。
      // keep 只补缺失记录、不会覆盖，所以即使实例级闸门已关也允许写。
      if (unowned === "skip" && !this.canWrite()) return { stored: 0, kept: 0, failed: 0 }
      const merged = new Map<string, HandoverState>()
      try {
        const existing = parseHandover(await this.storage.get(HANDOVER_KEY))
        for (const item of existing?.states ?? []) merged.set(targetKey(item.target), item)
      } catch (error) {
        this.logger.warn("读取交接状态失败", error)
      }
      const outcome: HandoverStoreResult = { stored: 0, kept: 0, failed: 0 }
      for (const state of states) {
        const key = targetKey(state.target)
        if (!owned(state.target)) {
          if (unowned === "skip") continue
          // keep：已经有记录就不动。
          if (merged.has(key)) {
            outcome.kept += 1
            continue
          }
        }
        merged.set(key, toStoredState(state))
        outcome.stored += 1
      }
      const record = {
        at: Date.now(),
        states: [...merged.values()],
      }
      try {
        await this.storage.set(HANDOVER_KEY, record as unknown as StoredJson)
      } catch (error) {
        this.logger.error("保存交接状态失败", error)
        outcome.stored = 0
        outcome.failed = states.length - outcome.kept
      }
      return outcome
    }, "skip")
    // 拿不到写锁就等于没写进去：交给调用方决定要不要留着本地这份。
    return result ?? { stored: 0, kept: 0, failed: states.length }
  }

  /**
   * 取走共享存储里的全部交接状态：跨进程接手在途轮次时用。
   *
   * 取走即删：这份状态只交给一个接手方，第二个来拿的只能拿到空表。
   * 过期的那份也一并清掉，别留给后面的实例。
   */
  async takeAll(): Promise<HandoverState[]> {
    const scan = this.scanStorage()
    if (scan) {
      const states: HandoverState[] = []
      const seen = new Set<string>()
      for (const key of await this.handoverKeys(scan)) {
        let stored: unknown
        try {
          stored = await this.storage.get(key)
        } catch (error) {
          this.logger.warn("读取交接状态失败", error)
          continue
        }
        // 取走即删：只影响这一个聊天。
        try {
          await this.storage.remove(key)
        } catch (error) {
          this.logger.warn("清理交接状态失败", error)
        }
        const entry = parseHandoverEntry(stored)
        if (!entry) continue
        if (this.expired(entry.at)) continue
        seen.add(targetKey(entry.state.target))
        states.push(entry.state)
      }
      // 旧版本把全部聊天挤在一条记录里：升级后的第一次启动仍要接得住。
      // 已经按聊天分键取到的状态优先，同一聊天不重复接手。
      let legacy: unknown
      try {
        legacy = await this.storage.get(HANDOVER_KEY)
      } catch (error) {
        this.logger.warn("读取交接状态失败", error)
        return states
      }
      if (legacy === undefined) return states
      await this.clearLegacy()
      const record = parseHandover(legacy)
      if (!record) return states
      if (this.expired(record.at)) return states
      for (const item of record.states) {
        const key = targetKey(item.target)
        if (seen.has(key)) continue
        seen.add(key)
        states.push(item)
      }
      return states
    }
    // 旧宿主只有一条键：取走与删除要放进写锁，否则可能删掉属主刚合并进来的记录。
    const stored = await this.withLock(
      async () => {
        let raw: unknown
        try {
          raw = await this.storage.get(HANDOVER_KEY)
        } catch (error) {
          this.logger.warn("读取交接状态失败", error)
          return undefined
        }
        await this.clearLegacy()
        return raw
      },
      // 拿不到锁也照读：丢一次接手比卡住启动更糟，归属认领会挡住误接。
      "unlocked",
    )
    if (stored === undefined) return []
    const record = parseHandover(stored)
    if (!record) return []
    if (this.expired(record.at)) return []
    return record.states
  }

  /**
   * 取走一个聊天的交接状态：认领到聊天之后单独接手它。
   *
   * 只影响这一个聊天，别的聊天留在存储里等各自的属主。
   *
   * @returns 可以接手的聊天状态；没有记录或已过期时为 undefined。
   */
  async takeFor(target: ChatTarget): Promise<HandoverState | undefined> {
    const scan = this.scanStorage()
    if (scan) {
      const key = handoverKey(target)
      let stored: unknown
      try {
        stored = await this.storage.get(key)
      } catch (error) {
        this.logger.warn("读取交接状态失败", error)
        return undefined
      }
      try {
        await this.storage.remove(key)
      } catch (error) {
        this.logger.warn("清理交接状态失败", error)
      }
      const entry = parseHandoverEntry(stored)
      if (!entry) return undefined
      if (this.expired(entry.at)) return undefined
      return entry.state
    }
    // 旧宿主只有一条键：拿走这个聊天，其余的放回去。
    const found = await this.withLock(async () => {
      let raw: unknown
      try {
        raw = await this.storage.get(HANDOVER_KEY)
      } catch (error) {
        this.logger.warn("读取交接状态失败", error)
        return undefined
      }
      const record = parseHandover(raw)
      if (!record) {
        await this.clearLegacy()
        return undefined
      }
      const key = targetKey(target)
      const item = record.states.find((state) => targetKey(state.target) === key)
      const rest = record.states.filter((state) => targetKey(state.target) !== key)
      if (rest.length === 0) {
        await this.clearLegacy()
      } else {
        try {
          await this.storage.set(HANDOVER_KEY, {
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
    if (this.expired(found.at)) return undefined
    return found.state
  }

  /** 交接记录是否已经过期。 */
  private expired(at: number): boolean {
    if (Date.now() - at <= HANDOVER_TTL_MS) return false
    this.logger.warn("共享状态里的交接状态已过期，丢弃")
    return true
  }

  /** 清掉共享存储里的旧格式交接状态。 */
  private async clearLegacy(): Promise<void> {
    try {
      await this.storage.remove(HANDOVER_KEY)
    } catch (error) {
      this.logger.warn("清理交接状态失败", error)
    }
  }

  /**
   * 宿主能不能按前缀扫描存储键。
   *
   * 旧版本的宿主没有 scan，只能退回「所有聊天挤在一条记录里」的老格式。
   */
  private scanStorage(): ((options: StorageScanOptions) => Promise<StorageScanResult>) | undefined {
    const storage = this.storage as {
      scan?: (options: StorageScanOptions) => Promise<StorageScanResult>
    }
    return typeof storage.scan === "function" ? storage.scan.bind(this.storage) : undefined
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
}
