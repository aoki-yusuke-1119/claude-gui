import {
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'

import { orderTabs, type TabInfo } from '../shared/protocol'

// これより動かしたらクリックではなくドラッグとみなす
const DRAG_THRESHOLD = 4
// タブ列の端からこの幅に入ったら、隠れているタブの方へ自動でスクロールする
const SCROLL_EDGE = 32
const MAX_SCROLL_SPEED = 16

interface Session {
  id: string
  pointerId: number
  startX: number
  clientX: number
  // つかんだ位置とタブの左端の距離
  grab: number
  // ドラッグ中のタブに今かけている translateX
  offset: number
  started: boolean
  frame: number
  // 端から離れたことがあるか。端の近くでつかんだタブを動かし始めただけで、勝手にスクロールしないようにする
  scrollReady: boolean
}

// タブをドラッグして並べ替える。並びが変わったまま離したら onReorder に新しい順の id を渡す
export function useTabDrag(
  tabs: TabInfo[],
  containerRef: RefObject<HTMLDivElement | null>,
  onReorder: (ids: string[]) => void
) {
  const [drag, setDrag] = useState<{ id: string; order: string[] } | null>(null)
  const order = useRef<string[]>([])
  const session = useRef<Session | null>(null)
  const elements = useRef(new Map<string, HTMLElement>())
  const ignoreClick = useRef(false)
  const cancel = useRef<(() => void) | null>(null)
  const latest = useRef({ tabs, onReorder })
  latest.current = { tabs, onReorder }

  // ドラッグ中のタブをポインタに追従させ、ほかのタブの中央を越えたら並びを入れ替える
  const follow = useCallback(() => {
    const s = session.current
    const container = containerRef.current
    const el = s && elements.current.get(s.id)
    if (!s?.started || !container || !el) return
    const box = container.getBoundingClientRect()
    const rect = el.getBoundingClientRect()
    const left = Math.min(Math.max(s.clientX - s.grab, box.left), box.right - rect.width)
    s.offset += left - rect.left
    el.style.transform = `translateX(${s.offset}px)`
    const center = left + rect.width / 2
    const others = order.current.filter((id) => id !== s.id)
    const index = others.filter((id) => {
      const r = elements.current.get(id)?.getBoundingClientRect()
      return r !== undefined && r.left + r.width / 2 < center
    }).length
    const next = [...others.slice(0, index), s.id, ...others.slice(index)]
    if (next.some((id, i) => id !== order.current[i])) {
      order.current = next
      setDrag({ id: s.id, order: next })
    }
  }, [containerRef])

  // 並びが変わって DOM の位置が動いたら、描画される前にドラッグ中のタブの位置を合わせ直す
  useLayoutEffect(() => {
    if (drag) follow()
  }, [drag, follow])

  useEffect(() => () => cancel.current?.(), [])

  const onPointerDown = (e: ReactPointerEvent<HTMLElement>, id: string) => {
    ignoreClick.current = false
    if (e.button !== 0 || session.current) return
    // 閉じるボタンや名前の入力欄から始まった操作はドラッグにしない
    if (e.target instanceof Element && e.target.closest('button, input')) return
    const container = containerRef.current
    if (!container) return
    const s: Session = {
      id,
      pointerId: e.pointerId,
      startX: e.clientX,
      clientX: e.clientX,
      grab: e.clientX - e.currentTarget.getBoundingClientRect().left,
      offset: 0,
      started: false,
      frame: 0,
      scrollReady: false,
    }
    session.current = s

    const tick = () => {
      const box = container.getBoundingClientRect()
      const over =
        s.clientX < box.left + SCROLL_EDGE
          ? s.clientX - (box.left + SCROLL_EDGE)
          : s.clientX > box.right - SCROLL_EDGE
            ? s.clientX - (box.right - SCROLL_EDGE)
            : 0
      if (over === 0) s.scrollReady = true
      // 端の近くでつかんだときは、いったん端から離れるか、つかんだ位置より端の側へ動かしてからスクロールする
      if (over !== 0 && (s.scrollReady || Math.sign(over) === Math.sign(s.clientX - s.startX))) {
        container.scrollLeft +=
          Math.sign(over) * Math.min(MAX_SCROLL_SPEED, Math.ceil(Math.abs(over) / 2))
      }
      follow()
      s.frame = requestAnimationFrame(tick)
    }

    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== s.pointerId) return
      s.clientX = ev.clientX
      if (s.started || Math.abs(ev.clientX - s.startX) < DRAG_THRESHOLD) return
      s.started = true
      order.current = latest.current.tabs.map((t) => t.id)
      setDrag({ id, order: order.current })
      // つかんだタブは並べ替えで DOM 上の位置が変わるので、動かないタブ列でポインタをとらえる
      container.setPointerCapture(s.pointerId)
      s.frame = requestAnimationFrame(tick)
    }

    const finish = (commit: boolean) => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onCancel)
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('blur', onCancel)
      cancelAnimationFrame(s.frame)
      session.current = null
      cancel.current = null
      if (!s.started) return
      if (container.hasPointerCapture(s.pointerId)) container.releasePointerCapture(s.pointerId)
      const el = elements.current.get(s.id)
      if (el) el.style.transform = ''
      // 離したときのクリックでタブが切り替わらないようにする
      ignoreClick.current = true
      setDrag(null)
      const { tabs: current, onReorder: save } = latest.current
      const ids = orderTabs(current, order.current).map((t) => t.id)
      if (commit && ids.some((tabId, i) => tabId !== current[i].id)) save(ids)
    }
    const onUp = (ev: PointerEvent) => {
      if (ev.pointerId === s.pointerId) finish(true)
    }
    const onCancel = () => finish(false)
    // Esc はドラッグの取り消しだけにして、応答の中断には使わせない
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key !== 'Escape' || !s.started) return
      ev.preventDefault()
      ev.stopPropagation()
      finish(false)
    }

    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onCancel)
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('blur', onCancel)
    cancel.current = onCancel
  }

  return {
    tabs: drag ? orderTabs(tabs, drag.order) : tabs,
    draggingId: drag?.id ?? null,
    onPointerDown,
    register: (id: string) => (el: HTMLElement | null) => {
      if (el) elements.current.set(id, el)
      else elements.current.delete(id)
    },
    shouldIgnoreClick: () => ignoreClick.current,
  }
}
