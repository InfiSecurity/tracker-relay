const test = require('node:test')
const assert = require('node:assert/strict')
const { DatabaseSync } = require('node:sqlite')
const { EventEmitter } = require('node:events')
const net = require('node:net')
const { javaStatus } = require('../lib/java-status')
const { mkdtempSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const path = require('node:path')
const { settings, reader, Standby, validRoster } = require('../scripts/standby')

const key = '89ABCDef'.repeat(8)
const config = origin => settings({ TRACKER_PROBE_KEY: key, TRACKER_ORIGIN: origin })
const targets = [{ ip: 'a.test', type: 'PC' }, { ip: 'b.test', type: 'PC', port: 25667 }]
const automatic = { autoTargets: true, servers: targets }
const added = { ip: 'c.test', type: 'PE' }
const update = servers => at => Response.json({ now: at, last: at, autoTargets: true, servers })
const now = Date.parse('2026-12-29T01:00:00Z')
const online = (at, servers = targets, age = 0) => Response.json({ now: at, last: age === null ? null : at - age, servers })
const offline = () => new Response(null, { status: 502 })

function fixture (t, options = {}) {
  const calls = []
  const logs = []
  const seen = []
  const state = {
    at: now,
    get: online,
    post: () => Response.json({ ok: true }),
    read: () => 10
  }
  const db = new DatabaseSync(options.file || ':memory:')
  t.after(() => { if (db.isOpen) db.close() })
  const probe = new Standby({
    ...config(),
    key: options.key || key,
    db,
    servers: options.servers || targets,
    now: () => state.at,
    wait: options.wait || (async () => {}),
    log: entry => logs.push(entry),
    request: async (url, init) => {
      calls.push({ url, ...init })
      return init.method === 'POST' ? state.post() : state.get(state.at)
    },
    read: server => {
      seen.push(server)
      return state.read(server)
    }
  })
  const rounds = () => db.prepare('SELECT * FROM rounds LEFT JOIN lists ON lists.id=rounds.rosterId ORDER BY at')
    .all().map(row => ({ ...probe.decode(row), confirmed: row.confirmed }))
  const run = async () => {
    await probe.tick()
    state.at += 30000
  }
  return { probe, calls, seen, logs, state, rounds, run }
}

test('a receiver rolled back to a snapshot can request confirmed readings again', async t => {
  const { state, run, rounds, calls } = fixture(t)
  await run()
  await run()
  await run()
  assert.equal(rounds().filter(r => r.confirmed !== null).length, 3)
  state.get = at => Response.json({ now: at, last: at, servers: targets, acceptedThrough: now })
  await run()
  const batch = JSON.parse(calls.at(-1).body)
  assert.deepEqual(batch.rounds.map(r => r.at), [now + 30000, now + 60000, now + 90000])
  assert.equal(rounds().filter(r => r.confirmed !== null).length, 4)
})

test('standby credentials require a fixed HTTPS origin except on loopback', () => {
  assert.throws(() => settings({ TRACKER_PROBE_KEY: '123' }), /TRACKER_PROBE_KEY/)
  assert.equal(config().endpoint, 'https://tracker.mccollab.org/api/standby')
  for (const host of ['localhost', '127.0.0.1', '[::1]']) {
    const url = 'http://' + host + ':8090'
    assert.equal(config(url).endpoint, url + '/api/standby')
  }
  for (const url of ['http://example.test', 'http://localhost.test', 'ftp://localhost', 'https://x@y.test', 'https://a.test/path', 'https://a.test/?x', 'bad']) {
    assert.throws(() => config(url), /TRACKER_ORIGIN/)
  }
})

test('the Java SRV and Bedrock paths persist only valid reported counts', async () => {
  const calls = []
  let online
  const read = reader({
    lookup (name, callback) {
      assert.equal(name, '_minecraft._tcp.a.test')
      callback(null, [{ name: 'srv.test', port: 25599, priority: 1 }])
    },
    addresses: async () => [{ address: '8.8.8.8' }],
    status (host, port, version, timeout, done, address) {
      calls.push([host, port, version, address])
      done(null, { players: { online, sample: [{ name: 'Private' }] } })
    },
    bedrock (host, port, done) { done(null, { currentPlayers: online }) }
  })
  const server = { ...targets[0], port: 25565 }
  for (online of [0, 1, 250000]) assert.equal(await read(server), online)
  assert.deepEqual(calls[0], ['srv.test', 25599, 47, '8.8.8.8'])
  for (online of [null, '5', undefined, Infinity, -1, 3.5, 250001]) assert.equal(await read(server), null)
  online = '12'
  assert.equal(await read({ ip: 'bedrock.test', type: 'PE', port: 19132 }), 12)
  online = ''
  assert.equal(await read({ ip: 'bedrock.test', type: 'PE', port: 19132 }), null)
})

test('private and special addresses never reach the status client via the roster, DNS or SRV', async () => {
  const calls = []
  let srv
  let answers
  const read = reader({
    lookup: (name, done) => done(null, [{ name: srv, port: 25599 }]),
    addresses: async () => answers.map(address => ({ address })),
    status (host, port, version, timeout, done, address) {
      calls.push([host, address])
      done(null, { players: { online: 7 } })
    },
    bedrock (host, port, done) {
      calls.push([host, host])
      done(null, { currentPlayers: '9' })
    }
  })
  const server = { type: 'PC', ip: 'public.test', port: 25565 }
  for (const address of [
    '0.0.0.0', '10.1.2.3', '100.64.0.2', '127.0.0.1', '168.63.129.16', '169.254.169.254', '172.20.2.1',
    '192.168.3.4', '192.0.2.1', '198.18.1.2', '198.51.100.10', '203.0.113.1', '224.0.0.1', '255.255.255.255',
    '::', '::1', '::ffff:10.1.2.3', '64:ff9b::a01:203', 'fe80::1%lo', 'fd00::1', 'fc00::', 'ff02::1',
    '2001::1', '2001:db8::1', '2002:7f00:1::1', '3fff::1'
  ]) {
    srv = address
    answers = [address]
    assert.equal(await read({ ...server, ip: address }), null, address)
    assert.equal(await read(server), null, address)
    srv = 'alias.test'
    assert.equal(await read(server), null, address)
    assert.equal(await read({ ...server, type: 'PE', port: 19132 }), null, address)
  }
  assert.deepEqual(calls, [])
  answers = ['127.0.0.1', '2606:4700:4700::1111']
  assert.equal(await read(server), 7)
  assert.equal(await read({ ...server, type: 'PE', port: 19132 }), null)
  answers = ['169.254.169.254', '8.8.8.8']
  assert.equal(await read({ ...server, type: 'PE', port: 19132 }), 9)
  assert.deepEqual(calls, [['alias.test', '2606:4700:4700::1111'], ['8.8.8.8', '8.8.8.8']])
})

test('the Java socket uses the validated address once and retains the hostname for virtual hosting', t => {
  const socket = new EventEmitter()
  socket.setNoDelay = socket.destroy = () => {}
  let packet
  socket.write = data => { packet = data }
  const connect = t.mock.method(net, 'createConnection', () => socket)
  javaStatus('alias.test', 25599, 47, 3000, () => {}, '8.8.8.8')
  socket.emit('connect')
  socket.emit('end')
  assert.deepEqual(connect.mock.calls[0].arguments[0], { host: '8.8.8.8', port: 25599 })
  assert.ok(packet.includes('alias.test'))
  assert.ok(!packet.includes('8.8.8.8'))
  javaStatus('regular.test', 25565, 47, 3000, () => {})
  socket.emit('end')
  assert.deepEqual(connect.mock.calls[1].arguments[0], { host: 'regular.test', port: 25565 })
})

test('healthy and idle trackers are both sampled, using only matching local targets', async t => {
  const { state, run, calls, seen, rounds } = fixture(t)
  const roster = [targets[1], targets[1], { ...targets[0], port: 123 }, { ...targets[0], type: 'PE' }, { ip: 'unknown.test', type: 'PC' }]
  state.get = at => online(at, roster)
  state.read = () => 0
  await run()
  assert.deepEqual(seen, [targets[1]])
  assert.deepEqual(rounds()[0], { at: now, readings: [['b.test', 0]], confirmed: now })
  assert.deepEqual(JSON.parse(calls.at(-1).body), { pending: 1, rounds: [{ at: now, readings: [['b.test', 0]] }] })
  state.get = at => online(at, roster, null)
  await run()
  state.get = offline
  await run()
  assert.equal(rounds()[2].confirmed, null)
  assert.ok(calls.every(call => call.redirect === 'error' && call.headers.Authorization === 'Bearer ' + key))
  state.get = at => online(at, [], null)
  await run()
  assert.equal(seen.length, 3)
  assert.equal(rounds().length, 3)
})

test('only an opted-in installation and an authorized heartbeat can extend the roster', async t => {
  const fixed = fixture(t)
  const roster = [targets[1], { ...targets[0], type: 'PE' }, added]
  fixed.state.get = update(roster)
  await fixed.run()
  assert.deepEqual(fixed.seen, [targets[1]])

  const { state, run, seen, calls, rounds } = fixture(t, { servers: automatic })
  state.get = at => online(at, roster)
  state.post = offline
  await run()
  assert.deepEqual(seen, [targets[1]])
  state.get = update(roster)
  await run()
  assert.deepEqual(seen.slice(1), [{ ...roster[1], port: 19132 }, targets[1], { ...added, port: 19132 }])
  state.get = update([added])
  state.post = () => Response.json({ ok: true })
  await run()
  assert.deepEqual(JSON.parse(calls.at(-1).body).rounds.map(row => row.readings), [
    [['b.test', 10]], [['a.test', 10], ['b.test', 10], ['c.test', 10]], [['c.test', 10]]
  ])
  state.get = at => online(at, roster)
  await run()
  assert.deepEqual(rounds().at(-1).readings, [['b.test', 10]])
})

test('invalid automatic updates leave the last good list intact and an empty roster suspends sampling', async t => {
  const { state, run, seen, rounds } = fixture(t, { servers: automatic })
  const invalid = [
    null, {}, { ...added, type: 'UDP' }, { ...added, script: 'update' },
    ...[null, -1, 0, '25565', 1.5, 65536].map(port => ({ ...added, port })),
    ...['', 'a', 'a..test', 'bad-.test', 'localhost', 'srv.local', 'srv.home.arpa', 'srv.internal',
      '127.0.0.1', '::1', '10.0.0.1', '192.168.10.2', 'a.test:80', 'https://a.test'].map(ip => ({ ...added, ip }))
  ]
  for (const entry of invalid) assert.equal(validRoster([entry]), false, JSON.stringify(entry))
  assert.equal(validRoster([added, { ...added, ip: 'C.test' }]), false)
  assert.equal(validRoster(['2606:4700:4700::1111', '2606:4700:4700:0:0:0:0:1111'].map(ip => ({ ip, type: 'PC' }))), false)
  assert.equal(validRoster(Array.from({ length: 251 }, (_, i) => ({ ...added, ip: i + '.test' }))), false)
  state.get = update([added, { ...added, ip: '127.0.0.1' }])
  await run()
  assert.deepEqual(seen, [])
  state.get = update([added])
  await run()
  state.get = update([targets[0], { ...added, command: 'update' }])
  await run()
  state.get = update([])
  await run()
  state.get = offline
  await run()
  assert.deepEqual(seen.map(s => s.ip), ['c.test', 'c.test'])
  assert.equal(rounds().length, 2)
})

test('offline automatic targets are bound to their installation mode and key across restarts', async t => {
  const directory = mkdtempSync(path.join(tmpdir(), 'standby-auto-'))
  const file = path.join(directory, 'standby.sqlite')
  const first = fixture(t, { file, servers: automatic })
  first.state.get = update([added])
  first.state.post = offline
  await first.run()
  await first.probe.stop()
  for (const options of [{ servers: [added] }, { servers: automatic, key: 'a'.repeat(64) }, { servers: automatic }]) {
    const { state, run, seen, probe, rounds } = fixture(t, { file, ...options })
    state.get = offline
    state.at += 30000
    await run()
    const authorized = options.servers === automatic && !options.key
    assert.deepEqual(seen.map(s => s.ip), authorized ? ['c.test'] : [])
    assert.equal(rounds().length, authorized ? 2 : 1)
    assert.ok(rounds().every(row => row.confirmed === null))
    await probe.stop()
  }
  rmSync(directory, { recursive: true, force: true })
})

test('fresh install requires activation and failed or invalid readings never enter a round', async t => {
  const { state, run, rounds, logs, seen } = fixture(t)
  state.get = offline
  await run()
  assert.equal(seen.length, 0)
  state.get = online
  state.read = () => null
  await run()
  assert.ok(logs.some(message => message.includes('activated')))
  state.get = () => { throw new Error(key) }
  state.read = server => server.ip === 'a.test' ? 45 : null
  await run()
  state.read = server => {
    if (server.ip === 'a.test') throw new Error(key)
    return 3.5
  }
  await run()
  assert.deepEqual(rounds(), [{ at: now + 60000, confirmed: null, readings: [['a.test', 45]] }])
  assert.ok(logs.every(entry => !entry.includes(key)))
})

function scheduled (t) {
  t.mock.method(global, 'setTimeout', (run, after) => ({ run, after }))
  const relay = fixture(t, { wait: async ms => { relay.state.at += ms } })
  const { probe, state } = relay
  state.at += 13567
  probe.schedule()
  const advance = async (late = 0) => {
    const timer = probe.timer
    state.at += timer.after + late
    await timer.run()
  }
  return { ...relay, advance }
}

test('scheduled heartbeats absorb variable latency and keep the UTC phase offline', async t => {
  const { probe, state, rounds, advance, calls } = scheduled(t)
  const phase = probe.phase
  assert.ok(phase >= 100 && phase <= 500)
  assert.equal(phase, fixture(t).probe.phase)
  const skew = 260
  for (const latency of [400, 40, 1000]) {
    state.get = at => {
      state.at += latency
      return online(at + skew + latency / 2)
    }
    await advance()
  }
  state.get = offline
  await advance()
  assert.deepEqual(rounds().map(row => row.at), [1, 2, 3, 4].map(i => now + i * 30000 + phase - skew))
  assert.ok(Number(calls[0].headers['X-Probe-Time']) < rounds()[0].at)
  assert.equal(rounds()[3].confirmed, null)
  state.get = at => online(at + 10001)
  await advance()
  assert.equal(probe.issue, 'CLOCK')
  assert.equal(rounds().length, 4)
})

test('an overrun or suspended machine skips missed slots without catch-up traffic', async t => {
  const { probe, state, rounds, advance, calls } = scheduled(t)
  state.get = at => online(at, [targets[0]])
  state.read = () => {
    state.at += 42000
    return 17
  }
  await advance()
  assert.equal(calls.length, 1)
  assert.ok(probe.timer.after > 0)
  state.read = () => 10
  await advance()
  assert.deepEqual(rounds().map(r => r.at), [now + 30000 + probe.phase, now + 90000 + probe.phase])
  assert.ok(rounds().every(row => row.confirmed))
  const before = calls.length
  await advance(120000)
  assert.equal(calls.length, before)
  await advance()
  assert.equal(rounds().length, 3)
  assert.equal(rounds().at(-1).at % 30000, probe.phase)
})

test('pacing and repeated failures only slow down the affected destination, successful zero resets it', async t => {
  const waits = []
  const { state, run, calls, seen } = fixture(t, { wait: async ms => waits.push(ms) })
  state.read = server => server.ip === 'a.test' ? null : 44
  const attempts = () => seen.filter(server => server.ip === 'a.test').length
  for (let i = 0; i < 4; i++) await run()
  assert.equal(attempts(), 3)
  assert.equal(seen.length, 7)
  assert.deepEqual(waits, [125, 125, 125, 125])
  assert.deepEqual(JSON.parse(calls.at(-1).body).rounds[0].readings, [['b.test', 44]])
  state.read = () => 0
  await run()
  await run()
  assert.equal(attempts(), 5)
  assert.deepEqual(JSON.parse(calls.at(-1).body).rounds[0].readings, [['a.test', 0], ['b.test', 0]])
})

test('queued legacy data and compact rounds keep their own roster through changes', async t => {
  const directory = mkdtempSync(path.join(tmpdir(), 'standby-old-'))
  const file = path.join(directory, 'standby.sqlite')
  const old = new DatabaseSync(file)
  old.exec('CREATE TABLE rounds (at INTEGER PRIMARY KEY, readings TEXT NOT NULL, confirmed INTEGER)')
  old.prepare('INSERT INTO rounds VALUES(?,?,NULL)').run(now - 30000, JSON.stringify([['b.test', 7]]))
  old.close()
  const { probe, state, run, calls } = fixture(t, { file })
  t.after(async () => {
    if (probe.db.isOpen) await probe.stop()
    rmSync(directory, { recursive: true, force: true })
  })
  state.read = server => server.ip === 'b.test' ? 0 : 4
  state.post = offline
  await run()
  state.get = at => online(at, [targets[1]])
  state.post = () => Response.json({ ok: true })
  await run()
  assert.deepEqual(JSON.parse(calls.at(-1).body).rounds.map(row => row.readings), [
    [['b.test', 7]], [['a.test', 4], ['b.test', 0]], [['b.test', 0]]
  ])
  assert.equal(probe.db.prepare('SELECT count(*) n FROM rounds WHERE confirmed IS NOT NULL').get().n, 3)
})

test('parallel probes are bounded and backlog drains oldest first in batches of at most 6 x 250', async t => {
  const servers = Array.from({ length: 250 }, (_, i) => ({ ip: 's' + i + '.test', type: 'PC' }))
  const { state, run, calls, rounds } = fixture(t, { servers })
  let active = 0
  let peak = 0
  state.read = async () => {
    peak = Math.max(peak, ++active)
    await Promise.resolve()
    active--
    return 10
  }
  state.get = at => online(at, servers)
  state.post = offline
  await run()
  assert.ok(peak > 1 && peak <= 32)
  state.get = offline
  for (let i = 0; i < 7; i++) await run()
  assert.equal(calls.length, 9)
  state.get = at => online(at, servers)
  for (const response of [offline(), new Response('bad json'), Response.json({ ok: true }, { status: 202 }), Response.json({ ok: false })]) {
    state.post = () => response
    await run()
    assert.ok(rounds().every(row => row.confirmed === null))
  }
  state.post = () => Response.json({ ok: true })
  await run()
  const sent = calls.filter(call => call.method === 'POST').map(call => JSON.parse(call.body))
  assert.deepEqual(sent.map(row => row.pending), [1, 9, 10, 11, 12, 13, 7, 1])
  assert.ok(sent.slice(1, 6).every(packet => JSON.stringify(packet.rounds) === JSON.stringify(sent[1].rounds)))
  const accepted = sent.slice(-3).flatMap(packet => packet.rounds)
  assert.deepEqual(accepted.map(row => row.at), Array.from({ length: 13 }, (_, i) => now + i * 30000))
  assert.ok(accepted.every(row => row.readings.length === 250))
  assert.equal(rounds().length, 13)
  assert.ok(rounds().every(row => row.confirmed > 0))
})

test('a revoked credential stops all checks until restart, even after prior activation', async t => {
  for (const status of [401, 403]) {
    for (const phase of ['get', 'post']) {
      const { state, run, calls, seen, logs } = fixture(t)
      await run()
      state[phase] = () => new Response(null, { status })
      await run()
      const before = [calls.length, seen.length]
      state.at += 3600000
      state.get = online
      await run()
      assert.deepEqual([calls.length, seen.length], before)
      assert.match(logs.at(-1), /restart/)
    }
  }
})

test('429 throttles HTTP, not sampling, but cannot activate a new probe', async t => {
  const { state, run, calls, rounds } = fixture(t)
  const limited = () => new Response(null, { status: 429, headers: { 'Retry-After': '90' } })
  state.get = limited
  await run()
  await run()
  await run()
  assert.equal(rounds().length, 0)
  assert.equal(calls.length, 1)
  state.get = online
  state.post = limited
  await run()
  await run()
  await run()
  assert.equal(calls.length, 3)
  assert.equal(rounds().length, 3)
  state.get = limited
  await run()
  await run()
  await run()
  assert.equal(calls.length, 4)
  assert.equal(rounds().length, 6)
  assert.ok(rounds().every(row => row.confirmed === null))
  state.get = online
  state.post = () => Response.json({ ok: true })
  await run()
  assert.ok(rounds().every(row => row.confirmed !== null))
})

test('clock drift blocks both measurement and upload until a new valid check', async t => {
  const { state, run, calls, seen, rounds } = fixture(t)
  state.get = at => online(at + 10001, targets, null)
  await run()
  state.get = offline
  await run()
  assert.equal(seen.length, 0)
  state.get = at => online(at + 10000, targets, null)
  state.post = offline
  await run()
  assert.equal(rounds().length, 1)
  state.get = at => online(at - 10001)
  await run()
  assert.equal(calls.at(-1).method, 'GET')
  assert.equal(rounds().length, 1)
  assert.equal(rounds()[0].confirmed, null)
  state.get = online
  state.post = () => Response.json({ ok: true })
  await run()
  assert.equal(calls.at(-1).method, 'POST')
  assert.ok(rounds()[0].confirmed)
})

test('heartbeats carry the local clock and only the active pause code', async t => {
  const { state, run, calls } = fixture(t)
  state.get = at => online(at + 10001)
  await run()
  state.get = at => online(at, [])
  await run()
  state.get = online
  await run()
  await run()
  const beats = calls.filter(call => call.method === 'GET')
  assert.deepEqual(beats.map(call => call.headers['X-Probe-Time']), [0, 1, 2, 3].map(i => String(now + i * 30000)))
  assert.deepEqual(beats.map(call => call.headers['X-Probe-Issue']), [undefined, 'CLOCK', 'NO_TARGETS', undefined])
  for (const call of calls.filter(call => call.method === 'POST')) {
    assert.ok(!('X-Probe-Time' in call.headers) && !('X-Probe-Issue' in call.headers))
  }
})

test('repeated failures are reported without extra requests or error details and clear after recovery', async t => {
  for (const [phase, issue] of [['get', 'TRACKER'], ['post', 'UPLOAD'], ['read', 'NO_READINGS']]) {
    const { state, run, calls, rounds } = fixture(t)
    const healthy = state[phase]
    state[phase] = () => { throw new Error('private data') }
    await run()
    await run()
    state[phase] = healthy
    state.read = server => server.ip === 'a.test' ? 0 : null
    await run()
    await run()
    const beats = calls.filter(call => call.method === 'GET')
    assert.deepEqual(beats.map(call => call.headers['X-Probe-Issue']), [undefined, undefined, issue, undefined])
    assert.equal(calls.length, phase === 'post' ? 8 : 6)
    assert.ok(rounds().every(row => row.confirmed))
  }
})

test('a failed local write can be diagnosed on the next heartbeat without writing to disk', async t => {
  const { probe, state, run, calls } = fixture(t)
  await run()
  probe.db.exec('PRAGMA query_only=ON')
  await assert.rejects(run(), { code: 'ERR_SQLITE_ERROR' })
  state.at += 30000
  probe.db.exec('PRAGMA query_only=OFF')
  await run()
  await run()
  const beats = calls.filter(call => call.method === 'GET')
  assert.deepEqual(beats.map(call => call.headers['X-Probe-Issue']), [undefined, undefined, 'STORAGE', undefined])
})

test('stopping respects activation, revoked keys and retry delays', async t => {
  for (const status of [502, 403, 429]) {
    const { probe, run, state, calls } = fixture(t)
    if (status !== 502) await run()
    state.get = () => new Response(null, { status, headers: { 'Retry-After': '90' } })
    await run()
    const before = calls.length
    await probe.stop()
    assert.equal(calls.length, before)
    assert.equal(probe.db.isOpen, false)
  }
})

test('shutdown finishes one non-overlapping round and restart uses the last matching roster', async t => {
  const directory = mkdtempSync(path.join(tmpdir(), 'standby-test-'))
  const file = path.join(directory, 'standby.sqlite')
  const first = fixture(t, { file })
  const reading = Promise.withResolvers()
  const started = Promise.withResolvers()
  first.state.get = at => online(at, [targets[1]], null)
  first.state.read = () => {
    started.resolve()
    return reading.promise
  }
  const task = first.probe.tick()
  assert.equal(first.probe.tick(), task)
  await started.promise
  first.state.post = () => { throw new Error('offline') }
  const stop = first.probe.stop()
  reading.resolve(72)
  await stop
  assert.equal(first.calls.length, 2)
  assert.equal(first.calls[1].method, 'POST')
  assert.equal(first.calls[1].headers.Authorization, 'Bearer ' + key)
  assert.deepEqual(JSON.parse(first.calls[1].body), { stopped: true })
  const second = fixture(t, { file })
  second.state.get = offline
  second.state.at += 30000
  await second.run()
  assert.deepEqual(second.seen, [targets[1]])
  assert.deepEqual(second.rounds().map(row => row.readings), [[['b.test', 72]], [['b.test', 10]]])
  await second.probe.stop()
  const third = fixture(t, { file, servers: [targets[0]] })
  third.state.get = offline
  await third.run()
  assert.equal(third.seen.length, 0)
  await third.probe.stop()
  rmSync(directory, { recursive: true, force: true })
})
