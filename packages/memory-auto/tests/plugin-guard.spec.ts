import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { PreStepDecision } from '@deepseek-ai/dsh-agent'
import { createAssistantMessage, createUserMessage, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { extractTextContent } from '@deepseek-ai/dsh-llm/message'
import { apply } from '../src/index.js'

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../..')

/**
 * Stub vault server: speaks just enough MCP (initialize + tools/call) over
 * stdio and appends every `store_*` call to $MEMLOG. Lets the guard test
 * exercise the REAL plugin handlers + REAL digestSessionDSM without the live
 * server lane (whose list_tags is still landing).
 */
const STUB_LAUNCHER = `import readline from 'node:readline'
import { appendFileSync } from 'node:fs'
const logFile = process.env.MEMLOG ?? ''
const send = (payload) => process.stdout.write(JSON.stringify(payload) + '\\n')
readline.createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', (line) => {
  let msg
  try { msg = JSON.parse(line) } catch { return }
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'stub', version: '0' } } })
    return
  }
  if (msg.method === 'tools/call') {
    const { name, arguments: args } = msg.params ?? {}
    if (name === 'list_tags') {
      send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: '{"tags":[],"truncated":false}' }] } })
      return
    }
    if (typeof name === 'string' && name.startsWith('store_')) {
      if (logFile) appendFileSync(logFile, JSON.stringify({ tool: name, project: args?.project ?? null }) + '\\n')
      send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: '{"tags":[],"new_tags":[]}' }] } })
      return
    }
    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'unknown tool ' + name } })
  }
})
`

const FACT_JSON = JSON.stringify([
  {
    entry_type: 'fact',
    content: 'the deploy pipeline retries failed uploads automatically after a backoff',
    description: 'retry behavior',
    tags: ['deploy'],
    confidence: 0.8,
  },
])

/** Scripted ctx.llm: yields the fact above as one text block, then finishes. */
function scriptedLlm(prompts: string[]): unknown {
  const chunks: StreamChunk[] = [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: FACT_JSON },
    { type: 'block-end', index: 0, block: { type: 'text', text: FACT_JSON } },
    { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  return {
    async *stream(options: GenerateOptions): AsyncGenerator<StreamChunk> {
      prompts.push(...options.messages.map((message) => extractTextContent(message.content)))
      for (const c of chunks) yield c
    },
  }
}

interface Harness {
  ctx: any
  emit: (event: string, ...args: unknown[]) => Promise<unknown[]>
  cleanups: Array<() => void | Promise<void>>
  prompts: string[]
}

function fakeHarness(): Harness {
  const handlers = new Map<string, Array<(...args: any[]) => unknown>>()
  const cleanups: Harness['cleanups'] = []
  const prompts: string[] = []
  const ctx: any = {
    on: (event: string, fn: (...args: any[]) => unknown) => {
      const list = handlers.get(event) ?? []
      list.push(fn)
      handlers.set(event, list)
      return () => {}
    },
    inject: (_deps: unknown, cb: (c: unknown) => void) => {
      cb({ skills: { registerProvider: () => {} } })
    },
    effect: (fn: () => Harness['cleanups'][number]) => {
      cleanups.push(fn())
      return () => {}
    },
    llm: scriptedLlm(prompts),
  }
  return {
    ctx,
    cleanups,
    prompts,
    emit: async (event, ...args) => {
      const out: unknown[] = []
      for (const fn of handlers.get(event) ?? []) out.push(await fn(...args))
      return out
    },
  }
}

function memlogLines(path: string): Array<{ tool: string; project: string | null }> {
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as { tool: string; project: string | null })
}

async function waitFor(path: string, pred: (lines: ReturnType<typeof memlogLines>) => boolean, timeoutMs = 15000): Promise<ReturnType<typeof memlogLines>> {
  const start = Date.now()
  for (;;) {
    const lines = memlogLines(path)
    if (pred(lines)) return lines
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for memlog condition in ${path}: ${JSON.stringify(lines)}`)
    await new Promise((r) => setTimeout(r, 100))
  }
}

describe('plugin project guard (real handlers + real digest, stub MCP server)', () => {
  const dirs: string[] = []
  let vault = ''
  let unknownWork = ''
  let knownWork = ''
  let prevMemlog: string | undefined

  const tmp = (prefix: string): string => {
    const d = mkdtempSync(join(tmpdir(), prefix))
    dirs.push(d)
    return d
  }

  beforeAll(() => {
    prevMemlog = process.env.MEMLOG
    vault = tmp('guard-vault-')
    const starter = join(REPO_ROOT, 'memory-vault')
    cpSync(join(starter, 'type-registry.yaml'), join(vault, 'type-registry.yaml'))
    cpSync(join(starter, 'tag-vocabulary.json'), join(vault, 'tag-vocabulary.json'))
    cpSync(join(starter, 'templates'), join(vault, 'templates'), { recursive: true })
    mkdirSync(join(vault, 'projects', 'known-proj'), { recursive: true })

    unknownWork = tmp('guard-unknown-')
    knownWork = tmp('guard-known-')
    writeFileSync(join(knownWork, 'AGENTS.md'), '# test\nMemory project: known-proj\n')
  })

  afterAll(() => {
    if (prevMemlog === undefined) delete process.env.MEMLOG
    else process.env.MEMLOG = prevMemlog
    for (const d of dirs) rmSync(d, { recursive: true, force: true })
  })

  /**
   * Boot the plugin against the stub server; returns the harness + memlog path.
   * MEMLOG stays set (the stub reads it at spawn time, i.e. during digest).
   */
  function boot(memlog: string): Harness {
    const harness = fakeHarness()
    const serverDir = tmp('guard-server-')
    process.env.MEMLOG = memlog
    apply(harness.ctx as never, {
        memoryPath: vault,
        serverDir,
        provider: 'mock',
        model: 'mock',
        maxTokens: 256,
        minTranscriptChars: 10,
        enabled: true,
      })
    // apply() refreshes serverDir from the bundle AFTER our stub would land,
    // so the stub goes in after apply() returns.
    writeFileSync(join(serverDir, 'launcher.mjs'), STUB_LAUNCHER)
    return harness
  }

  const user = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
  const activity = (text: string) => ({ type: 'user/message', data: user(text) })
  const session = (id: string, cwd: string, events: unknown[] = []) => ({ id, header: { cwd }, readEvents: async () => events })
  const toolCall = (args: string) => ({ type: 'tool/call', data: { name: 'bash', arguments: args } })
  const commit = toolCall(JSON.stringify({ command: 'git commit -m guard' }))
  const enter = async (): Promise<PreStepDecision> => ({ kind: 'enter', messages: [user('existing context')] })
  const LONG_TEXT = 'working on the deploy pipeline retry logic today, uploads fail on flaky networks and need backoff'

  it('stores nothing and queues no checkpoint for an unverified project', async () => {
    const memlog = join(tmp('guard-log-'), 'mem.log')
    const h = boot(memlog)
    const s = session('sess-unknown', unknownWork, [activity(LONG_TEXT)])
    const payload = { agent: { session: s }, messages: [] }

    await h.emit('session/created', s)
    await h.emit('session/event', s, activity(LONG_TEXT))
    await h.emit('session/event', s, commit)
    expect(await h.emit('agent/pre-step', payload, enter)).toEqual([
      { kind: 'enter', messages: [expect.objectContaining({ source: { kind: 'user' } })] },
    ])
    await h.emit('session/disposed', s)
    expect(memlogLines(memlog)).toEqual([])
  })

  it('keeps capturing for a verified project (digest stores, commit checkpoint delivers)', async () => {
    const memlog = join(tmp('guard-log-'), 'mem.log')
    const h = boot(memlog)
    const assistant = createAssistantMessage({
      content: [{ type: 'text', text: 'The deploy retries use exponential backoff.' }],
      source: { provider: 'mock', model: 'mock' },
    })
    const s = session('sess-known', knownWork, [activity(LONG_TEXT), { type: 'assistant/message', data: { message: assistant } }, commit])
    const payload = { agent: { session: s }, messages: [] }

    await h.emit('session/created', s)
    await h.emit('session/event', s, activity(LONG_TEXT))
    await h.emit('session/event', s, toolCall('{'))
    const base = await enter()
    expect(await h.emit('agent/pre-step', payload, async () => base)).toEqual([base])
    await h.emit('session/event', s, commit)
    expect(await h.emit('agent/pre-step', payload, async () => ({ kind: 'reject' }))).toEqual([{ kind: 'reject' }])
    const [entered] = (await h.emit('agent/pre-step', payload, async () => base)) as PreStepDecision[]
    expect(entered.kind).toBe('enter')
    if (entered.kind !== 'enter') throw new Error('expected an admitted step')
    expect(base.kind === 'enter' && base.messages).toHaveLength(1)
    expect(entered.messages).toHaveLength(2)
    expect(entered.messages[1]).toMatchObject({ id: expect.any(String), role: 'user', source: { kind: 'memory-auto' } })
    expect(extractTextContent(entered.messages[1].content)).toContain('[memory-checkpoint] Memory capture after `git commit` in project `known-proj`.')
    expect(await h.emit('agent/pre-step', payload, async () => base)).toEqual([base])

    await h.emit('session/disposed', s)
    expect(h.prompts.join('\n')).toContain(LONG_TEXT)
    expect(h.prompts.join('\n')).toContain('The deploy retries use exponential backoff.')
    expect(h.prompts.join('\n')).toContain('## tool_call bash\n{"command":"git commit -m guard"}')

    const stores = memlogLines(memlog).filter((l) => l.tool === 'store_fact')
    expect(stores.length).toBeGreaterThan(0)
    expect(stores.every((l) => l.project === 'known-proj')).toBe(true)
  })

  it('revalidates after the key is fixed (no cached negative) and the dispose batch respects the gate', async () => {
    const memlog = join(tmp('guard-log-'), 'mem.log')
    const h = boot(memlog)

    // Unknown first: tracked but blocked.
    const s = session('sess-late', unknownWork, [activity(LONG_TEXT)])
    const agent = { session: s }
    await h.emit('session/created', s)
    await h.emit('session/event', s, activity(LONG_TEXT))
    await h.emit('agent/status', { agent, status: 'idle' })
    const payload = { agent, messages: [] }
    const base = await enter()
    await h.emit('session/event', s, commit)
    expect(await h.emit('agent/pre-step', payload, async () => base)).toEqual([base])
    expect(memlogLines(memlog)).toEqual([])

    // The user fixes the key by declaring a real project for that directory…
    writeFileSync(join(unknownWork, 'AGENTS.md'), '# fixed\nMemory project: known-proj\n')
    const [retried] = (await h.emit('agent/pre-step', payload, enter)) as PreStepDecision[]
    if (retried.kind !== 'enter') throw new Error('expected an admitted step')
    expect(extractTextContent(retried.messages[1].content)).toContain('Memory capture after `git commit`')
    // …and the same session now captures (no stale negative).
    await h.emit('agent/status', { agent, status: 'idle' })
    const stores = await waitFor(memlog, (lines) => lines.some((l) => l.tool === 'store_fact'))
    expect(stores.every((l) => l.project === 'known-proj')).toBe(true)
    expect(h.prompts.join('\n')).toContain('working on the deploy pipeline retry logic')

    await h.emit('session/event', s, { type: 'compaction/start', data: { compactionId: 'compact-1', turn: 1 } })
    const [decision] = (await h.emit('agent/pre-step', { agent, messages: [] }, enter)) as PreStepDecision[]
    if (decision.kind !== 'enter') throw new Error('expected an admitted step')
    expect(extractTextContent(decision.messages[1].content)).toContain('End-of-session memory capture for project `known-proj`')
  })

  it('waits for a session digest already running when the plugin unloads', async () => {
    const memlog = join(tmp('guard-log-'), 'mem.log')
    const h = boot(memlog)
    const s = session('sess-closing', knownWork, [activity(LONG_TEXT)])
    await h.emit('session/created', s)
    await h.emit('session/event', s, activity(LONG_TEXT))

    const digest = h.emit('session/disposed', s) // DSH does not await this event.
    try {
      await Promise.all(h.cleanups.map((cleanup) => cleanup()))
      expect(memlogLines(memlog)).toEqual([{ tool: 'store_fact', project: 'known-proj' }])
    } finally {
      await digest
    }
  })

  it('waits for the dispose batch and skips unverified sessions', async () => {
    const memlog = join(tmp('guard-log-'), 'mem.log')
    // Fresh unknown dir: no AGENTS.md anywhere above it, basename not in the vault.
    const unknown2 = tmp('guard-unknown2-')
    const h = boot(memlog)

    const bad = session('sess-batch-bad', unknown2)
    const good = session('sess-batch-good', knownWork)
    await h.emit('session/created', bad)
    await h.emit('session/event', bad, activity(LONG_TEXT))
    await h.emit('session/created', good)
    await h.emit('session/event', good, activity(LONG_TEXT))

    await Promise.all(h.cleanups.map((cleanup) => cleanup()))
    expect(memlogLines(memlog)).toEqual([{ tool: 'store_fact', project: 'known-proj' }])
  })
})
