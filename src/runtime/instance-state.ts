/**
 * 一代实例的可变状态。
 *
 * 初始化途中会被多处读写（卸载标记、在途状态、定时器），
 * 收在一个对象里，辅助模块只拿它就能跟上最新值。
 */

import type { QQClient } from "../naplink/client"
import type { SessionManager } from "../session/manager"

export interface InstanceState {
  /** 卸载标记：初始化途中被接管时置位，后续步骤自己停下。 */
  disposed: boolean
  /** 失败后的冷却：运行时搭不起来时别再立刻重试，否则会原地打转。 */
  retryNotBefore: number
  /** 主动说话的定时器：初始化没走到那一步时也是 undefined。 */
  proactiveTimer?: ReturnType<typeof setInterval>
  /** 这一代的会话管理器：运行时搭起来之后才有，重启交接靠它导出在途状态。 */
  currentManager?: SessionManager
  /** 这个实例自己的连接：每个实例一条 NapCat 连接，互不干扰。 */
  activeClient?: QQClient
}
