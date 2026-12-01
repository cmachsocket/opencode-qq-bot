import { render, screen, waitFor, within } from "@testing-library/svelte"
import { afterEach, describe, expect, it, vi } from "vitest"
import ChatOverridesPage from "../../web/src/routes/ChatOverridesPage.svelte"
import { stubFetch } from "./helpers"

/** 一个会话覆盖文件的接口返回。 */
function documentResponse(overrides: Record<string, unknown> = {}) {
  return {
    path: "/workspace/chat-overrides.json",
    exists: true,
    value: {
      chats: {
        "group:100": { wake: "mention", agent: "build" },
        "private:200": { "proactive.enabled": false },
      },
    },
    fileValue: {
      chats: {
        "group:100": { wake: "mention", agent: "build" },
        "private:200": { "proactive.enabled": false },
      },
    },
    warnings: [],
    masked: [],
    ...overrides,
  }
}

/** 用户档案列表的接口返回。 */
function archiveResponse(chats: Array<Record<string, unknown>> = []) {
  return { chats }
}

/** 找到某个聊天键所在的表格行。 */
function rowOf(key: string): HTMLElement {
  // 同一个聊天键可能出现在放行列表与表格里：只认表格里的那一个。
  for (const cell of screen.getAllByText(key)) {
    const row = cell.closest("tr")
    if (row) return row as HTMLElement
  }
  throw new Error(`找不到 ${key} 所在的行`)
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("会话覆盖页", () => {
  it("列出服务端返回的聊天键与覆盖项", async () => {
    stubFetch(() => ({ body: documentResponse() }))
    render(ChatOverridesPage, { props: {} })
    await waitFor(() => expect(screen.getByText("group:100")).toBeTruthy())
    expect(screen.getByText("private:200")).toBeTruthy()
    const row = rowOf("group:100")
    expect(within(row).getByText("mention")).toBeTruthy()
    expect(within(row).getByText("build")).toBeTruthy()
  })

  it("打开编辑表单时填入当前生效的值", async () => {
    stubFetch(() => ({ body: documentResponse() }))
    render(ChatOverridesPage, { props: {} })
    await waitFor(() => expect(screen.getByText("group:100")).toBeTruthy())
    within(rowOf("group:100")).getByText("编辑").click()
    await waitFor(() => expect(screen.getByLabelText("聊天键")).toBeTruthy())
    const key = screen.getByLabelText("聊天键") as HTMLInputElement
    expect(key.value).toBe("group:100")
    const agent = screen.getByLabelText("agent") as HTMLInputElement
    expect(agent.value).toBe("build")
  })

  it("保存时只提交这个聊天的改动", async () => {
    const requests = stubFetch((request) => {
      if (request.method === "PUT") return { body: { ok: true, document: documentResponse() } }
      return { body: documentResponse() }
    })
    render(ChatOverridesPage, { props: {} })
    await waitFor(() => expect(screen.getByText("group:100")).toBeTruthy())
    within(rowOf("group:100")).getByText("编辑").click()
    await waitFor(() => expect(screen.getByLabelText("agent")).toBeTruthy())
    const agent = screen.getByLabelText("agent") as HTMLInputElement
    agent.value = "ops"
    agent.dispatchEvent(new Event("input", { bubbles: true }))
    await waitFor(() => expect(screen.getByText("保存")).toBeTruthy())
    screen.getByText("保存").click()
    await waitFor(() => expect(requests.some((item) => item.method === "PUT")).toBe(true))
    const put = requests.find((item) => item.method === "PUT")
    expect(put?.url).toBe("/api/chat-overrides")
    expect(put?.body).toMatchObject({
      chats: { "group:100": { agent: "ops" } },
    })
  })

  it("删除一个聊天时提交空补丁", async () => {
    const requests = stubFetch((request) => {
      if (request.method === "PUT") return { body: { ok: true, document: documentResponse() } }
      return { body: documentResponse() }
    })
    render(ChatOverridesPage, { props: {} })
    await waitFor(() => expect(screen.getByText("group:100")).toBeTruthy())
    within(rowOf("group:100")).getByText("删除").click()
    await waitFor(() => expect(requests.some((item) => item.method === "PUT")).toBe(true))
    const put = requests.find((item) => item.method === "PUT")
    expect(put?.body).toEqual({ chats: { "group:100": null } })
  })

  it("服务端说校验不通过时把原因就地显示出来", async () => {
    stubFetch((request) => {
      if (request.method === "PUT") {
        return {
          status: 400,
          body: {
            error: "validation_failed",
            message: "会话覆盖校验不通过",
            fields: [{ path: "chats.abc", message: "聊天键必须是 group:<群号> 或 private:<账号>" }],
          },
        }
      }
      return { body: documentResponse() }
    })
    render(ChatOverridesPage, { props: {} })
    await waitFor(() => expect(screen.getByText("group:100")).toBeTruthy())
    within(rowOf("group:100")).getByText("编辑").click()
    await waitFor(() => expect(screen.getByLabelText("聊天键")).toBeTruthy())
    screen.getByText("保存").click()
    await waitFor(() =>
      expect(screen.getByText("聊天键必须是 group:<群号> 或 private:<账号>")).toBeTruthy(),
    )
  })

  it("保存成功后给出可见的提示", async () => {
    stubFetch((request) => {
      if (request.method === "PUT") {
        return {
          body: {
            ok: true,
            restartRequired: false,
            note: "已保存，会话覆盖会在下一条消息到达时生效，无需重启。",
            warnings: [],
            document: documentResponse(),
          },
        }
      }
      return { body: documentResponse() }
    })
    render(ChatOverridesPage, { props: {} })
    await waitFor(() => expect(screen.getByText("group:100")).toBeTruthy())
    within(rowOf("group:100")).getByText("编辑").click()
    await waitFor(() => expect(screen.getByText("保存")).toBeTruthy())
    screen.getByText("保存").click()
    await waitFor(() => expect(screen.getByText(/无需重启/)).toBeTruthy())
  })

  it("解析告警会显示出来", async () => {
    stubFetch(() => ({
      body: documentResponse({ warnings: ["会话覆盖 group:100 的 wake 不是支持的取值，已忽略"] }),
    }))
    render(ChatOverridesPage, { props: {} })
    await waitFor(() => expect(screen.getByText(/wake 不是支持的取值/)).toBeTruthy())
  })

  it("列出准入放行的聊天，还没放行的条目标出来但不动它", async () => {
    stubFetch(() => ({
      body: documentResponse({ admitted: { keys: ["group:100"], allowAll: false } }),
    }))
    render(ChatOverridesPage, { props: {} })
    await waitFor(() => expect(screen.getByText("准入放行的聊天")).toBeTruthy())

    // 放行的聊天在候选区里出现，可以直接给它建覆盖。
    expect(screen.getAllByText("group:100").length).toBeGreaterThan(0)

    // 没放行的条目照旧留在表里，只是标出来。
    const row = rowOf("private:200")
    expect(within(row).getByText("未放行")).toBeTruthy()
  })

  it("从放行列表里新建覆盖时预填聊天键", async () => {
    stubFetch(() => ({
      body: documentResponse({ admitted: { keys: ["group:300"], allowAll: false } }),
    }))
    render(ChatOverridesPage, { props: {} })
    await waitFor(() => expect(screen.getByText("准入放行的聊天")).toBeTruthy())
    screen.getByText("新增覆盖").click()
    await waitFor(() => expect(screen.getByLabelText("聊天键")).toBeTruthy())
    expect((screen.getByLabelText("聊天键") as HTMLInputElement).value).toBe("group:300")
  })

  it("名单为空且允许全部放行时不说哪个聊天没放行", async () => {
    stubFetch(() => ({
      body: documentResponse({ admitted: { keys: [], allowAll: true } }),
    }))
    render(ChatOverridesPage, { props: {} })
    await waitFor(() => expect(screen.getByText("准入放行的聊天")).toBeTruthy())
    expect(screen.getByText(/名单为空就全放行/)).toBeTruthy()
    expect(within(rowOf("private:200")).queryByText("未放行")).toBeNull()
  })

  it("工具配置档下拉列出配置里的档名并随保存提交", async () => {
    const requests = stubFetch((request) => {
      if (request.method === "PUT") return { body: { ok: true, document: documentResponse() } }
      if (request.url === "/api/tool-profiles") {
        return { body: { value: { profiles: { chat: {}, readonly: {} } } } }
      }
      return { body: documentResponse() }
    })
    render(ChatOverridesPage, { props: {} })
    await waitFor(() => expect(screen.getByText("group:100")).toBeTruthy())
    within(rowOf("group:100")).getByText("编辑").click()
    await waitFor(() => expect(document.getElementById("chat-profile")).toBeTruthy())

    // 档名来自 config/tool-profiles.json：下拉里必须出现这些名字。
    const trigger = document.getElementById("chat-profile") as HTMLElement
    trigger.dispatchEvent(
      new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 }),
    )
    await waitFor(() => expect(screen.getByText("readonly")).toBeTruthy())
    expect(screen.getByText("跟随默认")).toBeTruthy()
    expect(screen.getByText("chat")).toBeTruthy()

    // 下拉项在 pointerup 时选中，不是 click。
    const option = document.querySelector('[role="option"][data-value="readonly"]') as HTMLElement
    expect(option).toBeTruthy()
    option.dispatchEvent(
      new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 }),
    )
    option.dispatchEvent(
      new PointerEvent("pointerup", { bubbles: true, cancelable: true, button: 0 }),
    )
    await waitFor(() => expect(document.getElementById("chat-profile")).toBeTruthy())
    screen.getByText("保存").click()
    await waitFor(() => expect(requests.some((item) => item.method === "PUT")).toBe(true))
    const put = requests.find((item) => item.method === "PUT")
    expect(put?.body).toMatchObject({
      chats: { "group:100": { profile: "readonly" } },
    })
  })
})

describe("用户档案上传", () => {
  it("列出各聊天的档案状态，没放行的聊天不给上传", async () => {
    stubFetch((request) => {
      if (request.url === "/api/user-md") {
        return {
          body: archiveResponse([
            {
              chat: "group:100",
              path: "/workspace/chats/group-100/USER.md",
              exists: true,
              bytes: 12,
              admitted: true,
              content: "称呼：老王",
            },
            {
              chat: "group:999",
              path: "/workspace/chats/group-999/USER.md",
              exists: true,
              bytes: 6,
              admitted: false,
              content: "先放着",
            },
          ]),
        }
      }
      return { body: documentResponse() }
    })
    render(ChatOverridesPage, { props: {} })
    await waitFor(() => expect(screen.getByLabelText("上传 group:100 的 USER.md")).toBeTruthy())
    expect(screen.getByText("称呼：老王")).toBeTruthy()
    expect(screen.getByText("先放着")).toBeTruthy()
    const parked = screen.getByLabelText("上传 group:999 的 USER.md") as HTMLInputElement
    expect(parked.disabled).toBe(true)
  })

  it("选中文件后整份上传这个聊天的档案", async () => {
    const requests = stubFetch((request) => {
      if (request.url === "/api/user-md" && request.method === "PUT") {
        return {
          body: {
            ok: true,
            chat: "group:100",
            path: "/workspace/chats/group-100/USER.md",
            bytes: 12,
            note: "新会话开始时会带上它。",
            chats: [
              {
                chat: "group:100",
                path: "/workspace/chats/group-100/USER.md",
                exists: true,
                bytes: 12,
                admitted: true,
                content: "称呼：老王",
              },
            ],
          },
        }
      }
      if (request.url === "/api/user-md") {
        return {
          body: archiveResponse([
            {
              chat: "group:100",
              path: "/workspace/chats/group-100/USER.md",
              exists: false,
              bytes: 0,
              admitted: true,
            },
          ]),
        }
      }
      return { body: documentResponse() }
    })
    render(ChatOverridesPage, { props: {} })
    await waitFor(() => expect(screen.getByLabelText("上传 group:100 的 USER.md")).toBeTruthy())

    const input = screen.getByLabelText("上传 group:100 的 USER.md") as HTMLInputElement
    const file = new File(["称呼：老王"], "USER.md", { type: "text/markdown" })
    Object.defineProperty(input, "files", { value: [file] })
    input.dispatchEvent(new Event("change", { bubbles: true }))

    await waitFor(() =>
      expect(requests.some((item) => item.method === "PUT" && item.url === "/api/user-md")).toBe(
        true,
      ),
    )
    const put = requests.find((item) => item.method === "PUT" && item.url === "/api/user-md")
    expect(put?.body).toEqual({ chat: "group:100", content: "称呼：老王" })
    await waitFor(() => expect(screen.getByText(/已上传 group:100 的 USER\.md/)).toBeTruthy())
  })

  it("上传被拒绝时把原因显示出来", async () => {
    stubFetch((request) => {
      if (request.url === "/api/user-md" && request.method === "PUT") {
        return {
          status: 400,
          body: {
            error: "validation_failed",
            message: "会话覆盖校验不通过",
            fields: [{ path: "content", message: "档案太大：最多 64 KiB" }],
          },
        }
      }
      if (request.url === "/api/user-md") {
        return {
          body: archiveResponse([
            {
              chat: "group:100",
              path: "/workspace/chats/group-100/USER.md",
              exists: false,
              bytes: 0,
              admitted: true,
            },
          ]),
        }
      }
      return { body: documentResponse() }
    })
    render(ChatOverridesPage, { props: {} })
    await waitFor(() => expect(screen.getByLabelText("上传 group:100 的 USER.md")).toBeTruthy())

    const input = screen.getByLabelText("上传 group:100 的 USER.md") as HTMLInputElement
    const file = new File(["档案"], "USER.md", { type: "text/markdown" })
    Object.defineProperty(input, "files", { value: [file] })
    input.dispatchEvent(new Event("change", { bubbles: true }))

    await waitFor(() =>
      expect(screen.getAllByText("档案太大：最多 64 KiB").length).toBeGreaterThan(0),
    )
  })

  it("写好的档案可以下载原文", async () => {
    stubFetch((request) => {
      if (request.url === "/api/user-md") {
        return {
          body: archiveResponse([
            {
              chat: "group:100",
              path: "/workspace/chats/group-100/USER.md",
              exists: true,
              bytes: 12,
              admitted: true,
              content: "称呼：老王",
            },
            {
              chat: "group:200",
              path: "/workspace/chats/group-200/USER.md",
              exists: false,
              bytes: 0,
              admitted: true,
            },
          ]),
        }
      }
      return { body: documentResponse() }
    })
    render(ChatOverridesPage, { props: {} })
    await waitFor(() => expect(screen.getByLabelText("下载 group:100 的 USER.md")).toBeTruthy())
    const link = screen.getByLabelText("下载 group:100 的 USER.md") as HTMLAnchorElement
    expect(link.getAttribute("href")).toBe("/api/user-md/file?chat=group%3A100")
    expect(link.getAttribute("download")).toBe("group-100-USER.md")
    // 没有档案的聊天不给下载入口。
    expect(screen.queryByLabelText("下载 group:200 的 USER.md")).toBeNull()
  })

  it("填了聊天键就能上传到指定聊天", async () => {
    const requests = stubFetch((request) => {
      if (request.url === "/api/user-md" && request.method === "PUT") {
        return {
          body: {
            ok: true,
            chat: "group:777",
            path: "/workspace/chats/group-777/USER.md",
            bytes: 12,
            note: "新会话开始时会带上它。",
            chats: [],
          },
        }
      }
      return { body: archiveResponse() }
    })
    render(ChatOverridesPage, { props: {} })
    await waitFor(() => expect(screen.getByLabelText("上传到指定聊天的 USER.md")).toBeTruthy())

    const key = screen.getByLabelText("上传到聊天") as HTMLInputElement
    key.value = "group:777"
    key.dispatchEvent(new Event("input", { bubbles: true }))

    const input = screen.getByLabelText("上传到指定聊天的 USER.md") as HTMLInputElement
    const file = new File(["称呼：老王"], "USER.md", { type: "text/markdown" })
    Object.defineProperty(input, "files", { value: [file] })
    input.dispatchEvent(new Event("change", { bubbles: true }))

    await waitFor(() =>
      expect(requests.some((item) => item.method === "PUT" && item.url === "/api/user-md")).toBe(
        true,
      ),
    )
    const put = requests.find((item) => item.method === "PUT" && item.url === "/api/user-md")
    expect(put?.body).toEqual({ chat: "group:777", content: "称呼：老王" })
  })
})
