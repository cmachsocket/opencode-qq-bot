/**
 * 运行时相关的接口：模型、工具、状态、日志与状态推送。
 */

import type { Hono } from "hono"
import { streamSSE } from "hono/streaming"
import { readLogTail, subscribeLogs, type LogEntry } from "../../logger"
import type { PanelAppOptions } from "../options"
import { collectStatus } from "../status"
import { configView } from "./config"

/** 状态推送的间隔（毫秒）。 */
const STATUS_INTERVAL_MS = 2000

export function installRuntimeRoutes(app: Hono, options: PanelAppOptions): void {
  const { controller, runtime } = options

  // 可用模型列表。
  app.get("/api/models", async (c) => {
    try {
      return c.json({ models: await options.models.list() })
    } catch (error) {
      return c.json(
        { error: "models_failed", message: error instanceof Error ? error.message : String(error) },
        502,
      )
    }
  })

  // 可用工具名：工具档案里的 allow/deny 按这份清单给下拉选项。
  app.get("/api/tools", async (c) => {
    try {
      return c.json({ tools: await options.tools.list() })
    } catch (error) {
      return c.json(
        { error: "tools_failed", message: error instanceof Error ? error.message : String(error) },
        502,
      )
    }
  })

  // 运行状态快照。
  app.get("/api/status", async (c) => {
    return c.json(await collectStatus(runtime))
  })

  // 就地重启插件：先返回响应，再卸载当前运行时并用最新配置重新初始化。
  app.post("/api/restart", (c) => {
    if (!options.onRestart) {
      return c.json({ error: "unsupported", message: "当前运行时不支持重启" }, 501)
    }
    const timer = setTimeout(() => {
      void Promise.resolve(options.onRestart?.()).catch((error: unknown) => {
        runtime.logger.error("面板触发重启失败", error)
      })
    }, options.restartDelayMs ?? 200)
    timer.unref?.()
    return c.json({ ok: true, restarting: true }, 202)
  })

  // 日志尾部。
  app.get("/api/logs", (c) => {
    const limit = Number(c.req.query("limit") ?? "200")
    const level = c.req.query("level")
    const entries = readLogTail({
      ...(Number.isFinite(limit) ? { limit } : {}),
      ...(level === "debug" || level === "info" || level === "warn" || level === "error"
        ? { level }
        : {}),
    })
    return c.json({ entries })
  })

  // SSE：状态、配置变更与日志推送。
  app.get("/api/stream", (c) => {
    return streamSSE(c, async (stream) => {
      let alive = true
      const write = async (event: string, data: unknown) => {
        if (!alive) return
        try {
          await stream.writeSSE({ event, data: JSON.stringify(data) })
        } catch {
          alive = false
        }
      }
      const unsubscribeLogs = subscribeLogs((entry: LogEntry) => {
        void write("log", entry)
      })
      const unsubscribeConfig = controller.onChange(() => {
        void write("config", { fields: configView(controller) })
      })
      const timer = setInterval(() => {
        void collectStatus(runtime)
          .then((status) => write("status", status))
          .catch(() => undefined)
      }, STATUS_INTERVAL_MS)
      timer.unref?.()
      const close = () => {
        alive = false
        clearInterval(timer)
        unsubscribeLogs()
        unsubscribeConfig()
      }
      stream.onAbort(close)
      await write("status", await collectStatus(runtime))
      // 保持连接，直到客户端断开；`onAbort` 负责清理计时器与订阅。
      while (alive) await stream.sleep(1000)
      close()
    })
  })
}
