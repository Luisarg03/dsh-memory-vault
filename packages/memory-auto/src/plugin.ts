import { cpSync, existsSync, mkdirSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-compaction'
import { SessionLogOffset, type Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { extractTextContent } from '@deepseek-ai/dsh-llm/message'
import Schema from '@deepseek-ai/schemastery'
import { buildCommitCheckpointPrompt, buildCheckpointPrompt, defaultVaultPath, isGitCommit, resolveProjectKey } from './pure.js'
import { digestSessionDSM, transcriptOfDSM } from './digest.js'
import { skillsProvider } from './skills.js'
import { workspaceBinding } from './workspace.js'

export const name = 'memory-auto'

export interface Config {
  memoryPath: string
  serverDir: string
  provider: string
  model: string
  maxTokens: number
  minTranscriptChars: number
  enabled: boolean
}

export const Config: Schema<Config> = Schema.object({
  memoryPath: Schema.string().default(process.env.DSH_MEMORY_PATH ?? ''),
  serverDir: Schema.string().default(process.env.DSH_MEMORY_SERVER_DIR ?? ''),
  provider: Schema.string().default('deepseek-official'),
  model: Schema.string().default('deepseek-v4-flash'),
  maxTokens: Schema.number().default(2048),
  minTranscriptChars: Schema.number().default(200),
  enabled: Schema.boolean().default(true),
})

export const inject = ['llm']
const UNLOAD_DRAIN_MS = 4_000 // DSH force-exits the process at 5s.
const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)))

interface SessionEntry {
  session: Session
  cwd: string | undefined
  cursor: SessionLogOffset
  prefix: SessionLogOffset
  history?: Promise<boolean>
  key?: string
  bindingFingerprint?: string
  paused: boolean
  activity: string[]
  checkpoint?: 'commit' | 'compaction'
  idleDone: boolean
  controller?: AbortController
  running?: Promise<void>
}

function resolveServerDir(value: string): string {
  const dir = value.trim() || 'memory-vault-server'
  return isAbsolute(dir) ? dir : join(process.env.DSH_HOME?.trim() || join(homedir(), '.dsh'), dir)
}

/** Configured directories are trusted; never install on top of the bundle itself. */
function copyBundle(memoryPath: string, serverDir: string): void {
  const bundledServer = join(packageRoot, 'server')
  if (existsSync(join(bundledServer, 'server.py')) && resolve(bundledServer) !== resolve(serverDir)) {
    mkdirSync(serverDir, { recursive: true })
    cpSync(bundledServer, serverDir, { recursive: true, force: true })
  }
  const starter = join(packageRoot, 'vault')
  if (!process.env.MEMORY_VAULTS_CONFIG && !existsSync(join(memoryPath, 'type-registry.yaml')) && existsSync(starter)) {
    mkdirSync(memoryPath, { recursive: true })
    cpSync(starter, memoryPath, { recursive: true })
  }
}

function toolCommand(raw: string): string | undefined {
  try {
    const args: unknown = JSON.parse(raw)
    if (args && typeof args === 'object' && 'command' in args && typeof args.command === 'string') return args.command
  } catch {
    // Malformed events can precede schema validation by the harness.
  }
  return undefined
}

function workspaceChange(event: SessionEvent): { cwd?: unknown; host?: unknown } | undefined {
  // The working-directory service provides this extensible SessionEvent type.
  return (event as { type: string }).type === 'workspace-root/change'
    ? ((event as { data?: { cwd?: unknown; host?: unknown } }).data ?? {})
    : undefined
}

function track(entry: SessionEntry, line: string): void {
  const short = line.slice(0, 80)
  if (!entry.activity.includes(short)) {
    entry.activity.push(short)
    if (entry.activity.length > 20) entry.activity.shift()
  }
}

export function apply(ctx: Context, config: Config) {
  // Keep the skill available when disabled so it can explain that setting.
  ctx.inject(['skills'], (ctx) => { ctx.skills.registerProvider(() => skillsProvider) })
  if (!config.enabled) return

  const memoryPath = defaultVaultPath(config.memoryPath)
  const serverDir = resolveServerDir(config.serverDir)
  copyBundle(memoryPath, serverDir)
  if (!existsSync(join(serverDir, 'server.py'))) console.warn(`[memory-auto] vault server not found at ${serverDir}`)
  if (!process.env.MEMORY_VAULTS_CONFIG && !existsSync(join(memoryPath, 'type-registry.yaml'))) console.warn(`[memory-auto] vault starter not found at ${memoryPath}`)
  const digestConfig = { ...config, memoryPath, serverDir }
  const routerConfig = process.env.MEMORY_VAULTS_CONFIG
  const pinnedWorkspace = process.env.MEMORY_WORKSPACE ?? ''
  let initialRoutingFingerprint: string | undefined
  if (routerConfig) {
    try { initialRoutingFingerprint = workspaceBinding(routerConfig, pinnedWorkspace).fingerprint }
    catch (error) { console.warn('[memory-auto] routing unavailable:', error instanceof Error ? error.message : String(error)) }
  }

  const live = new Map<Session, SessionEntry>()
  const finishing = new Map<SessionEntry, Promise<void>>()
  let stopping = false
  let timedOut = false

  const logFailure = (entry: SessionEntry, error: unknown) => {
    console.warn(`[memory-auto] digest failed for ${entry.session.id}:`, error instanceof Error ? error.message : error)
  }

  const pause = (entry: SessionEntry, reason: string) => {
    if (entry.paused) return
    entry.paused = true
    entry.checkpoint = undefined
    entry.controller?.abort()
    console.warn(`[memory-auto] capture paused for session ${entry.session.id}: ${reason}; start a fresh session.`)
  }

  // A restored/forked prefix is immutable. Verify it once, and never send its
  // contents to the extractor. A distinct stored workspace or remote host
  // isn't safe to attribute to this object's header, even after resumption.
  const historySafe = (entry: SessionEntry) => entry.history ??= (async () => {
    if (entry.prefix === 0) return true
    try {
      const history = await entry.session.readEvents(SessionLogOffset(0), entry.prefix)
      if (history.length !== entry.prefix) throw new Error('incomplete stored history')
      for (const event of history) {
        const change = workspaceChange(event)
        if (change && (change.host !== undefined || change.cwd !== entry.session.header.cwd)) {
          pause(entry, 'stored history has a different workspace or a remote host')
          return false
        }
      }
      return true
    } catch (error) {
      pause(entry, `cannot verify stored history (${error instanceof Error ? error.message : String(error)})`)
      return false
    }
  })()

  const verify = async (entry: SessionEntry): Promise<string | undefined> => {
    if (entry.paused || timedOut || !(await historySafe(entry))) return
    const cwd = entry.cwd
    if (entry.paused || timedOut || !cwd) return
    if (routerConfig) {
      try {
        const binding = workspaceBinding(routerConfig, pinnedWorkspace)
        if (!initialRoutingFingerprint || binding.fingerprint !== initialRoutingFingerprint) throw new Error('routing requires a fresh connection')
        if (realpathSync(cwd) !== binding.workspace) throw new Error('session differs from the connection workspace')
        if (entry.bindingFingerprint && entry.bindingFingerprint !== binding.fingerprint) throw new Error('routing configuration changed')
        entry.bindingFingerprint = binding.fingerprint
        return (entry.key = binding.project)
      } catch (error) {
        pause(entry, error instanceof Error ? error.message : String(error))
        return
      }
    }
    const current = await resolveProjectKey(cwd, { vaultPath: memoryPath })
    if (entry.paused || timedOut || entry.cwd !== cwd) return
    if (!current.verified) {
      console.warn(`[memory-auto] capture skipped for ${entry.session.id}: ${current.message}`)
      return
    }
    if (entry.key && entry.key !== current.key) {
      pause(entry, `verified project changed from ${entry.key} to ${current.key}`)
      return
    }
    return (entry.key = current.key)
  }

  const capture = async (entry: SessionEntry): Promise<boolean> => {
    const { session } = entry
    const end = session.seq
    if (end <= entry.cursor || !entry.activity.length || entry.paused || timedOut) return false
    const key = await verify(entry)
    const directory = entry.cwd
    if (!key || !directory || entry.paused || timedOut) return false
    const events = await session.readEvents(entry.cursor, end)
    if (entry.paused || timedOut) return false
    if (events.length !== end - entry.cursor) throw new Error('incomplete transcript range')
    const controller = new AbortController()
    entry.controller = controller
    try {
      const completed = await digestSessionDSM(
        ctx, digestConfig, session.id, directory, key, transcriptOfDSM(events), controller.signal,
        async () => (await verify(entry)) === key,
      )
      if (completed) entry.cursor = end
      return completed
    } finally {
      entry.controller = undefined
    }
  }

  const finalCapture = (entry: SessionEntry): Promise<void> => {
    live.delete(entry.session)
    entry.checkpoint = undefined
    // If idle saved the prefix, capture() sees its updated cursor and only
    // reads the tail. The whole chain is tracked even after session disposal.
    const job = Promise.resolve(entry.running)
      .then(() => capture(entry))
      .then(() => undefined, (error: unknown) => logFailure(entry, error))
      .finally(() => { finishing.delete(entry) })
    finishing.set(entry, job)
    return job
  }

  ctx.on('session/created', (session) => {
    if (stopping) return
    const prefix = SessionLogOffset(Math.max(session.firstLifecycleSeq, session.inheritedEventCount))
    live.set(session, { session, prefix, cursor: prefix, cwd: session.header.cwd,
      activity: [], idleDone: false, paused: false })
  })

  ctx.on('session/disposed', (session) => {
    const entry = live.get(session)
    if (entry) return finalCapture(entry)
  })

  ctx.on('agent/status', ({ agent, status }) => {
    const entry = live.get(agent.session)
    if (status !== 'idle' || stopping || !entry || entry.paused || entry.idleDone || entry.running || !entry.activity.length) return
    entry.running = capture(entry)
      .then((completed) => { entry.idleDone = completed }, (error: unknown) => logFailure(entry, error))
      .finally(() => { entry.running = undefined })
  })

  ctx.on('session/event', (session, event) => {
    const entry = live.get(session)
    if (stopping || !entry || entry.paused) return
    const change = workspaceChange(event)
    if (change) {
      if (change.host !== undefined || typeof change.cwd !== 'string' || !isAbsolute(change.cwd)) {
        pause(entry, 'workspace is remote or not an absolute local path')
      } else if (change.cwd !== entry.cwd) {
        if (entry.activity.length) pause(entry, 'workspace changed after activity')
        else entry.cwd = change.cwd
      }
    } else if (event.type === 'tool/call') {
      const command = toolCommand(event.data.arguments)
      track(entry, `tool/call ${event.data.name}: ${command ?? ''}`)
      if (command && isGitCommit(command)) entry.checkpoint = 'commit'
    } else if (event.type === 'tool/result') {
      track(entry, 'tool/result')
    } else if (event.type === 'compaction/start' && entry.activity.length) {
      entry.checkpoint = 'compaction'
    } else if (event.type === 'user/message' || event.type === 'assistant/message') {
      const message = event.type === 'user/message' ? event.data : event.data.message
      if (message.role === 'user' && message.source.kind !== 'user') return
      const text = extractTextContent(message.content).trim()
      if (text) track(entry, `${event.type}: ${text}`)
    }
  })

  ctx.on('agent/pre-step', async ({ agent }, next) => {
    const decision = await next()
    const entry = live.get(agent.session)
    const checkpoint = entry?.checkpoint
    if (stopping || !entry || !checkpoint || decision.kind === 'reject') return decision
    const project = await verify(entry)
    if (!project || stopping || entry.paused || live.get(agent.session) !== entry || entry.checkpoint !== checkpoint) return decision
    entry.checkpoint = undefined
    const state = { project, hasActivity: true, checkpointDelivered: false, queuedCheckpoint: null }
    const text = checkpoint === 'commit' ? buildCommitCheckpointPrompt(state) : buildCheckpointPrompt(state, entry.activity.join('\n'))
    const message = createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'memory-auto' } })
    return { ...decision, messages: [...decision.messages, message] }
  })

  ctx.effect(() => async () => {
    stopping = true
    for (const entry of live.values()) finalCapture(entry)
    if (!finishing.size) return
    let timer: NodeJS.Timeout | undefined
    try {
      await Promise.race([
        Promise.all(finishing.values()),
        new Promise<void>((done) => {
          timer = setTimeout(() => {
            timedOut = true
            for (const entry of finishing.keys()) entry.controller?.abort()
            console.warn('[memory-auto] unload deadline reached; unfinished captures cancelled')
            done()
          }, UNLOAD_DRAIN_MS)
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  })

  console.log(`[memory-auto] active memoryPath=${memoryPath} serverDir=${serverDir} llm=${config.provider}/${config.model}`)
}
