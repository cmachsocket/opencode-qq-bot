import { existsSync, readdirSync, readFileSync } from "node:fs"
import { basename } from "node:path"
import { describe, expect, it } from "vitest"
import { CONFIG_FIELDS } from "../src/config/fields"
import { defaultHome } from "../src/home"

const read = (name: string): string => readFileSync(new URL(`../${name}`, import.meta.url), "utf8")

const configuration = read("docs/guide/configuration.md")
const readme = read("README.md")
const panel = read("docs/guide/panel.md")
const changelog = read("CHANGELOG.md")
const example = JSON.parse(read("opencode.example.json")) as {
  plugins: Array<{ options: Record<string, unknown> }>
}

/** 已经移除的环境变量名：文档里不该再出现。 */
const REMOVED_ENV = [
  "NAPCAT_WS_URL",
  "NAPCAT_WS_TOKEN",
  "QQ_ALLOW_GROUPS",
  "QQ_ALLOW_USERS",
  "QQ_DENY_GROUPS",
  "QQ_DENY_USERS",
  "QQ_OWNER_QQ",
  "QQ_ADMINS",
  "QQ_BOT_HOME",
  "QQ_BOT_MODEL",
  "QQ_BOT_AGENT",
  "QQ_EVENT_SUBSCRIBE",
  "QQ_LOG_LEVEL",
  "QQ_TARGET_GROUPS",
]

describe("配置来源", () => {
  it(".env.example 已删除：环境变量不再是配置来源", () => {
    expect(existsSync(new URL("../.env.example", import.meta.url))).toBe(false)
  })

  it("插件选项只剩 agent", () => {
    const options = example.plugins[0]?.options ?? {}
    expect(Object.keys(options)).toEqual(["agent"])
  })

  it("文档不再出现旧的环境变量名", () => {
    for (const name of REMOVED_ENV) {
      expect(configuration, `${name} 不该再出现在 docs/guide/configuration.md`).not.toContain(name)
      expect(readme, `${name} 不该再出现在 README`).not.toContain(name)
    }
  })

  it("文档写明配置文件的位置", () => {
    expect(configuration).toContain("config.json")
    expect(readme).toContain("config.json")
    expect(configuration).toContain("$XDG_DATA_HOME/opencode-qq-bot")
  })
})

/** README 只列常用配置项，完整字段表在 docs/guide/configuration.md。 */
const README_KEY_FIELDS = [
  "ownerQQ",
  "admins",
  "model",
  "napcat.url",
  "napcat.token",
  "access.allow.groups",
  "access.allow.users",
  "access.deny.groups",
  "access.deny.users",
  "access.allowAllWhenEmpty",
  "keepAlive.enabled",
  "panel.enabled",
  "panel.host",
  "panel.port",
  "soulName",
  "reply.requirePermission",
  "events.subscribe",
]

describe("字段表与注册表一致", () => {
  it("docs/guide/configuration.md 覆盖全部配置项", () => {
    for (const field of CONFIG_FIELDS) {
      expect(configuration, `${field.path} 没有写进 docs/guide/configuration.md`).toContain(
        `\`${field.path}\``,
      )
    }
  })

  it("README 覆盖常用配置项并指向完整字段表", () => {
    for (const path of README_KEY_FIELDS) {
      expect(readme, `${path} 没有写进 README`).toContain(`\`${path}\``)
    }
    expect(readme).toContain("docs/guide/configuration.md")
  })
})

describe("破坏性变更的记录", () => {
  it("CHANGELOG 记了配置来源的破坏性变更", () => {
    expect(changelog).toContain("config.json")
    expect(changelog).toMatch(/破坏性变更|BREAKING/i)
  })

  it("docs/guide/panel.md 标了实现状态", () => {
    expect(panel).toContain("已实现")
  })
})

describe("文档索引", () => {
  it("reviews/ 与 comparisons/ 下的文档都登记在 docs/README.md", () => {
    const index = read("docs/README.md")
    for (const dir of ["reviews", "comparisons"]) {
      const files = readdirSync(new URL(`../docs/${dir}`, import.meta.url))
      for (const name of files) {
        if (!name.endsWith(".md")) continue
        expect(index, `docs/${dir}/${name} 没有登记进 docs/README.md`).toContain(`${dir}/${name}`)
      }
    }
  })
})

describe("工作目录路径", () => {
  /** 需要扫的文档：README 与 docs 下的指南、参考。 */
  const scanned = [
    "README.md",
    ...readdirSync(new URL("../docs/guide", import.meta.url))
      .filter((name) => name.endsWith(".md"))
      .map((name) => `docs/guide/${name}`),
    ...readdirSync(new URL("../docs/reference", import.meta.url))
      .filter((name) => name.endsWith(".md"))
      .map((name) => `docs/reference/${name}`),
  ]

  /** 去掉升级清单那一节：旧路径只允许出现在那里。 */
  function withoutUpgradeList(text: string): string {
    const start = text.indexOf("## 升级清单")
    if (start < 0) return text
    const next = text.indexOf("\n## ", start + 1)
    return next < 0 ? text.slice(0, start) : text.slice(0, start) + text.slice(next)
  }

  it("工作目录只有一层，与 defaultHome() 一致", () => {
    expect(basename(defaultHome())).toBe("opencode-qq-bot")
    for (const name of scanned) {
      const text = withoutUpgradeList(read(name))
      expect(text, `${name} 里还留着旧的工作目录 opencode-qq-bot/workspace`).not.toContain(
        "opencode-qq-bot/workspace",
      )
    }
  })

  it("文档写明当前的工作目录与配置文件位置", () => {
    expect(readme).toContain("$XDG_DATA_HOME/opencode-qq-bot")
    expect(configuration).toContain("$XDG_DATA_HOME/opencode-qq-bot")
    expect(readme).toContain("config/config.json")
    expect(panel).toContain("config/config.json")
  })
})
