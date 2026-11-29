import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  findSoulsDirectory,
  resolveSoulPath,
  seedSouls,
  SoulLibrary,
  SoulStore,
  soulsDirectory,
  type SoulOptions,
} from "../src/session/soul"
import type { Logger } from "../src/logger"

const logger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
}

const temporaries: string[] = []

async function makeDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), `${prefix}-`))
  temporaries.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(temporaries.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function waitFor(check: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error("等待超时")
}

function options(overrides: Partial<SoulOptions> = {}): SoulOptions {
  return { home: "/nonexistent", moduleDir: "/nonexistent", ...overrides }
}

describe("findSoulsDirectory", () => {
  it("向上查找 souls 目录", async () => {
    const root = await makeDir("soul-find")
    await mkdir(join(root, "souls"))
    await mkdir(join(root, "src", "session"), { recursive: true })

    expect(findSoulsDirectory(join(root, "src", "session"))).toBe(join(root, "souls"))
  })

  it("找不到时返回 undefined", () => {
    expect(findSoulsDirectory("/")).toBeUndefined()
  })
})

describe("seedSouls", () => {
  it("把随包分发的角色设定复制到工作目录", async () => {
    const pkg = await makeDir("soul-seed-pkg")
    const home = await makeDir("soul-seed-home")
    await mkdir(join(pkg, "souls"))
    await writeFile(join(pkg, "souls", "default.txt"), "默认设定", "utf-8")

    await seedSouls({ home, moduleDir: join(pkg, "src", "session") }, logger)

    expect(await readFile(join(home, "souls", "default.txt"), "utf-8")).toBe("默认设定")
  })

  it("不覆盖工作目录里已有的设定", async () => {
    const pkg = await makeDir("soul-seed-keep-pkg")
    const home = await makeDir("soul-seed-keep-home")
    await mkdir(join(pkg, "souls"))
    await writeFile(join(pkg, "souls", "default.txt"), "包内版本", "utf-8")
    await mkdir(join(home, "souls"))
    await writeFile(join(home, "souls", "default.txt"), "用户改过的版本", "utf-8")

    await seedSouls({ home, moduleDir: pkg }, logger)

    expect(await readFile(join(home, "souls", "default.txt"), "utf-8")).toBe("用户改过的版本")
  })

  it("没有随包设定时也建好目录，供监听器盯住", async () => {
    const home = await makeDir("soul-seed-empty")

    await seedSouls({ home, moduleDir: "/nonexistent" }, logger)

    await expect(readFile(join(soulsDirectory(home), "default.txt"), "utf-8")).rejects.toThrow()
  })
})

describe("resolveSoulPath", () => {
  it("显式路径优先，相对路径按工作目录解析", async () => {
    const home = await makeDir("soul-explicit")
    const file = join(home, "custom.txt")
    await writeFile(file, "设定", "utf-8")

    expect(resolveSoulPath(options({ soulPath: "custom.txt", home }))).toBe(file)
    expect(resolveSoulPath(options({ soulPath: file }))).toBe(file)
  })

  it("显式路径指向目录时取目录下的 soulName", async () => {
    const root = await makeDir("soul-dir")
    await writeFile(join(root, "other.txt"), "设定", "utf-8")

    expect(resolveSoulPath(options({ soulPath: root, soulName: "other.txt" }))).toBe(
      join(root, "other.txt"),
    )
  })

  it("未配置 soulPath 时取工作目录 souls 下的 soulName", async () => {
    const home = await makeDir("soul-default")

    expect(resolveSoulPath(options({ home }))).toBe(join(home, "souls", "default.txt"))
    expect(resolveSoulPath(options({ home, soulName: "白羽桃.txt" }))).toBe(
      join(home, "souls", "白羽桃.txt"),
    )
  })

  it("文件不存在时给出预期路径，便于稍后补齐", async () => {
    const home = await makeDir("soul-expected")

    expect(resolveSoulPath(options({ home, soulName: "later.txt" }))).toBe(
      join(home, "souls", "later.txt"),
    )
  })
})

describe("SoulStore", () => {
  it("读取角色设定并组装提示词", async () => {
    const root = await makeDir("soul-store")
    const file = join(root, "soul.txt")
    await writeFile(file, "你是白羽桃", "utf-8")

    const store = new SoulStore(options({ soulPath: file, home: root }), logger)
    await store.load()

    expect(store.path).toBe(file)
    expect(store.text).toBe("你是白羽桃")
    expect(store.prompt).toContain("你是白羽桃")
    expect(store.prompt).toContain("qq_send_message")
    store.dispose()
  })

  it("文件改动后提示词热更新", async () => {
    const root = await makeDir("soul-reload")
    const file = join(root, "soul.txt")
    await writeFile(file, "第一版", "utf-8")

    const store = new SoulStore(options({ soulPath: file, home: root }), logger)
    await store.load()
    expect(store.prompt).toContain("第一版")

    await writeFile(file, "第二版", "utf-8")
    await waitFor(() => store.text === "第二版")
    expect(store.prompt).toContain("第二版")
    store.dispose()
  })

  it("文件稍后出现时也能加载", async () => {
    const home = await makeDir("soul-late")
    await mkdir(soulsDirectory(home))

    const store = new SoulStore(options({ home, soulName: "later.txt" }), logger)
    await store.load()
    expect(store.text).toBe("")

    await writeFile(join(soulsDirectory(home), "later.txt"), "迟到的设定", "utf-8")
    await waitFor(() => store.text === "迟到的设定")
    store.dispose()
  })

  it("找不到角色设定时给出空提示词", async () => {
    const store = new SoulStore(options({ soulPath: "/nonexistent/soul.txt" }), logger)
    await store.load()

    expect(store.text).toBe("")
    expect(store.prompt).toContain("qq_send_message")
    store.dispose()
  })
})

describe("角色设定的边界", () => {
  it("允许目录之外的文件拒绝加载", async () => {
    const home = await makeDir("soul-guard-home")
    const outside = await makeDir("soul-guard-outside")
    const file = join(outside, "soul.txt")
    await writeFile(file, "越界的内容", "utf-8")

    const store = new SoulStore(options({ soulPath: file, home }), logger)
    await store.load()

    expect(store.text).toBe("")
    expect(store.prompt).not.toContain("越界的内容")
    store.dispose()
  })

  it("声明了允许目录后就能加载", async () => {
    const home = await makeDir("soul-guard-allowed-home")
    const outside = await makeDir("soul-guard-allowed-dir")
    const file = join(outside, "soul.txt")
    await writeFile(file, "声明过的内容", "utf-8")

    const store = new SoulStore(options({ soulPath: file, home, allowedPaths: [outside] }), logger)
    await store.load()

    expect(store.text).toContain("声明过的内容")
    store.dispose()
  })

  it("含私钥的角色设定整份拒绝加载", async () => {
    const root = await makeDir("soul-guard-key")
    const file = join(root, "soul.txt")
    await writeFile(
      file,
      "你好\n-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----\n",
      "utf-8",
    )

    const store = new SoulStore(options({ soulPath: file, home: root }), logger)
    await store.load()

    expect(store.text).toBe("")
    expect(store.prompt).not.toContain("PRIVATE KEY")
    store.dispose()
  })

  it("内容被拒后改好文件能自动恢复", async () => {
    const root = await makeDir("soul-guard-recover")
    const file = join(root, "soul.txt")
    await writeFile(
      file,
      "你好\n-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----\n",
      "utf-8",
    )

    const store = new SoulStore(options({ soulPath: file, home: root }), logger)
    await store.load()
    expect(store.text).toBe("")

    // 改好文件之后不用重载插件：监听器会把新内容读回来。
    await writeFile(file, "改好了", "utf-8")
    await waitFor(() => store.text === "改好了")
    store.dispose()
  })

  it("越界的路径留着，改好之后能重试", async () => {
    const home = await makeDir("soul-guard-outside-home")
    const outside = await makeDir("soul-guard-outside")
    const file = join(outside, "soul.txt")
    await writeFile(file, "越界的内容", "utf-8")

    const store = new SoulStore(options({ soulPath: file, home }), logger)
    await store.load()

    expect(store.text).toBe("")
    // 路径留着：reload() 才有东西可重试。
    expect(store.path).toBe(file)
    store.dispose()
  })

  it("已知凭证明文被替换成占位符", async () => {
    const root = await makeDir("soul-guard-secret")
    const file = join(root, "soul.txt")
    await writeFile(file, "令牌是 panel-secret-token-123456", "utf-8")

    const store = new SoulStore(
      options({ soulPath: file, home: root, secrets: ["panel-secret-token-123456"] }),
      logger,
    )
    await store.load()

    expect(store.text).toContain("[REDACTED]")
    expect(store.text).not.toContain("panel-secret-token-123456")
    store.dispose()
  })

  it("超过大小上限的文件拒绝加载", async () => {
    const root = await makeDir("soul-guard-size")
    const file = join(root, "soul.txt")
    await writeFile(file, "字".repeat(70 * 1024), "utf-8")

    const store = new SoulStore(options({ soulPath: file, home: root }), logger)
    await store.load()

    expect(store.text).toBe("")
    store.dispose()
  })
})

describe("SoulLibrary", () => {
  it("默认档与指定路径各自生效", async () => {
    const root = await makeDir("soul-library")
    const custom = join(root, "custom.txt")
    await writeFile(custom, "你是审阅者", "utf-8")

    const library = new SoulLibrary(options({ soulPath: custom, home: root }), logger)
    const fallback = await library.loadDefault()
    expect(fallback.text).toBe("你是审阅者")

    const other = join(root, "other.txt")
    await writeFile(other, "你是作者", "utf-8")
    const store = await library.at(other)
    expect(store.text).toBe("你是作者")
    expect(store.prompt).toContain("你是作者")

    library.dispose()
  })

  it("路径为空时用默认档，同一路径只加载一次", async () => {
    const root = await makeDir("soul-library-cache")
    const custom = join(root, "custom.txt")
    await writeFile(custom, "默认设定", "utf-8")

    const library = new SoulLibrary(options({ soulPath: custom, home: root }), logger)
    const first = await library.at(undefined)
    const second = await library.at(custom)
    expect(second).toBe(first)
    expect(first.text).toBe("默认设定")

    library.dispose()
  })

  it("相对路径按工作目录解析", async () => {
    const home = await makeDir("soul-library-relative")
    await mkdir(soulsDirectory(home))
    await writeFile(join(soulsDirectory(home), "rel.txt"), "相对设定", "utf-8")

    const library = new SoulLibrary(options({ home }), logger)
    const store = await library.at(join("souls", "rel.txt"))
    expect(store.path).toBe(join(soulsDirectory(home), "rel.txt"))
    expect(store.text).toBe("相对设定")

    library.dispose()
  })

  it("只写名字时取工作目录 souls/ 下的文件", async () => {
    const home = await makeDir("soul-library-name")
    await mkdir(soulsDirectory(home))
    await writeFile(join(soulsDirectory(home), "named.txt"), "按名字取的设定", "utf-8")

    const library = new SoulLibrary(options({ home }), logger)
    const store = await library.at(undefined, "named.txt")
    expect(store.path).toBe(join(soulsDirectory(home), "named.txt"))
    expect(store.text).toBe("按名字取的设定")

    library.dispose()
  })

  it("角色设定正文不带 QQ 守则，守则只在 prompt 里", async () => {
    const home = await makeDir("soul-persona")
    await mkdir(soulsDirectory(home))
    await writeFile(join(soulsDirectory(home), "default.txt"), "你是白羽桃", "utf-8")

    const library = new SoulLibrary(options({ home }), logger)
    const store = await library.at(undefined)
    expect(store.text).toBe("你是白羽桃")
    expect(store.text).not.toContain("qq_send_message")
    expect(store.prompt).toContain("qq_send_message")

    library.dispose()
  })

  it("文件不存在时给出空提示词", async () => {
    const library = new SoulLibrary(options({ soulPath: "/nonexistent/soul.txt" }), logger)
    const store = await library.at("/nonexistent/soul.txt")
    expect(store.text).toBe("")
    expect(store.prompt).toContain("qq_send_message")

    library.dispose()
  })

  it("缓存超过上限时淘汰最早的那份，默认档留着", async () => {
    const root = await makeDir("soul-library-evict")
    await mkdir(soulsDirectory(root))
    const defaultPath = join(soulsDirectory(root), "default.txt")
    await writeFile(defaultPath, "默认设定", "utf-8")

    const library = new SoulLibrary(options({ home: root }), logger)
    const fallback = await library.loadDefault()
    expect(await library.at(defaultPath)).toBe(fallback)

    const first = join(root, "soul-0.txt")
    await writeFile(first, "第一份", "utf-8")
    const oldest = await library.at(first)

    // 超过上限（32 份）之后继续加载：最早的那份要被淘汰。
    for (let index = 1; index < 40; index += 1) {
      const file = join(root, `soul-${index}.txt`)
      await writeFile(file, `第 ${index} 份`, "utf-8")
      await library.at(file)
    }

    expect(await library.at(first)).not.toBe(oldest)
    // 默认档排在最前面，但不能被淘汰掉。
    expect(await library.at(defaultPath)).toBe(fallback)

    library.dispose()
  })
})
