import {
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useReducer,
  useRef,
  useState,
} from 'react'

import {
  type ClientMessage,
  MAX_IMAGES_PER_MESSAGE,
  type PastSession,
  type PermissionDecision,
  type PermissionModeOption,
  type RepoInfo,
} from '../shared/protocol'
import { api } from './api'
import { ChatPane } from './components/ChatPane'
import { FileTree } from './components/FileTree'
import { HistoryMenu } from './components/HistoryMenu'
import { RefreshIcon } from './components/icons'
import { ImageViewer } from './components/ImageViewer'
import { TabBar } from './components/TabBar'
import { UsagePanel } from './components/UsagePanel'
import { copyText } from './clipboard'
import { startDrag } from './drag'
import { hasFiles } from './dropFiles'
import { type DraftImage, prepareImage } from './images'
import { Socket } from './socket'
import { initialState, reducer } from './state'
import { storage } from './storage'
import { emitTerminalEvent, isTerminalEvent } from './terminalBus'

const MIN_LEFT_WIDTH = 180
const MAX_LEFT_WIDTH = 720
const NO_IMAGES: DraftImage[] = []

function omitKeys<T>(record: Record<string, T>, keys: Set<string>): Record<string, T> {
  return Object.fromEntries(Object.entries(record).filter(([key]) => !keys.has(key)))
}

function loadDrafts(): Record<string, string> {
  try {
    return JSON.parse(storage.get('drafts') ?? '{}') as Record<string, string>
  } catch {
    return {}
  }
}

export function App() {
  const [state, dispatch] = useReducer(reducer, initialState)
  const [repos, setRepos] = useState<RepoInfo[]>([])
  const [rootDir, setRootDir] = useState('')
  const [activeTabId, setActiveTabId] = useState<string | null>(() => storage.get('activeTabId'))
  const [drafts, setDrafts] = useState<Record<string, string>>(loadDrafts)
  // 添付画像の下書き。大きくなり得るので保存はしない
  const [draftImages, setDraftImages] = useState<Record<string, DraftImage[]>>({})
  const draftImagesRef = useRef(draftImages)
  draftImagesRef.current = draftImages
  const [viewerSrc, setViewerSrc] = useState<string | null>(null)
  const closeViewer = useCallback(() => setViewerSrc(null), [])
  const [treeRefresh, setTreeRefresh] = useState(0)
  const [toast, setToast] = useState<string | null>(null)
  const [leftWidth, setLeftWidth] = useState(() => Number(storage.get('leftWidth')) || 300)
  const [terminalOpen, setTerminalOpen] = useState(() => storage.get('terminalOpen') === '1')
  const [terminalHeight, setTerminalHeight] = useState(
    () => Number(storage.get('terminalHeight')) || 260
  )
  const [terminalFocus, setTerminalFocus] = useState(0)
  const socketRef = useRef<Socket | null>(null)
  const subscribed = useRef(new Set<string>())
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const prevBusy = useRef<Record<string, boolean>>({})

  const activeTab = state.tabs.find((t) => t.id === activeTabId) ?? state.tabs[0] ?? null
  const activeLive = activeTab ? state.live[activeTab.id] : undefined
  const repoDir = activeTab
    ? activeTab.repo === '.'
      ? rootDir
      : `${rootDir}/${activeTab.repo}`
    : ''

  const showError = useCallback((error: unknown) => {
    setToast(error instanceof Error ? error.message : String(error))
  }, [])

  useEffect(() => {
    if (!toast) return
    const timer = window.setTimeout(() => setToast(null), 6000)
    return () => window.clearTimeout(timer)
  }, [toast])

  // ROOT_DIR 直下のリポジトリ一覧。起動後に clone したものは再読込ボタンで反映する。
  // 続けて押したときに先の応答が後から届いても上書きしないよう、最後に送ったものだけ反映する
  const reposRequest = useRef(0)
  const loadRepos = useCallback(() => {
    const request = ++reposRequest.current
    api.repos().then(
      (r) => {
        if (request !== reposRequest.current) return
        setRepos(r.repos)
        setRootDir(r.root)
      },
      (error: unknown) => {
        if (request === reposRequest.current) showError(error)
      }
    )
  }, [showError])

  useEffect(() => loadRepos(), [loadRepos])

  // ドロップを受け付けない場所にファイルを落としたとき、ブラウザがそのファイルを開いて画面が切り替わらないようにする。
  // 受け付ける場所（ファイルツリー・入力欄）は自分で preventDefault するので、ここには届いた時点で処理済みになっている
  useEffect(() => {
    const guard = (e: DragEvent) => {
      if (e.defaultPrevented || !hasFiles(e.dataTransfer)) return
      e.preventDefault()
      if (e.type === 'dragover' && e.dataTransfer) e.dataTransfer.dropEffect = 'none'
    }
    window.addEventListener('dragover', guard)
    window.addEventListener('drop', guard)
    return () => {
      window.removeEventListener('dragover', guard)
      window.removeEventListener('drop', guard)
    }
  }, [])

  useEffect(() => {
    // ストリーミングの差分は1フレーム分まとめて反映し、再描画と Markdown の再解析の回数を抑える
    let pendingDeltas = new Map<string, string>()
    let frame = 0
    const flush = () => {
      cancelAnimationFrame(frame)
      frame = 0
      for (const [tabId, delta] of pendingDeltas) dispatch({ type: 'stream', tabId, delta })
      pendingDeltas = new Map()
    }
    const socket = new Socket(
      (message) => {
        if (message.type === 'stream') {
          pendingDeltas.set(message.tabId, (pendingDeltas.get(message.tabId) ?? '') + message.delta)
          frame ||= requestAnimationFrame(flush)
          return
        }
        if (isTerminalEvent(message)) {
          emitTerminalEvent(message)
          return
        }
        // 順序を保つため、ほかのメッセージより先に溜まっている差分を反映する
        if (pendingDeltas.size > 0) flush()
        if (message.type === 'error') showError(message.message)
        dispatch(message)
      },
      (connected) => {
        if (!connected) subscribed.current.clear()
        dispatch({ type: 'connection', connected })
      }
    )
    socket.connect()
    socketRef.current = socket
    return () => {
      cancelAnimationFrame(frame)
      socket.dispose()
    }
  }, [showError])

  // まだ状態を受け取っていないタブのスナップショット（履歴＋実行中の状態）を取り寄せる
  useEffect(() => {
    if (!state.connected) return
    for (const tab of state.tabs) {
      if (subscribed.current.has(tab.id)) continue
      if (socketRef.current?.send({ type: 'subscribe', tabId: tab.id })) {
        subscribed.current.add(tab.id)
      }
    }
  }, [state.tabs, state.connected])

  // 同じリポジトリのタブの応答が終わったら、ファイルが変わっている可能性があるのでツリーを再読込する
  useEffect(() => {
    let finished = false
    for (const [id, live] of Object.entries(state.live)) {
      const tab = state.tabs.find((t) => t.id === id)
      if (prevBusy.current[id] && !live.busy && tab?.repo === activeTab?.repo) finished = true
      prevBusy.current[id] = live.busy
    }
    if (finished) setTreeRefresh((n) => n + 1)
  }, [state.live, state.tabs, activeTab?.repo])

  useEffect(() => {
    if (activeTab) storage.set('activeTabId', activeTab.id)
  }, [activeTab])

  useEffect(() => {
    storage.set('drafts', JSON.stringify(drafts))
  }, [drafts])

  const setDraft = (tabId: string, value: string) =>
    setDrafts((prev) => ({ ...prev, [tabId]: value }))

  const newTab = () => {
    const repo = activeTab?.repo ?? repos.find((r) => r.id !== '.')?.id ?? '.'
    api
      .createTab({ repo, permissionMode: activeTab?.permissionMode })
      .then((tab) => setActiveTabId(tab.id), showError)
  }

  // 右クリックメニューの「他のタブを閉じる」などでは、複数のタブをまとめて閉じる
  const closeTabs = (ids: string[]) => {
    if (ids.length === 0) return
    const busy = ids.filter((id) => state.live[id]?.busy).length
    if (
      busy > 0 &&
      !window.confirm(
        ids.length === 1
          ? '応答中です。中断してタブを閉じますか？'
          : `応答中のタブが ${busy} 件あります。中断して閉じますか？`
      )
    ) {
      return
    }
    const closing = new Set(ids)
    // 表示中のタブを閉じるときは、残るタブのうち右側で最も近いもの（無ければ左側）に先に移る。
    // 閉じ終わるのを待つと、先に届くタブ一覧の通知で表示中のタブが消え、閉じている途中の先頭のタブが一瞬表示される
    if (activeTab && closing.has(activeTab.id)) {
      const index = state.tabs.findIndex((t) => t.id === activeTab.id)
      const next =
        state.tabs.slice(index + 1).find((t) => !closing.has(t.id)) ??
        state.tabs.slice(0, Math.max(index, 0)).findLast((t) => !closing.has(t.id)) ??
        null
      setActiveTabId(next?.id ?? null)
    }
    void Promise.allSettled(ids.map((id) => api.closeTab(id))).then((results) => {
      const closed = new Set(ids.filter((_, i) => results[i]?.status === 'fulfilled'))
      setDrafts((prev) => omitKeys(prev, closed))
      setDraftImages((prev) => omitKeys(prev, closed))
      const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected')
      if (failed) showError(failed.reason)
    })
  }

  // ドラッグで並べ替えた順は先に画面へ反映し、保存に失敗したら元の並びに戻す
  const reorderTabs = (ids: string[]) => {
    const previous = state.tabs.map((t) => t.id)
    // まだタブを選んでいない（先頭のタブを代わりに表示している）ときも、並べ替えで先頭が変わって表示中のタブが切り替わらないようにする
    if (activeTab) setActiveTabId(activeTab.id)
    dispatch({ type: 'reorder_tabs', ids })
    api.reorderTabs(ids).catch((error: unknown) => {
      dispatch({ type: 'reorder_tabs', ids: previous })
      showError(error)
    })
  }

  const openPastSession = (session: PastSession) => {
    if (session.openTabId) {
      setActiveTabId(session.openTabId)
      return
    }
    if (!activeTab) return
    api
      .createTab({
        repo: activeTab.repo,
        sessionId: session.sessionId,
        permissionMode: activeTab.permissionMode,
      })
      .then((tab) => setActiveTabId(tab.id), showError)
  }

  const send = () => {
    if (!activeTab) return
    const tabId = activeTab.id
    const text = (drafts[tabId] ?? '').trim()
    const images = draftImages[tabId] ?? []
    if (!text && images.length === 0) return
    const message: ClientMessage = {
      type: 'send',
      tabId,
      text,
      ...(images.length > 0
        ? { images: images.map(({ mediaType, data }) => ({ mediaType, data })) }
        : {}),
    }
    if (!socketRef.current?.send(message)) {
      showError('サーバーに接続していません')
      return
    }
    setDraft(tabId, '')
    setDraftImages(({ [tabId]: _, ...rest }) => rest)
  }

  // 貼り付け・ドロップ・ファイル選択で添付した画像を、送れる大きさに整えてから下書きに加える
  const addImages = (tabId: string, files: File[]) => {
    const room = MAX_IMAGES_PER_MESSAGE - (draftImagesRef.current[tabId]?.length ?? 0)
    const tooMany = files.length > room
    void Promise.allSettled(files.slice(0, Math.max(0, room)).map(prepareImage)).then((results) => {
      const added = results.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []))
      if (added.length > 0) {
        setDraftImages((prev) => ({
          ...prev,
          [tabId]: [...(prev[tabId] ?? []), ...added].slice(0, MAX_IMAGES_PER_MESSAGE),
        }))
      }
      const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected')
      if (failed) showError(failed.reason)
      else if (tooMany) showError(`画像は1回に ${MAX_IMAGES_PER_MESSAGE} 枚まで添付できます`)
    })
  }

  const removeImage = (tabId: string, key: number) =>
    setDraftImages((prev) => ({
      ...prev,
      [tabId]: (prev[tabId] ?? []).filter((image) => image.key !== key),
    }))

  const interrupt = useCallback(() => {
    if (!activeTab || !activeLive?.busy) return
    socketRef.current?.send({ type: 'interrupt', tabId: activeTab.id })
  }, [activeTab, activeLive?.busy])

  const sendMessage = useCallback(
    (message: ClientMessage) => socketRef.current?.send(message) ?? false,
    []
  )

  const toggleTerminal = useCallback(() => {
    if (terminalOpen) {
      setTerminalOpen(false)
      requestAnimationFrame(() => textareaRef.current?.focus())
    } else {
      setTerminalOpen(true)
      setTerminalFocus((n) => n + 1)
    }
  }, [terminalOpen])

  useEffect(() => {
    storage.set('terminalOpen', terminalOpen ? '1' : '0')
  }, [terminalOpen])

  // ドラッグ中は毎回書き込まず、止まってから保存する
  useEffect(() => {
    const timer = window.setTimeout(
      () => storage.set('terminalHeight', String(terminalHeight)),
      300
    )
    return () => window.clearTimeout(timer)
  }, [terminalHeight])

  // ⌘J でターミナルを開閉する（ターミナルにフォーカスがあるときも効くよう capture で受ける）
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!e.metaKey || e.shiftKey || e.altKey || e.ctrlKey || e.key.toLowerCase() !== 'j') return
      e.preventDefault()
      e.stopPropagation()
      toggleTerminal()
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [toggleTerminal])

  // Esc で応答を中断する。IME 変換中・1行入力欄・セレクト・ターミナル内での Esc は対象外
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing || e.keyCode === 229 || e.defaultPrevented) return
      const target = e.target as HTMLElement | null
      const tag = target?.tagName
      if (tag === 'INPUT' || tag === 'SELECT' || target?.closest('.xterm')) return
      if (!activeLive?.busy) return
      e.preventDefault()
      interrupt()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [activeLive?.busy, interrupt])

  const respond = (requestId: string, decision: PermissionDecision) => {
    if (!activeTab) return
    socketRef.current?.send({
      type: 'permission_response',
      tabId: activeTab.id,
      requestId,
      decision,
    })
  }

  const updateActiveTab = (patch: Parameters<typeof api.updateTab>[1]) => {
    if (activeTab) api.updateTab(activeTab.id, patch).catch(showError)
  }

  const insertPath = (path: string) => {
    if (!activeTab) return
    const el = textareaRef.current
    const current = drafts[activeTab.id] ?? ''
    const start = el?.selectionStart ?? current.length
    const end = el?.selectionEnd ?? start
    const before = current.slice(0, start)
    const mention = `${before && !/\s$/.test(before) ? ' ' : ''}@${/\s/.test(path) ? `"${path}"` : path} `
    setDraft(activeTab.id, before + mention + current.slice(end))
    requestAnimationFrame(() => {
      const pos = (before + mention).length
      el?.focus()
      el?.setSelectionRange(pos, pos)
    })
  }

  const copy = (text: string, message = 'コピーしました') => {
    copyText(text).then(() => setToast(message), showError)
  }

  const startResize = (e: ReactPointerEvent<HTMLDivElement>) => {
    const widthAt = (ev: PointerEvent) =>
      Math.min(MAX_LEFT_WIDTH, Math.max(MIN_LEFT_WIDTH, ev.clientX))
    startDrag(
      e,
      (ev) => setLeftWidth(widthAt(ev)),
      (ev) => storage.set('leftWidth', String(widthAt(ev)))
    )
  }

  const repoLocked = Boolean(activeTab?.sessionId || activeLive?.items.length)
  const repoName = repos.find((r) => r.id === activeTab?.repo)?.name ?? activeTab?.repo ?? ''

  return (
    <div className="app" style={{ gridTemplateColumns: `${leftWidth}px 5px minmax(0, 1fr)` }}>
      <aside className="sidebar">
        <div className="sidebar-header">
          <select
            className="repo-select"
            value={activeTab?.repo ?? ''}
            disabled={!activeTab || repoLocked}
            title={
              repoLocked
                ? 'セッション開始後はリポジトリを変更できません（新しいタブで開いてください）'
                : 'このセッションで作業するリポジトリ'
            }
            onChange={(e) => updateActiveTab({ repo: e.target.value })}
          >
            {!activeTab && <option value="">リポジトリ</option>}
            {/* 再読込でタブのリポジトリが一覧から消えても、先頭の選択肢が選ばれているように見せない */}
            {activeTab && repos.length > 0 && !repos.some((repo) => repo.id === activeTab.repo) && (
              <option value={activeTab.repo}>{activeTab.repo}（見つかりません）</option>
            )}
            {repos.map((repo) => (
              <option key={repo.id} value={repo.id}>
                {repo.name}
              </option>
            ))}
          </select>
          <button
            className="icon-button"
            title="リポジトリ一覧とファイルツリーを再読込"
            onClick={() => {
              loadRepos()
              setTreeRefresh((n) => n + 1)
            }}
          >
            <RefreshIcon />
          </button>
        </div>
        {activeTab ? (
          <FileTree
            key={activeTab.repo}
            repo={activeTab.repo}
            refreshKey={treeRefresh}
            onInsertPath={insertPath}
            onError={showError}
            onNotice={setToast}
          />
        ) : (
          <div className="tree-message">セッションを開くとファイルが表示されます</div>
        )}
        <UsagePanel
          usage={state.usage}
          connected={state.connected}
          onRefresh={() => socketRef.current?.send({ type: 'refresh_usage' })}
        />
      </aside>
      <div className="splitter" onPointerDown={startResize} />
      <main className="main">
        {!state.connected && <div className="banner">サーバーに接続しています…</div>}
        <TabBar
          tabs={state.tabs}
          live={state.live}
          activeTabId={activeTab?.id ?? null}
          onSelect={setActiveTabId}
          onClose={closeTabs}
          onRename={(id, title) => api.updateTab(id, { title }).catch(showError)}
          onReorder={reorderTabs}
          onNew={newTab}
        >
          <HistoryMenu
            repo={activeTab?.repo ?? null}
            repoName={repoName}
            onOpen={openPastSession}
          />
        </TabBar>
        {activeTab ? (
          <ChatPane
            tab={activeTab}
            live={activeLive}
            repoDir={repoDir}
            connected={state.connected}
            draft={drafts[activeTab.id] ?? ''}
            draftImages={draftImages[activeTab.id] ?? NO_IMAGES}
            textareaRef={textareaRef}
            onDraftChange={(value) => setDraft(activeTab.id, value)}
            onAddImages={(files) => addImages(activeTab.id, files)}
            onRemoveImage={(key) => removeImage(activeTab.id, key)}
            onPreviewImage={setViewerSrc}
            onNotice={setToast}
            onSend={send}
            onInterrupt={interrupt}
            onRespond={respond}
            onRename={(title) => updateActiveTab({ title })}
            onModeChange={(permissionMode: PermissionModeOption) =>
              updateActiveTab({ permissionMode })
            }
            onCopy={copy}
            terminalOpen={terminalOpen}
            terminalHeight={terminalHeight}
            terminalFocusSignal={terminalFocus}
            onToggleTerminal={toggleTerminal}
            onTerminalHeightChange={setTerminalHeight}
            send={sendMessage}
          />
        ) : (
          <div className="empty-state">
            <p>開いているセッションはありません</p>
            <button className="primary" onClick={newTab} disabled={repos.length === 0}>
              新しいセッションを開始
            </button>
          </div>
        )}
      </main>
      {toast && (
        <div className="toast" onClick={() => setToast(null)}>
          {toast}
        </div>
      )}
      {viewerSrc && <ImageViewer src={viewerSrc} onClose={closeViewer} />}
    </div>
  )
}
