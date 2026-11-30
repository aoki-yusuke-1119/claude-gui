import { type RefObject, useLayoutEffect, useRef, useState } from 'react'

import { hasFiles } from '../dropFiles'
import { type DraftImage, imageDataUrl, isImageFile, pastedImages } from '../images'
import { CloseIcon, ImageIcon } from './icons'
import { useSlashCommandMenu } from './SlashCommandMenu'

interface Props {
  repo: string
  value: string
  images: DraftImage[]
  busy: boolean
  connected: boolean
  textareaRef: RefObject<HTMLTextAreaElement | null>
  onChange: (value: string) => void
  onAddImages: (files: File[]) => void
  onRemoveImage: (key: number) => void
  onPreviewImage: (src: string) => void
  onNotice: (message: string) => void
  onSend: () => void
  onInterrupt: () => void
  terminalOpen: boolean
  onToggleTerminal: () => void
}

// Slack と同じく Enter は改行、⌘+Enter（Windows/Linux では Ctrl+Enter）で送信する
export function Composer({
  repo,
  value,
  images,
  busy,
  connected,
  textareaRef,
  onChange,
  onAddImages,
  onRemoveImage,
  onPreviewImage,
  onNotice,
  onSend,
  onInterrupt,
  terminalOpen,
  onToggleTerminal,
}: Props) {
  useLayoutEffect(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${el.scrollHeight}px`
  }, [value, textareaRef])

  const [focused, setFocused] = useState(false)
  const [dragOver, setDragOver] = useState(false)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const slash = useSlashCommandMenu({ repo, value, focused, onPick: onChange })

  const addFiles = (files: File[]) => {
    const imageFiles = files.filter(isImageFile)
    if (imageFiles.length > 0) onAddImages(imageFiles)
    if (imageFiles.length < files.length) {
      onNotice(
        '画像以外のファイルは添付できません（ファイルツリーにドロップするとリポジトリにコピーできます）'
      )
    }
  }

  return (
    <div
      className={`composer${dragOver ? ' drag-over' : ''}`}
      onDragOver={(e) => {
        if (!hasFiles(e.dataTransfer)) return
        e.preventDefault()
        e.dataTransfer.dropEffect = 'copy'
        setDragOver(true)
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragOver(false)
      }}
      onDrop={(e) => {
        if (!hasFiles(e.dataTransfer)) return
        e.preventDefault()
        setDragOver(false)
        addFiles([...e.dataTransfer.files])
      }}
    >
      <div className="composer-input">
        {slash.menu}
        {images.length > 0 && (
          <div className="composer-images">
            {images.map((image) => {
              const src = imageDataUrl(image)
              return (
                <div key={image.key} className="composer-image">
                  <img
                    src={src}
                    alt={image.name}
                    title={`${image.name}（${image.width}×${image.height}）クリックで拡大`}
                    onClick={() => onPreviewImage(src)}
                  />
                  <button
                    className="composer-image-remove"
                    title="添付を外す"
                    onClick={() => onRemoveImage(image.key)}
                  >
                    <CloseIcon />
                  </button>
                </div>
              )
            })}
          </div>
        )}
        <textarea
          ref={textareaRef}
          value={value}
          rows={3}
          placeholder={busy ? '応答中でも送信できます（応答後に処理されます）' : 'メッセージを入力'}
          onChange={(e) => onChange(e.target.value)}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          onPaste={(e) => {
            const files = pastedImages(e.clipboardData)
            if (files.length === 0) return
            e.preventDefault()
            onAddImages(files)
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return
            if (slash.handleKeyDown(e)) return
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
              e.preventDefault()
              onSend()
            }
          }}
        />
      </div>
      <div className="composer-footer">
        <span className="hint">
          <kbd>⌘</kbd>+<kbd>Enter</kbd> 送信 · <kbd>Esc</kbd> 中断 · 先頭の <kbd>/</kbd> でコマンド
          · ファイルをクリックで <code>@パス</code> を挿入 · 画像は貼り付け・ドロップで添付
        </span>
        {!connected && <span className="hint error">サーバーに接続していません</span>}
        <button
          className="composer-button"
          title="画像を添付（貼り付け・ドロップでも添付できます）"
          onClick={() => fileInputRef.current?.click()}
        >
          <ImageIcon />
          画像
        </button>
        <input
          ref={fileInputRef}
          type="file"
          accept="image/*"
          multiple
          hidden
          onChange={(e) => {
            const files = [...(e.target.files ?? [])]
            // 同じファイルを続けて選んでも change が起きるよう空にしておく
            e.target.value = ''
            if (files.length > 0) addFiles(files)
          }}
        />
        <button
          className={`composer-button${terminalOpen ? ' active' : ''}`}
          title="ターミナルを開く／閉じる"
          onClick={onToggleTerminal}
        >
          ターミナル <kbd>⌘J</kbd>
        </button>
        {busy && (
          <button className="danger" onClick={onInterrupt}>
            中断
          </button>
        )}
        <button
          className="primary"
          disabled={(!value.trim() && images.length === 0) || !connected}
          onClick={onSend}
        >
          送信
        </button>
      </div>
    </div>
  )
}
