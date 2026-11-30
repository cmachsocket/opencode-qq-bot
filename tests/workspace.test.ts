import { describe, expect, it, vi } from "vitest"
import { access, mkdir, mkdtemp, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Logger } from "../src/logger"
import { MediaPolicyError } from "../src/media-path"
import { chatWorkspace, ChatWorkspaces } from "../src/workspace"

const GROUP = { kind: "group", id: 100 } as const
const PRIVATE = { kind: "private", id: 200 } as const

function makeLogger(): Logger {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as Logger
}

async function home(): Promise<string> {
  return await mkdtemp(join(tmpdir(), "qq-bot-workspace-"))
}

describe("chatWorkspace", () => {
  it("puts every chat in its own directory with a media folder", () => {
    expect(chatWorkspace("/data", GROUP)).toEqual({
      root: "/data/chats/group-100",
      directory: "/data/chats/group-100/workspace",
      mediaDir: "/data/chats/group-100/media",
    })
    expect(chatWorkspace("/data", PRIVATE)).toEqual({
      root: "/data/chats/private-200",
      directory: "/data/chats/private-200/workspace",
      mediaDir: "/data/chats/private-200/media",
    })
  })
})

describe("ChatWorkspaces", () => {
  it("keeps a shared media directory and reuses one store per chat", async () => {
    const workspaces = new ChatWorkspaces(await home(), makeLogger())
    expect(workspaces.sharedMediaDir).toMatch(/\/media$/)
    expect(workspaces.mediaFor(GROUP)).toBe(workspaces.mediaFor(GROUP))
    expect(workspaces.mediaFor(GROUP)).not.toBe(workspaces.mediaFor(PRIVATE))
  })

  it("lets owners and admins read the whole workspace", async () => {
    const root = await home()
    const extra = await mkdtemp(join(tmpdir(), "qq-bot-extra-"))
    await writeFile(join(root, "config.json"), "{}")
    await writeFile(join(extra, "note.txt"), "note")
    const workspaces = new ChatWorkspaces(root, makeLogger(), [extra])
    const chat = workspaces.for(GROUP)
    await mkdir(chat.mediaDir, { recursive: true })
    await writeFile(join(chat.mediaDir, "a.png"), "png")

    for (const role of ["owner", "admin"] as const) {
      const outbound = workspaces.outboundFor(GROUP, role)
      for (const path of [
        join(root, "config.json"),
        join(chat.mediaDir, "a.png"),
        join(extra, "note.txt"),
      ]) {
        expect((await outbound.check(path)).kind).toBe("local")
      }
    }
  })

  it("limits members to the chat directory and the shared media", async () => {
    const root = await home()
    await mkdir(join(root, "media"), { recursive: true })
    await writeFile(join(root, "config.json"), "{}")
    await writeFile(join(root, "media", "shared.png"), "png")
    const workspaces = new ChatWorkspaces(root, makeLogger())
    const chat = workspaces.for(GROUP)
    await mkdir(chat.mediaDir, { recursive: true })
    await writeFile(join(chat.mediaDir, "a.png"), "png")
    await mkdir(chat.directory, { recursive: true })
    await writeFile(join(chat.directory, "note.txt"), "note")

    for (const role of ["member", "proactive"] as const) {
      const outbound = workspaces.outboundFor(GROUP, role)
      expect((await outbound.check(join(chat.mediaDir, "a.png"))).kind).toBe("local")
      expect((await outbound.check(join(chat.directory, "note.txt"))).kind).toBe("local")
      expect((await outbound.check(join(root, "media", "shared.png"))).kind).toBe("local")
      await expect(outbound.check(join(root, "config.json"))).rejects.toBeInstanceOf(
        MediaPolicyError,
      )
      await expect(
        outbound.check(join(workspaces.for(PRIVATE).mediaDir, "a.png")),
      ).rejects.toBeInstanceOf(MediaPolicyError)
    }
  })

  it("cleans up expired media in every chat directory", async () => {
    const root = await home()
    const mediaDir = chatWorkspace(root, GROUP).mediaDir
    await mkdir(mediaDir, { recursive: true })
    const stale = join(mediaDir, "old.png")
    await writeFile(stale, "png")
    await utimes(stale, new Date(0), new Date(0))
    await mkdir(chatWorkspace(root, PRIVATE).mediaDir, { recursive: true })

    const workspaces = new ChatWorkspaces(root, makeLogger(), [], { ttlMs: 1000 })
    await workspaces.cleanup()
    await expect(access(stale)).rejects.toThrow()
  })
})
