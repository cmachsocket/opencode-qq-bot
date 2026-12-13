import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync, utimesSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { type ChatTarget, targetKey } from "../src/chat"
import { createLogger } from "../src/logger"
import { ChatOwnership } from "../src/runtime/chat-ownership"

const logger = createLogger("[test]", { file: false, level: "error" })

const group: ChatTarget = { kind: "group", id: 100 }
const otherGroup: ChatTarget = { kind: "group", id: 200 }

describe("聊天归属", () => {
  const homes: string[] = []
  const owners: ChatOwnership[] = []

  const makeHome = (): string => {
    const home = mkdtempSync(path.join(tmpdir(), "opencode-qq-bot-ownership-test"))
    homes.push(home)
    return home
  }

  const makeOwner = (
    home: string,
    options: Partial<ConstructorParameters<typeof ChatOwnership>[0]> = {},
  ) => {
    const owner = new ChatOwnership({ home, logger, ...options })
    owners.push(owner)
    return owner
  }

  afterEach(async () => {
    for (const owner of owners) await owner.releaseAll()
    owners.length = 0
    for (const home of homes) rmSync(home, { recursive: true, force: true })
    homes.length = 0
  })

  it("专用实例可以认领自己的聊天", async () => {
    const owner = makeOwner(makeHome())
    expect(await owner.claim(group, "dedicated")).toBe(true)
    expect(owner.owns(group)).toBe(true)
    expect(owner.hasOwnedChat()).toBe(true)
    expect(owner.ownedTargets().map(targetKey)).toEqual(["group:100"])
  })

  it("通用实例在聊天无人持有时兜底认领", async () => {
    const owner = makeOwner(makeHome())
    expect(await owner.claim(group, "generic")).toBe(true)
    expect(owner.owns(group)).toBe(true)
  })

  it("通用实例遇到新鲜的接管意图就不认领", async () => {
    const home = makeHome()
    const dedicated = makeOwner(home)
    dedicated.declareIntent(group)
    expect(dedicated.hasFreshIntent(group)).toBe(true)

    const generic = makeOwner(home)
    expect(await generic.claim(group, "generic")).toBe(false)
    expect(generic.owns(group)).toBe(false)
  })

  it("过期的接管意图不再挡路", async () => {
    const home = makeHome()
    const dedicated = makeOwner(home)
    dedicated.declareIntent(group)
    // 把意图文件的时间戳调老：专用实例没能起来，通用实例可以兜底。
    const old = new Date(Date.now() - 10 * 60_000)
    utimesSync(path.join(home, "state", "chats", "group-100.intent"), old, old)

    const generic = makeOwner(home, { intentTtlMs: 1000 })
    expect(generic.hasFreshIntent(group)).toBe(false)
    expect(await generic.claim(group, "generic")).toBe(true)
  })

  it("意图文件里的进程已经退出时不再算新鲜意图", async () => {
    const home = makeHome()
    const owner = makeOwner(home)
    // 找一个确定不存在的 pid：专用实例已经崩了，意图文件却还留在磁盘上。
    let deadPid = 999_999
    for (;;) {
      try {
        process.kill(deadPid, 0)
      } catch {
        break
      }
      deadPid += 1
    }
    const intentFile = path.join(home, "state", "chats", "group-100.intent")
    owner.declareIntent(group)
    writeFileSync(intentFile, `${deadPid}\n${Date.now()}\n`, "utf8")
    expect(owner.hasFreshIntent(group)).toBe(false)
  })

  it("同一个聊天的并发认领共用一次尝试", async () => {
    const home = makeHome()
    const owner = makeOwner(home)
    // 专用实例启动时正在抢锁，这时到达的消息也会发起认领：
    // 两次认领必须共用同一次尝试，否则后一次会被自己的锁挡在门外。
    const first = owner.claim(group, "dedicated")
    const second = owner.claim(group, "dedicated")
    expect(await first).toBe(true)
    expect(await second).toBe(true)
    expect(owner.owns(group)).toBe(true)
  })

  it("兜底实例持有后，专用实例声明意图、兜底让路，专用实例最终认领", async () => {
    const home = makeHome()
    const generic = makeOwner(home)
    expect(await generic.claim(group, "generic")).toBe(true)

    const dedicated = makeOwner(home)
    // 锁还在兜底实例手上，专用实例先抢不到。
    dedicated.declareIntent(group)
    expect(await dedicated.claim(group, "dedicated")).toBe(false)

    // 兜底实例看到新鲜意图主动让路，专用实例下一轮就能拿到。
    expect(await generic.yieldToIntent(group)).toBe(true)
    expect(await dedicated.claim(group, "dedicated")).toBe(true)
    expect(dedicated.owns(group)).toBe(true)
    expect(generic.owns(group)).toBe(false)
  })

  it("条目在但锁已经丢了时会重新认领", async () => {
    const home = makeHome()
    const owner = makeOwner(home)
    expect(await owner.claim(group, "dedicated")).toBe(true)
    // 模拟锁目录被外部清掉：本地条目还在，但凭据已经没了。
    rmSync(path.join(home, "state", "chats", "group-100.lock"), { recursive: true, force: true })
    expect(await owner.claim(group, "dedicated")).toBe(true)
    expect(owner.owns(group)).toBe(true)
  })

  it("同一个聊天不会被两个实例同时持有", async () => {
    const home = makeHome()
    const first = makeOwner(home)
    const second = makeOwner(home)
    expect(await first.claim(group, "dedicated")).toBe(true)
    // 不抢占：第二个实例拿不到。
    expect(await second.claim(group, "dedicated")).toBe(false)
    expect(second.owns(group)).toBe(false)
    expect(first.owns(group)).toBe(true)
  })

  it("通用实例在专用实例声明接管时让出聊天", async () => {
    const home = makeHome()
    const generic = makeOwner(home)
    expect(await generic.claim(group, "generic")).toBe(true)

    const dedicated = makeOwner(home)
    dedicated.declareIntent(group)

    expect(await generic.yieldToIntent(group)).toBe(true)
    expect(generic.owns(group)).toBe(false)
    expect(generic.hasOwnedChat()).toBe(false)
    // 让出来之后专用实例就能接手。
    expect(await dedicated.claim(group, "dedicated")).toBe(true)
  })

  it("没有接管意图时不让出聊天", async () => {
    const owner = makeOwner(makeHome())
    expect(await owner.claim(group, "generic")).toBe(true)
    expect(await owner.yieldToIntent(group)).toBe(false)
    expect(owner.owns(group)).toBe(true)
  })

  it("让出聊天时先失效归属再交出在途状态，最后放锁", async () => {
    const home = makeHome()
    const lockPath = path.join(home, "state", "chats", "group-100.lock")
    let ownedDuringHandover = true
    let lockHeldDuringHandover = false
    const generic = makeOwner(home, {
      onLost: async () => {
        // 交出在途状态的时候归属已经失效：本地不会再往这个聊天投消息，
        // 同一批消息不会被投两遍。
        ownedDuringHandover = generic.owns(group)
        // 锁还没放：接手方这时候还拿不到这个聊天，状态不会漏掉。
        lockHeldDuringHandover = existsSync(lockPath)
      },
    })
    expect(await generic.claim(group, "generic")).toBe(true)

    const dedicated = makeOwner(home)
    dedicated.declareIntent(group)
    expect(await generic.yieldToIntent(group)).toBe(true)
    expect(ownedDuringHandover).toBe(false)
    expect(lockHeldDuringHandover).toBe(true)
    expect(generic.owns(group)).toBe(false)
    // 状态交完之后锁才放掉：接手方这时才能接手。
    expect(existsSync(lockPath)).toBe(false)
  })

  it("释放归属后锁目录被清掉", async () => {
    const home = makeHome()
    const owner = makeOwner(home)
    expect(await owner.claim(group, "dedicated")).toBe(true)
    const lockPath = path.join(home, "state", "chats", "group-100.lock")
    expect(existsSync(lockPath)).toBe(true)

    await owner.release(group)
    expect(owner.owns(group)).toBe(false)
    expect(existsSync(lockPath)).toBe(false)
    expect(existsSync(`${lockPath}.holder`)).toBe(false)
  })

  it("一次释放所有归属", async () => {
    const home = makeHome()
    const owner = makeOwner(home)
    expect(await owner.claim(group, "dedicated")).toBe(true)
    expect(await owner.claim(otherGroup, "dedicated")).toBe(true)
    expect(owner.ownedTargets()).toHaveLength(2)

    await owner.releaseAll()
    expect(owner.hasOwnedChat()).toBe(false)
    expect(owner.ownedTargets()).toEqual([])
    expect(existsSync(path.join(home, "state", "chats", "group-200.lock"))).toBe(false)
  })

  it("意图文件写出来后可以被清掉", async () => {
    const home = makeHome()
    const owner = makeOwner(home)
    const intentFile = path.join(home, "state", "chats", "group-100.intent")
    owner.declareIntent(group)
    expect(existsSync(intentFile)).toBe(true)
    expect(statSync(intentFile).size).toBeGreaterThan(0)

    owner.clearIntent(group)
    expect(existsSync(intentFile)).toBe(false)
    expect(owner.hasFreshIntent(group)).toBe(false)
  })

  it("意图文件写在聊天锁旁边", async () => {
    const home = makeHome()
    const owner = makeOwner(home)
    owner.declareIntent(group)
    const dir = path.join(home, "state", "chats")
    expect(existsSync(path.join(dir, "group-100.intent"))).toBe(true)
    // 意图不是锁：写意图不会动锁目录。
    writeFileSync(path.join(dir, "group-100.intent"), "1\n2\n", "utf8")
    expect(existsSync(path.join(dir, "group-100.lock"))).toBe(false)
  })
})
