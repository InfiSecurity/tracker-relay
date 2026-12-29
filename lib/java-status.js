const net = require('net')

function varInt (number) {
  const bytes = []
  let value = number >>> 0
  do {
    const byte = value & 127
    value >>>= 7
    bytes.push(value ? byte | 128 : byte)
  } while (value)
  return Buffer.from(bytes)
}

function readVarInt (buffer, offset = 0) {
  let value = 0
  for (let index = 0; index < 5; index++) {
    if (offset + index >= buffer.length) return null
    const byte = buffer[offset + index]
    value |= (byte & 127) << (index * 7)
    if (!(byte & 128)) return { value: value >>> 0, bytes: index + 1 }
  }
  throw new Error('Invalid packet length')
}

function javaStatus (host, port, protocol, timeout, callback, address = host) {
  const started = Date.now()
  let phase = net.isIP(address) ? 'connect' : 'dns'
  let completed = false
  let incoming = Buffer.alloc(0)
  // A probe may have already resolved and validated the address. Keep host for the handshake.
  const socket = net.createConnection({ host: address, port })
  socket.once('lookup', error => { if (!error) phase = 'connect' })
  const finish = (error, response) => {
    if (completed) return
    completed = true
    clearTimeout(timer)
    const diagnostic = { phase, target: host, port, protocol, address: socket.remoteAddress || null, elapsedMs: Date.now() - started }
    if (error) error.diagnostic = { ...diagnostic, code: error.code || null }
    socket.destroy()
    callback(error, response, diagnostic)
  }
  const timer = setTimeout(() => {
    const error = new Error(phase === 'dns' ? 'DNS timeout' : phase === 'connect' ? 'Connection timeout' : 'Minecraft status timeout')
    error.code = 'ETIMEDOUT'
    finish(error)
  }, Math.max(100, timeout))
  socket.setNoDelay(true)
  socket.once('connect', () => {
    phase = 'status'
    const name = Buffer.from(host, 'utf8')
    const portBytes = Buffer.alloc(2)
    portBytes.writeUInt16BE(port)
    const handshake = Buffer.concat([varInt(0), varInt(protocol), varInt(name.length), name, portBytes, varInt(1)])
    socket.write(Buffer.concat([varInt(handshake.length), handshake, Buffer.from([1, 0])]))
  })
  socket.on('data', data => {
    if (completed) return
    try {
      if (incoming.length + data.length > 2097152) throw new Error('Status response too large')
      incoming = Buffer.concat([incoming, data])
      const packetLength = readVarInt(incoming)
      if (!packetLength) return
      if (packetLength.value > 2097152) throw new Error('Status response too large')
      if (incoming.length < packetLength.bytes + packetLength.value) return
      phase = 'response'
      const packet = incoming.subarray(packetLength.bytes, packetLength.bytes + packetLength.value)
      const id = readVarInt(packet)
      if (!id || id.value !== 0) throw new Error('Unexpected status packet')
      const length = readVarInt(packet, id.bytes)
      if (!length || id.bytes + length.bytes + length.value > packet.length) throw new Error('Invalid status response')
      const response = JSON.parse(packet.subarray(id.bytes + length.bytes, id.bytes + length.bytes + length.value).toString('utf8'))
      if (!Number.isFinite(response.players?.online) || response.players.online < 0 || !Number.isFinite(response.version?.protocol)) throw new Error('Invalid Minecraft player or version data')
      finish(null, response)
    } catch (error) {
      error.code ||= 'EBADSTATUS'
      finish(error)
    }
  })
  socket.once('error', error => finish(error))
  socket.once('end', () => {
    const error = new Error('Connection closed before Minecraft status')
    error.code = 'ESTATUSCLOSED'
    finish(error)
  })
  socket.once('close', () => {
    if (!completed) {
      const error = new Error('Connection closed before Minecraft status')
      error.code = 'ESTATUSCLOSED'
      finish(error)
    }
  })
  return socket
}

module.exports = { javaStatus, varInt, readVarInt }
