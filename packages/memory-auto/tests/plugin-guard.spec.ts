import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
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
function scriptedLlm(prompts: string[], systems: Array<GenerateOptions['system']>): unknown {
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
      systems.push(options.system)
      for (const c of chunks) yield c
    },
  }
}

interface Harness {
  ctx: any
  emit: (event: string, ...args: unknown[]) => Promise<unknown[]>
  cleanups: Array<() => void | Promise<void>>
  prompts: string[]
  systems: Array<GenerateOptions['system']>
}

function fakeHarness(): Harness {
  const handlers = new Map<string, Array<(...args: any[]) => unknown>>()
  const cleanups: Harness['cleanups'] = []
  const prompts: string[] = []
  const systems: Harness['systems'] = []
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
    llm: scriptedLlm(prompts, systems),
  }
  return {
    ctx,
    cleanups,
    prompts,
    systems,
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

  it('refreshes the server bundle without overwriting an existing vault', () => {
    const h = fakeHarness()
    const serverDir = tmp('guard-server-')
    const existingVault = tmp('guard-existing-vault-')
    const bundled = join(REPO_ROOT, 'packages/memory-auto/server')
    writeFileSync(join(serverDir, 'server.py'), '# old server\n')
    writeFileSync(join(existingVault, 'type-registry.yaml'), '# user registry\n')
    writeFileSync(join(existingVault, 'README.md'), '# user notes\n')
    apply(h.ctx, {
      memoryPath: existingVault, serverDir, provider: 'mock', model: 'mock',
      maxTokens: 256, minTranscriptChars: 10, enabled: true,
    })
    expect(readFileSync(join(serverDir, 'server.py'), 'utf8')).toBe(readFileSync(join(bundled, 'server.py'), 'utf8'))
    expect(readFileSync(join(existingVault, 'type-registry.yaml'), 'utf8')).toBe('# user registry\n')
    expect(readFileSync(join(existingVault, 'README.md'), 'utf8')).toBe('# user notes\n')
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
  /**
   * DSH Session shape: immutable header, owned log with seqs, and
   * readEvents(fromSeq, toSeqExclusive) returning the half-open snapshot.
   * `append` is the test driver's stand-in for session event publication.
   */
  const session = (id: string, cwd: string, events: unknown[] = [], opts: { inheritedEventCount?: number; firstLifecycleSeq?: number } = {}) => {
    const acquired: Array<{ from: number; to: number | undefined }> = []
    // seqs are the real positions of a contiguous log: event i occupies seq i,
    // exactly like DSH's `seq = log.length` contract.
    const log = events.map((event, index) => ({ ...(event as object), seq: index })) as Array<Record<string, unknown>>
    const s = {
      id,
      header: { cwd },
      inheritedEventCount: opts.inheritedEventCount ?? 0,
      firstLifecycleSeq: opts.firstLifecycleSeq ?? 0,
      get seq() { return log.length },
      readEvents: async (from = 0, toExclusive?: number) => {
        acquired.push({ from, to: toExclusive })
        return log.filter((e) => (e.seq as number) >= from && (toExclusive === undefined || (e.seq as number) < toExclusive))
      },
      acquired,
      append(...more: unknown[]) {
        for (const event of more) {
          const copy = { ...(event as Record<string, unknown>) }
          delete copy.seq
          log.push({ ...copy, seq: log.length })
        }
      },
    }
    return s
  }

  /** DSH publishes the event after it is committed to the log. */
  const commitEvent = async (h: Harness, s: ReturnType<typeof session>, event: unknown) => {
    s.append(event)
    await h.emit('session/event', s, event)
  }
  const toolCall = (args: string) => ({ type: 'tool/call', data: { name: 'bash', arguments: args } })
  const commit = toolCall(JSON.stringify({ command: 'git commit -m guard' }))
  const enter = async (): Promise<PreStepDecision> => ({ kind: 'enter', messages: [user('existing context')] })
  const LONG_TEXT = 'working on the deploy pipeline retry logic today, uploads fail on flaky networks and need backoff'

  it('captures only the pinned router binding, without project-folder inference', async () => {
    const configPath = join(tmp('guard-routing-'), 'vaults.json')
    writeFileSync(configPath, JSON.stringify({ version: 1,
      vaults: { personal: { path: vault, description: 'Personal development' } },
      workspaces: { [knownWork]: { project: 'routed/project', default_vault: 'personal',
        read_vaults: ['personal'], write_vaults: ['personal'] } } }))
    vi.stubEnv('MEMORY_VAULTS_CONFIG', configPath)
    vi.stubEnv('MEMORY_WORKSPACE', knownWork)
    try {
      const memlog = join(tmp('guard-log-'), 'mem.log')
      const harness = boot(memlog)
      const routed = session('sess-routed', knownWork)
      await harness.emit('session/created', routed)
      await commitEvent(harness, routed, activity(LONG_TEXT))
      await harness.emit('session/disposed', routed)
      expect(memlogLines(memlog).filter((line) => line.tool === 'store_fact')).toEqual([
        expect.objectContaining({ project: 'routed/project' }),
      ])
      expect(harness.prompts.join('\n')).toContain('storage_scope: Personal development')
      const rejected = session('sess-wrong-router-workspace', unknownWork)
      await harness.emit('session/created', rejected)
      await commitEvent(harness, rejected, activity(LONG_TEXT))
      await harness.emit('session/disposed', rejected)
      expect(memlogLines(memlog)).toHaveLength(1)
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('pauses capture after router changes without consuming session history', async () => {
    const configPath = join(tmp('guard-routing-'), 'vaults.json')
    const config = { version: 1, vaults: { personal: { path: vault, description: 'Personal development' } },
      workspaces: { [knownWork]: { project: 'routed/project', default_vault: 'personal',
        read_vaults: ['personal'], write_vaults: ['personal'] } } }
    writeFileSync(configPath, JSON.stringify(config))
    vi.stubEnv('MEMORY_VAULTS_CONFIG', configPath)
    vi.stubEnv('MEMORY_WORKSPACE', knownWork)
    try {
      const memlog = join(tmp('guard-log-'), 'mem.log')
      const harness = boot(memlog)
      const routed = session('sess-router-changed', knownWork)
      await harness.emit('session/created', routed)
      await commitEvent(harness, routed, activity(LONG_TEXT))
      writeFileSync(configPath, JSON.stringify(config) + '\n')
      await harness.emit('agent/status', { agent: { session: routed }, status: 'idle' })
      await harness.emit('session/disposed', routed)
      expect(memlogLines(memlog)).toEqual([])
      expect(harness.prompts).toEqual([])
      expect(await routed.readEvents()).toHaveLength(1)
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('stores nothing and queues no checkpoint for an unverified project', async () => {
    const memlog = join(tmp('guard-log-'), 'mem.log')
    const h = boot(memlog)
    const s = session('sess-unknown', unknownWork)
    const payload = { agent: { session: s }, messages: [] }

    await h.emit('session/created', s)
    await commitEvent(h, s, activity(LONG_TEXT))
    await commitEvent(h, s, commit)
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
    const s = session('sess-known', knownWork)
    const payload = { agent: { session: s }, messages: [] }

    await h.emit('session/created', s)
    await commitEvent(h, s, activity(LONG_TEXT))
    await commitEvent(h, s, { type: 'assistant/message', data: { message: assistant } })
    await commitEvent(h, s, toolCall('{'))
    const base = await enter()
    expect(await h.emit('agent/pre-step', payload, async () => base)).toEqual([base])
    await commitEvent(h, s, commit)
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
    const s = session('sess-late', unknownWork)
    const agent = { session: s }
    await h.emit('session/created', s)
    await commitEvent(h, s, activity(LONG_TEXT))
    await h.emit('agent/status', { agent, status: 'idle' })
    const payload = { agent, messages: [] }
    const base = await enter()
    await commitEvent(h, s, commit)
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

    await commitEvent(h, s, { type: 'compaction/start', data: { compactionId: 'compact-1', turn: 1 } })
    const [decision] = (await h.emit('agent/pre-step', { agent, messages: [] }, enter)) as PreStepDecision[]
    if (decision.kind !== 'enter') throw new Error('expected an admitted step')
    expect(extractTextContent(decision.messages[1].content)).toContain('End-of-session memory capture for project `known-proj`')
  })

  it('waits for a session digest already running when the plugin unloads', async () => {
    const memlog = join(tmp('guard-log-'), 'mem.log')
    const h = boot(memlog)
    const s = session('sess-closing', knownWork)
    await h.emit('session/created', s)
    await commitEvent(h, s, activity(LONG_TEXT))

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
    await commitEvent(h, bad, activity(LONG_TEXT))
    await h.emit('session/created', good)
    await commitEvent(h, good, activity(LONG_TEXT))

    await Promise.all(h.cleanups.map((cleanup) => cleanup()))
    expect(memlogLines(memlog)).toEqual([{ tool: 'store_fact', project: 'known-proj' }])
  })

  it('pauses capture when a workspace move arrives after activity and never stores under another project', async () => {
    const memlog = join(tmp('guard-log-'), 'mem.log')
    const h = boot(memlog)
    const s = session('sess-move', knownWork)
    const agent = { session: s }
    await h.emit('session/created', s)
    await commitEvent(h, s, activity(LONG_TEXT))
    await commitEvent(h, s, { type: 'workspace-root/change', data: { cwd: unknownWork } })
    await h.emit('agent/status', { agent, status: 'idle' })
    const base = await enter()
    expect(await h.emit('agent/pre-step', { agent, messages: [] }, async () => base)).toEqual([base])
    await h.emit('session/disposed', s)
    expect(memlogLines(memlog)).toEqual([])
  })

  it('does not advance the cursor when readEvents fails', async () => {
    const memlog = join(tmp('guard-log-'), 'mem.log')
    const h = boot(memlog)
    const s = session('sess-read-fail', knownWork)
    const original = s.readEvents
    s.readEvents = async () => { throw new Error('storage unavailable') }
    await h.emit('session/created', s)
    await commitEvent(h, s, activity(LONG_TEXT))
    const readFailure = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await h.emit('agent/status', { agent: { session: s }, status: 'idle' })
      await vi.waitFor(() => expect(readFailure).toHaveBeenCalledWith(expect.stringContaining('digest failed'), 'storage unavailable'))
    } finally {
      readFailure.mockRestore()
    }
    expect(memlogLines(memlog)).toEqual([])
    s.readEvents = original
    await h.emit('session/disposed', s)
    expect(memlogLines(memlog)).toEqual([{ tool: 'store_fact', project: 'known-proj' }])
  })

  it('pauses capture when workspace-root/change selects a remote host', async () => {
    const memlog = join(tmp('guard-log-'), 'mem.log')
    const h = boot(memlog)
    const s = session('sess-remote', knownWork)
    await h.emit('session/created', s)
    await commitEvent(h, s, activity(LONG_TEXT))
    await commitEvent(h, s, { type: 'workspace-root/change', data: { cwd: knownWork, host: { id: 'remote', cwd: unknownWork } } })
    await h.emit('agent/status', { agent: { session: s }, status: 'idle' })
    await h.emit('session/disposed', s)
    expect(memlogLines(memlog)).toEqual([])
  })

  it('does not retarget a verified session when its declaration changes', async () => {
    const path = join(tmp('guard-relabel-'), 'AGENTS.md')
    const memlog = join(tmp('guard-log-'), 'mem.log')
    const h = boot(memlog)
    const s = session('sess-relabel', dirname(path))
    const payload = { agent: { session: s }, messages: [] }
    writeFileSync(path, 'Memory project: known-proj\n')
    await h.emit('session/created', s)
    await commitEvent(h, s, activity(LONG_TEXT))
    await commitEvent(h, s, commit)
    const [first] = await h.emit('agent/pre-step', payload, enter) as PreStepDecision[]
    expect(first.kind === 'enter' && first.messages.length).toBe(2)
    mkdirSync(join(vault, 'projects', 'other-proj'), { recursive: true })
    writeFileSync(path, 'Memory project: other-proj\n')
    await commitEvent(h, s, commit)
    const base = await enter()
    expect(await h.emit('agent/pre-step', payload, async () => base)).toEqual([base])
    await h.emit('session/disposed', s)
    expect(h.prompts).toEqual([])
    expect(memlogLines(memlog)).toEqual([])
  })

  it('sends the opening, latest work and omission notice of a long transcript', async () => {
    const h = boot(join(tmp('guard-log-'), 'mem.log'))
    const s = session('sess-long', knownWork)
    await h.emit('session/created', s)
    await commitEvent(h, s, activity(`opening intent ${'a'.repeat(100_000)} latest work`))
    await h.emit('session/disposed', s)
    expect(h.prompts).toHaveLength(3)
    expect(h.prompts[0].includes('opening intent')).toBe(true)
    expect(h.prompts[2].includes('latest work')).toBe(true)
    expect(h.systems.every((system) => typeof system === 'string' && /omitted \d+ characters/.test(system))).toBe(true)
  })

  it('accepts the first local workspace-root/change before activity', async () => {
    const memlog = join(tmp('guard-log-'), 'mem.log')
    const h = boot(memlog)
    const movedWork = tmp('guard-moved-')
    writeFileSync(join(movedWork, 'AGENTS.md'), '# moved\nMemory project: known-proj\n')
    const s = session('sess-move-before', knownWork)
    await h.emit('session/created', s)
    await commitEvent(h, s, { type: 'workspace-root/change', data: { cwd: movedWork } })
    await commitEvent(h, s, activity(LONG_TEXT))
    await h.emit('session/disposed', s)
    expect(memlogLines(memlog)).toEqual([{ tool: 'store_fact', project: 'known-proj' }])
  })

  it('child fork ignores inherited prefix and captures only its own events', async () => {
    const memlog = join(tmp('guard-log-'), 'mem.log')
    const h = boot(memlog)
    const parentEvent = activity('parent inherited history must not be captured')
    const child = session('sess-fork-child', knownWork, [parentEvent], { inheritedEventCount: 1, firstLifecycleSeq: 1 })
    await h.emit('session/created', child)
    await commitEvent(h, child, activity(LONG_TEXT))
    await h.emit('session/disposed', child)
    expect(h.prompts.join('\n')).toContain(LONG_TEXT)
    expect(h.prompts.join('\n')).not.toContain('parent inherited history')
    expect(memlogLines(memlog)).toEqual([{ tool: 'store_fact', project: 'known-proj' }])
  })

  it('resumed session captures its new tail without replaying inherited events', async () => {
    const memlog = join(tmp('guard-log-'), 'mem.log')
    const h = boot(memlog)
    const old = activity('old resumed transcript that was already captured')
    const s = session('sess-resume', knownWork, [old], { inheritedEventCount: 1, firstLifecycleSeq: 1 })
    await h.emit('session/created', s)
    await commitEvent(h, s, activity(LONG_TEXT))
    await h.emit('session/disposed', s)
    expect(h.prompts.join('\n')).toContain(LONG_TEXT)
    expect(h.prompts.join('\n')).not.toContain('old resumed transcript')
    expect(memlogLines(memlog)).toEqual([{ tool: 'store_fact', project: 'known-proj' }])
  })

  it('idle and dispose racing produce one digest for the same range', async () => {
    const memlog = join(tmp('guard-log-'), 'mem.log')
    const h = boot(memlog)
    const s = session('sess-race', knownWork)
    const agent = { session: s }
    await h.emit('session/created', s)
    await commitEvent(h, s, activity(LONG_TEXT))
    await h.emit('agent/status', { agent, status: 'idle' })
    await h.emit('session/disposed', s)
    await waitFor(memlog, (lines) => lines.length === 1)
    expect(memlogLines(memlog)).toEqual([{ tool: 'store_fact', project: 'known-proj' }])
  })

  it('idle digest and dispose do not duplicate the same event range', async () => {
    const memlog = join(tmp('guard-log-'), 'mem.log')
    const h = boot(memlog)
    const s = session('sess-single', knownWork)
    const agent = { session: s }
    await h.emit('session/created', s)
    await commitEvent(h, s, activity(LONG_TEXT))
    await h.emit('agent/status', { agent, status: 'idle' })
    await waitFor(memlog, (lines) => lines.length === 1)
    await h.emit('session/disposed', s)
    await h.emit('agent/status', { agent, status: 'idle' })
    expect(memlogLines(memlog)).toEqual([{ tool: 'store_fact', project: 'known-proj' }])
  })

  it('captures a new tail appended while an idle digest is in flight', async () => {
    const memlog = join(tmp('guard-log-'), 'mem.log')
    const h = fakeHarness()
    const serverDir = tmp('guard-server-')
    process.env.MEMLOG = memlog
    const ctx = h.ctx
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    let llmCalls = 0
    ctx.llm = {
      async *stream(options: GenerateOptions): AsyncGenerator<StreamChunk> {
        llmCalls += 1
        h.prompts.push(extractTextContent(options.messages[0].content))
        if (llmCalls === 1) await gate
        for (const c of [
          { type: 'block-start', index: 0, blockType: 'text' },
          { type: 'text-delta', index: 0, text: FACT_JSON },
          { type: 'block-end', index: 0, block: { type: 'text', text: FACT_JSON } },
          { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } },
          { type: 'finish', reason: { kind: 'stop' } },
        ] as StreamChunk[]) yield c
      },
    }
    apply(ctx as never, {
      memoryPath: vault,
      serverDir,
      provider: 'mock',
      model: 'mock',
      maxTokens: 256,
      minTranscriptChars: 10,
      enabled: true,
    })
    writeFileSync(join(serverDir, 'launcher.mjs'), STUB_LAUNCHER)
    const s = session('sess-tail', knownWork)
    const agent = { session: s }
    await h.emit('session/created', s)
    await commitEvent(h, s, activity(LONG_TEXT))
    await h.emit('agent/status', { agent, status: 'idle' })
    await waitFor(memlog, () => llmCalls === 1)
    await commitEvent(h, s, activity('a new tail event arrives while the idle digest is still running'))
    const disposed = h.emit('session/disposed', s)
    release?.()
    await Promise.all([disposed, ...h.cleanups.map((cleanup) => cleanup())])
    expect(memlogLines(memlog)).toEqual([
      { tool: 'store_fact', project: 'known-proj' },
      { tool: 'store_fact', project: 'known-proj' },
    ])
    expect(h.prompts[1]).toContain('a new tail event')
    expect(h.prompts[1]).not.toContain(LONG_TEXT)
  })

  it('awaits async history inspection and blocks capture on a failed read', async () => {
    const memlog = join(tmp('guard-log-'), 'mem.log')
    const h = boot(memlog)
    const s = session('sess-history', knownWork, [
      { type: 'workspace-root/change', data: { cwd: '/tmp/elsewhere' } },
    ], { firstLifecycleSeq: 1 })
    const agent = { session: s }
    const read = s.readEvents
    let openHistory!: () => void
    const delayed = new Promise<void>((resolve) => { openHistory = resolve })
    s.readEvents = async (from, to) => { await delayed; return read(from, to) }
    await h.emit('session/created', s)
    await commitEvent(h, s, activity(LONG_TEXT))
    await h.emit('agent/status', { agent, status: 'idle' })
    const disposed = h.emit('session/disposed', s)
    expect(h.prompts).toEqual([])
    openHistory()
    await disposed
    expect(memlogLines(memlog)).toEqual([])
    expect(h.prompts).toEqual([])

    const bad = session('sess-bad-history', knownWork, [], { firstLifecycleSeq: 1 })
    bad.readEvents = async () => { throw new Error('history read failed') }
    await h.emit('session/created', bad)
    await commitEvent(h, bad, activity(LONG_TEXT))
    await h.emit('agent/status', { agent: { session: bad }, status: 'idle' })
    await h.emit('session/disposed', bad)
    expect(memlogLines(memlog)).toEqual([])
    expect(h.prompts).toEqual([])
  })

  it('aborts a capture when the workspace moves during LLM extraction', async () => {
    const memlog = join(tmp('guard-log-'), 'mem.log')
    const h = fakeHarness()
    const serverDir = tmp('guard-server-')
    process.env.MEMLOG = memlog
    const ctx = h.ctx
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    let llmEnteredResolve: (() => void) | undefined
    const llmEntered = new Promise<void>((resolve) => { llmEnteredResolve = resolve })
    ctx.llm = {
      async *stream(options: GenerateOptions): AsyncGenerator<StreamChunk> {
        llmEnteredResolve?.()
        await new Promise<void>((resolve, reject) => {
          const abort = () => reject(new DOMException('aborted', 'AbortError'))
          if (options.signal?.aborted) abort()
          options.signal?.addEventListener('abort', abort, { once: true })
          void gate.then(resolve)
        })
        for (const c of [
          { type: 'block-start', index: 0, blockType: 'text' },
          { type: 'text-delta', index: 0, text: FACT_JSON },
          { type: 'block-end', index: 0, block: { type: 'text', text: FACT_JSON } },
          { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } },
          { type: 'finish', reason: { kind: 'stop' } },
        ] as StreamChunk[]) yield c
      },
    }
    apply(ctx as never, {
      memoryPath: vault,
      serverDir,
      provider: 'mock',
      model: 'mock',
      maxTokens: 256,
      minTranscriptChars: 10,
      enabled: true,
    })
    writeFileSync(join(serverDir, 'launcher.mjs'), STUB_LAUNCHER)
    const s = session('sess-move-midflight', knownWork)
    const agent = { session: s }
    await h.emit('session/created', s)
    await commitEvent(h, s, activity(LONG_TEXT))
    await h.emit('agent/status', { agent, status: 'idle' })
    await llmEntered
    await h.emit('session/event', s, { type: 'workspace-root/change', data: { cwd: '/tmp/other-project' } })
    release?.()
    await h.emit('session/disposed', s)
    expect(memlogLines(memlog)).toEqual([])
  })

  it('unload drain aborts an in-flight capture within the bounded timeout', async () => {
    const memlog = join(tmp('guard-log-'), 'mem.log')
    const h = fakeHarness()
    const serverDir = tmp('guard-server-')
    process.env.MEMLOG = memlog
    const ctx = h.ctx
    let llmEntered: (() => void) | undefined
    const entered = new Promise<void>((resolve) => { llmEntered = resolve })
    ctx.llm = {
      async *stream(options: GenerateOptions): AsyncGenerator<StreamChunk> {
        llmEntered?.()
        yield await new Promise<never>((_resolve, reject) => {
          const abort = () => reject(new DOMException('aborted', 'AbortError'))
          if (options.signal?.aborted) abort()
          else options.signal?.addEventListener('abort', abort, { once: true })
        })
      },
    }
    apply(ctx as never, {
      memoryPath: vault,
      serverDir,
      provider: 'mock',
      model: 'mock',
      maxTokens: 256,
      minTranscriptChars: 10,
      enabled: true,
    })
    writeFileSync(join(serverDir, 'launcher.mjs'), STUB_LAUNCHER)
    const s = session('sess-timeout', knownWork)
    await h.emit('session/created', s)
    await commitEvent(h, s, activity(LONG_TEXT))
    const digest = h.emit('session/disposed', s)
    await entered
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      let drained = false
      const cleanup = Promise.all(h.cleanups.map((close) => close())).then(() => { drained = true })
      await vi.advanceTimersByTimeAsync(3_999)
      expect(drained).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(drained).toBe(true)
      await cleanup
    } finally {
      vi.useRealTimers()
    }
    await digest
    expect(memlogLines(memlog)).toEqual([])
  })
})
