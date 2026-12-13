/**
 * 启动时把共享存储里的绑定、位置与在途轮次读回来。
 *
 * 每个函数以 host 为第一参数；host 是会话管理器内部状态的持有者。
 */

import { targetKey, targetLabel } from "../../chat"
import {
  BINDINGS_KEY,
  ACTIVITY_KEY,
  POSITIONS_KEY,
  INFLIGHT_KEY,
  UNBOUND_KEY,
  parseInflight,
  parseBindings,
  parseTombstones,
  parsePosition,
} from "../storage-schema"
import {
  allowedTargetFromKey,
  bindSession,
  chatState,
  defaultRole,
  raiseTurnVersion,
  roleFor,
} from "./state"
import { readStored } from "./storage"
import { sessionRunning } from "./turns"
import type { ManagerHost } from "./host"

/** 载入上次运行时保存的目标与会话绑定。 */
export async function load(host: ManagerHost): Promise<void> {
  await ensureBindings(host)
  await raiseStoredTurnVersions(host)
}

/**
 * 用存储里已有的在途记录抬高版本下限。
 *
 * 共享表里那条记录的版本是别的实例写下的：本地时钟比它慢时（校时回拨、
 * 虚拟机快照恢复），新一轮的版本必须比它大才盖得住，否则这一轮的在途状态
 * 永远写不进共享表，重启后又按旧记录恢复。
 */
export async function raiseStoredTurnVersions(host: ManagerHost): Promise<void> {
  const stored = await readStored(host, INFLIGHT_KEY, "读取在途轮次失败")
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return
  for (const [key, value] of Object.entries(stored)) {
    const target = allowedTargetFromKey(host, key)
    if (!target) continue
    const record = parseInflight(value)
    if (!record) continue
    raiseTurnVersion(host, target, record.turnStartedAt ?? record.lastDispatchAt)
  }
}

/**
 * 恢复重启前仍在执行的轮次。
 *
 * 上游会把没跑完的轮次接着跑；插件这边不恢复的话，模型再调用 QQ 工具
 * 就会被当成「没有轮次」而拒绝。上游还在执行的照原样恢复；已经空闲的，
 * 模型没发过话就标成待续跑，接手方准备就绪后补一条续跑指令。
 */
export async function restoreInflight(host: ManagerHost): Promise<number> {
  let stored: unknown
  try {
    stored = await host.ctx.storage.get(INFLIGHT_KEY)
  } catch (error) {
    host.logger.warn("读取在途轮次失败", error)
    return 0
  }
  const records =
    stored && typeof stored === "object" && !Array.isArray(stored)
      ? (stored as Record<string, unknown>)
      : {}
  let restored = 0
  for (const [key, value] of Object.entries(records)) {
    const target = allowedTargetFromKey(host, key)
    if (!target) continue
    const record = parseInflight(value)
    if (!record) continue
    // 存储里的版本就是下限：新一轮的版本必须比它大，时钟回拨也一样。
    // 不管这一轮要不要恢复，下限都得先抬起来。
    raiseTurnVersion(host, target, record.turnStartedAt ?? record.lastDispatchAt)
    const state = host.states.get(targetKey(target))
    // 已经有这一轮的状态（例如刚从上一个实例接手）就不要覆盖。
    if (!state || state.current || state.sessionID !== record.sessionID) continue
    // 记录里带着喊停标记：这一轮是用户叫停的，重启后也不能当成意外中断续跑。
    if (record.stopRequestedAt !== undefined) {
      state.stopRequestedAt = record.stopRequestedAt
      state.stopped = true
      // 喊停的轮次不恢复：上游那一轮用户已经不想要了。
      continue
    }
    // 上游已经空闲：这一轮要么跑完了，要么被打断在半路。
    // 模型发过话就当跑完；一句话都没发过就留着，等实例装好后接着跑。
    const running = await sessionRunning(host, record.sessionID)
    if (!running && !record.awaitingSend) continue
    const role = record.role ?? roleFor(host, target, record.senderId)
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
    // 续跑预算跟着落盘记录回来：预算不能因为重启归零（否则上限可以被重启绕过）。
    state.resumeAttempts = record.resumeAttempts ?? 0
    // 上游还在跑的话等它自己的结束事件；已经空闲的就标成待续跑。
    state.resumeNeeded = running ? undefined : true
    restored += 1
    if (running) {
      host.logger.warn(`${targetLabel(target)} 恢复重启前仍在执行的一轮，角色 ${role}`)
    } else {
      host.logger.warn(`${targetLabel(target)} 重启前这一轮被打断，准备续跑，角色 ${role}`)
    }
  }
  // 老版本或落盘失败时没有记录，但上游确实还在跑：按聊天恢复角色，
  // 至少别让这一轮调用 QQ 工具时被当成「没有轮次」。
  for (const state of host.states.values()) {
    if (!state.sessionID || state.current) continue
    if (records[targetKey(state.target)] !== undefined) continue
    if (!(await sessionRunning(host, state.sessionID))) continue
    const role = defaultRole(host, state.target)
    state.current = { text: "", files: [], atMe: false, role }
    state.role = role
    // 不知道模型是否已经发过，按还没发送处理：否则发送守卫会把第一次发送也拒掉。
    state.awaitingSend = true
    restored += 1
    host.logger.warn(`${targetLabel(state.target)} 上游仍在执行，按 ${role} 恢复这一轮的工具权限`)
  }
  return restored
}

export function ensureBindings(host: ManagerHost): Promise<void> {
  host.bindingsLoaded ??= readBindings(host)
  return host.bindingsLoaded
}

/** 从插件存储恢复绑定；读取失败只告警，不影响正常使用。 */
export async function readBindings(host: ManagerHost): Promise<void> {
  // 解绑记录先读：明确解开的绑定恢复出来之后也不该再被写回去。
  const tombstones = parseTombstones(await readStored(host, UNBOUND_KEY, "读取解绑记录失败"))
  for (const [key, at] of tombstones) host.unboundAt.set(key, at)
  let stored: unknown
  try {
    stored = await host.ctx.storage.get(BINDINGS_KEY)
  } catch (error) {
    host.logger.warn("读取会话绑定失败", error)
  }
  let restored = 0
  for (const [key, entry] of parseBindings(stored)) {
    const target = allowedTargetFromKey(host, key)
    if (!target) continue
    const tombstone = host.unboundAt.get(key)
    if (tombstone !== undefined) {
      // 解绑之后才有的绑定：墓碑过期，清掉后照常恢复。
      if (entry.at > tombstone) host.unboundAt.delete(key)
      // 否则这条绑定已经被明确解开，不能再恢复出来。
      else continue
    }
    if (!bindSession(host, chatState(host, target), entry.sessionID)) continue
    // 版本沿用存储里的值：写回时不能宣称自己比存储里那条更新。
    host.bindingAt.set(key, entry.at)
    restored += 1
  }
  if (restored > 0) host.logger.debug(`已恢复 ${restored} 个目标的会话绑定`)

  try {
    const activity = await host.ctx.storage.get(ACTIVITY_KEY)
    if (activity && typeof activity === "object" && !Array.isArray(activity)) {
      for (const [key, value] of Object.entries(activity)) {
        const target = allowedTargetFromKey(host, key)
        if (!target) continue
        if (typeof value !== "number" || !Number.isFinite(value)) continue
        host.activity[targetKey(target)] = value
        const state = host.states.get(targetKey(target))
        if (state) state.lastUserMessageAt = value
      }
    }
  } catch (error) {
    host.logger.warn("读取目标活跃时间失败", error)
  }

  await readPositions(host)
}

/** 从插件存储恢复每个目标已投递到的位置。 */
export async function readPositions(host: ManagerHost): Promise<void> {
  let stored: unknown
  try {
    stored = await host.ctx.storage.get(POSITIONS_KEY)
  } catch (error) {
    host.logger.warn("读取消息位置失败", error)
    return
  }
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return
  for (const [key, value] of Object.entries(stored)) {
    const target = allowedTargetFromKey(host, key)
    if (!target) continue
    const position = parsePosition(value)
    if (!position) continue
    host.positions.set(key, position)
    host.restoredPositions.set(key, position)
  }
}
