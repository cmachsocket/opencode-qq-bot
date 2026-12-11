import { render, screen, waitFor } from "@testing-library/svelte"
import { afterEach, describe, expect, it, vi } from "vitest"
import App from "../../web/src/App.svelte"
import { stubFetch } from "./helpers"

/** 造一份状态快照。 */
function statusResponse(startedAt: number, uptimeMs = 1000) {
  return {
    version: "2.5.0",
    startedAt,
    uptimeMs,
    runtime: {
      home: "/home/test",
      logDir: "/home/test/logs",
      panel: {
        enabled: true,
        host: "::",
        port: 7391,
        state: "ready" as const,
        lockHeld: true,
      },
    },
    connection: { connected: true, reconnects: 0 },
    sessions: [],
    rateLimit: [],
    traces: [],
    diary: { enabled: false, summaryTime: "03:00" },
    policy: { defaultProfile: "default", profiles: [], chats: {} },
  }
}

/** 其它页面的接口返回：这里只要形状对，内容无所谓。 */
function otherResponse(url: string): unknown {
  if (url.startsWith("/api/config/schema")) {
    return { version: 1, groups: [], fields: [], jsonSchema: {} }
  }
  if (url.startsWith("/api/config")) return { fields: [] }
  if (url.startsWith("/api/models")) return { models: [] }
  if (url.startsWith("/api/tools")) return { tools: [] }
  if (url.startsWith("/api/logs")) return { entries: [] }
  if (url.startsWith("/api/user-md")) return { chats: [], maxBytes: 0 }
  if (url.startsWith("/api/chat-overrides")) {
    return {
      path: "/workspace/chat-overrides.json",
      exists: false,
      value: { chats: {} },
      fileValue: { chats: {} },
      warnings: [],
      masked: [],
      admitted: { keys: [], allowAll: true },
    }
  }
  if (url.startsWith("/api/tool-profiles")) {
    return {
      path: "/workspace/tool-profiles.json",
      exists: false,
      value: { profiles: {} },
      fileValue: { profiles: {} },
      warnings: [],
      masked: [],
    }
  }
  return {}
}

/** jsdom 没有 EventSource：面板靠它订阅状态。 */
class EventSourceStub {
  addEventListener(): void {}
  close(): void {}
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("面板的重启", () => {
  it("旧的一代还在服务时不算重启完成，等新一代接管了才算", async () => {
    // 重启之后接口一直端出旧的一代：这一代不能被当成重启成功。
    let served = 0
    stubFetch((request) => {
      if (request.url === "/api/restart") return { status: 202, body: { ok: true } }
      if (request.url.startsWith("/api/status")) {
        served += 1
        // 一直端出旧的一代：它的运行时长不会变。
        return { body: statusResponse(1000, 900_000) }
      }
      return { body: otherResponse(request.url) }
    })
    vi.stubGlobal("EventSource", EventSourceStub)
    const { container } = render(App, { props: {} })
    const header = container.querySelector("header") as HTMLElement
    await waitFor(() => expect(header.textContent).toContain("已连接"))

    screen.getByRole("button", { name: "重启插件" }).click()
    // 旧的一代一直被端上来：不能就此收工，要继续等新一代。
    await waitFor(() => expect(served).toBeGreaterThan(3), { timeout: 3000 })
    // 运行秒数还是旧的一代的：没被当成重启成功。
    expect(header.textContent).toContain("运行 900 秒")
  }, 15000)

  it("新一代接管后刷新出新的状态", async () => {
    let served = 0
    stubFetch((request) => {
      if (request.url === "/api/restart") return { status: 202, body: { ok: true } }
      if (request.url.startsWith("/api/status")) {
        served += 1
        // 第一次是重启前的那一代，之后换成新的一代（运行时长也从头算）。
        return { body: statusResponse(served === 1 ? 1000 : 2000, served === 1 ? 900_000 : 1000) }
      }
      return { body: otherResponse(request.url) }
    })
    vi.stubGlobal("EventSource", EventSourceStub)
    const { container } = render(App, { props: {} })
    const header = container.querySelector("header") as HTMLElement
    await waitFor(() => expect(header.textContent).toContain("已连接"))

    screen.getByRole("button", { name: "重启插件" }).click()
    // 新的一代起来了：运行时长重新从头算，页面上换成了新的状态。
    await waitFor(() => expect(header.textContent).toContain("运行 1 秒"), { timeout: 3000 })
    expect(served).toBeGreaterThan(1)
  }, 15000)
})
