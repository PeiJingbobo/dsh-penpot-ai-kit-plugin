/**
 * dsh-penpot-ai-kit-plugin — serve penpot/penpot-ai-kit as native DSH skills, behind a
 * verified Penpot MCP gate.
 *
 * A DeepSeek Harness bundle (`dsh.bundle`). It contributes:
 *
 * 1. A skill provider on `ctx.skills` for the vendored upstream library plus a
 *    local `penpot-setup` skill. When no Penpot MCP is usable, the provider
 *    exposes ONLY `penpot-setup`: the upstream design skills are not in the
 *    catalog at all.
 *
 * 2. A durable first-step reminder that forbids Penpot design work while the
 *    gate is closed, and routes the user to the config file.
 *
 * 3. `penpot_kit_status` and `penpot_kit_reconnect`, native tools reporting
 *    `{configured, connected, serverName, toolCount, error, configPath}`.
 *    `penpot_kit_reconnect` disposes and remounts the plugin-managed MCP client
 *    so a connection that gave up reconnecting recovers without a host restart.
 *
 * 4. The MCP connection itself: if the host already exposes
 *    `mcp__<serverName>__*` tools, the gate reuses them; otherwise it mounts
 *    `@deepseek-ai/dsh-mcp-client` as a child plugin. The import is dynamic and
 *    every failure is contained, so a missing config, a bad URL, or an
 *    unresolvable package can never fail host startup.
 *
 * Zero runtime dependencies, no build step, pure ESM.
 */

import { createMcpGate } from './lib/gate.mjs'
import { providerPaths, PenpotKitSkillProvider, SETUP_SKILL_NAME } from './lib/provider.mjs'
import { registerGateReminder, registerWorkflowReminder } from './lib/reminder.mjs'
import { resolveConfigPath } from './lib/config.mjs'

export const name = 'dsh-penpot-ai-kit-plugin'
export const inject = ['skills', 'tools']

export const STATUS_TOOL_NAME = 'penpot_kit_status'
export const RECONNECT_TOOL_NAME = 'penpot_kit_reconnect'

/** Per-context gate handle for tests and inspection (never returned from apply). */
const gates = new WeakMap()
export function gateFor(ctx) {
  return gates.get(ctx)
}
export const DEFAULT_PROVIDER_NAME = 'dsh-penpot-ai-kit-plugin'
export const DEFAULT_RANK = 650
export const DEFAULT_SOURCE = 'penpot-ai-kit'
export const DEFAULT_CONNECT_TIMEOUT_MS = 10_000

const RESERVED_PROVIDER = 'runtime'

/** Row configuration, all optional. */
function resolvePluginConfig(config = {}) {
  const providerName = config.providerName ?? DEFAULT_PROVIDER_NAME
  if (typeof providerName !== 'string' || providerName.length === 0) {
    throw new Error('dsh-penpot-ai-kit-plugin: providerName must be a non-empty string')
  }
  if (providerName === RESERVED_PROVIDER) {
    throw new Error(`dsh-penpot-ai-kit-plugin: providerName "${RESERVED_PROVIDER}" is reserved`)
  }
  const rank = config.rank ?? DEFAULT_RANK
  if (!Number.isFinite(rank)) throw new Error('dsh-penpot-ai-kit-plugin: rank must be a finite number')
  const source = config.source ?? DEFAULT_SOURCE
  if (typeof source !== 'string' || source.length === 0) {
    throw new Error('dsh-penpot-ai-kit-plugin: source must be a non-empty string')
  }
  const connectTimeoutMs = config.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS
  if (!Number.isFinite(connectTimeoutMs) || connectTimeoutMs < 0) {
    throw new Error('dsh-penpot-ai-kit-plugin: connectTimeoutMs must be a non-negative number')
  }
  const paths = providerPaths(config)
  return {
    providerName,
    rank,
    source,
    connectTimeoutMs,
    configPath: config.configPath === undefined ? resolveConfigPath() : config.configPath,
    importMcp: config.importMcp,
    ...paths,
  }
}

const STATUS_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    configured: { type: 'boolean' },
    connected: { type: 'boolean' },
    serverName: { type: 'string' },
    toolCount: { type: 'integer' },
    error: { oneOf: [{ type: 'string' }, { type: 'null' }] },
    configPath: { type: 'string' },
  },
  required: ['configured', 'connected', 'serverName', 'toolCount', 'error', 'configPath'],
  additionalProperties: false,
}

function renderStatus(_args, value) {
  return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
}

/** The model-facing status tool; kept dependency-free (raw JSON Schema). */
export function registerStatusTool(ctx, gate) {
  const statusTool = {
    name: STATUS_TOOL_NAME,
    description:
      'Report whether the Penpot MCP connection for the dsh-penpot-ai-kit-plugin plugin is configured and usable. '
      + 'Returns the config file path, the expected server name, the live mcp__<serverName>__* tool count, '
      + 'and the last error. Call this before any Penpot work and whenever the user asks to set up Penpot. '
      + 'If it reports configured=true and connected=false after a connection that worked earlier, call '
      + 'penpot_kit_reconnect instead of restarting DSH.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: STATUS_OUTPUT_SCHEMA,
      render: renderStatus,
    },
    async execute() {
      // Self-heal the common setup flow: config created after the host started.
      if (!gate.isAvailable()) {
        gate.reload()
        if (gate.loaded?.configured === true && gate.toolCount() === 0 && gate.state === 'idle') {
          await gate.start()
        }
      }
      return gate.status()
    },
    presentCall() {
      return { card: 'generic', title: 'Penpot MCP status', kind: 'read' }
    },
  }
  return ctx.tools.register(statusTool)
}

/**
 * Force a fresh Penpot MCP client without restarting DSH.
 *
 * Safe to call repeatedly and concurrently: calls coalesce into one reconnect,
 * the old plugin-managed child fiber is disposed before the replacement is
 * mounted, and every failure is returned as a status object (never thrown).
 */
export function registerReconnectTool(ctx, gate) {
  const reconnectTool = {
    name: RECONNECT_TOOL_NAME,
    description:
      'Reconnect / refresh the Penpot MCP tools for the dsh-penpot-ai-kit-plugin plugin without restarting DSH. '
      + 'Disposes the plugin-managed Penpot MCP client (if any), re-reads the config file, and mounts a fresh client. '
      + 'Call this when penpot_kit_status reports configured=true and connected=false — especially after tools '
      + 'were lost when a dropped connection exhausted automatic reconnect attempts — or right after editing the '
      + 'MCP config file. Returns the same status object as penpot_kit_status; if the server is still unreachable, '
      + 'connected stays false and error explains why.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: STATUS_OUTPUT_SCHEMA,
      render: renderStatus,
    },
    async execute() {
      return gate.reconnect()
    },
    presentCall() {
      return { card: 'generic', title: 'Reconnect Penpot MCP', kind: 'read' }
    },
  }
  return ctx.tools.register(reconnectTool)
}

/**
 * Register the provider, the status tool, the durable reminder, and the
 * availability listener. Never throws for a missing config.
 */
export async function apply(ctx, config = {}) {
  if (typeof ctx?.skills?.registerProvider !== 'function') {
    throw new Error('dsh-penpot-ai-kit-plugin requires the `skills` service (dsh-skill); add @deepseek-ai/dsh-base or equivalent to the profile')
  }
  if (typeof ctx?.tools?.register !== 'function') {
    throw new Error('dsh-penpot-ai-kit-plugin requires the `tools` service (dsh-tools)')
  }

  const resolved = resolvePluginConfig(config)
  const gate = createMcpGate(ctx, {
    configPath: resolved.configPath,
    connectTimeoutMs: resolved.connectTimeoutMs,
    importMcp: resolved.importMcp,
    logger: ctx.logger,
  })

  await gate.start()

  let invalidate = () => {}
  ctx.skills.registerProvider(control => {
    invalidate = () => {
      try { control.invalidate() } catch { /* registration already disposed */ }
    }
    gate.onChange = invalidate
    const provider = new PenpotKitSkillProvider(ctx, control, {
      providerName: resolved.providerName,
      source: resolved.source,
      rank: resolved.rank,
      resourceRoot: resolved.resourceRoot,
      skillsDir: resolved.skillsDir,
      localSkillsDir: resolved.localSkillsDir,
    }, gate)
    return provider
  })

  registerStatusTool(ctx, gate)
  registerReconnectTool(ctx, gate)
  registerGateReminder(ctx, gate)
  registerWorkflowReminder(ctx, gate)

  let lastCount = gate.toolCount()
  ctx.on('tools/change', () => {
    gate.refresh()
    const count = gate.toolCount()
    if (count !== lastCount) {
      lastCount = count
      invalidate()
    }
  })

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => { void gate.dispose() }, 'penpot-ai-kit.gate')
  }

  const status = gate.status()
  ctx.logger?.info?.(
    `dsh-penpot-ai-kit-plugin: gate ${status.connected ? 'open' : 'closed'} (${status.toolCount} mcp__${status.serverName}__* tools; config ${status.configPath})`,
  )
  if (!status.configured) {
    ctx.logger?.warn?.(`dsh-penpot-ai-kit-plugin: serving only "${SETUP_SKILL_NAME}" until a Penpot MCP config exists at ${status.configPath}`)
  }

  // Cordis collects a plugin apply()'s return value as an effect. Returning a
  // plain object makes activation fail with `TypeError: Invalid effect`, so
  // apply must resolve to undefined and expose the gate out of band.
  gates.set(ctx, gate)
}

export { parseFrontmatter, toSkillFields } from './lib/frontmatter.mjs'
export { loadConfig, validateConfig, resolveConfigPath, defaultConfigPath, CONFIG_ENV } from './lib/config.mjs'
export { createMcpGate } from './lib/gate.mjs'
export { PenpotKitSkillProvider, providerPaths, rewriteSkillRelativePaths, SETUP_SKILL_NAME } from './lib/provider.mjs'
export { renderGateReminder, renderWorkflowReminder, GATE_SOURCE_KIND, WORKFLOW_SOURCE_KIND } from './lib/reminder.mjs'

/** Absolute path to the vendored kit root (contains skills/, shared/, …). */
export { PACKAGE_ROOT } from './lib/provider.mjs'
