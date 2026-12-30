import { createHash } from 'node:crypto'
import { readFileSync, realpathSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { isValidProjectKeySyntax } from './pure.js'

export function workspaceBinding(configPath: string, workspace: string) {
  if (!isAbsolute(workspace)) throw new Error('MEMORY_WORKSPACE must be an absolute directory')
  const root = realpathSync(workspace)
  const text = readFileSync(configPath, 'utf8')
  const config = JSON.parse(text)
  if (config?.version !== 1 || !config.workspaces || !config.vaults) throw new Error('Invalid routing configuration')
  const key = Object.keys(config.workspaces).find((candidate) => isAbsolute(candidate) && realpathSync(candidate) === root)
  const binding = key ? config.workspaces[key] : undefined
  if (!binding) throw new Error('setup_required: bind the workspace and reconnect')
  if (!isValidProjectKeySyntax(binding.project) || typeof binding.default_vault !== 'string' ||
      !Array.isArray(binding.read_vaults) || !Array.isArray(binding.write_vaults) ||
      !binding.read_vaults.includes(binding.default_vault) || !binding.write_vaults.includes(binding.default_vault)) {
    throw new Error('Invalid workspace binding')
  }
  const vault = config.vaults[binding.default_vault]
  if (!vault || typeof vault.description !== 'string' || typeof vault.path !== 'string' || !isAbsolute(vault.path)) {
    throw new Error('Invalid default vault')
  }
  return { workspace: root, project: binding.project as string, scope: vault.description as string,
    fingerprint: createHash('sha256').update(text).digest('hex') }
}
