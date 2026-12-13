/**
 * 在途轮次的交接：导出、写入、认领与等待。
 *
 * 每个函数以 host 为第一参数；host 是会话管理器内部状态的持有者。
 */

import { isTargetAllowed } from "../../access"
import { unrefTimer } from "../../async"
import { type ChatTarget, targetKey, targetLabel } from "../../chat"
import { acquireStateLock, type StateLock } from "../../state-lock"
import type { ChatState } from "../storage-schema"
import { HANDOVER_WAIT_MS, type HandoverState, type HandoverStoreResult } from "../handover"
import {
  STATE_LOCK_RETRIES,
  bindSession,
  chatState,
  defaultRole,
  raiseTurnVersion,
  targetMutex,
  writable,
} from "./state"
import { scheduleSave } from "./storage"
import { rememberIncoming } from "./messages"
import { sessionRunning } from "./turns"
import { sessionExists } from "./bindings"
import { drain } from "./delivery"
import { startCollectWindow } from "./buffer"
import type { ManagerHost } from "./host"

/**
 * 导出一个聊天的在途状态。
 *
 * @param options.waitForDispatch 轮次卡在投递中途时要不要等它落地。
 *   调用方已经拿着这个聊天的互斥锁时传 false：投递本来就不可能同时在跑。
 * @returns 没有事情要做时是 undefined。
 */
export async function exportChatState(
  host: ManagerHost,
  state: ChatState,
  options: { waitForDispatch?: boolean } = {},
): Promise<HandoverState | undefined> {
  if (!state.current && state.buffer.length === 0 && !state.pending) return undefined
  // 轮次挂上了但会话还没定下来：说明正卡在投递中途。等它落地再导出，
  // 否则接手的实例拿到的是一个投不到上游的空壳轮次。
  if (state.current && !state.sessionID && options.waitForDispatch !== false) {
    await waitDispatch(host, state.target)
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
    ...(state.resumeNeeded ? { resumeNeeded: true } : {}),
    // 续跑预算与 `/stop` 标记跟着交接走：接手方接着用这个预算，
    // 用户喊停过的轮次接手后不再续跑。
    ...(state.resumeAttempts ? { resumeAttempts: state.resumeAttempts } : {}),
    ...(state.stopRequestedAt !== undefined ? { stopRequestedAt: state.stopRequestedAt } : {}),
  }
}

/**
 * 导处在途状态，供实例交接时交给新实例。
 *
 * 只导出还有事情要做的聊天：正在执行的一轮、排队的消息、冻结的失败批次。
 */
export async function exportHandover(host: ManagerHost): Promise<HandoverState[]> {
  const handover: HandoverState[] = []
  for (const state of host.states.values()) {
    const item = await exportChatState(host, state)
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
export async function writeHandover(
  host: ManagerHost,
  states: readonly HandoverState[],
  options: { unowned?: "skip" | "keep" } = {},
): Promise<void> {
  if (states.length === 0) return
  if (!writable(host)) return
  await storeHandover(host, states, options.unowned ?? "skip")
}

/**
 * 把一个聊天的在途状态写进共享存储。
 *
 * 让出聊天时调用：接手方可能还没启动，本实例先把这一轮存下来。
 * 只补写共享存储里还没有的记录，绝不盖掉真正属主刚写的那份。
 *
 * 拿着这个聊天的互斥锁导出：投递与交接不会同时改同一份状态，
 * 不会出现「消息既没投出去、也没交出去」的空档。
 */
export async function handoverChat(host: ManagerHost, target: ChatTarget): Promise<void> {
  const state = host.states.get(targetKey(target))
  if (!state) return
  await targetMutex(host, target).runExclusive(async () => {
    // 互斥锁已经拿到：投递不在进行中，不用再等它落地。
    const item = await exportChatState(host, state, { waitForDispatch: false })
    if (!item) return
    // 这个聊天刚交出去，实例级闸门可能已经关了；按聊天补写仍然安全。
    const result = await storeHandover(host, [item], "keep")
    if (result.failed > 0) {
      // 写不进去：本地这份先留着，别在这里悄悄丢掉。
      host.logger.error(`${targetLabel(target)} 交接状态写入失败，本地在途消息仍留在内存里`)
      return
    }
    // 状态已经在共享存储里：本地这份不再投，接手方接手。
    state.buffer = []
    state.pending = undefined
    state.pendingAttempts = 0
  })
}

/** 真正落盘；调用方已经处理过实例级准入。 */
export async function storeHandover(
  host: ManagerHost,
  states: readonly HandoverState[],
  unowned: "skip" | "keep",
): Promise<HandoverStoreResult> {
  const owned = (target: ChatTarget): boolean => host.ownsChat?.(target) ?? true
  return host.handoverStore.store(states, unowned, owned)
}

/**
 * 取走共享存储里的交接状态：跨进程接手在途轮次时用。
 *
 * 取走即删：这份状态只交给一个接手方，第二个来拿的只能拿到空表。
 * 过期的那份也一并清掉，别留给后面的实例。
 *
 * @returns 可以接手的聊天状态。
 */
export async function takeHandover(host: ManagerHost): Promise<HandoverState[]> {
  const states = await host.handoverStore.takeAll()
  const settled: HandoverState[] = []
  for (const state of states) settled.push(await settleHandoverState(host, state))
  return settled
}

/**
 * 取走一个聊天的交接状态：认领到聊天之后单独接手它。
 *
 * 只影响这一个聊天，别的聊天留在存储里等各自的属主。
 *
 * @returns 可以接手的聊天状态；没有记录或已过期时为 undefined。
 */
export async function takeHandoverFor(
  host: ManagerHost,
  target: ChatTarget,
): Promise<HandoverState | undefined> {
  const state = await host.handoverStore.takeFor(target)
  if (!state) return undefined
  return settleHandoverState(host, state)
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
export async function withStateLock<T>(
  host: ManagerHost,
  run: () => Promise<T>,
  onLockFailure: "skip" | "unlocked" = "skip",
): Promise<T | undefined> {
  const lockPath = host.home.lockPath
  if (!lockPath) return run()
  let lock: StateLock | undefined
  try {
    lock = await acquireStateLock(lockPath, {
      retries: STATE_LOCK_RETRIES,
      onCompromised: (error) => host.logger.error("共享状态写锁失效", error),
    })
  } catch (error) {
    host.logger.error("获取共享状态写锁失败", error)
    return onLockFailure === "unlocked" ? run() : undefined
  }
  if (!lock) {
    host.logger.warn("共享状态写锁被占用，交接状态暂缓处理")
    return onLockFailure === "unlocked" ? run() : undefined
  }
  try {
    return await run()
  } finally {
    await lock.release()
  }
}

/**
 * 接上一轮之前先确认上游还在跑。
 *
 * 上游已经结束的轮次分两种：模型发过话说明跑完了，直接丢；一句话都没发过说明
 * 被打断在半路，留着这一轮由接手方补一条续跑指令，不能当成已经完成。
 * 排队的那一批不受影响，交给接手方接着投。
 */
export async function settleHandoverState(
  host: ManagerHost,
  item: HandoverState,
): Promise<HandoverState> {
  if (!item.current || !item.sessionID) return item
  if (await sessionRunning(host, item.sessionID)) return item
  if (!item.awaitingSend) {
    host.logger.warn(`${targetLabel(item.target)} 交接时上游已经空闲，这一轮已经跑完`)
    // 这一轮投出去过：算收过，NapCat 重放时不能再投一遍。
    if (item.current.source) rememberIncoming(host, item.target, item.current.source.id)
    return { ...item, current: undefined, awaitingSend: false }
  }
  // 用户喊停过的轮次不续跑：接手方按原样收尾。
  if (item.stopRequestedAt !== undefined) {
    host.logger.warn(`${targetLabel(item.target)} 交接时用户已喊停，这一轮不再续跑`)
    return { ...item, resumeNeeded: undefined }
  }
  host.logger.warn(`${targetLabel(item.target)} 交接时上游已经空闲，这一轮留待续跑`)
  return { ...item, resumeNeeded: true }
}

/** 等这个聊天正在进行的投递结束，最多等 HANDOVER_WAIT_MS。 */
export async function waitDispatch(host: ManagerHost, target: ChatTarget): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, HANDOVER_WAIT_MS)
    unrefTimer(timer)
  })
  try {
    await Promise.race([targetMutex(host, target).runExclusive(async () => {}), timeout])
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
export async function adoptHandover(
  host: ManagerHost,
  handover: readonly HandoverState[],
): Promise<number> {
  let adopted = 0
  let changed = false
  // 接手后要立刻发出去的聊天：收集窗口已经过了（或本来就没有）的那几批。
  const ready: ChatTarget[] = []
  for (const item of handover) {
    // 配置里已经移除的目标不再接管，避免旧状态继续获得工具权限。
    if (!isTargetAllowed(host.config.access, item.target, host.config.ownerQQ)) continue
    const state = chatState(host, item.target)
    // 已经有在途的事情就不接手，别把新实例自己的轮次顶掉。
    if (state.current || state.buffer.length > 0 || state.pending) continue
    if (state.sessionID && item.sessionID && state.sessionID !== item.sessionID) {
      host.logger.warn(
        `${targetLabel(item.target)} 交接时会话不一致（${state.sessionID} / ${item.sessionID}），保留原绑定`,
      )
      continue
    }
    if (item.sessionID && !(await sessionExists(host, item.target, item.sessionID))) {
      host.logger.warn(
        `${targetLabel(item.target)} 交接时会话 ${item.sessionID} 已不存在，丢弃这轮状态`,
      )
      continue
    }
    if (item.sessionID && !bindSession(host, state, item.sessionID)) continue
    const sessionID = item.sessionID
    // 没有会话的轮次根本没投到上游，接过来也只是个空壳。
    let current = item.current && sessionID ? item.current : undefined
    // 投出去过的那一轮：上游已经空闲、这一轮作废了也算收过。
    const dispatched = current
    if (item.current && !current) {
      host.logger.warn(`${targetLabel(item.target)} 交接的轮次没有绑定会话，丢弃这一轮`)
    }
    // 交接通道不走 `settleHandoverState` 时（进程内、上一代实例），在这里判一次：
    // 上游已经空闲的轮次，模型发过话就算跑完，没发过话就留待续跑。
    let resumeNeeded = false
    if (current && sessionID && !(await sessionRunning(host, sessionID))) {
      if (!item.awaitingSend) {
        host.logger.warn(`${targetLabel(item.target)} 交接时上游已经空闲，这一轮已经跑完`)
        current = undefined
      } else {
        resumeNeeded = true
      }
    }
    state.current = current
    state.role = current?.role ?? defaultRole(host, item.target)
    state.awaitingSend = current ? item.awaitingSend : false
    state.reminders = current ? item.reminders : 0
    state.lastDispatchAt = item.lastDispatchAt
    state.idleAt = item.idleAt
    state.turnStartedAt = item.turnStartedAt
    state.historyDone = item.historyDone
    // 续跑预算与 `/stop` 标记跟着交接走：接手方接着用这个预算，
    // 用户喊停过的轮次接手后不再续跑。
    state.resumeAttempts = item.resumeAttempts ?? 0
    state.stopRequestedAt = item.stopRequestedAt
    // 这一轮没跑完：等实例把上一批认领完再补一条续跑指令。
    state.resumeNeeded = resumeNeeded && item.stopRequestedAt === undefined ? true : undefined
    // 接手方的在途版本不能比旧实例的小：否则这一轮的在途状态写不回共享表。
    raiseTurnVersion(host, item.target, item.turnStartedAt ?? item.lastDispatchAt)
    state.buffer = [...item.buffer]
    state.pending = item.pending
    state.pendingAttempts = item.pendingAttempts
    // 收集窗口还没到点：新实例接着等，别让这批消息提前发出去。
    if (item.collectUntil !== undefined && item.collectUntil > Date.now()) {
      startCollectWindow(host, state, item.collectUntil)
    } else if (!state.resumeNeeded) {
      // 窗口已经过了（或本来就没有）：这批消息现在就投出去。
      // 不在这里放行的话，只能等下一条 QQ 消息进来才会动，
      // 而那一条又会开一个全新的窗口，把这批一起压住。
      // 有轮次等着续跑时先不投：续跑就是这一轮的执行，新批次等它结束。
      ready.push(item.target)
    }
    // 缓存里的消息已经收过，补历史时别再重复一遍。
    for (const turn of state.buffer) {
      if (turn.source) rememberIncoming(host, item.target, turn.source.id)
    }
    // 上一轮已经投出去的消息同样算收过：NapCat 重连会把最近的消息重放一遍，
    // 接手方不知道这条已经处理过，就会把同一条消息再投一次。
    if (dispatched?.source) rememberIncoming(host, item.target, dispatched.source.id)
    if (item.pending?.source) rememberIncoming(host, item.target, item.pending.source.id)
    // 这一轮已经投递过，位置跟着走，别再补一次同样的历史。
    const source = current?.source
    if (source) {
      const key = targetKey(item.target)
      host.positions.set(key, source)
      host.restoredPositions.set(key, source)
    }
    if (item.sessionID || source) changed = true
    adopted += 1
  }
  // 接手的绑定与位置要落盘，重启后才知道这一轮已经投递到哪里。
  if (changed) scheduleSave(host)
  // 窗口已过的批次立刻投递：接手的聊天不能干等着新消息。
  for (const target of ready) {
    await targetMutex(host, target).runExclusive(() => drain(host, chatState(host, target)))
  }
  return adopted
}
