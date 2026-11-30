import {
  type DragEvent,
  Fragment,
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react'

import type { TreeEntry } from '../../shared/protocol'
import { api } from '../api'
import { collectEntries, droppedEntries, hasFiles, runLimited } from '../dropFiles'
import { ContextMenu, type MenuItem } from './ContextMenu'
import { ChevronIcon, FileIcon, FolderIcon } from './icons'

// リポジトリごとの展開状態（タブやリポジトリを切り替えても保持する）
const expandedByRepo = new Map<string, Set<string>>()

// ファイル数が多くても負荷をかけすぎないよう、同時に送る数を絞る
const UPLOAD_CONCURRENCY = 4
const PROGRESS_INTERVAL_MS = 300

const parentDir = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '')

// ドラッグ中の位置からコピー先のフォルダを決める（行の data-drop-dir。行の外ならリポジトリ直下）
function dropDirAt(e: DragEvent<HTMLElement>): string {
  const row = e.target instanceof Element ? e.target.closest<HTMLElement>('[data-drop-dir]') : null
  return row?.dataset.dropDir ?? ''
}

interface Props {
  repo: string
  refreshKey: number
  onInsertPath: (path: string) => void
  onError: (error: unknown) => void
  onNotice: (message: string) => void
}

export function FileTree({ repo, refreshKey, onInsertPath, onError, onNotice }: Props) {
  const [entries, setEntries] = useState<Record<string, TreeEntry[]>>({})
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [expanded, setExpanded] = useState<Set<string>>(() => expandedByRepo.get(repo) ?? new Set())
  const [menu, setMenu] = useState<{ x: number; y: number; entry: TreeEntry } | null>(null)
  // ファイルをドラッグ中のコピー先（'' はリポジトリ直下、null はドラッグしていない）
  const [dropDir, setDropDir] = useState<string | null>(null)
  const closeMenu = useCallback(() => setMenu(null), [])
  const expandedRef = useRef(expanded)
  expandedRef.current = expanded

  const updateExpanded = useCallback(
    (update: (prev: Set<string>) => Set<string>) => {
      setExpanded((prev) => {
        const next = update(prev)
        expandedByRepo.set(repo, next)
        return next
      })
    },
    [repo]
  )

  const load = useCallback(
    async (dir: string) => {
      try {
        const list = await api.tree(repo, dir)
        setEntries((prev) => ({ ...prev, [dir]: list }))
        setErrors(({ [dir]: _, ...rest }) => rest)
      } catch (error) {
        if (dir) {
          // 削除されたディレクトリは展開状態から外す
          updateExpanded((prev) => new Set([...prev].filter((p) => p !== dir)))
        } else {
          setErrors((prev) => ({ ...prev, [dir]: (error as Error).message }))
        }
      }
    },
    [repo, updateExpanded]
  )

  useEffect(() => {
    for (const dir of ['', ...expandedRef.current]) void load(dir)
  }, [load, refreshKey])

  const toggle = (dir: string) => {
    const opening = !expanded.has(dir)
    updateExpanded((prev) => {
      const next = new Set(prev)
      if (opening) next.add(dir)
      else next.delete(dir)
      return next
    })
    if (opening) void load(dir)
  }

  const trash = async (entry: TreeEntry) => {
    const kind = entry.type === 'dir' ? 'フォルダ' : 'ファイル'
    if (!window.confirm(`${kind}「${entry.path}」をゴミ箱に移動しますか？`)) return
    try {
      await api.trashFile(repo, entry.path)
      if (entry.type === 'dir') {
        updateExpanded(
          (prev) =>
            new Set([...prev].filter((p) => p !== entry.path && !p.startsWith(`${entry.path}/`)))
        )
      }
      await load(parentDir(entry.path))
    } catch (error) {
      onError(error)
    }
  }

  // ドロップされたファイル・フォルダを dir にコピーする。同じ名前のものがあれば置き換えるか確認する
  const copyIn = async (dir: string, roots: FileSystemEntry[]) => {
    const label = dir || 'リポジトリ直下'
    let uploadId: string | null = null
    try {
      const { entries, skipped } = await collectEntries(roots)
      const names = [...new Set(entries.map((entry) => entry.path.split('/')[0]))]
      if (names.length === 0) {
        onNotice('コピーできるファイルがありません')
        return
      }
      const started = await api.startUpload(repo, dir, names)
      uploadId = started.uploadId
      const overwrite = started.existing.length > 0
      if (
        overwrite &&
        !window.confirm(
          `「${label}」に同じ名前の項目があります。\n\n${started.existing.join('\n')}\n\n今あるものをゴミ箱に移動して置き換えますか？`
        )
      ) {
        await api.cancelUpload(uploadId)
        return
      }
      const total = entries.filter((entry) => entry.file).length
      let done = 0
      let shownAt = 0
      const id = uploadId
      await runLimited(entries, UPLOAD_CONCURRENCY, async (entry) => {
        await api.uploadEntry(id, entry)
        if (!entry.file) return
        done++
        if (total > 1 && Date.now() - shownAt > PROGRESS_INTERVAL_MS) {
          shownAt = Date.now()
          onNotice(`コピー中… ${done} / ${total}`)
        }
      })
      await api.finishUpload(uploadId, overwrite)
      uploadId = null
      if (dir) updateExpanded((prev) => new Set(prev).add(dir))
      await load(dir)
      const what = names.length === 1 ? `「${names[0]}」` : `${names.length} 個の項目`
      onNotice(
        `${what}を「${label}」にコピーしました${skipped > 0 ? '（.git フォルダは除きました）' : ''}`
      )
    } catch (error) {
      if (uploadId) api.cancelUpload(uploadId).catch(() => undefined)
      onError(error)
    }
  }

  const dragHandlers = {
    onDragOver: (e: DragEvent<HTMLDivElement>) => {
      if (!hasFiles(e.dataTransfer)) return
      e.preventDefault()
      e.dataTransfer.dropEffect = 'copy'
      setDropDir(dropDirAt(e))
    },
    onDragLeave: (e: DragEvent<HTMLDivElement>) => {
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropDir(null)
    },
    onDrop: (e: DragEvent<HTMLDivElement>) => {
      if (!hasFiles(e.dataTransfer)) return
      e.preventDefault()
      setDropDir(null)
      const roots = droppedEntries(e.dataTransfer)
      if (roots.length > 0) void copyIn(dropDirAt(e), roots)
    },
  }

  const menuItems = (entry: TreeEntry): MenuItem[] => [
    {
      label: entry.type === 'dir' ? 'Finder で開く' : 'ファイルを開く',
      onSelect: () =>
        void api.openFile(repo, entry.path).then((result) => {
          if (result.revealed) {
            onNotice('開くと実行されるファイルのため、開かずに Finder で場所を表示しました')
          }
        }, onError),
    },
    { label: '@パスを挿入', onSelect: () => onInsertPath(entry.path) },
    {
      label: '削除（ゴミ箱に移動）',
      danger: true,
      separatorBefore: true,
      onSelect: () => void trash(entry),
    },
  ]

  const renderDir = (dir: string, depth: number): ReactNode => {
    const indent = { paddingLeft: 8 + depth * 14 }
    const list = entries[dir]
    if (!list) {
      return (
        <div className={errors[dir] ? 'tree-message error' : 'tree-message'} style={indent}>
          {errors[dir] ?? '読み込み中…'}
        </div>
      )
    }
    if (list.length === 0) {
      return (
        <div className="tree-message" style={indent}>
          （空）
        </div>
      )
    }
    return list.map((entry) => {
      const isOpen = entry.type === 'dir' && expanded.has(entry.path)
      return (
        <Fragment key={entry.path}>
          <div
            className={`tree-row${entry.ignored ? ' ignored' : ''}${menu?.entry.path === entry.path ? ' menu-open' : ''}${entry.type === 'dir' && dropDir === entry.path ? ' drop-target' : ''}`}
            style={indent}
            data-drop-dir={entry.type === 'dir' ? entry.path : parentDir(entry.path)}
            title={
              entry.type === 'file'
                ? `${entry.path}（クリックで入力欄に挿入・右クリックでメニュー）`
                : `${entry.path}（右クリックでメニュー・ファイルをドロップでこのフォルダにコピー）`
            }
            onClick={() => (entry.type === 'dir' ? toggle(entry.path) : onInsertPath(entry.path))}
            onContextMenu={(e) => {
              e.preventDefault()
              setMenu({ x: e.clientX, y: e.clientY, entry })
            }}
          >
            <span className={`tree-caret${isOpen ? ' open' : ''}`}>
              {entry.type === 'dir' && <ChevronIcon />}
            </span>
            <span className={`tree-icon ${entry.type}`}>
              {entry.type === 'dir' ? <FolderIcon /> : <FileIcon />}
            </span>
            <span className="tree-name">{entry.name}</span>
          </div>
          {isOpen && renderDir(entry.path, depth + 1)}
        </Fragment>
      )
    })
  }

  return (
    <div className={`tree${dropDir === '' ? ' drop-root' : ''}`} {...dragHandlers}>
      {renderDir('', 0)}
      {menu && (
        <ContextMenu x={menu.x} y={menu.y} items={menuItems(menu.entry)} onClose={closeMenu} />
      )}
    </div>
  )
}
