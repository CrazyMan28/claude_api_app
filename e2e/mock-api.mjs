// A tiny stand-in for the Anthropic Messages API used by the UI end-to-end test.
// It speaks the real SSE streaming protocol so the official SDK, the agent loop,
// IPC and the React UI are all exercised exactly as in production.
import http from 'node:http'

function sse(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
}

const usage = { input_tokens: 1200, output_tokens: 300, cache_read_input_tokens: 800, cache_creation_input_tokens: 0 }

async function streamSlow(res, text) {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  sse(res, 'message_start', { type: 'message_start', message: { id: 'msg_slow', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [], stop_reason: null, stop_sequence: null, usage: { ...usage, output_tokens: 1 } } })
  sse(res, 'content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
  for (const w of text.split(' ')) {
    if (res.destroyed || res.writableEnded) return
    sse(res, 'content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: w + ' ' } })
    await new Promise((r) => setTimeout(r, 120))
  }
  if (res.destroyed) return
  sse(res, 'content_block_stop', { type: 'content_block_stop', index: 0 })
  sse(res, 'message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage })
  sse(res, 'message_stop', { type: 'message_stop' })
  res.end()
}

function streamMessage(res, content, stopReason, model = currentModel) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'request-id': 'req_mock' })
  sse(res, 'message_start', {
    type: 'message_start',
    message: { id: `msg_${Date.now()}`, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { ...usage, output_tokens: 1 } }
  })
  content.forEach((block, index) => {
    if (block.type === 'thinking') {
      sse(res, 'content_block_start', { type: 'content_block_start', index, content_block: { type: 'thinking', thinking: '', signature: '' } })
      sse(res, 'content_block_delta', { type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking: block.thinking } })
      sse(res, 'content_block_delta', { type: 'content_block_delta', index, delta: { type: 'signature_delta', signature: 'mock-signature' } })
    } else if (block.type === 'text') {
      sse(res, 'content_block_start', { type: 'content_block_start', index, content_block: { type: 'text', text: '' } })
      for (const piece of block.text.match(/.{1,12}/gs)) sse(res, 'content_block_delta', { type: 'content_block_delta', index, delta: { type: 'text_delta', text: piece } })
    } else if (block.type === 'tool_use') {
      sse(res, 'content_block_start', { type: 'content_block_start', index, content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} } })
      const json = JSON.stringify(block.input)
      for (const piece of json.match(/.{1,16}/gs)) sse(res, 'content_block_delta', { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: piece } })
    }
    sse(res, 'content_block_stop', { type: 'content_block_stop', index })
  })
  sse(res, 'message_delta', { type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage })
  sse(res, 'message_stop', { type: 'message_stop' })
  res.end()
}

let slowCalls = 0
/** the model of the request being answered (the real API reports the model that answered) */
let currentModel = 'claude-opus-5-5'
const hasResultFor = (msg, id) => Array.isArray(msg.content) && msg.content.some((b) => b.type === 'tool_result' && b.tool_use_id === id)

export function startMockApi() {
  const requests = []
  const models = ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'].map((id) => ({ id, type: 'model', display_name: id, created_at: '2026-01-01T00:00:00Z' }))
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (d) => (body += d))
    req.on('end', () => {
      if (req.headers['x-api-key'] !== 'sk-ant-api03-e2e-test-key-0000000000') {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }))
        return
      }
      if (req.method === 'GET' && req.url.startsWith('/v1/models')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ data: models, has_more: false, first_id: null, last_id: null }))
        return
      }
      const params = JSON.parse(body || '{}')
      requests.push({ url: req.url, headers: req.headers, params })
      if (!params.stream) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ id: 'msg_test', type: 'message', role: 'assistant', model: params.model, content: [{ type: 'text', text: 'OK' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 5, output_tokens: 1 } }))
        return
      }
      currentModel = params.model ?? 'claude-opus-5-5'
      const last = params.messages.at(-1)
      const userTexts = params.messages.filter((m) => m.role === 'user' && Array.isArray(m.content)).flatMap((m) => m.content.filter((b) => b.type === 'text').map((b) => b.text))
      const lastUserText = userTexts.filter((t) => !t.startsWith('Continue from where') && !t.startsWith('<')).at(-1) ?? ''
      const system = (params.system ?? []).map((b) => b.text).join('\n')
      const results = (msg) => (Array.isArray(msg?.content) ? msg.content.filter((b) => b.type === 'tool_result') : [])

      // --- a subagent's own requests (recognised by its system prompt)
      const firstText = (() => {
        const c = params.messages[0]?.content
        return typeof c === 'string' ? c : Array.isArray(c) ? String(c.find((b) => b.type === 'text')?.text ?? '') : ''
      })()
      if (system.includes('You are a subagent') && firstText.includes('NESTED-OUTER')) {
        // a subagent that delegates again (nested): waits for its own child
        if (!hasResultFor(last, 'toolu_inner')) {
          streamMessage(res, [{ type: 'text', text: 'Handing the check to a nested subagent.' }, { type: 'tool_use', id: 'toolu_inner', name: 'task', input: { description: 'Inner checker', prompt: 'NESTED-INNER: check hello.py exists.', model: 'claude-haiku-5-5', effort: 'low' } }], 'tool_use')
        } else {
          streamMessage(res, [{ type: 'text', text: 'Outer planner done; the inner checker reported back.' }], 'end_turn')
        }
        return
      }
      if (system.includes('You are a subagent') && firstText.includes('NESTED-INNER')) {
        streamMessage(res, [{ type: 'text', text: 'Inner check complete: hello.py exists.' }], 'end_turn')
        return
      }
      if (system.includes('You are a subagent')) {
        if (!hasResultFor(last, 'toolu_sub_read')) {
          streamMessage(res, [{ type: 'thinking', thinking: 'Let me read the file under review.' }, { type: 'tool_use', id: 'toolu_sub_read', name: 'read_file', input: { path: 'hello.py' } }], 'tool_use')
        } else {
          streamMessage(res, [{ type: 'text', text: 'Review: hello.py looks correct. No bugs found.' }], 'end_turn')
        }
        return
      }

      if (lastUserText.includes('Delegate to Codex')) {
        if (!hasResultFor(last, 'toolu_codex')) streamMessage(res, [{ type: 'tool_use', id: 'toolu_codex', name: 'task', input: { description: 'Codex review', prompt: 'Review hello.py', provider: 'openai', mode: 'wait' } }], 'tool_use')
        else streamMessage(res, [{ type: 'text', text: 'Codex delegation complete.' }], 'end_turn')
        return
      }

      // --- delegation: the main agent hands a review to a Sonnet subagent and waits
      if (lastUserText.includes('Delegate a review')) {
        if (!hasResultFor(last, 'toolu_task')) {
          streamMessage(res, [{ type: 'text', text: 'I will ask a Sonnet subagent to review it.' }, { type: 'tool_use', id: 'toolu_task', name: 'task', input: { description: 'Review hello.py', prompt: 'Review hello.py for bugs and report.', model: 'claude-sonnet-5-5', effort: 'low' } }], 'tool_use')
        } else {
          streamMessage(res, [{ type: 'text', text: 'The subagent says hello.py looks correct.' }], 'end_turn')
        }
        return
      }

      // --- nested delegation: main → outer subagent → inner subagent
      if (lastUserText.includes('Nested delegation demo')) {
        if (!hasResultFor(last, 'toolu_outer')) {
          streamMessage(res, [{ type: 'tool_use', id: 'toolu_outer', name: 'task', input: { description: 'Outer planner', prompt: 'NESTED-OUTER: plan the check and delegate it.', model: 'claude-sonnet-5-5', effort: 'low' } }], 'tool_use')
        } else {
          streamMessage(res, [{ type: 'text', text: 'Nested delegation finished.' }], 'end_turn')
        }
        return
      }

      // --- a background command: started, the agent goes idle, the finished job wakes it again
      if (lastUserText.includes('Start a background build')) {
        const lastTexts = Array.isArray(last.content) ? last.content.filter((b) => b.type === 'text').map((b) => b.text) : []
        if (!params.messages.some((m) => hasResultFor(m, 'toolu_bg'))) {
          streamMessage(res, [{ type: 'tool_use', id: 'toolu_bg', name: 'run_command', input: { command: `node -e "setTimeout(() => console.log('build-done'), 2500)"`, run_in_background: true, max_runtime_seconds: 120 } }], 'tool_use')
        } else if (lastTexts.some((t) => t.startsWith('<background-job') && t.includes('status="completed"'))) {
          streamMessage(res, [{ type: 'text', text: 'The background build finished.' }], 'end_turn')
        } else {
          streamMessage(res, [{ type: 'text', text: 'Started the build in the background.' }], 'end_turn')
        }
        return
      }

      // --- a long-running background job (stopped by the user from the Jobs panel)
      if (lastUserText.includes('Start a long job')) {
        if (!params.messages.some((m) => hasResultFor(m, 'toolu_long'))) {
          streamMessage(res, [{ type: 'tool_use', id: 'toolu_long', name: 'run_command', input: { command: `node -e "console.log('long-job-started'); setTimeout(() => {}, 600000)"`, run_in_background: true, max_runtime_seconds: 900 } }], 'tool_use')
        } else {
          streamMessage(res, [{ type: 'text', text: 'Long job started.' }], 'end_turn')
        }
        return
      }

      // --- a plain turn used to check which API profile a session bills to
      if (lastUserText.includes('Profile check')) {
        streamMessage(res, [{ type: 'text', text: 'Profile check done.' }], 'end_turn')
        return
      }

      // --- todo_write: Claude plans, ticks items off; the GUI shows it read-only
      if (lastUserText.includes('Plan the refactor') || lastUserText.includes('Finish the plan')) {
        const t = (content, active, status) => ({ content, active_form: active, status })
        const finish = lastUserText.includes('Finish the plan')
        const steps = finish
          ? [{ id: 'toolu_todo_done', todos: [t('Read hello.py', 'Reading hello.py', 'completed'), t('Extract a greet() function', 'Extracting greet()', 'completed'), t('Run the script', 'Running the script', 'completed')] }]
          : [
              { id: 'toolu_todo_1', todos: [t('Read hello.py', 'Reading hello.py', 'in_progress'), t('Extract a greet() function', 'Extracting greet()', 'pending'), t('Run the script', 'Running the script', 'pending')] },
              { id: 'toolu_todo_2', todos: [t('Read hello.py', 'Reading hello.py', 'completed'), t('Extract a greet() function', 'Extracting greet()', 'in_progress'), t('Run the script', 'Running the script', 'pending')] }
            ]
        const next = steps.find((x) => !params.messages.some((m) => hasResultFor(m, x.id)))
        if (next) streamMessage(res, [{ type: 'text', text: finish ? 'Wrapping up.' : 'Planning first.' }, { type: 'tool_use', id: next.id, name: 'todo_write', input: { todos: next.todos } }], 'tool_use')
        else streamMessage(res, [{ type: 'text', text: finish ? 'Plan complete.' : 'Halfway through the plan.' }], 'end_turn')
        return
      }

      // --- ask_user_question: one card, the run resumes with the answer
      if (lastUserText.includes('Ask me something')) {
        const r = results(last).find((b) => b.tool_use_id === 'toolu_ask')
        if (!r) {
          streamMessage(res, [{ type: 'tool_use', id: 'toolu_ask', name: 'ask_user_question', input: { questions: [{ header: 'Language', question: 'Which language should the script use?', type: 'single', options: [{ label: 'Python', description: 'Keep the existing hello.py' }, { label: 'Rust' }], allow_other: true }, { header: 'Extras', question: 'Anything to add?', type: 'multi', options: [{ label: 'Tests' }, { label: 'Docs' }], required: false }] } }], 'tool_use')
        } else {
          const chose = /→ (Python|Rust|Other[^\n]*)/.exec(String(r.content))?.[1] ?? 'nothing'
          streamMessage(res, [{ type: 'text', text: `You chose ${chose}.` }], 'end_turn')
        }
        return
      }
      if (lastUserText.includes('slowly')) {
        slowCalls++
        if (slowCalls === 1) {
          void streamSlow(res, 'This is a long answer that streams word by word so that the user has time to press the stop button before it finishes. '.repeat(4))
          return
        }
        if (!hasResultFor(last, 'toolu_cmd')) {
          streamMessage(res, [{ type: 'text', text: 'Resuming. Let me run a command.' }, { type: 'tool_use', id: 'toolu_cmd', name: 'run_command', input: { command: 'echo forge-command-output' } }], 'tool_use')
          return
        }
        streamMessage(res, [{ type: 'text', text: 'Command finished; all good.' }], 'end_turn')
        return
      }
      const hasToolResult = Array.isArray(last.content) && last.content.some((b) => b.type === 'tool_result')
      if (!hasToolResult) {
        streamMessage(
          res,
          [
            { type: 'thinking', thinking: 'The user wants a hello world script. I will create it.' },
            { type: 'text', text: "I'll create a small **hello world** script for you." },
            { type: 'tool_use', id: 'toolu_e2e_write', name: 'write_file', input: { path: 'hello.py', content: 'print("Hello from Forge")\n' } }
          ],
          'tool_use'
        )
      } else if (params.messages.length < 5) {
        streamMessage(res, [{ type: 'tool_use', id: 'toolu_e2e_list', name: 'list_dir', input: {} }], 'tool_use')
      } else {
        streamMessage(res, [{ type: 'text', text: 'Done! I created `hello.py`:\n\n```python\nprint("Hello from Forge")\n```\n\nRun it with `python hello.py`.' }], 'end_turn')
      }
    })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, requests, models }))
  })
}
