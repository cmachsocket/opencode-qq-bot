/**
 * 进程内注册表：按 location 分槽位，另有一条共享运行时的发布通道。
 *
 * OpenCode 会为每个用到的目录各加载一次插件，同一个进程里因此会有多个实例。
 * 工具与钩子按 location 隔离：目录里的会话只能用这一侧注册的工具，
 * 所以每个实例都要在自己那一侧注册一份。
 *
 * NapCat 连接每个实例各一条：不同聊天各归各的属主，可以同时收发。
 * 面板是进程级单例，由进程内持有服务锁的实例对外服务。
 *
 * 槽位按 location 绑定：同一目录重载时新实例接管旧实例，
 * 其它目录的实例互不干扰。注册表挂在 globalThis 上，模块重载后依然有效。
 *
 * 接管时旧实例把在途状态留在注册表里，新实例取走并继续，
 * 免得正在跑的那一轮在上游白跑、回复丢掉。状态按聊天分槽，互不覆盖。
 */

import { createNapCatOwner, type NapCatConnection, type NapCatOwner } from "./runtime/napcat-owner"
import { createPanelOwner, type PanelOwner } from "./panel/owner"
import { targetKey } from "./chat"
import type { HandoverState } from "./session/manager"

export interface PluginInstance {
  dispose?: () => Promise<void>
  /** 实例来源描述，仅用于日志。 */
  label?: string
}

export interface InstanceLease {
  /** Registers the cleanup used when a newer instance takes over or the plugin unloads. */
  setDispose(dispose: () => Promise<void>): void
  /** Clears the slot only when this lease still owns it. */
  release(): void
  /** 本实例是否已经被同一 location 的新实例接管。 */
  superseded(): boolean
  /**
   * 把在途状态留给接管本实例的新实例。
   *
   * 只有真的被接管时才留：正常卸载没有接手方，留着也没用。
   */
  handover(states: readonly HandoverState[]): void
}

export interface InstanceClaim {
  /** 同一 location 下被接管的旧实例。 */
  previous?: PluginInstance
  lease: InstanceLease
}

/** 共享运行时的发布通道。 */
export interface RuntimeChannel<T> {
  /** 当前的共享运行时；还没有持有者时是 undefined。 */
  current(): T | undefined
  /** 发布共享运行时：换代时旧运行时被顶掉。 */
  publish(runtime: T): void
  /** 撤销自己发布的运行时；别人发布的不会被清掉。 */
  clear(runtime: T): void
  /** 订阅运行时变化：发布或撤销时回调；返回退订函数。 */
  subscribe(listener: (runtime: T | undefined) => void): () => void
}

interface Host {
  /** location → 该 location 当前占用的实例。 */
  slots: Map<string, { instance: PluginInstance }>
  /** 聊天键 → 该聊天上一任属主留下的在途状态，由下一任属主取走。 */
  handover?: Map<string, HandoverState[]>
  /** location → 同一 location 被接管时留下的在途状态。 */
  locationHandover?: Map<string, HandoverState[]>
  /** 共享运行时：持有者发布，其它 location 的实例复用。 */
  runtime?: unknown
  /** 运行时变化的通知列表。 */
  listeners: Set<(runtime: unknown) => void>
  /** 机器级锁释放的通知列表。 */
  lockListeners: Set<() => void>
  /** NapCat 连接的属主：同一进程里唯一。 */
  napcatOwner?: unknown
  /** 状态面板的属主：同一进程里唯一。 */
  panelOwner?: unknown
  /** 运行时构建器：同一进程里唯一。 */
  /** 同一进程里活着的实例。 */
  instances: Set<object>
}

const HOST_KEY = "__opencodeQQBotHost__"

function host(): Host {
  const global = globalThis as Record<string, unknown>
  const existing = global[HOST_KEY]
  if (existing && typeof existing === "object") {
    // 模块热重载后旧结构可能缺字段，补齐再用。
    const state = existing as Partial<Host>
    state.slots ??= new Map()
    state.listeners ??= new Set()
    state.lockListeners ??= new Set()
    state.instances ??= new Set()
    // 旧版本把交接状态存成一个扁平数组；换成按聊天分槽的结构。
    if (state.handover && !(state.handover instanceof Map)) state.handover = undefined
    return state as Host
  }
  const created: Host = {
    slots: new Map(),
    listeners: new Set(),
    lockListeners: new Set(),
    instances: new Set(),
  }
  global[HOST_KEY] = created
  return created
}

/**
 * 取走上一任留下的在途状态。
 *
 * 取走即清空，避免陈旧的状态被后来的实例误当成自己的。
 * 按聊天分槽：接手方认领不到的聊天再用 {@link publishHandover} 放回去，
 * 只会覆盖那条聊天的槽位，不会盖掉别的聊天。
 *
 * 同一 location 被接管时留下的状态只归那个 location，不会被别人捡走。
 *
 * @param location 取走状态的实例所属的 location 目录。
 */
export function takeHandover(location: string): HandoverState[] {
  const state = host()
  const handover = [...(state.handover?.values() ?? [])].flat()
  const scoped = state.locationHandover?.get(location) ?? []
  state.handover = undefined
  state.locationHandover?.delete(location)
  return [...handover, ...scoped]
}

/**
 * 把在途状态留给下一任属主。
 *
 * 持有者所在的 location 被卸载时，运行时整体换人：在途的那一轮还在上游跑，
 * 状态得留下来给新的持有者接手。按聊天分键存放：同一聊天的状态以最后一次
 * 发布为准，不同聊天互不覆盖。
 */
export function publishHandover(states: readonly HandoverState[]): void {
  if (states.length === 0) return
  const state = host()
  const handover = state.handover ?? new Map<string, HandoverState[]>()
  state.handover = handover
  for (const item of states) handover.set(targetKey(item.target), [item])
}

/**
 * 占用当前 location 的实例槽位。
 *
 * @param location 实例所属的 location 目录。
 * @param label 实例来源描述，通常是项目目录与 NapCat 地址，仅用于日志。
 */
export function claimInstance(location: string, label: string): InstanceClaim {
  const state = host()
  const slot = state.slots.get(location)
  const instance: PluginInstance = { label }
  state.slots.set(location, { instance })
  return {
    previous: slot?.instance,
    lease: {
      setDispose(dispose) {
        instance.dispose = dispose
      },
      release() {
        if (state.slots.get(location)?.instance === instance) state.slots.delete(location)
      },
      superseded() {
        const current = state.slots.get(location)?.instance
        return current !== undefined && current !== instance
      },
      handover(states) {
        // 已经有新实例接管时，这轮状态留给它；正常卸载没有接手方，留着也没用。
        const current = state.slots.get(location)?.instance
        if (!current || current === instance) return
        // 空状态不用覆盖：前面可能有别的实例已经留下了要交接的东西。
        if (states.length === 0) return
        // 同一 location 的在途状态只归这个 location：别的 location 不捡。
        const scoped = state.locationHandover ?? new Map<string, HandoverState[]>()
        state.locationHandover = scoped
        scoped.set(location, [...(scoped.get(location) ?? []), ...states])
      },
    },
  }
}

/**
 * 共享运行时的发布通道。
 *
 * 拿到机器级锁的实例发布运行时，同进程里的其它实例订阅它并复用。
 */
export function runtimeChannel<T>(): RuntimeChannel<T> {
  const state = host()
  return {
    current: () => state.runtime as T | undefined,
    publish(runtime: T) {
      state.runtime = runtime
      for (const listener of [...state.listeners]) listener(runtime)
    },
    clear(runtime: T) {
      // 只清自己发布的那份：别的持有者已经换人时不能把它的运行时撤掉。
      if (state.runtime !== runtime) return
      state.runtime = undefined
      for (const listener of [...state.listeners]) listener(undefined)
    },
    subscribe(listener: (runtime: T | undefined) => void) {
      const wrapped = listener as (runtime: unknown) => void
      state.listeners.add(wrapped)
      return () => {
        state.listeners.delete(wrapped)
      }
    },
  }
}

/**
 * 订阅「机器级锁可能空出来了」的通知。
 *
 * 机器级锁是跨进程的文件锁：抢不到的一方只能按自己的节奏重试（默认 30 秒一轮）。
 * 同一进程里的实例之间可以直接通气——锁空出来时立刻通知，
 * 接管延迟从「最长一个重试周期」降到毫秒级。
 *
 * 跨进程的实例收不到这个通知，仍按自己的重试周期来。
 */
export function onLockReleased(listener: () => void): () => void {
  const state = host()
  state.lockListeners.add(listener)
  return () => {
    state.lockListeners.delete(listener)
  }
}

/** 通知同进程里的其它实例：机器级锁可能已经空出来了，可以立刻去抢。 */
export function notifyLockReleased(): void {
  const state = host()
  for (const listener of [...state.lockListeners]) listener()
}

/**
 * 取进程内的 NapCat 连接属主。
 *
 * 属主跟着进程走，不跟着模块走：模块热重载后仍是同一个属主，
 * 连接才不会因为重新加载插件而被丢掉。
 */
export function napcatOwner<T extends NapCatConnection>(): NapCatOwner<T> {
  const state = host()
  state.napcatOwner ??= createNapCatOwner()
  return state.napcatOwner as NapCatOwner<T>
}

/**
 * 取进程内的状态面板属主。
 *
 * 面板端口是全局唯一的，一个进程里只能有一个面板服务：
 * 属主跟着进程走，各 location 的实例都来这里登记，
 * 只有持有机器级锁的实例能拿到面板的归属。
 */
export function panelOwner(): PanelOwner {
  const state = host()
  state.panelOwner ??= createPanelOwner()
  return state.panelOwner as PanelOwner
}

/**
 * 登记一个活着的实例。
 *
 * 持锁者卸载时要先看进程里还有没有别的实例：有就把连接交出去，没有才关掉。
 * 交接期间还要靠它判断运行时能不能撤——撤了所有 location 的工具就都没了。
 *
 * @param token 用来区分实例的凭据，一般用实例自己的对象。
 * @returns 注销函数。
 */
export function registerInstance(token: object): () => void {
  const state = host()
  state.instances.add(token)
  return () => {
    state.instances.delete(token)
  }
}

/** 除自己之外，同一进程里还有没有别的实例。 */
export function hasOtherInstance(token: object): boolean {
  const state = host()
  for (const instance of state.instances) {
    if (instance !== token) return true
  }
  return false
}
