import { type ReactNode, useCallback, useRef, useState } from 'react'

import type { TabInfo, TabLiveState } from '../../shared/protocol'
import { useTabDrag } from '../tabDrag'
import { ContextMenu, type MenuItem } from './ContextMenu'
import { EditableTitle } from './EditableTitle'
import { CloseIcon, PlusIcon } from './icons'

export function displayTitle(tab: TabInfo): string {
  return tab.title ?? '新しいセッション'
}

interface Props {
  tabs: TabInfo[]
  live: Record<string, TabLiveState>
  activeTabId: string | null
  onSelect: (id: string) => void
  // 右クリックメニューからまとめて閉じるときは複数の id を渡す
  onClose: (ids: string[]) => void
  onRename: (id: string, title: string) => void
  // ドラッグで並べ替えたときに、新しい順の id を渡す
  onReorder: (ids: string[]) => void
  onNew: () => void
  children?: ReactNode
}

export function TabBar({
  tabs,
  live,
  activeTabId,
  onSelect,
  onClose,
  onRename,
  onReorder,
  onNew,
  children,
}: Props) {
  const tabsRef = useRef<HTMLDivElement>(null)
  const drag = useTabDrag(tabs, tabsRef, onReorder)
  const [menu, setMenu] = useState<{ x: number; y: number; tabId: string } | null>(null)
  const closeMenu = useCallback(() => setMenu(null), [])
  // メニューを開いている間に別の操作でタブが閉じられたら、メニューも出さない
  const menuIndex = menu ? tabs.findIndex((t) => t.id === menu.tabId) : -1

  // タブが多くて端のタブが見えないときも、見えているタブから他のタブをまとめて閉じられるようにする
  const menuItems = (index: number): MenuItem[] => {
    const ids = (list: TabInfo[]) => list.map((t) => t.id)
    const others = tabs.filter((_, i) => i !== index)
    const right = tabs.slice(index + 1)
    const left = tabs.slice(0, index)
    return [
      { label: 'タブを閉じる', onSelect: () => onClose([tabs[index].id]) },
      {
        label: '他のタブを閉じる',
        separatorBefore: true,
        disabled: others.length === 0,
        onSelect: () => onClose(ids(others)),
      },
      {
        label: '右側のタブを閉じる',
        disabled: right.length === 0,
        onSelect: () => onClose(ids(right)),
      },
      {
        label: '左側のタブを閉じる',
        disabled: left.length === 0,
        onSelect: () => onClose(ids(left)),
      },
    ]
  }

  return (
    <div className="tabbar">
      <div ref={tabsRef} className={`tabs${drag.draggingId ? ' dragging' : ''}`} role="tablist">
        {drag.tabs.map((tab) => {
          const state = live[tab.id]
          const status = state?.pending.length ? 'attention' : state?.busy ? 'busy' : 'idle'
          return (
            <div
              key={tab.id}
              ref={drag.register(tab.id)}
              role="tab"
              aria-selected={tab.id === activeTabId}
              className={`tab${tab.id === activeTabId ? ' active' : ''}${menu?.tabId === tab.id ? ' menu-open' : ''}${drag.draggingId === tab.id ? ' dragging' : ''}`}
              onPointerDown={(e) => drag.onPointerDown(e, tab.id)}
              onClick={() => !drag.shouldIgnoreClick() && onSelect(tab.id)}
              onAuxClick={(e) => e.button === 1 && onClose([tab.id])}
              onContextMenu={(e) => {
                e.preventDefault()
                setMenu({ x: e.clientX, y: e.clientY, tabId: tab.id })
              }}
            >
              <span
                className={`tab-status ${status}`}
                title={
                  status === 'attention' ? '確認待ち' : status === 'busy' ? '応答中' : undefined
                }
              />
              <EditableTitle
                className="tab-title"
                value={displayTitle(tab)}
                onSave={(title) => onRename(tab.id, title)}
              />
              <button
                className="tab-close"
                title="タブを閉じる（セッション履歴は残ります）"
                onClick={(e) => {
                  e.stopPropagation()
                  onClose([tab.id])
                }}
              >
                <CloseIcon />
              </button>
            </div>
          )
        })}
      </div>
      <button className="icon-button" title="新しいセッション" onClick={onNew}>
        <PlusIcon />
      </button>
      {children}
      {menu && menuIndex >= 0 && (
        <ContextMenu x={menu.x} y={menu.y} items={menuItems(menuIndex)} onClose={closeMenu} />
      )}
    </div>
  )
}
