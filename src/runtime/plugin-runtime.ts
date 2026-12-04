/**
 * 运行时的启动与服务锁的重试。
 *
 * 运行时只在拿到锁之后才搭：工具、钩子、NapCat 连接都归持有者。
 */

import type { Plugin } from "@opencode/plugin"
import { Cleanup, CleanupOrder } from "../cleanup"
import type { QQBotConfig } from "../config"
import type { ConfigController } from "../config/live"
import type { BotHome } from "../home"
import { onLockReleased, type InstanceLease } from "../instance"
import type { Logger } from "../logger"
import type { PanelRuntime } from "../panel/runtime"
import { buildRuntime } from "./build"
import { startClaimTimer } from "./claim"
import type { ChatOwnership, ChatRole } from "./chat-ownership"
import type { PluginCarry } from "./carry"
import type { InstanceState } from "./instance-state"
import type { ServiceLock } from "./service-lock"
import { RuntimeStart } from "./start"

/** 机器人连接被别的实例占用时，多久重试一次接管。 */
export const CLAIM_RETRY_MS = 30_000

export interface RuntimeStartOptions {
  ctx: Plugin.Context
  config: QQBotConfig
  logger: Logger
  home: BotHome
  controller: ConfigController
  cleanup: Cleanup
  ownership: ChatOwnership
  /** 本实例是专用实例还是兜底实例。 */
  chatRole: ChatRole
  lease: InstanceLease
  panelRuntime: PanelRuntime
  state: InstanceState
  serviceLock: ServiceLock
  /** 上一代交过来的在途状态。 */
  carry?: PluginCarry
}

/** 造一个运行时启动器。 */
export function createRuntimeStart(options: RuntimeStartOptions): RuntimeStart {
  const {
    ctx,
    config,
    logger,
    home,
    controller,
    cleanup,
    ownership,
    chatRole,
    lease,
    panelRuntime,
    state,
    serviceLock,
    carry,
  } = options
  return new RuntimeStart({
    // 卸载已经开始就不再搭运行时：这时注册会覆盖接管方的工具。
    canStart: () => !state.disposed,
    setup: async () => {
      // 被接管或卸载后立刻停下：继续搭运行时会和接管方抢机器人连接。
      if (state.disposed) return
      await buildRuntime({
        ctx,
        config,
        logger,
        home,
        controller,
        cleanup,
        ownership,
        chatRole,
        lease,
        panelRuntime,
        ...(carry ? { carry } : {}),
        canContinue: () => !state.disposed,
        setActiveClient: (client) => {
          state.activeClient = client
        },
        setCurrentManager: (manager) => {
          state.currentManager = manager
        },
        setProactiveTimer: (timer) => {
          state.proactiveTimer = timer
        },
      })
    },
    // 初始化失败还占着服务锁的话，面板就没人服务了；先把锁放掉再往上抛。
    onFailure: async () => {
      // 运行时搭不起来：冷却一个周期，别原地重试打转。
      state.retryNotBefore = Date.now() + CLAIM_RETRY_MS
      await serviceLock.release()
    },
  })
}

export interface ServiceClaimTimerOptions {
  logger: Logger
  serviceLock: ServiceLock
  state: InstanceState
  /** 抢到锁之后把面板拉起来。 */
  ensurePanel: () => Promise<void>
  cleanup: Cleanup
}

/**
 * 装上服务锁的重试定时器。
 *
 * 先装定时器再抢锁：首次抢锁失败时要保证后面还有重试。
 */
export function registerServiceClaimTimer(options: ServiceClaimTimerOptions): void {
  const { logger, serviceLock, state, ensurePanel, cleanup } = options
  const claimTimer = startClaimTimer({
    intervalMs: CLAIM_RETRY_MS,
    shouldTry: () => !serviceLock.held && Date.now() >= state.retryNotBefore,
    claim: () => serviceLock.claim(),
    onClaimed: async () => {
      // 面板跟着服务锁走：拿到锁的实例对外服务面板。
      void ensurePanel()
    },
    onError: (error: unknown) => logger.error("接管面板服务锁失败", error),
  })
  // 锁空出来时同进程里的其它实例立刻去抢：不用等 30 秒一轮的轮询。
  const unsubscribeLockReleased = onLockReleased(() => claimTimer.wake())
  cleanup.add(
    "停止接管重试定时器",
    () => {
      claimTimer.stop()
      unsubscribeLockReleased()
      if (state.proactiveTimer) clearInterval(state.proactiveTimer)
    },
    CleanupOrder.events,
  )
}
