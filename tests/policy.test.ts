import { describe, expect, it, vi } from "vitest"
import { mkdtemp, readFile, writeFile, utimes } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  allowedTools,
  defaultToolPolicy,
  globMatch,
  minRoleOf,
  parseToolPolicy,
  profileNameFor,
  RESTRICTED_PATTERNS,
  restrictedToolNames,
  roleSatisfies,
  ToolPolicy,
  toolPolicyExampleJson,
} from "../src/tools/policy"
import { QQ_TOOL_NAMES } from "../src/tools/names"
import type { Logger } from "../src/logger"

const logger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
}

describe("globMatch", () => {
  it("matches the whole name only", () => {
    expect(globMatch("qq_*", "qq_send_message")).toBe(true)
    expect(globMatch("qq_*", "xqq_send_message")).toBe(false)
    expect(globMatch("*", "anything")).toBe(true)
    expect(globMatch("read", "read_file")).toBe(false)
  })

  it("supports question marks and treats dots literally", () => {
    expect(globMatch("read?", "read1")).toBe(true)
    expect(globMatch("a.b", "axb")).toBe(false)
  })
})

describe("parseToolPolicy", () => {
  it("falls back to the built-in policy for garbage", () => {
    const warn = vi.fn()
    expect(parseToolPolicy("nope", warn)).toEqual(defaultToolPolicy())
    expect(warn).toHaveBeenCalled()
  })

  it("keeps built-in profiles next to user ones", () => {
    const warn = vi.fn()
    const file = parseToolPolicy(
      { profiles: { quiet: { allow: ["read"], deny: [] } }, defaultProfile: "quiet" },
      warn,
    )
    expect(file.defaultProfile).toBe("quiet")
    expect(file.profiles.quiet).toEqual({ allow: ["read"], deny: [] })
    expect(file.profiles.chat).toEqual(defaultToolPolicy().profiles.chat)
    expect(warn).not.toHaveBeenCalled()
  })

  it("rejects a default profile that does not exist", () => {
    const warn = vi.fn()
    const file = parseToolPolicy({ defaultProfile: "missing" }, warn)
    expect(file.defaultProfile).toBe("chat")
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("defaultProfile"))
  })

  it("drops non-string entries from allow and deny", () => {
    const warn = vi.fn()
    const file = parseToolPolicy(
      { profiles: { chat: { allow: ["read", 3, ""], deny: "nope" } } },
      warn,
    )
    expect(file.profiles.chat?.allow).toEqual(["read"])
    expect(file.profiles.chat?.deny).toEqual([])
    expect(warn).toHaveBeenCalled()
  })

  it("ignores the chats section that moved to chat overrides", () => {
    const warn = vi.fn()
    const file = parseToolPolicy({ chats: { "group:1": "readonly" } }, warn)
    expect(file).toEqual(defaultToolPolicy())
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("chat-overrides.json"))
  })

  it("ignores profile names taken from the prototype", () => {
    const warn = vi.fn()
    // JSON.parse 会把 __proto__ 变成自有属性，正好复现「配置档名是原型属性名」这条路。
    const raw = JSON.parse(
      '{"profiles":{"__proto__":{"allow":["read"],"deny":[]},"constructor":{"allow":["read"]}}}',
    )
    const file = parseToolPolicy(raw, warn)
    expect(Object.hasOwn(file.profiles, "__proto__")).toBe(false)
    expect(Object.hasOwn(file.profiles, "constructor")).toBe(false)
    expect(warn).toHaveBeenCalled()
    // 名字取不到时退回默认档，而不是取到 Object.prototype 上的东西。
    expect(profileNameFor(file, "member", "group:1")).toBe("chat")
  })
})

describe("defaultToolPolicy", () => {
  it("keeps only web search, web fetch and qq tools for members", () => {
    const chat = defaultToolPolicy().profiles.chat
    expect(chat).toBeDefined()
    const names = [
      "websearch",
      "webfetch",
      "qq_send_message",
      "shell",
      "write",
      "edit",
      "read",
      "subagent",
      "task",
    ]
    expect(allowedTools(chat!, names).sort()).toEqual(["qq_send_message", "webfetch", "websearch"])
  })

  it("gives proactive turns the same low privilege as members", () => {
    const proactive = defaultToolPolicy().profiles.proactive
    expect(proactive).toBeDefined()
    expect(allowedTools(proactive!, ["shell", "write", "qq_send_message"]).sort()).toEqual([
      "qq_send_message",
    ])
  })

  it("keeps diary tools away from members and proactive turns", () => {
    const names = [
      "qq_diary_write",
      "qq_diary_read",
      "qq_diary_list",
      "qq_send_file",
      "qq_send_message",
    ]
    const file = defaultToolPolicy()
    for (const profile of ["chat", "readonly", "proactive"] as const) {
      const allowed = allowedTools(file.profiles[profile]!, names)
      expect(allowed, `${profile} 档不该拿到日记与文件工具`).toEqual(["qq_send_message"])
    }
  })

  it("lets owner and admin use the diary tools", () => {
    const admin = defaultToolPolicy().profiles.admin
    expect(admin).toBeDefined()
    expect(
      allowedTools(admin!, [
        "qq_diary_write",
        "qq_diary_read",
        "qq_diary_list",
        "qq_send_file",
      ]).sort(),
    ).toEqual(["qq_diary_list", "qq_diary_read", "qq_diary_write", "qq_send_file"])
  })

  it("keeps the file locator away from members and proactive turns", () => {
    const names = ["qq_download_file", "qq_send_message"]
    const file = defaultToolPolicy()
    for (const profile of ["chat", "readonly", "proactive"] as const) {
      expect(
        allowedTools(file.profiles[profile]!, names),
        `${profile} 档不该拿到取文件工具`,
      ).toEqual(["qq_send_message"])
    }
    expect(allowedTools(file.profiles.admin!, names).sort()).toEqual([
      "qq_download_file",
      "qq_send_message",
    ])
  })
})

describe("profileNameFor", () => {
  const file = parseToolPolicy(
    {
      defaultProfile: "chat",
      profiles: { chat: { allow: ["*"], deny: [] }, readonly: { allow: ["read"], deny: [] } },
    },
    () => {},
  )

  it("gives owner and admin the admin profile", () => {
    expect(profileNameFor(file, "owner", undefined)).toBe("admin")
    expect(profileNameFor(file, "admin", undefined)).toBe("admin")
  })

  it("uses the profile the chat points at", () => {
    expect(profileNameFor(file, "member", "readonly")).toBe("readonly")
    expect(profileNameFor(file, "member", undefined)).toBe("chat")
  })

  it("never gives proactive turns the admin or the chat profile", () => {
    // 内置默认值里有 proactive 档：主动说话固定用它，而不是聊天指定的 readonly。
    expect(profileNameFor(file, "proactive", "readonly")).toBe("proactive")
    expect(profileNameFor(file, "proactive", undefined)).toBe("proactive")
    const withProactive = parseToolPolicy(
      {
        profiles: {
          chat: { allow: ["*"], deny: [] },
          proactive: { allow: ["qq_*"], deny: [] },
        },
      },
      () => {},
    )
    expect(profileNameFor(withProactive, "proactive", "readonly")).toBe("proactive")
  })

  it("falls back when the chat points at an unknown profile", () => {
    expect(profileNameFor(file, "member", "nope")).toBe("chat")
  })
})

describe("allowedTools", () => {
  it("lets deny win over allow", () => {
    const profile = { allow: ["*"], deny: ["webfetch", "qq_send_*"] }
    expect(allowedTools(profile, ["bash", "webfetch", "qq_send_message", "read"])).toEqual([
      "bash",
      "read",
    ])
  })

  it("supports prefix wildcards", () => {
    const profile = { allow: ["qq_*"], deny: [] }
    expect(allowedTools(profile, ["qq_send_message", "bash"])).toEqual(["qq_send_message"])
  })
})

describe("ToolPolicy", () => {
  it("loads a file and switches profiles by chat", async () => {
    const dir = await mkdtemp(join(tmpdir(), "qq-policy-"))
    const path = join(dir, "tool-profiles.json")
    await writeFile(
      path,
      JSON.stringify({
        profiles: { readonly: { allow: ["read", "qq_send_message"], deny: [] } },
      }),
      "utf8",
    )
    const policy = new ToolPolicy(path, logger)
    const names = ["read", "bash", "qq_send_message"]
    expect([...(await policy.allow("member", "readonly", names))].sort()).toEqual([
      "qq_send_message",
      "read",
    ])
    expect((await policy.allow("owner", "readonly", names)).size).toBe(3)
    expect(await policy.profileOf("member", "readonly")).toBe("readonly")
  })

  it("keeps owner-only diary tools away from admins", async () => {
    const policy = new ToolPolicy(join(tmpdir(), "qq-policy-missing", "none.json"), logger)
    const names = ["qq_diary_write", "qq_diary_read", "qq_diary_list", "qq_send_message"]
    // admin 档位本身允许日记工具，但角色不是 owner，运行时必须再收一次。
    expect([...(await policy.allow("admin", undefined, names))].sort()).toEqual(["qq_send_message"])
    expect([...(await policy.allow("owner", undefined, names))].sort()).toEqual([...names].sort())
  })

  it("keeps the profile write tool for the owner only", async () => {
    const policy = new ToolPolicy(join(tmpdir(), "qq-policy-missing", "none.json"), logger)
    const names = ["qq_user_profile", "qq_user_profile_write", "qq_send_message"]
    // 读画像人人都能用；写画像只对主人开放，管理员也不行。
    expect([...(await policy.allow("member", undefined, names))].sort()).toEqual([
      "qq_send_message",
      "qq_user_profile",
    ])
    expect([...(await policy.allow("admin", undefined, names))].sort()).toEqual([
      "qq_send_message",
      "qq_user_profile",
    ])
    expect([...(await policy.allow("owner", undefined, names))].sort()).toEqual([...names].sort())
  })

  it("keeps the file locator away from members even with a wide profile", async () => {
    const dir = await mkdtemp(join(tmpdir(), "qq-policy-"))
    const path = join(dir, "tool-profiles.json")
    await writeFile(
      path,
      JSON.stringify({ profiles: { chat: { allow: ["*"], deny: [] } } }),
      "utf8",
    )
    const policy = new ToolPolicy(path, logger)
    const names = ["qq_download_file", "qq_send_message"]
    // 配置档放开也要按角色再收一次：普通成员拿不到取文件工具。
    expect([...(await policy.allow("member", undefined, names))]).toEqual(["qq_send_message"])
    expect([...(await policy.allow("admin", undefined, names))].sort()).toEqual([
      "qq_download_file",
      "qq_send_message",
    ])
  })

  it("misses a file by using the built-in policy", async () => {
    const policy = new ToolPolicy(join(tmpdir(), "qq-policy-missing", "none.json"), logger)
    expect(await policy.current()).toEqual(defaultToolPolicy())
  })

  it("warns once when the chat points at a profile that does not exist", async () => {
    const dir = await mkdtemp(join(tmpdir(), "qq-policy-"))
    const path = join(dir, "tool-profiles.json")
    await writeFile(
      path,
      JSON.stringify({ profiles: { readonly: { allow: ["read"], deny: [] } } }),
      "utf8",
    )
    const warnings: string[] = []
    const policy = new ToolPolicy(path, {
      debug: () => {},
      info: () => {},
      warn: (message: string) => warnings.push(message),
      error: () => {},
    })
    // 档名写错会静默放宽工具面：必须出声。
    expect(await policy.profileOf("member", "nope")).toBe("chat")
    expect(warnings.join("\n")).toContain("配置档 nope 不存在")
    // 同一个档名只说一次，别把日志刷满。
    const before = warnings.length
    await policy.profileOf("member", "nope")
    expect(warnings.length).toBe(before)
  })

  it("keeps the previous policy when the new file is half written", async () => {
    const dir = await mkdtemp(join(tmpdir(), "qq-policy-"))
    const path = join(dir, "tool-profiles.json")
    await writeFile(path, JSON.stringify({ defaultProfile: "readonly" }), "utf8")
    const policy = new ToolPolicy(path, logger)
    expect((await policy.current()).defaultProfile).toBe("readonly")

    await writeFile(path, "{ broken", "utf8")
    // mtime 精度不足时手动推后，确保触发重新读取。
    const later = new Date(Date.now() + 5_000)
    await utimes(path, later, later)

    expect((await policy.current()).defaultProfile).toBe("readonly")
  })

  it("reloads after the file changes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "qq-policy-"))
    const path = join(dir, "tool-profiles.json")
    await writeFile(path, JSON.stringify({ defaultProfile: "chat" }), "utf8")
    const policy = new ToolPolicy(path, logger)
    expect((await policy.current()).defaultProfile).toBe("chat")

    await writeFile(path, JSON.stringify({ defaultProfile: "readonly" }), "utf8")
    const later = new Date(Date.now() + 5_000)
    await utimes(path, later, later)

    expect((await policy.current()).defaultProfile).toBe("readonly")
  })
})

describe("受限工具表", () => {
  it("受限期最低角色与预期一致", () => {
    expect(minRoleOf("qq_diary_write")).toBe("owner")
    expect(minRoleOf("qq_diary_read")).toBe("owner")
    expect(minRoleOf("qq_diary_list")).toBe("owner")
    expect(minRoleOf("qq_user_profile_write")).toBe("owner")
    expect(minRoleOf("qq_collect_sticker")).toBe("admin")
    expect(minRoleOf("qq_download_file")).toBe("admin")
    expect(minRoleOf("qq_send_file")).toBe("admin")
    expect(minRoleOf("qq_send_message")).toBeUndefined()
    expect(minRoleOf("qq_user_profile")).toBeUndefined()
  })

  it("角色高低按 owner > admin > member > proactive", () => {
    expect(roleSatisfies("owner", "admin")).toBe(true)
    expect(roleSatisfies("admin", "admin")).toBe(true)
    expect(roleSatisfies("member", "admin")).toBe(false)
    expect(roleSatisfies("proactive", "member")).toBe(false)
  })

  it("受限模式命中真实存在的工具", () => {
    // 模式写错（工具改名、拼错字母）不会报错，只会静默失效。
    expect(restrictedToolNames()).toEqual([
      "qq_send_file",
      "qq_collect_sticker",
      "qq_download_file",
      "qq_diary_write",
      "qq_diary_read",
      "qq_diary_list",
      "qq_user_profile_write",
    ])
  })

  it("每个受限模式都命中了至少一个工具", () => {
    for (const pattern of RESTRICTED_PATTERNS) {
      expect(
        QQ_TOOL_NAMES.some((name) => globMatch(pattern, name)),
        `受限模式 ${pattern} 没有命中任何工具`,
      ).toBe(true)
    }
  })

  it("成员拿不到受限工具，管理员拿得到日记之外的那些", () => {
    const file = defaultToolPolicy()
    expect(allowedTools(file.profiles.chat!, QQ_TOOL_NAMES)).not.toContain("qq_send_file")
    expect(allowedTools(file.profiles.admin!, ["qq_send_file", "qq_download_file"])).toEqual([
      "qq_send_file",
      "qq_download_file",
    ])
  })
})

describe("随包分发的示例文件", () => {
  it("内容与内置默认值一致", async () => {
    const shipped = await readFile(
      new URL("../tool-profiles.example.json", import.meta.url),
      "utf8",
    )
    // 比内容而不是比文本：示例文件由 prettier 排版，缩进与换行不算差异。
    expect(JSON.parse(shipped)).toEqual(JSON.parse(toolPolicyExampleJson()))
  })
})
