import { type ImageMediaType, isImageMediaType, MAX_IMAGE_BYTES } from '../shared/protocol'

// 長辺をこれ以下に縮める。API は 1 回のリクエストに画像が 20 枚を超えると 2000px までしか受け付けず、
// 会話の履歴の画像も毎回送られるので、枚数が増えても送れる大きさにそろえる
const MAX_EDGE = 2000

export interface DraftImage {
  key: number
  name: string
  mediaType: ImageMediaType
  // base64
  data: string
  width: number
  height: number
}

let nextKey = 1

export function imageDataUrl(image: { mediaType: string; data: string }): string {
  return `data:${image.mediaType};base64,${image.data}`
}

// API が受け付ける形式・大きさに収まっていればそのまま、収まらなければ縮小・変換する
export async function prepareImage(file: File): Promise<DraftImage> {
  let bitmap: ImageBitmap
  try {
    bitmap = await createImageBitmap(file)
  } catch {
    throw new Error(`「${file.name}」は画像として読み込めませんでした`)
  }
  try {
    const { width, height } = bitmap
    const base = { key: nextKey++, name: file.name }
    if (
      isImageMediaType(file.type) &&
      Math.max(width, height) <= MAX_EDGE &&
      file.size <= MAX_IMAGE_BYTES
    ) {
      return { ...base, mediaType: file.type, data: await toBase64(file), width, height }
    }
    const scale = Math.min(1, MAX_EDGE / Math.max(width, height))
    const w = Math.max(1, Math.round(width * scale))
    const h = Math.max(1, Math.round(height * scale))
    const blob = await encode(bitmap, w, h, file.name)
    return {
      ...base,
      mediaType: blob.type as ImageMediaType,
      data: await toBase64(blob),
      width: w,
      height: h,
    }
  } finally {
    bitmap.close()
  }
}

// スクリーンショットの文字がつぶれないよう PNG を優先し、大きすぎるときだけ JPEG にする
async function encode(bitmap: ImageBitmap, width: number, height: number, name: string) {
  const png = await draw(bitmap, width, height, null).convertToBlob({ type: 'image/png' })
  if (png.size <= MAX_IMAGE_BYTES) return png
  // JPEG は透明を表せない（黒くなる）ので、白で塗ってから描く
  const canvas = draw(bitmap, width, height, '#ffffff')
  for (const quality of [0.9, 0.8, 0.7, 0.6]) {
    const jpeg = await canvas.convertToBlob({ type: 'image/jpeg', quality })
    if (jpeg.size <= MAX_IMAGE_BYTES) return jpeg
  }
  throw new Error(`「${name}」は大きすぎて添付できません`)
}

function draw(
  bitmap: ImageBitmap,
  width: number,
  height: number,
  background: string | null
): OffscreenCanvas {
  const canvas = new OffscreenCanvas(width, height)
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('画像を変換できませんでした')
  if (background) {
    ctx.fillStyle = background
    ctx.fillRect(0, 0, width, height)
  }
  ctx.drawImage(bitmap, 0, 0, width, height)
  return canvas
}

function toBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ''))
    reader.onerror = () => reject(reader.error ?? new Error('画像を読み込めませんでした'))
    reader.readAsDataURL(blob)
  })
}

// 貼り付けた内容から添付する画像を取り出す。Excel のセルや Web ページの文章をコピーすると
// 文章（text/plain と text/html）と一緒にその画像も入るので、その場合は普通の文字の貼り付けにする
export function pastedImages(data: DataTransfer): File[] {
  if (data.types.includes('text/plain') && data.types.includes('text/html')) return []
  return [...data.files].filter(isImageFile)
}

export function isImageFile(file: File): boolean {
  return file.type.startsWith('image/')
}
