import http from 'node:http'

export async function startMockOpenAI() {
  const requests = []
  const models = ['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-5.3-codex'].map(id => ({ id, object: 'model', created: 1_780_000_000, owned_by: 'openai' }))
  let sequence = 0
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', d => { body += d })
    req.on('end', () => {
      if (req.headers.authorization !== 'Bearer sk-proj-e2e-openai-1234567890') {
        res.writeHead(401, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'Invalid OpenAI key', type: 'invalid_request_error', code: 'invalid_api_key' } })); return
      }
      if (req.method === 'GET' && req.url.startsWith('/v1/models')) {
        res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ object: 'list', data: models })); return
      }
      const p = JSON.parse(body || '{}'); requests.push({ params: p, headers: req.headers, url: req.url })
      const n = ++sequence
      const last = p.input?.at?.(-1)
      const texts = Array.isArray(p.input) ? p.input.filter(i => i.role === 'user').map(i => typeof i.content === 'string' ? i.content : JSON.stringify(i.content)) : [p.input]
      const prompt = texts.at(-1) ?? ''
      const sub = p.instructions?.includes('You are a subagent')
      let tool
      if (last?.type !== 'function_call_output') {
        if (sub) tool = { name: 'read_file', input: { path: 'hello.py' } }
        else if (prompt.includes('Create with Codex')) tool = { name: 'write_file', input: { path: 'codex.txt', content: 'Written through OpenAI\n' } }
        else if (prompt.includes('Delegate to Claude')) tool = { name: 'task', input: { description: 'Claude review', prompt: 'Review hello.py', provider: 'anthropic', mode: 'wait' } }
      }
      const reasoning = { type: 'reasoning', id: `rs_${n}`, summary: [{ type: 'summary_text', text: 'Checking the task.' }], encrypted_content: `opaque-${n}` }
      const item = tool ? { type: 'function_call', id: `fc_${n}`, call_id: `call_${n}`, name: tool.name, arguments: JSON.stringify(tool.input), status: 'completed' }
        : { type: 'message', id: `msg_${n}`, status: 'completed', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: p.stream ? 'Codex task completed.' : 'OK', annotations: [] }] }
      const response = { id: `resp_${n}`, object: 'response', created_at: 1, model: p.model, status: 'completed', output: [reasoning, item], usage: { input_tokens: 1200, output_tokens: 120, total_tokens: 1320, input_tokens_details: { cached_tokens: 200, cache_write_tokens: 0 }, output_tokens_details: { reasoning_tokens: 20 } } }
      if (!p.stream) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(response)); return }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const send = ev => res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`)
      send({ type: 'response.created', response: { ...response, output: [], status: 'in_progress' } })
      send({ type: 'response.reasoning_summary_text.delta', output_index: 0, summary_index: 0, delta: 'Checking the task.' })
      send({ type: 'response.output_item.added', output_index: 1, item: tool ? { ...item, arguments: '' } : item })
      if (tool) send({ type: 'response.function_call_arguments.delta', output_index: 1, delta: item.arguments })
      else send({ type: 'response.output_text.delta', output_index: 1, content_index: 0, delta: item.content[0].text })
      send({ type: 'response.completed', response }); res.end()
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return { port: server.address().port, requests, models, close: () => new Promise(resolve => server.close(resolve)) }
}
