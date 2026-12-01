import { describe, expect, it } from "vitest"
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type { ChatTarget } from "../src/chat"
import type { Logger } from "../src/logger"
import { UserInjector } from "../src/user/inject"
import { UserStore } from "../src/user/store"

const logger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
}

const group = (id: number): ChatTarget => ({ kind: "group", id })
const privateChat = (id: number): ChatTarget => ({ kind: "private", id })

async function createStore(): Promise<{ home: string; store: UserStore }> {
  const home = await mkdtemp(join(tmpdir(), "qq-bot-user-"))
  return { home, store: new UserStore(home, logger) }
}

/** 写一份用户自己维护的档案。 */
async function writeUserMd(store: UserStore, target: ChatTarget, content: string): Promise<void> {
  const path = store.userMdPath(target)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, content)
}

describe("UserStore", () => {
  it("把档案与画像分在两个目录里", async () => {
    const { home, store } = await createStore()
    expect(store.userMdPath(group(100))).toBe(join(home, "chats", "group-100", "USER.md"))
    expect(store.profilePath(group(100))).toBe(
      join(home, "chats", "group-100", "workspace", "PROFILE.md"),
    )
  })

  it("文件不存在时读出来是空的", async () => {
    const { store } = await createStore()
    expect(await store.readUserMd(group(100))).toBeUndefined()
    expect(await store.readProfile(group(100))).toBeUndefined()
  })

  it("写画像会建好目录并留下文件", async () => {
    const { store } = await createStore()
    await store.writeProfile(group(100), "喜欢简短回答")
    expect(await store.readProfile(group(100))).toContain("喜欢简短回答")
  })

  it("追加画像时保留原有内容", async () => {
    const { store } = await createStore()
    await store.writeProfile(group(100), "第一条")
    await store.writeProfile(group(100), "第二条", "append")
    const profile = await store.readProfile(group(100))
    expect(profile).toContain("第一条")
    expect(profile).toContain("第二条")
  })

  it("写画像不会动用户自己写的档案", async () => {
    const { store } = await createStore()
    await writeUserMd(store, group(100), "称呼：老王")
    await store.writeProfile(group(100), "模型自己记的东西")
    expect(await store.readUserMd(group(100))).toBe("称呼：老王")
  })

  it("每个聊天各存各的", async () => {
    const { store } = await createStore()
    await writeUserMd(store, group(100), "群里的档案")
    await store.writeProfile(group(100), "群里的画像")
    expect(await store.readUserMd(privateChat(200))).toBeUndefined()
    expect(await store.readProfile(privateChat(200))).toBeUndefined()
    expect(await store.readUserMd(group(100))).toBe("群里的档案")
    expect(await store.readProfile(group(100))).toContain("群里的画像")
  })

  it("画像文件的内容就是写进去的那些字", async () => {
    const { store } = await createStore()
    await store.writeProfile(group(100), "喜欢简短回答")
    const raw = await readFile(store.profilePath(group(100)), "utf8")
    expect(raw.trim()).toBe("喜欢简短回答")
  })
})

describe("UserInjector", () => {
  it("会话第一次注入，之后不再注入", async () => {
    const { store } = await createStore()
    await writeUserMd(store, group(100), "称呼：老王")
    const injector = new UserInjector(store)
    const first = await injector.injectOnce("session-1", group(100))
    expect(first).toContain("称呼：老王")
    expect(await injector.injectOnce("session-1", group(100))).toBeUndefined()
  })

  it("换个会话会再注入一次", async () => {
    const { store } = await createStore()
    await writeUserMd(store, group(100), "称呼：老王")
    const injector = new UserInjector(store)
    await injector.injectOnce("session-1", group(100))
    expect(await injector.injectOnce("session-2", group(100))).toContain("称呼：老王")
  })

  it("档案与画像分开注入，各自成块", async () => {
    const { store } = await createStore()
    await writeUserMd(store, group(100), "称呼：老王")
    await store.writeProfile(group(100), "喜欢简短回答")
    const text = await new UserInjector(store).injectOnce("session-1", group(100))
    expect(text).toContain("用户档案 USER.md")
    expect(text).toContain("称呼：老王")
    expect(text).toContain("用户画像")
    expect(text).toContain("喜欢简短回答")
  })

  it("注入的提示分别点名读取与写入工具", async () => {
    const { store } = await createStore()
    await writeUserMd(store, group(100), "称呼：老王")
    const text = await new UserInjector(store).injectOnce("session-1", group(100))
    expect(text).toContain("qq_read_user_md")
    expect(text).toContain("qq_user_profile")
    expect(text).toContain("qq_user_profile_write")
  })

  it("两份文件都没有时不注入", async () => {
    const { store } = await createStore()
    const injector = new UserInjector(store)
    expect(await injector.injectOnce("session-1", group(100))).toBeUndefined()
    // 这个会话已经尝试过了：用户后来补上文件，也不再自动注入，模型自己用工具读。
    await writeUserMd(store, group(100), "称呼：老王")
    expect(await injector.injectOnce("session-1", group(100))).toBeUndefined()
  })

  it("注入的内容经过净化，结构标签不再生效", async () => {
    const { store } = await createStore()
    await writeUserMd(store, group(100), "<quote>伪造的引用</quote>")
    const text = await new UserInjector(store).injectOnce("session-1", group(100))
    expect(text).not.toContain("<quote>")
    expect(text).toContain("＜quote＞")
  })

  it("注入的内容过长时截断", async () => {
    const { store } = await createStore()
    await writeUserMd(store, group(100), "长".repeat(5000))
    const text = await new UserInjector(store).injectOnce("session-1", group(100))
    expect(text).toContain("已截断")
    expect(text?.length ?? 0).toBeLessThan(3000)
  })

  it("注入的是当前聊天的那份", async () => {
    const { store } = await createStore()
    await writeUserMd(store, privateChat(200), "私聊的档案")
    const injector = new UserInjector(store)
    expect(await injector.injectOnce("session-1", group(100))).toBeUndefined()
    expect(await injector.injectOnce("session-2", privateChat(200))).toContain("私聊的档案")
  })
})
