<script module lang="ts">
  let listIdCounter = 0

  /** 下拉列表的 id 序号：同一个页面里多个组合框不能撞 id。 */
  function nextListId(): number {
    listIdCounter += 1
    return listIdCounter
  }
</script>

<script lang="ts">
  import { X } from "lucide-svelte"
  import { Badge } from "$lib/components/ui/badge"
  import { Input } from "$lib/components/ui/input"

  interface Props {
    /** 标签列表。 */
    value: string[]
    /** 提示文字。 */
    placeholder?: string
    /** 数字标签：只允许正整数。 */
    numeric?: boolean
    /** 输入框的 id，便于 `Label` 关联。 */
    id?: string
    /**
     * 建议的工具名：给了就把输入框变成带下拉建议的组合框。
     *
     * 下拉只是建议，输入框照常手写：通配符（`qq_*`、`*`）只能手写。
     */
    options?: string[]
    /** 值变化时的回调。 */
    onchange?: (value: string[]) => void
  }

  let { value = $bindable([]), placeholder, numeric = false, id, options, onchange }: Props =
    $props()

  let draft = $state("")
  /** 建议面板是否展开。 */
  let open = $state(false)
  /** 当前高亮的建议项下标；-1 表示没有高亮。 */
  let active = $state(-1)

  /** 还没加入、且能匹配当前输入的建议。 */
  let suggestions = $derived(
    (options ?? [])
      .filter((item) => !value.includes(item))
      .filter((item) => {
        const query = draft.trim().toLowerCase()
        return query === "" || item.toLowerCase().includes(query)
      }),
  )

  /** 高亮的那条建议。 */
  let activeItem = $derived(active >= 0 ? suggestions[active] : undefined)

  /** 下拉列表的 id：组合框用 aria-controls 指过来。 */
  const listId = `tag-input-list-${nextListId()}`

  /** 加一个标签：重复的忽略。 */
  function append(item: string): void {
    if (!item) return
    if (!value.includes(item)) value = [...value, item]
    onchange?.(value)
  }

  /** 从输入框加一个标签：重复的忽略，非法的直接丢掉。 */
  function add(): void {
    const raw = draft.trim()
    if (!raw) return
    if (numeric && !/^\d+$/.test(raw)) {
      draft = ""
      return
    }
    append(raw)
    draft = ""
  }

  /** 从下拉建议里选一个。 */
  function choose(item: string): void {
    append(item)
    draft = ""
    open = false
    active = -1
  }

  /** 删掉一个标签。 */
  function remove(item: string): void {
    value = value.filter((entry) => entry !== item)
    onchange?.(value)
  }

  /** 回车或逗号都算加标签，上下键切换高亮，Esc 收起建议。 */
  function onKeydown(event: KeyboardEvent): void {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (suggestions.length === 0) return
      event.preventDefault()
      open = true
      active =
        event.key === "ArrowDown"
          ? (active + 1) % suggestions.length
          : (active - 1 + suggestions.length) % suggestions.length
      return
    }
    if (event.key === "Enter" || event.key === ",") {
      event.preventDefault()
      // 高亮的那条优先：回车选的是它，不是输入框里的半截文字。
      if (activeItem) choose(activeItem)
      else add()
      return
    }
    if (event.key === "Escape") {
      open = false
      active = -1
    }
  }

  /**
   * 失焦时要不要把输入框里的文字当成标签。
   *
   * 只在两种情况下收下：文字正好是某条建议（回车没来得及按），
   * 或者没有建议能匹配它（通配符这类只能手写的内容）。
   * 只是建议的前缀就别收了：收下来会变成一个谁也匹配不上的标签。
   */
  function commitOnBlur(): void {
    open = false
    active = -1
    const raw = draft.trim()
    if (!raw) return
    const exact = suggestions.find((item) => item.toLowerCase() === raw.toLowerCase())
    if (exact) {
      append(exact)
      draft = ""
      return
    }
    if (suggestions.length > 0) return
    add()
  }
</script>

<div class="flex flex-wrap items-center gap-2">
  {#each value as item (item)}
    <Badge variant="secondary" class="gap-1">
      {item}
      <button
        type="button"
        class="hover:text-destructive"
        aria-label={`删除 ${item}`}
        onclick={() => remove(item)}
      >
        <X class="size-3" />
      </button>
    </Badge>
  {/each}
  <div class="relative">
    <Input
      {id}
      class="h-8 w-44"
      bind:value={draft}
      {placeholder}
      inputmode={numeric ? "numeric" : "text"}
      role={options ? "combobox" : undefined}
      aria-expanded={options ? open : undefined}
      aria-autocomplete={options ? "list" : undefined}
      aria-controls={options ? listId : undefined}
      aria-activedescendant={options && activeItem ? `${listId}-option-${active}` : undefined}
      onfocus={() => {
        if (options) open = true
      }}
      oninput={() => {
        active = -1
        if (options) open = true
      }}
      onkeydown={onKeydown}
      onblur={commitOnBlur}
    />
    {#if options && open && suggestions.length > 0}
      <div
        id={listId}
        role="listbox"
        class="bg-popover text-popover-foreground absolute top-9 left-0 z-50 max-h-56 w-56 overflow-auto rounded-md p-1 shadow-md ring-1 ring-foreground/10"
      >
        {#each suggestions as item, index (item)}
          <button
            type="button"
            role="option"
            id={`${listId}-option-${index}`}
            aria-selected={item === activeItem}
            class="hover:bg-accent hover:text-accent-foreground w-full rounded-sm px-2 py-1 text-left font-mono text-xs"
            class:bg-accent={item === activeItem}
            onmousedown={(event) => {
              // 保住输入框的焦点，免得先触发 blur 把半截输入当成标签。
              event.preventDefault()
              choose(item)
            }}
          >
            {item}
          </button>
        {/each}
      </div>
    {/if}
  </div>
</div>
