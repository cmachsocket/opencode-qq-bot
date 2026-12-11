/**
 * 卸载步骤的登记。
 *
 * 卸载步骤随资源一起登记：初始化还没结束时新实例就会来要清理函数，
 * 那时 dispose 必须已经可用，否则两份实例并存，谁的工具生效全看谁后注册。
 */

import { Cleanup, CleanupOrder } from "../cleanup"
import type { ConfigController } from "../config/live"
import { notifyLockReleased, registerInstance, type InstanceLease } from "../instance"
import { closeLogger, flushLogger, type Logger } from "../logger"
import type { PanelOwner } from "../panel/owner"
import type { ChatOwnership } from "./chat-ownership"
import type { InstanceState } from "./instance-state"
import type { ServiceLock } from "./service-lock"

export interface CleanupStepsOptions {
  logger: Logger
  state: InstanceState
  ownership: ChatOwnership
  panel: PanelOwner
  /** 这个实例自己的登记标识。 */
  instanceToken: object
  /** 取消配置订阅。 */
  unsubscribeLevel: () => void
  /** 停止配置监听。 */
  controller: ConfigController
  serviceLock: ServiceLock
  lease: InstanceLease
}

/** 登记卸载步骤，并返回统一的卸载函数。 */
export function registerCleanupSteps(options: CleanupStepsOptions): {
  cleanup: Cleanup
  dispose: () => Promise<void>
} {
  const {
    logger,
    state,
    ownership,
    panel,
    instanceToken,
    unsubscribeLevel,
    controller,
    serviceLock,
    lease,
  } = options

  const cleanup = new Cleanup()
  const unregisterInstance = registerInstance(instanceToken)
  cleanup.add("注销实例登记", () => unregisterInstance(), CleanupOrder.lease)
  cleanup.add(
    "断开 NapCat",
    () => {
      const client = state.activeClient
      state.activeClient = undefined
      client?.dispose()
    },
    CleanupOrder.napcat,
  )
  // 交出持有的聊天锁：别人才能接管这些聊天。
  cleanup.add("释放聊天锁", () => ownership.releaseAll(), CleanupOrder.lock)
  let disposeStarted = false
  const dispose = async () => {
    if (disposeStarted) return
    disposeStarted = true
    // 先让初始化停下：它会检查 disposed，不再注册工具、不再抢锁。
    state.disposed = true
    await cleanup.run(logger)
  }
  lease.setDispose(dispose)
  // 面板归进程所有：只有当前提供面板的持有者才能把它关掉。
  cleanup.add(
    "停止状态面板",
    async () => {
      await panel.release(instanceToken)
    },
    CleanupOrder.panel,
  )
  cleanup.add("停止配置监听", () => controller.stop(), CleanupOrder.panel)
  cleanup.add(
    "取消配置订阅",
    () => {
      unsubscribeLevel()
    },
    CleanupOrder.panel,
  )
  cleanup.add(
    "记录卸载日志",
    () =>
      logger.info(
        "插件已卸载",
        "若是被 OpenCode 卸载（长时间没有会话活动），可在 opencode.json 里设置 experimental.location_idle_timeout: false",
      ),
    CleanupOrder.logs,
  )
  cleanup.add("冲刷日志", () => flushLogger(logger), CleanupOrder.logs)
  cleanup.add("关闭日志器", () => closeLogger(logger), CleanupOrder.logs)
  cleanup.add(
    "释放面板服务锁",
    async () => {
      let released = false
      try {
        released = await serviceLock.releaseLock()
      } catch (error) {
        logger.error("释放面板服务锁失败", error)
      } finally {
        // 锁真的空出来才通知：锁交给下一代时它没空出来，
        // 同进程的其它实例这时候来抢只会抢走重启这一代的面板。
        if (released) notifyLockReleased()
      }
    },
    CleanupOrder.lock,
  )
  cleanup.add("释放实例租约", () => lease.release(), CleanupOrder.lease)

  return { cleanup, dispose }
}
