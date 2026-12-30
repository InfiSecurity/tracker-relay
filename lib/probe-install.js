const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const { createHash } = require('node:crypto')

const digest = value => createHash('sha256').update(value).digest('hex')
const source = path => readFileSync(join(__dirname, '..', path), 'utf8').replaceAll('\r\n', '\n')
const installerPath = '/sondas/instalar.sh'
let script

// The published installer contains the exact client source, with no account or deployment data.
function installer () {
  if (!script) {
    const files = ['scripts/standby.js', 'lib/java-status.js', 'scripts/relay-menu.js']
    script = [
      '#!/usr/bin/env bash',
      'set +x',
      'set -euo pipefail',
      'umask 077',
      'export PATH=/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C',
      'work=$(mktemp -d /tmp/mccollab-probe.XXXXXXXX)',
      'trap \'rm -rf -- "$work"\' EXIT',
      'cd "$work"',
      'mkdir scripts lib',
      ...files.map(file => `cat > "${file}" <<'MCC_PROBE_SOURCE'\n${source(file)}\nMCC_PROBE_SOURCE\n`),
      source('scripts/install-standby.sh')
    ].join('\n')
  }
  return script
}

function command () {
  const sha = digest(installer())
  return `(
  set -eu
  f=$(mktemp)
  trap 'rm -f -- "$f"' EXIT
  url=https://tracker.mccollab.org${installerPath}
  sha=${sha}
  curl -qfsS --proto '=https' --max-time 60 "$url" -o "$f" &&
  printf '%s  %s\\n' "$sha" "$f" | sha256sum -c - &&
  bash "$f"
)`
}

module.exports = { digest, installer, installerPath, command }
