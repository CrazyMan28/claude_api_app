import type { QuestionAnswer, QuestionItem } from '@shared/types'

const MAX_OTHER = 2000
const MAX_TEXT = 10_000

/**
 * Validate a submitted answer set against the questions. Returns cleaned answers (one per
 * question, in order) or throws a user-facing error. Never trusts the client.
 */
export function validateAnswers(questions: QuestionItem[], raw: unknown): QuestionAnswer[] {
  if (!Array.isArray(raw)) throw new Error('Answers must be a list.')
  const byId = new Map<string, QuestionAnswer>()
  for (const a of raw as unknown[]) {
    if (!a || typeof a !== 'object') throw new Error('Invalid answer.')
    const x = a as Record<string, unknown>
    if (typeof x.id !== 'string') throw new Error('Invalid answer id.')
    if (byId.has(x.id)) throw new Error(`Duplicate answer for ${x.id}.`)
    if (!questions.some((q) => q.id === x.id)) throw new Error(`Unknown question ${x.id}.`)
    const selected = Array.isArray(x.selected) ? x.selected : []
    if (!selected.every((s) => typeof s === 'string')) throw new Error('Invalid selection.')
    byId.set(x.id, {
      id: x.id,
      selected: selected as string[],
      ...(typeof x.other === 'string' ? { other: x.other } : {}),
      ...(typeof x.text === 'string' ? { text: x.text } : {})
    })
  }
  return questions.map((q) => {
    const a = byId.get(q.id) ?? { id: q.id, selected: [] }
    const labels = new Set(q.options.map((o) => o.label))
    const selected = [...new Set(a.selected)]
    const other = (a.other ?? '').trim()
    const text = (a.text ?? '').trim()
    if (q.type === 'text') {
      if (selected.length || other) throw new Error(`"${q.header}" takes a written answer.`)
      if (text.length > MAX_TEXT) throw new Error(`The answer to "${q.header}" is too long.`)
      if (q.required && !text) throw new Error(`Please answer "${q.header}".`)
      return { id: q.id, selected: [], ...(text ? { text } : {}) }
    }
    if (text) throw new Error(`"${q.header}" is a choice question.`)
    if (!selected.every((s) => labels.has(s))) throw new Error(`Unknown option for "${q.header}".`)
    if (other && !q.allowOther) throw new Error(`"${q.header}" does not accept other answers.`)
    if (other.length > MAX_OTHER) throw new Error(`The other answer for "${q.header}" is too long.`)
    if (q.type === 'single' && selected.length + (other ? 1 : 0) > 1) throw new Error(`Choose one answer for "${q.header}".`)
    if (q.required && !selected.length && !other) throw new Error(`Please answer "${q.header}".`)
    return { id: q.id, selected, ...(other ? { other } : {}) }
  })
}

/** The tool result the model receives. */
export function formatAnswers(questions: QuestionItem[], answers: QuestionAnswer[]): string {
  const lines = ['The user answered:']
  questions.forEach((q, i) => {
    const a = answers.find((x) => x.id === q.id)
    let value: string
    if (!a || (!a.selected.length && !a.other && !a.text)) value = '(no answer)'
    else if (q.type === 'text') value = JSON.stringify(a.text ?? '')
    else value = [...a.selected, ...(a.other ? [`Other: ${JSON.stringify(a.other)}`] : [])].join('; ')
    lines.push(`${i + 1}. [${q.header}] ${q.question}\n   → ${value}`)
  })
  return lines.join('\n')
}
