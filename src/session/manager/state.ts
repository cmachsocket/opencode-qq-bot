/**
 * 会话状态的公共访问器：目标与聊天的映射、互斥锁、角色判定与绑定表操作。
 *
 * 每个函数以 host 为第一参数；host 是会话管理器内部状态的持有者。
 */

import { mkdirSync } from "node:fs"
import type { Location } from "@opencode/schema"
import { Mutex } from "async-mutex"
import { isTargetAllowed } from "../../access"
import { type ChatTarget, parseTargetKey, targetKey, targetLabel } from "../../chat"
import { roleForChat, roleOf, type Role } from "../../tools/policy"
import { chatWorkspace } from "../../workspace"
import { type Turn, type ChatState } from "../storage-schema"
import type { ManagerHost } from "./host"

/** 共享状态写锁的重试参数：锁只持有几毫秒，多等一会儿通常就能拿到。 */
export const STATE_LOCK_RETRIES = { retries: 5, factor: 2, minTimeout: 50, maxTimeout: 400 }

/**
 * 聊天目录是会话的工作目录，创建会话之前必须先落到磁盘上。
 *
 * 目录建过一次就不再重复建：消息热路径上不再有文件系统调用，
 * 只有这个聊天第一次用到时才落一次盘。
 */
export function ensureChatDirectory(host: ManagerHost, target: ChatTarget): void {
  const directory = locationFor(host, target).directory
  if (host.ensuredDirectories.has(directory)) return
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  host.ensuredDirectories.add(directory)
}

/** 每个聊天的会话各自落在自己的工作目录里。 */
export function locationFor(host: ManagerHost, target: ChatTarget): Location.PublicRef {
  const { directory } = chatWorkspace(host.home.directory, target)
  // 目录由聊天目标拼出来，这里只是把字符串还原成品牌类型。
  return { directory: directory as Location.PublicRef["directory"] }
}

/**
 * 本实例还能不能写共享状态。
 *
 * 聊天归属是「这个聊天归我处理」的凭据：全部交出去之后别的实例已经接管，
 * 写出去的状态会把接管者的新状态盖掉。
 */
export function writable(host: ManagerHost): boolean {
  if (host.canWrite?.() ?? true) return true
  if (!host.writeBlocked) {
    host.writeBlocked = true
    host.logger.warn("已不再持有任何聊天归属，不再写共享会话状态")
  }
  return false
}

/** 取（必要时创建）某个键对应的互斥锁。 */
export function mutexFor(host: ManagerHost, map: Map<string, Mutex>, key: string): Mutex {
  let mutex = map.get(key)
  if (!mutex) {
    mutex = new Mutex()
    map.set(key, mutex)
  }
  return mutex
}

/** 取目标对应的互斥锁，保证同一目标的状态变更与投递串行执行。 */
export function targetMutex(host: ManagerHost, target: ChatTarget): Mutex {
  return mutexFor(host, host.targetMutexes, targetKey(target))
}

/** 建会话专用的锁，不能和投递锁共用：`Mutex` 不可重入，投递中建会话会死锁。 */
export function ensureMutex(host: ManagerHost, target: ChatTarget): Mutex {
  return mutexFor(host, host.ensureMutexes, targetKey(target))
}

/**
 * 没有任何发送者信息时的角色：私聊按对方的 QQ 号判断，群聊只能按普通成员。
 *
 * 群聊消息入队时都带发送者 QQ 号，只有历史遗留或合成轮次才会走到这里；
 * 能拿到发送者时用 `roleFor` 精确判定。
 */
export function defaultRole(host: ManagerHost, target: ChatTarget): Role {
  return roleForChat(host.config, target)
}

/** 按发送者 QQ 号还原角色；没有发送者时回退到聊天本身。 */
export function roleFor(host: ManagerHost, target: ChatTarget, senderId?: string): Role {
  if (senderId) return roleOf(host.config, senderId)
  return defaultRole(host, target)
}

/**
 * 存储键 → 目标。
 *
 * 键不合法、或者目标已经不在白名单里，都当作没有这一条。
 */
export function allowedTargetFromKey(host: ManagerHost, key: string): ChatTarget | undefined {
  const target = parseTargetKey(key)
  if (!target) return undefined
  if (!isTargetAllowed(host.config.access, target, host.config.ownerQQ)) return undefined
  return target
}

export function chatState(host: ManagerHost, target: ChatTarget): ChatState {
  const key = targetKey(target)
  let state = host.states.get(key)
  if (!state) {
    state = {
      target,
      role: defaultRole(host, target),
      buffer: [],
      pendingAttempts: 0,
      lastDispatchAt: 0,
      idleAt: 0,
      awaitingSend: false,
      reminders: 0,
      lastUserMessageAt: host.activity[key] ?? Date.now(),
      lastRetireAt: 0,
      replyAllowed: false,
      resumeAttempts: 0,
    }
    host.states.set(key, state)
  }
  return state
}

/** 会话 ID 反查目标。 */
export function targetForSession(host: ManagerHost, sessionID: string): ChatTarget | undefined {
  return host.sessions.get(sessionID)?.target
}

/** 当前轮次的消息。 */
export function currentTurn(host: ManagerHost, sessionID: string): Turn | undefined {
  return host.sessions.get(sessionID)?.current
}

/** 该会话当前生效的发送者角色；有在途轮次时以轮次为准。 */
export function currentRole(host: ManagerHost, sessionID: string): Role {
  const state = host.sessions.get(sessionID)
  if (!state) return "member"
  return state.current?.role ?? state.role
}

/**
 * 正在执行的 QQ 轮次：目标、轮次本身与发送者角色。
 *
 * 没有轮次（TUI 里人工驱动）或会话没有绑定 QQ 目标时返回 undefined。
 */
export function activeTurn(
  host: ManagerHost,
  sessionID: string,
): { target: ChatTarget; turn: Turn; role: Role; replied: boolean } | undefined {
  const state = host.sessions.get(sessionID)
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
export function isStopped(host: ManagerHost, sessionID: string): boolean {
  return host.sessions.get(sessionID)?.stopped === true
}

/**
 * 抬高某个目标的在途版本下限。
 *
 * 存储里已有的版本也要算进来：别的实例写的版本更晚时，本地版本必须更大才盖得住。
 */
export function raiseTurnVersion(
  host: ManagerHost,
  target: ChatTarget,
  version: number | undefined,
): void {
  if (version === undefined || !Number.isFinite(version)) return
  const key = targetKey(target)
  const current = host.inflightAt.get(key) ?? 0
  if (version > current) host.inflightAt.set(key, version)
}

/**
 * 取一个新的在途版本：严格大于这个目标已经见过的所有版本。
 *
 * 在途记录靠版本比较新旧（见 `mergeTable`），版本直接用墙上时钟的话，
 * 时钟一回拨（校时、虚拟机快照、NTP 回跳）新轮次的版本就比存量小，
 * 那一轮的在途状态再也写不进共享表。这里给每个目标维护一个下限。
 */
export function nextTurnVersion(host: ManagerHost, target: ChatTarget): number {
  const key = targetKey(target)
  const previous = host.inflightAt.get(key) ?? 0
  const version = Math.max(Date.now(), previous + 1)
  host.inflightAt.set(key, version)
  return version
}

/** 消息收集窗口是否还开着。 */
export function collectOpen(host: ManagerHost, state: ChatState): boolean {
  return state.collectUntil !== undefined && state.collectUntil > Date.now()
}

/** 松开本地绑定：会话不再属于这个目标。 */
export function detachBinding(host: ManagerHost, state: ChatState): void {
  if (!state.sessionID) return
  host.sessions.delete(state.sessionID)
  host.verifiedSessions.delete(state.sessionID)
  host.appliedOverrides.delete(state.sessionID)
  state.sessionID = undefined
}

/** 清掉会话绑定，不动上游会话。 */
export function clearBinding(host: ManagerHost, state: ChatState): void {
  if (!state.sessionID) return
  const key = targetKey(state.target)
  const version = host.bindingAt.get(key) ?? Date.now()
  detachBinding(host, state)
  // 墓碑记下被解绑那条绑定的版本：写回时只取消自己这一条，
  // 别的实例在这之后写的新绑定不受影响。
  host.unboundAt.set(key, version)
  host.bindingAt.delete(key)
}

/** 丢掉被别的实例解开的绑定：那条绑定已经被明确作废。 */
export function dropBinding(host: ManagerHost, key: string): void {
  const state = host.states.get(key)
  if (!state?.sessionID) return
  detachBinding(host, state)
  host.bindingAt.delete(key)
}

/** 绑定会话到目标；一个会话只能绑定一个目标，已有绑定不能被覆盖。 */
export function bindSession(host: ManagerHost, state: ChatState, sessionID: string): boolean {
  if (state.sessionID && state.sessionID !== sessionID) {
    host.logger.error(
      `${targetLabel(state.target)} 已绑定会话 ${state.sessionID}，拒绝覆盖为 ${sessionID}`,
    )
    return false
  }
  const owner = host.sessions.get(sessionID)
  if (owner && targetKey(owner.target) !== targetKey(state.target)) {
    host.logger.error(
      `会话 ${sessionID} 已绑定 ${targetLabel(owner.target)}，不能再次绑定 ${targetLabel(state.target)}`,
    )
    return false
  }
  state.sessionID = sessionID
  host.sessions.set(sessionID, state)
  const key = targetKey(state.target)
  // 绑定版本跟着这次改绑走：写回时只有更新的版本才盖过存储里的那条。
  // 版本单调递增：同一毫秒里反复改绑也不会撞版本，更不会被墓碑误判成旧绑定。
  const previous = Math.max(host.bindingAt.get(key) ?? 0, host.unboundAt.get(key) ?? 0)
  host.bindingAt.set(key, Math.max(Date.now(), previous + 1))
  host.unboundAt.delete(key)
  return true
}
