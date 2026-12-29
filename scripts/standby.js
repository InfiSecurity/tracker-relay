const { DatabaseSync } = require('node:sqlite')
const { setTimeout: delay } = require('node:timers/promises')
const { Resolver } = require('node:dns')
const { lookup: resolveAddress } = require('node:dns/promises')
const { BlockList, isIP } = require('node:net')
const { mkdirSync } = require('node:fs')
const { homedir } = require('node:os')
const path = require('node:path')
const { javaStatus } = require('../lib/java-status')

const interval = 30000
const limit = 250
const concurrency = 32

function settings (env) {
  const key = env.TRACKER_PROBE_KEY
  if (!/^[\da-f]{64}$/i.test(key || '')) throw new Error('Invalid TRACKER_PROBE_KEY')
  const url = URL.parse(env.TRACKER_ORIGIN || 'https://tracker.mccollab.org')
  const local = url && (url.hostname === 'localhost' || url.hostname === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(url.hostname))
  if (!url || (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) ||
      url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Invalid TRACKER_ORIGIN')
  }
  return {
    key,
    endpoint: url.origin + '/api/standby',
    directory: env.PROBE_DATA_DIR || path.join(homedir(), '.mccollab-standby')
  }
}

function target ({ ip, type, port }) {
  return { ip, type, port: port ?? (type === 'PE' ? 19132 : 25565) }
}

// The remote roster can narrow the local allowlist, never supply a connection target.
function select (local, roster) {
  const allowed = new Map(local.map(server => [server.ip, target(server)]))
  const selected = new Set()
  for (const entry of roster) {
    const server = allowed.get(entry?.ip)
    if (server && server.type === entry.type && server.port === target(entry).port) selected.add(server.ip)
  }
  return [...allowed.values()].filter(server => selected.has(server.ip))
}

function validCount (n) {
  return Number.isSafeInteger(n) && n >= 0 && n <= 250000
}

function resolveSrv (name, done) {
  const resolver = new Resolver({ timeout: 1200, tries: 1 })
  const timer = setTimeout(() => resolver.cancel(), 1300)
  resolver.resolveSrv(name, (error, records) => {
    clearTimeout(timer)
    done(error, records)
  })
}

const restricted = new BlockList()
for (const subnet of [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '168.63.129.16/32', '169.254.0.0/16',
  '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24', '192.31.196.0/24', '192.52.193.0/24',
  '192.88.99.0/24', '192.168.0.0/16', '192.175.48.0/24', '198.18.0.0/15', '198.51.100.0/24',
  '203.0.113.0/24', '224.0.0.0/3', '2001::/23', '2001:db8::/32', '2002::/16', '2620:4f:8000::/48',
  '3ffe::/16', '3fff::/20'
]) {
  const [address, bits] = subnet.split('/')
  restricted.addSubnet(address, Number(bits), isIP(address) === 6 ? 'ipv6' : 'ipv4')
}
const globalV6 = new BlockList()
globalV6.addSubnet('2000::', 3, 'ipv6')

function publicIP (address, ipv4Only) {
  if (isIP(address) === 4) return !restricted.check(address)
  return !ipv4Only && isIP(address) === 6 && !address.includes('%') &&
    globalV6.check(address, 'ipv6') && !restricted.check(address, 'ipv6')
}

async function destinationIP (host, ipv4Only, lookup) {
  if (isIP(host)) return publicIP(host, ipv4Only) ? host : null
  let timer
  try {
    const timeout = new Promise(resolve => { timer = setTimeout(resolve, 1500) })
    const answers = await Promise.race([lookup(host, { all: true, order: 'ipv4first', family: ipv4Only ? 4 : 0 }), timeout])
    return answers?.find(({ address }) => publicIP(address, ipv4Only))?.address
  } catch {
    return null
  } finally { clearTimeout(timer) }
}

function reader ({ lookup = resolveSrv, addresses = resolveAddress, status = javaStatus, bedrock } = {}) {
  const skip = new Map()
  function destination ({ ip, port }) {
    if (port !== 25565 || isIP(ip) || skip.get(ip) > Date.now()) return
    return new Promise(resolve => {
      lookup('_minecraft._tcp.' + ip, (error, records) => {
        if (error || !records?.length) {
          if (!error || ['ENODATA', 'ENOTFOUND'].includes(error.code)) skip.set(ip, Date.now() + 3600000)
          return resolve()
        }
        resolve(records.sort((a, b) => a.priority - b.priority)[0])
      })
    })
  }
  return async (server, timeout = 8000) => {
    const { ip, type, port } = server
    const started = Date.now()
    const srv = type === 'PC' && await destination(server)
    if (srv && (!srv.name || srv.name === '.' || !Number.isInteger(srv.port) || srv.port < 1 || srv.port > 65535)) return null
    const host = srv?.name || ip
    const address = await destinationIP(host, type === 'PE', addresses)
    if (!address) return null
    return new Promise(resolve => {
      const remaining = Math.max(100, timeout - (Date.now() - started))
      const timer = setTimeout(finish, remaining + 100)
      function finish (count) {
        clearTimeout(timer)
        resolve(validCount(count) ? count : null)
      }
      try {
        if (type === 'PE') {
          const ping = bedrock || require('mcpe-ping-fixed')
          ping(address, port, (error, data) => {
            const n = data?.currentPlayers
            finish(error ? null : typeof n === 'string' && /^\d+$/.test(n) ? Number(n) : n)
          }, remaining)
        } else if (type === 'PC') {
          status(host, srv?.port || port, 47, remaining, (error, data) => {
            finish(error ? null : data?.players?.online)
          }, address)
        } else finish()
      } catch { finish() }
    })
  }
}

function pause (response, now) {
  const value = response.headers.get('retry-after')
  const wait = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now
  return Math.max(interval, Number.isFinite(wait) ? wait : 60000)
}

class Standby {
  constructor ({ db, key, endpoint, servers, read = reader(), request = fetch, now = Date.now, log = console.log, wait = delay }) {
    this.db = db
    this.endpoint = endpoint
    this.headers = { Authorization: 'Bearer ' + key, Accept: 'application/json' }
    this.request = request
    this.read = read
    this.now = now
    this.wait = wait
    this.failures = new Map()
    this.log = log
    if (!servers.length || servers.length > limit) throw new Error('Invalid local roster')
    this.local = servers
    this.resume = 0
    db.exec(`PRAGMA busy_timeout = 3000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS roster (id INTEGER PRIMARY KEY CHECK(id=1), origin TEXT NOT NULL, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS rounds (at INTEGER PRIMARY KEY, readings TEXT NOT NULL, confirmed INTEGER);
      CREATE TABLE IF NOT EXISTS lists (id INTEGER PRIMARY KEY, ips TEXT NOT NULL UNIQUE);
      CREATE INDEX IF NOT EXISTS standby_pending ON rounds(at) WHERE confirmed IS NULL;`)
    if (!db.prepare('PRAGMA table_info(rounds)').all().some(col => col.name === 'rosterId')) {
      db.exec('ALTER TABLE rounds ADD COLUMN rosterId INTEGER REFERENCES lists(id)')
    }
    this.cache = db.prepare('SELECT body FROM roster WHERE id = 1 AND origin = ?').get(endpoint)?.body
    this.servers = this.cache ? select(servers, JSON.parse(this.cache)) : []
    this.addList = db.prepare('INSERT OR IGNORE INTO lists(ips) VALUES (?)')
    this.listId = db.prepare('SELECT id FROM lists WHERE ips=?')
    this.save = db.prepare('INSERT OR IGNORE INTO rounds (at, readings, rosterId) VALUES (?, ?, ?)')
    this.count = db.prepare('SELECT COUNT(*) AS n FROM rounds WHERE confirmed IS NULL')
    this.pending = db.prepare(`SELECT at, readings, ips FROM rounds LEFT JOIN lists ON lists.id=rounds.rosterId
      WHERE confirmed IS NULL ORDER BY at LIMIT 6`)
    this.replay = db.prepare('UPDATE rounds SET confirmed=NULL WHERE at>? AND confirmed IS NOT NULL')
    this.confirm = db.prepare('UPDATE rounds SET confirmed = ? WHERE confirmed IS NULL AND at IN (SELECT value FROM json_each(?))')
    this.remember = db.prepare('INSERT OR REPLACE INTO roster VALUES (1, ?, ?)')
  }

  state (message) {
    if (this.previous !== message) this.log(message)
    this.previous = message
  }

  diagnose (issue) {
    // Let a single failed check recover before reporting it on the next heartbeat.
    const transient = issue === 'TRACKER' || issue === 'UPLOAD' || issue === 'NO_READINGS'
    this.issue = !transient || issue === this.lastIssue ? issue : null
    this.lastIssue = issue
  }

  suspend (reason, issue) {
    this.db.exec('DELETE FROM roster')
    this.cache = null
    this.activated = false
    this.servers = []
    this.diagnose(issue)
    this.state(reason)
  }

  async api (batch, timeout = 1600) {
    try {
      const headers = { ...this.headers }
      if (batch) {
        headers['Content-Type'] = 'application/json'
      } else {
        headers['X-Probe-Time'] = String(this.now())
        if (this.issue) headers['X-Probe-Issue'] = this.issue
      }
      const response = await this.request(this.endpoint, {
        method: batch ? 'POST' : 'GET',
        headers,
        body: batch ? JSON.stringify(batch) : undefined,
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.timeout(timeout)
      })
      if (batch?.stopped) return await response.body?.cancel()
      if (response.status === 200) return await response.json()
      if (response.status === 401 || response.status === 403) {
        this.revoked = true
        this.suspend('Standby authorization denied. Check the key and restart.')
      } else if (response.status >= 400 && response.status < 500 && response.status !== 408) {
        this.resume = this.now() + pause(response, this.now())
        if (!batch && response.status !== 429) this.suspend('Standby paused (HTTP ' + response.status + ')')
      }
      await response.body?.cancel()
    } catch {}
    return null
  }

  record (at, counts) {
    if (this.list !== this.servers) {
      const ips = JSON.stringify(this.servers.map(server => server.ip))
      this.addList.run(ips)
      this.rosterId = this.listId.get(ips).id
      this.list = this.servers
    }
    this.save.run(at, JSON.stringify(counts), this.rosterId)
  }

  decode ({ at, readings, ips }) {
    const values = JSON.parse(readings)
    if (!ips) return { at, readings: values }
    const names = JSON.parse(ips)
    return { at, readings: values.flatMap((n, i) => n === null ? [] : [[names[i], n]]) }
  }

  async sample () {
    const at = this.now()
    const size = this.servers.length
    const counts = Array(size).fill(null)
    const timeout = Math.min(8000, Math.floor(19000 / Math.ceil(size / concurrency)))
    const spacing = Math.min(125, Math.floor(14000 / size))
    let cursor = 0
    let valid = 0
    const worker = async () => {
      while (cursor < size && !this.stopped) {
        const i = cursor++
        const server = this.servers[i]
        const failure = this.failures.get(server.ip)
        if (failure?.until > at) continue
        const wait = at + i * spacing - this.now()
        if (wait > 0) await this.wait(wait)
        if (this.stopped) return
        let count
        try { count = await this.read(server, timeout) } catch {}
        if (validCount(count)) {
          this.failures.delete(server.ip)
          counts[i] = count
          valid++
        } else {
          const attempts = (failure?.attempts || 0) + 1
          const rounds = attempts < 3 ? 0 : Math.min(10, 2 ** (attempts - 2))
          this.failures.set(server.ip, { attempts, until: at + rounds * interval })
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, size) }, worker))
    if (valid) this.record(at, counts)
    return valid
  }

  async upload (deadline) {
    let pending = this.count.get().n
    for (let i = 0; i < 8 && pending && !this.stopped; i++) {
      const remaining = deadline - this.now()
      if (remaining < 500) break
      const rounds = this.pending.all().map(row => this.decode(row))
      if (!rounds.length) break
      const reply = await this.api({ rounds, pending }, Math.min(5000, remaining))
      if (reply?.ok !== true) return null
      this.confirm.run(this.now(), JSON.stringify(rounds.map(row => row.at)))
      pending -= rounds.length
    }
    return pending
  }

  async check () {
    const deadline = this.now() + interval - 1000
    const checking = this.now() >= this.resume
    const status = checking ? await this.api() : null
    if (this.stopped || this.revoked) return
    const online = Array.isArray(status?.servers) && Number.isSafeInteger(status.now) &&
      (status.last === null || Number.isSafeInteger(status.last))
    if (online) {
      if (Math.abs(status.now - this.now()) > 10000) {
        return this.suspend('Clock mismatch over 10s. Synchronize the host clock.', 'CLOCK')
      }
      // A receiver restored from backup may have lost its latest acknowledgements.
      if (status.acceptedThrough === null || Number.isSafeInteger(status.acceptedThrough)) {
        this.replay.run(status.acceptedThrough ?? 0)
      }
      const active = select(this.local, status.servers)
      if (!active.length) return this.suspend('No authorized servers in the local roster', 'NO_TARGETS')
      const body = JSON.stringify(active)
      if (this.cache !== body) {
        this.remember.run(this.endpoint, body)
        this.cache = body
        this.servers = active
      }
      if (!this.activated) {
        this.activated = true
        this.log('Standby activated for ' + active.length + '/' + this.local.length + ' local servers')
      }
    } else if (checking) this.diagnose('TRACKER')
    if (!this.servers.length) {
      if (!this.resume) this.state('Waiting for initial tracker validation')
      return
    }
    const count = await this.sample()
    if (this.stopped) return
    const pending = online ? await this.upload(deadline) : null
    if (this.revoked || this.stopped) return
    if (online) this.diagnose(pending === null ? 'UPLOAD' : !count ? 'NO_READINGS' : null)
    if (!count) this.state('No valid readings')
    else this.state(pending === 0 ? 'Recording and uploading every 30s' : 'Recording locally; upload pending')
  }

  tick () {
    if (this.stopped || this.revoked) return
    this.running ??= this.check().catch(error => {
      if (error.code?.startsWith('ERR_SQLITE') || error instanceof SyntaxError) this.diagnose('STORAGE')
      throw error
    }).finally(() => { this.running = null })
    return this.running
  }

  async stop () {
    this.stopped = true
    try {
      await this.running
      if (this.activated && !this.revoked && this.now() >= this.resume) {
        await this.api({ stopped: true }, 1200)
      }
    } finally { this.db.close() }
  }
}

function main () {
  const config = settings(process.env)
  const servers = require('../servers.json')
  mkdirSync(config.directory, { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(path.join(config.directory, 'standby.sqlite'))
  const probe = new Standby({ ...config, servers, db })
  const run = () => probe.tick()?.catch(() => probe.state('Standby storage error'))
  const timer = setInterval(run, interval)
  const stop = () => {
    if (probe.stopped) return
    clearInterval(timer)
    probe.stop().catch(() => { process.exitCode = 1 })
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  run()
}

if (require.main === module) {
  try {
    main()
  } catch {
    console.error('Cannot start standby. Check TRACKER_PROBE_KEY, TRACKER_ORIGIN, servers.json and PROBE_DATA_DIR.')
    process.exitCode = 1
  }
}

module.exports = { settings, reader, Standby, publicIP }
