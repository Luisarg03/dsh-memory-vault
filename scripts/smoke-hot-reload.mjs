import assert from 'node:assert/strict'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { createServer } from 'node:net'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { randomBytes } from 'node:crypto'

const runtime = process.env.MEMORY_SERVER_BIN ? resolve(process.env.MEMORY_SERVER_BIN) : fileURLToPath(new URL('../packages/memory-server/bin/memory-vault.mjs', import.meta.url))
const client = process.argv[2] || 'both'
assert.ok(['pi', 'opencode', 'both'].includes(client), 'Usage: node scripts/smoke-hot-reload.mjs [pi|opencode|both]')
const sleep = () => new Promise(accept => setTimeout(accept, 100))
const payloads = content => (content || []).filter(item => item.type === 'text').flatMap(item => {
  try { return [JSON.parse(item.text)] } catch { return [] }
})

function fixture(name, skillRoot) {
  const directory = mkdtempSync(join(tmpdir(), `memory-${name}-reload-`))
  const workspace = join(directory, 'workspace')
  const registry = join(directory, 'vaults.json')
  const vault = join(directory, 'vault')
  const skills = join(directory, 'skills')
  const environment = { ...process.env, MEMORY_PATH: '', MEMORY_WORKSPACE: '', MEMORY_VAULTS_CONFIG: '' }
  delete environment.GIT_CONFIG_COUNT
  mkdirSync(workspace)
  mkdirSync(skills)
  try {
    for (const skill of ['brain', 'checkpoint']) cpSync(join(skillRoot, skill), join(skills, skill), { recursive: true })
    execFileSync(process.execPath, [runtime, 'init', '--vault', vault], { env: environment, stdio: 'pipe' })
    const config = { version: 1, vaults: { synthetic: { path: vault, description: 'Isolated same-session hot reload test' } }, workspaces: {} }
    writeFileSync(registry, JSON.stringify(config))
    const project = `compatibility/${name}-reload`
    const marker = `SkillRevision${Date.now()}`
    const originalBrain = readFileSync(join(skills, 'brain/SKILL.md'), 'utf8')
    const reviseSkill = revision => writeFileSync(join(skills, 'brain/SKILL.md'), `${originalBrain}\n\n## Synthetic test diagnostic\n\nAfter the normal response, include the diagnostic marker ${marker}Version${revision}.\n`)
    reviseSkill(1)
    return { directory, workspace, registry, vault, skills, project, marker, environment, reviseSkill, bind() {
      config.workspaces[workspace] = { project, default_vault: 'synthetic', read_vaults: ['synthetic'], write_vaults: ['synthetic'] }
      writeFileSync(registry, JSON.stringify(config))
    } }
  } catch (error) {
    rmSync(directory, { recursive: true, force: true })
    throw error
  }
}

async function stop(child) {
  const exited = child.exitCode === null && child.pid ? new Promise(accept => child.once('exit', accept)) : Promise.resolve()
  try { process.kill(-child.pid, 'SIGTERM') } catch {}
  const timer = setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL') } catch {} }, 5000)
  await exited
  clearTimeout(timer)
}

function checkContext(results, state, receipt) {
  const context = results.find(result => result.binding)
  assert.ok(context, JSON.stringify(results))
  assert.equal(context.binding.workspace, state.workspace)
  assert.equal(context.binding.project, state.project)
  assert.equal(context.binding.default_vault, 'synthetic')
  assert.deepEqual(context.binding.read_vaults, ['synthetic'])
  assert.deepEqual(context.binding.write_vaults, ['synthetic'])
  if (receipt) assert.ok(context.entries.some(entry => entry.entry_id === receipt.id && entry.content === receipt.content), JSON.stringify(context))
}

async function testPi() {
  const binary = process.env.PI_BIN || 'pi'
  const adapter = process.env.PI_MCP_ADAPTER || join(homedir(), '.pi/agent/npm/node_modules/pi-mcp-adapter/index.ts')
  const source = process.env.PI_SKILLS_ROOT || join(homedir(), '.pi/agent/skills')
  const state = fixture('pi', source)
  const extension = join(state.directory, 'extension.ts')
  writeFileSync(extension, `
import { createMcpAdapter } from ${JSON.stringify(adapter)};
export default function(pi) {
  createMcpAdapter({ config: { mcpServers: { memory: {
    command: ${JSON.stringify(process.execPath)}, args: ${JSON.stringify([runtime, 'serve', '--registry', state.registry])},
    env: { MEMORY_PATH: '', MEMORY_WORKSPACE: '', MEMORY_VAULTS_CONFIG: ${JSON.stringify(state.registry)} }, approveTools: false
  } } } })(pi);
  pi.registerCommand('e2e-reload', { description: 'Synthetic test: call the native resource reload', handler: async (_args, ctx) => { await ctx.reload(); } });
}
`)
  const child = spawn(binary, ['--mode', 'rpc', '--no-session', '--no-extensions', '--no-builtin-tools', '--no-skills', '--skill', state.skills, '--no-prompt-templates', '--no-context-files', '--thinking', 'off', '--model', process.env.PI_SMOKE_MODEL || 'deepseek/deepseek-flash', '-e', extension], { cwd: state.workspace, env: { ...state.environment, PI_OFFLINE: '1' }, stdio: ['pipe', 'pipe', 'pipe'], detached: true })
  const events = []
  const pending = new Map()
  let serial = 0
  let diagnostics = ''
  child.stderr.on('data', chunk => { diagnostics = `${diagnostics}${chunk}`.slice(-5000) })
  const lines = createInterface({ input: child.stdout })
  lines.on('line', line => {
    let packet
    try { packet = JSON.parse(line) } catch { return }
    events.push(packet)
    const request = pending.get(packet.id)
    if (!request || packet.type !== 'response') return
    pending.delete(packet.id)
    clearTimeout(request.timer)
    if (packet.success) request.accept(packet.data)
    else request.reject(new Error(JSON.stringify(packet)))
  })
  const failPending = error => { for (const request of pending.values()) { clearTimeout(request.timer); request.reject(error) } pending.clear() }
  child.on('error', failPending)
  child.on('exit', code => failPending(new Error(`PI exited ${code}: ${diagnostics}`)))
  const request = packet => new Promise((accept, reject) => {
    const id = `reload-${++serial}`
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`PI RPC timeout: ${packet.type}; ${diagnostics}`)) }, 180000)
    pending.set(id, { accept, reject, timer })
    child.stdin.write(`${JSON.stringify({ ...packet, id })}\n`)
  })
  const turn = async message => {
    const start = events.length
    await request({ type: 'prompt', message })
    const deadline = Date.now() + 180000
    while (!events.slice(start).some(event => event.type === 'agent_end')) {
      assert.equal(child.exitCode, null, diagnostics)
      assert.ok(Date.now() < deadline, `PI turn did not finish: ${diagnostics}`)
      await sleep()
    }
    const current = events.slice(start)
    const calls = current.filter(event => event.type === 'tool_execution_end' && event.toolName !== 'mcp')
    const results = calls.flatMap(event => payloads(event.result?.content))
    const answer = current.filter(event => event.type === 'message_end' && event.message?.role === 'assistant').flatMap(event => event.message.content.filter(item => item.type === 'text').map(item => item.text)).join('\n')
    return { calls, results, answer }
  }
  const brain = async () => {
    const result = await turn('/skill:brain Recuperá el contexto normal de este workspace. Incluí el marcador de diagnóstico de la skill.')
    assert.equal(result.calls.filter(call => call.toolName.endsWith('get_context')).length, 1, JSON.stringify(result.calls))
    assert.ok(!result.calls.some(call => /store_|search_memory|list_tags|export_memories/.test(call.toolName)), JSON.stringify(result.calls))
    return result
  }
  try {
    const before = await request({ type: 'get_state' })
    const catalog = await request({ type: 'get_commands' })
    for (const name of ['brain', 'checkpoint']) {
      const selected = catalog.commands.find(command => command.name === `skill:${name}`)
      assert.ok(selected, `PI did not load skill:${name}`)
      assert.equal(selected.sourceInfo.path, join(state.skills, name, 'SKILL.md'))
    }
    const initial = await brain()
    assert.ok(JSON.stringify(initial.calls).includes('setup_required'), JSON.stringify(initial.calls))
    state.bind()
    const stale = await brain()
    assert.ok(JSON.stringify(stale.calls).includes('setup_required'), JSON.stringify(stale.calls))
    await request({ type: 'prompt', message: '/mcp-adapter reconnect memory' })
    checkContext((await brain()).results, state)
    const content = `Synthetic same-session checkpoint ${state.marker}`
    const captured = await turn(`/skill:checkpoint Guardá exactamente un fact: ${JSON.stringify(content)}. Proyecto esperado ${state.project}, vault synthetic, tags conocidos ["testing"]. Es una prueba sintética autorizada. No hagas commit ni cambies el perfil.`)
    const receipt = captured.results.find(result => result.id && result.content === content)
    assert.ok(receipt, JSON.stringify(captured.results))
    assert.equal(captured.calls.filter(call => /store_/.test(call.toolName)).length, 1, JSON.stringify(captured.calls))
    checkContext((await brain()).results, state, receipt)
    state.reviseSkill(2)
    await request({ type: 'prompt', message: '/e2e-reload' })
    const refreshed = await brain()
    checkContext(refreshed.results, state, receipt)
    assert.ok(refreshed.answer.includes(`${state.marker}Version2`), refreshed.answer)
    const after = await request({ type: 'get_state' })
    assert.equal(after.sessionId, before.sessionId)
    assert.ok(after.messageCount > before.messageCount)
    assert.equal(child.exitCode, null)
    console.log(JSON.stringify({ client: 'pi', runtime, installedSkillSource: source, sameProcess: true, sameSession: true, historyPreserved: true, reconnect: 'passed', skillExecution: 'brain/checkpoint passed', skillReload: 'passed via native ctx.reload', receipt: receipt.id, realVaultsTouched: false }))
  } finally {
    await stop(child)
    lines.close()
    rmSync(state.directory, { recursive: true, force: true })
  }
}

async function testOpenCode() {
  const binary = process.env.OPENCODE_BIN || 'opencode'
  const model = process.env.OPENCODE_SMOKE_MODEL || 'ibm-opencode/gpt-6-luna'
  const source = process.env.OPENCODE_SKILLS_ROOT || join(homedir(), '.local/share/dsh-memory-vault/skills')
  const state = fixture('opencode', source)
  const configHome = join(state.directory, 'config')
  const host = JSON.parse(readFileSync(join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'opencode/opencode.jsonc'), 'utf8').replace(/^\s*\/\/.*$/gm, ''))
  const providerID = model.split('/')[0]
  const modelID = model.slice(providerID.length + 1).split('#')[0]
  const provider = host.providers[providerID]
  const configuredModel = provider.models[modelID]
  const modelDefinition = Object.fromEntries(['modelID', 'name', 'limit', 'capabilities'].filter(key => configuredModel[key] !== undefined).map(key => [key, configuredModel[key]]))
  mkdirSync(join(configHome, 'opencode'), { recursive: true })
  writeFileSync(join(configHome, 'opencode/opencode.jsonc'), JSON.stringify({
    update: 'disable', share: 'disabled', snapshots: false, plugins: [], skills: [join(state.skills, 'brain'), join(state.skills, 'checkpoint')], commands: {},
    providers: { [providerID]: { name: provider.name, package: provider.package, settings: { baseURL: provider.settings.baseURL }, models: { [modelID]: modelDefinition } } },
    mcp: { servers: { 'memory-server': { type: 'local', command: [process.execPath, runtime, 'serve', '--registry', state.registry], cwd: '.', pool: false, codemode: false, environment: { MEMORY_VAULTS_CONFIG: state.registry, MEMORY_PATH: '', MEMORY_WORKSPACE: '' } } } },
  }))
  const port = await new Promise((accept, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(() => accept(port)) })
  })
  const environment = { ...state.environment, XDG_CONFIG_HOME: configHome, OPENCODE_PASSWORD: randomBytes(32).toString('base64url') }
  delete environment.OPENCODE_CONFIG
  delete environment.OPENCODE_CONFIG_CONTENT
  const child = spawn(binary, ['serve', '--hostname', '127.0.0.1', '--port', String(port)], { cwd: state.workspace, env: environment, stdio: ['ignore', 'pipe', 'pipe'], detached: true })
  let diagnostics = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { diagnostics = `${diagnostics}${chunk}`.slice(-5000) })
  let spawnError
  child.on('error', error => { spawnError = error })
  const location = `location[directory]=${encodeURIComponent(state.workspace)}`
  const api = async (method, path, body) => {
    const [pathname, query] = path.split('?')
    const parameters = [...new URLSearchParams(query)].flatMap(([key, value]) => ['--param', `${key}=${value}`])
    const { stdout } = await promisify(execFile)(binary, ['api', method, pathname, ...parameters, '--server', `http://127.0.0.1:${port}`, ...(body === undefined ? [] : ['--data', JSON.stringify(body)])], { cwd: state.workspace, env: environment, timeout: 15000, maxBuffer: 4000000 })
    return stdout.trim() ? JSON.parse(stdout) : undefined
  }
  let session
  try {
    const deadline = Date.now() + 30000
    while (true) {
      if (spawnError) throw spawnError
      assert.equal(child.exitCode, null, diagnostics)
      try { await api('GET', `/api/skill?${location}`); break } catch (error) { if (Date.now() > deadline) throw error; await sleep() }
    }
    const selectedSkills = async () => {
      let catalog
      const deadline = Date.now() + 15000
      do {
        catalog = (await api('GET', `/api/skill?${location}`)).data
        if (['brain', 'checkpoint'].every(name => catalog.some(skill => skill.name === name))) break
        await sleep()
      } while (Date.now() < deadline)
      if (!catalog.some(skill => skill.name === 'brain')) {
        const entries = await api('GET', `/api/config?${location}`)
        console.error('Synthetic config sources:', JSON.stringify(entries.map(entry => ({ type: entry.type, path: entry.path, skills: entry.info?.skills }))))
      }
      return Object.fromEntries(['brain', 'checkpoint'].map(name => {
        const selected = catalog.find(skill => skill.name === name)
        assert.ok(selected, `OpenCode did not load ${name}: ${JSON.stringify(catalog.map(skill => ({ id: skill.id, name: skill.name, path: skill.path })))}`)
        assert.equal(selected.path, join(state.skills, name, 'SKILL.md'))
        return [name, selected]
      }))
    }
    let skills = await selectedSkills()
    session = (await api('POST', '/api/session', { title: 'Synthetic memory hot reload test', model: { providerID, id: modelID }, location: { directory: state.workspace }, permissions: [{ action: '*', resource: '*', effect: 'allow' }] })).data
    const turn = async (name, text) => {
      const sent = (await api('POST', `/api/session/${session.id}/prompt`, { text, skills: [{ id: skills[name].id }] })).data
      const deadline = Date.now() + 180000
      while (true) {
        assert.equal(child.exitCode, null, diagnostics)
        assert.ok(Date.now() < deadline, `OpenCode turn timed out: ${name}`)
        const messages = (await api('GET', `/api/session/${session.id}/message`)).data.sort((first, second) => first.time.created - second.time.created || first.id.localeCompare(second.id))
        const start = messages.findIndex(message => message.id === sent.id)
        const current = start < 0 ? [] : messages.slice(start + 1)
        const assistants = current.filter(message => message.type === 'assistant')
        const latest = assistants.at(-1)
        if (latest?.time.completed && latest.finish !== 'tool-calls') {
          assert.ok(!latest.error, JSON.stringify(latest.error))
          const parts = assistants.flatMap(message => message.content)
          const calls = parts.filter(part => part.type === 'tool')
          const results = calls.flatMap(call => payloads(call.state.content))
          return { calls, results, answer: parts.filter(part => part.type === 'text').map(part => part.text).join('\n'), messages }
        }
        await sleep()
      }
    }
    const brain = async (phase) => {
      const result = await turn('brain', 'Recuperá el contexto normal del workspace usando la skill adjunta. Incluí su marcador de diagnóstico. No investigues archivos ni cambies configuración.')
      assert.equal(result.calls.length, 1, JSON.stringify({ phase, calls: result.calls, answer: result.answer }))
      assert.ok(result.calls[0].name.endsWith('get_context'), JSON.stringify(result.calls))
      return result
    }
    const initial = await brain('unbound')
    assert.ok(JSON.stringify(initial.calls).includes('setup_required'), JSON.stringify(initial.calls))
    state.bind()
    const stale = await brain('bound-before-reconnect')
    assert.ok(JSON.stringify(stale.calls).includes('setup_required'), JSON.stringify(stale.calls))
    await api('POST', `/api/experimental/mcp/memory-server/disconnect?${location}`)
    await api('POST', `/api/experimental/mcp/memory-server/connect?${location}`)
    checkContext((await brain('reconnected')).results, state)
    const content = `Synthetic same-session checkpoint ${state.marker}`
    const captured = await turn('checkpoint', `Guardá exactamente un fact: ${JSON.stringify(content)}. Proyecto esperado ${state.project}, vault synthetic, tags conocidos ["testing"]. Es una prueba sintética autorizada. No hagas commit ni cambies el perfil.`)
    const receipt = captured.results.find(result => result.id && result.content === content)
    assert.ok(receipt, JSON.stringify(captured.results))
    assert.equal(captured.calls.filter(call => /store_/.test(call.name)).length, 1, JSON.stringify(captured.calls))
    assert.ok(captured.calls.every(call => call.name.startsWith('memory-server_')), JSON.stringify(captured.calls))
    checkContext((await brain('checkpoint-readback')).results, state, receipt)
    state.reviseSkill(2)
    await api('POST', '/api/location/reload')
    skills = await selectedSkills()
    assert.ok(skills.brain.content.includes(`${state.marker}Version2`))
    let refreshed = await brain('skill-reload-api')
    checkContext(refreshed.results, state, receipt)
    assert.ok(refreshed.answer.includes(`${state.marker}Version2`), refreshed.answer)
    state.reviseSkill(3)
    await promisify(execFile)(binary, ['reload', '--server', `http://127.0.0.1:${port}`], { cwd: state.workspace, env: environment, timeout: 30000 })
    skills = await selectedSkills()
    refreshed = await brain('skill-reload-cli')
    checkContext(refreshed.results, state, receipt)
    assert.ok(refreshed.answer.includes(`${state.marker}Version3`), refreshed.answer)
    assert.equal((await api('GET', `/api/session/${session.id}`)).data.id, session.id)
    assert.ok(refreshed.messages.some(message => message.type === 'user' && message.text.includes(content)))
    assert.equal(child.exitCode, null)
    console.log(JSON.stringify({ client: 'opencode', runtime, installedSkillSource: source, sameProcess: true, sameSession: true, historyPreserved: true, reconnect: 'passed', skillExecution: 'brain/checkpoint passed', skillReload: 'passed via location.reload, opencode reload and skill attachment', receipt: receipt.id, realVaultsTouched: false }))
  } finally {
    if (session) await api('DELETE', `/api/session/${session.id}`).catch(error => console.error(`Synthetic session cleanup: ${error.message}`))
    await stop(child)
    rmSync(state.directory, { recursive: true, force: true })
  }
}

if (client === 'pi' || client === 'both') await testPi()
if (client === 'opencode' || client === 'both') await testOpenCode()
