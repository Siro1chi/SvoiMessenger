const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const WebSocket = require('ws');

const PORT = process.env.PORT || 3000;
const INVITE_PASS = process.env.INVITE_PASS || 'svoi2026';
const ADMIN_NICK = process.env.ADMIN_NICK || 'Siro1chi';
const ADMIN_PASS = process.env.ADMIN_PASS || 'admin2026';

const DATA_DIR = process.env.DATA_DIR || (fs.existsSync('/data') ? '/data' : __dirname);
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
const USERS_FILE = path.join(DATA_DIR, 'users.json');
const BUFFER_FILE = path.join(DATA_DIR, 'transit_buffer.json');
const MAX_QUEUE_PER_USER = 1000;

function loadJson(file, fallback) {
  if (!fs.existsSync(file)) return fallback;
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function saveJson(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8');
}

let bufferSaveTimer = null;
function scheduleBufferSave() {
  if (bufferSaveTimer) return;
  bufferSaveTimer = setTimeout(() => {
    bufferSaveTimer = null;
    fs.writeFile(BUFFER_FILE, JSON.stringify(transitQueue), 'utf8', () => {});
  }, 500);
}

function hashPassword(pass, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(pass, salt, 64).toString('hex');
  return { salt, hash };
}

let users = loadJson(USERS_FILE, {});
if (!users[ADMIN_NICK]) {
  const { salt, hash } = hashPassword(ADMIN_PASS);
  users[ADMIN_NICK] = { nick: ADMIN_NICK, status: 'approved', role: 'admin', salt, hash, createdAt: Date.now() };
  saveJson(USERS_FILE, users);
}

let transitQueue = loadJson(BUFFER_FILE, {});

function enqueueMessage(targetUser, packet) {
  if (!transitQueue[targetUser]) transitQueue[targetUser] = [];
  if (transitQueue[targetUser].length >= MAX_QUEUE_PER_USER) {
    transitQueue[targetUser].shift();
  }
  transitQueue[targetUser].push(packet);
  scheduleBufferSave();
}

function flushQueue(userId, ws) {
  const list = transitQueue[userId];
  if (!list || list.length === 0) return;
  ws.send(JSON.stringify({ type: 'batch', messages: list }));
}

const server = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  const urlPath = (req.url || '/').split('?')[0];

  if (urlPath === '/ping') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('pong');
    return;
  }

  if (urlPath === '/version.json') {
    const verFile = path.join(__dirname, 'version.json');
    const raw = fs.existsSync(verFile) ? fs.readFileSync(verFile, 'utf8') : '{"apkVersion":1,"webVersion":"1.0.0"}';
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.end(raw);
    return;
  }

  if (urlPath.startsWith('/ota/')) {
    const allowed = ['index.html', 'style.css', 'app.js', 'db.js'];
    const fname = path.basename(urlPath);
    const fpath = path.join(__dirname, 'public', fname);
    if (!allowed.includes(fname) || !fs.existsSync(fpath)) {
      res.writeHead(404); res.end('Not found'); return;
    }
    const types = { '.html': 'text/html', '.css': 'text/css', '.js': 'application/javascript' };
    res.writeHead(200, { 'Content-Type': (types[path.extname(fname)] || 'text/plain') + '; charset=utf-8', 'Cache-Control': 'no-cache' });
    fs.createReadStream(fpath).pipe(res);
    return;
  }

  const apkPath = path.join(__dirname, 'Shard.apk');

  if (urlPath === '/Shard.apk' || urlPath === '/download/Shard.apk') {
    if (!fs.existsSync(apkPath)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('APK файл пока не загружен на сервер');
      return;
    }
    const stat = fs.statSync(apkPath);
    res.writeHead(200, {
      'Content-Type': 'application/vnd.android.package-archive',
      'Content-Length': stat.size,
      'Content-Disposition': 'attachment; filename="Shard.apk"',
      'Cache-Control': 'no-cache'
    });
    fs.createReadStream(apkPath).pipe(res);
    return;
  }

  if (urlPath === '/download' || urlPath === '/app') {
    const exists = fs.existsSync(apkPath);
    const sizeMb = exists ? (fs.statSync(apkPath).size / (1024 * 1024)).toFixed(1) + ' МБ' : 'не загружен';
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!DOCTYPE html><html lang="ru"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Скачать Shard</title><style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#070b14;color:#f8fafc;font-family:system-ui,-apple-system,sans-serif;padding:20px}.card{background:#111827;border:1px solid #1e293b;border-radius:28px;padding:36px 28px;max-width:380px;width:100%;text-align:center;box-shadow:0 20px 50px rgba(0,0,0,0.6)}.logo{width:84px;height:84px;margin:0 auto 18px;border-radius:22px;background:linear-gradient(135deg,#0f172a,#1e3a8a);border:2px solid #38bdf8;display:flex;align-items:center;justify-content:center;font-size:42px;font-weight:800;color:#bae6fd;box-shadow:0 0 25px rgba(56,189,248,0.25)}h1{margin:0 0 8px;font-size:26px}p{color:#94a3b8;font-size:14px;line-height:1.5;margin:0 0 24px}.btn{display:block;background:linear-gradient(135deg,#38bdf8,#2563eb);color:#fff;text-decoration:none;font-weight:700;font-size:16px;padding:15px 24px;border-radius:16px;box-shadow:0 8px 20px rgba(37,99,235,0.4)}.meta{margin-top:14px;font-size:12px;color:#64748b}</style></head><body><div class="card"><div class="logo">S</div><h1>Shard</h1><p>Закрытый мессенджер для своих без следов на сервере</p>${exists ? `<a class="btn" href="/Shard.apk">Скачать для Android</a><div class="meta">Версия 1.0 • APK • ${sizeMb}</div>` : `<div class="meta">Сборка APK временно недоступна</div>`}</div></body></html>`);
    return;
  }

  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: true, service: 'Shard Relay' }));
});

const wss = new WebSocket.Server({ server, maxPayload: 15 * 1024 * 1024 });
const onlineUsers = new Map();

function getPublicUsers() {
  return Object.values(users)
    .filter(u => u.status === 'approved')
    .map(u => ({ nick: u.nick, role: u.role, online: onlineUsers.has(u.nick) }));
}

function getPendingUsers() {
  return Object.values(users)
    .filter(u => u.status !== 'approved')
    .map(u => ({ nick: u.nick, status: u.status, createdAt: u.createdAt }));
}

function broadcastDirectory() {
  const directory = getPublicUsers();
  const pending = getPendingUsers();
  for (const [nick, ws] of onlineUsers.entries()) {
    if (ws.readyState !== WebSocket.OPEN) continue;
    const isAdmin = users[nick]?.role === 'admin';
    ws.send(JSON.stringify({
      type: 'directory',
      users: directory,
      pending: isAdmin ? pending : undefined
    }));
  }
}

function notifyAdmins(payload) {
  for (const [nick, ws] of onlineUsers.entries()) {
    if (users[nick]?.role === 'admin' && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  }
}

wss.on('connection', (ws) => {
  let currentUser = null;

  ws.on('message', (raw) => {
    let data;
    try { data = JSON.parse(raw.toString()); } catch { return; }

    if (data.type === 'register_request') {
      const nick = String(data.nick || '').trim();
      const invite = String(data.invitePass || '');
      if (!nick || nick.length < 2 || nick.length > 24) {
        ws.send(JSON.stringify({ type: 'auth_error', reason: 'Ник от 2 до 24 символов' }));
        return;
      }
      if (invite !== INVITE_PASS) {
        ws.send(JSON.stringify({ type: 'auth_error', reason: 'Неверный первичный пароль приглашения' }));
        return;
      }
      if (users[nick]) {
        ws.send(JSON.stringify({
          type: 'reg_status',
          nick,
          status: users[nick].status
        }));
        return;
      }
      users[nick] = { nick, status: 'pending', role: 'user', createdAt: Date.now() };
      saveJson(USERS_FILE, users);
      ws.send(JSON.stringify({ type: 'reg_status', nick, status: 'pending' }));
      notifyAdmins({ type: 'new_request', user: { nick, status: 'pending', createdAt: users[nick].createdAt } });
      broadcastDirectory();
      return;
    }

    if (data.type === 'check_status') {
      const nick = String(data.nick || '').trim();
      const u = users[nick];
      ws.send(JSON.stringify({ type: 'reg_status', nick, status: u ? u.status : 'none' }));
      return;
    }

    if (data.type === 'set_password') {
      const nick = String(data.nick || '').trim();
      const pass = String(data.password || '');
      const u = users[nick];
      if (!u || u.status !== 'awaiting_password') {
        ws.send(JSON.stringify({ type: 'auth_error', reason: 'Заявка еще не одобрена или пароль уже задан' }));
        return;
      }
      if (pass.length < 4) {
        ws.send(JSON.stringify({ type: 'auth_error', reason: 'Пароль минимум 4 символа' }));
        return;
      }
      const { salt, hash } = hashPassword(pass);
      u.salt = salt;
      u.hash = hash;
      u.status = 'approved';
      saveJson(USERS_FILE, users);
      currentUser = nick;
      onlineUsers.set(nick, ws);
      ws.send(JSON.stringify({ type: 'auth_ok', nick, role: u.role }));
      broadcastDirectory();
      flushQueue(nick, ws);
      return;
    }

    if (data.type === 'login') {
      const nick = String(data.nick || '').trim();
      const pass = String(data.password || '');
      const u = users[nick];
      if (!u) {
        ws.send(JSON.stringify({ type: 'auth_error', reason: 'Пользователь не найден' }));
        return;
      }
      if (u.status !== 'approved') {
        ws.send(JSON.stringify({ type: 'reg_status', nick, status: u.status }));
        return;
      }
      const check = hashPassword(pass, u.salt).hash;
      if (check !== u.hash) {
        ws.send(JSON.stringify({ type: 'auth_error', reason: 'Неверный пароль' }));
        return;
      }
      currentUser = nick;
      onlineUsers.set(nick, ws);
      ws.send(JSON.stringify({ type: 'auth_ok', nick, role: u.role }));
      broadcastDirectory();
      flushQueue(nick, ws);
      return;
    }

    if (!currentUser) return;

    if (data.type === 'admin_action' && users[currentUser]?.role === 'admin') {
      const target = String(data.targetNick || '').trim();
      if (!users[target]) return;
      if (data.action === 'approve') {
        users[target].status = 'awaiting_password';
        saveJson(USERS_FILE, users);
      } else if (data.action === 'reject' || data.action === 'ban') {
        delete users[target];
        delete transitQueue[target];
        saveJson(USERS_FILE, users);
        scheduleBufferSave();
        const targetWs = onlineUsers.get(target);
        if (targetWs) {
          try { targetWs.send(JSON.stringify({ type: 'banned' })); } catch {}
          targetWs.close();
        }
      }
      broadcastDirectory();
      return;
    }

    if (data.type === 'msg') {
      const serverNow = Date.now();
      const packet = {
        id: data.id,
        from: currentUser,
        chatId: data.chatId,
        chatType: data.chatType || 'direct',
        groupName: data.groupName || null,
        members: data.members || null,
        kind: data.kind || 'text',
        text: data.text || '',
        media: data.media || null,
        stickerMeta: data.stickerMeta || null,
        ts: serverNow
      };

      ws.send(JSON.stringify({ type: 'sent_ack', id: packet.id, serverTs: serverNow }));

      const targets = Array.isArray(data.targets) ? data.targets : [];
      for (const target of targets) {
        if (target === currentUser || !users[target] || users[target].status !== 'approved') continue;
        const targetWs = onlineUsers.get(target);
        if (targetWs && targetWs.readyState === WebSocket.OPEN) {
          targetWs.send(JSON.stringify({ type: 'msg', message: packet }));
        } else {
          enqueueMessage(target, packet);
        }
      }
    }

    if (data.type === 'ack') {
      const ackIds = new Set(Array.isArray(data.ids) ? data.ids : [data.id]);
      if (transitQueue[currentUser]) {
        transitQueue[currentUser] = transitQueue[currentUser].filter(m => !ackIds.has(m.id));
        if (transitQueue[currentUser].length === 0) delete transitQueue[currentUser];
        scheduleBufferSave();
      }
    }

    if (data.type === 'read_receipt') {
      const targets = Array.isArray(data.targets) ? data.targets : (data.to ? [data.to] : []);
      const receipt = { type: 'read_receipt', from: currentUser, chatId: data.chatId, ids: data.ids || [] };
      for (const target of targets) {
        if (target === currentUser || !users[target]) continue;
        const targetWs = onlineUsers.get(target);
        if (targetWs && targetWs.readyState === WebSocket.OPEN) {
          targetWs.send(JSON.stringify(receipt));
        }
      }
    }

    if (data.type === 'delete_msg' || data.type === 'clear_chat') {
      const targets = Array.isArray(data.targets) ? data.targets : [];
      const ctrlPacket = {
        id: 'ctrl_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
        type: data.type,
        from: currentUser,
        chatId: data.chatId || null,
        chatType: data.chatType || 'direct',
        msgId: data.msgId || null,
        ts: Date.now()
      };
      for (const target of targets) {
        if (target === currentUser || !users[target] || users[target].status !== 'approved') continue;
        const targetWs = onlineUsers.get(target);
        if (targetWs && targetWs.readyState === WebSocket.OPEN) {
          targetWs.send(JSON.stringify({ type: 'msg', message: ctrlPacket }));
        } else {
          enqueueMessage(target, ctrlPacket);
        }
      }
    }
  });

  ws.on('close', () => {
    if (currentUser && onlineUsers.get(currentUser) === ws) {
      onlineUsers.delete(currentUser);
      broadcastDirectory();
    }
  });
});

function flushBufferSync() {
  if (bufferSaveTimer) {
    clearTimeout(bufferSaveTimer);
    bufferSaveTimer = null;
  }
  saveJson(BUFFER_FILE, transitQueue);
}
process.on('SIGINT', () => { flushBufferSync(); process.exit(0); });
process.on('SIGTERM', () => { flushBufferSync(); process.exit(0); });

server.listen(PORT, () => {
  console.log('SvoiMessenger Relay listening on port ' + PORT);
});
