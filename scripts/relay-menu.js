const { readFileSync, existsSync } = require('node:fs')
const { emitKeypressEvents } = require('node:readline')

const clamp = (n, max) => Math.min(Math.max(0, n), max)
const clip = (text, width) => text.length > width ? text.slice(0, width - 1) + '…' : text
const clean = value => String(value).replace(/[\p{Cc}\p{Cf}]/gu, '')

function panel (width, color) {
  const style = (text, basic, extended = basic) => {
    if (!color) return text
    return '\x1b[' + (color === 256 ? extended : basic) + 'm' + text + '\x1b[0m'
  }
  const pair = (left, right) => left.padEnd(width - right.length) + right

  function option (label, value, active, enabled = false) {
    const row = pair((active ? ' › ' : '   ') + label, value + '  ')
    if (active) return style(row, '1;7', '1;38;5;231;48;5;24')
    if (enabled) return row.replace(value, style(value, '32', '38;5;79'))
    return row
  }

  function wrap (text) {
    const lines = []
    let line = ''
    for (const word of text.split(' ')) {
      if (line && line.length + word.length + 1 > width) {
        lines.push(line)
        line = ''
      }
      line += (line ? ' ' : '') + word
    }
    return [...lines, line]
  }

  return {
    width,
    pair,
    option,
    wrap,
    bold: text => style(text, '1'),
    accent: text => style(text, '1;36', '1;38;5;81'),
    dim: text => style(text, '0', '38;5;110'),
    rule: text => style(text, '90', '38;5;60'),
    warning: text => style(text, '1;33', '38;5;215')
  }
}

function menu ({ code, targets = [], scope = 'fixed', renew, system, state, app }) {
  const title = renew ? 'Renovar sonda' : 'Instalar sonda'
  const service = system ? 'Sistema' : 'Usuario'
  const invited = scope === 'public'
  const choices = ['servers']
  if (invited || scope === 'auto') choices.push('sync')
  choices.push('details', 'confirm', 'cancel')

  const servers = targets.map(line => ({
    address: line.split(' ')[0],
    edition: line.endsWith('(PE)') ? 'Bedrock' : 'Java'
  }))
  const longest = Math.max(0, ...servers.map(server => server.address.length))
  let screen = code ? 'code' : 'setup'
  let selected = 0
  let automatic = scope === 'auto'
  let confirm = false
  let secret = ''
  let error = ''
  let offset = 0
  let horizontal = 0
  let page = 1
  let narrow = false

  function inputCode (key, text) {
    error = ''
    if (key === 'enter') {
      if (secret.length === 32) return secret
      error = 'Pega el código completo de 32 caracteres.'
    } else if (key === 'backspace') secret = secret.slice(0, -1)
    else if (key === 'clear') secret = ''
    else if (/^[0-9a-f]$/i.test(text) && secret.length < 32) secret += text.toLowerCase()
  }

  function scroll (key) {
    if (key === 'enter') screen = 'setup'
    if (key === 'home') offset = 0
    if (key === 'end') offset = Infinity
    if (key === 'up' || key === 'down') offset += key === 'up' ? -1 : 1
    if (key === 'pageup' || key === 'pagedown') offset += key === 'pageup' ? -page : page
    if (key === 'left' || key === 'right') horizontal += key === 'left' ? -12 : 12
  }

  function choose (key) {
    const choice = choices[selected]
    if (key === 'up' || key === 'down') selected = clamp(selected + (key === 'up' ? -1 : 1), choices.length - 1)
    else if (key === 'home' || key === 'end') selected = key === 'home' ? 0 : choices.length - 1
    else if (choice === 'sync') {
      if (key === 'enter' || key === 'space') automatic = !automatic
      if (key === 'left' || key === 'right') automatic = key === 'right'
    } else if (key === 'enter' || key === 'right') {
      if (choice === 'cancel') return key === 'enter' ? 'cancel' : undefined
      screen = choice
      confirm = false
      offset = horizontal = 0
    }
  }

  function press (key, text) {
    if (key === 'escape') {
      if (narrow || screen === 'setup' || screen === 'code') return 'cancel'
      screen = 'setup'
      return
    }
    if (narrow) return
    if (key === 'return') key = 'enter'
    if (screen === 'code') return inputCode(key, text)
    if (screen === 'setup') return choose(key)
    if (screen !== 'confirm') return scroll(key)
    if (key === 'left' || key === 'up') confirm = false
    if (key === 'right' || key === 'down') confirm = true
    if (key === 'enter') {
      if (confirm) return automatic ? scope : 'fixed'
      screen = 'setup'
    }
  }

  function activation ({ bold, accent, dim, warning, wrap, width }) {
    const dots = '●'.repeat(secret.length) + '·'.repeat(32 - secret.length)
    return [
      bold(title), '', 'Pega el código de la sonda.', '',
      accent(width < 50 ? dots : dots.match(/.{4}/g).join('  ')), '',
      ...(error ? wrap(error).map(warning) : [dim(secret.length + ' de 32 caracteres')])
    ]
  }

  function settings ({ bold, dim, option, wrap, width }, roomy) {
    const gap = width < 50 ? ' · ' : '  ·  '
    const syncHint = invited
      ? 'Incluye automáticamente nuevos servidores públicos del tracker.'
      : 'Incluye automáticamente los nuevos servidores del tracker.'
    const items = {
      servers: ['Servidores', servers.length + '  ›', 'Consulta las direcciones y los puertos.'],
      details: ['Datos y permisos', '›', 'Qué se envía al tracker y dónde se guarda el historial.'],
      sync: automatic
        ? ['Sincronización', '[✓] Sí', syncHint]
        : ['Sincronización', '[ ] No', invited ? 'Actívala para incluir nuevos servidores públicos.' : 'La lista queda fija hasta que renueves la sonda.'],
      confirm: ['Continuar', '›', 'Revisa la configuración antes de confirmar.'],
      cancel: ['Cancelar', '', 'El código seguirá disponible hasta que caduque.']
    }
    const lines = [bold(title) + dim(gap + service + gap + '30 s'), '']
    for (const [index, id] of choices.entries()) {
      if (roomy && id === 'confirm') lines.push('')
      const [label, value] = items[id]
      lines.push(option(label, value, index === selected, id === 'sync' && automatic))
    }
    const [, , hint] = items[choices[selected]]
    return [...lines, '', ...wrap(hint)]
  }

  function visible (lines) {
    offset = clamp(offset, Math.max(0, lines.length - page))
    return lines.slice(offset, offset + page)
  }

  function roster ({ width, bold, pair, dim }) {
    const part = visible(servers)
    const range = (offset + 1) + '–' + (offset + part.length) + ' / ' + servers.length
    const lines = [bold(pair('Servidores', range)), '']
    const size = width - 9
    horizontal = clamp(horizontal, Math.max(0, longest - size))
    for (const { address, edition } of part) {
      const start = Math.min(horizontal, Math.max(0, address.length - size))
      lines.push(dim(edition.padEnd(9)) + clip(address.slice(start), size))
    }
    return lines
  }

  function details ({ width, bold, dim, wrap }, roomy) {
    const lines = wrap('Cada 30 s se envían recuentos, hora y estado por HTTPS. El historial se conserva en disco.')
    if (roomy) lines.push('')
    lines.push(...wrap(system ? 'El servicio arranca sin privilegios al iniciar Linux.' : 'El servicio se ejecuta en tu sesión de usuario.'))
    if (roomy) lines.push('')
    for (const line of ['Programa   ' + clean(app), 'Historial  ' + clean(state)]) {
      for (let i = 0; i < line.length; i += width) lines.push(dim(line.slice(i, i + width)))
    }
    return [bold('Datos y permisos'), '', ...visible(lines)]
  }

  function confirmation ({ bold, pair, wrap, option }, roomy) {
    const lines = [bold(renew ? 'Confirmar renovación' : 'Confirmar instalación'), '']
    const list = invited ? 'Automática · solo públicos' : 'Automática'
    lines.push(pair('Servidores', String(servers.length)), pair('Lista', automatic ? list : 'Fija'))
    if (roomy) lines.push(pair('Servicio', service + '  ·  cada 30 s'), '')
    lines.push(...wrap('El tracker y los servidores verán tu IP pública. No se abren puertos de entrada.'))
    if (roomy) lines.push('')
    lines.push(option('Volver', '', !confirm), option(renew ? 'Renovar y reiniciar' : 'Instalar e iniciar', '', confirm))
    return lines
  }

  const views = { code: activation, setup: settings, servers: roster, details, confirm: confirmation }

  function draw (columns, rows, color) {
    narrow = columns < 38 || rows < 15
    if (narrow) return ['Amplía la terminal a 38 × 15.', 'Esc  Cancelar']
    const width = Math.min(64, columns - 4)
    const ui = panel(width, color)
    const roomy = rows >= 20
    const step = screen === 'code' ? '01' : screen === 'confirm' ? '03' : '02'
    const rule = ui.rule('─'.repeat(width))
    const lines = [ui.accent(ui.pair('Tracker Relay', step + ' / 03')), rule]
    if (roomy) lines.push('')
    const keys = {
      code: 'Enter  Continuar    Esc  Cancelar',
      setup: choices[selected] === 'sync' ? '↑↓ Mover   Espacio Cambiar   Esc Salir' : '↑↓ Mover   Enter Elegir   Esc Salir',
      servers: width < 50 ? '↑↓ Lista  ←→ Dirección  Esc Volver' : '↑↓ Lista   RePág/AvPág   ←→ Dirección   Esc Volver',
      details: '↑↓ Desplazar    Esc Volver',
      confirm: '↑↓ Elegir   Enter Aceptar   Esc Volver'
    }
    const help = keys[screen]
    const footer = ['', rule, ui.dim(help.length > width ? help.replace(/ +/g, ' ') : help)]
    page = rows - lines.length - footer.length - 2
    lines.push(...views[screen](ui, roomy))
    if (roomy) while (lines.length < 16) lines.push('')
    return lines.concat(footer)
  }
  return { press, draw }
}

function run () {
  const input = process.stdin
  const output = process.stderr
  const [action, app, state, mode] = process.argv.slice(2)
  if (!input.isTTY || !output.isTTY || process.stdout.isTTY || !['code', 'review'].includes(action)) {
    throw new Error('Ejecuta el instalador completo desde una terminal interactiva.')
  }
  const code = action === 'code'
  const terminal = process.env.TERM !== 'dumb'
  const color = terminal && !Object.hasOwn(process.env, 'NO_COLOR')
  const palette = color && process.env.TERM?.includes('256color') ? 256 : color
  const ui = menu({
    code,
    app,
    state,
    scope: !code && existsSync('allow-auto') ? readFileSync('allow-auto', 'utf8') : 'fixed',
    renew: mode === 'renew',
    system: process.getuid() === 0,
    targets: code ? [] : readFileSync('targets', 'utf8').trimEnd().split('\n')
  })
  let done = false
  let paste = false
  let height = 0

  function rewind () {
    return height > 1 ? '\r\x1b[' + (height - 1) + 'A' : '\r'
  }

  function redraw () {
    if (done) return
    const cols = output.columns || 80
    const rows = output.rows || 24
    const lines = ui.draw(cols, rows, palette)
    if (terminal) {
      const pad = '  '
      const frame = lines.map(line => pad + line).join('\x1b[K\r\n')
      output.write(rewind() + frame + '\x1b[J')
      height = lines.length
    } else output.write('\n' + lines.join('\n') + '\n')
  }

  function restore () {
    if (done) return
    done = true
    input.setRawMode(false)
    input.pause()
    if (terminal) output.write(rewind() + '\x1b[J\x1b[?2004l\x1b[?25h')
  }
  function finish (result) {
    if (done) return
    restore()
    if (result === 'cancel') process.exitCode = 2
    else process.stdout.write(result)
  }
  process.once('exit', restore)
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, () => finish('cancel'))
  input.once('end', () => finish('cancel'))
  output.on('resize', redraw)
  emitKeypressEvents(input, { escapeCodeTimeout: 100 })
  input.setRawMode(true)
  if (terminal) output.write('\r\n\x1b[?25l\x1b[?2004h')
  input.on('keypress', (text, key) => {
    if (done || !key) return
    if (key.name === 'paste-start' || key.name === 'paste-end') {
      paste = key.name === 'paste-start'
      if (!paste) redraw()
      return
    }
    if (key.ctrl && ['c', 'd', 'z'].includes(key.name)) return finish('cancel')
    if (paste && (!code || !/^[0-9a-f]$/i.test(text))) return
    const name = key.ctrl && key.name === 'u' ? 'clear' : key.name
    const result = ui.press(name, text)
    if (result) finish(result)
    else if (!paste) redraw()
  })
  redraw()
}

if (require.main === module) run()
module.exports = { menu }
