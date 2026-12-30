const { DatabaseSync } = require('node:sqlite')
const { createHash } = require('node:crypto')
const { setTimeout: delay } = require('node:timers/promises')
const { Resolver } = require('node:dns')
const { lookup: resolveAddress } = require('node:dns/promises')
const { BlockList, isIP } = require('node:net')
const { mkdirSync } = require('node:fs')
const { homedir } = require('node:os')
const path = require('node:path')
const { javaStatus } = require('../lib/java-status')

const interval = 30000
const heartbeatLead = 1600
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

// Keep the same pacing order on probes installed from different snapshots.
function byHost (a, b) {
  return a.ip < b.ip ? -1 : a.ip > b.ip ? 1 : 0
}

// Fixed probes only accept the intersection, including protocol and port.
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

function validHost (ip, ipv4Only) {
  if (typeof ip !== 'string' || ip.length > 253) return false
  if (isIP(ip)) return publicIP(ip, ipv4Only)
  return /\.[a-z][a-z0-9-]*$/i.test(ip) && !/\.(localhost|local|internal|lan|home|arpa)$/i.test(ip) &&
    ip.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))
}

function validPort (port) {
  return Number.isInteger(port) && port > 0 && port <= 65535
}

function validRoster (servers) {
  if (!Array.isArray(servers) || !servers.length || servers.length > limit) return false
  const seen = new Set()
  for (const server of servers) {
    if (!server || typeof server !== 'object' || Array.isArray(server) ||
        !Object.hasOwn(server, 'ip') || !Object.hasOwn(server, 'type') ||
        Object.keys(server).length !== (Object.hasOwn(server, 'port') ? 3 : 2)) return false
    const { ip, type, port } = server
    if ((type !== 'PC' && type !== 'PE') || !validHost(ip, type === 'PE') ||
        (Object.hasOwn(server, 'port') && !validPort(port))) return false
    const name = isIP(ip) === 6 ? new URL('http://[' + ip + ']').hostname : ip.toLowerCase()
    if (seen.has(name)) return false
    seen.add(name)
  }
  return true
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
          if (!error || ['ENODATA', 'ENOTFOUND'].includes(error.code)) {
            if (skip.size >= limit) skip.delete(skip.keys().next().value)
            skip.set(ip, Date.now() + 3600000)
          }
          return resolve()
        }
        resolve(records.sort((a, b) => a.priority - b.priority)[0])
      })
    })
  }
  return async (server, timeout = 8000) => {
    const { ip, type, port } = server
    if (!validHost(ip, type === 'PE') || !validPort(port)) return null
    const started = Date.now()
    const srv = type === 'PC' && await destination(server)
    const host = srv ? srv.name?.replace(/\.$/, '') : ip
    if (srv && (!validHost(host) || !validPort(srv.port))) return null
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
    this.autoTargets = !Array.isArray(servers) && servers?.autoTargets === true
    this.local = this.autoTargets ? servers.servers : servers
    if (this.autoTargets ? !validRoster(this.local) : !Array.isArray(this.local) || !this.local.length || this.local.length > limit) {
      throw new Error('Invalid local roster')
    }
    const fingerprint = createHash('sha256').update(key).digest('hex')
    this.cacheOrigin = endpoint + (this.autoTargets ? '#auto-' : '#fixed-') + fingerprint
    this.phase = 100 + parseInt(fingerprint.slice(0, 4), 16) % 401
    this.offset = 0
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
    this.cache = db.prepare('SELECT body FROM roster WHERE id = 1 AND origin = ?').get(this.cacheOrigin)?.body
    this.servers = []
    if (this.cache) {
      let cached
      try { cached = JSON.parse(this.cache) } catch {}
      if (validRoster(cached)) this.servers = (this.autoTargets ? cached : select(this.local, cached)).sort(byHost)
      else this.cache = null
    }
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
    this.failures.clear()
    this.diagnose(issue)
    this.state(reason)
  }

  async api (batch, timeout = heartbeatLead) {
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

  async check (planned) {
    const started = this.now()
    const deadline = started + interval - 1000
    const checking = started >= this.resume
    const status = checking ? await this.api() : null
    const received = this.now()
    if (this.stopped || this.revoked) return
    const automatic = this.autoTargets && status?.autoTargets === true
    const online = Array.isArray(status?.servers) && Number.isSafeInteger(status.now) &&
      (status.last === null || Number.isSafeInteger(status.last)) &&
      (!automatic || !status.servers.length || validRoster(status.servers))
    if (online) {
      if (Math.abs(status.now - received) > 10000) {
        return this.suspend('Clock mismatch over 10s. Synchronize the host clock.', 'CLOCK')
      }
      // Only adjust scheduling. Stored timestamps always reflect the actual local reading.
      const offset = status.now - Math.round((started + received) / 2)
      this.offset = Math.abs(offset) <= 1000 ? offset : 0
      // A receiver restored from backup may have lost its latest acknowledgements.
      if (status.acceptedThrough === null || Number.isSafeInteger(status.acceptedThrough)) {
        this.replay.run(status.acceptedThrough ?? 0)
      }
      const active = (automatic ? status.servers.map(target) : select(this.local, status.servers)).sort(byHost)
      if (!active.length) return this.suspend('No authorized servers in the local roster', 'NO_TARGETS')
      const body = JSON.stringify(active)
      if (this.cache !== body) {
        this.remember.run(this.cacheOrigin, body)
        const kept = new Set(select(this.servers, active).map(server => server.ip))
        for (const ip of this.failures.keys()) if (!kept.has(ip)) this.failures.delete(ip)
        this.cache = body
        this.servers = active
      }
      if (!this.activated) {
        this.activated = true
        this.log('Standby activated for ' + active.length + (automatic ? ' servers (automatic)' : '/' + this.local.length + ' local servers'))
      }
    } else if (checking) this.diagnose('TRACKER')
    if (!this.servers.length) {
      if (!this.resume) this.state('Waiting for initial tracker validation')
      return
    }
    if (planned != null) {
      const remaining = planned - this.offset - this.now()
      if (remaining > heartbeatLead + 2000) return
      if (remaining > 0) await this.wait(remaining)
      if (this.stopped || Math.abs(planned - this.offset - this.now()) > 1000) return
    }
    const count = await this.sample()
    if (this.stopped) return
    const pending = online ? await this.upload(deadline) : null
    if (this.revoked || this.stopped) return
    if (online) this.diagnose(pending === null ? 'UPLOAD' : !count ? 'NO_READINGS' : null)
    if (!count) this.state('No valid readings')
    else this.state(pending === 0 ? 'Recording and uploading every 30s' : 'Recording locally; upload pending')
  }

  tick (planned) {
    if (this.stopped || this.revoked) return
    this.running ??= this.check(planned).catch(error => {
      if (error.code?.startsWith('ERR_SQLITE') || error instanceof SyntaxError) this.diagnose('STORAGE')
      throw error
    }).finally(() => { this.running = null })
    return this.running
  }

  schedule () {
    if (this.stopped || this.revoked) return
    const now = this.now() + this.offset
    const planned = Math.ceil((now + heartbeatLead - this.phase) / interval) * interval + this.phase
    this.timer = setTimeout(async () => {
      if (Math.abs(this.now() + this.offset - (planned - heartbeatLead)) <= heartbeatLead) {
        try { await this.tick(planned) } catch { this.state('Standby storage error') }
      }
      this.schedule()
    }, planned - heartbeatLead - now)
  }

  async stop () {
    this.stopped = true
    clearTimeout(this.timer)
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
  const stop = () => {
    if (probe.stopped) return
    probe.stop().catch(() => { process.exitCode = 1 })
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  probe.schedule()
}

if (require.main === module) {
  try {
    main()
  } catch {
    console.error('Cannot start standby. Check TRACKER_PROBE_KEY, TRACKER_ORIGIN, servers.json and PROBE_DATA_DIR.')
    process.exitCode = 1
  }
}

module.exports = { settings, reader, Standby, publicIP, validRoster }
