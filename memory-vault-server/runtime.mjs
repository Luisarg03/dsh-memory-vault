import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { main as launch } from './launcher.mjs'

const SERVER_DIR = dirname(fileURLToPath(import.meta.url))
const HELP = `Memory Vault — client-independent MCP server (stdio)

Usage:
  memory-vault [serve] [--vault PATH | --registry PATH] [--workspace PATH]
  memory-vault init [--vault PATH]
  memory-vault admin [administration arguments]

Environment:
  MEMORY_PATH            Single vault (default: ~/.memories)
  MEMORY_VAULTS_CONFIG   Opt-in workspace/vault registry; never auto-created
  MEMORY_WORKSPACE       Bound workspace (default: caller cwd in router mode)

Serve initializes a new single vault from the bundled starter. Existing data is
never overwritten. Router mode requires explicit registration and binding.
Admin runs the existing local administration CLI; use admin --help for details.
Python >=3.11 is required. uv is preferred; pip/venv is the fallback.
First environment setup may require network. Diagnostics go to stderr.
`

export function initializeVault(path, starter) {
  const target = resolve(path)
  const registry = join(target, 'type-registry.yaml')
  const existing = lstatSync(target, { throwIfNoEntry: false })
  if (existing) {
    if (!existing.isDirectory()) throw new Error(`Vault must be a directory, not a file or symlink: ${target}`)
    const marker = lstatSync(registry, { throwIfNoEntry: false })
    if (marker?.isFile()) return { path: target, created: false }
    if (readdirSync(target).length) throw new Error(`Refusing to initialize a non-empty vault without a regular type-registry.yaml: ${target}`)
  }
  if (!lstatSync(join(starter, 'type-registry.yaml'), { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`Vault starter is missing: ${starter}`)
  }
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
  const staging = mkdtempSync(join(dirname(target), `.${basename(target)}.init-`))
  try {
    for (const name of ['type-registry.yaml', 'tag-vocabulary.json', 'templates', 'README.md']) {
      cpSync(join(starter, name), join(staging, name), { recursive: true })
    }
    try {
      renameSync(staging, target)
    } catch (error) {
      if (!['EEXIST', 'ENOTEMPTY'].includes(error.code) || !lstatSync(registry, { throwIfNoEntry: false })?.isFile()) throw error
      return { path: target, created: false }
    }
    return { path: target, created: true }
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}

export async function runCli(args = process.argv.slice(2), serverDir = SERVER_DIR) {
  if (args[0] === '--help' || args[0] === '-h') {
    process.stdout.write(HELP)
    return
  }
  const command = args[0] && !args[0].startsWith('-') ? args[0] : 'serve'
  const options = command === args[0] ? args.slice(1) : args
  if (command === 'admin') return launch(serverDir, { script: 'cli.py', args: options })
  if (!['serve', 'init'].includes(command)) throw new Error(`Unknown command: ${command}. Use --help.`)
  const values = new Map()
  for (let index = 0; index < options.length; index += 2) {
    const flag = options[index]
    const value = options[index + 1]
    if (!['--vault', '--registry', '--workspace'].includes(flag) || !value || value.startsWith('--') || values.has(flag)) {
      throw new Error(`Invalid or repeated option: ${flag}. Use --help.`)
    }
    values.set(flag, resolve(value))
  }
  const registry = values.get('--registry') ?? process.env.MEMORY_VAULTS_CONFIG
  if (values.has('--vault') && registry) throw new Error('--vault cannot be combined with router mode. Use a separate connection.')
  if (command === 'init' && (registry || values.has('--workspace'))) throw new Error('init is for a single vault. Use admin for routed vaults.')
  if (values.has('--registry')) process.env.MEMORY_VAULTS_CONFIG = registry
  if (values.has('--workspace')) process.env.MEMORY_WORKSPACE = values.get('--workspace')
  if (!registry) {
    const vault = values.get('--vault') ?? (process.env.MEMORY_PATH || join(homedir(), '.memories'))
    const bundled = join(serverDir, '..', 'vault')
    const starter = existsSync(bundled) ? bundled : join(serverDir, '..', 'memory-vault')
    const result = initializeVault(vault, starter)
    process.env.MEMORY_PATH = result.path
    if (command === 'init') {
      process.stdout.write(`${JSON.stringify(result)}\n`)
      return
    }
    if (result.created) console.error(`[memory-vault] initialized ${result.path}`)
  }
  await launch(serverDir)
}

export async function main() {
  try {
    await runCli()
  } catch (error) {
    console.error(`[memory-vault] ${error.message}`)
    process.exitCode = 1
  }
}

if (process.argv[1] && existsSync(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) await main()
