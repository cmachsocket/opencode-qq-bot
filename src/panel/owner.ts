import type { PanelAuth } from "./auth"
import { PanelServer, type PanelServerOptions } from "./server"

/**
 * 进程级的面板属主：一个进程里只有一个面板服务。
 *
 * 面板端口是全局唯一的，而 OpenCode 会按工作区把插件加载多次：
 * 每个实例各起一个面板服务，只有一个绑得上端口，其余实例只能反复重试后报错
 * （线上就是「启动状态面板失败 Failed to start server. Is port 7391 in use?」）。
 * 这里把面板提到进程级：持有机器级锁的实例提供面板，
 * 换持有者时先关旧服务再起新服务，端口始终只有一个归属。
 */
export interface PanelOwner {
  /** 当前对外服务的面板服务；没有持有者时是 undefined。 */
  current(): PanelServer | undefined
  /** 面板的鉴权会话：换持有者、重启插件都沿用它。 */
  sessions(): PanelAuth | undefined
  /** 当前由谁提供面板。 */
  provider(): object | undefined
  /**
   * 接管面板：先关掉旧服务，再按新参数起一个。
   *
   * @param options 新面板服务的参数。
   * @param holder 提供面板的持有者标识。
   */
  ensure(options: PanelServerOptions, holder: object): Promise<void>
  /**
   * 释放面板：只有当前持有者能释放，避免误关别人的面板。
   *
   * @param holder 释放方的持有者标识。
   * @returns 确实释放了面板时为 true。
   */
  release(holder: object): Promise<boolean>
}

class PanelOwnerImpl implements PanelOwner {
  private server: PanelServer | undefined
  private holder: object | undefined
  private starting: Promise<void> | undefined
  /** 面板鉴权：换持有者、重启插件都沿用它，已登录的会话不失效。 */
  private auth: PanelAuth | undefined

  current(): PanelServer | undefined {
    return this.server
  }

  sessions(): PanelAuth | undefined {
    return this.auth ?? this.server?.sessions
  }

  provider(): object | undefined {
    return this.holder
  }

  async ensure(options: PanelServerOptions, holder: object): Promise<void> {
    if (this.server && this.holder === holder) {
      // 正在起：等它起完，不要再起一个。
      if (this.starting) {
        await this.starting
        return
      }
      // 已经在服务：不重复起。
      if (this.server.serving) return
      // 之前起失败了：落到下面重起一次。
    }
    const previous = this.server
    await this.close()
    const server = new PanelServer({
      ...options,
      // 换持有者时沿用同一份鉴权：已登录的会话继续有效。
      auth: previous?.sessions ?? this.auth ?? options.auth,
    })
    this.server = server
    this.holder = holder
    this.auth = server.sessions
    const starting = server.start()
    this.starting = starting
    try {
      await starting
    } finally {
      if (this.starting === starting) this.starting = undefined
    }
  }

  async release(holder: object): Promise<boolean> {
    if (this.holder !== holder) return false
    await this.close()
    return true
  }

  /** 关掉当前服务：端口立刻释放，下一个持有者才绑得上。 */
  private async close(): Promise<void> {
    const server = this.server
    this.server = undefined
    this.holder = undefined
    const starting = this.starting
    this.starting = undefined
    // 挂起的启动会在停止后失败，这里先把失败接住，别变成未处理拒绝。
    starting?.catch(() => undefined)
    if (!server) return
    await server.stop().catch(() => undefined)
  }
}

/** 创建进程级的面板属主。 */
export function createPanelOwner(): PanelOwner {
  return new PanelOwnerImpl()
}
