import { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowUp, CornerDownLeft, Play, Square, TerminalSquare } from 'lucide-react'
import type { SlashCommandInfo } from '@shared/types'

interface Props {
  running: boolean
  disabledReason: string | null
  canContinue: boolean
  onSend(text: string): void
  onStop(): void
  onContinue(): void
  focusKey: string
  commands?: SlashCommandInfo[]
  stopTitle?: string
}

export function Composer({ running, disabledReason, canContinue, onSend, onStop, onContinue, focusKey, commands = [], stopTitle }: Props) {
  const [text, setText] = useState('')
  const [pick, setPick] = useState(0)
  const [dismissed, setDismissed] = useState(false)
  const ref = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    ref.current?.focus()
  }, [focusKey])

  useEffect(() => {
    const el = ref.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 260)}px`
  }, [text])

  // "/name" being typed (no space yet): suggest matching slash commands
  const suggestions = useMemo(() => {
    const m = /^\/([A-Za-z0-9:._-]*)$/.exec(text)
    if (!m || dismissed || !commands.length) return []
    const q = m[1]!.toLowerCase()
    return commands.filter((c) => c.name.toLowerCase().includes(q) || (c.name.split(':').pop() ?? '').toLowerCase().startsWith(q)).slice(0, 8)
  }, [text, commands, dismissed])

  useEffect(() => setPick(0), [suggestions.length])

  const send = (): void => {
    if (running || disabledReason || !text.trim()) return
    onSend(text)
    setText('')
    setDismissed(false)
  }

  const complete = (c: SlashCommandInfo): void => {
    setText(`/${c.name} `)
    ref.current?.focus()
  }

  return (
    <div className="composer">
      {suggestions.length > 0 && (
        <div className="slash-menu" role="listbox" data-testid="slash-menu">
          {suggestions.map((c, i) => (
            <button key={c.name} className={`slash-item ${i === pick ? 'on' : ''}`} role="option" aria-selected={i === pick} onMouseDown={(e) => (e.preventDefault(), complete(c))}>
              <TerminalSquare size={13} />
              <code>/{c.name}</code>
              {c.argumentHint && <span className="muted">{c.argumentHint}</span>}
              <span className="muted truncate grow">{c.description}</span>
            </button>
          ))}
        </div>
      )}
      <textarea
        ref={ref}
        rows={1}
        value={text}
        placeholder={disabledReason ?? (running ? 'Claude is working… (you can type your next message)' : commands.length ? 'Ask Claude to build, fix, explain or refactor… (/ for commands)' : 'Ask Claude to build, fix, explain or refactor…')}
        onChange={(e) => {
          setText(e.target.value)
          if (!e.target.value.startsWith('/')) setDismissed(false)
        }}
        onKeyDown={(e) => {
          if (suggestions.length) {
            if (e.key === 'ArrowDown') return (e.preventDefault(), setPick((p) => (p + 1) % suggestions.length))
            if (e.key === 'ArrowUp') return (e.preventDefault(), setPick((p) => (p - 1 + suggestions.length) % suggestions.length))
            if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) return (e.preventDefault(), complete(suggestions[pick]!))
            if (e.key === 'Escape') return (e.preventDefault(), setDismissed(true))
          }
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && !window.forge.mobile) {
            e.preventDefault()
            send()
          }
          if (e.key === 'Escape' && running) onStop()
        }}
      />
      <div className="composer-bar">
        <div className="composer-hint">
          <span>
            <kbd>Enter</kbd> send · <kbd>Shift</kbd>+<kbd>Enter</kbd> newline{running ? <> · <kbd>Esc</kbd> stop</> : null}
          </span>
        </div>
        {canContinue && !running && (
          <button className="btn" onClick={onContinue} title="Let Claude continue where it stopped">
            <Play size={14} /> Continue
          </button>
        )}
        {running ? (
          <button className="send-btn stop" onClick={onStop} title={stopTitle ?? 'Stop (Esc)'}>
            <Square size={14} fill="currentColor" />
          </button>
        ) : (
          <button className="send-btn" disabled={!!disabledReason || !text.trim()} onClick={send} title="Send (Enter)">
            {text.includes('\n') ? <CornerDownLeft size={16} /> : <ArrowUp size={17} />}
          </button>
        )}
      </div>
    </div>
  )
}
