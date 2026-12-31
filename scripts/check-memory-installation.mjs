import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { pathToFileURL } from 'node:url'

const require = createRequire(new URL('../packages/memory-opencode/package.json', import.meta.url))
const { parse } = require('yaml')
const CONTRACT = 'workspace-binding-v1'

export function inspectSkillRoot(root) {
  const issues = []
  for (const name of ['brain', 'checkpoint']) {
    const file = join(root, name, 'SKILL.md')
    let content
    let metadata
    try {
      content = readFileSync(file, 'utf8')
      const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content)
      if (!match) throw new Error('Missing frontmatter')
      metadata = parse(match[1])
    } catch {
      issues.push(`${file}: missing or invalid skill`)
      continue
    }
    if (metadata?.name !== name || metadata?.metadata?.['memory-vault-contract'] !== CONTRACT) {
      issues.push(`${file}: stale or missing ${CONTRACT} contract`)
    }
    for (const field of ['get_context', 'setup_required', 'binding.workspace', 'binding.project', 'binding.default_vault']) {
      if (!content.includes(field)) issues.push(`${file}: missing ${field} safeguard`)
    }
    if (/~\/\.memories|\$HOME\/\.memories|\.dsh-trabajo\/memories|DSH_MEMORY_PATH/.test(content)) {
      issues.push(`${file}: legacy vault-path instructions remain`)
    }
  }
  return issues
}

export function inspectPiConfig(file) {
  let config
  try {
    config = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return [`${file}: missing or invalid plain JSON config`]
  }
  if (!config || typeof config !== 'object' || !config.mcpServers || typeof config.mcpServers !== 'object' || Array.isArray(config.mcpServers)) {
    return [`${file}: invalid MCP server map`]
  }
  const servers = Object.entries(config.mcpServers ?? {}).filter(([name]) => /memory|vault/i.test(name))
  if (!servers.length) return [`${file}: no memory server to verify`]
  const issues = []
  for (const [name, server] of servers) {
    if (!server || typeof server !== 'object' || Array.isArray(server)) {
      issues.push(`${file}: ${name} has an invalid server definition`)
      continue
    }
    const env = server.env ?? {}
    const args = Array.isArray(server.args) ? server.args : []
    const registryIndex = args.indexOf('--registry')
    const registry = env.MEMORY_VAULTS_CONFIG || (registryIndex >= 0 && args[registryIndex + 1])
    if (typeof registry !== 'string' || !registry.trim()) issues.push(`${file}: ${name} has no router registry`)
    if (env.MEMORY_PATH) issues.push(`${file}: ${name} retains a legacy MEMORY_PATH`)
    if (server.cwd && server.cwd !== '.' && !(typeof env.MEMORY_WORKSPACE === 'string' && env.MEMORY_WORKSPACE.trim())) {
      issues.push(`${file}: ${name} pins cwd without forwarding MEMORY_WORKSPACE`)
    }
  }
  return issues
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { values } = parseArgs({ options: {
    skills: { type: 'string', multiple: true, default: [] },
    'pi-config': { type: 'string', multiple: true, default: [] },
  } })
  const issues = [
    ...values.skills.flatMap(inspectSkillRoot),
    ...values['pi-config'].flatMap(inspectPiConfig),
  ]
  if (!values.skills.length && !values['pi-config'].length) {
    console.error('Usage: node scripts/check-memory-installation.mjs --skills ROOT [--pi-config FILE]')
    process.exitCode = 1
  } else if (issues.length) {
    for (const issue of issues) console.error(issue)
    process.exitCode = 1
  } else {
    console.log('PASS: skill contracts and supplied PI router configs. No vaults opened or clients restarted.')
  }
}
