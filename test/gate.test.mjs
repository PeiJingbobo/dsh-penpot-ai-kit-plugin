import test from 'node:test'
import assert from 'node:assert/strict'
import { createMcpGate } from '../lib/gate.mjs'
import { VALID_CONFIG, createFakeContext, createTestFiber, makeTempDir, mcpTool } from './helpers.mjs'

function withTempConfig(t, config = VALID_CONFIG) {
  const temp = makeTempDir()
  t.after(() => temp.cleanup())
  if (config !== undefined) temp.write(config)
  return temp
}

test('closed gate: missing config never mounts and never throws', async () => {
  const temp = makeTempDir()
  const harness = createFakeContext()
  try {
    const gate = createMcpGate(harness.ctx, { configPath: temp.configPath })
    const status = await gate.start()
    assert.equal(status.configured, false)
    assert.equal(status.connected, false)
    assert.equal(status.serverName, 'penpot')
    assert.equal(status.toolCount, 0)
    assert.match(status.error, /not found/)
    assert.equal(status.configPath, temp.configPath)
    assert.equal(harness.state.pluginCalls, 0)
  } finally {
    temp.cleanup()
  }
})

test('reuses already-registered mcp__<server>__* tools instead of mounting', async (t) => {
  const temp = withTempConfig(t)
  const harness = createFakeContext({ toolSchemas: [mcpTool('execute_code'), mcpTool('export_shape')] })
  const gate = createMcpGate(harness.ctx, { configPath: temp.configPath })
  const status = await gate.start()
  assert.equal(status.configured, true)
  assert.equal(status.connected, true)
  assert.equal(status.toolCount, 2)
  assert.equal(status.error, null)
  assert.equal(gate.state, 'reused')
  assert.equal(harness.state.pluginCalls, 0)
})

test('mounts the MCP client as a child plugin and flips connected when tools land', async (t) => {
  const temp = withTempConfig(t)
  let harness
  harness = createFakeContext({ plugin: async () => { harness.setTools([mcpTool('execute_code')]) } })
  const gate = createMcpGate(harness.ctx, { configPath: temp.configPath, importMcp: async () => ({ name: 'fake' }) })
  const status = await gate.start()
  assert.equal(status.configured, true)
  assert.equal(status.connected, true)
  assert.equal(status.toolCount, 1)
  assert.equal(harness.state.pluginCalls, 1)
})

test('a failing mount is reported, not thrown', async (t) => {
  const temp = withTempConfig(t)
  const harness = createFakeContext({
    plugin: async () => { throw new Error('mcp-client(penpot): initial connection or tool synchronization failed') },
  })
  const gate = createMcpGate(harness.ctx, { configPath: temp.configPath, importMcp: async () => ({ name: 'fake' }) })
  const status = await gate.start()
  assert.equal(status.configured, true)
  assert.equal(status.connected, false)
  assert.equal(status.toolCount, 0)
  assert.match(status.error, /initial connection/)
  assert.equal(gate.state, 'failed')
})

test('an unresolvable mcp-client package is reported, not thrown', async (t) => {
  const temp = withTempConfig(t)
  const harness = createFakeContext()
  const gate = createMcpGate(harness.ctx, {
    configPath: temp.configPath,
    importMcp: async () => { throw new Error("Cannot find package '@deepseek-ai/dsh-mcp-client'") },
  })
  const status = await gate.start()
  assert.equal(status.configured, true)
  assert.equal(status.connected, false)
  assert.match(status.error, /cannot load @deepseek-ai\/dsh-mcp-client/)
})

test('a hanging handshake times out without blocking forever', async (t) => {
  const temp = withTempConfig(t)
  const harness = createFakeContext({ plugin: () => new Promise(resolve => setTimeout(resolve, 50)) })
  const gate = createMcpGate(harness.ctx, { configPath: temp.configPath, connectTimeoutMs: 10, importMcp: async () => ({ name: 'fake' }) })
  const status = await gate.start()
  assert.equal(status.connected, false)
  assert.match(status.error, /timed out after 10ms/)
  assert.equal(gate.state, 'timeout')
})

test('refresh picks up tools that appear after startup', async (t) => {
  const temp = withTempConfig(t)
  const harness = createFakeContext({ plugin: async () => {} })
  const gate = createMcpGate(harness.ctx, { configPath: temp.configPath })
  await gate.start()
  assert.equal(gate.status().connected, false)
  harness.setTools([mcpTool('export_shape')])
  const status = gate.refresh()
  assert.equal(status.connected, true)
  assert.equal(status.toolCount, 1)
  assert.equal(status.error, null)
})

test('invalid config is surfaced through status', async (t) => {
  const temp = withTempConfig(t, { version: 1, mcp: { transport: 'streamable-http', url: 'nope' } })
  const harness = createFakeContext()
  const gate = createMcpGate(harness.ctx, { configPath: temp.configPath })
  const status = await gate.start()
  assert.equal(status.configured, false)
  assert.match(status.error, /valid URL/)
})

test('counts tools through the DSH 0.3 getAll() registry API (no schemas method)', async (t) => {
  const temp = withTempConfig(t)
  const harness = createFakeContext()
  const definitions = [mcpTool('execute_code'), mcpTool('export_shape'), { name: 'unrelated' }]
  harness.ctx.tools = {
    register() { return () => {} },
    get(name) { return definitions.find(definition => definition.name === name) },
    getAll() { return definitions },
  }
  const gate = createMcpGate(harness.ctx, { configPath: temp.configPath })
  const status = await gate.start()
  assert.equal(status.configured, true)
  assert.equal(status.connected, true)
  assert.equal(status.toolCount, 2)
  assert.equal(status.error, null)
  assert.equal(gate.state, 'reused')
})

test('a mounted connection that loses all tools becomes lost, not mounted', async (t) => {
  const temp = withTempConfig(t)
  const harness = createFakeContext()
  harness.ctx.plugin = () => {
    harness.state.pluginCalls += 1
    harness.setTools([mcpTool('execute_code')])
    return createTestFiber({ onDispose: () => harness.setTools([]) }).fiber
  }
  const gate = createMcpGate(harness.ctx, { configPath: temp.configPath, importMcp: async () => ({ name: 'fake' }) })
  const initial = await gate.start()
  assert.equal(initial.connected, true)
  assert.equal(gate.state, 'mounted')

  harness.setTools([])
  const status = gate.refresh()
  assert.equal(gate.state, 'lost')
  assert.equal(status.connected, false)
  assert.equal(status.toolCount, 0)
  assert.match(status.error, /connected earlier/i)
  assert.match(status.error, /penpot_kit_reconnect/)
  assert.doesNotMatch(status.error, /check mcp\.url|server is running/)
})

test('reconnect disposes the old fiber, mounts once, and restores tools', async (t) => {
  const temp = withTempConfig(t)
  const harness = createFakeContext()
  const children = []
  harness.ctx.plugin = () => {
    harness.state.pluginCalls += 1
    harness.setTools([mcpTool('execute_code')])
    const child = createTestFiber({ onDispose: () => harness.setTools([]) })
    children.push(child)
    return child.fiber
  }
  const gate = createMcpGate(harness.ctx, { configPath: temp.configPath, importMcp: async () => ({ name: 'fake' }) })
  await gate.start()
  harness.setTools([])
  gate.refresh()

  const status = await gate.reconnect()
  assert.equal(status.connected, true)
  assert.equal(status.toolCount, 1)
  assert.equal(status.error, null)
  assert.equal(gate.state, 'mounted')
  assert.equal(harness.state.pluginCalls, 2)
  assert.equal(children.length, 2)
  assert.equal(children[0].disposeCount, 1)
})

test('concurrent reconnect calls coalesce into one remount', async (t) => {
  const temp = withTempConfig(t)
  const harness = createFakeContext()
  const children = []
  harness.ctx.plugin = () => {
    harness.state.pluginCalls += 1
    harness.setTools([mcpTool('execute_code')])
    const child = createTestFiber({ onDispose: () => harness.setTools([]) })
    children.push(child)
    return child.fiber
  }
  const gate = createMcpGate(harness.ctx, { configPath: temp.configPath, importMcp: async () => ({ name: 'fake' }) })
  await gate.start()
  harness.setTools([])
  gate.refresh()

  const first = gate.reconnect()
  const second = gate.reconnect()
  assert.equal(first, second)
  const [a, b] = await Promise.all([first, second])
  assert.equal(a.connected, true)
  assert.equal(b.connected, true)
  assert.equal(harness.state.pluginCalls, 2, 'only one replacement client is mounted')
  assert.equal(children.length, 2)
  assert.equal(children[0].disposeCount, 1)
})

test('reconnect failure returns a clear error, stays closed and does not remount twice', async (t) => {
  const temp = withTempConfig(t)
  const harness = createFakeContext()
  const children = []
  let fail = false
  harness.ctx.plugin = () => {
    harness.state.pluginCalls += 1
    const child = fail
      ? createTestFiber({
        failure: new Error('mcp-client(penpot): initial connection or tool synchronization failed: fetch failed'),
        onDispose: () => harness.setTools([]),
      })
      : createTestFiber({ onDispose: () => harness.setTools([]) })
    if (!fail) harness.setTools([mcpTool('execute_code')])
    children.push(child)
    return child.fiber
  }
  const gate = createMcpGate(harness.ctx, { configPath: temp.configPath, importMcp: async () => ({ name: 'fake' }) })
  await gate.start()
  harness.setTools([])
  gate.refresh()

  fail = true
  const status = await gate.reconnect()
  assert.equal(status.connected, false)
  assert.equal(status.toolCount, 0)
  assert.match(status.error, /fetch failed/)
  assert.equal(gate.state, 'failed')
  assert.equal(harness.state.pluginCalls, 2)
  assert.equal(children[0].disposeCount, 1)
  assert.equal(children[1].disposeCount, 0)
})

test('reconnect reports restart when the old client disposal leaves tools behind', async (t) => {
  const temp = withTempConfig(t)
  const harness = createFakeContext()
  harness.ctx.plugin = () => {
    harness.state.pluginCalls += 1
    harness.setTools([mcpTool('execute_code')])
    return createTestFiber({ onDispose: () => harness.setTools([mcpTool('stale')]) }).fiber
  }
  const gate = createMcpGate(harness.ctx, { configPath: temp.configPath, importMcp: async () => ({ name: 'fake' }) })
  await gate.start()
  harness.setTools([])
  gate.refresh()

  const status = await gate.reconnect()
  assert.equal(status.connected, false)
  assert.match(status.error, /restart DSH/)
  assert.equal(gate.state, 'stuck')
  assert.equal(harness.state.pluginCalls, 1, 'no second mount after incomplete cleanup')
})

test('reconnect on host-reused tools reports that a DSH restart is required', async (t) => {
  const temp = withTempConfig(t)
  const harness = createFakeContext({ toolSchemas: [mcpTool('execute_code')] })
  const gate = createMcpGate(harness.ctx, { configPath: temp.configPath, importMcp: async () => ({ name: 'fake' }) })
  await gate.start()
  assert.equal(gate.state, 'reused')

  harness.setTools([])
  const lost = gate.refresh()
  assert.equal(gate.state, 'lost')
  assert.match(lost.error, /restart DSH/i)
  assert.match(lost.error, /does not own/i)

  const status = await gate.reconnect()
  assert.equal(status.connected, false)
  assert.match(status.error, /restart DSH/i)
  assert.equal(harness.state.pluginCalls, 0)
})
