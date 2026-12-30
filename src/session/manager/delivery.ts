/**
 * 轮次投递：准备、派发、合并空闲消息以及轮次收尾。
 *
 * 每个函数以 host 为第一参数；host 是会话管理器内部状态的持有者。
 */

import { unrefTimer } from "../../async"
import { targetKey, targetLabel } from "../../chat"
import { limitFiles } from "../../naplink/render"
import {
  PENDING_MAX_ATTEMPTS,
  RESUME_INTERVAL_MS,
  FAILURE_NOTICE,
  INTERRUPTED_NOTICE,
  SESSION_RETIRE_COOLDOWN_MS,
  type Turn,
  type ChatState,
  mergeTurns,
} from "../storage-schema"
import {
  clearBinding,
  collectOpen,
  defaultRole,
  nextTurnVersion,
  roleFor,
  targetMutex,
} from "./state"
import { scheduleSave } from "./storage"
import {
  describeTurn,
  endTurn,
  idleIsStale,
  notifyFailure,
  notifyRecovered,
  sessionRunning,
  upstreamBusy,
} from "./turns"
import { ensureSession } from "./bindings"
import { resumeTurn } from "./resume"
import type { ManagerHost } from "./host"

/**
 * 清掉一个聊天的轮次运行时状态并落盘。
 *
 * 排队消息与待重试批次由调用方决定是否一起清掉。
 */
export function resetTurnState(host: ManagerHost, state: ChatState, reason: string): void {
  endTurn(host, state, reason)
  state.reminders = 0
  state.historyDone = false
  state.sessionCreated = false
  // 重置之后这个聊天重新开始：不再受之前 `/stop` 的限制。
  state.stopped = false
  state.stopRequestedAt = undefined
  scheduleSave(host)
}

/**
 * 退役绑定的会话：先打断，再删掉上游会话。
 *
 * 会话删掉后，下一条消息会新建会话并重新补历史。
 */
export async function detachSession(
  host: ManagerHost,
  state: ChatState,
): Promise<{ sessionID?: string; interrupted: boolean }> {
  const sessionID = state.sessionID
  if (!sessionID) return { interrupted: false }
  let interrupted = false
  if (await sessionRunning(host, sessionID)) {
    try {
      const result = await host.ctx.session.interrupt({ sessionID })
      // 只有上游明确说打断了才算打断：没给结论按没打断处理（与 `/stop` 同一口径）。
      interrupted = result?.interrupted === true
    } catch (error) {
      host.logger.warn(`${targetLabel(state.target)} 打断会话 ${sessionID} 失败`, error)
    }
  }
  clearBinding(host, state)
  await host.ctx.session.remove({ sessionID }).catch((error: unknown) => {
    host.logger.warn(`${targetLabel(state.target)} 删除会话 ${sessionID} 失败`, error)
  })
  return { sessionID, interrupted }
}

/**
 * 连续投递失败后退役会话，让这个聊天重新能说话。
 *
 * 缓存里新到的消息保留：退役后由新会话接手，历史照常补齐。
 * 冷却时间内的重复失败不再重建，避免上游整体故障时反复新建会话。
 */
export async function retireSession(host: ManagerHost, state: ChatState): Promise<void> {
  const sessionID = state.sessionID
  if (!sessionID) return
  const label = targetLabel(state.target)
  const now = Date.now()
  if (now - state.lastRetireAt < SESSION_RETIRE_COOLDOWN_MS) {
    host.logger.warn(`${label} 会话 ${sessionID} 刚退役过，暂时不再重建`)
    return
  }
  state.lastRetireAt = now
  await detachSession(host, state)
  // 新会话是空的，历史要重新补一次。
  resetTurnState(host, state, "retireSession")
  host.logger.warn(`${label} 会话 ${sessionID} 连续投递失败，已退役，下一条消息会新建会话`)
}

/**
 * 每次投递前都以上游状态为准：上游仍在跑就留在队列里，空闲才合并投递。
 * `force` 仅用于上游已经明确发出结束事件的场景。
 */
export async function drain(host: ManagerHost, state: ChatState, force = false): Promise<void> {
  try {
    await deliver(host, state, force)
  } finally {
    // 缓存状态变了，重新决定要不要继续兜底轮询。
    syncWatchdog(host)
  }
}

/** 把缓存里的消息投进上游会话。 */
export async function deliver(host: ManagerHost, state: ChatState, force = false): Promise<void> {
  // 没有要投的东西就到此为止：省掉一次上游状态查询。
  if (state.buffer.length === 0 && !state.pending) return
  // 聊天已经交给别的实例：本地这份不再投。
  // 交接时在途状态会交给接手方，这里再投一遍，
  // 同一段对话就会在同一个上游会话里出现两次，模型会答两次。
  // 这里不清缓存：清缓存的是交接那一步，它写进共享存储成功之后才清。
  // 交接还没写完就先清掉，这批消息就两边都收不到。
  if (host.ownsChat && !host.ownsChat(state.target)) {
    host.logger.warn(`${targetLabel(state.target)} 聊天已交给别的实例，本地不再投递这批消息`)
    return
  }
  // 上游还在执行时什么都不投：冻结批次的重试与新批次走同一条判定。
  // 判定放在投递入口，重试就不会排在判定之前，把又一轮塞进正在跑的会话。
  if (!force && (await upstreamBusy(host, state))) {
    host.logger.info(
      `${targetLabel(state.target)} 上游仍在执行，保留 ${state.buffer.length} 条消息`,
    )
    return
  }
  // 上一批投递失败时，原样重试：内容与 id 都不能变。
  // 上游按 id 判定重复，同样的 id 带上不同内容会被判为冲突，那一批就永远送不进去。
  if (state.pending) {
    if (!(await dispatch(host, state, state.pending))) {
      state.pendingAttempts += 1
      if (state.pendingAttempts < PENDING_MAX_ATTEMPTS) {
        host.logger.warn(
          `${targetLabel(state.target)} 第 ${state.pendingAttempts} 次投递失败，仍会保留这批消息`,
        )
        return
      }
      // 重试到上限：上游可能永久拒绝这批内容，丢掉它，别把目标堵死。
      host.logger.error(
        `${targetLabel(state.target)} 连续 ${PENDING_MAX_ATTEMPTS} 次投递失败，丢弃这批消息`,
      )
      state.pending = undefined
      state.pendingAttempts = 0
      // 这批消息再也进不了会话，群里得有个交代。
      await notifyFailure(host, state, FAILURE_NOTICE)
      // 连着几轮都收不下消息的会话已经废了，继续绑着只会让这个聊天一直不回话。
      await retireSession(host, state)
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
  if (collectOpen(host, state)) {
    host.logger.debug(
      `${targetLabel(state.target)} 消息收集窗口未到，保留 ${state.buffer.length} 条消息`,
    )
    return
  }

  const turns = state.buffer
  state.buffer = []
  // 历史在冻结 pending 之前拼好，重试时内容保持不变。
  const batch = await prepareTurn(host, state, mergeTurns(turns))
  if (!(await dispatch(host, state, batch))) {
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
export async function prepareTurn(host: ManagerHost, state: ChatState, turn: Turn): Promise<Turn> {
  const count = Math.max(0, Math.floor(host.config.history.count))
  if (!host.history || count === 0 || state.historyDone) return turn

  const key = targetKey(state.target)
  const sessionID = await ensureSession(host, state.target)
  if (!sessionID) return turn
  const since = state.sessionCreated ? undefined : host.restoredPositions.get(key)
  try {
    const history = await host.history.fetch(state.target, {
      count,
      ...(since ? { since } : {}),
      exclude: host.incoming.get(key),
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
    host.logger.warn(`${targetLabel(state.target)} 补齐历史失败`, error)
    return turn
  }
}

/** 把一轮消息投进 OpenCode 会话；失败时由调用方放回队列。 */
export async function dispatch(host: ManagerHost, state: ChatState, turn: Turn): Promise<boolean> {
  const label = targetLabel(state.target)
  // 空正文不投：模型只能对着历史空转一圈，还会在群里多说一句。
  // 这种轮次来自重启恢复时留下的空壳，不该再进会话。
  // 返回 true 表示这一轮已经处理完（不再重试），不代表它投给了模型。
  if (!turn.text.trim()) {
    host.logger.warn(`${label} 丢弃一轮空消息，不投进会话`)
    endTurn(host, state, "dispatch: 空消息")
    return true
  }
  // 轮次没带角色时按发送者 QQ 号补；没有发送者时再按聊天本身补。
  const role = turn.role ?? roleFor(host, state.target, turn.senderId)
  state.current = turn
  state.role = role
  state.awaitingSend = true
  // 新的用户轮次重新给一份提醒预算，否则连续几轮不调工具就再也提醒不了。
  state.reminders = 0
  // 新一轮的续跑预算与交接标记都作废：这一轮和之前那条链没有关系。
  state.resumeAttempts = 0
  state.resumeNeeded = undefined
  // 新的一轮开始：上次 `/stop` 留下的标记失效，那一轮的中断事件也不会再续跑。
  state.stopRequestedAt = undefined
  // 轮次边界：发送许可只在本轮有效。新一轮无条件收回上一轮的许可，
  // 免得缓冲消息触发的新一轮带着上一轮的许可开跑。
  state.replyAllowed = false
  state.replyReason = undefined
  host.logger.debug(`${label} 开始投递一轮`, {
    role,
    proactive: turn.proactive === true,
    atMe: turn.atMe,
    ...(turn.traceId ? { trace_id: turn.traceId } : {}),
    ...(turn.source ? { source: turn.source } : {}),
  })
  // 轮次开始时间单独记一份：在途记录拿它当版本，落后一轮的记录盖不掉这一轮。
  // 版本单调递增：时钟回拨时靠下限兜住，新一轮照样写得进共享表。
  state.turnStartedAt = nextTurnVersion(host, state.target)
  // 新的一轮开始：之前 `/stop` 留下的标记失效，模型又可以发消息了。
  state.stopped = false
  let sessionID: string | undefined
  try {
    sessionID = await ensureSession(host, state.target)
    if (!sessionID) {
      endTurn(host, state, "dispatch: 没有会话")
      return false
    }
    // 先把在途状态落盘：进程在模型执行期间重启时，下一实例据此恢复工具权限。
    scheduleSave(host)
    // 模型起跑：从这里开始计时，看这一轮花了多久。
    if (turn.traceId) {
      await host.tracer?.record(
        "agent_start",
        turn.traceId,
        { session_id: sessionID, chars: turn.text.length },
        targetKey(state.target),
      )
    }
    await host.ctx.session.prompt({
      sessionID,
      ...(turn.id ? { id: turn.id } : {}),
      text: turn.text,
      ...(turn.files.length > 0 ? { files: turn.files } : {}),
    })
    state.lastDispatchAt = Date.now()
    if (turn.source) {
      const key = targetKey(state.target)
      host.positions.set(key, turn.source)
      // restoredPositions 是启动时的快照，用来算重启期间的增量，不能被本轮的投递改写。
      scheduleSave(host)
    }
    host.logger.info(`${label} 已投递消息到会话 ${sessionID}`, {
      ...(turn.traceId ? { trace_id: turn.traceId } : {}),
    })
    return true
  } catch (error) {
    endTurn(host, state, "dispatch: 投递失败")
    host.logger.error(`${label} 投递消息失败${sessionID ? `（会话 ${sessionID}）` : ""}`, error)
    return false
  }
}

/**
 * 会话即将空闲：有缓存就等结束事件再投递；否则按需提醒模型补一次发送。
 *
 * `background` 只统计本会话自己的后台任务；子会话遗留的任务不会唤醒本会话。
 */
export async function handleIdle(
  host: ManagerHost,
  sessionID: string,
  background: ReadonlyArray<{ sessionID: string }> = [],
): Promise<void> {
  const state = host.sessions.get(sessionID)
  if (!state) return
  await targetMutex(host, state.target).runExclusive(async () => {
    const label = targetLabel(state.target)
    host.logger.debug(`${label} 收到 idle 钩子`, describeTurn(host, sessionID))

    if (background.some((task) => task.sessionID === sessionID)) {
      host.logger.debug(`${label} 仍有后台任务，暂不投递缓存`)
      return
    }

    if (await idleIsStale(host, state)) {
      host.logger.debug(`${label} 忽略上一轮迟到的 idle 信号`)
      return
    }

    if (state.buffer.length > 0 || state.pending) {
      // 在 idle 钩子里投递会被并入旧的一轮；等结束事件后再作为新的一轮投递。
      const waiting = state.pending ? "重试上一批" : `投递 ${state.buffer.length} 条缓存消息`
      host.logger.debug(`${label} 空闲，等待${waiting}`)
      return
    }

    // 提醒沿用它正在提醒的那一轮的角色，别把 owner / 管理员降成普通成员。
    const reminderRole = state.current?.role ?? defaultRole(host, state.target)
    // endTurn 会把「等回复」的标记收掉，提醒的判定要用清轮次之前的值。
    const awaitingSend = state.awaitingSend
    endTurn(host, state, "handleIdle")
    // 上游正常空闲：如果这一轮已经回复过，处理就算恢复，下一次失败可以再提示。
    if (!awaitingSend) notifyRecovered(host, state)

    if (
      !awaitingSend ||
      !host.config.reminder.enabled ||
      state.reminders >= host.config.reminder.max
    ) {
      host.logger.debug(`${label} 空闲结束，不再提醒`, {
        awaitingSend,
        reminderEnabled: host.config.reminder.enabled,
        reminders: state.reminders,
      })
      state.idleAt = Date.now()
      return
    }

    state.reminders += 1
    state.idleAt = 0
    state.lastDispatchAt = Date.now()
    state.turnStartedAt = nextTurnVersion(host, state.target)
    state.current = {
      text: "[提醒]",
      files: [],
      atMe: false,
      ...(reminderRole ? { role: reminderRole } : {}),
    }
    // 提醒是新的一轮：模型还没发过东西，发送许可要重新给。
    state.awaitingSend = true
    host.logger.warn(`${label} 模型未调用发送工具，提醒第 ${state.reminders} 次`)
    // 群里按约定不主动发言，提醒里得说清楚先说明理由再发。
    const permissionHint =
      host.config.reply.requirePermission && state.target.kind === "group"
        ? "群里要先调用 qq_request_reply 说明为什么要回复，说明之后才能发送。"
        : ""
    try {
      await host.ctx.session.synthetic({
        sessionID,
        text: `[提醒] 你这一轮没有调用任何发送工具，直接输出的文字会被丢弃。请调用 qq_send_message 工具：想回复就 reply=true 并给出 content，不想回复就 reply=false；发送图片、语音、转发或戳一戳也视为已回复。${permissionHint}`,
      })
    } catch (error) {
      state.awaitingSend = false
      host.logger.error(`${label} 发送提醒失败`, error)
    }
  })
}

/**
 * 回合失败或被中断：结束事件之后直接放行缓存。
 *
 * 意外中断且模型一句话都没发出时先自动续跑，让这一轮接着做完；
 * 续跑次数用尽、或者用户自己 `/stop` 的，就按原样收尾并补一条提示。
 * 上游异常原文只进日志，绝不发到 QQ。
 */
export async function handleExecutionEnd(
  host: ManagerHost,
  sessionID: string,
  reason: string,
  detail?: string,
): Promise<void> {
  const state = host.sessions.get(sessionID)
  if (!state) return
  await targetMutex(host, state.target).runExclusive(async () => {
    host.logger.debug(
      `${targetLabel(state.target)} 收到执行结束事件（${reason}）`,
      describeTurn(host, sessionID),
    )
    if (await idleIsStale(host, state)) {
      host.logger.debug(`${targetLabel(state.target)} 忽略上一轮迟到的结束事件（${reason}）`)
      return
    }
    const label = targetLabel(state.target)
    const interrupted = reason === "session.execution.interrupted"
    // `/stop` 也会让上游发中断事件：标记在这里消费，用户喊停的轮次不续跑。
    const stoppedByUser = state.stopRequestedAt !== undefined
    state.stopRequestedAt = undefined
    host.logger.warn(`${label} 会话执行结束（${reason}）${detail ? `：${detail}` : ""}`)

    if (interrupted && !stoppedByUser && !state.current?.proactive) {
      const outcome = await resumeTurn(host, state, sessionID)
      // 续跑已经发出：这一轮继续跑，缓存的消息等它结束再投。
      if (outcome === "resumed") return
      if (outcome === "exhausted") {
        endTurn(host, state, `handleExecutionEnd: ${reason}（续跑次数用尽）`)
        state.stopped = false
        state.idleAt = Date.now()
        await drain(host, state, true)
        return
      }
    }

    // 模型已经发过东西就不用再补提示；主动搭话失败也不往群里道歉。
    if (state.awaitingSend && !state.current?.proactive) {
      await notifyFailure(host, state, interrupted ? INTERRUPTED_NOTICE : FAILURE_NOTICE)
    } else if (!state.awaitingSend) {
      // 这一轮模型已经成功发出消息：处理正常，重置失败提示记录。
      notifyRecovered(host, state)
    }
    endTurn(host, state, `handleExecutionEnd: ${reason}`)
    // 轮次已经结束：被 `/stop` 拦下的那一轮不会再发消息了，限制可以撤掉。
    state.stopped = false
    state.idleAt = Date.now()
    await drain(host, state, true)
  })
}

/**
 * 重启或交接之后，把没能跑完的轮次接着跑。
 *
 * 只处理标记了 `resumeNeeded` 的轮次：上游还在跑的那些由正常事件流接管，
 * 不需要再补一条续跑指令。返回实际续跑的次数。
 */
export async function resumeInflight(host: ManagerHost): Promise<number> {
  let resumed = 0
  for (const state of host.states.values()) {
    if (!state.resumeNeeded) continue
    await targetMutex(host, state.target).runExclusive(async () => {
      // 等锁期间可能已经开了新一轮：标记作废，别把续跑指令塞进别人的轮次。
      if (!state.resumeNeeded) return
      const sessionID = state.sessionID
      if (!sessionID || !state.current || !state.awaitingSend) {
        state.resumeNeeded = undefined
        return
      }
      // 上游还在执行这一轮：不用续跑，等它自己的结束事件。
      // 标记先留着：上游不再发结束事件时，还得靠它补一次。
      if (await sessionRunning(host, sessionID)) return
      state.resumeNeeded = undefined
      const outcome = await resumeTurn(host, state, sessionID)
      if (outcome === "resumed") {
        resumed += 1
        return
      }
      if (outcome === "exhausted") {
        endTurn(host, state, "resumeInflight: 续跑次数用尽")
        state.idleAt = Date.now()
        await drain(host, state, true)
      }
    })
  }
  return resumed
}

/**
 * 执行结束事件丢失时，用上游会话状态兜底放行缓存。
 * 只在上游确认空闲且本轮确实结束后投递，不会打断仍在运行的长轮次。
 */
export async function resumeBuffered(host: ManagerHost): Promise<void> {
  // 按目标遍历：还没绑定会话的目标同样可能有消息等着投递。
  for (const state of host.states.values()) {
    if (state.buffer.length === 0 && !state.pending) continue
    await targetMutex(host, state.target).runExclusive(() => drain(host, state))
  }
}

/** 是否还有消息等着投递。 */
export function hasPendingWork(host: ManagerHost): boolean {
  for (const state of host.states.values()) {
    if (state.buffer.length > 0 || state.pending) return true
  }
  return false
}

/**
 * 缓存里还有消息就保持兜底轮询，全部投出去后立刻停掉。
 *
 * 上游的结束事件可能丢失（断线、事件过期），没有这层兜底缓存的消息会一直压着。
 */
export function syncWatchdog(host: ManagerHost): void {
  if (host.disposed) return
  if (!hasPendingWork(host)) {
    if (host.watchdog) {
      clearTimeout(host.watchdog)
      host.watchdog = undefined
    }
    return
  }
  if (host.watchdog) return
  host.watchdog = setTimeout(() => {
    host.watchdog = undefined
    void runWatchdog(host)
  }, RESUME_INTERVAL_MS)
  unrefTimer(host.watchdog)
}

/** 兜底轮询一轮：按上游会话状态把缓存的消息放出去。 */
export async function runWatchdog(host: ManagerHost): Promise<void> {
  if (host.disposed) return
  try {
    await resumeBuffered(host)
  } catch (error) {
    host.logger.warn("兜底轮询缓存消息失败", error)
  } finally {
    syncWatchdog(host)
  }
}
