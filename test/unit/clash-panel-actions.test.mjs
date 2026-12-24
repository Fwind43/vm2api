import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import { createPanelHandler } from '../../src/lib/admin/panel-routes.mjs'

function fixture(role = 'admin', opts = {}) {
  const calls = []
  const proxies = opts.proxies || [
    { id: 'px-1', host: 'mihomo', port: 20000, username: 'u1', owner_user_id: null, bound_vm_ids: [] },
    { id: 'px-2', host: 'mihomo', port: 20001, username: 'u2', owner_user_id: 'tenant-1', bound_vm_ids: [] },
    { id: 'px-3', host: 'mihomo', port: 20002, username: 'u3', owner_user_id: 'tenant-2', bound_vm_ids: [] },
  ]
  const proxyPool = {
    state: { proxies },
    snapshot: () => ({ proxies: proxies.map((p) => ({ ...p })) }),
    remove: (id) => {
      const idx = proxies.findIndex((p) => p.id === id)
      if (idx === -1) return { ok: false, error: 'not_found' }
      const [removed] = proxies.splice(idx, 1)
      return { ok: true, removed }
    },
  }
  const manager = {
    status: () => ({ configured: true, sources: [{ id: 'source-1', has_url: true }] }),
    preview: async (body) => {
      calls.push(['preview', body])
      return {
        preview_id: 'prev-1',
        nodes: [{ name: 'JP-01', type: 'ss', server: 'jp.example', port: 443 }],
        skipped: 0,
        total: 1,
      }
    },
    import: async (body) => {
      calls.push(['import', body])
      return { added: 1 }
    },
    refresh: async (id) => {
      calls.push(['refresh', id])
      return { unchanged: true }
    },
    configure: (body) => {
      calls.push(['configure', body])
      return { source: { id: body.source_id, auto_refresh: body.auto_refresh } }
    },
    getNodes: async (id, options) => {
      calls.push(['getNodes', id, options])
      return { source: { id }, nodes: [{ name: 'JP-01', imported: true }] }
    },
    selectNodes: async (body) => {
      calls.push(['selectNodes', body])
      return { added: 1, removed: 0, kept: 0, unchanged: false, removed_proxies: [] }
    },
    deleteSource: async (id, options) => {
      calls.push(['deleteSource', id, options])
      return { deleted: true, source_id: id, removed_proxies: [] }
    },
    removeProxyEndpoints: async (endpoints) => {
      calls.push(['removeProxyEndpoints', endpoints])
      return { removed: endpoints.length }
    },
  }
  let input
  let response
  const handle = createPanelHandler({
    cfg: { paths: { project: os.tmpdir() } },
    proxyPool,
    clashSubscriptions: manager,
    requireAuth(req) {
      req.panelUser = 'fixture'
      req.panelRole = role
      req.panelUserId = opts.userId || null
      return true
    },
    readBody: async () => input,
    json(_res, status, body) {
      response = { status, body }
    },
  })
  return {
    manager,
    proxyPool,
    calls,
    async request(method, body, path = '/api/panel/proxies/clash') {
      input = body
      response = null
      await handle({ method }, {}, new URL(`http://localhost${path}`))
      return response
    },
  }
}

test('Clash endpoint dispatches legacy import, refresh and configure actions', async () => {
  const f = fixture()
  assert.equal((await f.request('GET')).body.sources[0].has_url, true)
  const legacy = { name: 'airport', yaml: 'proxies: []' }
  assert.equal((await f.request('POST', legacy)).status, 200)
  assert.deepEqual(f.calls.at(-1), ['import', legacy])
  assert.equal((await f.request('POST', { action: 'refresh', source_id: 'source-1' })).body.unchanged, true)
  assert.deepEqual(f.calls.at(-1), ['refresh', 'source-1'])
  const config = { action: 'configure', source_id: 'source-1', auto_refresh: false, refresh_interval_minutes: 60 }
  assert.equal((await f.request('POST', config)).body.source.auto_refresh, false)
  assert.deepEqual(f.calls.at(-1), ['configure', config])
  const count = f.calls.length
  assert.equal((await f.request('POST', { action: 'unknown' })).status, 400)
  assert.equal(f.calls.length, count)
  assert.equal((await f.request('DELETE')).status, 405)
})

test('Clash refresh endpoint returns safe manager failure and remains admin-only', async () => {
  const f = fixture()
  f.manager.refresh = async () => {
    throw new Error('Subscription refresh failed; previous configuration retained')
  }
  const failure = await f.request('POST', { action: 'refresh', source_id: 'source-1' })
  assert.equal(failure.status, 400)
  assert.match(failure.body.error.message, /previous configuration retained/)
  for (const role of ['user', 'super']) {
    const restricted = fixture(role)
    for (const action of ['import', 'refresh', 'configure', 'preview', 'nodes', 'select', 'delete']) {
      assert.equal((await restricted.request('POST', { action, source_id: 'source-1' })).status, 403)
    }
    assert.equal((await restricted.request('GET')).status, 403)
    assert.equal(restricted.calls.length, 0)
  }
})

test('Clash endpoint dispatches preview, nodes, select, delete and maps 409 bound conflict', async () => {
  const f = fixture()
  assert.equal((await f.request('POST', { action: 'preview', url: 'https://sub.example' })).body.preview_id, 'prev-1')
  assert.equal(
    (await f.request('POST', { action: 'nodes', source_id: 'source-1', refresh: true })).body.nodes.length,
    1,
  )
  assert.deepEqual(f.calls.at(-1), ['getNodes', 'source-1', { refresh: true }])
  assert.equal(
    (await f.request('POST', { action: 'select', source_id: 'source-1', selected_names: ['JP-01'] })).body.added,
    1,
  )
  assert.equal((await f.request('POST', { action: 'delete', source_id: 'source-1', force: true })).body.deleted, true)
  assert.deepEqual(f.calls.at(-1), ['deleteSource', 'source-1', { force: true }])

  f.manager.deleteSource = async () => {
    const err = new Error('bound nodes exist')
    err.code = 'clash_bound_nodes'
    err.details = { bound: [{ name: 'JP-01', vm_ids: ['vm-01'] }] }
    throw err
  }
  const conflict = await f.request('POST', { action: 'delete', source_id: 'source-1' })
  assert.equal(conflict.status, 409)
  assert.equal(conflict.body.error.code, 'clash_bound_nodes')
  assert.equal(conflict.body.error.details.bound.length, 1)
})

test('single and bulk proxy deletion sync Clash endpoints and enforce tenant ownership', async () => {
  const f = fixture('admin')
  const delOne = await f.request('DELETE', null, '/api/panel/proxies/px-1')
  assert.equal(delOne.status, 200)
  assert.equal(f.calls.at(-1)[0], 'removeProxyEndpoints')
  assert.equal(f.calls.at(-1)[1].length, 1)
  assert.equal(f.calls.at(-1)[1][0].username, 'u1')

  const bulk = await f.request('POST', { ids: ['px-2', 'px-3'] }, '/api/panel/proxies/bulk-delete')
  assert.equal(bulk.status, 200)
  assert.equal(bulk.body.data.deleted, 2)
  assert.equal(f.calls.at(-1)[0], 'removeProxyEndpoints')
  assert.equal(f.calls.at(-1)[1].length, 2)

  // Tenant can only bulk-delete own proxies
  const tenant = fixture('user', { userId: 'tenant-1' })
  const forbidden = await tenant.request('POST', { ids: ['px-2', 'px-3'] }, '/api/panel/proxies/bulk-delete')
  assert.equal(forbidden.status, 404)
  assert.equal(tenant.proxyPool.state.proxies.length, 3)

  const allowed = await tenant.request('POST', { ids: ['px-2'] }, '/api/panel/proxies/bulk-delete')
  assert.equal(allowed.status, 200)
  assert.equal(allowed.body.data.deleted, 1)
  assert.equal(tenant.proxyPool.state.proxies.length, 2)
})
