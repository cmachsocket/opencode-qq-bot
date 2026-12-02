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
 *
 * 链上任何一次失败都只影响那一次：注册不成功时不算已经注册过，
 * 同一个运行时还能重试，换个运行时也能补上。这个 location 的工具
 * 不能因为一次注册失败就永远消失。
 */
export function createRuntimeShare<T>(options: RuntimeShareOptions<T>): RuntimeShare {
  const { channel, register } = options
  /** 当前已经注册好的运行时。 */
  let applied: T | undefined
  /** 是否真的注册过：区分「没注册过」与「注册的是空运行时」。 */
  let appliedSet = false
  let disposeLocal: (() => Promise<void>) | undefined
  let unsubscribe: (() => void) | undefined
  /** 串行链：注册与注销都排在它后面，它自己不会因为一次失败而断掉。 */
  let chain: Promise<void> = Promise.resolve()
  /** 最近一次应用的结果：要判断成败时看它。 */
  let settled: Promise<void> = Promise.resolve()

  const report = (error: unknown): void => {
    try {
      options.onError?.(error)
    } catch {
      // 报错出口自己失败时不能再把异常带进链里。
    }
  }

  const apply = (runtime: T | undefined): Promise<void> => {
    const run = chain.then(async () => {
      if (appliedSet && applied === runtime) return
      const dispose = disposeLocal
      disposeLocal = undefined
      await dispose?.()
      if (!runtime) {
        applied = undefined
        appliedSet = false
        return
      }
      // 注册成功才算数：失败时保持「没注册过」，
      // 同一个运行时还能重试，换个运行时也能补注册。
      const disposeNew = await register(runtime)
      disposeLocal = disposeNew
      applied = runtime
      appliedSet = true
    })
    // 链上兜住异常：一次注册失败不能把后面的注册一起废掉。
    chain = run.catch(report)
    settled = run
    return run
  }

  return {
    async start() {
      unsubscribe = channel.subscribe((runtime) => {
        void apply(runtime).catch(() => {})
      })
      // 接管失败不该让插件加载不起来：记一条日志，等运行时下次变化再试。
      await apply(channel.current()).catch(() => {})
    },
    async stop() {
      unsubscribe?.()
      unsubscribe = undefined
      await apply(undefined).catch(() => {})
    },
    whenSettled() {
      return settled
    },
  }
}
