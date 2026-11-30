import type { UploadEntry } from './api'

// Finder などからファイルをドラッグしているか（画面内の文字の選択などのドラッグは対象外）
export function hasFiles(dataTransfer: DataTransfer | null): boolean {
  return dataTransfer?.types.includes('Files') ?? false
}

// DataTransferItem は drop イベントの処理中しか読めないので、イベントの中で同期的に呼ぶ
export function droppedEntries(dataTransfer: DataTransfer): FileSystemEntry[] {
  return [...dataTransfer.items].flatMap((item) => {
    const entry = item.kind === 'file' ? item.webkitGetAsEntry() : null
    return entry ? [entry] : []
  })
}

// 別のリポジトリの管理情報なので、フォルダごとコピーするときも含めない
const SKIPPED_NAMES = new Set(['.git'])

// ドロップされたファイル・フォルダを、フォルダの中身までたどって並べる（フォルダは中身より先に来る）
export async function collectEntries(
  roots: FileSystemEntry[]
): Promise<{ entries: UploadEntry[]; skipped: number }> {
  const entries: UploadEntry[] = []
  let skipped = 0
  const walk = async (entry: FileSystemEntry, prefix: string): Promise<void> => {
    if (SKIPPED_NAMES.has(entry.name.toLowerCase())) {
      skipped++
      return
    }
    const path = prefix + entry.name
    if (entry.isFile) {
      entries.push({ path, file: await fileOf(entry as FileSystemFileEntry) })
    } else if (entry.isDirectory) {
      entries.push({ path, file: null })
      for (const child of await childrenOf(entry as FileSystemDirectoryEntry)) {
        await walk(child, `${path}/`)
      }
    }
  }
  for (const root of roots) await walk(root, '')
  return { entries, skipped }
}

function fileOf(entry: FileSystemFileEntry): Promise<File> {
  return new Promise((resolve, reject) => entry.file(resolve, reject))
}

// readEntries は一度に一部しか返さないので、空が返るまで繰り返す
async function childrenOf(entry: FileSystemDirectoryEntry): Promise<FileSystemEntry[]> {
  const reader = entry.createReader()
  const children: FileSystemEntry[] = []
  for (;;) {
    const batch = await new Promise<FileSystemEntry[]>((resolve, reject) =>
      reader.readEntries(resolve, reject)
    )
    if (batch.length === 0) return children
    children.push(...batch)
  }
}

// 同時に limit 件まで実行する。1件でも失敗したら残りは始めず、実行中のものが終わるのを待ってから失敗を返す
// （呼び出し側が後片付けをするときに、まだ書き込み中のものが残らないようにする）
export async function runLimited<T>(
  items: T[],
  limit: number,
  task: (item: T) => Promise<void>
): Promise<void> {
  let next = 0
  let failed = false
  const worker = async () => {
    while (!failed && next < items.length) {
      try {
        await task(items[next++])
      } catch (error) {
        failed = true
        throw error
      }
    }
  }
  const results = await Promise.allSettled(
    Array.from({ length: Math.min(limit, items.length) }, worker)
  )
  const failure = results.find((result) => result.status === 'rejected')
  if (failure) throw failure.reason
}
