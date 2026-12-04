import { z } from "zod"
import type { ConfigField } from "../fields"

/** 数值字段的取值约束：范围、整数。 */
export function numberConstraint(field: ConfigField): { check: z.ZodNumber; rule: string } {
  let check = z.number()
  const parts: string[] = []
  if (field.step === 1) {
    check = check.int()
    parts.push("必须是整数")
  }
  if (field.min !== undefined) {
    if (field.exclusiveMin) {
      check = field.min === 0 ? check.positive() : check.gt(field.min)
      parts.push(`必须大于 ${field.min}`)
    } else {
      check = check.min(field.min)
      parts.push(`不能小于 ${field.min}`)
    }
  }
  if (field.max !== undefined) {
    check = check.max(field.max)
    parts.push(`不能大于 ${field.max}`)
  }
  return { check, rule: parts.join("，") }
}
