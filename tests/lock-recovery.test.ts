/**
 * 心跳失效后的恢复。
 *
 * 心跳判的是锁目录的修改时间：目录被重建过就当成锁易主了。
 * 手机上的 proot 环境里这个判断会误报（进程被冻住、别的工具碰过目录），
 * 误报之后必须自己把锁拿回来，而不是把锁和面板一起弄丢。
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { type ChatTarget, targetKey } from "../src/chat"
import {
  acquireFileLock,
  discardFileLock,
  fileLockHolderPath,
  serviceLockPath,
} from "../src/file-lock"
import { createLogger } from "../src/logger"
import { ChatOwnership } from "../src/runtime/chat-ownership"
import { ServiceLock } from "../src/runtime/service-lock"

/** 抢锁的额外等待：把恢复窗口拉长到观察得到。 */
const lockDelay = vi.hoisted(() => ({ ms: 0 }))

vi.mock("../src/file-lock", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/file-lock")>()
  return {
    ...actual,
    acquireFileLock: async (...args: Parameters<typeof actual.acquireFileLock>) => {
      if (lockDelay.ms > 0) {
        await new Promise((resolve) => setTimeout(resolve, lockDelay.ms))
      }
      return actual.acquireFileLock(...args)
    },
  }
})

const logger = createLogger("[test]", { file: false, level: "error" })
const group: ChatTarget = { kind: "group", id: 100 }

/** 心跳间隔的最小值是库的一秒。 */
const HEARTBEAT_MS = 1_000

/** 改掉锁目录的修改时间：心跳会认为锁易主了。 */
function bumpMtime(lockPath: string): void {
  const future = new Date(Date.now() + 60_000)
  utimesSync(lockPath, future, future)
}

/** 换掉持锁者标识：锁真的易主了。 */
function takeOver(lockPath: string): void {
  writeFileSync(fileLockHolderPath(lockPath), "another-holder")
}

/** 持锁者标识的内容：重新认领会换一个新标识。 */
function holderToken(lockPath: string): string {
  try {
    return readFileSync(fileLockHolderPath(lockPath), "utf8")
  } catch {
    return ""
  }
}

/** 等条件成立。 */
async function waitFor(check: () => boolean, timeoutMs = 8_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return true
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return check()
}

describe("心跳失效后的恢复", () => {
  const roots: string[] = []
  const homes: string[] = []
  const owners: ChatOwnership[] = []
  let runtimeDir: string | undefined

  const makeRoot = (): string => {
    const root = mkdtempSync(path.join(tmpdir(), "opencode-qq-bot-recovery-test"))
    roots.push(root)
    return root
  }

  afterEach(async () => {
    for (const owner of owners) await owner.releaseAll()
    owners.length = 0
    for (const home of homes) rmSync(home, { recursive: true, force: true })
    homes.length = 0
    for (const root of roots) rmSync(root, { recursive: true, force: true })
    roots.length = 0
    if (runtimeDir === undefined) delete process.env.XDG_RUNTIME_DIR
    else process.env.XDG_RUNTIME_DIR = runtimeDir
    runtimeDir = undefined
  })

  it("交还的锁不再上报心跳异常", async () => {
    const root = makeRoot()
    const lockPath = path.join(root, "chat.lock")
    const errors: Error[] = []
    const lock = await acquireFileLock(lockPath, {
      updateMs: HEARTBEAT_MS,
      onCompromised: (error) => errors.push(error),
    })
    expect(lock).toBeDefined()
    await discardFileLock(lock!)
    // 下一任持有者拿到了锁。
    const next = await acquireFileLock(lockPath, { updateMs: HEARTBEAT_MS })
    expect(next).toBeDefined()
    // 交还的那把锁心跳异常说的已经不是当前这把锁：不该再上报。
    await new Promise((resolve) => setTimeout(resolve, HEARTBEAT_MS * 3))
    expect(errors).toHaveLength(0)
    await next?.release()
  })

  it("心跳误报之后聊天归属不放手", async () => {
    const home = makeRoot()
    homes.push(home)
    const lost: ChatTarget[] = []
    const owner = new ChatOwnership({
      home,
      logger,
      lockUpdateMs: HEARTBEAT_MS,
      recheckDelayMs: 50,
      onLost: (target) => lost.push(target),
    })
    owners.push(owner)
    expect(await owner.claim(group, "dedicated")).toBe(true)

    // 心跳误报：锁目录的修改时间被别的东西改了，令牌还是自己的。
    const lockPath = path.join(home, "state", "chats", "group-100.lock")
    const token = holderToken(lockPath)
    bumpMtime(lockPath)
    // 重新认领会换一个新标识：等它换掉。
    expect(await waitFor(() => holderToken(lockPath) !== token)).toBe(true)
    expect(owner.owns(group)).toBe(true)
    // 归属没丢：这一轮误报不该让消息被拒。
    expect(owner.ownedTargets().map(targetKey)).toEqual(["group:100"])
    expect(lost).toEqual([])
  })

  it("锁真的易主时放手", async () => {
    const home = makeRoot()
    homes.push(home)
    const lost: ChatTarget[] = []
    const owner = new ChatOwnership({
      home,
      logger,
      lockUpdateMs: HEARTBEAT_MS,
      recheckDelayMs: 50,
      onLost: (target) => lost.push(target),
    })
    owners.push(owner)
    expect(await owner.claim(group, "dedicated")).toBe(true)

    const lockPath = path.join(home, "state", "chats", "group-100.lock")
    takeOver(lockPath)
    bumpMtime(lockPath)
    expect(await waitFor(() => lost.length > 0)).toBe(true)
    expect(owner.owns(group)).toBe(false)
  })

  it("心跳误报之后面板服务锁抢回来，面板不下线", async () => {
    const root = makeRoot()
    runtimeDir = process.env.XDG_RUNTIME_DIR
    process.env.XDG_RUNTIME_DIR = root
    const released: boolean[] = []
    const gone: string[] = []
    const service = new ServiceLock({
      logger,
      releasePanel: async () => {
        released.push(true)
        return true
      },
      canStart: () => true,
      lockUpdateMs: HEARTBEAT_MS,
      onLockGone: (reason) => gone.push(reason),
    })
    expect(await service.claim()).toBe(true)
    expect(existsSync(serviceLockPath())).toBe(true)

    // 心跳误报：锁目录的修改时间被别的东西改了。
    const token = holderToken(serviceLockPath())
    bumpMtime(serviceLockPath())
    // 重新认领会换一个新标识：等它换掉。
    expect(await waitFor(() => holderToken(serviceLockPath()) !== token)).toBe(true)
    expect(service.isHeld).toBe(true)
    // 锁抢回来了：面板继续由本实例服务，也不用通知别的实例。
    expect(released).toEqual([])
    expect(gone).toEqual([])
    expect(service.held).toBe(true)
  })

  it("锁真的易主时让出面板并通知别的实例", async () => {
    const root = makeRoot()
    runtimeDir = process.env.XDG_RUNTIME_DIR
    process.env.XDG_RUNTIME_DIR = root
    const released: boolean[] = []
    const gone: string[] = []
    const service = new ServiceLock({
      logger,
      releasePanel: async () => {
        released.push(true)
        return true
      },
      canStart: () => true,
      lockUpdateMs: HEARTBEAT_MS,
      onLockGone: (reason) => gone.push(reason),
    })
    expect(await service.claim()).toBe(true)

    takeOver(serviceLockPath())
    bumpMtime(serviceLockPath())
    expect(await waitFor(() => gone.length > 0)).toBe(true)
    expect(gone).toEqual(["compromised"])
    expect(released).toEqual([true])
    expect(service.held).toBe(false)
  })

  it("恢复窗口里一直算持锁，认领定时器不会并发再抢", async () => {
    const root = makeRoot()
    runtimeDir = process.env.XDG_RUNTIME_DIR
    process.env.XDG_RUNTIME_DIR = root
    const released: boolean[] = []
    const gone: string[] = []
    const service = new ServiceLock({
      logger,
      releasePanel: async () => {
        released.push(true)
        return true
      },
      canStart: () => true,
      lockUpdateMs: HEARTBEAT_MS,
      onLockGone: (reason) => gone.push(reason),
    })
    expect(await service.claim()).toBe(true)

    // 重新认领慢一点：交还与抢回之间的空档才观察得到。
    lockDelay.ms = 120
    const lockPath = serviceLockPath()
    const token = holderToken(lockPath)
    // 心跳误报：锁目录的修改时间被别的东西改了，持锁者标识还是自己的。
    bumpMtime(lockPath)

    // 恢复窗口里本实例一直算持锁：这一段要是看起来没持锁，
    // 认领定时器会并发再抢一次，抢不到就白白惊动别的实例让面板。
    let unheld = false
    let recovered = false
    const deadline = Date.now() + 15_000
    while (Date.now() < deadline) {
      if (!service.held) unheld = true
      const current = holderToken(lockPath)
      // 标识换新了：锁抢回来了。
      if (current !== "" && current !== token) {
        recovered = true
        break
      }
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    lockDelay.ms = 0
    expect(recovered).toBe(true)
    expect(unheld).toBe(false)
    // 锁抢回来了：面板继续由本实例服务，也不用通知别的实例。
    expect(service.held).toBe(true)
    expect(service.isHeld).toBe(true)
    expect(released).toEqual([])
    expect(gone).toEqual([])
  })
})
