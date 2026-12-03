import { createAdaptorServer, type ServerType } from "@hono/node-server"
import { existsSync } from "node:fs"
import { join } from "node:path"
import type { ConfigController } from "../config/live"
import { packageRoot } from "../seed"
import type { Logger } from "../logger"
import { createPanelApp } from "./api"
import { PanelAuth } from "./auth"
import type { ModelProvider } from "./models"
import type { PanelRuntime, PanelState } from "./runtime"
import type { ToolNameProvider } from "./tools"

/**
 * 面板的 HTTP 服务。
 *
 * 随插件启停：插件被 OpenCode 卸载时服务一并关闭，不留残留端口。
 */

/** 面板服务的依赖。 */
export interface PanelServerOptions {
  /** 配置控制器。 */
  controller: ConfigController
  /** 运行时句柄。 */
  runtime: PanelRuntime
  /** 可用模型列表。 */
  models: ModelProvider
  /** 可用工具名。 */
  tools: ToolNameProvider
  /** 日志器。 */
  logger: Logger
  /** 跨重启复用的面板鉴权；令牌变化时自动换成新的。 */
  auth?: PanelAuth
  /** 面板触发重启时调用；不传表示当前环境不支持重启。 */
  onRestart?: () => void | Promise<void>
  /** 重启请求先返回响应，再延迟这么久执行（毫秒）。 */
  restartDelayMs?: number
  /** 端口被占用时的重试次数与间隔（毫秒）。 */
  retry?: { times: number; intervalMs: number }
}

/** 前端构建产物目录。 */
export function panelStaticDir(): string {
  return join(packageRoot, "web", "dist")
}

/** 端口被占用时的重试次数与间隔（毫秒）。 */
const PORT_RETRY_TIMES = 5
const PORT_RETRY_INTERVAL_MS = 500

/** 面板服务在绑定端口的过程中被停止。 */
export class PanelStoppedError extends Error {
  constructor() {
    super("面板服务已停止")
    this.name = "PanelStoppedError"
  }
}

export class PanelServer {
  private server: ServerType | undefined
  private auth: PanelAuth
  /** 鉴权当前认的令牌。 */
  private token: string
  private unsubscribe: (() => void) | undefined
  /** 当前监听的地址与端口。 */
  private listening: { host: string; port: number } | undefined
  /** 端口被占用时的重试策略。 */
  private readonly retry: { times: number; intervalMs: number }
  /** 正在应用配置：期间来的改动排队，不并行处理。 */
  private applying = false
  /** 排队中的改动：应用期间又来了新改动就再跑一轮。 */
  private queued = false
  /** 服务已停止：绑定中的重试要立刻收手。 */
  private stopped = false

  constructor(private readonly options: PanelServerOptions) {
    this.token = options.runtime.config.panel.token
    // 插件就地重启时沿用同一份鉴权：令牌没变，已登录的会话继续有效。
    this.auth = options.auth?.matches(this.token) ? options.auth : new PanelAuth(this.token)
    this.retry = options.retry ?? { times: PORT_RETRY_TIMES, intervalMs: PORT_RETRY_INTERVAL_MS }
  }

  /** 令牌与会话管理。 */
  get sessions(): PanelAuth {
    return this.auth
  }

  /** 是否已经在对外服务。 */
  get serving(): boolean {
    return this.listening !== undefined
  }

  /**
   * 启动服务。
   *
   * 订阅配置变化与面板是否启用无关：启用、地址、端口都由配置决定，
   * 面板关着的时候也得盯着配置，改成启用之后要能自己起来。
   */
  async start(): Promise<void> {
    this.stopped = false
    this.unsubscribe ??= this.options.controller.onChange(() => {
      void this.reconcile().catch((error: unknown) => {
        this.options.logger.error("应用面板配置失败", error)
      })
    })
    await this.reconcile()
  }

  /** 停止服务：退订配置变化并关闭 HTTP 服务。 */
  async stop(): Promise<void> {
    this.stopped = true
    this.unsubscribe?.()
    this.unsubscribe = undefined
    await this.closeServer()
  }

  /**
   * 配置变了：令牌、是否启用、地址或端口都要跟着调整。
   *
   * 一次只能应用一轮：应用期间又来的改动排队，等这一轮结束再跑。
   */
  private async reconcile(): Promise<void> {
    if (this.applying) {
      this.queued = true
      return
    }
    this.applying = true
    try {
      do {
        this.queued = false
        await this.apply()
      } while (this.queued)
    } finally {
      this.applying = false
    }
  }

  /** 应用一轮配置。 */
  private async apply(): Promise<void> {
    const config = this.options.runtime.config
    // 令牌先换：面板关着的时候换了令牌，启用后也要认新的。
    if (config.panel.token !== this.token) {
      this.token = config.panel.token
      this.auth.rotate(config.panel.token)
      this.options.logger.info("面板令牌已更新，已签发的会话全部作废")
    }
    // 令牌被吊销：旧令牌与已登录会话立刻作废，服务也不再对外。
    if (config.panel.tokenRevoked) {
      this.auth.clear()
      await this.closeServer()
      this.setState("unavailable", "面板令牌已被吊销")
      return
    }
    if (!config.panel.enabled) {
      await this.closeServer()
      this.setState("disabled")
      return
    }
    // 没有令牌就登不进去：等配置控制器补一个令牌，补完会再通知一次。
    if (!config.panel.token) {
      await this.closeServer()
      this.setState("unavailable", "尚未生成面板令牌")
      return
    }
    const host = config.panel.host
    const port = config.panel.port
    if (this.listening && this.listening.host === host && this.listening.port === port) return
    await this.serve(host, port)
  }

  /**
   * 换到新的地址与端口。
   *
   * 端口变了先绑新的，成功了再关旧的：绑不上时旧服务照常可用。
   * 端口没变（只换了主机名）得先关旧的，同一个端口绑不了两次。
   */
  private async serve(host: string, port: number): Promise<void> {
    const app = createPanelApp({
      auth: this.auth,
      controller: this.options.controller,
      runtime: this.options.runtime,
      models: this.options.models,
      tools: this.options.tools,
      ...(existsSync(panelStaticDir()) ? { staticDir: panelStaticDir() } : {}),
      ...(this.options.onRestart ? { onRestart: this.options.onRestart } : {}),
      ...(this.options.restartDelayMs !== undefined
        ? { restartDelayMs: this.options.restartDelayMs }
        : {}),
    })
    const samePort = this.listening?.port === port
    if (samePort) await this.closeServer()
    const server = await this.bind(app, host, port)
    server.on("error", (error: Error) => {
      this.options.logger.error("状态面板服务出错", error)
    })
    server.unref?.()
    if (!samePort) await this.closeServer()
    this.server = server
    this.listening = { host, port }
    this.setState("ready")
    this.options.logger.info(`状态面板已启动：http://${host}:${port}`)
    if (!existsSync(panelStaticDir())) {
      this.options.logger.warn("面板前端产物不存在，只有接口可用", "请执行 bun run web:build")
    }
  }

  /** 关掉 HTTP 服务。 */
  private async closeServer(): Promise<void> {
    const server = this.server
    this.server = undefined
    this.listening = undefined
    if (!server) return
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
      // SSE 的连接不会自己断，close 会一直等；强制掐掉，免得卸载卡住。
      if ("closeAllConnections" in server) server.closeAllConnections()
    })
  }

  /** 更新面板对外状态：状态快照按需取用。 */
  private setState(state: PanelState, reason?: string): void {
    this.options.runtime.panelState = state
    this.options.runtime.panelReason = reason
  }

  /**
   * 监听端口。
   *
   * 端口被占用时 `http.Server` 是异步抛错的，不显式接住就会变成未捕获异常
   * 把整个进程带下去；这里自己接住并重试：上一个实例刚退出时端口还没释放，
   * 等一下就能接上。
   */
  private async bind(app: ReturnType<typeof createPanelApp>, host: string, port: number) {
    for (let attempt = 0; ; attempt++) {
      if (this.stopped) throw new PanelStoppedError()
      // 面板和 OpenCode 宿主同进程，不能劫持宿主的全局 Request/Response：
      // @hono/node-server 默认会用轻量版替换全局对象，宿主里的原生 HTTP 路径
      // 会因此报 "Expected a Response object, but received 'Response (lightweight)'"。
      const server = createAdaptorServer({
        fetch: app.fetch,
        hostname: host,
        overrideGlobalObjects: false,
      })
      try {
        await new Promise<void>((resolve, reject) => {
          const onError = (error: Error) => {
            server.off("listening", onListening)
            reject(error)
          }
          const onListening = () => {
            server.off("error", onError)
            resolve()
          }
          server.once("error", onError)
          server.once("listening", onListening)
          server.listen(port, host)
        })
        return server
      } catch (error) {
        server.close()
        const code = (error as NodeJS.ErrnoException).code
        if (code !== "EADDRINUSE" || attempt >= this.retry.times) {
          this.setState("unavailable", `端口 ${host}:${port} 不可用：${(error as Error).message}`)
          throw error
        }
        this.options.logger.warn(
          `面板端口 ${host}:${port} 被占用，稍后重试（${attempt + 1}/${this.retry.times}）`,
        )
        await delay(this.retry.intervalMs)
        if (this.stopped) throw new PanelStoppedError()
      }
    }
  }
}

/** 等一会儿再继续。 */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}
