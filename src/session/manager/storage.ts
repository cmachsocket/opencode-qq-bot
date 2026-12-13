/**
 * 共享存储的写入路径：绑定表、活动度、位置与在途轮次的落盘。
 *
 * 每个函数以 host 为第一参数；host 是会话管理器内部状态的持有者。
 */

import { unrefTimer } from "../../async"
import { parseTargetKey, targetKey } from "../../chat"
import type { HistoryPosition } from "../../naplink/history"
import { acquireStateLock, type StateLock } from "../../state-lock"
import {
  BINDINGS_KEY,
  ACTIVITY_KEY,
  POSITIONS_KEY,
  INFLIGHT_KEY,
  UNBOUND_KEY,
  PERSIST_RETRY_LIMIT,
  PERSIST_RETRY_BASE_MS,
  PERSIST_RETRY_MAX_MS,
  MAX_BINDINGS,
  type StoredBinding,
  parseBindings,
  parseActivity,
  parsePositions,
  parseInflightTable,
  parseTombstones,
  sameTombstones,
  type StoredJson,
  type InflightTurn,
} from "../storage-schema"
import {
  STATE_LOCK_RETRIES,
  allowedTargetFromKey,
  dropBinding,
  raiseTurnVersion,
  writable,
} from "./state"
import type { ManagerHost } from "./host"

/** 绑定或活跃时间变化后写回插件存储，串行执行避免互相覆盖。 */
export function scheduleSave(host: ManagerHost): void {
  if (!writable(host)) return
  void host.saveMutex
    .runExclusive(() => persist(host))
    .catch((error: unknown) => host.logger.error("保存会话状态失败", error))
}

/**
 * 落盘会话状态。
 *
 * 共享状态是全机器共用的：写之前先拿跨进程写锁，
 * 让读-改-写落在同一段临界区里，两个实例不会各写一份整表互相覆盖。
 */
export async function persist(host: ManagerHost): Promise<void> {
  const lockPath = host.home.lockPath
  if (!lockPath) {
    await persistTables(host)
    return
  }
  let lock: StateLock | undefined
  try {
    lock = await acquireStateLock(lockPath, {
      // 锁只持有几毫秒，多等一会儿通常就能拿到。
      retries: STATE_LOCK_RETRIES,
      onCompromised: (error) => host.logger.error("共享状态写锁失效", error),
    })
  } catch (error) {
    // 拿不到锁就不能硬写：写出去可能把别的实例的状态盖掉。
    host.logger.error("获取共享状态写锁失败，本轮状态不落盘", error)
    return
  }
  if (!lock) {
    host.logger.warn("共享状态写锁被占用，将稍后重试保存")
    schedulePersistRetry(host)
    return
  }
  try {
    // 等锁期间可能已经失去机器锁：这时写出去只会覆盖接管者的状态。
    if (!writable(host)) return
    await persistTables(host)
    host.persistRetries = 0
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
export function schedulePersistRetry(host: ManagerHost): void {
  if (host.persistRetry) return
  if (host.persistRetries >= PERSIST_RETRY_LIMIT) {
    host.logger.error("共享状态写锁一直被占用，本轮状态未落盘")
    return
  }
  host.persistRetries += 1
  const delay = Math.min(
    PERSIST_RETRY_MAX_MS,
    PERSIST_RETRY_BASE_MS * 2 ** (host.persistRetries - 1),
  )
  host.persistRetry = setTimeout(() => {
    host.persistRetry = undefined
    void host.saveMutex
      .runExclusive(() => persist(host))
      .catch((error: unknown) => host.logger.error("保存会话状态失败", error))
  }, delay)
  unrefTimer(host.persistRetry)
}

/** 把四张状态表写回插件存储。 */
export async function persistTables(host: ManagerHost): Promise<void> {
  await writeBindings(host)
  await writeActivity(host)
  await writePositions(host)
  await writeInflight(host)
}

/** 写插件存储；失败只记日志，不影响主流程。 */
export async function store(
  host: ManagerHost,
  key: string,
  value: StoredJson,
  failure: string,
): Promise<void> {
  if (!writable(host)) return
  try {
    await host.ctx.storage.set(key, value)
  } catch (error) {
    host.logger.error(failure, error)
  }
}

/** 读插件存储里的原始值；失败只告警，按空表继续。 */
export async function readStored(
  host: ManagerHost,
  key: string,
  failure: string,
): Promise<unknown> {
  try {
    return await host.ctx.storage.get(key)
  } catch (error) {
    host.logger.warn(failure, error)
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
export async function mergeTable<T>(
  host: ManagerHost,
  key: string,
  local: Map<string, T>,
  version: (value: T) => number,
  parse: (stored: unknown) => Map<string, T>,
  cleared: Map<string, number>,
  failure: string,
): Promise<void> {
  const stored = parse(await readStored(host, key, `读取 ${key} 失败`))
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
  await store(host, key, merged as StoredJson, failure)
}

/**
 * 写会话绑定：只覆盖自己更新过的条目，别的实例写的条目原样保留。
 *
 * 解绑记录（墓碑）一起合并：明确解开的绑定不能被旧实例写回来，
 * 否则用户刚删掉的会话又会在下次重启后复活。
 */
export async function writeBindings(host: ManagerHost): Promise<void> {
  const local = new Map<string, StoredBinding>()
  for (const state of host.states.values()) {
    if (!state.sessionID) continue
    const key = targetKey(state.target)
    local.set(key, { sessionID: state.sessionID, at: host.bindingAt.get(key) ?? 0 })
  }
  const stored = parseBindings(await readStored(host, BINDINGS_KEY, "读取会话绑定失败"))
  const storedTombstones = parseTombstones(await readStored(host, UNBOUND_KEY, "读取解绑记录失败"))
  // 两边的解绑记录取更新的那条：谁都可能解过同一个目标。
  const tombstones = new Map<string, number>(storedTombstones)
  for (const [key, at] of host.unboundAt) {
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
        host.logger.warn(`${key} 的绑定已被解绑，不再写回共享状态`)
        dropBinding(host, key)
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
    if (!allowedTargetFromKey(host, key)) {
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
    await store(host, UNBOUND_KEY, Object.fromEntries(tombstones) as StoredJson, "保存解绑记录失败")
  }
  await store(
    host,
    BINDINGS_KEY,
    Object.fromEntries(merged) as unknown as StoredJson,
    "保存会话绑定失败",
  )
  // 合并后的墓碑留在内存里：下一次写之前还用得上。
  host.unboundAt.clear()
  for (const [key, at] of tombstones) host.unboundAt.set(key, at)
}

/** 写目标活跃时间：时间戳更新的一方为准。 */
export async function writeActivity(host: ManagerHost): Promise<void> {
  const local = new Map<string, number>()
  for (const [key, at] of Object.entries(host.activity)) local.set(key, at)
  await mergeTable(
    host,
    ACTIVITY_KEY,
    local,
    (value) => value,
    parseActivity,
    new Map<string, number>(),
    "保存目标活跃时间失败",
  )
}

/** 写消息位置：位置时间更新的一方为准。 */
export async function writePositions(host: ManagerHost): Promise<void> {
  const local = new Map<string, HistoryPosition>()
  for (const [key, position] of host.positions) local.set(key, position)
  await mergeTable(
    host,
    POSITIONS_KEY,
    local,
    (value) => value.time,
    parsePositions,
    new Map<string, number>(),
    "保存消息位置失败",
  )
}

/** 把正在执行的轮次写回存储，重启后据此恢复工具权限。 */
export async function writeInflight(host: ManagerHost): Promise<void> {
  const local = new Map<string, InflightTurn>()
  const now = Date.now()
  for (const state of host.states.values()) {
    const turn = state.current
    const stoppedAt = state.stopRequestedAt
    // 喊停过的轮次也要留一条记录：轮次结束时记录会被删掉，
    // 标记跟着没了，重启后就会把用户叫停的打断当成意外中断续跑。
    if (!state.sessionID) continue
    // 正常轮次要留下记录；喊停过的轮次也要留：标记跟着轮次一起没了，
    // 重启后就会把用户叫停的打断当成意外中断续跑。
    if (!turn && stoppedAt === undefined) continue
    // 喊停的记录用喊停时间当版本：它比这一轮的任何时间都新，写回去盖得住旧记录。
    const version = stoppedAt ?? state.turnStartedAt
    local.set(targetKey(state.target), {
      sessionID: state.sessionID,
      // 轮次没带角色时用会话角色，重启后不要丢掉 owner / 管理员。
      role: turn?.role ?? state.role,
      ...(turn?.senderId ? { senderId: turn.senderId } : {}),
      atMe: turn?.atMe ?? false,
      ...(turn?.wake ? { wake: turn.wake } : {}),
      ...(turn?.suppress ? { suppress: true } : {}),
      ...(turn?.proactive ? { proactive: true } : {}),
      ...(turn?.traceId ? { traceId: turn.traceId } : {}),
      awaitingSend: state.awaitingSend,
      reminders: state.reminders,
      lastDispatchAt: state.lastDispatchAt,
      ...(version !== undefined ? { turnStartedAt: version } : {}),
      // 续跑预算与 `/stop` 标记一起落盘：重启后预算不能归零，
      // 用户喊停过的轮次也不能被当成意外中断续跑。
      resumeAttempts: state.resumeAttempts,
      ...(stoppedAt !== undefined ? { stopRequestedAt: stoppedAt } : {}),
      idleAt: state.idleAt,
      at: now,
    })
  }
  // 存储里已有的版本也要算进下限：别的实例写的版本更晚时，
  // 本地下一轮的版本必须比它大才盖得住，不能被时钟差永久压住。
  const stored = parseInflightTable(await readStored(host, INFLIGHT_KEY, "读取在途轮次失败"))
  for (const [key, record] of stored) {
    const target = parseTargetKey(key)
    if (target) raiseTurnVersion(host, target, record.turnStartedAt ?? record.lastDispatchAt)
  }
  await mergeTable(
    host,
    INFLIGHT_KEY,
    local,
    // 版本取轮次开始时间：旧实例残留的在途记录不会盖掉新一轮。
    (value) => value.turnStartedAt ?? value.lastDispatchAt,
    parseInflightTable,
    host.turnClearedAt,
    "保存在途轮次失败",
  )
}

/** 等待所有待写入的绑定落盘。 */
export async function flush(host: ManagerHost): Promise<void> {
  if (!writable(host)) return
  await host.saveMutex.runExclusive(() => persist(host))
}
