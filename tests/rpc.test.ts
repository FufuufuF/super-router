import { test } from 'node:test'
import assert from 'node:assert/strict'
import { WebSocketServer } from 'ws'
import { RpcClient, RpcError } from '../packages/superagent/src/codex/rpc.ts'

test('RPC initializes, handles interleaved events and fails in-flight calls when disconnected', async (t) => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await new Promise<void>((resolve) => server.once('listening', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Expected TCP listener')
  const events: string[] = []
  let disconnected = false
  server.on('connection', (socket, request) => {
    assert.equal(request.headers.authorization, 'Bearer fixture')
    socket.on('message', (data) => {
      const frame = JSON.parse(data.toString()) as { id?: number; method: string }
      if (frame.method === 'initialize') socket.send(JSON.stringify({ id: frame.id, result: {} }))
      if (frame.method === 'read') {
        socket.send(JSON.stringify({ method: 'turn/started', params: { threadId: 't' } }))
        socket.send(JSON.stringify({ id: frame.id, result: { value: 'ok' } }))
      }
      if (frame.method === 'bad')
        socket.send(JSON.stringify({ id: frame.id, error: { code: -1, message: 'Bad request' } }))
      if (frame.method === 'send') socket.terminate()
    })
  })
  const client = await RpcClient.connect(
    `ws://127.0.0.1:${address.port}`,
    'fixture',
    200,
    (method) => events.push(method),
    () => {
      disconnected = true
    },
  )
  t.after(async () => {
    client.close()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })
  assert.deepEqual(await client.call('read', {}), { value: 'ok' })
  assert.deepEqual(events, ['turn/started'])
  await assert.rejects(client.call('bad', {}), RpcError)
  await assert.rejects(client.call('send', {}), /before acknowledgement/)
  assert.equal(disconnected, true)
})
