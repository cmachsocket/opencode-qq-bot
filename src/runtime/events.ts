/**
 * 上游会话事件的订阅。
 *
 * 上游的事件流是全局的：订阅选项里没有按 location 过滤的条件。
 * 每个 location 各订阅一份会把同一条事件处理 N 遍，
 * 而运行时（会话管理器）全进程只有一份，所以整条链路只订阅一次。
 */

import type { Plugin } from "@opencode/plugin"
import { delay } from "../async"
import type { Logger } from "../logger"
import type { SessionManager } from "../session/manager"

/** 事件订阅断了以后，隔多久重连。 */
const RETRY_DELAY_MS = 1000

/**
 * 订阅上游会话事件。
 *
 * 会话空闲后把队列里缓存的消息合并成新的一轮。
 * `session.status` 是官方推荐的状态信号；2.2.5 实际只在执行结束时发
 * `session.execution.succeeded`，所以两者都要监听。失败或中断单独结束轮次。
 * 订阅断掉后自动重连。
 *
 * @returns 中断订阅的函数。
 */
export function subscribeSessionEvents(
  ctx: Plugin.Context,
  manager: SessionManager,
  logger: Logger,
): () => void {
  const abort = new AbortController()
  void (async () => {
    while (!abort.signal.aborted) {
      try {
        for await (const event of ctx.event.subscribe({
          types: [
            "session.status",
            "session.execution.succeeded",
            "session.execution.failed",
            "session.execution.interrupted",
          ],
          signal: abort.signal,
        })) {
          // 单条事件处理失败只记日志：连带把订阅循环拆掉会让缓存消息再也发不出去。
          try {
            const sessionID = event.data.sessionID
            logger.debug(`上游事件：${event.type}`, {
              sessionID,
              ...(event.type === "session.status" ? { status: event.data.status.type } : {}),
            })
            if (event.type === "session.status") {
              if (event.data.status.type === "idle") await manager.flushBuffered(sessionID)
            } else if (event.type === "session.execution.succeeded") {
              await manager.flushBuffered(sessionID)
            } else {
              // 失败事件带上游错误信息，只进日志（logger 会脱敏），不进聊天。
              const detail =
                event.type === "session.execution.failed" ? event.data.error.message : undefined
              await manager.handleExecutionEnd(sessionID, event.type, detail)
            }
          } catch (error) {
            logger.warn("处理会话事件失败", error)
          }
        }
      } catch (error) {
        if (abort.signal.aborted) break
        logger.error("订阅会话事件失败，稍后重试", error)
      }
      if (!abort.signal.aborted) await delay(RETRY_DELAY_MS)
    }
  })()
  return () => abort.abort()
}
