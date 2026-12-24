import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import http from 'node:http'
import https from 'node:https'
import dns from 'node:dns'
import net from 'node:net'
import { isDeepStrictEqual } from 'node:util'
import { parseDocument } from 'yaml'

export const CLASH_MAX_BYTES = 2 * 1024 * 1024
export const CLASH_REFRESH_MINUTES = 360
const RETRY_MINUTES = 15
const refreshMinutes = (value = CLASH_REFRESH_MINUTES) => {
  const minutes = Number(value)
  if (!Number.isInteger(minutes) || minutes < 15 || minutes > 10080)
    fail('Refresh interval must be an integer between 15 and 10080 minutes')
  return minutes
}
const nextRefresh = (now, minutes) => new Date(now + minutes * 60000).toISOString()
const MAX_NODES = 500
const PREVIEW_TTL_MS = 15 * 60 * 1000
const MAX_PREVIEWS = 10
const nodeSummary = (proxy) => ({
  name: proxy.name,
  type: proxy.type,
  server: proxy.server,
  port: proxy.port,
})
function boundVmIdsOf(row) {
  if (!row) return []
  if (Array.isArray(row.bound_vm_ids) && row.bound_vm_ids.length) return row.bound_vm_ids
  const raw = row.bound_vm_id
  if (!raw) return []
  if (Array.isArray(raw)) return raw.filter(Boolean)
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return []
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed)
        if (Array.isArray(parsed)) return parsed.filter(Boolean)
      } catch {}
    }
    return [trimmed]
  }
  return []
}
function normalizeSelectedNames(selected_names) {
  if (selected_names === undefined) return undefined
  if (!Array.isArray(selected_names)) fail('selected_names must be an array of node names')
  const set = new Set()
  for (const item of selected_names) {
    if (typeof item !== 'string' || !item.trim()) fail('selected_names must contain non-empty strings')
    set.add(item.trim())
  }
  return set
}
const TYPES = new Set([
  'ss',
  'ssr',
  'vmess',
  'vless',
  'trojan',
  'hysteria',
  'hysteria2',
  'tuic',
  'socks5',
  'http',
  'snell',
  'wireguard',
  'ssh',
  'mieru',
  'anytls',
])
const IP_VERSIONS = new Set(['dual', 'ipv4', 'ipv6', 'ipv4-prefer', 'ipv6-prefer'])
// Never import executable/local-file options or chained references from an untrusted document.
const FORBIDDEN_NODE_OPTIONS = new Set([
  'dialer-proxy',
  'proxy',
  'interface-name',
  'routing-mark',
  'private-key-path',
  'certificate',
  'private-key',
])
const fail = (message) => {
  throw new Error(message)
}

export function parseClash(text) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > CLASH_MAX_BYTES) fail('Clash YAML must be at most 2 MiB')
  let doc
  try {
    const parsed = parseDocument(text, { uniqueKeys: true })
    if (parsed.errors.length) fail('invalid_yaml')
    doc = parsed.toJS({ maxAliasCount: 30 })
  } catch {
    fail('Invalid Clash YAML')
  }
  if (!Array.isArray(doc?.proxies) || !doc.proxies.length)
    fail('Clash YAML needs a non-empty proxies list (provider-only and Base64 subscriptions are not supported)')
  if (doc.proxies.length > MAX_NODES) fail(`At most ${MAX_NODES} nodes per import`)
  const names = new Set()
  const proxies = []
  const skipped = []
  for (const p of doc.proxies) {
    const name = typeof p?.name === 'string' ? p.name.trim() : ''
    if (!name || name.length > 200 || names.has(name))
      fail('Node names must be unique, non-empty and at most 200 characters')
    names.add(name)
    if (!TYPES.has(p.type)) {
      skipped.push({ name, reason: 'unsupported_type' })
      continue
    }
    if (typeof p.server !== 'string' || !p.server.trim() || !Number.isInteger(p.port) || p.port < 1 || p.port > 65535)
      fail('Invalid node server or port')
    let unsafeOption = false
    const walk = (obj, depth = 0) => {
      if (depth > 20) fail('Node options are too deeply nested')
      if (!obj || typeof obj !== 'object') return
      for (const [key, value] of Object.entries(obj)) {
        if (FORBIDDEN_NODE_OPTIONS.has(key)) {
          unsafeOption = true
          return
        }
        if (key === 'ip-version' && (typeof value !== 'string' || !IP_VERSIONS.has(value))) {
          unsafeOption = true
          return
        }
        walk(value, depth + 1)
        if (unsafeOption) return
      }
    }
    walk(p)
    if (unsafeOption) {
      skipped.push({ name, reason: 'unsupported_option' })
      continue
    }
    proxies.push({ ...p, name })
  }
  if (!proxies.length) {
    if (skipped.length && skipped.every((s) => s.reason === 'unsupported_option')) {
      fail('Node contains unsupported local-file or chained-proxy options')
    }
    fail('No supported Clash nodes found')
  }
  return { proxies, skipped }
}

export function isPublicAddress(address) {
  const a = address.toLowerCase().split('%')[0]
  if (net.isIPv4(a)) {
    const [x, y] = a.split('.').map(Number)
    return !(
      x === 0 ||
      x === 10 ||
      x === 127 ||
      x >= 224 ||
      (x === 100 && y >= 64 && y <= 127) ||
      (x === 169 && y === 254) ||
      (x === 172 && y >= 16 && y <= 31) ||
      (x === 192 && (y === 168 || y === 0)) ||
      (x === 198 && (y === 18 || y === 19))
    )
  }
  // Only global-unicast IPv6; reject mapped IPv4, loopback, ULA and link-local.
  return net.isIPv6(a) && /^[23][0-9a-f]{0,3}:/.test(a) && !a.startsWith('2001:db8:')
}

export async function downloadClash(raw, redirects = 0) {
  let url
  try {
    url = new URL(raw)
  } catch {
    fail('Invalid subscription URL')
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || redirects > 4)
    fail('Subscription URL must use HTTP(S), without URL credentials')
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if (net.isIP(host) && !isPublicAddress(host))
    fail('Private subscription addresses are not allowed; upload YAML instead')
  return new Promise((resolve, reject) => {
    const req = (url.protocol === 'https:' ? https : http).get(
      url,
      {
        headers: { 'User-Agent': 'clash.meta/vm2api', Accept: 'application/yaml, text/yaml, text/plain' },
        signal: AbortSignal.timeout(15000),
        lookup: (hostname, options, cb) =>
          dns.lookup(hostname, { all: true }, (err, addresses) => {
            if (err) return cb(new Error('Subscription DNS lookup failed'))
            if (!addresses.length || addresses.some((a) => !isPublicAddress(a.address)))
              return cb(new Error('Private subscription addresses are not allowed; upload YAML instead'))
            // Pin the validated address; do not resolve it again during connect.
            cb(null, options.all ? addresses : addresses[0].address, addresses[0].family)
          }),
      },
      (res) => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode)) {
          res.resume()
          if (!res.headers.location) return reject(new Error('Invalid subscription redirect'))
          let next
          try {
            next = new URL(res.headers.location, url).href
          } catch {
            return reject(new Error('Invalid subscription redirect'))
          }
          resolve(downloadClash(next, redirects + 1))
          return
        }
        if (res.statusCode !== 200) {
          res.resume()
          reject(new Error(`Subscription returned HTTP ${res.statusCode}`))
          return
        }
        const chunks = []
        let size = 0
        res.on('data', (chunk) => {
          size += chunk.length
          if (size > CLASH_MAX_BYTES) req.destroy(new Error('Subscription exceeds 2 MiB'))
          else chunks.push(chunk)
        })
        res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
        res.on('error', () => reject(new Error('Subscription download failed')))
      },
    )
    req.on('error', (error) =>
      reject(
        new Error(
          error.message?.includes('Private subscription')
            ? error.message
            : 'Subscription download failed (network, timeout or size limit)',
        ),
      ),
    )
  })
}

function atomicWrite(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 })
  fs.renameSync(`${file}.tmp`, file)
}

/** Optional Mihomo sidecar. One fixed, authenticated SOCKS listener per node. */
export class ClashSubscriptions {
  constructor({
    dataDir,
    proxyPool,
    controller = process.env.VM2API_CLASH_CONTROLLER,
    secret = process.env.VM2API_CLASH_SECRET,
    host = process.env.VM2API_CLASH_PROXY_HOST || '127.0.0.1',
    listen = process.env.VM2API_CLASH_LISTEN || '127.0.0.1',
    portStart = Number(process.env.VM2API_CLASH_PORT_START || 20000),
    fetchImpl = fetch,
    download = downloadClash,
    now = Date.now,
  } = {}) {
    this.dir = path.join(dataDir, 'clash')
    this.proxyPool = proxyPool
    this.controller = controller?.replace(/\/$/, '')
    this.secret = secret
    this.host = host
    this.listen = listen
    this.portStart = portStart
    this.fetch = fetchImpl
    this.download = download
    this.now = now
    this.busy = false
    this.timer = null
    this.previews = new Map()
    this.state = { version: 1, sources: [] }
    const statePath = path.join(this.dir, 'subscriptions.json')
    if (fs.existsSync(statePath)) this.state = JSON.parse(fs.readFileSync(statePath, 'utf8'))
  }

  findPoolRow(node) {
    return this.proxyPool.state.proxies.find(
      (p) => p.host === this.host && p.port === node.port && p.username === node.username,
    )
  }

  sourceStatus(s) {
    const catalogCount = Array.isArray(s.catalog) ? s.catalog.length : s.nodes.filter((n) => !n.retired).length
    return {
      id: s.id,
      name: s.name,
      nodes: s.nodes.filter((n) => !n.retired).length,
      catalog_nodes: catalogCount,
      selective: !!s.selective,
      retired: s.nodes.filter((n) => n.retired).length,
      updated_at: s.updated_at,
      has_url: !!s.url,
      auto_refresh: !!s.url && s.auto_refresh === true,
      refresh_interval_minutes: s.refresh_interval_minutes || CLASH_REFRESH_MINUTES,
      last_attempt_at: s.last_attempt_at || null,
      last_success_at: s.last_success_at || null,
      next_refresh_at: s.next_refresh_at || null,
      last_error: s.last_error || null,
    }
  }

  status() {
    return {
      configured: !!(this.controller && this.secret),
      sources: this.state.sources.map((s) => this.sourceStatus(s)),
    }
  }

  config(state) {
    const nodes = state.sources.flatMap((s) => s.nodes.filter((n) => !n.retired))
    return {
      'allow-lan': false,
      mode: 'rule',
      'log-level': 'warning',
      ipv6: true,
      'external-controller': new URL(this.controller).host,
      secret: this.secret,
      'geo-auto-update': false,
      'geodata-loader': 'standard',
      // ECH needs HTTPS (type 65) records; the system resolver cannot supply them.
      // Use our own resolver policy instead of importing subscription DNS settings.
      dns: {
        enable: true,
        ipv6: true,
        'default-nameserver': ['1.1.1.1', '8.8.8.8'],
        nameserver: ['https://cloudflare-dns.com/dns-query', 'https://dns.google/dns-query'],
      },
      proxies: nodes.map((n) => ({ ...n.proxy, name: n.key })),
      listeners: nodes.map((n) => ({
        name: n.key,
        type: 'socks',
        listen: this.listen,
        port: n.port,
        udp: false,
        proxy: n.key,
        users: [{ username: n.username, password: n.password }],
      })),
      rules: ['MATCH,REJECT'],
    }
  }

  async apply(state) {
    if (!this.controller || !this.secret)
      fail('Enable the Mihomo sidecar and configure VM2API_CLASH_CONTROLLER / VM2API_CLASH_SECRET first')
    const endpoint = new URL(this.controller)
    if (
      endpoint.protocol !== 'http:' ||
      !['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname) ||
      endpoint.username ||
      endpoint.password ||
      endpoint.pathname !== '/' ||
      endpoint.search ||
      endpoint.hash
    )
      fail('Mihomo controller must be a local HTTP loopback endpoint')
    const config = this.config(state)
    let res
    try {
      res = await this.fetch(`${this.controller}/configs?force=true`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${this.secret}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ payload: JSON.stringify(config) }),
        signal: AbortSignal.timeout(20000),
      })
    } catch {
      fail('Cannot reach the Mihomo controller; previous subscription was not changed')
    }
    // Do not echo Mihomo's body: validation errors can include node credentials.
    if (!res.ok) fail(`Mihomo rejected the configuration (HTTP ${res.status}); check supported node options`)
    return config
  }

  async restore() {
    if (this.state.sources.length) {
      await this.apply(this.state)
      this.syncPool()
    }
  }

  // Reconcile persisted source state after import/restart, without changing existing IDs or bindings.
  syncPool(previous) {
    const records = this.state.sources.flatMap((s) =>
      s.nodes.map((n) => ({ host: this.host, port: n.port, username: n.username, password: n.password })),
    )
    const result = this.proxyPool.importParsed(records)
    let changed = false
    for (const source of this.state.sources) {
      for (const node of source.nodes) {
        const row = this.proxyPool.state.proxies.find(
          (p) => p.host === this.host && p.port === node.port && p.username === node.username,
        )
        if (!row) continue
        const label = `${source.name} / ${node.proxy.name}`.slice(0, 64)
        if (row.label !== label) {
          row.label = label
          changed = true
        }
        if (node.retired && row.enabled) this.proxyPool.setEnabled(row.id, false)
        // Only auto-enable nodes previously retired by this subscription, not manually disabled ones.
        if (
          !node.retired &&
          previous?.nodes.some((n) => n.key === node.key && n.retired && n.resume_enabled !== false) &&
          !row.enabled
        )
          this.proxyPool.setEnabled(row.id, true)
      }
    }
    if (changed) this.proxyPool.save()
    return result
  }

  persist(next) {
    try {
      atomicWrite(path.join(this.dir, 'subscriptions.json'), next)
    } catch {
      fail('Cannot persist Clash state; check data directory permissions')
    }
    this.state = next
  }

  source(id) {
    const source = this.state.sources.find((s) => s.id === id)
    if (!source) fail('Subscription not found')
    return source
  }

  configure({ source_id, auto_refresh, refresh_interval_minutes } = {}) {
    if (this.busy) fail('Another Clash import is in progress')
    const previous = this.source(source_id)
    if (typeof auto_refresh !== 'boolean') fail('auto_refresh must be a boolean')
    if (auto_refresh && !previous.url) fail('Reimport this subscription URL once to enable automatic updates')
    const interval = refreshMinutes(refresh_interval_minutes ?? previous.refresh_interval_minutes)
    const source = {
      ...previous,
      auto_refresh,
      refresh_interval_minutes: interval,
      next_refresh_at: auto_refresh ? nextRefresh(this.now(), interval) : null,
    }
    this.persist({ ...this.state, sources: this.state.sources.map((s) => (s.id === source_id ? source : s)) })
    return { source: this.status().sources.find((s) => s.id === source_id) }
  }

  startScheduler() {
    if (this.timer || !this.controller || !this.secret) return
    this.timer = setInterval(() => {
      void this.runDue().catch(() => {})
    }, 60000)
    this.timer.unref?.()
    void this.runDue().catch(() => {})
  }

  stopScheduler() {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  async runDue() {
    if (this.dueRunning || this.busy || !this.controller || !this.secret) return
    this.dueRunning = true
    try {
      const due = this.state.sources.filter(
        (s) => s.url && s.auto_refresh && (!s.next_refresh_at || Date.parse(s.next_refresh_at) <= this.now()),
      )
      for (const source of due) {
        if (this.busy) break
        await this.refresh(source.id).catch(() => {})
      }
    } finally {
      this.dueRunning = false
    }
  }

  async refresh(id) {
    if (this.busy) fail('Another Clash import is in progress')
    const previous = this.source(id)
    if (!previous.url) fail('Reimport this subscription URL once to enable updates')
    this.busy = true
    try {
      return await this.importLocked(
        {
          name: previous.name,
          url: previous.url,
          auto_refresh: previous.auto_refresh === true,
          refresh_interval_minutes: previous.refresh_interval_minutes,
        },
        true,
      )
    } catch (error) {
      // Never persist/return provider errors: they may contain a subscription token or YAML credentials.
      const code = error.code === 'bound_nodes_changed' ? 'bound_nodes_changed' : 'refresh_failed'
      const current = this.source(id)
      const source = {
        ...current,
        last_attempt_at: new Date(this.now()).toISOString(),
        last_error: code,
        next_refresh_at: current.auto_refresh
          ? nextRefresh(this.now(), Math.min(current.refresh_interval_minutes || CLASH_REFRESH_MINUTES, RETRY_MINUTES))
          : null,
      }
      this.persist({ ...this.state, sources: this.state.sources.map((s) => (s.id === id ? source : s)) })
      fail(
        code === 'bound_nodes_changed'
          ? 'Bound nodes changed; previous configuration retained. Review and reimport manually.'
          : 'Subscription refresh failed; previous configuration retained',
      )
    } finally {
      this.busy = false
    }
  }

  prunePreviews() {
    const cutoff = this.now() - PREVIEW_TTL_MS
    for (const [id, entry] of this.previews.entries()) {
      if (entry.created_at < cutoff) this.previews.delete(id)
    }
    while (this.previews.size > MAX_PREVIEWS) {
      const oldest = this.previews.keys().next().value
      if (!oldest) break
      this.previews.delete(oldest)
    }
  }

  async preview({ url, yaml } = {}) {
    url = typeof url === 'string' ? url.trim() : url
    if (!!url === !!yaml) fail('Provide either a subscription URL or YAML, not both')
    const parsed = parseClash(url ? await this.download(url) : yaml)
    this.prunePreviews()
    const preview_id = crypto.randomUUID()
    this.previews.set(preview_id, {
      url: url || null,
      proxies: parsed.proxies,
      skipped: parsed.skipped,
      created_at: this.now(),
    })
    return {
      preview_id,
      total: parsed.proxies.length,
      skipped: parsed.skipped,
      nodes: parsed.proxies.map(nodeSummary),
    }
  }

  async commitState(next) {
    const config = await this.apply(next)
    try {
      atomicWrite(path.join(this.dir, 'config.yaml'), config)
      atomicWrite(path.join(this.dir, 'subscriptions.json'), next)
    } catch {
      await this.apply(this.state).catch(() => {})
      try {
        atomicWrite(path.join(this.dir, 'config.yaml'), this.config(this.state))
      } catch {}
      fail('Cannot persist Clash state; check data directory permissions')
    }
    this.state = next
    return config
  }

  async getNodes(sourceId, { refresh = false } = {}) {
    if (refresh && this.busy) fail('Another Clash import is in progress')
    let source = this.source(sourceId)
    let skipped = 0
    let refreshed = false
    if (refresh) {
      if (!source.url) fail('Reimport this subscription URL once to refresh available nodes')
      this.busy = true
      try {
        const parsed = parseClash(await this.download(source.url))
        skipped = parsed.skipped
        const nowIso = new Date(this.now()).toISOString()
        source = {
          ...source,
          catalog: parsed.proxies,
          updated_at: nowIso,
          last_attempt_at: nowIso,
          last_success_at: nowIso,
          last_error: null,
        }
        this.persist({ ...this.state, sources: this.state.sources.map((s) => (s.id === sourceId ? source : s)) })
        refreshed = true
      } finally {
        this.busy = false
      }
    }
    const catalog = Array.isArray(source.catalog) ? source.catalog : source.nodes.map((n) => n.proxy)
    const nodeByName = new Map(source.nodes.map((n) => [n.proxy.name, n]))
    const seen = new Set()
    const nodes = []
    for (const proxy of catalog) {
      seen.add(proxy.name)
      const imported = nodeByName.get(proxy.name)
      const row = imported ? this.findPoolRow(imported) : null
      nodes.push({
        ...nodeSummary(proxy),
        imported: !!imported,
        retired: !!imported?.retired,
        in_catalog: true,
        proxy_id: row?.id || null,
        enabled: row ? row.enabled !== false : null,
        bound_vm_ids: boundVmIdsOf(row),
      })
    }
    for (const imported of source.nodes) {
      if (seen.has(imported.proxy.name)) continue
      const row = this.findPoolRow(imported)
      nodes.push({
        ...nodeSummary(imported.proxy),
        imported: true,
        retired: !!imported.retired,
        in_catalog: false,
        proxy_id: row?.id || null,
        enabled: row ? row.enabled !== false : null,
        bound_vm_ids: boundVmIdsOf(row),
      })
    }
    return {
      source: this.sourceStatus(source),
      refreshed,
      skipped,
      nodes,
    }
  }

  async selectNodes({ source_id, selected_names, force = false } = {}) {
    if (this.busy) fail('Another Clash import is in progress')
    if (!this.controller || !this.secret) fail('Enable the Mihomo sidecar first')
    const selected = normalizeSelectedNames(selected_names)
    if (selected === undefined) fail('selected_names is required')
    const previous = this.source(source_id)
    const catalog = Array.isArray(previous.catalog) ? previous.catalog : previous.nodes.map((n) => n.proxy)
    const catalogByName = new Map(catalog.map((p) => [p.name, p]))
    const prevByName = new Map(previous.nodes.map((n) => [n.proxy.name, n]))
    for (const name of selected) {
      if (!catalogByName.has(name) && !prevByName.has(name)) {
        fail(`Node "${name}" is not in this subscription catalog`)
      }
    }

    const toRemove = []
    const blocked = []
    for (const old of previous.nodes) {
      if (selected.has(old.proxy.name)) continue
      const row = this.findPoolRow(old)
      const boundVmIds = boundVmIdsOf(row)
      if (boundVmIds.length && !force) {
        blocked.push({
          name: old.proxy.name,
          proxy_id: row?.id || null,
          bound_vm_ids: boundVmIds,
        })
      }
      toRemove.push({ node: old, row, bound_vm_ids: boundVmIds })
    }
    if (blocked.length) {
      const err = new Error('Selected nodes to remove are currently bound to VMs')
      err.code = 'clash_bound_nodes'
      err.bound = blocked
      err.details = { bound: blocked }
      throw err
    }

    this.busy = true
    try {
      const used = new Set(
        this.state.sources.flatMap((s) =>
          (s.id === source_id ? s.nodes.filter((n) => selected.has(n.proxy.name)) : s.nodes).map((n) => n.port),
        ),
      )
      const nextNodes = []
      const seenNames = new Set()
      let addedCount = 0
      let keptCount = 0
      for (const proxy of catalog) {
        if (!selected.has(proxy.name)) continue
        seenNames.add(proxy.name)
        const old = prevByName.get(proxy.name)
        let port = old?.port
        if (!port) {
          port = this.portStart
          while (used.has(port)) port++
          if (!Number.isInteger(port) || port < 1024 || port > 65535) fail('Clash listener port range exhausted')
          used.add(port)
          addedCount++
        } else {
          keptCount++
        }
        nextNodes.push({
          key: old?.key || `clash-${crypto.randomUUID()}`,
          port,
          username: old?.username || crypto.randomBytes(12).toString('hex'),
          password: old?.password || crypto.randomBytes(24).toString('hex'),
          retired: false,
          proxy,
        })
      }
      for (const old of previous.nodes) {
        if (!selected.has(old.proxy.name) || seenNames.has(old.proxy.name)) continue
        keptCount++
        nextNodes.push(old)
      }

      const source = {
        ...previous,
        selective: true,
        catalog,
        updated_at: new Date(this.now()).toISOString(),
        nodes: nextNodes,
      }
      const next = {
        version: 1,
        sources: this.state.sources.map((s) => (s.id === source_id ? source : s)),
      }
      const unchanged = isDeepStrictEqual(this.config(this.state), this.config(next))
      if (unchanged) {
        this.persist(next)
      } else {
        await this.commitState(next)
      }
      if (nextNodes.length) {
        this.syncPool(previous)
      }
      const removedProxies = []
      for (const item of toRemove) {
        const row = item.row || this.findPoolRow(item.node)
        if (row) {
          this.proxyPool.remove(row.id)
          removedProxies.push({
            id: row.id,
            name: item.node.proxy.name,
            bound_vm_ids: item.bound_vm_ids,
          })
        }
      }
      return {
        added: addedCount,
        removed: toRemove.length,
        kept: keptCount,
        removed_proxies: removedProxies,
        source: this.sourceStatus(source),
      }
    } finally {
      this.busy = false
    }
  }

  async deleteSource(sourceId, { force = false } = {}) {
    if (this.busy) fail('Another Clash import is in progress')
    const previous = this.source(sourceId)
    const rows = []
    const blocked = []
    for (const node of previous.nodes) {
      const row = this.findPoolRow(node)
      const boundVmIds = boundVmIdsOf(row)
      if (boundVmIds.length && !force) {
        blocked.push({
          name: node.proxy.name,
          proxy_id: row?.id || null,
          bound_vm_ids: boundVmIds,
        })
      }
      rows.push({ node, row, bound_vm_ids: boundVmIds })
    }
    if (blocked.length) {
      const err = new Error('Subscription has nodes currently bound to VMs')
      err.code = 'clash_bound_nodes'
      err.bound = blocked
      err.details = { bound: blocked }
      throw err
    }

    this.busy = true
    try {
      const next = {
        version: 1,
        sources: this.state.sources.filter((s) => s.id !== sourceId),
      }
      if (this.controller && this.secret) {
        await this.commitState(next)
      } else {
        this.persist(next)
      }
      const removedProxies = []
      for (const item of rows) {
        if (item.row) {
          this.proxyPool.remove(item.row.id)
          removedProxies.push({
            id: item.row.id,
            name: item.node.proxy.name,
            bound_vm_ids: item.bound_vm_ids,
          })
        }
      }
      return {
        deleted: true,
        source_id: previous.id,
        source_name: previous.name,
        removed: rows.length,
        removed_proxies: removedProxies,
      }
    } finally {
      this.busy = false
    }
  }

  async removeProxyEndpoints(endpoints = []) {
    if (!Array.isArray(endpoints) || !endpoints.length) return { removed: 0 }
    const keys = new Set(
      endpoints
        .filter((e) => e && e.host === this.host && Number.isInteger(e.port) && typeof e.username === 'string')
        .map((e) => `${e.port}\0${e.username}`),
    )
    if (!keys.size) return { removed: 0 }
    let removed = 0
    const sources = this.state.sources.map((s) => {
      const kept = s.nodes.filter((n) => !keys.has(`${n.port}\0${n.username}`))
      if (kept.length === s.nodes.length) return s
      removed += s.nodes.length - kept.length
      return {
        ...s,
        selective: true,
        catalog: Array.isArray(s.catalog) ? s.catalog : s.nodes.map((n) => n.proxy),
        updated_at: new Date(this.now()).toISOString(),
        nodes: kept,
      }
    })
    if (!removed) return { removed: 0 }
    const next = { version: 1, sources }
    this.persist(next)
    if (this.controller && this.secret) {
      try {
        const config = await this.apply(next)
        atomicWrite(path.join(this.dir, 'config.yaml'), config)
      } catch {
        // Persist already succeeded so the node will not resurrect; sidecar sync is best-effort here.
      }
    }
    return { removed }
  }

  async import(options = {}) {
    if (this.busy) fail('Another Clash import is in progress')
    this.busy = true
    try {
      return await this.importLocked(options)
    } finally {
      this.busy = false
    }
  }

  async importLocked(
    { name, url, yaml, preview_id, selected_names, auto_refresh, refresh_interval_minutes } = {},
    protectBound = false,
  ) {
    if (!this.controller || !this.secret) fail('Enable the Mihomo sidecar first')
    name = typeof name === 'string' ? name.trim() : ''
    url = typeof url === 'string' ? url.trim() : url
    if (!name || name.length > 80) fail('Subscription name is required (at most 80 characters)')
    if (auto_refresh !== undefined && typeof auto_refresh !== 'boolean') fail('auto_refresh must be a boolean')
    const explicitSelection = normalizeSelectedNames(selected_names)

    let catalog
    let skipped = 0
    let resolvedUrl = url || null
    if (preview_id) {
      this.prunePreviews()
      const cached = this.previews.get(preview_id)
      if (!cached) fail('Preview expired or not found; fetch nodes again')
      catalog = cached.proxies
      skipped = cached.skipped
      resolvedUrl = cached.url || null
      this.previews.delete(preview_id)
    } else {
      if (!!url === !!yaml) fail('Provide either a subscription URL or YAML, not both')
      const parsed = parseClash(url ? await this.download(url) : yaml)
      catalog = parsed.proxies
      skipped = parsed.skipped
    }

    if (auto_refresh && !resolvedUrl) fail('Automatic updates require a subscription URL')
    const previous = this.state.sources.find((s) => s.name === name)
    const interval = refreshMinutes(refresh_interval_minutes ?? previous?.refresh_interval_minutes)
    const selective = explicitSelection !== undefined ? true : Boolean(previous?.selective)
    let proxies
    if (explicitSelection !== undefined) {
      proxies = catalog.filter((p) => explicitSelection.has(p.name))
    } else if (selective && previous) {
      const existingNames = new Set(previous.nodes.map((n) => n.proxy.name))
      proxies = catalog.filter((p) => existingNames.has(p.name))
    } else {
      proxies = catalog
    }

    const now = this.now()
    const automatic = !!resolvedUrl && (auto_refresh ?? previous?.auto_refresh ?? true)
    const source = {
      id: previous?.id || crypto.randomUUID(),
      name,
      updated_at: new Date(now).toISOString(),
      url: resolvedUrl,
      auto_refresh: automatic,
      refresh_interval_minutes: interval,
      last_attempt_at: new Date(now).toISOString(),
      last_success_at: new Date(now).toISOString(),
      next_refresh_at: automatic ? nextRefresh(now, interval) : null,
      last_error: null,
      selective,
      catalog,
      nodes: [],
    }
    const used = new Set(this.state.sources.flatMap((s) => s.nodes.map((n) => n.port)))
    for (const proxy of proxies) {
      const old = previous?.nodes.find((n) => n.proxy.name === proxy.name)
      let port = old?.port
      if (!port) {
        port = this.portStart
        while (used.has(port)) port++
        if (!Number.isInteger(port) || port < 1024 || port > 65535) fail('Clash listener port range exhausted')
        used.add(port)
      }
      source.nodes.push({
        key: old?.key || `clash-${crypto.randomUUID()}`,
        port,
        username: old?.username || crypto.randomBytes(12).toString('hex'),
        password: old?.password || crypto.randomBytes(24).toString('hex'),
        retired: false,
        proxy,
      })
    }
    // Missing nodes are retained, not silently replaced: bound slots must never switch exits.
    const retired = previous?.nodes.filter((n) => !proxies.some((p) => p.name === n.proxy.name)) || []
    source.nodes.push(
      ...retired.map((n) => ({
        ...n,
        retired: true,
        resume_enabled: n.retired ? n.resume_enabled : this.findPoolRow(n)?.enabled !== false,
      })),
    )
    const next = {
      version: 1,
      sources: previous
        ? this.state.sources.map((s) => (s.id === previous.id ? source : s))
        : [...this.state.sources, source],
    }
    // Updates may not silently change a live slot's route (including credential rotations).
    if (protectBound && previous) {
      for (const old of previous.nodes) {
        const row = this.findPoolRow(old)
        if (!boundVmIdsOf(row).length) continue
        const node = source.nodes.find((n) => n.key === old.key)
        if (old.retired !== node?.retired || !isDeepStrictEqual(old.proxy, node?.proxy)) {
          const error = new Error('Bound nodes changed')
          error.code = 'bound_nodes_changed'
          throw error
        }
      }
    }
    const unchanged = isDeepStrictEqual(this.config(this.state), this.config(next))
    if (unchanged) {
      this.persist(next)
      return {
        added: 0,
        updated: 0,
        unchanged: true,
        retained_disabled: retired.length,
        skipped,
        source: this.sourceStatus(source),
      }
    }
    await this.commitState(next)
    const result = this.syncPool(previous)
    return {
      added: result.added,
      updated: proxies.length - result.added,
      unchanged: false,
      retained_disabled: retired.length,
      skipped,
      source: this.sourceStatus(source),
    }
  }
}
