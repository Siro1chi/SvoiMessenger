const $ = (id) => document.getElementById(id);
const CURRENT_APK_VERSION = 1;
const BUILTIN_WEB_VERSION = '1.0.5';

const state = {
  ws: null,
  connected: false,
  me: localStorage.getItem('svoi_nick') || '',
  pass: localStorage.getItem('svoi_pass') || '',
  role: localStorage.getItem('svoi_role') || 'user',
  serverUrl: localStorage.getItem('svoi_server') || 'wss://svoimessenger.onrender.com',
  users: [],
  pendingUsers: [],
  activeChatId: null,
  mediaRecorder: null,
  audioChunks: []
};

function uid() {
  return Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
}

function showScreen(id) {
  document.querySelectorAll('.screen').forEach(s => s.classList.remove('active'));
  $(id).classList.add('active');
}

function setConnStatus(online) {
  state.connected = online;
  const el = $('conn-status');
  el.textContent = online ? 'В сети' : 'Оффлайн (локальный режим)';
  el.className = 'conn-badge ' + (online ? 'online' : 'offline');
}

function sendWS(payload) {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    state.ws.send(JSON.stringify(payload));
    return true;
  }
  return false;
}

function connectWS(onOpenCallback) {
  const url = $('server-url').value.trim() || state.serverUrl;
  state.serverUrl = url;
  localStorage.setItem('svoi_server', url);

  if (state.ws) {
    try { state.ws.close(); } catch {}
  }

  try {
    state.ws = new WebSocket(url);
  } catch {
    $('auth-error').textContent = 'Некорректный адрес сервера';
    return;
  }

  $('auth-error').textContent = 'Подключение к серверу...';
  state.ws.onopen = () => {
    startKeepAlive();
    setConnStatus(true);
    $('auth-error').textContent = '';
    if (onOpenCallback) onOpenCallback();
    else if (state.me && state.pass) {
      sendWS({ type: 'login', nick: state.me, password: state.pass });
    }
  };

  state.ws.onerror = () => {
    $('auth-error').textContent = 'Ошибка соединения с сервером (возможно, сервер просыпается — подождите 15 сек)';
  };

  state.ws.onmessage = async (ev) => {
    let data;
    try { data = JSON.parse(ev.data); } catch { return; }
    await handleServerEvent(data);
  };

  state.ws.onclose = () => {
    setConnStatus(false);
    if (state.me && state.pass) {
      setTimeout(() => connectWS(), 3000);
    }
  };
}

async function handleServerEvent(data) {
  if (data.type === 'banned') {
    state.me = ''; state.pass = ''; state.role = 'user';
    localStorage.removeItem('svoi_nick'); localStorage.removeItem('svoi_pass'); localStorage.removeItem('svoi_role');
    $('nav-admin').classList.add('hidden');
    if (state.ws) state.ws.close();
    showScreen('auth-screen');
    $('auth-error').textContent = 'Ваш аккаунт был удалён администратором';
    return;
  }

  if (data.type === 'auth_error') {
    $('auth-error').textContent = data.reason || 'Ошибка авторизации';
    return;
  }

  if (data.type === 'reg_status') {
    $('form-login').classList.add('hidden');
    $('form-reg').classList.add('hidden');
    if (data.status === 'pending') {
      $('form-pending').classList.remove('hidden');
      $('form-setpass').classList.add('hidden');
    } else if (data.status === 'awaiting_password') {
      $('form-pending').classList.add('hidden');
      $('form-setpass').classList.remove('hidden');
    } else if (data.status === 'none') {
      $('auth-error').textContent = 'Заявка не найдена или отклонена';
    }
    return;
  }

  if (data.type === 'auth_ok') {
    state.me = data.nick;
    state.role = data.role || 'user';
    localStorage.setItem('svoi_nick', state.me);
    localStorage.setItem('svoi_role', state.role);
    $('me-nick').textContent = state.me;
    if (state.role === 'admin') $('nav-admin').classList.remove('hidden');
    if (window.SvoiNative && window.SvoiNative.startService) {
      try { window.SvoiNative.startService(); } catch {}
    }
    showScreen('main-screen');
    await renderChats();
    await flushOutbox();
    return;
  }

  if (data.type === 'directory') {
    state.users = data.users || [];
    if (data.pending) {
      state.pendingUsers = data.pending;
      const badge = $('admin-badge');
      const waiting = state.pendingUsers.filter(u => u.status === 'pending').length;
      badge.textContent = waiting;
      badge.classList.toggle('hidden', waiting === 0);
    }
    renderPeople();
    renderAdmin();
    updateChatHeader();
    return;
  }

  if (data.type === 'new_request') {
    if (navigator.vibrate) navigator.vibrate([120, 60, 120]);
    if (window.SvoiNative && window.SvoiNative.notify) {
      try { window.SvoiNative.notify('Shard — Новая заявка', 'Поступила заявка на регистрацию'); } catch {}
    }
    return;
  }

  if (data.type === 'sent_ack') {
    await LocalDB.remove('outbox', data.id);
    const msg = await LocalDB.get('messages', data.id);
    if (msg) {
      if (msg.status !== 'read') msg.status = 'sent';
      if (data.serverTs) { msg.ts = data.serverTs; msg.orderTs = data.serverTs; }
      await LocalDB.put('messages', msg);
      if (state.activeChatId === msg.chatId) await renderMessages(msg.chatId);
    }
    return;
  }

  if (data.type === 'read_receipt') {
    let updated = false;
    for (const id of (data.ids || [])) {
      const msg = await LocalDB.get('messages', id);
      if (msg && msg.from === state.me && msg.status !== 'read') {
        msg.status = 'read';
        await LocalDB.put('messages', msg);
        updated = true;
      }
    }
    if (updated && state.activeChatId) await renderMessages(state.activeChatId);
    return;
  }

  if (data.type === 'msg') {
    await receiveIncomingMessage(data.message);
    sendWS({ type: 'ack', ids: [data.message.id] });
    return;
  }

  if (data.type === 'batch') {
    const ids = [];
    for (const m of (data.messages || [])) {
      await receiveIncomingMessage(m);
      ids.push(m.id);
    }
    if (ids.length) sendWS({ type: 'ack', ids });
  }
}

async function flushOutbox() {
  const queue = await LocalDB.getAll('outbox');
  queue.sort((a, b) => a.ts - b.ts);
  for (const packet of queue) {
    if (!sendWS(packet)) break;
  }
}
// ANCHOR_APP_PART2
async function receiveIncomingMessage(m) {
  if (m.type === 'delete_msg' && m.msgId) {
    await LocalDB.remove('messages', m.msgId);
    if (state.activeChatId) await renderMessages(state.activeChatId);
    await renderChats();
    return;
  }
  if (m.type === 'clear_chat') {
    const targetChatId = m.chatType === 'group' ? m.chatId : [state.me, m.from].sort().join('__');
    await clearSingleChatLocal(targetChatId);
    return;
  }
  const exists = await LocalDB.get('messages', m.id);
  if (exists) return;

  const isGroup = m.chatType === 'group';
  const chatId = isGroup ? m.chatId : [state.me, m.from].sort().join('__');
  const chatTitle = isGroup ? (m.groupName || 'Группа') : m.from;
  const members = isGroup ? (m.members || [state.me, m.from]) : [state.me, m.from];

  let chat = await LocalDB.get('chats', chatId);
  if (!chat) {
    chat = { id: chatId, type: isGroup ? 'group' : 'direct', title: chatTitle, members, unread: 0, updatedAt: m.ts };
  }
  chat.lastText = m.kind === 'text' ? m.text : (m.kind === 'image' ? '📷 Фото' : (m.kind === 'voice' ? '🎤 Голосовое' : '💟 Стикер'));
  chat.updatedAt = m.ts;
  if (state.activeChatId !== chatId) chat.unread = (chat.unread || 0) + 1;
  await LocalDB.put('chats', chat);

  await LocalDB.put('messages', { ...m, chatId, orderTs: Date.now(), incoming: true });
  if (document.hidden || state.activeChatId !== chatId) {
    if (window.SvoiNative && window.SvoiNative.notify) {
      const notifTitle = isGroup ? `${chatTitle} (${m.from})` : m.from;
      try { window.SvoiNative.notify(notifTitle, chat.lastText); } catch {}
    }
  }
  await renderChats();
  if (state.activeChatId === chatId) {
    await renderMessages(chatId);
    if (!document.hidden) sendReadReceiptForChat(chatId);
  }
}

async function queueOutgoing(kind, text = '', media = null, stickerMeta = null) {
  if (!state.activeChatId) return;
  const chat = await LocalDB.get('chats', state.activeChatId);
  if (!chat) return;

  const id = uid();
  const ts = Date.now();
  const targets = chat.members.filter(u => u !== state.me);
  const msgObj = {
    id, from: state.me, chatId: chat.id, chatType: chat.type,
    groupName: chat.type === 'group' ? chat.title : null,
    members: chat.members, kind, text, media, stickerMeta, ts, orderTs: ts, status: 'pending'
  };

  await LocalDB.put('messages', msgObj);
  chat.lastText = kind === 'text' ? text : (kind === 'image' ? '📷 Фото' : (kind === 'voice' ? '🎤 Голосовое' : '💟 Стикер'));
  chat.updatedAt = ts;
  await LocalDB.put('chats', chat);

  const packet = { type: 'msg', ...msgObj, targets };
  await LocalDB.put('outbox', packet);
  sendWS(packet);

  await renderChats();
  await renderMessages(chat.id);
}

async function openDirectChat(nick) {
  const chatId = [state.me, nick].sort().join('__');
  let chat = await LocalDB.get('chats', chatId);
  if (!chat) {
    chat = { id: chatId, type: 'direct', title: nick, members: [state.me, nick], unread: 0, updatedAt: Date.now(), lastText: '' };
    await LocalDB.put('chats', chat);
  }
  await openChat(chatId);
}

async function openChat(chatId) {
  const chat = await LocalDB.get('chats', chatId);
  if (!chat) return;
  state.activeChatId = chatId;
  chat.unread = 0;
  await LocalDB.put('chats', chat);
  $('chat-title').textContent = chat.title;
  updateChatHeader();
  showScreen('chat-screen');
  await renderMessages(chatId);
  await renderChats();
  sendReadReceiptForChat(chatId);
}

async function sendReadReceiptForChat(chatId) {
  const chat = await LocalDB.get('chats', chatId);
  if (!chat) return;
  const msgs = await LocalDB.getMessagesByChat(chatId);
  const unreadIncoming = msgs.filter(m => m.from !== state.me && !m.readSent);
  if (!unreadIncoming.length) return;
  const ids = unreadIncoming.map(m => m.id);
  for (const m of unreadIncoming) {
    m.readSent = true;
    await LocalDB.put('messages', m);
  }
  const targets = chat.members.filter(u => u !== state.me);
  sendWS({ type: 'read_receipt', chatId, targets, ids });
}

async function updateChatHeader() {
  if (!state.activeChatId) return;
  const chat = await LocalDB.get('chats', state.activeChatId);
  if (!chat) return;
  if (chat.type === 'group') {
    $('chat-sub').textContent = `Участники: ${chat.members.join(', ')}`;
  } else {
    const peer = chat.members.find(m => m !== state.me);
    const u = state.users.find(x => x.nick === peer);
    $('chat-sub').textContent = u?.online ? 'в сети' : 'не в сети';
  }
}

async function renderChats() {
  const list = await LocalDB.getAll('chats');
  list.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  const box = $('chat-list');
  box.innerHTML = list.length ? '' : '<p class="subtitle">Нет чатов. Перейдите во вкладку «Люди» или создайте группу.</p>';
  for (const c of list) {
    const div = document.createElement('div');
    div.className = 'list-item';
    const initial = escapeHtml((c.title || '?')[0].toUpperCase());
    div.innerHTML = `<div class="avatar">${initial}</div>
      <div class="item-body">
        <div class="item-title"><span>${escapeHtml(c.title)}</span>${c.unread ? `<span class="badge">${c.unread}</span>` : ''}</div>
        <div class="item-sub">${escapeHtml(c.lastText || 'Нет сообщений')}</div>
      </div>`;
    div.onclick = () => openChat(c.id);
    box.appendChild(div);
  }
}

function renderPeople() {
  const box = $('people-list');
  const others = state.users.filter(u => u.nick !== state.me);
  box.innerHTML = others.length ? '' : '<p class="subtitle">Пока никого нет в системе</p>';
  for (const u of others) {
    const div = document.createElement('div');
    div.className = 'list-item';
    const initial = escapeHtml((u.nick || '?')[0].toUpperCase());
    div.innerHTML = `<div class="avatar">${initial}${u.online ? '<span class="dot-online"></span>' : ''}</div>
      <div class="item-body">
        <div class="item-title"><span>${escapeHtml(u.nick)}</span></div>
        <div class="item-sub">${u.online ? 'В сети' : 'Оффлайн'}</div>
      </div>`;
    div.onclick = () => openDirectChat(u.nick);
    box.appendChild(div);
  }
}

async function renderMessages(chatId) {
  const msgs = await LocalDB.getMessagesByChat(chatId);
  msgs.sort((a, b) => {
    if (a.orderTs && !b.orderTs) return 1;
    if (!a.orderTs && b.orderTs) return -1;
    if (a.orderTs && b.orderTs) return a.orderTs - b.orderTs;
    return (a.ts || 0) - (b.ts || 0);
  });
  const box = $('messages-box');
  box.innerHTML = '';
  for (const m of msgs) {
    const row = document.createElement('div');
    const isOut = m.from === state.me;
    row.className = `msg-row ${isOut ? 'out' : 'in'} ${m.kind === 'sticker' ? 'sticker' : ''}`;
    let content = '';
    const safeMedia = isSafeMedia(m.media) ? m.media : '';
    if (m.kind === 'text') content = `<div>${escapeHtml(m.text)}</div>`;
    else if (m.kind === 'image' && safeMedia) content = `<img class="msg-img" src="${safeMedia}" />`;
    else if (m.kind === 'sticker' && safeMedia) content = `<img class="msg-sticker" src="${safeMedia}" />`;
    else if (m.kind === 'voice' && safeMedia) content = `<audio controls src="${safeMedia}" style="max-width:210px;height:36px"></audio>`;

    const time = new Date(m.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const tick = isOut ? (m.status === 'read' ? ' <span class="tick-read">✓✓</span>' : (m.status === 'sent' ? ' ✓' : ' ⏳')) : '';
    row.innerHTML = `${!isOut && m.chatType === 'group' ? `<div class="msg-sender">${escapeHtml(m.from)}</div>` : ''}
      <div class="bubble">${content}<div class="msg-meta">${time}${tick}</div></div>`;
    row.querySelector('.bubble').onclick = (e) => {
      if (e.target.tagName === 'AUDIO') return;
      openMessageActions(m);
    };
    box.appendChild(row);
  }
  box.scrollTop = box.scrollHeight;
}

async function clearSingleChatLocal(chatId) {
  const msgs = await LocalDB.getMessagesByChat(chatId);
  for (const item of msgs) await LocalDB.remove('messages', item.id);
  const chat = await LocalDB.get('chats', chatId);
  if (chat) {
    chat.lastText = '';
    chat.unread = 0;
    await LocalDB.put('chats', chat);
  }
  if (state.activeChatId === chatId) await renderMessages(chatId);
  await renderChats();
}

function openMessageActions(m) {
  const modal = $('msg-action-modal');
  if (!modal) return;
  $('msg-action-title').textContent = 'Удалить сообщение?';
  $('msg-action-preview').textContent = m.kind === 'text' ? (m.text || '').slice(0, 80) : `[${m.kind}]`;
  modal.classList.remove('hidden');
  $('btn-del-cancel').onclick = () => modal.classList.add('hidden');
  $('btn-del-me').onclick = async () => {
    modal.classList.add('hidden');
    await LocalDB.remove('messages', m.id);
    if (state.activeChatId) await renderMessages(state.activeChatId);
    await renderChats();
  };
  $('btn-del-all').onclick = async () => {
    modal.classList.add('hidden');
    await LocalDB.remove('messages', m.id);
    const chat = await LocalDB.get('chats', m.chatId);
    const targets = chat ? chat.members.filter(u => u !== state.me) : [];
    sendWS({ type: 'delete_msg', chatId: m.chatId, chatType: m.chatType || 'direct', msgId: m.id, targets });
    if (state.activeChatId) await renderMessages(state.activeChatId);
    await renderChats();
  };
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function isSafeMedia(url) {
  if (typeof url !== 'string') return false;
  return /^data:(image\/(png|jpeg|jpg|webp|gif)|audio\/(webm|ogg|mp4|mpeg|wav));base64,[A-Za-z0-9+/=]+$/.test(url);
}

function getHttpBaseUrl() {
  return state.serverUrl.replace(/^wss:\/\//i, 'https://').replace(/^ws:\/\//i, 'http://').replace(/\/$/, '');
}

async function checkForUpdates(manual) {
  const base = getHttpBaseUrl();
  const btn = $('btn-check-update');
  if (manual && btn) btn.textContent = 'Проверка...';
  try {
    const res = await fetch(base + '/version.json?t=' + Date.now(), { cache: 'no-store' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const info = await res.json();
    const curWeb = localStorage.getItem('shard_web_ver') || BUILTIN_WEB_VERSION;

    if (info.apkVersion && Number(info.apkVersion) > CURRENT_APK_VERSION) {
      const banner = $('update-banner');
      if (banner) {
        $('update-banner-text').textContent = `Вышла новая версия Shard (APK v${info.apkVersion})`;
        $('btn-install-update').onclick = () => window.open(base + '/download', '_blank');
        banner.classList.remove('hidden');
      }
      if (manual && btn) btn.textContent = `Доступен APK v${info.apkVersion}`;
      return;
    }

    if (info.webVersion && info.webVersion !== curWeb) {
      if (manual && btn) btn.textContent = `Загрузка v${info.webVersion}...`;
      const [jsRes, cssRes] = await Promise.all([
        fetch(base + '/ota/app.js?v=' + encodeURIComponent(info.webVersion), { cache: 'no-store' }),
        fetch(base + '/ota/style.css?v=' + encodeURIComponent(info.webVersion), { cache: 'no-store' })
      ]);
      if (jsRes.ok && cssRes.ok) {
        const [jsText, cssText] = await Promise.all([jsRes.text(), cssRes.text()]);
        if (jsText.includes('CURRENT_APK_VERSION')) {
          localStorage.setItem('shard_ota_js', jsText);
          localStorage.setItem('shard_ota_css', cssText);
          localStorage.setItem('shard_web_ver', info.webVersion);
          const banner = $('update-banner');
          if (banner) {
            $('update-banner-text').textContent = `Обновление v${info.webVersion} загружено`;
            $('btn-install-update').textContent = 'Перезапустить';
            $('btn-install-update').onclick = () => location.reload();
            banner.classList.remove('hidden');
          }
          if (manual) location.reload();
          return;
        }
      }
    }
    if (manual && btn) {
      btn.textContent = 'Установлена последняя версия ✓';
      setTimeout(() => { btn.textContent = 'Проверить обновления'; }, 3000);
    }
  } catch (e) {
    if (manual && btn) {
      btn.textContent = 'Сервер не отвечает (попробуйте позже)';
      setTimeout(() => { btn.textContent = 'Проверить обновления'; }, 3000);
    }
  }
}
// ANCHOR_APP_PART3
function compressImage(file, maxSize = 900, quality = 0.78) {
  return new Promise((resolve) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      let { width, height } = img;
      if (width > maxSize || height > maxSize) {
        const ratio = Math.min(maxSize / width, maxSize / height);
        width = Math.round(width * ratio);
        height = Math.round(height * ratio);
      }
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      canvas.getContext('2d').drawImage(img, 0, 0, width, height);
      URL.revokeObjectURL(url);
      resolve(canvas.toDataURL('image/webp', quality));
    };
    img.src = url;
  });
}

async function toggleVoiceRecord() {
  const btn = $('btn-voice');
  if (state.mediaRecorder && state.mediaRecorder.state === 'recording') {
    state.mediaRecorder.stop();
    btn.classList.remove('recording');
    btn.textContent = 'Мик';
    return;
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    state.audioChunks = [];
    const mr = new MediaRecorder(stream);
    mr.ondataavailable = (e) => { if (e.data.size > 0) state.audioChunks.push(e.data); };
    mr.onstop = () => {
      stream.getTracks().forEach(t => t.stop());
      const blob = new Blob(state.audioChunks, { type: 'audio/webm' });
      const reader = new FileReader();
      reader.onloadend = () => queueOutgoing('voice', '', reader.result);
      reader.readAsDataURL(blob);
    };
    state.mediaRecorder = mr;
    mr.start();
    btn.classList.add('recording');
    btn.textContent = 'Стоп';
  } catch {
    alert('Нет доступа к микрофону');
  }
}

async function renderStickers() {
  const packs = await LocalDB.getAll('stickers');
  const listBox = $('sticker-packs-list');
  const drawer = $('chat-sticker-drawer');
  listBox.innerHTML = packs.length ? '' : '<p class="subtitle">Стикерпаков пока нет</p>';
  drawer.innerHTML = '';
  for (const p of packs) {
    const card = document.createElement('div');
    card.className = 'panel-box';
    card.innerHTML = `<div class="item-title"><span>${escapeHtml(p.name)} (${p.items.length})</span><button class="icon-btn" data-del="${p.id}">Удалить</button></div>`;
    const grid = document.createElement('div');
    grid.style.cssText = 'display:grid;grid-template-columns:repeat(4,1fr);gap:6px;margin-top:8px;';
    for (const dataUrl of p.items) {
      const im = document.createElement('img');
      im.src = dataUrl; im.className = 'sticker-thumb'; grid.appendChild(im);
      const dIm = document.createElement('img');
      dIm.src = dataUrl; dIm.className = 'sticker-thumb';
      dIm.onclick = () => { queueOutgoing('sticker', '', dataUrl, { pack: p.name }); drawer.classList.add('hidden'); };
      drawer.appendChild(dIm);
    }
    card.appendChild(grid);
    card.querySelector('[data-del]').onclick = async () => { await LocalDB.remove('stickers', p.id); renderStickers(); };
    listBox.appendChild(card);
  }
}
// ANCHOR_APP_PART4
let keepAliveTimer = null;
function startKeepAlive() {
  if (keepAliveTimer) clearInterval(keepAliveTimer);
  keepAliveTimer = setInterval(() => {
    const httpUrl = state.serverUrl.replace(/^wss:/, 'https:').replace(/^ws:/, 'http:');
    fetch(httpUrl + '/ping').catch(() => {});
  }, 9 * 60 * 1000);
}

function renderAdmin() {
  if (state.role !== 'admin') return;
  const pBox = $('admin-pending-list');
  pBox.innerHTML = state.pendingUsers.length ? '' : '<p class="subtitle">Новых заявок нет</p>';
  for (const u of state.pendingUsers) {
    const row = document.createElement('div');
    row.className = 'list-item';
    const st = u.status === 'pending' ? 'Ждет одобрения' : 'Одобрен (ставит пароль)';
    const safeNick = escapeHtml(u.nick);
    row.innerHTML = `<div class="item-body"><div class="item-title"><span>${safeNick}</span></div><div class="item-sub">${st}</div></div>${u.status === 'pending' ? `<button class="icon-btn" data-ok="${safeNick}">Одобрить</button>` : ''}<button class="icon-btn" data-no="${safeNick}">✕</button>`;
    if (row.querySelector('[data-ok]')) row.querySelector('[data-ok]').onclick = () => sendWS({ type: 'admin_action', action: 'approve', targetNick: u.nick });
    row.querySelector('[data-no]').onclick = () => sendWS({ type: 'admin_action', action: 'reject', targetNick: u.nick });
    pBox.appendChild(row);
  }
  const uBox = $('admin-users-list');
  uBox.innerHTML = '';
  for (const u of state.users) {
    if (u.nick === state.me) continue;
    const row = document.createElement('div');
    row.className = 'list-item';
    const safeNick = escapeHtml(u.nick);
    row.innerHTML = `<div class="item-body"><div class="item-title"><span>${safeNick}</span></div><div class="item-sub">${u.online ? 'В сети' : 'Оффлайн'}</div></div><button class="icon-btn" data-ban="${safeNick}">Удалить</button>`;
    row.querySelector('[data-ban]').onclick = () => sendWS({ type: 'admin_action', action: 'ban', targetNick: u.nick });
    uBox.appendChild(row);
  }
}

function initUI() {
  $('server-url').value = state.serverUrl;
  const savedTheme = localStorage.getItem('svoi_theme') || 'dark';
  document.body.dataset.theme = savedTheme;
  $('theme-select').value = savedTheme;
  $('theme-select').onchange = (e) => { document.body.dataset.theme = e.target.value; localStorage.setItem('svoi_theme', e.target.value); };
  const savedAccent = localStorage.getItem('svoi_accent') || '#3b82f6';
  document.documentElement.style.setProperty('--accent', savedAccent);
  document.documentElement.style.setProperty('--bubble-out', savedAccent);
  $('accent-color').value = savedAccent;
  $('accent-color').oninput = (e) => { document.documentElement.style.setProperty('--accent', e.target.value); document.documentElement.style.setProperty('--bubble-out', e.target.value); localStorage.setItem('svoi_accent', e.target.value); };
  const savedWp = localStorage.getItem('svoi_wp') || 'default';
  $('messages-box').dataset.wp = savedWp;
  $('wallpaper-select').value = savedWp;
  $('wallpaper-select').onchange = (e) => { $('messages-box').dataset.wp = e.target.value; localStorage.setItem('svoi_wp', e.target.value); };
  $('tab-login').onclick = () => { $('tab-login').classList.add('active'); $('tab-reg').classList.remove('active'); $('form-login').classList.remove('hidden'); $('form-reg').classList.add('hidden'); $('form-pending').classList.add('hidden'); $('form-setpass').classList.add('hidden'); };
  $('tab-reg').onclick = () => { $('tab-reg').classList.add('active'); $('tab-login').classList.remove('active'); $('form-reg').classList.remove('hidden'); $('form-login').classList.add('hidden'); $('form-pending').classList.add('hidden'); $('form-setpass').classList.add('hidden'); };
  $('btn-login').onclick = () => { const nick = $('login-nick').value.trim(); const pass = $('login-pass').value; state.me = nick; state.pass = pass; localStorage.setItem('svoi_pass', pass); connectWS(() => sendWS({ type: 'login', nick, password: pass })); };
  $('btn-reg').onclick = () => { const nick = $('reg-nick').value.trim(); const invitePass = $('reg-invite').value; state.me = nick; connectWS(() => sendWS({ type: 'register_request', nick, invitePass })); };
  $('btn-check-status').onclick = () => connectWS(() => sendWS({ type: 'check_status', nick: state.me }));
  $('btn-reset-auth').onclick = () => $('tab-login').click();
  $('btn-setpass').onclick = () => { const password = $('new-pass').value; state.pass = password; localStorage.setItem('svoi_pass', password); connectWS(() => sendWS({ type: 'set_password', nick: state.me, password })); };
  document.querySelectorAll('.nav-item').forEach(btn => { btn.onclick = () => { document.querySelectorAll('.nav-item').forEach(b => b.classList.remove('active')); btn.classList.add('active'); document.querySelectorAll('.tab-view').forEach(v => v.classList.remove('active')); const tab = btn.dataset.tab; $('view-' + tab).classList.add('active'); $('screen-title').textContent = btn.textContent.replace(/\d+/, '').trim(); }; });
  $('btn-back-chats').onclick = () => { state.activeChatId = null; showScreen('main-screen'); renderChats(); };
  if ($('btn-clear-chat')) $('btn-clear-chat').onclick = async () => {
    if (!state.activeChatId) return;
    const chat = await LocalDB.get('chats', state.activeChatId);
    if (!chat) return;
    const modal = $('msg-action-modal');
    $('msg-action-title').textContent = 'Очистить переписку?';
    $('msg-action-preview').textContent = `Чат: ${chat.title}`;
    modal.classList.remove('hidden');
    $('btn-del-cancel').onclick = () => modal.classList.add('hidden');
    $('btn-del-me').onclick = async () => {
      modal.classList.add('hidden');
      await clearSingleChatLocal(chat.id);
    };
    $('btn-del-all').onclick = async () => {
      modal.classList.add('hidden');
      await clearSingleChatLocal(chat.id);
      const targets = chat.members.filter(u => u !== state.me);
      sendWS({ type: 'clear_chat', chatId: chat.id, chatType: chat.type, targets });
    };
  };
  $('btn-send').onclick = () => { const val = $('msg-input').value.trim(); if (!val) return; $('msg-input').value = ''; queueOutgoing('text', val); };
  $('msg-input').onkeydown = (e) => { if (e.key === 'Enter') $('btn-send').click(); };
  $('img-input').onchange = async (e) => { const file = e.target.files[0]; if (!file) return; const compressed = await compressImage(file, 900, 0.78); await queueOutgoing('image', '', compressed); e.target.value = ''; };
  $('btn-voice').onclick = toggleVoiceRecord;
  $('btn-toggle-stickers').onclick = () => $('chat-sticker-drawer').classList.toggle('hidden');
  $('btn-create-pack').onclick = async () => { const name = $('pack-name').value.trim() || 'Мой пак'; const files = Array.from($('pack-files').files || []).slice(0, 20); if (!files.length) return alert('Выбери хотя бы 1 картинку'); const items = []; for (const f of files) items.push(await compressImage(f, 256, 0.8)); await LocalDB.put('stickers', { id: uid(), name, items }); $('pack-name').value = ''; $('pack-files').value = ''; renderStickers(); };
  $('btn-new-group').onclick = () => { const list = $('group-members-checklist'); list.innerHTML = ''; state.users.filter(u => u.nick !== state.me).forEach(u => { const lbl = document.createElement('label'); lbl.className = 'check-row'; const safeNick = escapeHtml(u.nick); lbl.innerHTML = `<input type="checkbox" value="${safeNick}" /> <span>${safeNick}</span>`; list.appendChild(lbl); }); $('group-modal').classList.remove('hidden'); };
  $('btn-cancel-group').onclick = () => $('group-modal').classList.add('hidden');
  $('btn-confirm-group').onclick = async () => { const title = $('group-name-input').value.trim() || 'Общий чат'; const checked = Array.from($('group-members-checklist').querySelectorAll('input:checked')).map(i => i.value); if (!checked.length) return alert('Выбери участников'); const members = [state.me, ...checked]; const id = 'grp_' + uid(); await LocalDB.put('chats', { id, type: 'group', title, members, unread: 0, updatedAt: Date.now(), lastText: 'Группа создана' }); $('group-modal').classList.add('hidden'); $('group-name-input').value = ''; await renderChats(); await openChat(id); };
  const curWebVer = localStorage.getItem('shard_web_ver') || BUILTIN_WEB_VERSION;
  if ($('app-version-label')) $('app-version-label').textContent = `Версия: ${curWebVer} (APK v${CURRENT_APK_VERSION})`;
  if ($('btn-check-update')) $('btn-check-update').onclick = () => checkForUpdates(true);
  if ($('btn-clear-history')) $('btn-clear-history').onclick = async () => {
    if (!confirm('Удалить все локальные чаты и сообщения?')) return;
    await LocalDB.clearAll();
    await renderChats();
    alert('История очищена');
  };
  $('btn-logout').onclick = () => { state.me = ''; state.pass = ''; state.role = 'user'; localStorage.removeItem('svoi_nick'); localStorage.removeItem('svoi_pass'); localStorage.removeItem('svoi_role'); $('nav-admin').classList.add('hidden'); if (state.ws) state.ws.close(); showScreen('auth-screen'); };
  renderStickers();
  if (state.me && state.pass) { $('me-nick').textContent = state.me; if (state.role === 'admin') $('nav-admin').classList.remove('hidden'); showScreen('main-screen'); renderChats(); connectWS(); }
  setTimeout(() => checkForUpdates(false), 2500);
}
if (document.readyState === 'loading') { window.addEventListener('DOMContentLoaded', initUI); } else { initUI(); }



