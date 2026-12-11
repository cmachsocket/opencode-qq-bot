/**
 * NapCat 连接失败的退避。
 *
 * 退避阶梯由插件自己掌握，而不是交给 SDK：SDK 自带的重连没有抖动，
 * 同一台机器上多个实例会同时压向 NapCat；而且发送路径绕过它，
 * 每次发送都补一次连接会把重连打爆。这里统一由插件调度一条阶梯。
 */

/** 退避参数。 */
export interface BackoffOptions {
  /** 第一次重试前等待的毫秒数。 */
  initialMs: number
  /** 等待时间的上限（毫秒）。 */
  maxMs: number
  /** 每次失败后等待时间的倍数。 */
  multiplier: number
  /** 抖动比例：实际等待落在基准的 [1-jitter, 1] 倍之间。 */
  jitter: number
}

/**
 * 默认退避参数。
 *
 * - 起步 1 秒：NapCat 短暂重启能很快连回来；
 * - 倍增 2：1s → 2s → 4s → 8s → 16s → 30s；
 * - 上限 30 秒：单个实例最多每 30 秒试一次；
 * - 抖动 50%：实际等待落在基准的一半到基准之间，
 *   多个实例不会在同一毫秒一起冲 NapCat，也不会出现零等待。
 */
export const DEFAULT_BACKOFF: BackoffOptions = {
  initialMs: 1000,
  maxMs: 30_000,
  multiplier: 2,
  jitter: 0.5,
}

/** 把随机源的结果夹到 [0, 1]。 */
function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0
  if (value < 0) return 0
  if (value > 1) return 1
  return value
}

/**
 * 计算第 attempt 次失败后要等待的毫秒数。
 *
 * @param attempt 连续失败的次数，从 1 开始。
 * @param options 退避参数，默认用 {@link DEFAULT_BACKOFF}。
 * @param random 随机源，用来加抖动；测试可以传固定值。
 * @returns 等待时间（毫秒），落在基准的 [1-jitter, 1] 倍之间。
 */
export function backoffDelay(
  attempt: number,
  options: BackoffOptions = DEFAULT_BACKOFF,
  random: () => number = Math.random,
): number {
  const step = Math.max(1, Math.floor(attempt))
  const base = Math.min(options.maxMs, options.initialMs * options.multiplier ** (step - 1))
  const ratio = 1 - options.jitter + options.jitter * clamp01(random())
  return Math.round(base * ratio)
}

/** 连续失败的退避阶梯：连接成功后归零。 */
export class Backoff {
  private failures = 0

  constructor(private readonly options: BackoffOptions = DEFAULT_BACKOFF) {}

  /**
   * 记一次失败。
   *
   * @param random 随机源，用来加抖动。
   * @returns 下一次重试前要等待的毫秒数。
   */
  fail(random: () => number = Math.random): number {
    this.failures += 1
    return backoffDelay(this.failures, this.options, random)
  }

  /** 连接成功：阶梯归零，下次失败从头开始等。 */
  reset(): void {
    this.failures = 0
  }

  /** 连续失败的次数。 */
  get attempts(): number {
    return this.failures
  }
}
