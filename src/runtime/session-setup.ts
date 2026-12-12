/**
 * 会话管理器与在途交接。
 *
 * 接管上一实例留下的在途状态：那一轮还在上游跑，丢掉的话这轮的回复就没了。
 */

import type { Plugin } from "@opencode/plugin"
import { Cleanup, CleanupOrder } from "../cleanup"
import type { QQBotConfig } from "../config"
import type { BotHome } from "../home"
import { publishHandover, takeHandover, type InstanceLease } from "../instance"
import { sendPlainMessage } from "../messaging/send"
import type { PanelRuntime } from "../panel/runtime"
import type { HandoverState } from "../session/handover"
import { SessionManager } from "../session/manager"
import type { Logger } from "../logger"
import type { ChatOwnership, ChatRole } from "./chat-ownership"
import type { PluginCarry } from "./carry"
import { subscribeSessionEvents } from "./events"
import type { CoreServices } from "./services"

export interface SessionPartOptions {
  ctx: Plugin.Context
  config: QQBotConfig
  logger: Logger
  home: BotHome
  services: CoreServices
  ownership: ChatOwnership
  /** 本实例是专用实例还是兜底实例。 */
  chatRole: ChatRole
  lease: InstanceLease
  cleanup: Cleanup
  panelRuntime: PanelRuntime
  /** 上一代交过来的在途状态。 */
  carry?: PluginCarry
  /** 卸载或被接管后停止后续步骤。 */
  canContinue: () => boolean
  /** 登记本代的会话管理器，重启交接靠它导出在途状态。 */
  setCurrentManager: (manager: SessionManager) => void
}

/** 装好会话管理器；返回 undefined 表示中途被卸载，后面不要再往下走。 */
export async function createSessionPart(
  options: SessionPartOptions,
): Promise<{ manager: SessionManager } | undefined> {
  const { ctx, config, logger, home, ownership, chatRole, lease, cleanup, panelRuntime } = options
  const { client, history, limiter, overrides, tracer } = options.services

  const manager = new SessionManager(
    ctx,
    config,
    logger,
    home,
    history,
    async (target, text) => {
      // 失败兜底只发插件自己的固定文案，走上游异常原文永远不进聊天。
      await sendPlainMessage(client, target, text, { limiter })
    },
    overrides,
    tracer,
    // 只有持有聊天的实例才能写共享状态：本实例已经交出某个聊天时，
    // 它写出去的状态会把接管者刚建的绑定冲掉。
    () => ownership.hasOwnedChat(),
    // 单个聊天的准入：交出去的聊天不再写它的绑定与在途状态。
    (target) => ownership.owns(target),
  )
  cleanup.add("停止会话管理", () => manager.dispose(), CleanupOrder.manager)
  panelRuntime.attach({ manager })
  cleanup.add("落盘会话状态", () => manager.flush(), CleanupOrder.persist)
  // 这一代的会话管理器：重启交接要靠它导出在途状态。
  options.setCurrentManager(manager)
  // 交接在途状态最先做：接管方要拿到上一轮还在跑的状态。
  cleanup.add(
    "交接在途状态",
    async () => {
      const states = await manager.exportHandover()
      // 同一 location 的新实例接管本实例时，状态留给它；
      // 否则留给下一任持有者（别的 location 的实例接手连接时用得上）。
      if (lease.superseded()) lease.handover(states)
      else publishHandover(states)
      // 跨进程：另一个进程里的持有者拿不到内存通道里的状态，
      // 只能从共享存储接手。
      await manager.writeHandover(states)
    },
    CleanupOrder.handover,
  )
  // 被接管后共享状态归接管方写，这里再写会把它的绑定冲掉。
  if (!options.canContinue()) return undefined
  await manager.load()
  // 接管上一实例留下的在途状态：那一轮还在上游跑，丢掉的话这轮的回复就没了。
  // 来源有三个：别的实例接管本实例时留下的，面板重启时上一代交出来的，
  // 以及另一个进程里的属主卸载时写进共享存储的。
  const handover = [
    ...takeHandover(ctx.location.directory),
    ...(options.carry?.handover ?? []),
    ...(await manager.takeHandover()),
  ]
  if (handover.length > 0) {
    // 接手在途轮次就是接手那个聊天：认领得到才接，接不到就把状态放回去。
    const claimed: HandoverState[] = []
    const rest: HandoverState[] = []
    for (const state of handover) {
      if (await ownership.claim(state.target, chatRole)) claimed.push(state)
      else rest.push(state)
    }
    if (claimed.length > 0) {
      const adopted = await manager.adoptHandover(claimed)
      logger.info(`已接管上一实例的 ${adopted} 个聊天状态`)
    }
    if (rest.length > 0) {
      // 这个聊天还归别人管：在途状态放回去，别弄丢。
      // 进程内的槽位和共享存储都按聊天分槽，放回去不会盖掉别的聊天。
      publishHandover(rest)
      await manager.writeHandover(rest, { unowned: "keep" })
    }
  }
  // 进程重启时上游可能还在跑上一轮；恢复它的状态，否则模型调用 QQ 工具会被拒绝。
  await manager.restoreInflight()
  // 重启或交接时被打断在半路的轮次：实例已经装好，补一条续跑指令接着做完。
  const resumed = await manager.resumePending()
  if (resumed > 0) logger.info(`已续跑 ${resumed} 个意外中断的轮次`)
  // 上游事件流是全局的，整条链路只订阅一份：订阅放在持锁的实例里。
  const stopEvents = subscribeSessionEvents(ctx, manager, logger)
  cleanup.add("停止会话事件订阅", () => stopEvents(), CleanupOrder.events)
  return { manager }
}
