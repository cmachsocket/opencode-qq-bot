import { existsSync, mkdirSync, rmSync, utimesSync } from "node:fs"
import { afterEach, describe, expect, it } from "vitest"
import {
  acquireBotLock,
  BOT_LOCK_STALE_MS,
  botLockHolderPath,
  botLockPath,
  discardBotLock,
  revalidateBotLock,
} from "../src/bot-lock"

const lockPath = botLockPath()
const holderPath = botLockHolderPath()

afterEach(() => {
  rmSync(lockPath, { recursive: true, force: true })
  rmSync(holderPath, { force: true })
})

describe("bot lock", () => {
  it("uses one lock directory for the whole machine", () => {
    expect(lockPath.endsWith("opencode-qq-bot.lock")).toBe(true)
    expect(botLockPath()).toBe(lockPath)
  })

  it("lets only one holder consume the machine", async () => {
    const first = await acquireBotLock()
    expect(first).toBeDefined()
    expect(await acquireBotLock()).toBeUndefined()
    await first?.release()
    const third = await acquireBotLock()
    expect(third).toBeDefined()
    await third?.release()
  })

  it("keeps the lock directory while the lock is held", async () => {
    const lock = await acquireBotLock()
    expect(lock).toBeDefined()
    expect(existsSync(lockPath)).toBe(true)
    await lock?.release()
    expect(existsSync(lockPath)).toBe(false)
  })

  it("takes over a lock left behind by a crashed process", async () => {
    mkdirSync(lockPath, { recursive: true })
    // 进程崩溃后残留的锁：修改时间已经超过过期窗口。
    const past = new Date(Date.now() - BOT_LOCK_STALE_MS - 60_000)
    utimesSync(lockPath, past, past)
    const lock = await acquireBotLock()
    expect(lock).toBeDefined()
    await lock?.release()
  })

  it("does not take over a lock that is still fresh", async () => {
    mkdirSync(lockPath, { recursive: true })
    expect(await acquireBotLock()).toBeUndefined()
  })

  it("takes over a lock that is older than the configured window", async () => {
    mkdirSync(lockPath, { recursive: true })
    // 自定义过期窗口：窗口之内不算过期，窗口之外才算。
    const past = new Date(Date.now() - 30_000)
    utimesSync(lockPath, past, past)
    expect(await acquireBotLock({ staleMs: 10_000 })).toBeDefined()
    await rmSync(lockPath, { recursive: true, force: true })
  })

  it("releases cleanly when the lock directory is already gone", async () => {
    const lock = await acquireBotLock()
    expect(lock).toBeDefined()
    rmSync(lockPath, { recursive: true, force: true })
    await expect(lock?.release()).resolves.toBeUndefined()
  })

  it("reports the lock as held while this instance owns it", async () => {
    const lock = await acquireBotLock()
    expect(lock?.isHeld()).toBe(true)
    await lock?.release()
    expect(lock?.isHeld()).toBe(false)
  })

  it("reports the lock as lost once another holder takes it over", async () => {
    const first = await acquireBotLock({ onCompromised: () => {} })
    expect(first?.isHeld()).toBe(true)
    // 持锁进程被冻住：心跳停了，锁目录的修改时间退回过期窗口之前。
    const past = new Date(Date.now() - BOT_LOCK_STALE_MS - 60_000)
    utimesSync(lockPath, past, past)
    const second = await acquireBotLock({ onCompromised: () => {} })
    expect(second).toBeDefined()
    expect(second?.isHeld()).toBe(true)
    // 旧持有者立刻发现自己不再独占：不用等下一个心跳周期才发现易主。
    expect(first?.isHeld()).toBe(false)
    await second?.release()
  })

  it("confirms the lock is still ours when the heartbeat complains", async () => {
    const lock = await acquireBotLock({ onCompromised: () => {} })
    expect(lock).toBeDefined()
    // 心跳误报：目录的修改时间被别的东西改了，但令牌还是自己的。
    await expect(revalidateBotLock(lock!, 0)).resolves.toBe(true)
    await lock?.release()
  })

  it("gives up a lock that was taken over", async () => {
    const first = await acquireBotLock({ onCompromised: () => {} })
    expect(first).toBeDefined()
    const past = new Date(Date.now() - BOT_LOCK_STALE_MS - 60_000)
    utimesSync(lockPath, past, past)
    const second = await acquireBotLock({ onCompromised: () => {} })
    expect(second).toBeDefined()
    await expect(revalidateBotLock(first!, 0)).resolves.toBe(false)
    // 交还：把残留的锁目录清掉，别让下一任持有者以为还有锁。
    await expect(discardBotLock(first!)).resolves.toBe(false)
    await second?.release()
  })

  it("clears the lock directory when giving up a lock that is still ours", async () => {
    const lock = await acquireBotLock()
    expect(lock).toBeDefined()
    await expect(discardBotLock(lock!)).resolves.toBe(true)
    expect(existsSync(lockPath)).toBe(false)
    expect(existsSync(holderPath)).toBe(false)
  })
})
