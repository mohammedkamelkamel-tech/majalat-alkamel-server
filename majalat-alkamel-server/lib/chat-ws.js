'use strict';

const crypto = require('crypto');
const { getSetting, hasPermission, logActivity } = require('./db');

// ============================================================================
// Phase 11: Native RFC 6455 WebSocket Server + Persistent Local LAN Chat Engine
// ============================================================================

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_WS_FRAME_BYTES = 16 * 1024; // 16 KB frame guard against memory DoS
const MAX_CONNECTIONS_PER_IP = 25;
const HEARTBEAT_INTERVAL_MS = 25000;

const VALID_AVATAR_PRESETS = new Set([
  'sky', 'emerald', 'amber', 'rose', 'violet', 'cyan', 'indigo', 'coral'
]);
const VALID_PRESENCE_STATUSES = new Set(['online', 'busy', 'away']);

function sanitizeNickname(raw, fallback = 'زائر') {
  const cleaned = String(raw || '')
    .replace(/[\u0000-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 32);
  return cleaned.length >= 2 ? cleaned : fallback;
}

function sanitizeAvatarPreset(raw, fallback = 'sky') {
  const clean = String(raw || '').trim().toLowerCase();
  return VALID_AVATAR_PRESETS.has(clean) ? clean : fallback;
}

function sanitizeAvatarUrl(raw) {
  const clean = String(raw || '').trim();
  if (!clean) return '';
  // Strictly allow only local uploaded avatar URLs — block javascript:, data:, external SSRF/XSS URLs
  if (/^\/uploads\/avatars\/[a-zA-Z0-9._%-]+$/.test(clean) && !clean.includes('..')) {
    return clean;
  }
  return '';
}

function sanitizeChatBody(raw, maxLen = 600) {
  const limit = Math.max(50, Math.min(2000, Number(maxLen) || 600));
  const cleaned = String(raw || '')
    .replace(/\r\n/g, '\n')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim();
  if (!cleaned) return '';
  // Slice by Unicode code points so surrogate-pair emojis are never split mid-character
  const chars = Array.from(cleaned);
  return chars.length > limit ? chars.slice(0, limit).join('') : cleaned;
}

function normalizeForSpamComparison(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[\u0640\u064B-\u065F\u0670]/g, '') // Arabic tatweel + diacritics
    .replace(/\s+/g, ' ')
    .trim();
}

function hasExcessiveCharFlood(text) {
  // Detect >18 identical consecutive characters (e.g. "هههههههههههههههههههه" spam wall)
  const chars = Array.from(String(text || ''));
  let run = 1;
  for (let i = 1; i < chars.length; i += 1) {
    if (chars[i] === chars[i - 1] && chars[i] !== ' ') {
      run += 1;
      if (run > 18) return true;
    } else {
      run = 1;
    }
  }
  return false;
}

function buildCanonicalDmRoomKey(keyA, keyB) {
  const pair = [String(keyA || ''), String(keyB || '')].sort();
  return `${pair[0]}::${pair[1]}`;
}

function canModerateChat(authUser) {
  if (!authUser) return false;
  return authUser.role === 'admin' || hasPermission(authUser, 'chat_moderate');
}

function isOriginAllowedForUpgrade(req) {
  const origin = String(req.headers.origin || '').trim();
  if (!origin) return true; // Native/non-browser LAN WebSocket clients omit Origin
  const host = String(req.headers.host || '').trim().toLowerCase();
  if (!host) return false;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    return parsed.host.toLowerCase() === host;
  } catch (_e) {
    return false;
  }
}

// ============================================================================
// RFC 6455 Frame Encoder / Decoder
// ============================================================================
function encodeWsFrame(opcode, payloadBuf) {
  const payload = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(payloadBuf || '', 'utf8');
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

class WebSocketClient {
  constructor(socket, meta = {}) {
    this.id = `ws_${crypto.randomBytes(6).toString('hex')}`;
    this.socket = socket;
    this.ip = meta.ip || '';
    this.participantKey = meta.participantKey || '';
    this.authUser = meta.authUser || null;
    this.isAlive = true;
    this.closed = false;
    this._buffer = Buffer.alloc(0);
    this._fragments = [];
    this._fragmentOpcode = 0;
    this.onMessage = null;
    this.onClose = null;

    socket.setNoDelay(true);
    socket.on('data', (chunk) => this._handleData(chunk));
    socket.on('close', () => this._handleSocketClose());
    socket.on('end', () => this._handleSocketClose());
    socket.on('error', () => this._handleSocketClose());
  }

  sendText(str) {
    if (this.closed || this.socket.destroyed) return false;
    try {
      const frame = encodeWsFrame(0x1, Buffer.from(String(str), 'utf8'));
      this.socket.write(frame);
      return true;
    } catch (_e) {
      this._handleSocketClose();
      return false;
    }
  }

  sendJson(obj) {
    return this.sendText(JSON.stringify(obj));
  }

  sendPing() {
    if (this.closed || this.socket.destroyed) return;
    try {
      this.socket.write(encodeWsFrame(0x9, Buffer.from('ping')));
    } catch (_e) {
      this._handleSocketClose();
    }
  }

  sendPong(payload) {
    if (this.closed || this.socket.destroyed) return;
    try {
      this.socket.write(encodeWsFrame(0xa, payload || Buffer.alloc(0)));
    } catch (_e) {
      this._handleSocketClose();
    }
  }

  close(code = 1000, reason = '') {
    if (this.closed) return;
    try {
      const reasonBuf = Buffer.from(String(reason || '').slice(0, 120), 'utf8');
      const payload = Buffer.alloc(2 + reasonBuf.length);
      payload.writeUInt16BE(code, 0);
      reasonBuf.copy(payload, 2);
      if (!this.socket.destroyed) {
        this.socket.write(encodeWsFrame(0x8, payload));
        this.socket.end();
      }
    } catch (_e) { /* ignore */ }
    this._handleSocketClose();
  }

  _handleSocketClose() {
    if (this.closed) return;
    this.closed = true;
    try {
      if (!this.socket.destroyed) this.socket.destroy();
    } catch (_e) { /* ignore */ }
    if (typeof this.onClose === 'function') {
      try { this.onClose(); } catch (_e) { /* ignore */ }
    }
  }

  _handleData(chunk) {
    if (this.closed) return;
    if (this._buffer.length + chunk.length > MAX_WS_FRAME_BYTES * 2) {
      this.close(1009, 'الرسالة أكبر من الحد المسموح.');
      return;
    }
    this._buffer = Buffer.concat([this._buffer, chunk]);

    while (this._buffer.length >= 2) {
      const byte0 = this._buffer[0];
      const byte1 = this._buffer[1];
      const fin = Boolean(byte0 & 0x80);
      const opcode = byte0 & 0x0f;
      const masked = Boolean(byte1 & 0x80);
      let payloadLen = byte1 & 0x7f;
      let offset = 2;

      // RFC 6455: client-to-server frames MUST be masked
      if (!masked) {
        this.close(1002, 'إطار WebSocket غير مقنّع.');
        return;
      }

      if (payloadLen === 126) {
        if (this._buffer.length < 4) return;
        payloadLen = this._buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this._buffer.length < 10) return;
        const bigLen = this._buffer.readBigUInt64BE(2);
        if (bigLen > BigInt(MAX_WS_FRAME_BYTES)) {
          this.close(1009, 'حجم الإطار يتجاوز الحد المسموح.');
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (payloadLen > MAX_WS_FRAME_BYTES) {
        this.close(1009, 'حجم الرسالة يتجاوز الحد المسموح.');
        return;
      }

      const frameTotal = offset + 4 + payloadLen;
      if (this._buffer.length < frameTotal) return;

      const maskKey = this._buffer.subarray(offset, offset + 4);
      const maskedPayload = this._buffer.subarray(offset + 4, frameTotal);
      this._buffer = this._buffer.subarray(frameTotal);

      const unmasked = Buffer.alloc(payloadLen);
      for (let i = 0; i < payloadLen; i += 1) {
        unmasked[i] = maskedPayload[i] ^ maskKey[i & 3];
      }

      this.isAlive = true;

      if (opcode === 0x8) {
        this.close(1000, 'إغلاق طبيعي');
        return;
      }
      if (opcode === 0x9) {
        this.sendPong(unmasked);
        continue;
      }
      if (opcode === 0xa) {
        this.isAlive = true;
        continue;
      }

      if (opcode === 0x1 || opcode === 0x2) {
        if (fin) {
          this._deliverPayload(opcode, unmasked);
        } else {
          this._fragmentOpcode = opcode;
          this._fragments = [unmasked];
        }
      } else if (opcode === 0x0) {
        if (this._fragments.length === 0) {
          this.close(1002, 'إطار متابعة غير متوقع.');
          return;
        }
        this._fragments.push(unmasked);
        const totalFragBytes = this._fragments.reduce((acc, b) => acc + b.length, 0);
        if (totalFragBytes > MAX_WS_FRAME_BYTES) {
          this.close(1009, 'الرسالة المجزأة أكبر من الحد المسموح.');
          return;
        }
        if (fin) {
          const fullBuf = Buffer.concat(this._fragments);
          const op = this._fragmentOpcode;
          this._fragments = [];
          this._fragmentOpcode = 0;
          this._deliverPayload(op, fullBuf);
        }
      } else {
        this.close(1003, 'نوع إطار غير مدعوم.');
        return;
      }
    }
  }

  _deliverPayload(opcode, buf) {
    if (opcode !== 0x1) return; // Text JSON protocol only
    if (typeof this.onMessage === 'function') {
      this.onMessage(buf.toString('utf8'));
    }
  }
}

// ============================================================================
// Chat Engine Factory (Stateful WebSocket Hub + SQLite Persistence)
// ============================================================================
function createChatEngine({ getDb, getAuthUserFromRequest, getClientIp, logger }) {
  // participantKey -> Set<WebSocketClient>
  const clientsByParticipant = new Map();
  // ip -> count
  const connectionsByIp = new Map();
  // Anti-spam tracking per participantKey
  const spamState = new Map();
  // DM request rate limit tracking per participantKey
  const dmRequestTimes = new Map();

  let heartbeatTimer = null;

  function db() {
    return getDb();
  }

  function getChatSettings() {
    const database = db();
    if (!database) {
      return {
        enabled: true,
        allowGuests: true,
        maxMessageLength: 600,
        rateLimitMax: 5,
        rateLimitWindowSec: 10,
        duplicateCooldownSec: 15
      };
    }
    return {
      enabled: getSetting(database, 'chat_enabled', '1') !== '0',
      allowGuests: getSetting(database, 'chat_allow_guests', '1') !== '0',
      maxMessageLength: Math.max(50, Math.min(2000, Number.parseInt(getSetting(database, 'chat_max_message_length', '600'), 10) || 600)),
      rateLimitMax: Math.max(2, Math.min(30, Number.parseInt(getSetting(database, 'chat_rate_limit_max', '5'), 10) || 5)),
      rateLimitWindowSec: Math.max(3, Math.min(120, Number.parseInt(getSetting(database, 'chat_rate_limit_window_sec', '10'), 10) || 10)),
      duplicateCooldownSec: Math.max(3, Math.min(120, Number.parseInt(getSetting(database, 'chat_duplicate_cooldown_sec', '15'), 10) || 15))
    };
  }

  function ensureParticipant(authUser, guestTokenRaw, ip = '') {
    const database = db();
    if (!database) return null;
    const now = Date.now();

    if (authUser && authUser.id) {
      const key = `user:${authUser.id}`;
      const existing = database.prepare('SELECT * FROM chat_participants WHERE participant_key = ?').get(key);
      const fallbackNick = sanitizeNickname(authUser.displayName || authUser.username, authUser.username || 'مستخدم');
      const avatarUrl = sanitizeAvatarUrl(authUser.avatarUrl || '');
      const role = authUser.role || 'user';

      if (!existing) {
        const presetList = Array.from(VALID_AVATAR_PRESETS);
        const defaultPreset = presetList[Number(authUser.id) % presetList.length];
        database.prepare(`
          INSERT INTO chat_participants (
            participant_key, user_id, guest_token, nickname, avatar_url, avatar_preset, role, presence_status, last_ip, last_seen_ms
          ) VALUES (?, ?, '', ?, ?, ?, ?, 'online', ?, ?)
        `).run(key, authUser.id, fallbackNick, avatarUrl, defaultPreset, role, String(ip || '').slice(0, 64), now);
      } else {
        // Keep role and account avatar synced while preserving custom chat nickname if user chose one
        const nextAvatar = avatarUrl || existing.avatar_url || '';
        database.prepare(`
          UPDATE chat_participants
          SET user_id = ?, role = ?, avatar_url = ?, last_ip = ?, last_seen_ms = ?
          WHERE participant_key = ?
        `).run(authUser.id, role, nextAvatar, String(ip || '').slice(0, 64), now, key);
      }
      return refreshMuteExpiry(database.prepare('SELECT * FROM chat_participants WHERE participant_key = ?').get(key));
    }

    // Guest participant on local LAN
    let token = String(guestTokenRaw || '').trim();
    if (!/^[a-f0-9]{24,64}$/i.test(token)) {
      token = crypto.randomBytes(16).toString('hex');
    }
    const key = `guest:${token}`;
    const existing = database.prepare('SELECT * FROM chat_participants WHERE participant_key = ?').get(key);
    if (!existing) {
      const shortNum = parseInt(token.slice(0, 4), 16) % 900 + 100;
      const presetList = Array.from(VALID_AVATAR_PRESETS);
      const preset = presetList[shortNum % presetList.length];
      database.prepare(`
        INSERT INTO chat_participants (
          participant_key, user_id, guest_token, nickname, avatar_url, avatar_preset, role, presence_status, last_ip, last_seen_ms
        ) VALUES (?, NULL, ?, ?, '', ?, 'guest', 'online', ?, ?)
      `).run(key, token, `ضيف ${shortNum}`, preset, String(ip || '').slice(0, 64), now);
    } else {
      database.prepare('UPDATE chat_participants SET last_ip = ?, last_seen_ms = ? WHERE participant_key = ?')
        .run(String(ip || '').slice(0, 64), now, key);
    }
    return refreshMuteExpiry(database.prepare('SELECT * FROM chat_participants WHERE participant_key = ?').get(key));
  }

  function refreshMuteExpiry(row) {
    if (!row) return null;
    if (Number(row.is_muted) === 1 && Number(row.muted_until_ms) > 0 && Date.now() >= Number(row.muted_until_ms)) {
      const database = db();
      if (database) {
        database.prepare("UPDATE chat_participants SET is_muted = 0, muted_until_ms = 0, mute_reason = '' WHERE participant_key = ?")
          .run(row.participant_key);
      }
      return { ...row, is_muted: 0, muted_until_ms: 0, mute_reason: '' };
    }
    return row;
  }

  function serializeParticipant(row, includePrivate = false) {
    if (!row) return null;
    const fresh = refreshMuteExpiry(row);
    const sockets = clientsByParticipant.get(fresh.participant_key);
    const isOnline = Boolean(sockets && sockets.size > 0);
    const out = {
      participantKey: fresh.participant_key,
      userId: fresh.user_id ? Number(fresh.user_id) : null,
      nickname: fresh.nickname || 'زائر',
      avatarUrl: sanitizeAvatarUrl(fresh.avatar_url || ''),
      avatarPreset: sanitizeAvatarPreset(fresh.avatar_preset || 'sky'),
      role: fresh.role || 'guest',
      presenceStatus: isOnline ? (fresh.presence_status || 'online') : 'offline',
      isOnline,
      isMuted: Boolean(fresh.is_muted),
      mutedUntilMs: Number(fresh.muted_until_ms || 0),
      muteReason: fresh.mute_reason || '',
      isBanned: Boolean(fresh.is_banned),
      banReason: fresh.ban_reason || '',
      lastSeenMs: Number(fresh.last_seen_ms || 0)
    };
    if (includePrivate && fresh.guest_token) {
      out.guestToken = fresh.guest_token;
    }
    return out;
  }

  function serializeMessage(row, viewerCanModerate = false) {
    const isDeleted = Boolean(row.is_deleted);
    const isHidden = Boolean(row.is_hidden);
    let displayBody = row.body;
    if (isDeleted) {
      displayBody = 'تم حذف هذه الرسالة بواسطة الإشراف.';
    } else if (isHidden && !viewerCanModerate) {
      displayBody = 'تم إخفاء هذه الرسالة بواسطة المشرف.';
    }
    return {
      id: Number(row.id),
      roomType: row.room_type,
      roomId: row.room_id,
      senderKey: row.sender_key,
      senderUserId: row.sender_user_id ? Number(row.sender_user_id) : null,
      senderName: row.sender_name,
      senderAvatarUrl: sanitizeAvatarUrl(row.sender_avatar_url || ''),
      senderAvatarPreset: sanitizeAvatarPreset(row.sender_avatar_preset || 'sky'),
      senderRole: row.sender_role || 'guest',
      body: displayBody,
      originalBody: viewerCanModerate && !isDeleted ? row.body : undefined,
      isHidden,
      hiddenBy: row.hidden_by || '',
      hiddenReason: row.hidden_reason || '',
      isDeleted,
      deletedBy: row.deleted_by || '',
      createdAtMs: Number(row.created_at_ms || 0),
      createdAt: row.created_at || ''
    };
  }

  function getOnlineParticipantsList() {
    const database = db();
    if (!database) return [];
    const list = [];
    for (const [pKey, sockSet] of clientsByParticipant.entries()) {
      if (!sockSet || sockSet.size === 0) continue;
      const row = database.prepare('SELECT * FROM chat_participants WHERE participant_key = ?').get(pKey);
      if (row && !row.is_banned) {
        list.push(serializeParticipant(row, false));
      }
    }
    // Sort: admins & moderators first, then alphabetical Arabic nickname
    const roleRank = { admin: 0, moderator: 1, editor: 2, contributor: 3, user: 4, guest: 5 };
    list.sort((a, b) => {
      const diff = (roleRank[a.role] ?? 9) - (roleRank[b.role] ?? 9);
      if (diff !== 0) return diff;
      return a.nickname.localeCompare(b.nickname, 'ar');
    });
    return list;
  }

  function broadcastAll(eventType, payloadBuilder) {
    for (const sockSet of clientsByParticipant.values()) {
      for (const client of sockSet) {
        const data = typeof payloadBuilder === 'function' ? payloadBuilder(client) : payloadBuilder;
        client.sendJson({ type: eventType, ...data });
      }
    }
  }

  function sendToParticipant(participantKey, eventType, payloadBuilder) {
    const sockSet = clientsByParticipant.get(participantKey);
    if (!sockSet || sockSet.size === 0) return 0;
    let delivered = 0;
    for (const client of sockSet) {
      const data = typeof payloadBuilder === 'function' ? payloadBuilder(client) : payloadBuilder;
      if (client.sendJson({ type: eventType, ...data })) delivered += 1;
    }
    return delivered;
  }

  function broadcastPresence() {
    const onlineUsers = getOnlineParticipantsList();
    broadcastAll('presence:update', {
      onlineCount: onlineUsers.length,
      onlineUsers
    });
  }

  function evaluateAntiSpam(participant, body) {
    // Admins & moderators are exempt from strict guest flood limits (still capped by maxMessageLength)
    if (participant.role === 'admin' || participant.role === 'moderator') {
      return { ok: true };
    }

    const cfg = getChatSettings();
    const now = Date.now();
    const windowMs = cfg.rateLimitWindowSec * 1000;
    const dupMs = cfg.duplicateCooldownSec * 1000;

    let st = spamState.get(participant.participant_key);
    if (!st) {
      st = { timestamps: [], recentMsgs: [], strikes: [] };
      spamState.set(participant.participant_key, st);
    }

    // Prune old entries
    st.timestamps = st.timestamps.filter((t) => now - t < windowMs);
    st.recentMsgs = st.recentMsgs.filter((m) => now - m.at < dupMs);
    st.strikes = st.strikes.filter((t) => now - t < 30000);

    const recordStrike = (reasonText, code) => {
      st.strikes.push(now);
      if (st.strikes.length >= 3) {
        // Automatic 60-second temporary cool-down mute to protect LAN chat room
        const cooldownMs = 60 * 1000;
        const until = now + cooldownMs;
        const database = db();
        if (database) {
          database.prepare(`
            UPDATE chat_participants
            SET is_muted = 1, muted_until_ms = ?, mute_reason = ?
            WHERE participant_key = ?
          `).run(until, 'كتم مؤقت تلقائي (دقيقة واحدة) بسبب تكرار الرسائل والإزعاج.', participant.participant_key);
          database.prepare(`
            INSERT INTO chat_moderation_logs (actor_name, actor_role, action, target_key, target_name, reason, duration_minutes, created_at_ms)
            VALUES ('نظام الحماية التلقائي', 'system', 'spam_auto_cooldown', ?, ?, ?, 1, ?)
          `).run(participant.participant_key, participant.nickname, reasonText, now);
        }
        sendToParticipant(participant.participant_key, 'moderation:status', {
          isMuted: true,
          mutedUntilMs: until,
          muteReason: 'كتم مؤقت تلقائي (دقيقة واحدة) بسبب تكرار الرسائل والإزعاج.',
          isBanned: false
        });
        return {
          ok: false,
          code: 'SPAM_AUTO_MUTED',
          message: 'تم تفعيل تهدئة تلقائية لمدة دقيقة بسبب تكرار الرسائل السريع.'
        };
      }
      return { ok: false, code, message: reasonText };
    };

    if (hasExcessiveCharFlood(body)) {
      return recordStrike('الرسالة تحتوي على تكرار مفرط لنفس الحرف. يرجى الكتابة بشكل واضح.', 'SPAM_CHAR_FLOOD');
    }

    if (st.timestamps.length >= cfg.rateLimitMax) {
      return recordStrike(
        `يرجى التمهل قليلاً! الحد الأقصى ${cfg.rateLimitMax} رسائل كل ${cfg.rateLimitWindowSec} ثوانٍ.`,
        'SPAM_RATE_LIMIT'
      );
    }

    const norm = normalizeForSpamComparison(body);
    if (norm && st.recentMsgs.some((m) => m.norm === norm)) {
      return recordStrike(
        'تم منع إرسال رسالة مكررة لحماية الدردشة من الإزعاج. يرجى الانتظار قليلاً.',
        'SPAM_DUPLICATE'
      );
    }

    st.timestamps.push(now);
    st.recentMsgs.push({ norm, at: now });
    return { ok: true };
  }

  function recordModerationLog({ actor, action, targetKey = '', targetName = '', messageId = null, reason = '', durationMinutes = 0 }) {
    const database = db();
    if (!database) return;
    const now = Date.now();
    database.prepare(`
      INSERT INTO chat_moderation_logs (
        actor_user_id, actor_name, actor_role, action, target_key, target_name, message_id, reason, duration_minutes, created_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      actor?.id || null,
      actor?.displayName || actor?.username || 'الإدارة',
      actor?.role || 'admin',
      action,
      targetKey,
      targetName,
      messageId,
      String(reason || '').slice(0, 240),
      Math.max(0, Number(durationMinutes) || 0),
      now
    );
    try {
      logActivity(database, actor?.username || 'admin', `chat:${action}`, `${targetName || targetKey} ${reason || ''}`.trim(), 'info');
    } catch (_e) { /* ignore */ }
  }

  // --------------------------------------------------------------------------
  // Core Operations (Shared by both WebSocket handlers and REST endpoints)
  // --------------------------------------------------------------------------
  function updateParticipantProfile(participant, { nickname, avatarPreset, avatarUrl, presenceStatus }) {
    const database = db();
    if (!database || !participant) return { ok: false, status: 400, message: 'مشارك غير صالح.' };

    const nextNick = nickname !== undefined
      ? sanitizeNickname(nickname, participant.nickname)
      : participant.nickname;
    const nextPreset = avatarPreset !== undefined
      ? sanitizeAvatarPreset(avatarPreset, participant.avatar_preset)
      : participant.avatar_preset;
    const nextAvatarUrl = avatarUrl !== undefined
      ? sanitizeAvatarUrl(avatarUrl)
      : participant.avatar_url;
    const nextStatus = presenceStatus !== undefined && VALID_PRESENCE_STATUSES.has(String(presenceStatus))
      ? String(presenceStatus)
      : participant.presence_status;

    database.prepare(`
      UPDATE chat_participants
      SET nickname = ?, avatar_preset = ?, avatar_url = ?, presence_status = ?, last_seen_ms = ?
      WHERE participant_key = ?
    `).run(nextNick, nextPreset, nextAvatarUrl, nextStatus, Date.now(), participant.participant_key);

    const updated = database.prepare('SELECT * FROM chat_participants WHERE participant_key = ?').get(participant.participant_key);
    broadcastPresence();
    return { ok: true, participant: serializeParticipant(updated, true) };
  }

  function sendMessage(participant, { roomType = 'public', roomId = 'public', body }) {
    const database = db();
    if (!database || !participant) return { ok: false, status: 400, code: 'INVALID_SENDER', message: 'تعذر التحقق من هوية المرسل.' };

    const cfg = getChatSettings();
    if (!cfg.enabled && participant.role !== 'admin') {
      return { ok: false, status: 403, code: 'CHAT_DISABLED', message: 'الدردشة معطلة مؤقتاً من قبل الإدارة.' };
    }

    const fresh = refreshMuteExpiry(
      database.prepare('SELECT * FROM chat_participants WHERE participant_key = ?').get(participant.participant_key)
    );
    if (!fresh) return { ok: false, status: 404, code: 'NOT_FOUND', message: 'المشارك غير موجود.' };

    if (fresh.is_banned) {
      return {
        ok: false,
        status: 403,
        code: 'CHAT_BANNED',
        message: fresh.ban_reason ? `تم حظرك من الدردشة: ${fresh.ban_reason}` : 'تم حظرك من الدردشة بواسطة الإدارة.'
      };
    }

    if (fresh.is_muted) {
      const remainingSec = fresh.muted_until_ms > 0
        ? Math.max(1, Math.ceil((Number(fresh.muted_until_ms) - Date.now()) / 1000))
        : 0;
      const suffix = remainingSec > 0 ? ` (المتبقي ${remainingSec} ثانية)` : ' (كتم دائم حتى فك الكتم)';
      return {
        ok: false,
        status: 403,
        code: 'CHAT_MUTED',
        message: `${fresh.mute_reason || 'أنت مكتوم حالياً ولا يمكنك إرسال رسائل.'}${suffix}`
      };
    }

    const cleanBody = sanitizeChatBody(body, cfg.maxMessageLength);
    if (!cleanBody) {
      return { ok: false, status: 400, code: 'EMPTY_MESSAGE', message: 'لا يمكن إرسال رسالة فارغة.' };
    }

    // Verify private room authorization BEFORE anti-spam consumes rate tokens
    let targetRoomType = roomType === 'private' ? 'private' : 'public';
    let targetRoomId = 'public';
    let privateRoom = null;

    if (targetRoomType === 'private') {
      const dmNumericId = Number.parseInt(String(roomId).replace(/^dm:/, ''), 10);
      if (!Number.isInteger(dmNumericId) || dmNumericId <= 0) {
        return { ok: false, status: 400, code: 'INVALID_ROOM', message: 'معرّف المحادثة الخاصة غير صالح.' };
      }
      privateRoom = database.prepare('SELECT * FROM chat_private_rooms WHERE id = ?').get(dmNumericId);
      if (!privateRoom) {
        return { ok: false, status: 404, code: 'ROOM_NOT_FOUND', message: 'المحادثة الخاصة غير موجودة.' };
      }
      if (privateRoom.requester_key !== fresh.participant_key && privateRoom.recipient_key !== fresh.participant_key) {
        return { ok: false, status: 403, code: 'FORBIDDEN_ROOM', message: 'ليست لديك صلاحية الوصول إلى هذه المحادثة الخاصة.' };
      }
      if (privateRoom.status !== 'accepted') {
        return { ok: false, status: 403, code: 'DM_NOT_ACCEPTED', message: 'يجب قبول طلب المحادثة الخاصة أولاً قبل إرسال الرسائل.' };
      }
      targetRoomId = `dm:${privateRoom.id}`;
    }

    const spamCheck = evaluateAntiSpam(fresh, cleanBody);
    if (!spamCheck.ok) {
      return { ok: false, status: 429, code: spamCheck.code, message: spamCheck.message };
    }

    const now = Date.now();
    const res = database.prepare(`
      INSERT INTO chat_messages (
        room_type, room_id, sender_key, sender_user_id, sender_name,
        sender_avatar_url, sender_avatar_preset, sender_role, body, created_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      targetRoomType,
      targetRoomId,
      fresh.participant_key,
      fresh.user_id || null,
      fresh.nickname,
      fresh.avatar_url || '',
      fresh.avatar_preset || 'sky',
      fresh.role || 'guest',
      cleanBody,
      now
    );

    const saved = database.prepare('SELECT * FROM chat_messages WHERE id = ?').get(res.lastInsertRowid);

    if (targetRoomType === 'public') {
      broadcastAll('chat:message', (client) => ({
        message: serializeMessage(saved, canModerateChat(client.authUser))
      }));
    } else if (privateRoom) {
      // Strictly deliver ONLY to the two participants of this private room!
      const participants = [privateRoom.requester_key, privateRoom.recipient_key];
      for (const pKey of participants) {
        sendToParticipant(pKey, 'chat:message', (client) => ({
          message: serializeMessage(saved, canModerateChat(client.authUser))
        }));
      }
      database.prepare('UPDATE chat_private_rooms SET updated_at_ms = ? WHERE id = ?').run(now, privateRoom.id);
    }

    return { ok: true, message: serializeMessage(saved, fresh.role === 'admin' || fresh.role === 'moderator') };
  }

  function requestPrivateChat(requester, targetKey) {
    const database = db();
    if (!database || !requester) return { ok: false, status: 400, message: 'طلب غير صالح.' };

    const freshReq = refreshMuteExpiry(
      database.prepare('SELECT * FROM chat_participants WHERE participant_key = ?').get(requester.participant_key)
    );
    if (!freshReq) return { ok: false, status: 404, message: 'المشارك غير موجود.' };
    if (freshReq.is_banned) return { ok: false, status: 403, message: 'حسابك محظور من الدردشة.' };
    if (freshReq.is_muted) return { ok: false, status: 403, message: 'لا يمكنك إرسال طلبات محادثة أثناء الكتم.' };

    const cleanTarget = String(targetKey || '').trim();
    if (!cleanTarget || cleanTarget === freshReq.participant_key) {
      return { ok: false, status: 400, message: 'لا يمكنك بدء محادثة خاصة مع نفسك.' };
    }

    const targetRow = database.prepare('SELECT * FROM chat_participants WHERE participant_key = ?').get(cleanTarget);
    if (!targetRow || targetRow.is_banned) {
      return { ok: false, status: 404, message: 'المستخدم المستهدف غير متاح حالياً.' };
    }

    // Throttle DM requests (max 5 per 60s)
    const now = Date.now();
    const history = (dmRequestTimes.get(freshReq.participant_key) || []).filter((t) => now - t < 60000);
    if (history.length >= 5 && freshReq.role !== 'admin' && freshReq.role !== 'moderator') {
      return { ok: false, status: 429, message: 'لقد أرسلت عدة طلبات محادثة بسرعة. يرجى الانتظار قليلاً.' };
    }

    const roomKey = buildCanonicalDmRoomKey(freshReq.participant_key, cleanTarget);
    const existing = database.prepare('SELECT * FROM chat_private_rooms WHERE room_key = ?').get(roomKey);

    let roomRow;
    if (existing) {
      if (existing.status === 'accepted') {
        return { ok: true, alreadyAccepted: true, room: serializePrivateRoom(existing, freshReq.participant_key) };
      }
      if (existing.status === 'pending') {
        // If the OTHER user had already requested us, auto-accept!
        if (existing.recipient_key === freshReq.participant_key) {
          database.prepare("UPDATE chat_private_rooms SET status = 'accepted', updated_at_ms = ? WHERE id = ?")
            .run(now, existing.id);
          roomRow = database.prepare('SELECT * FROM chat_private_rooms WHERE id = ?').get(existing.id);
          sendToParticipant(freshReq.participant_key, 'dm:updated', {
            room: serializePrivateRoom(roomRow, freshReq.participant_key)
          });
          sendToParticipant(cleanTarget, 'dm:updated', {
            room: serializePrivateRoom(roomRow, cleanTarget)
          });
          return { ok: true, room: serializePrivateRoom(roomRow, freshReq.participant_key) };
        }
        return { ok: true, alreadyPending: true, room: serializePrivateRoom(existing, freshReq.participant_key) };
      }
      // Previously rejected -> allow re-request
      database.prepare(`
        UPDATE chat_private_rooms
        SET requester_key = ?, recipient_key = ?, status = 'pending', updated_at_ms = ?
        WHERE id = ?
      `).run(freshReq.participant_key, cleanTarget, now, existing.id);
      roomRow = database.prepare('SELECT * FROM chat_private_rooms WHERE id = ?').get(existing.id);
    } else {
      const ins = database.prepare(`
        INSERT INTO chat_private_rooms (room_key, requester_key, recipient_key, status, created_at_ms, updated_at_ms)
        VALUES (?, ?, ?, 'pending', ?, ?)
      `).run(roomKey, freshReq.participant_key, cleanTarget, now, now);
      roomRow = database.prepare('SELECT * FROM chat_private_rooms WHERE id = ?').get(ins.lastInsertRowid);
    }

    history.push(now);
    dmRequestTimes.set(freshReq.participant_key, history);

    sendToParticipant(cleanTarget, 'dm:request', {
      room: serializePrivateRoom(roomRow, cleanTarget)
    });
    sendToParticipant(freshReq.participant_key, 'dm:updated', {
      room: serializePrivateRoom(roomRow, freshReq.participant_key)
    });

    return { ok: true, room: serializePrivateRoom(roomRow, freshReq.participant_key) };
  }

  function respondPrivateChat(responder, roomId, decision) {
    const database = db();
    if (!database || !responder) return { ok: false, status: 400, message: 'طلب غير صالح.' };

    const numericId = Number.parseInt(roomId, 10);
    if (!Number.isInteger(numericId) || numericId <= 0) {
      return { ok: false, status: 400, message: 'معرّف الطلب غير صالح.' };
    }

    const room = database.prepare('SELECT * FROM chat_private_rooms WHERE id = ?').get(numericId);
    if (!room) return { ok: false, status: 404, message: 'طلب المحادثة غير موجود.' };

    if (room.recipient_key !== responder.participant_key) {
      return { ok: false, status: 403, message: 'فقط المستلم يمكنه قبول أو رفض طلب المحادثة الخاصة.' };
    }

    const cleanDecision = String(decision || '').trim().toLowerCase();
    if (cleanDecision !== 'accept' && cleanDecision !== 'reject') {
      return { ok: false, status: 400, message: 'القرار يجب أن يكون accept أو reject.' };
    }

    const nextStatus = cleanDecision === 'accept' ? 'accepted' : 'rejected';
    const now = Date.now();
    database.prepare('UPDATE chat_private_rooms SET status = ?, updated_at_ms = ? WHERE id = ?')
      .run(nextStatus, now, room.id);

    const updated = database.prepare('SELECT * FROM chat_private_rooms WHERE id = ?').get(room.id);

    sendToParticipant(updated.requester_key, 'dm:updated', {
      room: serializePrivateRoom(updated, updated.requester_key),
      decision: nextStatus
    });
    sendToParticipant(updated.recipient_key, 'dm:updated', {
      room: serializePrivateRoom(updated, updated.recipient_key),
      decision: nextStatus
    });

    return { ok: true, room: serializePrivateRoom(updated, responder.participant_key) };
  }

  function serializePrivateRoom(roomRow, viewerKey) {
    const database = db();
    const otherKey = roomRow.requester_key === viewerKey ? roomRow.recipient_key : roomRow.requester_key;
    const otherRow = database
      ? database.prepare('SELECT * FROM chat_participants WHERE participant_key = ?').get(otherKey)
      : null;
    const lastMsg = database && roomRow.status === 'accepted'
      ? database.prepare(`
          SELECT body, sender_name, created_at_ms, is_deleted, is_hidden
          FROM chat_messages
          WHERE room_type = 'private' AND room_id = ?
          ORDER BY id DESC LIMIT 1
        `).get(`dm:${roomRow.id}`)
      : null;

    return {
      id: Number(roomRow.id),
      roomId: `dm:${roomRow.id}`,
      status: roomRow.status,
      direction: roomRow.requester_key === viewerKey ? 'outgoing' : 'incoming',
      requesterKey: roomRow.requester_key,
      recipientKey: roomRow.recipient_key,
      peer: otherRow ? serializeParticipant(otherRow, false) : {
        participantKey: otherKey,
        nickname: 'مستخدم',
        avatarUrl: '',
        avatarPreset: 'sky',
        role: 'guest',
        presenceStatus: 'offline',
        isOnline: false
      },
      lastMessagePreview: lastMsg
        ? (lastMsg.is_deleted ? 'رسالة محذوفة' : (lastMsg.is_hidden ? 'رسالة مخفية' : String(lastMsg.body || '').slice(0, 60)))
        : '',
      updatedAtMs: Number(roomRow.updated_at_ms || roomRow.created_at_ms || 0)
    };
  }

  function listPrivateRoomsForParticipant(participantKey) {
    const database = db();
    if (!database || !participantKey) return [];
    const rows = database.prepare(`
      SELECT * FROM chat_private_rooms
      WHERE requester_key = ? OR recipient_key = ?
      ORDER BY updated_at_ms DESC, id DESC
    `).all(participantKey, participantKey);
    return rows.map((r) => serializePrivateRoom(r, participantKey));
  }

  function getRoomMessages(participant, authUser, { roomType = 'public', roomId = 'public', limit = 80 } = {}) {
    const database = db();
    if (!database) return { ok: false, status: 500, message: 'قاعدة البيانات غير متاحة.' };
    const safeLimit = Math.max(1, Math.min(200, Number.parseInt(limit, 10) || 80));
    const viewerCanMod = canModerateChat(authUser);

    if (roomType === 'private') {
      const dmNumericId = Number.parseInt(String(roomId).replace(/^dm:/, ''), 10);
      if (!Number.isInteger(dmNumericId) || dmNumericId <= 0) {
        return { ok: false, status: 400, message: 'معرّف المحادثة الخاصة غير صالح.' };
      }
      const room = database.prepare('SELECT * FROM chat_private_rooms WHERE id = ?').get(dmNumericId);
      if (!room) return { ok: false, status: 404, message: 'المحادثة الخاصة غير موجودة.' };
      if (!participant || (room.requester_key !== participant.participant_key && room.recipient_key !== participant.participant_key)) {
        return { ok: false, status: 403, message: 'ليست لديك صلاحية قراءة هذه المحادثة الخاصة.' };
      }
      if (room.status !== 'accepted') {
        return { ok: false, status: 403, message: 'لم يتم قبول طلب المحادثة الخاصة بعد.' };
      }
      const rows = database.prepare(`
        SELECT * FROM chat_messages
        WHERE room_type = 'private' AND room_id = ?
        ORDER BY id DESC LIMIT ?
      `).all(`dm:${room.id}`, safeLimit).reverse();
      return { ok: true, messages: rows.map((r) => serializeMessage(r, viewerCanMod)) };
    }

    const rows = database.prepare(`
      SELECT * FROM chat_messages
      WHERE room_type = 'public' AND room_id = 'public'
      ORDER BY id DESC LIMIT ?
    `).all(safeLimit).reverse();
    return { ok: true, messages: rows.map((r) => serializeMessage(r, viewerCanMod)) };
  }

  function moderateMessage(authUser, messageId, action, reason = '') {
    if (!canModerateChat(authUser)) {
      return { ok: false, status: 403, message: 'تتطلب هذه العملية صلاحية الإشراف أو الإدارة.' };
    }
    const database = db();
    if (!database) return { ok: false, status: 500, message: 'قاعدة البيانات غير جاهزة.' };

    const id = Number.parseInt(messageId, 10);
    if (!Number.isInteger(id) || id <= 0) return { ok: false, status: 400, message: 'معرّف الرسالة غير صالح.' };

    const msg = database.prepare('SELECT * FROM chat_messages WHERE id = ?').get(id);
    if (!msg) return { ok: false, status: 404, message: 'الرسالة غير موجودة.' };

    const cleanAction = String(action || '').trim().toLowerCase();
    const actorLabel = authUser.displayName || authUser.username || 'الإدارة';
    const cleanReason = String(reason || '').trim().slice(0, 200);

    if (cleanAction === 'hide') {
      database.prepare('UPDATE chat_messages SET is_hidden = 1, hidden_by = ?, hidden_reason = ? WHERE id = ?')
        .run(actorLabel, cleanReason, id);
      recordModerationLog({ actor: authUser, action: 'hide_message', targetKey: msg.sender_key, targetName: msg.sender_name, messageId: id, reason: cleanReason });
    } else if (cleanAction === 'unhide') {
      database.prepare("UPDATE chat_messages SET is_hidden = 0, hidden_by = '', hidden_reason = '' WHERE id = ?")
        .run(id);
      recordModerationLog({ actor: authUser, action: 'unhide_message', targetKey: msg.sender_key, targetName: msg.sender_name, messageId: id, reason: cleanReason });
    } else if (cleanAction === 'delete') {
      database.prepare("UPDATE chat_messages SET is_deleted = 1, deleted_by = ?, body = '' WHERE id = ?")
        .run(actorLabel, id);
      recordModerationLog({ actor: authUser, action: 'delete_message', targetKey: msg.sender_key, targetName: msg.sender_name, messageId: id, reason: cleanReason });
    } else {
      return { ok: false, status: 400, message: 'إجراء الإشراف غير صالح (hide / unhide / delete).' };
    }

    const updated = database.prepare('SELECT * FROM chat_messages WHERE id = ?').get(id);

    if (updated.room_type === 'public') {
      broadcastAll('message:moderated', (client) => ({
        action: cleanAction,
        message: serializeMessage(updated, canModerateChat(client.authUser))
      }));
    } else {
      const dmNum = Number.parseInt(String(updated.room_id).replace(/^dm:/, ''), 10);
      const room = Number.isInteger(dmNum)
        ? database.prepare('SELECT requester_key, recipient_key FROM chat_private_rooms WHERE id = ?').get(dmNum)
        : null;
      if (room) {
        for (const pKey of [room.requester_key, room.recipient_key]) {
          sendToParticipant(pKey, 'message:moderated', (client) => ({
            action: cleanAction,
            message: serializeMessage(updated, canModerateChat(client.authUser))
          }));
        }
      }
    }

    return { ok: true, message: serializeMessage(updated, true) };
  }

  function moderateParticipant(authUser, { targetKey, action, durationMinutes = 0, reason = '' }) {
    if (!canModerateChat(authUser)) {
      return { ok: false, status: 403, message: 'تتطلب هذه العملية صلاحية الإشراف أو الإدارة.' };
    }
    const database = db();
    if (!database) return { ok: false, status: 500, message: 'قاعدة البيانات غير جاهزة.' };

    const cleanKey = String(targetKey || '').trim();
    if (!cleanKey) return { ok: false, status: 400, message: 'يجب تحديد المستخدم المستهدف.' };

    const target = database.prepare('SELECT * FROM chat_participants WHERE participant_key = ?').get(cleanKey);
    if (!target) return { ok: false, status: 404, message: 'المستخدم غير موجود في الدردشة.' };

    // Prevent self-ban/mute and prevent moderators from muting/banning administrators
    if (authUser.id && target.user_id && Number(authUser.id) === Number(target.user_id)) {
      return { ok: false, status: 400, message: 'لا يمكنك تطبيق إجراء الكتم أو الحظر على حسابك الشخصي.' };
    }
    if (target.role === 'admin' && authUser.role !== 'admin') {
      return { ok: false, status: 403, message: 'لا يمكن للمشرف كتم أو حظر مدير النظام.' };
    }
    if (target.role === 'moderator' && authUser.role !== 'admin') {
      return { ok: false, status: 403, message: 'فقط مدير النظام يمكنه كتم أو حظر مشرف آخر.' };
    }

    const cleanAction = String(action || '').trim().toLowerCase();
    const cleanReason = String(reason || '').trim().slice(0, 200);
    const actorLabel = authUser.displayName || authUser.username || 'الإدارة';
    const mins = Math.max(0, Math.min(43200, Number.parseInt(durationMinutes, 10) || 0));

    if (cleanAction === 'mute') {
      const untilMs = mins > 0 ? Date.now() + mins * 60 * 1000 : 0;
      database.prepare('UPDATE chat_participants SET is_muted = 1, muted_until_ms = ?, mute_reason = ? WHERE participant_key = ?')
        .run(untilMs, cleanReason || 'تم الكتم بواسطة الإشراف.', cleanKey);
      recordModerationLog({ actor: authUser, action: 'mute_user', targetKey: cleanKey, targetName: target.nickname, reason: cleanReason, durationMinutes: mins });
      sendToParticipant(cleanKey, 'moderation:status', {
        isMuted: true,
        mutedUntilMs: untilMs,
        muteReason: cleanReason || 'تم الكتم بواسطة الإشراف.',
        isBanned: Boolean(target.is_banned)
      });
    } else if (cleanAction === 'unmute') {
      database.prepare("UPDATE chat_participants SET is_muted = 0, muted_until_ms = 0, mute_reason = '' WHERE participant_key = ?")
        .run(cleanKey);
      recordModerationLog({ actor: authUser, action: 'unmute_user', targetKey: cleanKey, targetName: target.nickname, reason: cleanReason });
      sendToParticipant(cleanKey, 'moderation:status', {
        isMuted: false,
        mutedUntilMs: 0,
        muteReason: '',
        isBanned: Boolean(target.is_banned)
      });
    } else if (cleanAction === 'ban') {
      database.prepare('UPDATE chat_participants SET is_banned = 1, ban_reason = ?, banned_by = ? WHERE participant_key = ?')
        .run(cleanReason || 'تم الحظر بواسطة الإشراف.', actorLabel, cleanKey);
      recordModerationLog({ actor: authUser, action: 'ban_user', targetKey: cleanKey, targetName: target.nickname, reason: cleanReason });
      // Immediately notify and disconnect all open WebSocket connections of the banned user!
      const sockSet = clientsByParticipant.get(cleanKey);
      if (sockSet) {
        for (const client of Array.from(sockSet)) {
          client.sendJson({
            type: 'moderation:banned',
            reason: cleanReason || 'تم حظرك من الدردشة بواسطة الإدارة.'
          });
          client.close(4003, 'تم الحظر من الدردشة');
        }
      }
    } else if (cleanAction === 'unban') {
      database.prepare("UPDATE chat_participants SET is_banned = 0, ban_reason = '', banned_by = '' WHERE participant_key = ?")
        .run(cleanKey);
      recordModerationLog({ actor: authUser, action: 'unban_user', targetKey: cleanKey, targetName: target.nickname, reason: cleanReason });
    } else {
      return { ok: false, status: 400, message: 'إجراء غير صالح (mute / unmute / ban / unban).' };
    }

    const updated = database.prepare('SELECT * FROM chat_participants WHERE participant_key = ?').get(cleanKey);
    broadcastPresence();
    return { ok: true, participant: serializeParticipant(updated, false) };
  }

  // --------------------------------------------------------------------------
  // WebSocket Upgrade & Message Dispatcher
  // --------------------------------------------------------------------------
  function handleUpgrade(req, socket, head) {
    socket.on('error', () => {
      if (!socket.destroyed) {
        try { socket.destroy(); } catch (_e) {}
      }
    });
    const urlObj = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    if (urlObj.pathname !== '/ws/chat') {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    if (!isOriginAllowedForUpgrade(req)) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const wsKey = String(req.headers['sec-websocket-key'] || '').trim();
    const upgradeHeader = String(req.headers.upgrade || '').toLowerCase();
    if (!wsKey || upgradeHeader !== 'websocket') {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const ip = typeof getClientIp === 'function' ? getClientIp(req) : (req.socket?.remoteAddress || '');
    const ipCount = connectionsByIp.get(ip) || 0;
    if (ipCount >= MAX_CONNECTIONS_PER_IP) {
      socket.write('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const cfg = getChatSettings();
    const authUser = typeof getAuthUserFromRequest === 'function' ? getAuthUserFromRequest(req) : null;
    if (!cfg.enabled && (!authUser || authUser.role !== 'admin')) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    if (!authUser && !cfg.allowGuests) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const guestToken = urlObj.searchParams.get('guestToken') || '';
    const participant = ensureParticipant(authUser, guestToken, ip);
    if (!participant) {
      socket.write('HTTP/1.1 500 Internal Server Error\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    if (participant.is_banned) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    // Complete RFC 6455 Handshake
    const acceptKey = crypto.createHash('sha1').update(wsKey + WS_GUID).digest('base64');
    const responseHeaders = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${acceptKey}`,
      '\r\n'
    ].join('\r\n');
    socket.write(responseHeaders);

    const client = new WebSocketClient(socket, {
      ip,
      participantKey: participant.participant_key,
      authUser
    });

    if (!clientsByParticipant.has(participant.participant_key)) {
      clientsByParticipant.set(participant.participant_key, new Set());
    }
    clientsByParticipant.get(participant.participant_key).add(client);
    connectionsByIp.set(ip, ipCount + 1);

    client.onClose = () => {
      const set = clientsByParticipant.get(client.participantKey);
      if (set) {
        set.delete(client);
        if (set.size === 0) clientsByParticipant.delete(client.participantKey);
      }
      const currIpCount = connectionsByIp.get(ip) || 1;
      if (currIpCount <= 1) connectionsByIp.delete(ip);
      else connectionsByIp.set(ip, currIpCount - 1);
      broadcastPresence();
    };

    client.onMessage = (rawText) => {
      handleClientWsMessage(client, rawText);
    };

    // Process any extra bytes sent immediately with the upgrade request
    if (head && head.length > 0) {
      client._handleData(head);
    }

    // Send initial hello snapshot directly to this client
    const fresh = db()?.prepare('SELECT * FROM chat_participants WHERE participant_key = ?').get(participant.participant_key) || participant;
    const onlineUsers = getOnlineParticipantsList();
    client.sendJson({
      type: 'chat:welcome',
      me: serializeParticipant(fresh, true),
      canModerate: canModerateChat(authUser),
      onlineCount: onlineUsers.length,
      onlineUsers,
      privateRooms: listPrivateRoomsForParticipant(fresh.participant_key),
      settings: cfg
    });

    // Notify everyone of updated online list
    broadcastPresence();
  }

  function handleClientWsMessage(client, rawText) {
    let msg;
    try {
      msg = JSON.parse(rawText);
    } catch (_e) {
      client.sendJson({ type: 'chat:error', code: 'INVALID_JSON', message: 'تنسيق الرسالة غير صالح.' });
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    const database = db();
    if (!database) return;
    const participant = database.prepare('SELECT * FROM chat_participants WHERE participant_key = ?').get(client.participantKey);
    if (!participant) return;

    const eventType = String(msg.type || '').trim();

    if (eventType === 'ping') {
      client.sendJson({ type: 'pong', ts: Date.now() });
      return;
    }

    if (eventType === 'chat:send') {
      const result = sendMessage(participant, {
        roomType: msg.roomType === 'private' ? 'private' : 'public',
        roomId: msg.roomId || 'public',
        body: msg.body
      });
      if (!result.ok) {
        client.sendJson({
          type: 'chat:error',
          code: result.code || 'SEND_FAILED',
          message: result.message,
          clientNonce: msg.clientNonce || ''
        });
      }
      return;
    }

    if (eventType === 'profile:update') {
      const result = updateParticipantProfile(participant, {
        nickname: msg.nickname,
        avatarPreset: msg.avatarPreset,
        presenceStatus: msg.presenceStatus
      });
      if (result.ok) {
        sendToParticipant(participant.participant_key, 'profile:updated', { me: result.participant });
      }
      return;
    }

    if (eventType === 'dm:request') {
      const result = requestPrivateChat(participant, msg.targetKey);
      if (!result.ok) {
        client.sendJson({ type: 'chat:error', code: 'DM_REQUEST_FAILED', message: result.message });
      }
      return;
    }

    if (eventType === 'dm:respond') {
      const result = respondPrivateChat(participant, msg.roomId, msg.decision);
      if (!result.ok) {
        client.sendJson({ type: 'chat:error', code: 'DM_RESPOND_FAILED', message: result.message });
      }
      return;
    }

    if (eventType === 'mod:message') {
      const result = moderateMessage(client.authUser, msg.messageId, msg.action, msg.reason);
      if (!result.ok) {
        client.sendJson({ type: 'chat:error', code: 'MOD_DENIED', message: result.message });
      }
      return;
    }

    if (eventType === 'mod:user') {
      const result = moderateParticipant(client.authUser, {
        targetKey: msg.targetKey,
        action: msg.action,
        durationMinutes: msg.durationMinutes,
        reason: msg.reason
      });
      if (!result.ok) {
        client.sendJson({ type: 'chat:error', code: 'MOD_DENIED', message: result.message });
      }
    }
  }

  function startHeartbeat() {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    heartbeatTimer = setInterval(() => {
      for (const sockSet of clientsByParticipant.values()) {
        for (const client of Array.from(sockSet)) {
          if (!client.isAlive) {
            client.close(1001, 'انتهت مهلة الاتصال');
            continue;
          }
          client.isAlive = false;
          client.sendPing();
        }
      }
    }, HEARTBEAT_INTERVAL_MS);
    if (typeof heartbeatTimer.unref === 'function') heartbeatTimer.unref();
  }

  function closeAll() {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    for (const sockSet of clientsByParticipant.values()) {
      for (const client of Array.from(sockSet)) {
        client.close(1001, 'إيقاف السيرفر');
      }
    }
    clientsByParticipant.clear();
    connectionsByIp.clear();
    spamState.clear();
    dmRequestTimes.clear();
  }

  function getStats() {
    let activeSockets = 0;
    for (const s of clientsByParticipant.values()) activeSockets += s.size;
    return {
      onlineUsers: clientsByParticipant.size,
      activeSockets
    };
  }

  function broadcastSystemEvent(eventType, payload = {}, { targetUserId = null, targetRole = '' } = {}) {
    let delivered = 0;
    for (const sockSet of clientsByParticipant.values()) {
      for (const client of sockSet) {
        if (targetUserId !== null && targetUserId !== undefined) {
          if (!client.authUser || Number(client.authUser.id) !== Number(targetUserId)) continue;
        }
        if (targetRole) {
          if (!client.authUser || String(client.authUser.role || '') !== String(targetRole)) continue;
        }
        if (client.sendJson({ type: eventType, ...payload })) delivered += 1;
      }
    }
    return delivered;
  }

  startHeartbeat();

  return {
    handleUpgrade,
    closeAll,
    getStats,
    broadcastSystemEvent,
    getChatSettings,
    ensureParticipant,
    serializeParticipant,
    serializeMessage,
    getOnlineParticipantsList,
    listPrivateRoomsForParticipant,
    getRoomMessages,
    updateParticipantProfile,
    sendMessage,
    requestPrivateChat,
    respondPrivateChat,
    moderateMessage,
    moderateParticipant,
    canModerateChat
  };
}

module.exports = {
  VALID_AVATAR_PRESETS,
  VALID_PRESENCE_STATUSES,
  sanitizeNickname,
  sanitizeAvatarPreset,
  sanitizeAvatarUrl,
  sanitizeChatBody,
  hasExcessiveCharFlood,
  canModerateChat,
  createChatEngine
};
