/**
 * 面板服务锁：接管与交接。
 *
 * 重启时锁从上一代传到下一代：中间不放掉，同进程的其它实例就抢不走这一代的面板。
 */

import { describe, expect, it, vi } from "vitest"
import type { FileLock } from "../src/file-lock"
import { ServiceLock } from "../src/runtime/service-lock"
import type { Logger } from "../src/logger"

/** 造一把假的文件锁：记录放没放掉，归属可以随时改。 */
function fakeLock(): FileLock & { released: boolean; lose: () => void } {
  let held = true
  const lock = {
    path: "/tmp/fake-service.lock",
    released: false,
    isHeld: () => held,
    release: async () => {
      lock.released = true
      held = false
    },
    lose: () => {
      held = false
    },
  }
  return lock
}

/** 造一个只记日志的 logger。 */
function fakeLogger(): Logger {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  } as unknown as Logger
}

/** 造一把服务锁：面板释放只是记一笔。 */
function createServiceLock(): { service: ServiceLock; released: boolean[] } {
  const released: boolean[] = []
  const service = new ServiceLock({
    logger: fakeLogger(),
    releasePanel: async () => {
      released.push(true)
      return true
    },
    canStart: () => true,
  })
  return { service, released }
}

describe("面板服务锁", () => {
  it("接管的锁算自己持有", () => {
    const { service } = createServiceLock()
    const lock = fakeLock()

    expect(service.adopt(lock)).toBe(true)
    expect(service.held).toBe(true)
    expect(service.isHeld).toBe(true)
  })

  it("已经易主的锁接不过来", () => {
    const { service } = createServiceLock()
    const lock = fakeLock()
    lock.lose()

    expect(service.adopt(lock)).toBe(false)
    expect(service.held).toBe(false)
  })

  it("交出的锁不再算自己持有，也没有被放掉", () => {
    const { service } = createServiceLock()
    const lock = fakeLock()
    service.adopt(lock)

    expect(service.handOver()).toBe(lock)
    expect(service.held).toBe(false)
    expect(lock.released).toBe(false)
  })

  it("交出之后清理步骤放不掉锁：锁留给下一代", async () => {
    const { service } = createServiceLock()
    const lock = fakeLock()
    service.adopt(lock)
    service.handOver()

    expect(await service.releaseLock()).toBe(false)
    expect(lock.released).toBe(false)
  })

  it("持有的锁会被放掉，放掉之后没有第二次", async () => {
    const { service } = createServiceLock()
    const lock = fakeLock()
    service.adopt(lock)

    expect(await service.releaseLock()).toBe(true)
    expect(lock.released).toBe(true)
    expect(await service.releaseLock()).toBe(false)
  })

  it("已经易主的锁交不出去", () => {
    const { service } = createServiceLock()
    const lock = fakeLock()
    service.adopt(lock)
    lock.lose()

    expect(service.handOver()).toBeUndefined()
    expect(service.held).toBe(false)
  })
})
