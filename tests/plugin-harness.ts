/**
 * 插件入口的集成夹具。
 *
 * 集成用例跑的是真的插件入口（`src/index.ts` 的 setup），假的只有传输层与宿主接口。
 * 这里放与用例无关的部分：造一个 location 的假宿主、写一份插件配置、等条件成立。
 */

import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { Plugin } from "@opencode/plugin"

/** 同一台机器上共用的状态：插件存储与上游会话都在这里。 */
export interface MachineState {
  /** 插件存储：全机器共用一份。 */
  storage: Map<string, unknown>
  /** 上游会话：全机器共用一份。 */
  sessions: Map<string, Record<string, unknown>>
  /** 还在跑轮次的会话。 */
  busy: Set<string>
  /** 上游事件队列：宿主往里塞，插件的订阅会读到。 */
  events: Array<{ type: string; data: Record<string, unknown> }>
  /** 等事件的人：来了新事件就唤醒。 */
  waiters: Array<() => void>
}

/** 造一份全机器共用的状态。 */
export function createMachineState(): MachineState {
  return {
    storage: new Map<string, unknown>(),
    sessions: new Map<string, Record<string, unknown>>(),
    busy: new Set<string>(),
    events: [],
    waiters: [],
  }
}

/**
 * 往上游事件队列里塞一个事件。
 *
 * @param machine 全机器共用的状态。
 * @param type 事件名。
 * @param data 事件数据。
 */
export function pushMachineEvent(
  machine: MachineState,
  type: string,
  data: Record<string, unknown> = {},
): void {
  machine.events.push({ type, data })
  for (const wake of machine.waiters.splice(0)) wake()
}

/** 一个 location 的假宿主：工具表按 location 隔离，各自一份。 */
export interface Location {
  directory: string
  ctx: Plugin.Context
  /** 本地服务注册了几批：换代之后会再注册一批。 */
  batches: number
  /** 当前生效的工具数。 */
  liveTools: number
  /** TUI 命令注册了几批。 */
  commandBatches: number
  /** 投进上游会话的轮次。 */
  prompts: Array<{ sessionID: string; text: string }>
  /** 投进上游会话的合成消息（提醒、续跑、主动说话）。 */
  synthetics: Array<{ sessionID: string; text: string }>
  /** 工具的执行函数：名字 → 执行器。 */
  executors: Map<string, (raw: unknown, context: unknown) => Promise<unknown>>
  /** 新建的会话 id。 */
  created: string[]
  /** 插件存储：每个 location 一份。 */
  storage: Map<string, unknown>
  /** 注册的会话钩子：名字 → 最后注册的那个。 */
  sessionHooks: Map<string, (event: unknown) => Promise<void>>
}

/** 造一个 location 的假宿主。 */
export function createLocation(directory: string, machine?: MachineState): Location {
  const location: Location = {
    directory,
    ctx: undefined as unknown as Plugin.Context,
    batches: 0,
    liveTools: 0,
    commandBatches: 0,
    prompts: [],
    synthetics: [],
    created: [],
    executors: new Map(),
    storage: machine?.storage ?? new Map<string, unknown>(),
    sessionHooks: new Map<string, (event: unknown) => Promise<void>>(),
  }
  const sessions = machine?.sessions ?? new Map<string, Record<string, unknown>>()
  const busy = machine?.busy ?? new Set<string>()
  const storage = location.storage
  const tools = new Set<string>()
  let created = 0

  const ctx = {
    location: { directory },
    options: {},
    storage: {
      get: async (key: string) => storage.get(key),
      set: async (key: string, value: unknown) => {
        storage.set(key, value)
      },
      remove: async (key: string) => {
        storage.delete(key)
      },
      // 按前缀翻页：和宿主的 scan 一样，after 是上一页最后一键。
      scan: async (options: { prefix: string; after?: string; limit?: number }) => {
        const keys = [...storage.keys()]
          .filter((key) => key.startsWith(options.prefix))
          .filter((key) => options.after === undefined || key > options.after)
          .sort()
        const page = keys.slice(0, options.limit ?? 100)
        const entries = page.map((key) => ({ key, value: storage.get(key) }))
        const next = keys.length > page.length ? page[page.length - 1] : undefined
        return { entries, ...(next ? { next } : {}) }
      },
    },
    session: {
      create: async (input: Record<string, unknown> = {}) => {
        created += 1
        const id = `session-${created}`
        const session = { id, ...input }
        sessions.set(id, session)
        location.created.push(id)
        return session
      },
      get: async (input: { sessionID: string }) => {
        const session = sessions.get(input.sessionID) ?? { id: input.sessionID }
        // 还在跑轮次时上游是忙的：接手方靠这个判断那一轮还活着。
        return busy.has(input.sessionID)
          ? { ...session, time: { busy: Date.now(), idle: 0 } }
          : { ...session, time: { busy: 0, idle: Date.now() } }
      },
      list: async () => ({ data: [] }),
      prompt: async (input: { sessionID: string; text?: string }) => {
        location.prompts.push({ sessionID: input.sessionID, text: input.text ?? "" })
        busy.add(input.sessionID)
        // 这一轮一直不结束：在途状态留在这一侧，等着换手。
        await new Promise<void>(() => {})
      },
      synthetic: async (input: { sessionID: string; text: string }) => {
        location.synthetics.push({ sessionID: input.sessionID, text: input.text })
      },
      remove: async () => {},
      interrupt: async () => ({ interrupted: true }),
      compact: async () => ({ id: "compaction" }),
      update: async () => {},
      switchAgent: async () => {},
      switchModel: async () => {},
      context: async () => ({}),
      hook: async (name: string, handler: (event: unknown) => Promise<void>) => {
        location.sessionHooks.set(name, handler)
        return { dispose: async () => {} }
      },
    },
    tool: {
      list: async () => [...tools].map((id) => ({ id })),
      transform: async (fn: (editor: unknown) => unknown) => {
        location.batches += 1
        let namespace = ""
        const added: string[] = []
        const editor = {
          list: () => [],
          get: () => undefined,
          namespace: (input: { name: string }) => {
            namespace = input.name
          },
          add: (tool: {
            name: string
            execute?: (raw: unknown, context: unknown) => Promise<unknown>
          }) => {
            const id = `${namespace}_${tool.name}`
            tools.add(id)
            added.push(id)
            // 记下执行函数：测试要直接调工具，验证归属闸门放不放行。
            if (tool.execute) location.executors.set(id, tool.execute)
            location.liveTools = tools.size
          },
          update: () => {},
          remove: () => {},
        }
        await fn(editor)
        return {
          dispose: async () => {
            for (const id of added) {
              tools.delete(id)
              location.executors.delete(id)
            }
            location.liveTools = tools.size
          },
        }
      },
      hook: async () => ({ dispose: async () => {} }),
    },
    command: {
      list: async () => [],
      transform: async (fn: (editor: { add: (command: unknown) => void }) => unknown) => {
        location.commandBatches += 1
        const added: unknown[] = []
        await fn({ add: (command) => added.push(command) })
        return { dispose: async () => {} }
      },
    },
    event: {
      // 有共享状态时从上游事件队列里取；没有就只挂着等 abort。
      subscribe: async function* (input: { signal?: AbortSignal }) {
        while (!input.signal?.aborted) {
          const event = machine?.events.shift()
          if (event) {
            yield { type: event.type, data: event.data }
            continue
          }
          await new Promise<void>((resolve) => {
            const signal = input.signal
            if (!machine) {
              if (!signal || signal.aborted) return resolve()
              signal.addEventListener("abort", () => resolve(), { once: true })
              return
            }
            const wake = () => {
              const index = machine.waiters.indexOf(wake)
              if (index >= 0) machine.waiters.splice(index, 1)
              resolve()
            }
            machine.waiters.push(wake)
            signal?.addEventListener("abort", wake, { once: true })
          })
        }
      },
    },
    model: {
      list: async () => ({ data: [] }),
      default: async () => ({ data: null }),
    },
  }
  location.ctx = ctx as unknown as Plugin.Context
  return location
}

/**
 * 写一份插件配置。
 *
 * @param root 临时根目录：配置写在它下面的 `opencode-qq-bot/config/config.json`。
 * @param overrides 要覆盖的配置字段。
 */
export async function writePluginConfig(
  root: string,
  overrides: Record<string, unknown> = {},
): Promise<void> {
  const home = join(root, "opencode-qq-bot")
  await mkdir(join(home, "config"), { recursive: true })
  await writeFile(
    join(home, "config", "config.json"),
    JSON.stringify({
      napcat: { url: "ws://127.0.0.1:59999" },
      ownerQQ: 10001,
      access: { allow: { groups: [100], users: [] } },
      panel: { enabled: false },
      diary: { enabled: false },
      proactive: { enabled: false },
      keepAlive: { enabled: false },
      trace: { enabled: false },
      // 不攒消息：收到就投出去，这一轮才会真的在跑。
      collect: { groupMs: 0, privateMs: 0 },
      log: { level: "error", dir: join(root, "logs") },
      ...overrides,
    }),
    "utf8",
  )
}

/** 等一个条件成立；超时还没成立就失败。 */
export async function waitFor(check: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error("等待条件成立超时")
}
