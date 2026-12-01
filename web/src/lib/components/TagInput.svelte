<script lang="ts">
  import { X } from "lucide-svelte"
  import { Badge } from "$lib/components/ui/badge"
  import { Input } from "$lib/components/ui/input"
  import * as Select from "$lib/components/ui/select"

  interface Props {
    /** 标签列表。 */
    value: string[]
    /** 提示文字。 */
    placeholder?: string
    /** 数字标签：只允许正整数。 */
    numeric?: boolean
    /** 输入框的 id，便于 `Label` 关联。 */
    id?: string
    /** 可选的工具名：给了就多一个下拉，选中即加入。 */
    options?: string[]
    /** 下拉的说明文字，同时用作下拉的占位符。 */
    selectLabel?: string
    /** 值变化时的回调。 */
    onchange?: (value: string[]) => void
  }

  let {
    value = $bindable([]),
    placeholder,
    numeric = false,
    id,
    options,
    selectLabel = "选择工具",
    onchange,
  }: Props = $props()

  let draft = $state("")
  /** 空值哨兵：单选下拉选中后清不掉，选完用它复位。 */
  const EMPTY_CHOICE = "__empty__"
  let choice = $state(EMPTY_CHOICE)

  /** 还没加入的选项：已经在列表里的不再出现在下拉里。 */
  let available = $derived((options ?? []).filter((item) => !value.includes(item)))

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

  /** 从下拉里选一个工具。 */
  function select(next: string): void {
    if (next !== EMPTY_CHOICE) append(next)
    choice = EMPTY_CHOICE
  }

  /** 删掉一个标签。 */
  function remove(item: string): void {
    value = value.filter((entry) => entry !== item)
    onchange?.(value)
  }

  /** 回车或逗号都算加标签。 */
  function onKeydown(event: KeyboardEvent): void {
    if (event.key === "Enter" || event.key === ",") {
      event.preventDefault()
      add()
    }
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
  {#if options}
    <Select.Root type="single" value={choice} onValueChange={(next) => next && select(next)}>
      <Select.Trigger class="h-8 w-44" aria-label={selectLabel}>
        <Select.Value placeholder={selectLabel} />
      </Select.Trigger>
      <Select.Content>
        {#each available as item (item)}
          <Select.Item value={item}>{item}</Select.Item>
        {/each}
      </Select.Content>
    </Select.Root>
  {/if}
  <Input
    {id}
    class="h-8 w-40"
    bind:value={draft}
    {placeholder}
    inputmode={numeric ? "numeric" : "text"}
    onkeydown={onKeydown}
    onblur={add}
  />
</div>
