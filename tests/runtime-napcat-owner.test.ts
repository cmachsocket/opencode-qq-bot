import { afterEach, describe, expect, it, vi } from "vitest"
import { napcatOwner } from "../src/instance"
import { QQClient } from "../src/naplink/client"
import { createNapCatOwner, type NapCatConnection } from "../src/runtime/napcat-owner"

/** 假连接：只关心有没有被关掉。 */
function fakeConnection(connected = true): NapCatConnection & { disposed: number } {
  return {
    connected,
    disposed: 0,
    dispose() {
      this.disposed += 1
    },
  }
}

describe("NapCat 连接属主", () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it("接手之后当前连接就是它", () => {
    const owner = createNapCatOwner()
    const connection = fakeConnection()
    owner.adopt(connection)
    expect(owner.current()).toBe(connection)
  })

  it("交出之后连接还活着，等着下一任接手", () => {
    const owner = createNapCatOwner()
    const connection = fakeConnection()
    owner.adopt(connection)

    const released = owner.release()
    expect(released).toBe(connection)
    // 连接还挂着：接手方直接复用，不必断开重连。
    expect(owner.current()).toBe(connection)
    expect(connection.disposed).toBe(0)
  })

  it("下一任接手的是同一条连接", () => {
    const owner = createNapCatOwner()
    const connection = fakeConnection()
    owner.adopt(connection)
    owner.release()

    owner.adopt(owner.current() as NapCatConnection)
    expect(owner.current()).toBe(connection)
    expect(connection.disposed).toBe(0)
  })

  it("没人接手时兜底定时器把连接关掉", () => {
    vi.useFakeTimers()
    const owner = createNapCatOwner({ orphanTimeoutMs: 1000 })
    const connection = fakeConnection()
    owner.adopt(connection)
    owner.release()

    vi.advanceTimersByTime(999)
    expect(connection.disposed).toBe(0)
    vi.advanceTimersByTime(1)
    expect(connection.disposed).toBe(1)
    expect(owner.current()).toBeUndefined()
  })

  it("有人接手后兜底定时器不再关连接", () => {
    vi.useFakeTimers()
    const owner = createNapCatOwner({ orphanTimeoutMs: 1000 })
    const connection = fakeConnection()
    owner.adopt(connection)
    owner.release()

    owner.adopt(connection)
    vi.advanceTimersByTime(5000)
    expect(connection.disposed).toBe(0)
    expect(owner.current()).toBe(connection)
  })

  it("彻底关闭时把手里的连接都关掉", () => {
    const owner = createNapCatOwner()
    const held = fakeConnection()
    const pending = fakeConnection()
    owner.adopt(held)
    owner.release()
    owner.adopt(pending)

    owner.dispose()
    expect(held.disposed).toBe(1)
    expect(pending.disposed).toBe(1)
    expect(owner.current()).toBeUndefined()
  })

  it("顶掉旧连接时把旧的关掉", () => {
    const owner = createNapCatOwner()
    const old = fakeConnection()
    const next = fakeConnection()
    owner.adopt(old)
    owner.adopt(next)
    expect(old.disposed).toBe(1)
    expect(next.disposed).toBe(0)
    expect(owner.current()).toBe(next)
  })

  it("进程内的属主是同一个", () => {
    expect(napcatOwner()).toBe(napcatOwner())
  })
})

describe("NapCat 事件订阅的交接", () => {
  const logger = {
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
  }

  it("清掉订阅之后不再收到消息", () => {
    const client = new QQClient({ url: "ws://127.0.0.1:1" }, logger)
    const seen: unknown[] = []
    client.onGroupMessage((event) => seen.push(event))

    const link = (client as unknown as { link: { emit(event: string, payload: unknown): boolean } })
      .link
    link.emit("message.group.normal", { message_id: 1 })
    expect(seen).toHaveLength(1)

    client.clearSubscriptions()
    link.emit("message.group.normal", { message_id: 2 })
    expect(seen).toHaveLength(1)

    client.dispose()
  })

  it("交出去再接手之后消息仍然能收到", () => {
    const client = new QQClient({ url: "ws://127.0.0.1:1" }, logger)
    const owner = createNapCatOwner()
    owner.adopt(client)

    // 旧持有者交出连接：摘掉自己的订阅，连接留着不关。
    expect(owner.release()).toBe(client)
    client.clearSubscriptions()

    // 新持有者接手同一条连接并重新订阅。
    owner.adopt(owner.current() as NapCatConnection)
    const seen: unknown[] = []
    client.onGroupMessage((event) => seen.push(event))

    const link = (client as unknown as { link: { emit(event: string, payload: unknown): boolean } })
      .link
    link.emit("message.group.normal", { message_id: 1 })
    expect(seen).toHaveLength(1)

    owner.dispose()
  })
})
