const test = require('node:test')
const assert = require('node:assert/strict')
const { Script } = require('node:vm')
const { spawnSync } = require('node:child_process')
const { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { installer } = require('../lib/probe-install')
const { publicIP } = require('../scripts/standby')

const script = installer()
const configure = new Script(script.match(/<<'NODE'\n([\s\S]+?)\nNODE\n/)[1])
const id = 'a'.repeat(32)
const credential = 'b'.repeat(64)
const servers = [{ ip: 'play.example.org', type: 'PC' }, { ip: '1.1.1.1', type: 'PC', port: 25572 }]

// Run only the JSON handler in memory, without invoking Bash, curl, systemd or the probe.
function setup (input, { system = false, previous, preview = { id, servers }, action = 'claim' } = {}) {
  const app = system ? '/opt/probe' : '/home/user/probe'
  const config = system ? '/etc/probe' : app
  const files = new Map([['enrollment.json', JSON.stringify(input)], ['preview.json', JSON.stringify(preview)]])
  const modes = new Map()
  const messages = []
  const uid = system ? 0 : 1000
  if (previous) files.set(config + '/probe-id', previous + '\n')
  const fs = {
    constants: { COPYFILE_EXCL: 1 },
    existsSync: () => true,
    lstatSync (file) {
      if (file.endsWith('probe-id') && !previous) return
      return { isDirectory: () => true, isFile: () => true, uid, mode: 0o600, size: 33 }
    },
    readFileSync: path => files.get(path),
    writeFileSync (path, data, { mode }) { files.set(path, data); modes.set(path, mode) },
    copyFileSync (source, dest) { files.set(dest, source) },
    chmodSync (path, mode) { modes.set(path, mode) },
    renameSync (from, to) { files.set(to, files.get(from)); modes.set(to, modes.get(from)) },
    rmSync (path) { files.delete(path) }
  }
  const modules = {
    'node:fs': fs,
    'node:path': require('node:path').posix,
    'node:net': require('node:net'),
    'node:crypto': require('node:crypto'),
    './scripts/standby.js': { publicIP }
  }
  const process = { argv: ['node', '-', app, config, '/unit', action], getuid: () => uid, execPath: '/node' }
  configure.runInNewContext({
    require: key => modules[key],
    process,
    console: { error: message => messages.push(message) }
  })
  assert.ok(messages.every(line => !line.includes(credential)))
  return { files, modes, app, config, failed: process.exitCode === 1 }
}

test('standby preview shows all allowed destinations with no writes to the app', () => {
  const { files, modes, failed } = setup(undefined, { action: 'preview' })
  assert.equal(failed, false)
  assert.deepEqual([...modes.keys()], ['targets', 'claim-header'])
  assert.equal(files.get('claim-header'), 'X-Probe-Id: ' + id + '\n')
  assert.equal(files.get('targets'), '1.1.1.1:25572 (PC)\nplay.example.org:25565 (PC)\n')
  const confirmation = script.indexOf('Escribe SI para instalar')
  assert.ok(script.indexOf('post preview.json') < confirmation && confirmation < script.indexOf('post enrollment.json'))
})

test('standby can drop targets at claim but cannot change them or switch identities', () => {
  const claim = { id, servers, credential }
  const smaller = setup({ ...claim, servers: [servers[0]] })
  assert.equal(smaller.failed, false)
  const changes = [
    { id: 'd'.repeat(32) }, { servers: [{ ...servers[0], port: 80 }] },
    { servers: [{ ...servers[0], type: 'PE' }] }, { servers: [...servers, { ip: 'another.example.org', type: 'PC' }] }
  ]
  for (const change of changes) {
    const { failed, modes } = setup({ ...claim, ...change })
    assert.equal(failed, true)
    assert.equal(modes.size, 0)
  }
})

test('standby stores only the expected files and keeps the credential private', () => {
  for (const options of [{}, { previous: id }, { system: true }, { system: true, previous: id }]) {
    const { files, modes, app, config, failed } = setup({ id, credential, servers }, options)
    assert.equal(failed, false)
    assert.equal(files.get(config + '/probe-id'), id + '\n')
    assert.equal(files.get(config + '/probe.env'), 'TRACKER_PROBE_KEY=' + credential + '\n')
    assert.equal(modes.get(config + '/probe.env'), 0o600)
    assert.deepEqual(JSON.parse(files.get(app + '/servers.json')), servers)
    const writeUnit = !options.system || !options.previous
    assert.equal(files.has('/unit'), writeUnit)
    if (writeUnit) assert.equal(modes.get('/unit'), options.system ? 0o644 : 0o600)
    assert.equal(modes.get(app + '/node'), options.system ? 0o755 : 0o700)
    assert.equal(modes.get(app + '/scripts/standby.js'), options.system ? 0o644 : 0o600)
    if (options.system && !options.previous) {
      assert.equal(modes.get(app + '/lib'), 0o755)
      assert.equal(modes.get(app + '/scripts'), 0o755)
    }
    assert.deepEqual([...files.keys()].filter(file => file.includes('sqlite')), [])
  }
})

test('a system install previews the roster before writing anything permanent', () => {
  const { failed, modes } = setup(undefined, { system: true, action: 'preview' })
  assert.equal(failed, false)
  assert.deepEqual([...modes.keys()], ['targets', 'claim-header'])
  assert.match(script, /^DynamicUser=yes$/m)
  assert.match(script, /^User=mccollab-standby$/m)
  assert.match(script, /^StateDirectory=mccollab-standby\nStateDirectoryMode=0700$/m)
  assert.match(script, /^LoadCredential=probe.env:\/etc\/mccollab-standby\/probe.env$/m)
  assert.ok(script.indexOf('install -d -m 0755') > script.indexOf('Escribe SI para instalar'))
})

test('standby rejects mismatched identities without writing files', () => {
  for (const options of [{ system: true, previous: 'c'.repeat(32) }, { previous: 'c'.repeat(32) }]) {
    const { failed, modes } = setup({ id, credential, servers }, options)
    assert.equal(failed, true)
    assert.equal(modes.size, 0)
  }
})

test('standby rejects malformed claims, private addresses and extra configuration', () => {
  const invalid = [
    { id: 'bad' }, { credential: credential + '\nUNSAFE=1' }, { command: 'unexpected' },
    { servers: [] }, { servers: [servers[0], servers[0]] },
    ...[{ ip: 'localhost' }, { ip: '10.0.0.5' }, { ip: '::1' }, { ip: 'http://example.org' },
      { type: 'other' }, { port: 0 }, { port: 65536 }, { port: '80' }, { token: 'unexpected' }]
      .map(change => ({ servers: [{ ...servers[0], ...change }] }))
  ]
  for (const change of invalid) {
    const { failed, modes } = setup({ id, credential, servers, ...change })
    assert.equal(failed, true)
    assert.equal(modes.size, 0)
  }
})

for (const mode of ['user', 'system']) {
  test(mode + ' service permissions allow SQLite WAL queues but deny writes to the app', t => checkPermissions(t, mode))
}

function checkPermissions (t, mode) {
  const root = mkdtempSync(join(tmpdir(), 'standby sandbox-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const app = join(root, 'app')
  const data = join(mode === 'system' ? root : app, 'data')
  const credentials = mode === 'system' ? join(root, 'credentials') : app
  for (const dir of [app, join(app, 'scripts'), join(app, 'lib'), data, credentials]) mkdirSync(dir, { recursive: true })
  for (const file of ['scripts/standby.js', 'lib/java-status.js']) {
    copyFileSync(join(__dirname, '..', file), join(app, file))
  }
  writeFileSync(join(credentials, 'probe.env'), 'TRACKER_PROBE_KEY=' + credential + '\n')
  writeFileSync(join(app, 'servers.json'), JSON.stringify(servers))
  const command = mode === 'system' ? /^ExecStart=(\/opt\/.+)$/m : /^ExecStart=(%h\/.+)$/m
  const options = script.match(command)[1].split(' ').slice(1, -1).map(option => option
    .replace('%h/.local/share/mccollab-standby', app)
    .replace('/opt/mccollab-standby', app)
    .replace('/var/lib/mccollab-standby', data)
    .replace(/\$\{CREDENTIALS_DIRECTORY\}/u, credentials))
  const check = `
    const { DatabaseSync } = require('node:sqlite')
    const { mkdirSync } = require('node:fs')
    const { join } = require('node:path')
    const { settings, Standby } = require('./scripts/standby.js')
    const config = settings(process.env)
    const assert = require('node:assert/strict')
    assert.equal(process.permission.has('child'), false)
    assert.equal(process.permission.has('worker'), false)
    assert.equal(process.permission.has('addons'), false)
    assert.equal(process.permission.has('fs.write', join(process.cwd(), 'probe.env')), false)
    assert.equal(process.permission.has('fs.read', join(process.cwd(), '..', 'other')), false)
    mkdirSync(config.directory, { recursive: true })
    const open = () => new Standby({
      ...config, servers: require('./servers.json'), db: new DatabaseSync(join(config.directory, 'standby.sqlite'))
    })
    const probe = open()
    probe.servers = probe.local
    probe.record(1, [42, null])
    probe.db.close()
    const resumed = open()
    assert.equal(resumed.count.get().n, 1)
    const row = resumed.pending.get()
    assert.ok(row.ips)
    assert.deepEqual(resumed.decode(row), { at: 1, readings: [['play.example.org', 42]] })
    resumed.db.close()
  `
  const result = spawnSync(process.execPath, [...options, '-e', check], {
    cwd: app,
    encoding: 'utf8',
    env: { PROBE_DATA_DIR: data }
  })
  assert.equal(result.status, 0, result.stderr)
}
