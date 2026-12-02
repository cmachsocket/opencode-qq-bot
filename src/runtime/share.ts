/**
 * 共享运行时的协调。
 *
 * OpenCode 会为每个用到的目录各加载一次插件，同一个进程里因此有多个实例。
 * NapCat 连接只能有一条：运行时由抢到机器级锁的实例搭好并发布，
 * 同一进程里的其它实例复用它，并各自在自己那一侧注册工具与钩子。
 *
 * 运行时换代（持有者换人）时本地服务要按新运行时重新注册一遍，
 * 否则注册里握着的是已经销毁的对象。
 */

import type { RuntimeChannel } from "../instance"

/** 共享运行时的协调器。 */
export interface RuntimeShare {
  /** 接管当前运行时并订阅后续变化。 */
  start(): Promise<void>
  /** 撤下本地服务并取消订阅。 */
  stop(): Promise<void>
  /** 等当前这次注册落地：发布运行时之后调用，确保工具已经注册好。 */
  whenSettled(): Promise<void>
}

/** 共享运行时的协调参数。 */
export interface RuntimeShareOptions<T> {
  /** 运行时发布通道。 */
  channel: RuntimeChannel<T>
  /** 按运行时注册本地服务；返回注销函数。 */
  register: (runtime: T) => Promise<() => Promise<void>>
  /** 注册失败时的出口。 */
  onError?: (error: unknown) => void
}

/**
 * 建立一个共享运行时协调器。
 *
 * 注册与注销都串在同一条链上：运行时换代时不会把新旧两套注册叠在一起。
 */
export function createRuntimeShare<T>(options: RuntimeShareOptions<T>): RuntimeShare {
  const { channel, register } = options
  let applied: T | undefined
  let disposeLocal: (() => Promise<void>) | undefined
  let unsubscribe: (() => void) | undefined
  let chain: Promise<void> = Promise.resolve()

  const apply = (runtime: T | undefined): Promise<void> => {
    chain = chain.then(async () => {
      if (applied === runtime) return
      applied = runtime
      const dispose = disposeLocal
      disposeLocal = undefined
      await dispose?.()
      if (!runtime) return
      disposeLocal = await register(runtime)
    })
    return chain
  }

  return {
    async start() {
      unsubscribe = channel.subscribe((runtime) => {
        void apply(runtime).catch((error: unknown) => options.onError?.(error))
      })
      await apply(channel.current())
    },
    async stop() {
      unsubscribe?.()
      unsubscribe = undefined
      await apply(undefined)
    },
    whenSettled() {
      return chain
    },
  }
}
