#!/usr/bin/env node
/**
 * The Penpot MCP gate.
 *
 * Availability is observed, not assumed: `connected` means the harness tool
 * registry currently exposes at least one `mcp__<serverName>__*` tool. The gate
 * either reuses an already-mounted MCP client or mounts
 * `@deepseek-ai/dsh-mcp-client` as a child plugin of this bundle. Every failure
 * path is contained — a missing file, a bad URL, or an unresolvable package
 * leaves the host running and the gate closed.
 *
 * A managed child client can also be refreshed in place (`reconnect()`): its
 * fiber is disposed (which unregisters its tools and releases the serverName
 * reservation) and a fresh client is mounted. This recovers from the
 * mcp-client giving up after exhausting its reconnect budget without restarting
 * the host.
 */

import { loadConfig, resolveConfigPath, configuredServerName, toMcpClientConfig, DEFAULT_SERVER_NAME } from './config.mjs'

export const CONNECT_TIMEOUT_MS = 10_000

/** Error text safe to show a model: unwrap the mcp-client cause chain once. */
export function describeError(error) {
  if (error === undefined || error === null) return undefined
  const message = typeof error === 'string' ? error : error?.message ?? String(error)
  const cause = typeof error === 'object' ? error?.cause : undefined
  const causeMessage = typeof cause === 'string' ? cause : cause?.message
  if (causeMessage !== undefined && causeMessage !== '' && causeMessage !== message) {
    return `${message}: ${causeMessage}`
  }
  return message
}

/**
 * @param {object} ctx - cordis context with `tools` (and usually `logger`).
 * @param {object} [options]
 * @param {string} [options.configPath] - override (defaults to env/home resolution).
 * @param {number} [options.connectTimeoutMs] - startup wait cap.
 * @param {() => Promise<object>} [options.importMcp] - test seam for the dynamic import.
 */
export function createMcpGate(ctx, options = {}) {
  const configPath = options.configPath ?? resolveConfigPath()
  const connectTimeoutMs = options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS
  const importMcp = options.importMcp ?? (() => import('@deepseek-ai/dsh-mcp-client'))
  const logger = options.logger ?? ctx?.logger

  let loaded = loadConfig(configPath)
  // idle | mounting | mounted | reconnecting | reused | failed | timeout | lost | stuck
  let state = 'idle'
  let mountError
  let fiber
  let disposed = false
  let lastToolCount = 0
  /** True once this gate has observed a live tool set for the configured server. */
  let everConnected = false
  /** True when the tools were pre-existing host tools rather than our child client. */
  let external = false
  /** Serializes start / reconnect operations. */
  let operation = Promise.resolve()
  let reconnecting

  const serverName = () => configuredServerName(loaded)

  /**
   * Names of tools currently visible through `ctx.tools`.
   *
   * DSH 0.3 replaced the old `ToolRuntime.schemas()` projection with the
   * `getAll()` registry query; older installs still expose only `schemas()`.
   * Support both so the gate never mistakes a missing method for "0 tools".
   */
  function toolNames() {
    const tools = ctx?.tools
    if (tools === undefined || tools === null) return []
    try {
      if (typeof tools.getAll === 'function') {
        const definitions = tools.getAll()
        if (Array.isArray(definitions)) {
          return definitions.map(definition => definition?.name).filter(name => typeof name === 'string')
        }
      }
    } catch { /* fall through to the legacy projection */ }
    try {
      if (typeof tools.schemas === 'function') {
        const schemas = tools.schemas()
        if (Array.isArray(schemas)) {
          return schemas.map(schema => schema?.name).filter(name => typeof name === 'string')
        }
      }
    } catch { /* tools service unavailable */ }
    return []
  }

  function toolCount() {
    const prefix = `mcp__${serverName()}__`
    return toolNames().filter(name => name.startsWith(prefix)).length
  }

  function isAvailable() {
    return loaded.configured === true && state !== 'stuck' && toolCount() > 0
  }

  /**
   * Reconcile the state machine with the live registry.
   *
   * A connection that worked earlier and then lost every tool is `lost`, not
   * plain `mounted`: the mcp-client may have exhausted its reconnect budget and
   * stopped trying. Keeping that distinction is what lets status explain the
   * real fault and point at reconnect.
   */
  function observe() {
    const count = toolCount()
    if (loaded.configured === true && state !== 'stuck') {
      if (count > 0) {
        everConnected = true
        if (state === 'idle' || state === 'failed' || state === 'timeout' || state === 'lost') {
          state = 'mounted'
          mountError = undefined
        }
      } else if (everConnected && (state === 'mounted' || state === 'reused' || state === 'lost')) {
        state = 'lost'
      }
    }
    lastToolCount = count
    return count
  }

  function errorText(count = observe()) {
    if (!loaded.configured) return loaded.error ?? `Penpot MCP config not found at ${configPath}`
    if (state === 'stuck') return mountError ?? 'the current Penpot MCP client could not be released — restart DSH to reconnect'
    if (count > 0) return null
    if (state === 'failed') return mountError ?? 'failed to mount the Penpot MCP client'
    if (state === 'timeout') return `timed out after ${connectTimeoutMs}ms waiting for the Penpot MCP handshake`
    if (state === 'mounting') return 'Penpot MCP connection is still in progress'
    if (state === 'reconnecting') return 'Penpot MCP reconnection is in progress'
    if (state === 'lost') {
      if (external) {
        return `Penpot MCP tools came from the host (reused by this plugin) but are no longer available; this plugin cannot reconnect a client it does not own — restart DSH to restore them`
      }
      return `Penpot MCP connected earlier, then lost its connection (its tools were unregistered after the reconnect attempts were exhausted); call penpot_kit_reconnect to reconnect without restarting DSH`
    }
    return `Penpot MCP is configured but exposed no mcp__${serverName()}__* tools (check mcp.url / headers and that the server is running)`
  }

  function status() {
    const count = observe()
    const connected = loaded.configured === true && state !== 'stuck' && count > 0
    return {
      configured: loaded.configured === true,
      connected,
      serverName: serverName(),
      toolCount: count,
      error: connected ? null : errorText(count),
      configPath: loaded.path,
    }
  }

  /** Re-read the config file (used when the setup skill rewrites it). */
  function reload() {
    loaded = loadConfig(configPath)
    if (!loaded.configured) {
      state = 'idle'
      mountError = undefined
      everConnected = false
      external = false
      lastToolCount = 0
    }
    return status()
  }

  /** Observe a registry change: a late connect or disconnect flips the gate. */
  function refresh() {
    return status()
  }

  /** Set by the skill provider registration; fired when availability flips late. */
  let onChange = () => {}

  function notifyChange() {
    try { onChange() } catch { /* registration already disposed */ }
  }

  function appendRestartHint(message) {
    if (typeof message === 'string' && /already in use/i.test(message)) {
      return `${message} — restart DSH to release the old Penpot MCP client`
    }
    return message
  }

  function enqueue(task) {
    const run = operation.then(() => task())
    operation = run.then(() => undefined, () => undefined)
    return run
  }

  async function disposeFiber() {
    const current = fiber
    fiber = undefined
    if (current === undefined) return
    if (typeof current.dispose !== 'function') {
      throw new Error('the mounted Penpot MCP client has no dispose() method')
    }
    await current.dispose()
  }

  async function startInternal() {
    if (disposed) return status()
    loaded = loadConfig(configPath)
    for (const warning of loaded.warnings) logger?.warn?.(`dsh-penpot-ai-kit-plugin: ${warning}`)
    if (!loaded.configured) {
      logger?.warn?.(`dsh-penpot-ai-kit-plugin: ${loaded.error} — Penpot skills stay gated until it is fixed`)
      return status()
    }
    if (state !== 'idle') return status()

    const existing = toolCount()
    if (existing > 0) {
      everConnected = true
      if (fiber !== undefined) {
        external = false
        state = 'mounted'
        logger?.info?.(`dsh-penpot-ai-kit-plugin: reusing owned mcp__${serverName()}__* tools (${existing})`)
      } else {
        external = true
        state = 'reused'
        logger?.info?.(`dsh-penpot-ai-kit-plugin: reusing existing mcp__${serverName()}__* tools`)
      }
      return status()
    }

    // A previous child client that no longer exposes tools (for example after
    // the config file was briefly invalid) must be released before remounting.
    if (fiber !== undefined) {
      try {
        await disposeFiber()
      } catch (error) {
        state = 'stuck'
        mountError = `cannot dispose the previous Penpot MCP client: ${describeError(error)} — restart DSH to reconnect`
        logger?.warn?.(`dsh-penpot-ai-kit-plugin: ${mountError}`)
        notifyChange()
        return status()
      }
      if (disposed) return status()
      const leftovers = toolCount()
      if (leftovers > 0) {
        state = 'stuck'
        mountError = `the previous Penpot MCP client was disposed but left ${leftovers} mcp__${serverName()}__* tool(s) registered — restart DSH to reconnect`
        logger?.warn?.(`dsh-penpot-ai-kit-plugin: ${mountError}`)
        notifyChange()
        return status()
      }
    }

    let module
    try {
      module = await importMcp()
    } catch (error) {
      state = 'failed'
      mountError = `cannot load @deepseek-ai/dsh-mcp-client: ${describeError(error)}`
      logger?.warn?.(`dsh-penpot-ai-kit-plugin: ${mountError} — Penpot skills stay gated`)
      notifyChange()
      return status()
    }
    if (disposed) return status()

    if (typeof ctx?.plugin !== 'function') {
      state = 'failed'
      mountError = 'the host context has no ctx.plugin(), so the Penpot MCP client cannot be mounted'
      logger?.warn?.(`dsh-penpot-ai-kit-plugin: ${mountError}`)
      notifyChange()
      return status()
    }

    state = 'mounting'
    mountError = undefined
    external = false
    let child
    try {
      child = ctx.plugin(module, toMcpClientConfig(loaded.config.mcp))
    } catch (error) {
      state = 'failed'
      mountError = appendRestartHint(describeError(error))
      logger?.warn?.(`dsh-penpot-ai-kit-plugin: cannot mount Penpot MCP client: ${mountError}`)
      notifyChange()
      return status()
    }
    fiber = child

    const settled = Promise.resolve(child).then(
      () => {
        if (disposed || fiber !== child) return
        if (toolCount() > 0) {
          everConnected = true
          state = 'mounted'
          mountError = undefined
          notifyChange()
        } else if (state === 'mounting') {
          state = 'mounted'
        }
        logger?.info?.(`dsh-penpot-ai-kit-plugin: Penpot MCP client active (${toolCount()} tools)`)
      },
      (error) => {
        if (disposed || fiber !== child) return
        state = 'failed'
        mountError = appendRestartHint(describeError(error))
        logger?.warn?.(`dsh-penpot-ai-kit-plugin: Penpot MCP client failed to start: ${mountError}`)
        notifyChange()
      },
    )

    let timer
    const timeout = new Promise(resolve => {
      timer = setTimeout(() => resolve('timeout'), connectTimeoutMs)
      timer.unref?.()
    })
    const outcome = await Promise.race([settled.then(() => 'settled'), timeout])
    clearTimeout(timer)
    if (outcome === 'timeout' && state === 'mounting' && fiber === child) {
      state = 'timeout'
      logger?.warn?.(`dsh-penpot-ai-kit-plugin: Penpot MCP handshake has not settled after ${connectTimeoutMs}ms; continuing in the background`)
    }
    return status()
  }

  async function start() {
    return enqueue(startInternal)
  }

  async function reconnectInternal() {
    try {
      if (disposed) return status()
      loaded = loadConfig(configPath)
      for (const warning of loaded.warnings) logger?.warn?.(`dsh-penpot-ai-kit-plugin: ${warning}`)

      if (!loaded.configured) {
        try {
          await disposeFiber()
        } catch (error) {
          logger?.warn?.(`dsh-penpot-ai-kit-plugin: cannot dispose Penpot MCP client: ${describeError(error)}`)
        }
        state = 'idle'
        mountError = undefined
        everConnected = false
        external = false
        lastToolCount = 0
        notifyChange()
        return status()
      }

      // Tools mounted by another host plugin instance (reused at startup) are
      // not ours to dispose; remounting would collide on serverName.
      if (fiber === undefined && external) {
        logger?.warn?.('dsh-penpot-ai-kit-plugin: cannot refresh MCP tools managed outside this plugin (reused at startup); restart DSH to reconnect them')
        notifyChange()
        return status()
      }
      if (state === 'stuck') {
        logger?.warn?.('dsh-penpot-ai-kit-plugin: cannot reconnect because the previous Penpot MCP client could not be released; restart DSH')
        return status()
      }

      if (fiber !== undefined) {
        state = 'reconnecting'
        mountError = undefined
        try {
          await disposeFiber()
        } catch (error) {
          state = 'stuck'
          mountError = `cannot dispose the current Penpot MCP client: ${describeError(error)} — restart DSH to reconnect`
          logger?.warn?.(`dsh-penpot-ai-kit-plugin: ${mountError}`)
          notifyChange()
          return status()
        }
        if (disposed) return status()
        const leftovers = toolCount()
        if (leftovers > 0) {
          state = 'stuck'
          mountError = `the previous Penpot MCP client was disposed but left ${leftovers} mcp__${serverName()}__* tool(s) registered — restart DSH to reconnect`
          logger?.warn?.(`dsh-penpot-ai-kit-plugin: ${mountError}`)
          notifyChange()
          return status()
        }
      }

      state = 'idle'
      mountError = undefined
      everConnected = false
      external = false
      lastToolCount = 0
      const result = await startInternal()
      notifyChange()
      return result
    } catch (error) {
      state = 'failed'
      mountError = `reconnect failed: ${describeError(error)}`
      logger?.warn?.(`dsh-penpot-ai-kit-plugin: ${mountError}`)
      notifyChange()
      return status()
    }
  }

  /** Dispose the managed MCP client and mount a fresh one (serialized). */
  function reconnect() {
    if (reconnecting !== undefined) return reconnecting
    const run = enqueue(reconnectInternal)
    reconnecting = run.then(
      (value) => {
        reconnecting = undefined
        return value
      },
      (error) => {
        reconnecting = undefined
        throw error
      },
    )
    return reconnecting
  }

  async function dispose() {
    disposed = true
    await operation
    try {
      await disposeFiber()
    } catch { /* best effort */ }
  }

  return {
    start,
    reconnect,
    status,
    reload,
    refresh,
    dispose,
    toolCount,
    isAvailable,
    get state() { return state },
    get error() { return errorText() },
    get serverName() { return serverName() },
    get configPath() { return loaded.path },
    set onChange(fn) { onChange = typeof fn === 'function' ? fn : () => {} },
    get loaded() { return loaded },
    get mountError() { return mountError },
    DEFAULT_SERVER_NAME,
  }
}
