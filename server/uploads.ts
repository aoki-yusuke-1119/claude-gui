import { randomUUID } from 'node:crypto'
import { createWriteStream, rmSync } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import type { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

import { HttpError } from './errors'
import { repoPath, resolveInRepo, STAGING_PREFIX, trashEntry } from './repos'

// ファイルツリーにドロップされたファイルのコピー。
// いったんコピー先のフォルダ内の一時フォルダに書き込み、全部届いてから本来の名前に移す。
// 途中で失敗・中止しても中途半端なファイルが残らず、置き換えるときも新しいファイルが揃うまで今あるものに触らない
// （同じ場所のファイルをドロップし直した場合に、読み終わる前に元のファイルをゴミ箱に移してしまわない）

// 画面が閉じられるなどで完了も中止も届かなかったものは、最後の書き込みからこの時間で片付ける
const ABANDON_MS = 10 * 60 * 1000
const MAX_NAMES = 1000

interface Upload {
  repo: string
  // リポジトリとコピー先フォルダの実体パス
  base: string
  dir: string
  staging: string
  // ドロップされた項目の名前（コピー先フォルダ直下に置く名前）
  names: string[]
  timer: NodeJS.Timeout
}

const uploads = new Map<string, Upload>()

// パスの1要素として使える名前か。.git と一時フォルダの名前は使わせない
function isSafeName(name: string): boolean {
  return (
    name.length > 0 &&
    name.length <= 255 &&
    name !== '.' &&
    name !== '..' &&
    !name.includes('/') &&
    !name.includes('\0') &&
    name.toLowerCase() !== '.git' &&
    !name.startsWith(STAGING_PREFIX)
  )
}

function isInside(base: string, target: string): boolean {
  return target === base || target.startsWith(base + path.sep)
}

// シンボリックリンクをたどった先がリポジトリの外や .git 配下になるフォルダには書き込まない
async function resolveTargetDir(
  repo: string,
  relDir: string
): Promise<{ base: string; dir: string }> {
  const base = await fs.realpath(repoPath(repo))
  const dir = await fs.realpath(resolveInRepo(repo, relDir)).catch(() => null)
  const stat = dir ? await fs.stat(dir).catch(() => null) : null
  if (!dir || !stat?.isDirectory() || !isInside(base, dir)) {
    throw new HttpError(404, `コピー先のフォルダが見つかりません: ${relDir || '（ルート）'}`)
  }
  const segments = path.relative(base, dir).split(path.sep)
  if (segments.some((segment) => segment.toLowerCase() === '.git')) {
    throw new HttpError(400, '.git 配下にはコピーできません')
  }
  return { base, dir }
}

function scheduleAbandon(uploadId: string): NodeJS.Timeout {
  const timer = setTimeout(() => {
    cancelUpload(uploadId).catch((error) =>
      console.error(`コピーの後片付けに失敗しました: ${uploadId}`, error)
    )
  }, ABANDON_MS)
  timer.unref()
  return timer
}

function getUpload(uploadId: string): Upload {
  const upload = uploads.get(uploadId)
  if (!upload)
    throw new HttpError(404, 'コピーの処理が見つかりません（時間切れの可能性があります）')
  clearTimeout(upload.timer)
  upload.timer = scheduleAbandon(uploadId)
  return upload
}

// コピーを始める。コピー先に同じ名前のものがあれば existing で返す（置き換えるかは画面で確認する）
export async function startUpload(
  repo: string,
  relDir: string,
  names: unknown
): Promise<{ uploadId: string; existing: string[] }> {
  if (!Array.isArray(names) || names.length === 0 || names.length > MAX_NAMES) {
    throw new HttpError(400, 'コピーするファイルを指定してください')
  }
  if (!names.every((name): name is string => typeof name === 'string' && isSafeName(name))) {
    throw new HttpError(400, 'コピーできない名前のファイルが含まれています')
  }
  // macOS のファイルシステムは大文字小文字を区別しないので、大文字小文字違いも同じ名前として扱う
  if (new Set(names.map((name) => name.toLowerCase())).size !== names.length) {
    throw new HttpError(400, '同じ名前のファイルが複数含まれています')
  }
  const { base, dir } = await resolveTargetDir(repo, relDir)
  const existing: string[] = []
  for (const name of names) {
    if (await fs.lstat(path.join(dir, name)).catch(() => null)) existing.push(name)
  }
  const uploadId = randomUUID()
  const staging = path.join(dir, `${STAGING_PREFIX}${uploadId}`)
  await fs.mkdir(staging)
  uploads.set(uploadId, { repo, base, dir, staging, names, timer: scheduleAbandon(uploadId) })
  return { uploadId, existing }
}

// ドロップした位置からの相対パス（区切りは /）で、ファイルの中身を書き込むかフォルダを作る
export async function writeUploadEntry(
  uploadId: string,
  relPath: string,
  kind: string,
  mtime: number | null,
  body: Readable
): Promise<void> {
  const upload = getUpload(uploadId)
  const segments = relPath.split('/')
  if (!segments.every(isSafeName) || !upload.names.includes(segments[0])) {
    throw new HttpError(400, `不正なパスです: ${relPath}`)
  }
  const target = path.join(upload.staging, ...segments)
  if (kind === 'dir') {
    await fs.mkdir(target, { recursive: true })
    return
  }
  if (kind !== 'file') throw new HttpError(400, `不正な種類です: ${kind}`)
  await fs.mkdir(path.dirname(target), { recursive: true })
  // 同じパスへの二重の書き込みは失敗させる（wx は既にあればエラーになる）
  await pipeline(body, createWriteStream(target, { flags: 'wx' }))
  if (mtime !== null) await fs.utimes(target, new Date(), new Date(mtime))
}

// 書き込んだものを本来の名前に移す。overwrite なら同じ名前の既存のものをゴミ箱に移してから置き換える
export async function finishUpload(uploadId: string, overwrite: boolean): Promise<void> {
  const upload = getUpload(uploadId)
  for (const name of upload.names) {
    const source = path.join(upload.staging, name)
    if (!(await fs.lstat(source).catch(() => null))) continue
    const dest = path.join(upload.dir, name)
    if (await fs.lstat(dest).catch(() => null)) {
      if (!overwrite) throw new HttpError(409, `同じ名前の項目があります: ${name}`)
      await trashEntry(upload.repo, path.relative(upload.base, dest))
    }
    await fs.rename(source, dest)
  }
  await cancelUpload(uploadId)
}

// 書き込んだものを一時フォルダごと消す
export async function cancelUpload(uploadId: string): Promise<void> {
  const upload = uploads.get(uploadId)
  if (!upload) return
  clearTimeout(upload.timer)
  uploads.delete(uploadId)
  await fs.rm(upload.staging, { recursive: true, force: true })
}

// アプリの終了時に、途中のコピーの一時フォルダを残さない
export function cancelAllUploads(): void {
  for (const [uploadId, upload] of uploads) {
    clearTimeout(upload.timer)
    uploads.delete(uploadId)
    try {
      rmSync(upload.staging, { recursive: true, force: true })
    } catch (error) {
      console.error(`コピーの後片付けに失敗しました: ${uploadId}`, error)
    }
  }
}
