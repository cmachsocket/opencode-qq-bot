import { describe, expect, it } from "vitest"
import type { FileLock } from "../src/file-lock"
import type { Logger } from "../src/logger"
import { guardLockCompromise } from "../src/runtime/lock-guard"

const logger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
}

/** 造一把假的锁：只关心「还归不归我」。 */
function fakeLock(held: boolean): FileLock {
  return {
    path: "/tmp/opencode-qq-bot-test.lock",
    isHeld: () => held,
    release: async () => {},
  }
}

describe("机器级锁心跳异常的处理", () => {
  it("锁还归自己时判定为误报，并交还锁", async () => {
    const discarded: FileLock[] = []
    const lost: string[] = []
    const outcome = await guardLockCompromise({
      lock: fakeLock(true),
      logger,
      revalidate: async () => true,
      discard: async (lock) => {
        discarded.push(lock)
        return true
      },
      releasePanel: async () => true,
      onLost: () => lost.push("lost"),
    })
    expect(outcome).toBe("held")
    // 误报也要交还锁：心跳已经停了，继续留着只会等过期被别人抢走。
    expect(discarded).toHaveLength(1)
    expect(lost).toEqual(["lost"])
  })

  it("锁已经易主时不再交还锁", async () => {
    const discarded: FileLock[] = []
    const released: string[] = []
    const lost: string[] = []
    const outcome = await guardLockCompromise({
      lock: fakeLock(false),
      logger,
      revalidate: async () => false,
      discard: async (lock) => {
        discarded.push(lock)
        return true
      },
      releasePanel: async () => {
        released.push("panel")
        return true
      },
      onLost: () => lost.push("lost"),
    })
    expect(outcome).toBe("lost")
    expect(discarded).toHaveLength(0)
    // 面板归持锁者：锁易主了，面板必须让出去。
    expect(released).toEqual(["panel"])
    expect(lost).toEqual(["lost"])
  })

  it("让出面板失败也不影响后续处理", async () => {
    const lost: string[] = []
    const outcome = await guardLockCompromise({
      lock: fakeLock(false),
      logger,
      revalidate: async () => false,
      releasePanel: async () => {
        throw new Error("面板已经在别人手里")
      },
      onLost: () => lost.push("lost"),
    })
    expect(outcome).toBe("lost")
    expect(lost).toEqual(["lost"])
  })
})
