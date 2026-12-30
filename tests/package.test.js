const test = require('node:test')
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const { spawnSync } = require('node:child_process')
const { installer, command, digest } = require('../lib/probe-install')

const source = file => readFileSync(join(__dirname, '..', file), 'utf8').replaceAll('\r\n', '\n')

test('the installer ships the client verbatim and the invitation checks the same bytes', () => {
  const script = installer()
  const files = [...script.matchAll(/cat > "([^"]+)" <<'MCC_PROBE_SOURCE'\n([\s\S]+?)\nMCC_PROBE_SOURCE\n/g)]
  assert.deepEqual(files.map(match => match[1]), ['scripts/standby.js', 'lib/java-status.js', 'scripts/relay-menu.js'])
  for (const [, file, body] of files) assert.equal(body, source(file))
  assert.ok(script.endsWith(source('scripts/install-standby.sh')))
  assert.ok(command().includes('sha=' + digest(script)))
})

test('the shell fragment refuses to run outside the installer', () => {
  const result = spawnSync('bash', ['--noprofile', '--norc', 'scripts/install-standby.sh'], {
    cwd: join(__dirname, '..'),
    env: { PATH: process.env.PATH },
    encoding: 'utf8',
    timeout: 2000
  })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /instalador completo/)
})
