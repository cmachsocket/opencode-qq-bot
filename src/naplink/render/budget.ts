import { MAX_DOCUMENT_BYTES, MAX_IMAGE_BYTES, inlineImageBytes, type PromptFile } from "../media"
import {
  MAX_INLINE_FILE_CHARS,
  MAX_PROMPT_FILES,
  MAX_PROMPT_FILE_BYTES,
  MAX_PROMPT_IMAGES,
  MAX_PROMPT_IMAGE_BYTES,
} from "./types"

/** 一轮提示的附件预算：图片与文件分开计数，内联文本按字符数扣减。 */
export interface PromptBudget {
  images: number
  imageBytes: number
  files: number
  fileBytes: number
  /** 还能内联的文本字符数。 */
  inlineChars: number
}

/** 创建一份默认附件预算。 */
export function createPromptBudget(): PromptBudget {
  return {
    images: MAX_PROMPT_IMAGES,
    imageBytes: MAX_PROMPT_IMAGE_BYTES,
    files: MAX_PROMPT_FILES,
    fileBytes: MAX_PROMPT_FILE_BYTES,
    inlineChars: MAX_INLINE_FILE_CHARS,
  }
}

/** 结算图片的字节额度：单图过大或总量不足时返回 false，字节额度不扣。 */
export function settleImage(budget: PromptBudget, file: PromptFile): boolean {
  const bytes = file.bytes ?? inlineImageBytes(file.uri)
  if (bytes > MAX_IMAGE_BYTES) return false
  if (budget.imageBytes < bytes) return false
  budget.imageBytes -= bytes
  return true
}

/** 结算文件的字节额度：单文件过大或总量不足时返回 false，字节额度不扣。 */
export function settleFile(budget: PromptBudget, file: PromptFile): boolean {
  const bytes = file.bytes ?? 0
  if (bytes > MAX_DOCUMENT_BYTES) return false
  if (budget.fileBytes < bytes) return false
  budget.fileBytes -= bytes
  return true
}

/** 结算降级内容的字节额度：按单轮总量记账，扣到 0 为止。 */
export function chargeDegraded(
  budget: PromptBudget,
  key: "imageBytes" | "fileBytes",
  bytes: number,
): void {
  budget[key] = Math.max(0, budget[key] - bytes)
}

/**
 * 预占一次图片额度：额度用尽时返回 false，调用方据此放弃下载。
 *
 * 额度在下载前就扣掉，下载失败或类型不符也算用掉的一次，
 * 否则无效内容能绕过额度反复下载。
 */
export function reserveImage(budget: PromptBudget): boolean {
  if (budget.images <= 0 || budget.imageBytes <= 0) return false
  budget.images -= 1
  return true
}

/** 预占一次文件额度：额度用尽时返回 false，调用方据此放弃下载。 */
export function reserveFile(budget: PromptBudget): boolean {
  if (budget.files <= 0 || budget.fileBytes <= 0) return false
  budget.files -= 1
  return true
}

/** 从预算里扣掉一张图片；预算不足或单图过大时不扣。 */
function takeImage(budget: PromptBudget, file: PromptFile): boolean {
  if (budget.images <= 0) return false
  if (!settleImage(budget, file)) return false
  budget.images -= 1
  return true
}

/** 从预算里扣掉一个文件；预算不足或单文件过大时不扣。 */
function takeFile(budget: PromptBudget, file: PromptFile): boolean {
  if (budget.files <= 0) return false
  if (!settleFile(budget, file)) return false
  budget.files -= 1
  return true
}

/** 按预算裁剪附件列表；图片与文件各用各的额度。 */
export function limitFiles(files: readonly PromptFile[]): PromptFile[] {
  const budget = createPromptBudget()
  const kept: PromptFile[] = []
  for (const file of files) {
    const taken = file.kind === "file" ? takeFile(budget, file) : takeImage(budget, file)
    if (taken) kept.push(file)
  }
  return kept
}

/** 按码点计数，避免为大文本先摊平成数组。 */
export function countCodePoints(value: string): number {
  let count = 0
  for (const _char of value) count += 1
  return count
}
