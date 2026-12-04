/**
 * 状态面板的启动。
 *
 * 面板跟着机器级锁走：拿到锁的实例对外服务面板。
 */

import type { Plugin } from "@opencode/plugin"
import { serviceLockPath } from "../file-lock"
import type { ConfigController } from "../config/live"
import type { Logger } from "../logger"
import { createModelProvider } from "../panel/models"
import type { PanelOwner } from "../panel/owner"
import { PanelRuntime } from "../panel/runtime"
import { PanelStoppedError } from "../panel/server"
import { createToolNameProvider } from "../panel/tools"
import type { PluginCarry } from "./carry"
import type { InstanceState } from "./instance-state"

/**
 * 面板端口被占用时的重试次数与间隔（毫秒）。
 *
 * 手机这类设备上进程会冻结上百秒，重试窗口要盖得住这种停顿，
 * 否则刚让出的端口还没被释放就被判定成"面板起不来"。
 */
const PANEL_RETRY_TIMES = 120
const PANEL_RETRY_INTERVAL_MS = 2_000

export interface EnsurePanelOptions {
  ctx: Plugin.Context
  controller: ConfigController
  panelRuntime: PanelRuntime
  panel: PanelOwner
  /** 这个实例自己的登记标识。 */
  instanceToken: object
  logger: Logger
  state: InstanceState
  /** 上一代交过来的面板会话。 */
  carry?: PluginCarry
  /** 面板触发重启时调用。 */
  restart?: () => void
}

/**
 * 造一个启动面板的函数。
 *
 * 面板的启动不阻塞接管：端口被占着就记状态，稍后重试，
 * 消息消费不受影响。面板是进程级的，端口只有一个归属。
 */
export function createEnsurePanel(options: EnsurePanelOptions): () => Promise<void> {
  const { ctx, controller, panelRuntime, panel, instanceToken, logger, state } = options
  return async (): Promise<void> => {
    if (state.disposed) return
    panelRuntime.panelState = "starting"
    try {
      await panel.ensure(
        {
          controller,
          runtime: panelRuntime,
          models: createModelProvider(ctx.model),
          tools: createToolNameProvider(ctx.tool),
          logger,
          ...(options.carry?.panel ? { auth: options.carry.panel } : {}),
          ...(options.restart ? { onRestart: options.restart } : {}),
          // 端口被占用时多等一会儿：手机这类设备上进程会冻结上百秒。
          retry: { times: PANEL_RETRY_TIMES, intervalMs: PANEL_RETRY_INTERVAL_MS },
        },
        instanceToken,
      )
      logger.info("本实例提供状态面板", `面板服务锁：${serviceLockPath()}`)
    } catch (error) {
      // 交接中让位是正常的：下一任持有者会接手面板。
      if (error instanceof PanelStoppedError) return
      logger.error("启动状态面板失败", error)
    }
  }
}
