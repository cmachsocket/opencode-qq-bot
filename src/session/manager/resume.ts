/**
 * 意外中断后的自动续跑。
 *
 * 上游执行被意外打断（进程重启、连接断开、服务端取消）时，这一轮往往还没做完。
 * 模型一句话都没发过，就用同一会话的合成消息让它接着做；
 * 续跑次数有上限，连续中断就停下并告诉用户，避免无限重试。
 */

import { targetLabel } from "../../chat"
import {
  RESUME_GIVEUP_NOTICE,
  RESUME_NOTICE,
  RESUME_PROMPT,
  type ChatState,
} from "../storage-schema"
import { nextTurnVersion } from "./state"
import { scheduleSave } from "./storage"
import { notifyFailure } from "./turns"
import type { ManagerHost } from "./host"

/**
 * 续跑的结果。
 *
 * `skipped` 表示这一轮不需要或不能续跑，调用方按原有逻辑收尾；
 * `exhausted` 表示次数已经用尽，调用方只负责清轮次，提示已经发过了。
 */
export type ResumeOutcome = "resumed" | "exhausted" | "skipped"

/**
 * 让模型接着完成被中断的那一轮。
 *
 * 沿用同一个会话与同一个轮次对象：上下文、角色与发送权限都跟着走，
 * 不另开一段新对话。模型已经发过话（`awaitingSend` 为假）时不用续跑。
 */
export async function resumeTurn(
  host: ManagerHost,
  state: ChatState,
  sessionID: string,
): Promise<ResumeOutcome> {
  // 主动搭话没人等着回，续跑会变成凭空插话：不续。
  if (!state.current || !state.awaitingSend || state.current.proactive) return "skipped"
  // 聊天已经交给别的实例：这一轮归接手方续跑，这里再续一次模型就白跑两遍。
  if (host.ownsChat && !host.ownsChat(state.target)) return "skipped"
  // 用户喊停过：这一轮是被主动打断的，不该再自动续跑。
  if (state.stopRequestedAt !== undefined) return "skipped"
  const { enabled, maxAttempts } = host.config.resume
  // 关掉续跑或是零次预算：交回调用方，表现回落到原来的一次性提示。
  if (!enabled || maxAttempts <= 0) return "skipped"
  const label = targetLabel(state.target)
  const attempts = state.resumeAttempts + 1
  if (attempts > maxAttempts) {
    host.logger.error(`${label} 本轮已连续中断 ${state.resumeAttempts} 次，不再自动续跑`)
    await notifyFailure(host, state, RESUME_GIVEUP_NOTICE, true)
    return "exhausted"
  }

  state.resumeAttempts = attempts
  state.resumeNeeded = undefined
  // 续跑还是这一轮：轮次对象不换，同轮发送判定与工具策略都跟着走。
  state.awaitingSend = true
  state.reminders = 0
  state.replyAllowed = false
  state.replyReason = undefined
  state.stopped = false
  state.idleAt = 0
  state.lastDispatchAt = Date.now()
  // 续跑是一次新的上游执行：版本要抬起来，重启后才恢复得到这一轮。
  state.turnStartedAt = nextTurnVersion(host, state.target)
  scheduleSave(host)
  host.logger.warn(`${label} 上一轮意外中断，第 ${attempts} 次自动续跑`)
  // 只提示第一次：连续中断时重试过程不需要刷屏，用尽次数才再交代一句。
  // 强制发：失败提示有冷却，中断提示不能被上一次失败的冷却吞掉。
  if (attempts === 1) await notifyFailure(host, state, RESUME_NOTICE, true)

  const permissionHint =
    host.config.reply.requirePermission && state.target.kind === "group"
      ? "群里要先调用 qq_request_reply 说明为什么要回复，说明之后才能发送。"
      : ""
  try {
    await host.ctx.session.synthetic({
      sessionID,
      text: `${RESUME_PROMPT}${permissionHint}`,
    })
    return "resumed"
  } catch (error) {
    // 续跑消息没送进会话：这一轮只能按普通中断收尾，交给调用方补提示。
    host.logger.error(`${label} 发送续跑指令失败`, error)
    return "skipped"
  }
}
