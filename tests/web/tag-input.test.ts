import { render, screen, waitFor } from "@testing-library/svelte"
import { describe, expect, it } from "vitest"
import TagInput from "../../web/src/lib/components/TagInput.svelte"

/** 下拉建议里的工具名。 */
const OPTIONS = ["qq_send_message", "qq_send_image", "read"]

/** 渲染一个标签输入框，返回输入框与回调收到的值。 */
function mount(options?: string[]) {
  const seen: string[][] = []
  render(TagInput, {
    props: {
      value: [],
      options,
      onchange: (next: string[]) => seen.push(next),
    },
  })
  const input = (
    options ? screen.getByRole("combobox") : screen.getByRole("textbox")
  ) as HTMLInputElement
  return { input, seen }
}

/** 在输入框里打字。 */
function type(input: HTMLInputElement, text: string): void {
  input.value = text
  input.dispatchEvent(new Event("input", { bubbles: true }))
}

/** 让输入框失焦。 */
function blur(input: HTMLInputElement): void {
  input.dispatchEvent(new FocusEvent("blur"))
}

/** 按一个键。 */
function press(input: HTMLInputElement, key: string): void {
  input.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }))
}

describe("标签输入框", () => {
  it("失焦时半截输入不会被当成标签", async () => {
    const { input, seen } = mount(OPTIONS)
    type(input, "qq_send")
    blur(input)
    await waitFor(() => expect(input.value).toBe("qq_send"))
    expect(seen).toEqual([])
    expect(screen.queryByText("qq_send")).toBeNull()
  })

  it("失焦时正好是建议就收下", async () => {
    const { input, seen } = mount(OPTIONS)
    type(input, "read")
    blur(input)
    await waitFor(() => expect(seen.at(-1)).toEqual(["read"]))
    expect(screen.getByText("read")).toBeTruthy()
  })

  it("失焦时没有建议匹配就收下，通配符只能这么写", async () => {
    const { input, seen } = mount(OPTIONS)
    type(input, "qq_*")
    blur(input)
    await waitFor(() => expect(seen.at(-1)).toEqual(["qq_*"]))
  })

  it("上下键选建议，回车收下", async () => {
    const { input, seen } = mount(OPTIONS)
    input.focus()
    press(input, "ArrowDown")
    await waitFor(() =>
      expect(
        screen.getByRole("option", { name: "qq_send_message" }).getAttribute("aria-selected"),
      ).toBe("true"),
    )
    expect(input.getAttribute("aria-activedescendant")).toBeTruthy()
    press(input, "ArrowDown")
    await waitFor(() =>
      expect(
        screen.getByRole("option", { name: "qq_send_image" }).getAttribute("aria-selected"),
      ).toBe("true"),
    )
    press(input, "Enter")
    await waitFor(() => expect(seen.at(-1)).toEqual(["qq_send_image"]))
  })

  it("没有建议时回车收下手写的标签", async () => {
    const { input, seen } = mount(OPTIONS)
    type(input, "qq_*")
    press(input, "Enter")
    await waitFor(() => expect(seen.at(-1)).toEqual(["qq_*"]))
  })
})
