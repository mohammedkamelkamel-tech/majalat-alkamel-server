'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const { startServer } = require('../server');

// Minimal valid 1x1 PNG data URL for avatar upload test
const SAMPLE_AVATAR_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

function httpRequest({ port, method = 'GET', reqPath, headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const payload = body !== null && typeof body === 'object' && !Buffer.isBuffer(body)
      ? Buffer.from(JSON.stringify(body), 'utf8')
      : (typeof body === 'string' ? Buffer.from(body, 'utf8') : body);

    const reqHeaders = { ...headers };
    if (payload && !reqHeaders['Content-Type']) {
      reqHeaders['Content-Type'] = 'application/json; charset=utf-8';
    }
    if (payload) {
      reqHeaders['Content-Length'] = Buffer.byteLength(payload);
    }

    const req = http.request(
      { hostname: '127.0.0.1', port, path: reqPath, method, headers: reqHeaders },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks);
          let json = null;
          try { json = JSON.parse(raw.toString('utf8')); } catch (_e) {}
          resolve({ status: res.statusCode, headers: res.headers, body: raw.toString('utf8'), raw, json });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function extractCookiePair(setCookieHeader, cookieName) {
  const list = Array.isArray(setCookieHeader) ? setCookieHeader : (setCookieHeader ? [setCookieHeader] : []);
  for (const item of list) {
    const firstPart = String(item).split(';')[0].trim();
    if (firstPart.startsWith(`${cookieName}=`)) return firstPart;
  }
  return '';
}

// ============================================================================
// Pure-Node RFC 6455 Test WebSocket Client (Zero External Dependencies)
// ============================================================================
function encodeClientMaskedFrame(opcode, payloadBuf) {
  const payload = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(String(payloadBuf || ''), 'utf8');
  const len = payload.length;
  const maskKey = crypto.randomBytes(4);
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  const masked = Buffer.alloc(len);
  for (let i = 0; i < len; i += 1) {
    masked[i] = payload[i] ^ maskKey[i & 3];
  }
  return Buffer.concat([header, maskKey, masked]);
}

function connectWs({ port, reqPath = '/ws/chat', headers = {} }) {
  return new Promise((resolve, reject) => {
    const wsKey = crypto.randomBytes(16).toString('base64');
    const expectedAccept = crypto
      .createHash('sha1')
      .update(wsKey + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64');

    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: reqPath,
      method: 'GET',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': wsKey,
        Origin: `http://127.0.0.1:${port}`,
        ...headers
      }
    });

    req.on('response', (res) => {
      res.on('error', () => {});
      res.resume();
      reject(Object.assign(new Error(`WS upgrade rejected with HTTP ${res.statusCode}`), { statusCode: res.statusCode }));
    });

    req.on('socket', (sock) => {
      sock.on('error', () => {});
    });

    req.on('error', reject);

    req.on('upgrade', (res, socket, head) => {
      const events = [];
      const waiters = [];
      let closeCode = null;
      let closed = false;
      let buf = Buffer.alloc(0);

      const notifyWaiters = () => {
        for (let i = waiters.length - 1; i >= 0; i -= 1) {
          const w = waiters[i];
          const matchIdx = events.findIndex((ev) => w.predicate(ev));
          if (matchIdx >= 0) {
            const matched = events[matchIdx];
            waiters.splice(i, 1);
            clearTimeout(w.timer);
            w.resolve(matched);
          }
        }
      };

      socket.on('error', () => {
        if (!closed) {
          closed = true;
          events.push({ type: '__ws_closed__', code: closeCode || 1006 });
          notifyWaiters();
        }
      });

      if (res.headers['sec-websocket-accept'] !== expectedAccept) {
        socket.destroy();
        return reject(new Error('Invalid Sec-WebSocket-Accept header'));
      }

      const processBuf = () => {
        while (buf.length >= 2) {
          const opcode = buf[0] & 0x0f;
          let len = buf[1] & 0x7f;
          let offset = 2;
          if (len === 126) {
            if (buf.length < 4) return;
            len = buf.readUInt16BE(2);
            offset = 4;
          } else if (len === 127) {
            if (buf.length < 10) return;
            len = Number(buf.readBigUInt64BE(2));
            offset = 10;
          }
          if (buf.length < offset + len) return;
          const payload = buf.subarray(offset, offset + len);
          buf = buf.subarray(offset + len);

          if (opcode === 0x1) {
            try {
              const parsed = JSON.parse(payload.toString('utf8'));
              events.push(parsed);
              notifyWaiters();
            } catch (_e) { /* ignore */ }
          } else if (opcode === 0x9) {
            // Respond to server Ping with Pong
            try { socket.write(encodeClientMaskedFrame(0xa, payload)); } catch (_e) {}
          } else if (opcode === 0x8) {
            closeCode = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
            closed = true;
            events.push({ type: '__ws_closed__', code: closeCode });
            notifyWaiters();
            try { socket.end(); } catch (_e) {}
          }
        }
      };

      socket.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        processBuf();
      });

      socket.on('close', () => {
        if (!closed) {
          closed = true;
          events.push({ type: '__ws_closed__', code: closeCode || 1006 });
          notifyWaiters();
        }
      });

      if (head && head.length > 0) {
        buf = Buffer.concat([buf, head]);
        processBuf();
      }

      const client = {
        events,
        sendJson(obj) {
          socket.write(encodeClientMaskedFrame(0x1, JSON.stringify(obj)));
        },
        waitFor(predicate, timeoutMs = 4000) {
          const existing = events.find((ev) => predicate(ev));
          if (existing) return Promise.resolve(existing);
          return new Promise((resWait, rejWait) => {
            const timer = setTimeout(() => {
              const idx = waiters.findIndex((w) => w.resolve === resWait);
              if (idx >= 0) waiters.splice(idx, 1);
              rejWait(new Error(`Timeout waiting for WS event (${timeoutMs}ms). Seen: ${events.map((e) => e.type).join(',')}`));
            }, timeoutMs);
            waiters.push({ predicate, resolve: resWait, timer });
          });
        },
        close() {
          try {
            if (!socket.destroyed) {
              socket.write(encodeClientMaskedFrame(0x8, Buffer.alloc(0)));
              socket.end();
            }
          } catch (_e) { /* ignore */ }
        }
      };

      resolve(client);
    });

    req.end();
  });
}

const { createSafeTestTempDir } = require('./test-tmp');

async function runPhase11Tests() {
  const tmpDir = createSafeTestTempDir('alkamel-phase11-');
  const tmpDbPath = path.join(tmpDir, 'magazine.db');
  const tmpBackupsDir = path.join(tmpDir, 'backups');

  const adminPass = `Adm11-${crypto.randomBytes(6).toString('hex')}`;
  const modPass = `Mod11-${crypto.randomBytes(6).toString('hex')}`;
  const alicePass = `Alc11-${crypto.randomBytes(6).toString('hex')}`;
  const bobPass = `Bob11-${crypto.randomBytes(6).toString('hex')}`;

  const startOptions = () => ({
    host: '127.0.0.1',
    port: 0,
    silent: true,
    skipPidFile: true,
    disableSignalHandlers: true,
    dbPath: tmpDbPath,
    backupsDir: tmpBackupsDir,
    skipConfigFileSave: true,
    preserveDbNetworkSettings: true
  });

  let instance = null;
  let wsAdmin = null;
  let wsMod = null;
  let wsAlice = null;
  let wsBob = null;
  let wsGuest = null;

  try {
    instance = await startServer(startOptions());
    let port = instance.port;
    const xhrHeaders = { 'X-Requested-With': 'XMLHttpRequest' };

    // 1. Setup Admin, Moderator, Alice (user), Bob (user)
    const setupRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/auth/setup',
      headers: xhrHeaders,
      body: { username: 'admin11', displayName: 'مدير الدردشة', password: adminPass }
    });
    assert.strictEqual(setupRes.status, 201, `Admin setup failed: ${setupRes.body}`);
    const adminCookie = extractCookiePair(setupRes.headers['set-cookie'], 'alkamel_admin_sid');
    const adminHeaders = { ...xhrHeaders, Cookie: adminCookie };

    const createAccount = async (username, displayName, password, role) => {
      const r = await httpRequest({
        port,
        method: 'POST',
        reqPath: '/api/admin/users',
        headers: adminHeaders,
        body: { username, displayName, password, role }
      });
      assert.strictEqual(r.status, 201, `Create ${username} failed: ${r.body}`);
      const login = await httpRequest({
        port,
        method: 'POST',
        reqPath: '/api/auth/login',
        headers: xhrHeaders,
        body: { username, password }
      });
      assert.strictEqual(login.status, 200, `Login ${username} failed: ${login.body}`);
      return extractCookiePair(login.headers['set-cookie'], 'alkamel_admin_sid');
    };

    const modCookie = await createAccount('mod11', 'المشرف خالد', modPass, 'moderator');
    const aliceCookie = await createAccount('alice11', 'سارة القارئة', alicePass, 'user');
    const bobCookie = await createAccount('bob11', 'عمر المشاهد', bobPass, 'user');

    // 2. Security: Cross-Origin WebSocket upgrade MUST be rejected 403 (CSWSH defense)
    let cswshRejected = false;
    try {
      await connectWs({
        port,
        reqPath: '/ws/chat',
        headers: { Origin: 'http://evil-lan-site.local', Cookie: aliceCookie }
      });
    } catch (err) {
      cswshRejected = err.statusCode === 403;
    }
    assert.strictEqual(cswshRejected, true, 'Cross-origin WebSocket upgrade must be rejected with 403');

    // 3. Connect real WebSocket clients: Admin, Moderator, Alice, Bob, and a LAN Guest
    const guestBoot = await httpRequest({ port, reqPath: '/api/chat/bootstrap' });
    assert.strictEqual(guestBoot.status, 200);
    const guestToken = guestBoot.json.me.guestToken;
    assert.ok(guestToken && guestToken.length >= 24, 'Guest token issued');

    wsAdmin = await connectWs({ port, headers: { Cookie: adminCookie } });
    wsMod = await connectWs({ port, headers: { Cookie: modCookie } });
    wsAlice = await connectWs({ port, headers: { Cookie: aliceCookie } });
    wsBob = await connectWs({ port, headers: { Cookie: bobCookie } });
    wsGuest = await connectWs({ port, reqPath: `/ws/chat?guestToken=${encodeURIComponent(guestToken)}` });

    const welcomeAdmin = await wsAdmin.waitFor((e) => e.type === 'chat:welcome');
    const welcomeMod = await wsMod.waitFor((e) => e.type === 'chat:welcome');
    const welcomeAlice = await wsAlice.waitFor((e) => e.type === 'chat:welcome');
    const welcomeBob = await wsBob.waitFor((e) => e.type === 'chat:welcome');
    const welcomeGuest = await wsGuest.waitFor((e) => e.type === 'chat:welcome');

    assert.strictEqual(welcomeAdmin.canModerate, true, 'Admin has moderation rights');
    assert.strictEqual(welcomeMod.canModerate, true, 'Moderator has moderation rights');
    assert.strictEqual(welcomeAlice.canModerate, false, 'Regular user cannot moderate');
    assert.strictEqual(welcomeGuest.canModerate, false, 'Guest cannot moderate');

    // Req 7 & 8: Live Online Users list shows all 5 connected clients
    const presence5 = await wsAlice.waitFor((e) => e.type === 'presence:update' && e.onlineCount === 5);
    assert.strictEqual(presence5.onlineUsers.length, 5, 'All 5 participants shown online');

    // Req 2 & 8: Update nickname, avatar image upload, preset & presence status ('busy')
    const profRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/chat/profile',
      headers: { ...xhrHeaders, 'X-Chat-Guest-Token': guestToken },
      body: {
        nickname: 'أبو طارق المحلي',
        avatarPreset: 'emerald',
        presenceStatus: 'busy',
        avatarDataUrl: SAMPLE_AVATAR_DATA_URL
      }
    });
    assert.strictEqual(profRes.status, 200, `Guest profile update failed: ${profRes.body}`);
    assert.strictEqual(profRes.json.me.nickname, 'أبو طارق المحلي');
    assert.ok(profRes.json.me.avatarUrl.startsWith('/uploads/avatars/'), 'Uploaded avatar URL persisted');
    assert.strictEqual(profRes.json.me.presenceStatus, 'busy');

    const busyPresence = await wsAlice.waitFor(
      (e) => e.type === 'presence:update' && e.onlineUsers.some((u) => u.nickname === 'أبو طارق المحلي' && u.presenceStatus === 'busy')
    );
    assert.ok(busyPresence, 'Nickname & busy status broadcast in real time');

    // Req 1, 4, 12: Public room real-time messaging WITH Emojis without page reload
    const emojiText = 'مرحباً بالجميع في غرفة مجلة الكامل! 🎬🍿🔥❤️🎉';
    wsAlice.sendJson({ type: 'chat:send', roomType: 'public', roomId: 'public', body: emojiText });

    const bobReceived = await wsBob.waitFor((e) => e.type === 'chat:message' && e.message.body === emojiText);
    const guestReceived = await wsGuest.waitFor((e) => e.type === 'chat:message' && e.message.body === emojiText);
    assert.strictEqual(bobReceived.message.senderName, 'سارة القارئة');
    assert.strictEqual(guestReceived.message.roomType, 'public');
    const publicMsgId = bobReceived.message.id;

    // Req 5 & 6: Private 1-on-1 Chat Requests (Reject flow + Accept flow + strict privacy isolation)
    // A) Guest requests Bob -> Bob receives dm:request -> Bob REJECTS
    wsGuest.sendJson({ type: 'dm:request', targetKey: welcomeBob.me.participantKey });
    const reqFromGuest = await wsBob.waitFor(
      (e) => e.type === 'dm:request' && e.room.requesterKey === welcomeGuest.me.participantKey
    );
    assert.strictEqual(reqFromGuest.room.status, 'pending');

    // Before acceptance, Guest CANNOT send private messages into that room
    const blockedBeforeAccept = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/chat/messages',
      headers: { ...xhrHeaders, 'X-Chat-Guest-Token': guestToken },
      body: { roomType: 'private', roomId: reqFromGuest.room.roomId, body: 'محاولة قبل القبول' }
    });
    assert.strictEqual(blockedBeforeAccept.status, 403, 'Private message before acceptance must fail 403');

    // Bob rejects Guest's DM request
    wsBob.sendJson({ type: 'dm:respond', roomId: reqFromGuest.room.id, decision: 'reject' });
    const guestRejectedEv = await wsGuest.waitFor(
      (e) => e.type === 'dm:updated' && e.room.id === reqFromGuest.room.id && e.room.status === 'rejected'
    );
    assert.strictEqual(guestRejectedEv.room.status, 'rejected');

    // B) Alice requests Bob -> Bob ACCEPTS -> Private real-time chat works & is strictly hidden from Guest!
    wsAlice.sendJson({ type: 'dm:request', targetKey: welcomeBob.me.participantKey });
    const reqFromAlice = await wsBob.waitFor(
      (e) => e.type === 'dm:request' && e.room.requesterKey === welcomeAlice.me.participantKey
    );
    wsBob.sendJson({ type: 'dm:respond', roomId: reqFromAlice.room.id, decision: 'accept' });
    const aliceAcceptedEv = await wsAlice.waitFor(
      (e) => e.type === 'dm:updated' && e.room.id === reqFromAlice.room.id && e.room.status === 'accepted'
    );
    const dmRoomId = aliceAcceptedEv.room.roomId;

    const secretDmText = 'رسالة خاصة سرية بين سارة وعمر فقط 🔒✨';
    wsAlice.sendJson({ type: 'chat:send', roomType: 'private', roomId: dmRoomId, body: secretDmText });
    const bobDmReceived = await wsBob.waitFor((e) => e.type === 'chat:message' && e.message.roomId === dmRoomId);
    assert.strictEqual(bobDmReceived.message.body, secretDmText);

    // Verify Guest NEVER received the private message on WS AND cannot fetch its history via REST (403)
    const guestLeaked = wsGuest.events.some((e) => e.type === 'chat:message' && e.message?.body === secretDmText);
    assert.strictEqual(guestLeaked, false, 'Private message must NEVER leak to non-participants');
    const guestDmFetch = await httpRequest({
      port,
      reqPath: `/api/chat/messages?roomType=private&roomId=${encodeURIComponent(dmRoomId)}`,
      headers: { 'X-Chat-Guest-Token': guestToken }
    });
    assert.strictEqual(guestDmFetch.status, 403, 'Non-participant reading private DM history must return 403');

    // Req 9 & 11: Message Moderation (Hide/Unhide/Delete) + RBAC Enforcement
    // Regular user Alice cannot hide/delete/mute/ban -> 403
    const aliceModAttempt = await httpRequest({
      port,
      method: 'POST',
      reqPath: `/api/chat/moderate/message/${publicMsgId}`,
      headers: { ...xhrHeaders, Cookie: aliceCookie },
      body: { action: 'hide' }
    });
    assert.strictEqual(aliceModAttempt.status, 403, 'Regular user must get 403 on message moderation');

    // Moderator hides Alice's public message -> real-time broadcast hides body for Bob, preserves original for Moderator
    const modHideRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: `/api/chat/moderate/message/${publicMsgId}`,
      headers: { ...xhrHeaders, Cookie: modCookie },
      body: { action: 'hide', reason: 'مخالفة مؤقتة' }
    });
    assert.strictEqual(modHideRes.status, 200);
    const bobHiddenEv = await wsBob.waitFor((e) => e.type === 'message:moderated' && e.message.id === publicMsgId && e.message.isHidden);
    assert.ok(bobHiddenEv.message.body.includes('تم إخفاء'), 'Regular user sees hidden placeholder');
    const modHiddenEv = await wsMod.waitFor((e) => e.type === 'message:moderated' && e.message.id === publicMsgId && e.message.isHidden);
    assert.strictEqual(modHiddenEv.message.originalBody, emojiText, 'Moderator retains visibility of hidden original');

    // Send another message to test permanent Delete
    wsBob.sendJson({ type: 'chat:send', roomType: 'public', roomId: 'public', body: 'رسالة ستُحذف من المشرف' });
    const toDelMsg = await wsMod.waitFor((e) => e.type === 'chat:message' && e.message.body === 'رسالة ستُحذف من المشرف');
    const modDelRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: `/api/chat/moderate/message/${toDelMsg.message.id}`,
      headers: { ...xhrHeaders, Cookie: modCookie },
      body: { action: 'delete' }
    });
    assert.strictEqual(modDelRes.status, 200);
    const bobDelEv = await wsBob.waitFor((e) => e.type === 'message:moderated' && e.message.id === toDelMsg.message.id && e.message.isDeleted);
    assert.ok(bobDelEv.message.body.includes('تم حذف'));

    // Req 10 & 11: Mute, Unmute, Role Hierarchy (Moderator cannot ban Admin!), and Ban with Instant Disconnect
    const modVsAdmin = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/chat/moderate/user',
      headers: { ...xhrHeaders, Cookie: modCookie },
      body: { targetKey: welcomeAdmin.me.participantKey, action: 'ban' }
    });
    assert.strictEqual(modVsAdmin.status, 403, 'Moderator must NEVER be able to ban Admin');

    // Moderator mutes Guest for 5 minutes -> Guest notified live and blocked from sending
    const muteRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/chat/moderate/user',
      headers: { ...xhrHeaders, Cookie: modCookie },
      body: { targetKey: welcomeGuest.me.participantKey, action: 'mute', durationMinutes: 5, reason: 'تنبيه إشرافي' }
    });
    assert.strictEqual(muteRes.status, 200);
    await wsGuest.waitFor((e) => e.type === 'moderation:status' && e.isMuted === true);

    const mutedSend = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/chat/messages',
      headers: { ...xhrHeaders, 'X-Chat-Guest-Token': guestToken },
      body: { roomType: 'public', roomId: 'public', body: 'محاولة إرسال أثناء الكتم' }
    });
    assert.strictEqual(mutedSend.status, 403);
    assert.strictEqual(mutedSend.json.error, 'CHAT_MUTED');

    // Moderator unmutes Guest -> Guest can chat again
    const unmuteRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/chat/moderate/user',
      headers: { ...xhrHeaders, Cookie: modCookie },
      body: { targetKey: welcomeGuest.me.participantKey, action: 'unmute' }
    });
    assert.strictEqual(unmuteRes.status, 200);
    await wsGuest.waitFor((e) => e.type === 'moderation:status' && e.isMuted === false);

    // Req 13: Anti-Spam & Flood Protection (Duplicate + Char Flood + Rate Limit + Auto-Cooldown Mute)
    const msg1 = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/chat/messages',
      headers: { ...xhrHeaders, 'X-Chat-Guest-Token': guestToken },
      body: { roomType: 'public', roomId: 'public', body: 'مرحباً يا شباب الشبكة' }
    });
    assert.strictEqual(msg1.status, 201);

    // Strike 1: Duplicate message within cooldown -> 429 SPAM_DUPLICATE
    const dupRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/chat/messages',
      headers: { ...xhrHeaders, 'X-Chat-Guest-Token': guestToken },
      body: { roomType: 'public', roomId: 'public', body: 'مرحباً يا شباب الشبكة' }
    });
    assert.strictEqual(dupRes.status, 429, 'Duplicate message must be blocked 429');
    assert.strictEqual(dupRes.json.error, 'SPAM_DUPLICATE');

    // Strike 2: Excessive repeated character wall -> 429 SPAM_CHAR_FLOOD
    const floodRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/chat/messages',
      headers: { ...xhrHeaders, 'X-Chat-Guest-Token': guestToken },
      body: { roomType: 'public', roomId: 'public', body: 'هههههههههههههههههههههههههههههه' }
    });
    assert.strictEqual(floodRes.status, 429, 'Repeated character flood must be blocked 429');
    assert.strictEqual(floodRes.json.error, 'SPAM_CHAR_FLOOD');

    // Strike 3: Another duplicate triggers automatic 60-second cool-down mute!
    const autoMuteRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/chat/messages',
      headers: { ...xhrHeaders, 'X-Chat-Guest-Token': guestToken },
      body: { roomType: 'public', roomId: 'public', body: 'مرحباً يا شباب الشبكة' }
    });
    assert.strictEqual(autoMuteRes.status, 429);
    assert.strictEqual(autoMuteRes.json.error, 'SPAM_AUTO_MUTED');

    // Also test sliding-window burst rate limit (default 5 msgs / 10s) on Bob (already sent 1 msg earlier in this 10s window)
    for (let i = 1; i <= 4; i += 1) {
      const okBurst = await httpRequest({
        port,
        method: 'POST',
        reqPath: '/api/chat/messages',
        headers: { ...xhrHeaders, Cookie: bobCookie },
        body: { roomType: 'public', roomId: 'public', body: `رسالة اختبار سريعة رقم ${i}` }
      });
      assert.strictEqual(okBurst.status, 201, `Message ${i + 1}/5 should succeed`);
    }
    const burst6 = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/chat/messages',
      headers: { ...xhrHeaders, Cookie: bobCookie },
      body: { roomType: 'public', roomId: 'public', body: 'رسالة سادسة متسارعة تتجاوز الحد' }
    });
    assert.strictEqual(burst6.status, 429, '6th message inside 10s window must be rate-limited 429');
    assert.strictEqual(burst6.json.error, 'SPAM_RATE_LIMIT');

    // Req 10: Admin bans Guest -> immediate WS close (4003) + reconnect rejected (403)
    const banRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/chat/moderate/user',
      headers: adminHeaders,
      body: { targetKey: welcomeGuest.me.participantKey, action: 'ban', reason: 'مخالفة متكررة' }
    });
    assert.strictEqual(banRes.status, 200);
    await wsGuest.waitFor((e) => e.type === 'moderation:banned');
    const guestClosedEv = await wsGuest.waitFor((e) => e.type === '__ws_closed__');
    assert.strictEqual(guestClosedEv.code, 4003, 'Banned user WebSocket must close with 4003');

    let bannedReconnectBlocked = false;
    try {
      await connectWs({ port, reqPath: `/ws/chat?guestToken=${encodeURIComponent(guestToken)}` });
    } catch (err) {
      bannedReconnectBlocked = err.statusCode === 403;
    }
    assert.strictEqual(bannedReconnectBlocked, true, 'Banned user WS reconnect must be rejected 403');

    // Admin Chat Moderation Overview API works for Moderator too
    const overviewRes = await httpRequest({
      port,
      reqPath: '/api/admin/chat/overview',
      headers: { Cookie: modCookie }
    });
    assert.strictEqual(overviewRes.status, 200);
    assert.ok(overviewRes.json.stats.totalMessages >= 7);
    assert.ok(overviewRes.json.stats.bannedCount >= 1);
    assert.ok(overviewRes.json.logs.length >= 4, 'Moderation audit logs persisted');

    // Cleanly close WS clients before restart test
    wsAdmin.close();
    wsMod.close();
    wsAlice.close();
    wsBob.close();

    // -------------------------------------------------------------------------
    // Req 3: Full Server Restart Persistence Verification (SQLite)
    // -------------------------------------------------------------------------
    await instance.close();
    instance = await startServer(startOptions());
    port = instance.port;

    const afterRestartPublic = await httpRequest({
      port,
      reqPath: '/api/chat/messages?roomType=public&roomId=public',
      headers: { Cookie: aliceCookie }
    });
    assert.strictEqual(afterRestartPublic.status, 200);
    assert.ok(
      afterRestartPublic.json.messages.some((m) => m.id === publicMsgId && m.isHidden === true),
      'Public messages & hidden moderation state survive server restart'
    );

    const afterRestartDm = await httpRequest({
      port,
      reqPath: `/api/chat/messages?roomType=private&roomId=${encodeURIComponent(dmRoomId)}`,
      headers: { Cookie: bobCookie }
    });
    assert.strictEqual(afterRestartDm.status, 200);
    assert.ok(
      afterRestartDm.json.messages.some((m) => m.body === secretDmText),
      'Private DM messages survive server restart'
    );

    console.log(
      '[phase11-chat-websocket-test] ALL PASS (RFC6455 WebSocket, public+emoji live delivery, nicknames+avatars, private DM request accept/reject+isolation, presence, moderator hide/delete/mute/ban+4003 disconnect, anti-spam duplicate/flood/rate/auto-mute, CSWSH 403, restart persistence)'
    );
  } finally {
    for (const c of [wsAdmin, wsMod, wsAlice, wsBob, wsGuest]) {
      if (c) c.close();
    }
    if (instance && typeof instance.close === 'function') {
      await instance.close();
    }
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch (_e) {}
  }
}

runPhase11Tests().catch((err) => {
  console.error('[phase11-chat-websocket-test] FAIL:', err && err.stack ? err.stack : err);
  process.exit(1);
});
