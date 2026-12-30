const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { readFileSync } = require('node:fs')
const { PassThrough } = require('node:stream')
const { stripVTControlCharacters } = require('node:util')
const { Script } = require('node:vm')
const { menu } = require('../scripts/relay-menu')

const targets = Array.from({ length: 250 }, (_, i) => 'mc' + (i + 1) + '.example.org:25565 (PC)')
targets[1] = 'pe.example.org:19132 (PE)'
const frame = (ui, width = 80, height = 24) => ui.draw(width, height, false).join('\n')

function move (ui, ...keys) {
  for (const key of keys) assert.equal(ui.press(key), undefined, 'Unexpected submission on ' + key)
}

test('the private code stays masked and requires 32 hex characters and Enter', () => {
  const ui = menu({ code: true })
  const secret = 'ABCDEF0123456789'.repeat(2)
  for (const char of 'AB7-!*z') ui.press(char, char)
  assert.match(frame(ui), /3 de 32/)
  move(ui, 'backspace')
  assert.match(frame(ui), /2 de 32/)
  move(ui, 'enter')
  assert.match(frame(ui), /32 caracteres/)
  move(ui, 'clear')
  assert.match(frame(ui), /0 de 32/)
  for (const char of secret) {
    assert.equal(ui.press(char, char), undefined)
    assert.doesNotMatch(frame(ui), /ABC|abc/)
  }
  ui.press('b', 'b')
  assert.match(frame(ui, 38, 15), /●{32}/)
  assert.equal(ui.press('return'), secret.toLowerCase())
  assert.equal(menu({ code: true }).press('escape'), 'cancel')
})

test('a legacy invitation only offers a fixed list', () => {
  const ui = menu({ targets })
  assert.doesNotMatch(frame(ui), /Sincronización/)
  move(ui, 'up', 'space', 'down', 'enter')
  assert.match(frame(ui), /sesión de usuario/)
  move(ui, 'escape', 'down', 'right')
  assert.match(frame(ui), /Lista\s+Fija/)
  assert.match(frame(ui), /› Volver/)
  move(ui, 'enter')
  assert.match(frame(ui), /› Continuar/)
  move(ui, 'enter', 'down', 'escape', 'enter')
  assert.match(frame(ui), /› Volver/)
  move(ui, 'right', 'left', 'down')
  assert.match(frame(ui), /› Instalar e iniciar/)
  assert.equal(ui.press('enter'), 'fixed')
})

test('an invited relay starts fixed and can opt into public updates', () => {
  for (const accept of [false, true]) {
    const ui = menu({ targets, scope: 'public' })
    move(ui, 'down')
    assert.match(frame(ui), /› Sincronización.*No/)
    if (accept) move(ui, 'space')
    assert.match(frame(ui, 38, 15), /públicos/)
    move(ui, 'down', 'down', 'enter')
    assert.match(frame(ui, 38, 15), accept ? /solo públicos/ : /Fija/)
    move(ui, 'down')
    assert.equal(ui.press('enter'), accept ? 'public' : 'fixed')
  }
})

test('own probes default to sync and carry the selected mode through confirmation', () => {
  for (const [keys, expected] of [
    [[], 'auto'], [['space'], 'fixed'], [['enter'], 'fixed'],
    [['left', 'right'], 'auto'], [['space', 'space', 'left'], 'fixed']
  ]) {
    const ui = menu({ targets, scope: 'auto', renew: true, system: true })
    move(ui, 'down')
    assert.match(frame(ui), /› Sincronización.*Sí/)
    move(ui, ...keys, 'down', 'enter')
    assert.match(frame(ui), /sin privilegios/)
    move(ui, 'enter', 'down', 'return')
    assert.match(frame(ui), expected === 'auto' ? /Lista\s+Automática/ : /Lista\s+Fija/)
    move(ui, 'right')
    assert.match(frame(ui), /› Renovar y reiniciar/)
    assert.equal(ui.press('return'), expected)
  }
})

test('Escape leaves a subview first and cancellation never submits a mode', () => {
  for (const scope of ['fixed', 'auto', 'public']) {
    const ui = menu({ targets, scope })
    move(ui, 'right', 'escape')
    assert.match(frame(ui), /› Servidores/)
    move(ui, 'end', 'down', 'right')
    assert.match(frame(ui), /› Cancelar/)
    assert.equal(ui.press('enter'), 'cancel')
    assert.equal(menu({ targets, scope }).press('escape'), 'cancel')
  }
})

test('paging covers the entire roster and long addresses can be inspected both ways', () => {
  const long = 'a-very-long-hostname.example.org:25572 (PC)'
  const ui = menu({ targets: [long, ...targets.slice(1)] })
  const view = () => frame(ui, 38, 15)
  move(ui, 'enter')
  assert.match(view(), /Java\s+a-very-long-hostname.*…/)
  assert.match(view(), /Bedrock\s+pe.example.org:19132/)
  const first = view()
  move(ui, 'right', 'right')
  assert.match(view(), /example.org:25572/)
  move(ui, 'left', 'left', 'up')
  assert.equal(view(), first)
  const count = first.match(/Java|Bedrock/g).length
  move(ui, 'pagedown')
  assert.match(view(), new RegExp('mc' + (count + 1) + '\\.example\\.org'))
  assert.doesNotMatch(view(), /pe\.example\.org/)
  move(ui, 'pageup')
  assert.equal(view(), first)
  move(ui, 'end', 'down')
  assert.match(view(), /mc250\.example\.org:25565/)
  assert.match(frame(ui), /mc250\.example\.org:25565/)
  move(ui, 'home')
  assert.equal(view(), first)
  move(ui, 'end', 'right', 'escape', 'enter')
  assert.equal(view(), first)
})

test('details scroll independently of the server count and strip terminal control characters', () => {
  const app = '/home/' + 'user/'.repeat(20) + '\x1b[31mrelay'
  const ui = menu({ targets: targets.slice(0, 1), app, state: app + '/archive' })
  move(ui, 'down', 'enter')
  const first = frame(ui, 38, 15)
  assert.match(first, /HTTPS/)
  assert.doesNotMatch(first, /archive/)
  move(ui, 'end')
  const last = frame(ui, 38, 15)
  assert.ok(!last.includes('\x1b'))
  assert.ok(last.replaceAll('\n', '').includes('/archive'))
  move(ui, 'home')
  assert.equal(frame(ui, 38, 15), first)
})

test('every screen fits the terminal at the minimum size and across layout breakpoints', () => {
  for (const [width, height] of [[38, 15], [53, 19], [54, 20], [80, 24]]) {
    const ui = menu({ targets, scope: 'auto' })
    const code = menu({ code: true })
    function check (screen) {
      const lines = screen.draw(width, height, false)
      assert.deepEqual(screen.draw(width, height, true).map(stripVTControlCharacters), lines)
      assert.deepEqual(screen.draw(width, height, 256).map(stripVTControlCharacters), lines)
      assert.ok(lines.length <= height, 'Too many rows at ' + width + '×' + height + '\n' + lines.join('\n'))
      for (const line of lines) assert.ok(line.length <= width - 4, 'Too wide at ' + width + ': ' + line)
    }
    check(code)
    move(code, 'enter')
    check(code)
    check(ui)
    for (const key of ['enter', 'escape', 'down', 'space', 'down', 'enter', 'escape', 'down', 'enter', 'escape', 'end']) {
      move(ui, key)
      check(ui)
    }
  }
})

test('an undersized terminal blocks submission, allows cancellation and recovers on resize', () => {
  for (const [width, height] of [[37, 15], [38, 14]]) {
    const ui = menu({ targets })
    move(ui, 'end', 'up', 'enter', 'right')
    assert.match(frame(ui, width, height), /38 × 15/)
    move(ui, 'enter')
    assert.match(frame(ui, 38, 15), /› Instalar e iniciar/)
    assert.equal(ui.press('enter'), 'fixed')
    const nested = menu({ targets })
    move(nested, 'enter')
    assert.match(frame(nested, width, height), /Cancelar/)
    assert.equal(nested.press('escape'), 'cancel')
  }
})

test('pasting cannot approve a review or submit a code, and every exit restores the terminal', () => {
  const script = new Script(readFileSync(require.resolve('../scripts/relay-menu'), 'utf8'))
  const secret = 'AC30'.repeat(8)
  const approve = '\x1b[B\x1b[B\r\x1b[C\r'
  for (const [action, pasted, typed, expected] of [
    ['code', secret + '\r', '\r', secret.toLowerCase()],
    ['review', approve, '\x03', ''],
    ['review', '', approve, 'fixed']
  ]) {
    const process = new EventEmitter()
    const stdin = new PassThrough()
    const stderr = new EventEmitter()
    const modes = []
    let display = ''
    let result = ''
    stdin.isTTY = stderr.isTTY = true
    stdin.setRawMode = mode => modes.push(mode)
    stderr.write = chunk => { display += chunk }
    const stdout = { write: chunk => { result += chunk } }
    Object.assign(process, { env: { TERM: 'xterm' }, argv: ['node', 'menu', action], stdin, stderr, stdout, getuid: () => 1000 })
    const load = name => name === 'node:fs' ? { existsSync: () => false, readFileSync: () => targets[0] } : require(name)
    load.main = {}
    script.runInNewContext({ module: load.main, require: load, process })
    stdin.write('\x1b[200~' + pasted + '\x1b[201~')
    assert.equal(result, '')
    assert.deepEqual(modes, [true])
    stdin.write(typed)
    assert.equal(result, expected)
    assert.equal(process.exitCode, expected ? undefined : 2)
    assert.deepEqual(modes, [true, false])
    assert.ok(display.includes('\x1b[?25h'))
    assert.ok(!display.toLowerCase().includes(secret.toLowerCase()))
  }
})
