export interface SendMessageInput {
  content?: string[]
  reply?: boolean
  unlimit_length?: boolean
}

export interface MediaInput {
  file?: string[]
  base64?: string[]
}

export interface ForwardNodeInput {
  content?: string
}

export interface ForwardInput {
  nodes?: ForwardNodeInput[]
}

export interface UserInput {
  user_id?: number | string
}

export interface StickerInput {
  id?: number[]
}

export interface CollectStickerInput {
  description?: string
}

export interface MessageIdInput {
  message_id?: number | string
}

export interface DiaryWriteInput {
  content?: string
  date?: string
  title?: string
}

export interface DiaryReadInput {
  date?: string
}

export interface DiaryListInput {
  days?: number
}

export interface DownloadFileInput {
  id?: string
  offset?: number
  limit?: number
}

export interface FileInput {
  file?: string[]
  name?: string[]
}

/** 用户画像写入工具的入参：content 是正文，mode 决定覆盖还是追加。 */
export interface UserProfileWriteInput {
  content?: string
  mode?: string
}
