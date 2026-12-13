/**
 * 跨重启保留的状态。
 *
 * 面板会话让已登录的浏览器不用重新登录；在途状态让重启之后还能接上
 * 上一轮还在跑的消息与投递；面板服务锁让重启的这一代接着对外服务面板。
 */

import type { FileLock } from "../file-lock"
import type { PanelAuth } from "../panel/auth"
import type { HandoverState } from "../session/handover"
import type { ServiceLock } from "./service-lock"

export interface PluginCarry {
  /** 面板会话：令牌没变时浏览器不用重新登录。 */
  panel?: PanelAuth
  /** 上一代交过来的在途状态。 */
  handover?: HandoverState[]
  /** 上一代交过来的面板服务锁：直接接上，不给同进程的其它实例抢走。 */
  serviceLock?: FileLock
}

/**
 * 面板服务锁的交接盒。
 *
 * 锁从上一代传到下一代，中途总有一处拿着它：交接途中下一代没起来，
 * 插件卸载时还能把它放掉，不至于让锁悬着、谁也服务不了面板。
 */
export interface ServiceLockBox {
  /** 正在交接、还没有人接手的锁。 */
  lock?: FileLock
  /**
   * 当前这一代的服务锁。
   *
   * 初始化中途失败时靠它放锁：这一代可能已经接手了继承来的锁，
   * 直接放掉那把锁会让服务锁手里留着一把已经放掉的锁。
   */
  service?: ServiceLock
}
