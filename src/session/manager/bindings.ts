/**
 * 目标与 OpenCode 会话的绑定：查找、恢复与覆盖应用。
 *
 * 每个函数以 host 为第一参数；host 是会话管理器内部状态的持有者。
 */

import { resolve } from "node:path"
import { type ChatTarget, targetLabel, targetSessionTitle } from "../../chat"
import type { ModelRef } from "../../config"
import {
  findExistingSession,
  findTargetSessions,
  pickRichestSession,
  sessionInDirectory,
} from "../find"
import { type ChatState, sameModel } from "../storage-schema"
import {
  bindSession,
  chatState,
  clearBinding,
  ensureChatDirectory,
  ensureMutex,
  locationFor,
} from "./state"
import { scheduleSave } from "./storage"
import { ensureBindings } from "./restore"
import type { ManagerHost } from "./host"

/** 取得（必要时创建）目标对应的会话；并发调用串行执行，避免重复建会话。 */
export function ensureSession(host: ManagerHost, target: ChatTarget): Promise<string | undefined> {
  return ensureMutex(host, target).runExclusive(() => resolveSession(host, target))
}

export async function resolveSession(
  host: ManagerHost,
  target: ChatTarget,
): Promise<string | undefined> {
  await ensureBindings(host)
  ensureChatDirectory(host, target)
  const state = chatState(host, target)
  const label = targetLabel(target)
  // 覆盖优先于全局配置；没写覆盖就用全局的。
  const override = await host.overrides?.for(target)
  const agent = override?.agent ?? host.config.agent
  const model = override?.model ?? host.config.model
  // 已经失效的会话：复用时也不能再选它，否则会绑到一个不存在的会话上。
  let stale: string | undefined
  if (state.sessionID) {
    if (await sessionExists(host, target, state.sessionID)) {
      await applyOverride(host, state.sessionID, label, agent, model)
      return state.sessionID
    }
    // 绑定的会话取不到了：先把同一个聊天上还在的历史会话找回，找不到才新建。
    // 直接新建等于把上百条历史留在库里当孤儿，机器人再也看不见。
    stale = state.sessionID
    const recovered = await recoverSession(host, state, target, stale)
    if (recovered) {
      host.logger.info(`${label} 旧会话 ${stale} 不可用，已改用 ${recovered}`)
      await applyOverride(host, recovered, label, agent, model)
      return recovered
    }
    // 旧会话确实没了：先松开绑定（不落盘），新建成功后一次性写回，避免中途存下空绑定。
    clearBinding(host, state)
  }

  if (host.config.reuseSession) {
    ensureChatDirectory(host, target)
    const reused = await findExistingSession(
      host.ctx,
      locationFor(host, target).directory,
      target,
      host.logger,
      `查找历史会话失败 ${targetLabel(target)}`,
      stale,
    )
    // 会话已经绑给别的目标时不能复用，改为新建一个会话。
    if (reused && bindSession(host, state, reused)) {
      host.verifiedSessions.add(reused)
      scheduleSave(host)
      host.logger.info(`${label} 复用已有会话 ${reused}`)
      await applyOverride(host, reused, label, agent, model)
      return reused
    }
  }

  const createOptions = {
    title: targetSessionTitle(target),
    location: locationFor(host, target),
    ...(agent ? { agent } : {}),
    ...(model ? { model } : {}),
    metadata: {
      qqTargetKind: target.kind,
      qqTargetId: target.id,
    },
  }
  let created: Awaited<ReturnType<typeof host.ctx.session.create>>
  try {
    created = await host.ctx.session.create(createOptions)
  } catch {
    // 聊天目录可能在运行期间被手工删掉：补建一次再试。
    host.ensuredDirectories.delete(createOptions.location.directory)
    ensureChatDirectory(host, target)
    created = await host.ctx.session.create(createOptions)
  }
  if (!bindSession(host, state, created.id)) {
    host.logger.error(`${label} 新建会话 ${created.id} 已被其他目标占用`)
    await host.ctx.session.remove({ sessionID: created.id }).catch((error: unknown) => {
      host.logger.warn(`清理冲突会话 ${created.id} 失败`, error)
    })
    return undefined
  }
  host.verifiedSessions.add(created.id)
  state.sessionCreated = true
  // 新建时已经带上覆盖值，记下来就不必再切一次。
  host.appliedOverrides.set(created.id, { agent, model })
  scheduleSave(host)
  host.logger.info(`${label} 新建会话 ${created.id}`)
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
export async function recoverSession(
  host: ManagerHost,
  state: ChatState,
  target: ChatTarget,
  stale: string,
): Promise<string | undefined> {
  ensureChatDirectory(host, target)
  const candidates = await findTargetSessions(
    host.ctx,
    locationFor(host, target).directory,
    target,
    host.logger,
    `查找历史会话失败 ${targetLabel(target)}`,
    { exclude: stale },
  )
  if (candidates.length === 0) return undefined
  // 消息最多的那条才是真正聊过的会话：重建出来的空会话消息更少。
  const best = await pickRichestSession(host.ctx, candidates, host.logger)
  if (!best) return undefined
  // 旧绑定先松开，但不能顺手把存储里的绑定抹掉：抹掉就再也找不回来了。
  clearBinding(host, state)
  if (!bindSession(host, state, best.id)) return undefined
  host.verifiedSessions.add(best.id)
  scheduleSave(host)
  return best.id
}

/**
 * 把 agent / 模型覆盖应用到已有会话。
 *
 * 只在覆盖真的变了的时候切换，避免每条消息都动一次会话。
 */
export async function applyOverride(
  host: ManagerHost,
  sessionID: string,
  label: string,
  agent: string | undefined,
  model: ModelRef | undefined,
): Promise<void> {
  const applied = host.appliedOverrides.get(sessionID)
  if (applied?.agent === agent && sameModel(applied?.model, model)) return
  if (agent !== undefined && applied?.agent !== agent) {
    try {
      await host.ctx.session.switchAgent({ sessionID, agent })
      host.logger.info(`${label} 会话 ${sessionID} 切换到 agent ${agent}`)
    } catch (error) {
      host.logger.warn(`${label} 切换 agent ${agent} 失败`, error)
    }
  }
  if (model !== undefined && !sameModel(applied?.model, model)) {
    try {
      await host.ctx.session.switchModel({ sessionID, model })
      host.logger.info(`${label} 会话 ${sessionID} 切换到模型 ${model.providerID}/${model.id}`)
    } catch (error) {
      host.logger.warn(`${label} 切换模型失败`, error)
    }
  }
  host.appliedOverrides.set(sessionID, { agent, model })
}

/** 确认绑定仍存在，并且确实属于这个聊天的工作目录。 */
export async function sessionExists(
  host: ManagerHost,
  target: ChatTarget,
  sessionID: string,
): Promise<boolean> {
  if (host.verifiedSessions.has(sessionID)) return true
  const directory = locationFor(host, target).directory
  try {
    const info = await host.ctx.session.get({ sessionID })
    const actual = (info as { location?: { directory?: unknown } }).location?.directory
    // 旧布局里的会话不在聊天目录下：不做兼容，按过期绑定处理。
    if (typeof actual === "string" && resolve(actual) !== resolve(directory)) {
      host.logger.warn(`会话 ${sessionID} 不在 ${targetLabel(target)} 的工作目录，将重新建立绑定`)
      return false
    }
    host.verifiedSessions.add(sessionID)
    return true
  } catch (error) {
    // 直查只认 sessionID，列表查询才按目录过滤：两种口径不一致时，
    // 明明还在的会话会被当成已删除。直查失败后再按目录确认一次。
    if (
      await sessionInDirectory(
        host.ctx,
        locationFor(host, target).directory,
        sessionID,
        host.logger,
      )
    ) {
      host.logger.warn(`会话 ${sessionID} 直查失败，但目录列表里仍然存在，继续沿用`)
      host.verifiedSessions.add(sessionID)
      return true
    }
    host.logger.warn(`会话 ${sessionID} 已不存在，将重新建立绑定`, error)
    return false
  }
}
