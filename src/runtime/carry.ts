/**
 * 跨重启保留的状态。
 *
 * 面板会话让已登录的浏览器不用重新登录；在途状态让重启之后还能接上
 * 上一轮还在跑的消息与投递。
 */

import type { PanelAuth } from "../panel/auth"
import type { HandoverState } from "../session/handover"

export interface PluginCarry {
  /** 面板会话：令牌没变时浏览器不用重新登录。 */
  panel?: PanelAuth
  /** 上一代交过来的在途状态。 */
  handover?: HandoverState[]
}
