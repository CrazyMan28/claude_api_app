import { useState } from 'react'
import { motion } from 'framer-motion'
import { Check, Loader2, MessageCircleQuestion, Send, X } from 'lucide-react'
import type { PendingQuestion, QuestionAnswer, QuestionItem } from '@shared/types'
import { cleanErr, primaryModifier } from '../lib'

interface Draft {
  selected: string[]
  otherOn: boolean
  other: string
  text: string
}

function missing(q: QuestionItem, d: Draft): boolean {
  if (!q.required) return false
  if (q.type === 'text') return !d.text.trim()
  return d.selected.length === 0 && !(d.otherOn && d.other.trim())
}

export function QuestionCard({ question, onSubmit, onCancel }: { question: PendingQuestion; onSubmit(a: QuestionAnswer[]): Promise<void>; onCancel(): Promise<void> }) {
  const [drafts, setDrafts] = useState<Record<string, Draft>>(() => Object.fromEntries(question.questions.map((q) => [q.id, { selected: [], otherOn: false, other: '', text: '' }])))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [tried, setTried] = useState(false)

  const set = (id: string, patch: Partial<Draft>): void => setDrafts((d) => ({ ...d, [id]: { ...d[id]!, ...patch } }))
  const incomplete = question.questions.filter((q) => missing(q, drafts[q.id]!))
  const n = question.questions.length

  const submit = async (): Promise<void> => {
    setTried(true)
    if (busy || incomplete.length) return
    setBusy(true)
    setError(null)
    try {
      await onSubmit(
        question.questions.map((q) => {
          const d = drafts[q.id]!
          if (q.type === 'text') return { id: q.id, selected: [], ...(d.text.trim() ? { text: d.text.trim() } : {}) }
          return { id: q.id, selected: d.selected, ...(d.otherOn && d.other.trim() ? { other: d.other.trim() } : {}) }
        })
      )
    } catch (e) {
      setError(cleanErr(e))
      setBusy(false)
    }
  }

  return (
    <motion.div
      className="question-card"
      data-testid="question-card"
      initial={{ opacity: 0, y: 14, scale: 0.98 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={{ opacity: 0, y: 10 }}
      transition={{ type: 'spring', stiffness: 380, damping: 30 }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && primaryModifier(e, window.forge.platform) && !e.altKey) {
          e.preventDefault()
          void submit()
        }
      }}
    >
      <div className="question-head">
        <MessageCircleQuestion size={18} />
        <span className="grow">Claude has {n === 1 ? 'a question' : `${n} questions`} for you</span>
        <span className="muted" style={{ fontSize: 12 }}>
          The run continues once you answer{window.forge.mobile ? '' : ' (here or on your phone)'}
        </span>
      </div>
      <div className="question-list">
        {question.questions.map((q, qi) => {
          const d = drafts[q.id]!
          const bad = tried && missing(q, d)
          return (
            <fieldset key={q.id} className={`question ${bad ? 'bad' : ''}`}>
              <legend>
                <span className="q-chip">{q.header}</span>
                <span className="q-text">
                  {n > 1 ? `${qi + 1}. ` : ''}
                  {q.question}
                  {!q.required && <span className="muted"> (optional)</span>}
                </span>
              </legend>
              {q.description && <div className="q-desc">{q.description}</div>}
              {q.type === 'text' ? (
                <textarea className="input q-textarea" rows={3} placeholder={q.placeholder ?? 'Type your answer'} value={d.text} onChange={(e) => set(q.id, { text: e.target.value })} disabled={busy} />
              ) : (
                <div className="q-options" role={q.type === 'single' ? 'radiogroup' : 'group'}>
                  {q.options.map((o) => {
                    const on = d.selected.includes(o.label)
                    return (
                      <label key={o.label} className={`q-option ${on ? 'on' : ''}`}>
                        <input
                          type={q.type === 'single' ? 'radio' : 'checkbox'}
                          name={`${question.id}-${q.id}`}
                          checked={on}
                          disabled={busy}
                          onChange={() =>
                            q.type === 'single'
                              ? set(q.id, { selected: [o.label], otherOn: false })
                              : set(q.id, { selected: on ? d.selected.filter((x) => x !== o.label) : [...d.selected, o.label] })
                          }
                        />
                        <span className="q-mark">{on && <Check size={11} />}</span>
                        <span className="q-label">
                          {o.label}
                          {o.description && <span className="q-odesc">{o.description}</span>}
                        </span>
                      </label>
                    )
                  })}
                  {q.allowOther && (
                    <label className={`q-option other ${d.otherOn ? 'on' : ''}`}>
                      <input
                        type={q.type === 'single' ? 'radio' : 'checkbox'}
                        name={`${question.id}-${q.id}`}
                        checked={d.otherOn}
                        disabled={busy}
                        onChange={() => set(q.id, q.type === 'single' ? { otherOn: true, selected: [] } : { otherOn: !d.otherOn })}
                      />
                      <span className="q-mark">{d.otherOn && <Check size={11} />}</span>
                      <span className="q-label grow">
                        Other
                        {d.otherOn && (
                          <input className="input" autoFocus placeholder="Your answer" value={d.other} onChange={(e) => set(q.id, { other: e.target.value })} disabled={busy} maxLength={2000} />
                        )}
                      </span>
                    </label>
                  )}
                </div>
              )}
              {bad && <div className="q-error">Please answer this question.</div>}
            </fieldset>
          )
        })}
      </div>
      {error && <div className="test-result err">{error}</div>}
      <div className="approval-actions">
        <button
          className="btn"
          disabled={busy}
          onClick={async () => {
            setBusy(true)
            try {
              await onCancel()
            } catch (e) {
              setError(cleanErr(e))
              setBusy(false)
            }
          }}
          title="Dismiss without answering (Claude continues on its own judgement)"
        >
          <X size={14} /> Skip
        </button>
        <button className="btn primary" disabled={busy} onClick={() => void submit()}>
          {busy ? <Loader2 size={14} className="spin" /> : <Send size={14} />} Submit{n > 1 ? ' answers' : ''}
        </button>
      </div>
    </motion.div>
  )
}
