import { useEffect } from 'react'

interface Props {
  src: string
  onClose: () => void
}

// 添付画像の拡大表示。クリックか Esc で閉じる（表示中の Esc は応答の中断に回さない）
export function ImageViewer({ src, onClose }: Props) {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopPropagation()
      onClose()
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [onClose])

  return (
    <div className="image-viewer" title="クリックか Esc で閉じる" onClick={onClose}>
      <img src={src} alt="添付画像" />
    </div>
  )
}
