#!/usr/bin/env node
// Thin stdio-to-Streamable-HTTP MCP bridge for ACP agents that implement ACP's
// mandatory stdio MCP transport without advertising optional HTTP MCP support.
import readline from 'node:readline'

const url = process.env.DSBOT_MCP_URL
const token = process.env.DSBOT_MCP_TOKEN

if (!url || !token) {
  process.stderr.write('mcp-stdio-bridge: DSBOT_MCP_URL and DSBOT_MCP_TOKEN are required\n')
  process.exit(1)
}

const emit = (line) => {
  if (line) process.stdout.write(`${line}\n`)
}

async function forward(rawLine) {
  let parsed
  try {
    parsed = JSON.parse(rawLine)
  } catch {
    return
  }

  let response
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${token}`,
      },
      body: rawLine,
    })
  } catch (error) {
    if (parsed?.id !== undefined) {
      emit(JSON.stringify({
        jsonrpc: '2.0',
        id: parsed.id,
        error: { code: -32000, message: error instanceof Error ? error.message : String(error) },
      }))
    }
    return
  }

  const isNotification = !Array.isArray(parsed) && parsed?.id === undefined
  if (isNotification) {
    await response.body?.cancel?.().catch(() => {})
    return
  }

  if (response.status === 202 || response.status === 204) return

  if (!response.ok) {
    const bodyText = (await response.text().catch(() => '')).trim()
    emit(JSON.stringify({
      jsonrpc: '2.0',
      id: parsed.id,
      error: { code: -32000, message: bodyText || `HTTP ${response.status}` },
    }))
    return
  }

  const contentType = response.headers.get('content-type') ?? ''
  if (contentType.includes('text/event-stream') && response.body) {
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let idx
      while ((idx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, idx).replace(/\r$/, '')
        buffer = buffer.slice(idx + 1)
        if (line.startsWith('data:')) {
          const payload = line.slice(5).trim()
          if (payload) emit(payload)
        }
      }
    }
    const tail = buffer.trim()
    if (tail.startsWith('data:')) {
      const payload = tail.slice(5).trim()
      if (payload) emit(payload)
    }
    return
  }

  const text = (await response.text()).trim()
  if (text) emit(text)
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (line) => {
  const trimmed = line.trim()
  if (!trimmed) return
  void forward(trimmed)
})
