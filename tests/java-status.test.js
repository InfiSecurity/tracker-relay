const test = require('node:test')
const assert = require('node:assert/strict')
const net = require('net')
const { javaStatus, varInt, readVarInt } = require('../lib/java-status')

const frame = value => {
  const text = Buffer.from(JSON.stringify(value))
  const payload = Buffer.concat([varInt(0), varInt(text.length), text])
  return Buffer.concat([varInt(payload.length), payload])
}
const fixture = async (handler, action) => {
  const sockets = new Set()
  const server = net.createServer(socket => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
    handler(socket)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try { await action(server.address().port) } finally {
    for (const socket of sockets) socket.destroy()
    await new Promise(resolve => server.close(resolve))
  }
}
const query = (port, timeout = 500) => new Promise(resolve => javaStatus('127.0.0.1', port, 47, timeout, (error, response, diagnostic) => resolve({ error, response, diagnostic })))

test('fragmented Minecraft response parses once with valid handshake', async () => {
  await fixture(socket => socket.once('data', data => {
    const length = readVarInt(data)
    const id = readVarInt(data, length.bytes)
    const protocol = readVarInt(data, length.bytes + id.bytes)
    assert.equal(protocol.value, 47)
    assert.deepEqual([...data.subarray(-2)], [1, 0])
    const packet = frame({ version: { protocol: 47, name: 'Test' }, players: { online: 222, max: 1000 } })
    socket.write(packet.subarray(0, 2))
    setTimeout(() => socket.write(packet.subarray(2, 8)), 5)
    setTimeout(() => socket.write(packet.subarray(8)), 10)
  }), async port => {
    const result = await query(port)
    assert.equal(result.error, null)
    assert.equal(result.response.players.online, 222)
    assert.equal(result.diagnostic.phase, 'response')
    assert.equal(result.diagnostic.address, '127.0.0.1')
  })
})

test('a refused proxy reached through DNS fails in the connection phase', async () => {
  const local = net.createServer()
  await new Promise(resolve => local.listen(0, '127.0.0.1', resolve))
  const port = local.address().port
  await new Promise(resolve => local.close(resolve))
  const error = await new Promise(resolve => javaStatus('localhost', port, 47, 2000, resolve))
  assert.equal(error.code, 'ECONNREFUSED')
  assert.equal(error.diagnostic.phase, 'connect')
})

test('TCP connects but status timeout has its own phase', async () => {
  await fixture(socket => socket.on('data', () => {}), async port => {
    const result = await query(port, 100)
    assert.equal(result.error.code, 'ETIMEDOUT')
    assert.equal(result.error.diagnostic.phase, 'status')
    assert.match(result.error.message, /Minecraft status/)
  })
})

test('early close returns one immediate failure, not a later timeout', async () => {
  await fixture(socket => socket.once('data', () => socket.end()), async port => {
    let count = 0
    await new Promise(resolve => javaStatus('127.0.0.1', port, 47, 200, error => {
      count++
      assert.equal(error.code, 'ESTATUSCLOSED')
      setTimeout(resolve, 20)
    }))
    assert.equal(count, 1)
  })
})

test('invalid Minecraft data is classified as a response error', async () => {
  await fixture(socket => socket.once('data', () => socket.write(frame({ players: { online: 'invalid' } }))), async port => {
    const result = await query(port)
    assert.equal(result.error.code, 'EBADSTATUS')
    assert.equal(result.error.diagnostic.phase, 'response')
  })
})
