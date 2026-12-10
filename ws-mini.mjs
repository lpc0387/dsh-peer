// Minimal RFC 6455 WebSocket framing, enough for the phone-hands protocol and its tests.
//
// The plugin has to run inside a proot rootfs on a phone, where an `npm install` is not
// available, so it carries its own framing instead of depending on `ws`.

import net from 'node:net'
import tls from 'node:tls'
import { createHash, randomBytes } from 'node:crypto'

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

export function acceptKey(key) {
  return createHash('sha1').update(key + GUID).digest('base64')
}

/** Build one unmasked frame (server to client). */
export function encodeFrame(text, opcode = 0x1) {
  const payload = Buffer.isBuffer(text) ? text : Buffer.from(String(text), 'utf8')
  const len = payload.length
  let header
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, len])
  } else if (len < 65536) {
    header = Buffer.alloc(4)
    header[0] = 0x80 | opcode
    header[1] = 126
    header.writeUInt16BE(len, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = 0x80 | opcode
    header[1] = 127
    header.writeBigUInt64BE(BigInt(len), 2)
  }
  return Buffer.concat([header, payload])
}

/** Build one masked frame (client to server), the direction a device uses. */
export function encodeMasked(text, opcode = 0x1) {
  const payload = Buffer.from(String(text), 'utf8')
  const mask = Buffer.from([0x12, 0x34, 0x56, 0x78])
  const len = payload.length
  let header
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, 0x80 | len])
  } else if (len < 65536) {
    header = Buffer.alloc(4)
    header[0] = 0x80 | opcode
    header[1] = 0x80 | 126
    header.writeUInt16BE(len, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = 0x80 | opcode
    header[1] = 0x80 | 127
    header.writeBigUInt64BE(BigInt(len), 2)
  }
  const masked = Buffer.alloc(len)
  for (let i = 0; i < len; i += 1) masked[i] = payload[i] ^ mask[i % 4]
  return Buffer.concat([header, mask, masked])
}

/**
 * Incremental frame parser. Feed it chunks, get whole messages back.
 * Returns { messages: string[], close?: true, pings: Buffer[] }.
 */
export function createParser({ expectMasked = true } = {}) {
  let buffer = Buffer.alloc(0)
  return function push(chunk) {
    buffer = Buffer.concat([buffer, chunk])
    const messages = []
    const pings = []
    let close = false
    for (;;) {
      if (buffer.length < 2) break
      const first = buffer[0]
      const second = buffer[1]
      const opcode = first & 0x0f
      const masked = (second & 0x80) !== 0
      let len = second & 0x7f
      let offset = 2
      if (len === 126) {
        if (buffer.length < 4) break
        len = buffer.readUInt16BE(2)
        offset = 4
      } else if (len === 127) {
        if (buffer.length < 10) break
        len = Number(buffer.readBigUInt64BE(2))
        offset = 10
      }
      if (masked) {
        if (buffer.length < offset + 4) break
      } else if (expectMasked) {
        // A browser or device must mask; refuse rather than guess.
        throw new Error('unmasked client frame')
      }
      const maskStart = offset
      if (masked) offset += 4
      if (buffer.length < offset + len) break
      const payload = buffer.subarray(offset, offset + len)
      const data = Buffer.from(payload)
      if (masked) {
        const mask = buffer.subarray(maskStart, maskStart + 4)
        for (let i = 0; i < data.length; i += 1) data[i] ^= mask[i % 4]
      }
      buffer = buffer.subarray(offset + len)
      if (opcode === 0x8) close = true
      else if (opcode === 0x9) pings.push(data)
      else if (opcode === 0x1 || opcode === 0x2) messages.push(data.toString('utf8'))
      else if (opcode === 0x0) messages.push(data.toString('utf8'))
    }
    return { messages, pings, close }
  }
}

/** Server side of one connection: handshake over an http server's upgrade event. */export function upgradeToWebSocket(req, socket) {
  const key = req.headers['sec-websocket-key']
  if (!key) {
    socket.end('HTTP/1.1 400 Bad Request\r\n\r\n')
    return null
  }
  socket.write([
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${acceptKey(key)}`,
    '\r\n',
  ].join('\r\n'))
  const listeners = { message: [], close: [] }
  let closed = false
  const fireClose = () => {
    if (closed) return
    closed = true
    for (const fn of listeners.close) fn()
  }
  const parse = createParser({ expectMasked: true })
  socket.on('data', (chunk) => {
    let out
    try { out = parse(chunk) } catch {
      socket.end()
      return
    }
    for (const ping of out.pings) socket.write(encodeFrame(ping, 0xa))
    for (const text of out.messages) for (const fn of listeners.message) fn(text)
    if (out.close) {
      socket.end()
      fireClose()
    }
  })
  // An upgraded socket that gets a FIN emits 'end' but not always 'close' until it is
  // destroyed, so a client that simply drops the connection must still be seen leaving.
  socket.on('end', fireClose)
  socket.on('close', fireClose)
  socket.on('error', fireClose)
  return {
    send(text) { if (!socket.destroyed) socket.write(encodeFrame(text)) },
    close() { if (!socket.destroyed) socket.end() },
    on(event, fn) { listeners[event]?.push(fn) },
  }
}

/** Client side: open one WebSocket (ws or wss), speak text frames, survive a FIN. */
export function wsConnect({ host = '127.0.0.1', port, path = '/', timeoutMs = 8000, secure = false } = {}) {
  return new Promise((resolve, reject) => {
    let socket
    const onConnect = () => {
      const key = randomBytes(16).toString('base64')
      socket.write([
        `GET ${path} HTTP/1.1`,
        `Host: ${host}:${port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,
        'Sec-WebSocket-Version: 13',
        '',
        '',
      ].join('\r\n'))
    }
    const listeners = { message: [], close: [] }
    const fire = (event, value) => { for (const fn of listeners[event] ?? []) fn(value) }
    const parse = createParser({ expectMasked: false })
    socket = secure
      ? tls.connect({ host, port, servername: host }, onConnect)
      : net.connect(port, host, onConnect)
    let header = ''
    let open = false
    socket.setTimeout(timeoutMs, () => { if (!open) socket.destroy(new Error('ws connect timeout')) })
    socket.on('data', (chunk) => {
      if (!open) {
        header += chunk.toString('latin1')
        const end = header.indexOf('\r\n\r\n')
        if (end === -1) return
        if (!header.startsWith('HTTP/1.1 101')) {
          socket.destroy(new Error(`ws handshake refused: ${header.split('\r\n')[0]}`))
          return
        }
        open = true
        socket.setTimeout(0)
        resolve({
          send: (text) => socket.write(encodeMasked(String(text))),
          close: () => socket.destroy(),
          on: (event, fn) => { (listeners[event] ??= []).push(fn) },
        })
        const rest = Buffer.from(header.slice(end + 4), 'latin1')
        if (rest.length) for (const text of parse(rest).messages) fire('message', text)
        return
      }
      try {
        for (const text of parse(chunk).messages) fire('message', text)
      } catch { /* torn frame */ }
    })
    socket.on('end', () => { if (open) fire('close') })
    socket.on('close', () => { if (open) fire('close') })
    socket.on('error', (error) => { if (!open) reject(error); else fire('close') })
  })
}
