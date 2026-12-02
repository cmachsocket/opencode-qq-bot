import { describe, expect, it } from "vitest"
import { runtimeChannel } from "../src/instance"
import { createRuntimeShare } from "../src/runtime/share"

/** 发布通道是进程内全局的：每个用例先把上一个用例留下的运行时清掉。 */
function resetChannel(): void {
  const channel = runtimeChannel<string>()
  channel.publish("__reset__")
  channel.clear("__reset__")
}

describe("共享运行时的协调", () => {
  it("运行时发布后按它注册本地服务", async () => {
    resetChannel()
    const channel = runtimeChannel<string>()
    const registered: string[] = []
    const share = createRuntimeShare<string>({
      channel,
      register: async (runtime) => {
        registered.push(runtime)
        return async () => {
          registered.push(`disposed:${runtime}`)
        }
      },
    })

    await share.start()
    expect(registered).toEqual([])

    channel.publish("runtime-a")
    await share.whenSettled()
    expect(registered).toEqual(["runtime-a"])

    await share.stop()
  })

  it("启动时就接管已经发布的运行时", async () => {
    resetChannel()
    const channel = runtimeChannel<string>()
    channel.publish("runtime-a")

    const registered: string[] = []
    const share = createRuntimeShare<string>({
      channel,
      register: async (runtime) => {
        registered.push(runtime)
        return async () => {}
      },
    })

    await share.start()
    expect(registered).toEqual(["runtime-a"])

    await share.stop()
  })

  it("运行时撤销后撤下本地服务", async () => {
    resetChannel()
    const channel = runtimeChannel<string>()
    const registered: string[] = []
    const share = createRuntimeShare<string>({
      channel,
      register: async (runtime) => {
        registered.push(`register:${runtime}`)
        return async () => {
          registered.push(`dispose:${runtime}`)
        }
      },
    })

    await share.start()
    const runtime = "runtime-a"
    channel.publish(runtime)
    await share.whenSettled()

    channel.clear(runtime)
    await share.whenSettled()
    expect(registered).toEqual(["register:runtime-a", "dispose:runtime-a"])

    await share.stop()
  })

  it("运行时换代时先撤旧的再注册新的", async () => {
    resetChannel()
    const channel = runtimeChannel<string>()
    const order: string[] = []
    const share = createRuntimeShare<string>({
      channel,
      register: async (runtime) => {
        order.push(`register:${runtime}`)
        return async () => {
          order.push(`dispose:${runtime}`)
        }
      },
    })

    await share.start()
    channel.publish("runtime-a")
    await share.whenSettled()
    channel.publish("runtime-b")
    await share.whenSettled()

    expect(order).toEqual(["register:runtime-a", "dispose:runtime-a", "register:runtime-b"])

    await share.stop()
    expect(order.at(-1)).toBe("dispose:runtime-b")
  })

  it("停止后不再跟着运行时变化", async () => {
    resetChannel()
    const channel = runtimeChannel<string>()
    const registered: string[] = []
    const share = createRuntimeShare<string>({
      channel,
      register: async (runtime) => {
        registered.push(runtime)
        return async () => {}
      },
    })

    await share.start()
    await share.stop()
    channel.publish("runtime-a")
    await share.whenSettled()

    expect(registered).toEqual([])
  })

  it("注册失败后换运行时能补注册", async () => {
    resetChannel()
    const channel = runtimeChannel<string>()
    const registered: string[] = []
    const errors: unknown[] = []
    const share = createRuntimeShare<string>({
      channel,
      register: async (runtime) => {
        if (runtime === "runtime-a") throw new Error("boom")
        registered.push(runtime)
        return async () => {}
      },
      onError: (error) => errors.push(error),
    })

    await share.start()
    channel.publish("runtime-a")
    await share.whenSettled().catch(() => {})
    expect(registered).toEqual([])
    expect(errors.length).toBe(1)

    // 一次失败不能把后面的注册一起废掉。
    channel.publish("runtime-b")
    await share.whenSettled().catch(() => {})
    expect(registered).toEqual(["runtime-b"])

    await share.stop()
  })

  it("注册失败后撤下本地服务不抛错", async () => {
    resetChannel()
    const channel = runtimeChannel<string>()
    const share = createRuntimeShare<string>({
      channel,
      register: async () => {
        throw new Error("boom")
      },
      onError: () => {},
    })

    await share.start()
    channel.publish("runtime-a")
    await share.whenSettled().catch(() => {})

    await expect(share.stop()).resolves.toBeUndefined()
  })

  it("注册失败后同一个运行时还能重试", async () => {
    resetChannel()
    const channel = runtimeChannel<string>()
    let attempts = 0
    const share = createRuntimeShare<string>({
      channel,
      register: async () => {
        attempts += 1
        throw new Error("boom")
      },
      onError: () => {},
    })

    await share.start()
    channel.publish("runtime-a")
    await share.whenSettled().catch(() => {})
    expect(attempts).toBe(1)

    // 注册失败不算数：同一个运行时再发布一次要重新注册。
    channel.publish("runtime-a")
    await share.whenSettled().catch(() => {})
    expect(attempts).toBe(2)

    await share.stop()
  })
})
