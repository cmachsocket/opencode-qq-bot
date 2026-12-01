import { render, screen, waitFor, within } from "@testing-library/svelte"
import { afterEach, describe, expect, it, vi } from "vitest"
import ToolProfilesPage from "../../web/src/routes/ToolProfilesPage.svelte"
import { stubFetch, type FakeResponse, type RecordedRequest } from "./helpers"

/** 面板接口给出的工具名：allow/deny 下拉的选项。 */
const TOOL_NAMES = ["qq_send_message", "read", "websearch", "qq_send_image"]

/** 页面同时读工具名接口：先答 /api/tools，其余交给用例。 */
function stubPage(handler: (request: RecordedRequest) => FakeResponse): RecordedRequest[] {
  return stubFetch((request) => {
    if (request.url === "/api/tools") return { body: { tools: TOOL_NAMES } }
    return handler(request)
  })
}

/** 一个工具配置文件的接口返回。 */
function documentResponse(overrides: Record<string, unknown> = {}) {
  return {
    path: "/workspace/tool-profiles.json",
    exists: true,
    value: {
      defaultProfile: "chat",
      profiles: {
        chat: { allow: ["websearch", "qq_*"], deny: ["qq_diary_*"] },
        readonly: { allow: ["read"], deny: [] },
        admin: { allow: ["*"], deny: [] },
      },
    },
    fileValue: {
      defaultProfile: "chat",
      profiles: { readonly: { allow: ["read"], deny: [] } },
    },
    warnings: [],
    masked: [],
    ...overrides,
  }
}

/** 找到首列是这个名字的表格行。 */
function rowOf(name: string): HTMLElement {
  const rows = Array.from(document.querySelectorAll("tr"))
  const row = rows.find((item) => item.querySelector("td")?.textContent?.trim().startsWith(name))
  if (!row) throw new Error(`找不到 ${name} 所在的行`)
  return row as HTMLElement
}

/** 在标签输入框里加一个标签。 */
function addTag(input: HTMLInputElement, tag: string): void {
  input.value = tag
  input.dispatchEvent(new Event("input", { bubbles: true }))
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
}

/** 聚焦输入框，从下拉建议里点中一项。 */
async function pick(input: HTMLInputElement, value: string): Promise<void> {
  input.focus()
  const option = await waitFor(() => screen.getByRole("option", { name: value }))
  option.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }))
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("工具档案页", () => {
  it("列出配置档，并标出内置档", async () => {
    stubPage(() => ({ body: documentResponse() }))
    render(ToolProfilesPage, { props: {} })
    await waitFor(() => expect(rowOf("readonly")).toBeTruthy())
    const row = rowOf("readonly")
    expect(within(row).getByText("read")).toBeTruthy()
    // 文件里没写的档是内置档：标出来且不能删。
    expect(within(rowOf("chat")).getByText("内置")).toBeTruthy()
    expect(within(rowOf("chat")).getByText("删除").closest("button")?.disabled).toBe(true)
    expect(within(row).queryByText("内置")).toBeNull()
  })

  it("新增配置档时提交名字与工具列表", async () => {
    const requests = stubPage((request) => {
      if (request.method === "PUT") return { body: { ok: true, document: documentResponse() } }
      return { body: documentResponse() }
    })
    render(ToolProfilesPage, { props: {} })
    await waitFor(() => expect(rowOf("readonly")).toBeTruthy())
    screen.getByText("新增配置档").click()
    await waitFor(() => expect(screen.getByLabelText("档名")).toBeTruthy())
    const name = screen.getByLabelText("档名") as HTMLInputElement
    name.value = "custom"
    name.dispatchEvent(new Event("input", { bubbles: true }))
    const allow = screen.getByLabelText("allow") as HTMLInputElement
    addTag(allow, "read")
    await waitFor(() => expect(screen.getAllByText("read").length).toBeGreaterThan(0))
    screen.getByText("保存").click()
    await waitFor(() => expect(requests.some((item) => item.method === "PUT")).toBe(true))
    const put = requests.find((item) => item.method === "PUT")
    expect(put?.url).toBe("/api/tool-profiles")
    expect(put?.body).toMatchObject({
      profiles: { custom: { allow: ["read"] } },
    })
  })

  it("下拉建议能选，通配符也能手写", async () => {
    const requests = stubPage((request) => {
      if (request.method === "PUT") return { body: { ok: true, document: documentResponse() } }
      return { body: documentResponse() }
    })
    render(ToolProfilesPage, { props: {} })
    await waitFor(() => expect(rowOf("readonly")).toBeTruthy())
    screen.getByText("新增配置档").click()
    await waitFor(() => expect(screen.getByLabelText("档名")).toBeTruthy())

    const name = screen.getByLabelText("档名") as HTMLInputElement
    name.value = "custom"
    name.dispatchEvent(new Event("input", { bubbles: true }))

    // 建议来自 /api/tools，点中就加一个标签。
    await pick(screen.getByLabelText("allow") as HTMLInputElement, "qq_send_message")
    await waitFor(() => expect(screen.getByLabelText("删除 qq_send_message")).toBeTruthy())

    // 通配符不会出现在建议里：直接手写、回车。
    addTag(screen.getByLabelText("allow") as HTMLInputElement, "qq_*")
    await waitFor(() => expect(screen.getByLabelText("删除 qq_*")).toBeTruthy())

    // deny 同样能手写。
    addTag(screen.getByLabelText("deny") as HTMLInputElement, "qq_diary_*")
    await waitFor(() => expect(screen.getByLabelText("删除 qq_diary_*")).toBeTruthy())

    screen.getByText("保存").click()
    await waitFor(() => expect(requests.some((item) => item.method === "PUT")).toBe(true))
    const put = requests.find((item) => item.method === "PUT")
    expect(put?.body).toMatchObject({
      profiles: { custom: { allow: ["qq_send_message", "qq_*"], deny: ["qq_diary_*"] } },
    })
  })

  it("拿不到工具名时输入框照样能手写", async () => {
    const requests = stubFetch((request) => {
      if (request.url === "/api/tools") return { status: 502, body: { message: "读不到工具" } }
      if (request.method === "PUT") return { body: { ok: true, document: documentResponse() } }
      return { body: documentResponse() }
    })
    render(ToolProfilesPage, { props: {} })
    await waitFor(() => expect(rowOf("readonly")).toBeTruthy())
    screen.getByText("新增配置档").click()
    await waitFor(() => expect(screen.getByLabelText("档名")).toBeTruthy())

    const name = screen.getByLabelText("档名") as HTMLInputElement
    name.value = "custom"
    name.dispatchEvent(new Event("input", { bubbles: true }))
    const allow = screen.getByLabelText("allow") as HTMLInputElement
    allow.focus()
    expect(screen.queryByRole("listbox")).toBeNull()
    addTag(allow, "qq_*")
    await waitFor(() => expect(screen.getByLabelText("删除 qq_*")).toBeTruthy())

    screen.getByText("保存").click()
    await waitFor(() => expect(requests.some((item) => item.method === "PUT")).toBe(true))
    const put = requests.find((item) => item.method === "PUT")
    expect(put?.body).toMatchObject({ profiles: { custom: { allow: ["qq_*"] } } })
  })

  it("删掉一个配置档时只提交档位删除", async () => {
    const requests = stubPage((request) => {
      if (request.method === "PUT") return { body: { ok: true, document: documentResponse() } }
      return { body: documentResponse() }
    })
    render(ToolProfilesPage, { props: {} })
    await waitFor(() => expect(rowOf("readonly")).toBeTruthy())
    within(rowOf("readonly")).getByText("删除").click()
    await waitFor(() => expect(requests.some((item) => item.method === "PUT")).toBe(true))
    const put = requests.find((item) => item.method === "PUT")
    expect(put?.body).toEqual({ profiles: { readonly: null } })
  })

  it("服务端说校验不通过时把原因就地显示出来", async () => {
    stubPage((request) => {
      if (request.method === "PUT") {
        return {
          status: 400,
          body: {
            error: "validation_failed",
            message: "工具配置校验不通过",
            fields: [{ path: "profiles.readonly.allow", message: "allow 里含有不允许的工具" }],
          },
        }
      }
      return { body: documentResponse() }
    })
    render(ToolProfilesPage, { props: {} })
    await waitFor(() => expect(rowOf("readonly")).toBeTruthy())
    within(rowOf("readonly")).getByText("编辑").click()
    await waitFor(() => expect(screen.getByText("保存")).toBeTruthy())
    screen.getByText("保存").click()
    await waitFor(() =>
      expect(screen.getAllByText("allow 里含有不允许的工具").length).toBeGreaterThan(0),
    )
  })

  it("保存成功后给出可见的提示", async () => {
    stubPage((request) => {
      if (request.method === "PUT") {
        return {
          body: {
            ok: true,
            restartRequired: false,
            note: "已保存，工具配置会在下一次工具调用前生效，无需重启。",
            warnings: [],
            document: documentResponse(),
          },
        }
      }
      return { body: documentResponse() }
    })
    render(ToolProfilesPage, { props: {} })
    await waitFor(() => expect(rowOf("readonly")).toBeTruthy())
    within(rowOf("readonly")).getByText("编辑").click()
    await waitFor(() => expect(screen.getByText("保存")).toBeTruthy())
    screen.getByText("保存").click()
    await waitFor(() => expect(screen.getByText(/无需重启/)).toBeTruthy())
  })
})
