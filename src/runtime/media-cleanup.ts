/**
 * 媒体与工作目录的定期清理。
 *
 * 入站媒体与聊天工作目录会攒下临时文件，定期清一遍。
 */

import { unrefTimer } from "../async"
import { Cleanup, CleanupOrder } from "../cleanup"
import type { CoreServices } from "./services"

/** 清理间隔：一小时。 */
const MEDIA_CLEANUP_INTERVAL_MS = 60 * 60 * 1000

/**
 * 起一个定时器，定期清理媒体目录与聊天工作目录。
 *
 * @param services 核心服务：媒体库与工作目录都在这里。
 * @param cleanup 清理器：定时器随插件一起停。
 */
export function startMediaCleanup(services: CoreServices, cleanup: Cleanup): void {
  const timer = setInterval(() => {
    void services.media.cleanup()
    void services.workspaces.cleanup()
  }, MEDIA_CLEANUP_INTERVAL_MS)
  unrefTimer(timer)
  cleanup.add("停止媒体清理定时器", () => clearInterval(timer), CleanupOrder.events)
}
