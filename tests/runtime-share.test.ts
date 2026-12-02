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
})
