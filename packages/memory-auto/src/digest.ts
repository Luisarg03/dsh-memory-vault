import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import readline from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { BlockAssembler, createUserMessage } from '@deepseek-ai/dsh-llm'
import { extractTextContent } from '@deepseek-ai/dsh-llm/message'
import type { FinishReason, GenerateOptions, Message } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { Context } from '@deepseek-ai/cordis'
import { workspaceBinding } from './workspace.js'

// dsh-llm 0.2 removed the catch-all 'plugin' message source kind: producers
// declare their own kind by augmenting MessageSourceMap (consumers fall
// through unknown kinds).
declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'memory-auto': { readonly kind: 'memory-auto' }
  }
}
import {
  buildExtractionPrompt,
  transcriptChunks,
  repairJson,
  validateEntries,
  type TagCatalogEntry,
  type ValidEntry,
} from './pure.js'

// Post-session digest runner: in-process LLM extraction via the harness's own
// `ctx.llm` service (no external CLI, no credentials of its own), followed by
// OKF writes through the vault's MCP server over stdio (`store_*` tools keep
// the Markdown source of truth and the SQLite FTS5 index in sync).

const MIN_DIGEST_TRANSCRIPT_CHARS = 200
const LLM_RETRIES = 3
const LLM_RETRY_DELAYS_MS = [2_000, 5_000]
const MCP_CALL_TIMEOUT_MS = 60_000
const TAG_CATALOG_LIMIT = 20
const TAG_CATALOG_QUERY_CHARS = 200

function log(msg: string) {
  console.log(`[memory-auto] ${msg}`)
}

/**
 * Bounded topic query for `list_tags`: project plus the head of the
 * transcript, collapsed to one line. Never the whole catalog, never the
 * whole transcript.
 */
export function deriveCatalogQuery(project: string, transcript: string, maxChars = TAG_CATALOG_QUERY_CHARS): string {
  const flat = transcript.replace(/\s+/g, ' ').trim()
  return `${project} ${flat}`.trim().slice(0, maxChars)
}

export interface TagCatalog {
  tags: TagCatalogEntry[]
  truncated: boolean
}

/** Pull one text blob out of a `tools/call` result, whatever its shape. */
function toolText(result: unknown): string {
  const r = result as any
  if (typeof r === 'string') return r
  if (Array.isArray(r?.content)) return r.content.map((c: any) => c?.text ?? '').join('')
  if (typeof r?.content === 'string') return r.content
  try {
    return JSON.stringify(r)
  } catch {
    return ''
  }
}

/** Normalize the shapes a `list_tags` result can take; null when unusable. */
export function parseTagCatalog(result: unknown): TagCatalog | null {
  try {
    const parsed: any = JSON.parse(toolText(result))
    const rows = parsed?.tags
    if (!Array.isArray(rows)) return null
    const tags: TagCatalogEntry[] = rows
      .filter((t: any) => typeof t?.name === 'string' && t.name.trim())
      .map((t: any) => ({
        name: String(t.name),
        ...(Array.isArray(t.aliases) ? { aliases: t.aliases.filter((a: any) => typeof a === 'string') } : {}),
      }))
    const truncated = parsed?.truncated === true
    return { tags, truncated }
  } catch {
    return null
  }
}

/**
 * Fetch the relevant tag catalog slice over an already-open client.
 * Returns null on ANY failure (unknown tool on an old server included):
 * the caller logs a warning and continues — validated server tags still
 * normalize on write, so a catalog miss must never lose content.
 */
export async function fetchTagCatalog(
  client: McpClient,
  query: string,
  opts: { project?: string; limit?: number } = {},
): Promise<TagCatalog | null> {
  try {
    const result = await client.callTool('list_tags', {
      ...(query.trim() ? { query: query.trim() } : {}),
      ...(opts.project ? { project: opts.project } : {}),
      limit: opts.limit ?? TAG_CATALOG_LIMIT,
    })
    return parseTagCatalog(result)
  } catch {
    return null
  }
}

export function transcriptOfDSM(events: readonly SessionEvent[]): string {
  const lines: string[] = []
  for (const event of events) {
    switch (event.type) {
      case 'user/message':
      case 'assistant/message': {
        const message = event.type === 'user/message' ? event.data : event.data.message
        if (message.role === 'user' && message.source.kind !== 'user') break
        const text = extractTextContent(message.content)
        if (text) lines.push(`## ${message.role}\n${text}`)
        break
      }
      case 'tool/call':
        lines.push(`## tool_call ${event.data.name}\n${event.data.arguments.slice(0, 1000)}`)
        break
      case 'tool/result': {
        const text = extractTextContent(event.data.message.content)
        if (text) lines.push(`## tool_result\n${text.slice(0, 1000)}`)
        break
      }
      // Compaction summaries may quote a restored/fork-inherited prefix.
    }
  }
  return lines.join('\n\n')
}

/** Translate a terminal stream finish into a thrown error, mirroring dsh's own summarizers. */
function finishError(finish: FinishReason): Error | undefined {
  switch (finish.kind) {
    case 'error':
    case 'aborted': {
      const error = new Error(finish.failure.message) as Error & { code?: string }
      error.code = finish.failure.code
      return error
    }
    default:
      return undefined
  }
}

export interface DigestConfig {
  memoryPath: string
  serverDir: string
  provider: string
  model: string
  maxTokens: number
  minTranscriptChars: number
}

export interface ExtractOptions {
  contextFiles?: { criticalFacts?: string; claude?: string }
  signal?: AbortSignal
  tagCatalog?: TagCatalogEntry[]
  omissionNote?: string
}

/**
 * Run one extraction call through the harness's `ctx.llm` service: build the
 * prompt, stream, assemble, repair and validate the JSON entries.
 */
export async function extractEntriesWithLlm(
  ctx: Context,
  config: DigestConfig,
  project: string,
  transcript: string,
  options: ExtractOptions = {},
): Promise<ValidEntry[]> {
  const { contextFiles, signal, tagCatalog = [], omissionNote } = options
  if (signal?.aborted) throw new DOMException('digest aborted', 'AbortError')
  const { system, user } = buildExtractionPrompt(project, transcript, contextFiles, tagCatalog, omissionNote)
  const assembler = new BlockAssembler()
  const messages: Message[] = [
    createUserMessage({
      content: [{ type: 'text', text: user }],
      source: { kind: 'memory-auto' },
    }),
  ]
  const generateOptions: GenerateOptions = {
    provider: config.provider,
    model: config.model,
    messages,
    system,
    maxTokens: config.maxTokens,
    ...(signal === undefined ? {} : { signal }),
  }
  for await (const chunk of ctx.llm.stream(generateOptions)) assembler.push(chunk)
  const error = finishError(assembler.finish)
  if (error !== undefined) throw error
  const text = assembler
    .blocks()
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('')
  const parsed = repairJson(text)
  if (!Array.isArray(parsed)) throw new Error('extraction did not return a JSON array')
  return validateEntries(parsed)
}

/** Minimal MCP stdio client for the vault server (spawned via its launcher: uv, pip venv fallback). */
export interface McpClient {
  callTool(name: string, args: Record<string, unknown>, timeoutMs?: number): Promise<unknown>
  close(): Promise<void>
}

export async function connectMcp(memoryPath: string, serverDir: string, signal?: AbortSignal): Promise<McpClient> {
  signal?.throwIfAborted()
  const launcher = join(serverDir, 'launcher.mjs')
  const [command, args] = existsSync(launcher)
    ? [process.execPath, [launcher]] as const
    : ['uv', ['run', '--directory', serverDir, 'python', 'server.py']] as const
  const child = spawn(command, args, {
    env: { ...process.env, MEMORY_PATH: memoryPath },
    stdio: ['pipe', 'pipe', 'inherit'],
  })
  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity })
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>()
  let nextId = 1
  let closing: Promise<void> | undefined
  let exited = false
  const onAbort = () => { void close(new DOMException('digest aborted', 'AbortError')) }
  const exit = new Promise<void>((done) => child.once('close', (code) => {
    exited = true
    done()
    void close(new Error(`memory-vault-server exited (code ${code})`))
  }))

  function close(error = new Error('memory-vault-server closed')): Promise<void> {
    if (closing) return closing
    closing = (async () => {
      signal?.removeEventListener('abort', onAbort)
      for (const { timer, reject } of pending.values()) {
        clearTimeout(timer)
        reject(error)
      }
      pending.clear()
      rl.close()
      child.stdin.end()
      if (exited) return
      child.kill('SIGTERM') // The launcher forwards this to its active child.
      let timer: NodeJS.Timeout | undefined
      try {
        await Promise.race([exit, new Promise<void>((done) => {
          timer = setTimeout(() => { child.kill('SIGKILL'); done() }, 500)
          timer.unref()
        })])
      } finally {
        clearTimeout(timer)
      }
    })()
    return closing
  }

  signal?.addEventListener('abort', onAbort, { once: true })
  child.on('error', (error) => { void close(error) })
  child.stdin.on('error', (error) => { void close(error) })
  rl.on('line', (line) => {
    let msg: { id?: number; error?: { message?: string }; result?: unknown } | null
    try { msg = JSON.parse(line) } catch { return }
    if (typeof msg?.id !== 'number') return
    const request = pending.get(msg.id)
    if (!request) return
    pending.delete(msg.id)
    clearTimeout(request.timer)
    if (msg.error) request.reject(new Error(`MCP error: ${msg.error.message ?? JSON.stringify(msg.error)}`))
    else request.resolve(msg.result)
  })
  const send = (method: string, params: unknown, timeoutMs = MCP_CALL_TIMEOUT_MS): Promise<unknown> =>
    new Promise((resolve, reject) => {
      if (closing || !child.stdin.writable) { reject(new Error('memory-vault-server is not running')); return }
      const id = nextId++
      const packet = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`MCP call ${method} timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      pending.set(id, { resolve, reject, timer })
      child.stdin.write(packet)
    })

  try {
    await send('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'memory-auto', version: '0.1.0' },
    })
    signal?.throwIfAborted()
    if (closing) throw new Error('memory-vault-server closed during handshake')
    child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized","params":{}}\n')
    return {
      callTool: async (name, args, timeoutMs) => {
        const result = await send('tools/call', { name, arguments: args }, timeoutMs)
        if ((result as { isError?: boolean } | null)?.isError) throw new Error(`tool ${name} failed: ${toolText(result)}`)
        return result
      },
      close,
    }
  } catch (error) {
    await close()
    throw error
  }
}

/**
 * Write validated OKF entries through the vault server's `store_*` tools,
 * which upsert both the Markdown file and the SQLite FTS5 index. Tags pass
 * through untouched: the server normalizes aliases/new tags centrally and
 * reports them back (`tags` + `new_tags`), which we surface in the log.
 */
export async function writeEntries(
  client: McpClient,
  project: string,
  entries: ValidEntry[],
  signal?: AbortSignal,
  stillValid: () => Promise<boolean> = async () => true,
): Promise<{ upserted: number; failed: number; newTags: string[] }> {
  let upserted = 0
  let failed = 0
  const newTags: string[] = []
  if (entries.some((entry) => entry.routing_conflict)) {
    console.warn('[memory-auto] destination requires user confirmation; capture remains pending')
    return { upserted: 0, failed: entries.length, newTags }
  }
  for (const [index, e] of entries.entries()) {
    if (signal?.aborted || !(await stillValid()) || signal?.aborted) {
      failed += entries.length - index
      break
    }
    try {
      const res = await client.callTool(`store_${e.entry_type}`, {
        project,
        content: e.content,
        ...(e.description ? { description: e.description } : {}),
        tags: e.tags,
        // Only store_fact accepts and persists confidence. Sending it for every
        // type silently discarded it, so send it where it actually lands.
        ...(e.entry_type === 'fact' ? { confidence: e.confidence } : {}),
        ...(e.openspec_change_id ? { openspec_change_id: e.openspec_change_id } : {}),
      })
      // The server accepted the write; count it honestly even if an abort raced
      // the response. The caller keeps its cursor back and the vault upserts.
      upserted += 1
      try {
        const parsed = JSON.parse(toolText(res))
        const nt = parsed?.new_tags ?? []
        for (const t of nt) {
          if (typeof t === 'string' && t && !newTags.includes(t)) newTags.push(t)
        }
      } catch {
        // old server without new_tags: nothing to collect, still a success
      }
    } catch (err) {
      failed += 1
      console.warn(`[memory-auto] store_${e.entry_type} failed:`, err instanceof Error ? err.message : err)
    }
  }
  return { upserted, failed, newTags }
}

/** True when the caller can advance its cursor, even if there was nothing to store. */
export async function digestSessionDSM(
  ctx: Context,
  config: DigestConfig,
  sessionId: string,
  directory: string,
  project: string,
  text: string,
  signal?: AbortSignal,
  stillValid: () => Promise<boolean> = async () => true,
): Promise<boolean> {
  if (!project.trim() || signal?.aborted) return false
  text = text.trim()
  if (!text || text.length < (config.minTranscriptChars ?? MIN_DIGEST_TRANSCRIPT_CHARS)) return true
  let scope = ''
  if (process.env.MEMORY_VAULTS_CONFIG) {
    try {
      const binding = workspaceBinding(process.env.MEMORY_VAULTS_CONFIG, process.env.MEMORY_WORKSPACE ?? '')
      if (binding.project !== project) return false
      scope = `\nstorage_scope: ${binding.scope}`
    } catch (error) {
      console.warn('[memory-auto] routing unavailable:', error instanceof Error ? error.message : String(error))
      return false
    }
  }
  const transcript = `## context\nproject: ${project}\ndirectory: ${directory}${scope}\n\n${text}`
  const { chunks, omittedChars } = transcriptChunks(transcript)
  const omissionNote = omittedChars ? `omitted ${omittedChars} characters between the opening and latest content` : ''
  if (omissionNote) console.warn(`[memory-auto] digest ${sessionId}: ${omissionNote}`)

  let client: McpClient | undefined
  try {
    client = await connectMcp(config.memoryPath, config.serverDir, signal)
    const catalog = await fetchTagCatalog(client, deriveCatalogQuery(project, transcript))
    if (!catalog) log(`digest ${sessionId}: tag catalog unavailable; store still validates tags`)
    const entries: ValidEntry[] = []
    for (const chunk of chunks) {
      const timeout = AbortSignal.timeout(30_000)
      const extractionSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
      for (let attempt = 0; ; attempt += 1) {
        extractionSignal.throwIfAborted()
        if (!(await stillValid())) return false
        extractionSignal.throwIfAborted()
        try {
          entries.push(...await extractEntriesWithLlm(ctx, config, project, chunk, {
            signal: extractionSignal, tagCatalog: catalog?.tags ?? [], omissionNote,
          }))
          break
        } catch (error) {
          if (extractionSignal.aborted || attempt + 1 >= LLM_RETRIES) throw error
          await delay(LLM_RETRY_DELAYS_MS[attempt], undefined, { signal: extractionSignal })
        }
      }
    }
    const { upserted, failed, newTags } = await writeEntries(client, project, entries, signal, stillValid)
    log(`digest ${sessionId}: ${upserted} upserted, ${failed} failed (${entries.length} extracted)${newTags.length > 0 ? ` new tags: ${newTags.join(', ')}` : ''}`)
    return failed === 0 && !signal?.aborted
  } catch (error) {
    console.warn(`[memory-auto] digest ${sessionId} failed:`, error instanceof Error ? error.message : error)
    return false
  } finally {
    await client?.close()
  }
}
