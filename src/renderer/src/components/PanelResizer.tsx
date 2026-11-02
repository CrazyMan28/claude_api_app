import { useRef } from 'react'

export { DEFAULT_PANEL_WIDTH, clampPanel } from '../panelWidth'

interface Props {
  width: number
  active: boolean
  onStart(): void
  onResize(width: number): void
  onEnd(width: number): void
  onReset(): void
}

/** Drag handle on the side panel's left edge: drag to resize, double-click to reset. */
export function PanelResizer({ width, active, onStart, onResize, onEnd, onReset }: Props) {
  const drag = useRef<{ x: number; w: number; last: number } | null>(null)
  return (
    <div
      className={`panel-resizer ${active ? 'on' : ''}`}
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize side panel"
      aria-valuenow={width}
      title="Drag to resize · double-click to reset"
      data-testid="panel-resizer"
      onPointerDown={(e) => {
        if (e.button !== 0) return
        e.preventDefault()
        e.currentTarget.setPointerCapture(e.pointerId)
        drag.current = { x: e.clientX, w: width, last: width }
        document.body.classList.add('col-resizing')
        onStart()
      }}
      onPointerMove={(e) => {
        const d = drag.current
        if (!d) return
        // the panel grows to the left: moving the pointer left widens it
        d.last = d.w + (d.x - e.clientX)
        onResize(d.last)
      }}
      onPointerUp={(e) => {
        const d = drag.current
        if (!d) return
        drag.current = null
        e.currentTarget.releasePointerCapture(e.pointerId)
        document.body.classList.remove('col-resizing')
        onEnd(d.last)
      }}
      onPointerCancel={() => {
        const d = drag.current
        drag.current = null
        document.body.classList.remove('col-resizing')
        if (d) onEnd(d.last)
      }}
      onDoubleClick={onReset}
      onKeyDown={(e) => {
        if (e.key === 'ArrowLeft') onEnd(width + 20)
        if (e.key === 'ArrowRight') onEnd(width - 20)
      }}
      tabIndex={0}
    />
  )
}
