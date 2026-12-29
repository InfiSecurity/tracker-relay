const { mkdirSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
const { installer, digest } = require('../lib/probe-install')

const dist = join(__dirname, '..', 'dist')
const script = installer()
const checksum = digest(script) + '  install.sh\n'

mkdirSync(dist, { recursive: true })
writeFileSync(join(dist, 'install.sh'), script)
writeFileSync(join(dist, 'SHA256SUMS'), checksum)
process.stdout.write(checksum)
