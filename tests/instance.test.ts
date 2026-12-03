import { describe, expect, it, vi } from "vitest"
import {
  claimInstance,
  notifyLockReleased,
  onLockReleased,
  publishHandover,
  runtimeChannel,
  takeHandover,
  type PluginInstance,
} from "../src/instance"
import type { HandoverState } from "../src/session/manager"

let sequence = 0
const nextLabel = () => `project-${process.pid}-${sequence++}`
const home = "/work/qq-bot"

const handoverState: HandoverState = {
  target: { kind: "group", id: 100 },
  sessionID: "session-1",
  awaitingSend: true,
  reminders: 0,
  lastDispatchAt: 1,
  idleAt: 0,
  buffer: [],
  pendingAttempts: 0,
}

describe("claimInstance", () => {
  it("returns the previous instance on the next claim", () => {
    const first = claimInstance(home, nextLabel())
    expect(first.previous).toBeUndefined()

    const second = claimInstance(home, nextLabel())
    expect(second.previous).toBeDefined()
    second.lease.release()
  })

  it("hands over instances loaded from another project directory", () => {
    const first = claimInstance(home, "project-a")
    expect(first.previous).toBeUndefined()

    const second = claimInstance(home, "project-b")
    expect(second.previous?.label).toBe("project-a")
    second.lease.release()
  })

  it("keeps instances of different locations side by side", () => {
    const first = claimInstance("/work/a", "project-a")
    const second = claimInstance("/work/b", "project-b")
    // 工具表按 location 隔离：不同目录的实例要同时活着，各自注册各自的工具。
    expect(second.previous).toBeUndefined()
    second.lease.release()

    const third = claimInstance("/work/a", "project-c")
    expect(third.previous?.label).toBe("project-a")
    third.lease.release()
    first.lease.release()
  })

  it("only releases the slot owned by the lease", async () => {
    let disposed = 0
    const first = claimInstance(home, nextLabel())
    const second = claimInstance(home, nextLabel())
    second.lease.setDispose(async () => {
      disposed += 1
    })

    first.lease.release()
    const third = claimInstance(home, nextLabel())
    expect(third.previous).toBeDefined()
    await third.previous?.dispose?.()
    expect(disposed).toBe(1)

    second.lease.release()
    third.lease.release()
  })

  it("registers the cleanup on the claimed instance", async () => {
    let disposed = 0
    const first = claimInstance(home, nextLabel())
    first.lease.setDispose(async () => {
      disposed += 1
    })

    const second = claimInstance(home, nextLabel())
    const previous = second.previous as PluginInstance
    await previous.dispose?.()
    expect(disposed).toBe(1)

    second.lease.release()
  })

  it("clears the slot after the current lease releases", () => {
    const first = claimInstance(home, nextLabel())
    first.lease.release()

    const second = claimInstance(home, nextLabel())
    expect(second.previous).toBeUndefined()
    second.lease.release()
  })
})

describe("实例交接", () => {
  it("判断自己是否已经被接管", () => {
    const first = claimInstance(home, nextLabel())
    expect(first.lease.superseded()).toBe(false)

    const second = claimInstance(home, nextLabel())
    expect(first.lease.superseded()).toBe(true)
    expect(second.lease.superseded()).toBe(false)

    second.lease.release()
  })

  it("正常卸载时不留在途状态", () => {
    const first = claimInstance(home, nextLabel())
    first.lease.handover([handoverState])
    expect(takeHandover(home)).toEqual([])
    first.lease.release()
  })

  it("被接管时把在途状态留给新实例", () => {
    const first = claimInstance(home, nextLabel())
    const second = claimInstance(home, nextLabel())
    expect(second.previous).toBeDefined()

    // 旧实例卸载时把还在跑的那一轮交出来。
    first.lease.handover([handoverState])
    expect(takeHandover(home)).toEqual([handoverState])
    // 取走即清空，后来的实例不会捡到陈旧的状态。
    expect(takeHandover(home)).toEqual([])

    second.lease.release()
  })

  it("空的交接不会覆盖已经留下的状态", () => {
    const first = claimInstance(home, nextLabel())
    const second = claimInstance(home, nextLabel())

    first.lease.handover([handoverState])
    // 第二个旧实例没有在途状态，不能把前面留下的那份清掉。
    second.lease.handover([])
    expect(takeHandover(home)).toEqual([handoverState])

    second.lease.release()
  })

  it("发布给下一任持有者的状态由后来者取走", () => {
    publishHandover([handoverState])
    expect(takeHandover(home)).toEqual([handoverState])
    expect(takeHandover(home)).toEqual([])
  })

  it("按聊天分槽：不同聊天的状态都留着，同一聊天只留最新一份", () => {
    const other: HandoverState = { ...handoverState, target: { kind: "group", id: 200 } }
    publishHandover([handoverState])
    publishHandover([other])
    expect(new Set(takeHandover(home).map((item) => item.target.id))).toEqual(new Set([100, 200]))

    // 同一聊天重复发布：后一份是属主最新的导出，不该叠成两份。
    publishHandover([handoverState])
    publishHandover([{ ...handoverState, sessionID: "session-2" }])
    const taken = takeHandover(home)
    expect(taken).toHaveLength(1)
    expect(taken[0]?.sessionID).toBe("session-2")
  })

  it("没有状态时不发布", () => {
    publishHandover([])
    expect(takeHandover(home)).toEqual([])
  })

  it("同一 location 的在途状态不会被别的 location 取走", () => {
    const other = "/work/qq-bot-other"
    const first = claimInstance(home, nextLabel())
    const second = claimInstance(home, nextLabel())

    first.lease.handover([handoverState])

    // 别的 location 取不到这份状态。
    expect(takeHandover(other)).toEqual([])
    // 自己那份还在。
    expect(takeHandover(home)).toEqual([handoverState])

    second.lease.release()
  })
})

describe("共享运行时的发布通道", () => {
  it("发布后订阅者能看到新的运行时", () => {
    const channel = runtimeChannel<string>()
    const seen: Array<string | undefined> = []
    const unsubscribe = channel.subscribe((runtime) => seen.push(runtime))

    expect(channel.current()).toBeUndefined()
    channel.publish("runtime-a")
    expect(channel.current()).toBe("runtime-a")
    expect(seen).toEqual(["runtime-a"])

    unsubscribe()
  })

  it("撤销运行时后订阅者收到空值", () => {
    const channel = runtimeChannel<string>()
    const seen: Array<string | undefined> = []
    channel.subscribe((runtime) => seen.push(runtime))

    const runtime = "runtime-a"
    channel.publish(runtime)
    channel.clear(runtime)
    expect(channel.current()).toBeUndefined()
    expect(seen).toEqual(["runtime-a", undefined])
  })

  it("不会撤掉别人发布的运行时", () => {
    const channel = runtimeChannel<string>()
    const first = "runtime-a"
    const second = "runtime-b"
    channel.publish(first)
    channel.publish(second)

    // 旧持有者迟到一步的撤销不能把新持有者的运行时清掉。
    channel.clear(first)
    expect(channel.current()).toBe(second)
  })

  it("退订之后不再收到通知", () => {
    const channel = runtimeChannel<string>()
    const listener = vi.fn()
    const unsubscribe = channel.subscribe(listener)
    unsubscribe()

    channel.publish("runtime-a")
    expect(listener).not.toHaveBeenCalled()
  })
})

describe("机器级锁释放的通知", () => {
  it("通知会送到每个订阅者", () => {
    const first = vi.fn()
    const second = vi.fn()
    const unsubscribeFirst = onLockReleased(first)
    const unsubscribeSecond = onLockReleased(second)

    notifyLockReleased()
    expect(first).toHaveBeenCalledTimes(1)
    expect(second).toHaveBeenCalledTimes(1)

    unsubscribeFirst()
    unsubscribeSecond()
  })

  it("退订之后不再收到通知", () => {
    const listener = vi.fn()
    const unsubscribe = onLockReleased(listener)
    unsubscribe()

    notifyLockReleased()
    expect(listener).not.toHaveBeenCalled()
  })
})
