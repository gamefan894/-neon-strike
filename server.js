#!/usr/bin/env node
/*
 * NEON STRIKE LAN server
 * - Serves the game files over HTTP
 * - GET /lan/info returns active rooms
 * - WebSocket /lan relays host <-> guest messages
 * No npm dependencies. Requires Node 18+.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');

const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '0.0.0.0';
const rooms = new Map();
const clients = new Set();
let currentLanUrls = [];
const LAN_ADDRESS_FILE = path.join(__dirname, 'lan-address.txt');

/* 自动检测本机 Wi-Fi/热点 IPv4 地址：变化时刷新日志、写入 lan-address.txt，并通过 /lan/info 提供给游戏页面 */
function listLanIPv4() {
  const addrs = [];
  try {
    const nets = os.networkInterfaces();
    for (const name of Object.keys(nets)) {
      for (const n of nets[name] || []) {
        if (n && n.family === 'IPv4' && !n.internal && n.address && !n.address.startsWith('169.254.')) {
          addrs.push(n.address);
        }
      }
    }
  } catch (e) { /* 忽略 */ }
  // 优先 192.168.*，其余按字典序，保证列表顺序稳定
  addrs.sort((a, b) => {
    const pa = a.startsWith('192.168.') ? 0 : 1;
    const pb = b.startsWith('192.168.') ? 0 : 1;
    return pa - pb || a.localeCompare(b);
  });
  return [...new Set(addrs)];
}

function refreshLanAddresses(announce) {
  const addrs = listLanIPv4();
  const urls = addrs.map(a => 'http://' + a + ':' + PORT + '/');
  const key = urls.join('|');
  if (key === currentLanUrls.join('|')) return;
  currentLanUrls = urls;
  try {
    fs.writeFileSync(LAN_ADDRESS_FILE, (urls.length ? urls.join('\n') : '(no LAN IPv4)') + '\n');
  } catch (e) { /* 忽略写文件失败 */ }
  if (announce) {
    if (urls.length) console.log('[lan] address updated: ' + urls.join('  '));
    else console.log('[lan] no LAN IPv4 address currently');
  }
}
refreshLanAddresses(false);
setInterval(() => { try { refreshLanAddresses(true); } catch (e) {} }, 4000);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.svg': 'image/svg+xml'
};

function sendJson(res, obj, status = 200) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*'
  });
  res.end(body);
}

function roomInfo() {
  return Array.from(rooms.values()).map(room => ({
    code: room.code,
    host: room.host.name,
    players: 1 + room.clients.size,
    maxPlayers: 4,
    map: room.map || 'training',
    mode: room.mode || 'standard',
    playMode: room.playMode || 'survival'
  }));
}

function makeRoomCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code;
  do {
    code = '';
    for (let i = 0; i < 4; i++) code += alphabet[Math.floor(Math.random() * alphabet.length)];
  } while (rooms.has(code));
  return code;
}

function listPlayers(room) {
  const list = [{ id: room.host.id, name: room.host.name, role: 'host' }];
  for (const c of room.clients.values()) list.push({ id: c.id, name: c.name, role: 'guest' });
  return list;
}

function staticFile(req, res) {
  try {
    const url = new URL(req.url, 'http://localhost');
    let rel = decodeURIComponent(url.pathname);
    if (rel === '/') rel = '/index.html';
    const target = path.resolve(ROOT, '.' + rel);
    if (target !== ROOT && !target.startsWith(ROOT + path.sep)) {
      res.writeHead(403); res.end('Forbidden'); return;
    }
    fs.stat(target, (err, st) => {
      if (err || !st.isFile()) { res.writeHead(404); res.end('Not found'); return; }
      const ext = path.extname(target).toLowerCase();
      res.writeHead(200, {
        'Content-Type': MIME[ext] || 'application/octet-stream',
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': '*'
      });
      fs.createReadStream(target).pipe(res);
    });
  } catch (e) {
    res.writeHead(400); res.end('Bad request');
  }
}

const server = http.createServer((req, res) => {
  if (req.url && req.url.startsWith('/lan/info')) {
    sendJson(res, { game: 'neon-strike', version: 1, rooms: roomInfo(), urls: currentLanUrls });
    return;
  }
  staticFile(req, res);
});

/* ---------------- minimal WebSocket server ---------------- */
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
let nextClientId = 1;

function frame(conn, opcode, payload) {
  if (!conn || conn.closed || conn.socket.destroyed) return;
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeUInt32BE(Math.floor(len / 4294967296), 2);
    header.writeUInt32BE(len >>> 0, 6);
  }
  try { conn.socket.write(Buffer.concat([header, payload])); } catch (e) { /* ignore */ }
}
function send(conn, obj) {
  if (!conn) return;
  frame(conn, 0x1, Buffer.from(JSON.stringify(obj)));
}
function broadcast(room, obj, except = null) {
  if (!room) return;
  if (room.host && room.host !== except) send(room.host, obj);
  for (const c of room.clients.values()) if (c !== except) send(c, obj);
}
function decodeFrames(conn) {
  while (conn.buffer.length >= 2) {
    const b = conn.buffer;
    const fin = (b[0] & 0x80) !== 0;
    const opcode = b[0] & 0x0f;
    const masked = (b[1] & 0x80) !== 0;
    let len = b[1] & 0x7f;
    let off = 2;
    if (len === 126) {
      if (b.length < 4) return;
      len = b.readUInt16BE(2);
      off = 4;
    } else if (len === 127) {
      if (b.length < 10) return;
      const hi = b.readUInt32BE(2);
      const lo = b.readUInt32BE(6);
      len = hi * 4294967296 + lo;
      off = 10;
    }
    if (len > 4 * 1024 * 1024) { try { conn.socket.destroy(); } catch (e) {} return; }
    let mask = null;
    if (masked) {
      if (b.length < off + 4) return;
      mask = b.slice(off, off + 4);
      off += 4;
    }
    if (b.length < off + len) return;
    const payload = Buffer.from(b.slice(off, off + len));
    if (masked) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
    conn.buffer = b.slice(off + len);

    if (opcode === 0x8) { closeConn(conn); return; }
    if (opcode === 0x9) { frame(conn, 0xA, payload); continue; }
    if (opcode === 0xA) continue;
    if (opcode === 0x1 || opcode === 0x0) {
      if (!fin) {
        conn.fragments = (conn.fragments || []).concat(payload);
        continue;
      }
      let full = payload;
      if (conn.fragments && conn.fragments.length) {
        full = Buffer.concat(conn.fragments.concat(payload));
        conn.fragments = [];
      }
      handleMessage(conn, full.toString('utf8'));
    }
  }
}
function closeConn(conn) {
  if (conn.closed) return;
  conn.closed = true;
  clients.delete(conn);
  leaveRoom(conn);
  try { conn.socket.end(); } catch (e) {}
}
function leaveRoom(conn) {
  const room = conn.room;
  if (!room) return;
  conn.room = null;
  if (conn.role === 'host') {
    send(room.host, { type: 'roomClosed' });
    for (const c of room.clients.values()) send(c, { type: 'hostLeft' });
    rooms.delete(room.code);
  } else {
    room.clients.delete(conn.id);
    broadcast(room, { type: 'roomInfo', room: room.code, players: listPlayers(room) });
  }
}
function handleMessage(conn, text) {
  let msg;
  try { msg = JSON.parse(text); } catch (e) { return; }
  if (!msg || typeof msg.type !== 'string') return;

  if (msg.type === 'create') {
    if (conn.room) return;
    const code = makeRoomCode();
    conn.role = 'host';
    conn.name = String(msg.name || '主机').slice(0, 16);
    const room = {
      code,
      host: conn,
      clients: new Map(),
      map: msg.map || 'training',
      mode: msg.mode || 'standard',
      playMode: msg.playMode || 'survival'
    };
    conn.room = room;
    rooms.set(code, room);
    send(conn, { type: 'roomCreated', room: code, you: conn.id, players: listPlayers(room), map: room.map, mode: room.mode, playMode: room.playMode });
    return;
  }
  if (msg.type === 'join') {
    if (conn.room) return;
    const room = rooms.get(String(msg.room || '').toUpperCase());
    if (!room) { send(conn, { type: 'error', message: '房间不存在' }); return; }
    if (room.clients.size >= 3) { send(conn, { type: 'error', message: '房间已满' }); return; }
    conn.role = 'guest';
    conn.name = String(msg.name || '玩家').slice(0, 16);
    conn.room = room;
    room.clients.set(conn.id, conn);
    send(conn, { type: 'joined', room: room.code, you: conn.id, players: listPlayers(room), map: room.map, mode: room.mode, playMode: room.playMode });
    broadcast(room, { type: 'roomInfo', room: room.code, players: listPlayers(room) });
    send(room.host, { type: 'guestJoined', id: conn.id, name: conn.name });
    return;
  }
  if (msg.type === 'start') {
    if (conn.role === 'host' && conn.room) {
      broadcast(conn.room, { ...msg, type: 'start' }, conn);
      conn.room.started = true;
    }
    return;
  }
  if (msg.type === 'ping') { send(conn, { type: 'pong', t: msg.t || 0 }); return; }
  if (msg.type === 'leave') { leaveRoom(conn); return; }

  // Relay game messages (state / snapshot / hit / gameOver / etc.)
  if (conn.room) {
    broadcast(conn.room, { ...msg, from: conn.id }, conn);
  }
}

server.on('upgrade', (req, socket) => {
  if (!req.url || !req.url.startsWith('/lan')) { socket.destroy(); return; }
  const key = req.headers['sec-websocket-key'];
  if (!key) { socket.destroy(); return; }
  const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n'
  );
  const conn = {
    id: nextClientId++,
    socket,
    buffer: Buffer.alloc(0),
    fragments: [],
    closed: false,
    room: null,
    role: null,
    name: 'Player'
  };
  clients.add(conn);
  socket.on('data', chunk => {
    conn.buffer = Buffer.concat([conn.buffer, chunk]);
    decodeFrames(conn);
  });
  // HTTP upgrade 后的 socket 可能处于 allowHalfOpen 状态：只收到 FIN 时不会触发 close，
  // 必须额外监听 end，否则强制退出/断网的客户端会留下僵尸房间。
  socket.on('end', () => closeConn(conn));
  socket.on('close', () => closeConn(conn));
  socket.on('error', () => closeConn(conn));
});

server.listen(PORT, HOST, () => {
  console.log('NEON STRIKE LAN server');
  console.log('Game:  http://127.0.0.1:' + PORT + '/');
  if (currentLanUrls.length) for (const u of currentLanUrls) console.log('LAN:   ' + u);
  else console.log('LAN:   (no LAN IPv4 found)');
  console.log('Info:  http://<this-phone-ip>:' + PORT + '/lan/info');
  console.log('Press Ctrl+C to stop.');
});
