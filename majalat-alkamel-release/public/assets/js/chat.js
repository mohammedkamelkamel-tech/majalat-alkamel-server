'use strict';

/**
 * مجلة الكامل — المرحلة الحادية عشرة: الدردشة والتفاعل الفوري عبر WebSocket
 * • غرفة دردشة عامة + محادثات خاصة (1-to-1) مع طلبات القبول/الرفض
 * • أسماء مستعارة وصور شخصية + حالة الاتصال + قائمة المتصلين الفورية
 * • لوحة رموز تعبيرية مدمجة بدون إنترنت + أدوات الإشراف (إخفاء/حذف/كتم/حظر)
 * • عرض آمن بالكامل عبر textContent (بدون innerHTML)
 */
(function () {
  const GUEST_TOKEN_KEY = 'alkamel_chat_guest_token_v1';

  const AVATAR_PRESETS = [
    { id: 'sky', label: 'أزرق سماوي' },
    { id: 'emerald', label: 'أخضر زمردي' },
    { id: 'amber', label: 'ذهبي' },
    { id: 'rose', label: 'وردي' },
    { id: 'violet', label: 'بنفسجي' },
    { id: 'cyan', label: 'سماوي' },
    { id: 'indigo', label: 'نيلي' },
    { id: 'coral', label: 'مرجاني' }
  ];

  const EMOJI_GROUPS = [
    {
      label: 'وجوه ومشاعر',
      items: ['😀', '😄', '😁', '😂', '🤣', '😊', '😍', '🥰', '😎', '🤩', '🥳', '🤔', '😮', '😢', '😭', '😡', '🙏', '🤝']
    },
    {
      label: 'تفاعلات',
      items: ['👍', '👎', '👏', '🙌', '🔥', '❤️', '💙', '💚', '⭐', '✨', '🎉', '🎊', '💯', '✅', '⚡', '🏆', '💡', '🚀']
    },
    {
      label: 'استراحة وأفلام',
      items: ['🎬', '🍿', '🎥', '📺', '🎧', '🎵', '📚', '📰', '📷', '🎮', '💻', '📱', '🌐', '☕', '🌙', '☀️', '💬', '📌']
    }
  ];

  const ROLE_LABELS = {
    admin: 'مدير',
    moderator: 'مشرف',
    editor: 'محرر',
    contributor: 'مساهم',
    user: 'عضو',
    guest: 'ضيف'
  };

  const STATUS_LABELS = {
    online: 'متصل',
    busy: 'مشغول',
    away: 'بعيد',
    offline: 'غير متصل'
  };

  const state = {
    open: false,
    ws: null,
    wsStatus: 'disconnected', // connecting | connected | reconnecting | disconnected | banned
    reconnectAttempts: 0,
    reconnectTimer: null,
    pingTimer: null,
    guestToken: '',
    me: null,
    canModerate: false,
    settings: {},
    onlineUsers: [],
    privateRooms: [],
    activeRoomType: 'public', // 'public' | 'private'
    activeRoomId: 'public',
    messagesByRoom: new Map(),
    unreadByRoom: new Map(),
    mobileTab: 'chat', // 'chat' | 'rooms' | 'online'
    profilePanelOpen: false,
    emojiOpen: false,
    selectedEmojiGroup: 0,
    bannedMessage: '',
    bootstrapped: false
  };

  const dom = {};

  function getEl(id) {
    return document.getElementById(id);
  }

  function cacheDom() {
    dom.openBtn = getEl('openChatBtn');
    dom.topOnlineBadge = getEl('chatTopOnlineBadge');
    dom.topUnreadBadge = getEl('chatTopUnreadBadge');
    dom.modal = getEl('chatModal');
    dom.closeBtn = getEl('chatCloseBtn');
    dom.connBadge = getEl('chatConnBadge');
    dom.connText = getEl('chatConnText');
    dom.presenceSelect = getEl('chatPresenceSelect');
    dom.profileToggleBtn = getEl('chatProfileToggleBtn');
    dom.profilePanel = getEl('chatProfilePanel');
    dom.nickInput = getEl('chatNicknameInput');
    dom.avatarPresetsRow = getEl('chatAvatarPresetsRow');
    dom.avatarFileInput = getEl('chatAvatarFileInput');
    dom.avatarClearBtn = getEl('chatAvatarClearBtn');
    dom.profileSaveBtn = getEl('chatProfileSaveBtn');
    dom.mobileTabsBar = getEl('chatMobileTabs');
    dom.sidebarPane = getEl('chatSidebarPane');
    dom.stagePane = getEl('chatStagePane');
    dom.publicRoomBtn = getEl('chatPublicRoomBtn');
    dom.publicUnreadBadge = getEl('chatPublicUnreadBadge');
    dom.dmRequestsWrap = getEl('chatDmRequestsWrap');
    dom.dmRequestsCount = getEl('chatDmRequestsCount');
    dom.dmRequestsList = getEl('chatDmRequestsList');
    dom.dmRoomsList = getEl('chatDmRoomsList');
    dom.onlineCountBadge = getEl('chatOnlineCountBadge');
    dom.onlineUsersList = getEl('chatOnlineUsersList');
    dom.activeRoomTitle = getEl('chatActiveRoomTitle');
    dom.activeRoomSub = getEl('chatActiveRoomSub');
    dom.moderationBanner = getEl('chatModerationBanner');
    dom.messagesFeed = getEl('chatMessagesFeed');
    dom.emojiToggleBtn = getEl('chatEmojiToggleBtn');
    dom.emojiPopover = getEl('chatEmojiPopover');
    dom.composerForm = getEl('chatComposerForm');
    dom.messageInput = getEl('chatMessageInput');
    dom.sendBtn = getEl('chatSendBtn');
    dom.charCounter = getEl('chatCharCounter');
    dom.toast = getEl('toast');
  }

  function showToast(text) {
    if (!dom.toast || !text) return;
    dom.toast.textContent = String(text);
    dom.toast.classList.add('show');
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => {
      dom.toast.classList.remove('show');
    }, 3400);
  }

  function loadStoredGuestToken() {
    try {
      const saved = window.localStorage.getItem(GUEST_TOKEN_KEY) || '';
      if (/^[a-f0-9]{24,64}$/i.test(saved)) return saved;
    } catch (_e) { /* ignore */ }
    return '';
  }

  function saveStoredGuestToken(token) {
    if (!token || !/^[a-f0-9]{24,64}$/i.test(token)) return;
    state.guestToken = token;
    try {
      window.localStorage.setItem(GUEST_TOKEN_KEY, token);
    } catch (_e) { /* ignore */ }
  }

  function apiHeaders(extra = {}) {
    const h = {
      'Content-Type': 'application/json; charset=utf-8',
      'X-Requested-With': 'XMLHttpRequest',
      ...extra
    };
    if (state.guestToken) {
      h['X-Chat-Guest-Token'] = state.guestToken;
    }
    return h;
  }

  async function apiFetch(url, options = {}) {
    const res = await fetch(url, {
      credentials: 'same-origin',
      ...options,
      headers: apiHeaders(options.headers || {})
    });
    let data = null;
    try {
      data = await res.json();
    } catch (_e) {
      data = {};
    }
    return { ok: res.ok, status: res.status, data };
  }

  function formatMsgTime(ms, fallbackStr) {
    const num = Number(ms || 0);
    if (num > 0) {
      const d = new Date(num);
      return d.toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit' });
    }
    return fallbackStr ? String(fallbackStr).slice(11, 16) : '';
  }

  function buildAvatarEl(name, avatarUrl, preset, sizeClass = 'chat-avatar') {
    const wrap = document.createElement('span');
    wrap.className = `${sizeClass} chat-preset-${preset || 'sky'}`;
    if (avatarUrl && /^\/uploads\/avatars\/[a-zA-Z0-9._%-]+$/.test(avatarUrl)) {
      const img = document.createElement('img');
      img.src = avatarUrl;
      img.alt = name || 'مستخدم';
      img.loading = 'lazy';
      img.decoding = 'async';
      wrap.appendChild(img);
    } else {
      const firstChar = Array.from(String(name || 'ض').trim())[0] || 'ض';
      wrap.textContent = firstChar.toUpperCase();
    }
    return wrap;
  }

  function setConnectionStatus(statusKey, customLabel = '') {
    state.wsStatus = statusKey;
    if (!dom.connBadge || !dom.connText) return;
    dom.connBadge.classList.remove('is-connected', 'is-connecting', 'is-disconnected', 'is-banned');
    if (statusKey === 'connected') {
      dom.connBadge.classList.add('is-connected');
      dom.connText.textContent = customLabel || 'متصل الآن (WebSocket)';
    } else if (statusKey === 'connecting' || statusKey === 'reconnecting') {
      dom.connBadge.classList.add('is-connecting');
      dom.connText.textContent = customLabel || (statusKey === 'reconnecting' ? 'جاري إعادة الاتصال...' : 'جاري الاتصال...');
    } else if (statusKey === 'banned') {
      dom.connBadge.classList.add('is-banned');
      dom.connText.textContent = customLabel || 'محظور من الدردشة';
    } else {
      dom.connBadge.classList.add('is-disconnected');
      dom.connText.textContent = customLabel || 'غير متصل';
    }
  }

  function updateTopBadges() {
    if (dom.topOnlineBadge) {
      const cnt = state.onlineUsers.length;
      dom.topOnlineBadge.textContent = String(cnt);
      dom.topOnlineBadge.classList.toggle('hidden', cnt === 0);
    }
    if (dom.onlineCountBadge) {
      dom.onlineCountBadge.textContent = String(state.onlineUsers.length);
    }
    const pendingIncoming = state.privateRooms.filter((r) => r.status === 'pending' && r.direction === 'incoming').length;
    let totalUnread = pendingIncoming;
    for (const val of state.unreadByRoom.values()) totalUnread += val;

    if (dom.topUnreadBadge) {
      dom.topUnreadBadge.textContent = totalUnread > 99 ? '99+' : String(totalUnread);
      dom.topUnreadBadge.classList.toggle('hidden', totalUnread === 0);
    }
    if (dom.publicUnreadBadge) {
      const pubUnread = state.unreadByRoom.get('public') || 0;
      dom.publicUnreadBadge.textContent = String(pubUnread);
      dom.publicUnreadBadge.classList.toggle('hidden', pubUnread === 0);
    }
  }

  function renderModerationBanner() {
    if (!dom.moderationBanner) return;
    if (state.bannedMessage || (state.me && state.me.isBanned)) {
      dom.moderationBanner.textContent = state.bannedMessage || state.me?.banReason || 'تم حظرك من الدردشة بواسطة الإدارة.';
      dom.moderationBanner.className = 'chat-mod-banner is-banned';
      if (dom.messageInput) dom.messageInput.disabled = true;
      if (dom.sendBtn) dom.sendBtn.disabled = true;
      return;
    }
    if (state.me && state.me.isMuted) {
      const until = Number(state.me.mutedUntilMs || 0);
      const remSec = until > 0 ? Math.max(1, Math.ceil((until - Date.now()) / 1000)) : 0;
      const suffix = remSec > 0 ? ` — المتبقي ${remSec} ثانية` : ' — كتم دائم';
      dom.moderationBanner.textContent = `أنت مكتوم حالياً: ${state.me.muteReason || 'بواسطة الإشراف'}${suffix}`;
      dom.moderationBanner.className = 'chat-mod-banner is-muted';
      if (dom.messageInput) dom.messageInput.disabled = true;
      if (dom.sendBtn) dom.sendBtn.disabled = true;
      return;
    }
    dom.moderationBanner.textContent = '';
    dom.moderationBanner.className = 'chat-mod-banner hidden';
    if (dom.messageInput) dom.messageInput.disabled = false;
    if (dom.sendBtn) dom.sendBtn.disabled = false;
  }

  function renderProfilePanel() {
    if (!dom.profilePanel || !state.me) return;
    dom.profilePanel.classList.toggle('hidden', !state.profilePanelOpen);
    if (dom.nickInput && document.activeElement !== dom.nickInput) {
      dom.nickInput.value = state.me.nickname || '';
    }
    if (dom.presenceSelect && state.me.presenceStatus && state.me.presenceStatus !== 'offline') {
      dom.presenceSelect.value = state.me.presenceStatus;
    }
    if (dom.avatarPresetsRow) {
      dom.avatarPresetsRow.replaceChildren();
      for (const p of AVATAR_PRESETS) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `chat-preset-swatch chat-preset-${p.id}${state.me.avatarPreset === p.id ? ' active' : ''}`;
        btn.title = p.label;
        btn.setAttribute('aria-label', p.label);
        btn.dataset.preset = p.id;
        btn.addEventListener('click', () => {
          state.me.avatarPreset = p.id;
          renderProfilePanel();
        });
        dom.avatarPresetsRow.appendChild(btn);
      }
    }
  }

  function renderEmojiPopover() {
    if (!dom.emojiPopover) return;
    dom.emojiPopover.classList.toggle('hidden', !state.emojiOpen);
    if (!state.emojiOpen) return;

    dom.emojiPopover.replaceChildren();
    const tabsRow = document.createElement('div');
    tabsRow.className = 'chat-emoji-tabs';
    EMOJI_GROUPS.forEach((grp, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `chat-emoji-tab${idx === state.selectedEmojiGroup ? ' active' : ''}`;
      btn.textContent = grp.label;
      btn.addEventListener('click', () => {
        state.selectedEmojiGroup = idx;
        renderEmojiPopover();
      });
      tabsRow.appendChild(btn);
    });
    dom.emojiPopover.appendChild(tabsRow);

    const grid = document.createElement('div');
    grid.className = 'chat-emoji-grid';
    const currentGroup = EMOJI_GROUPS[state.selectedEmojiGroup] || EMOJI_GROUPS[0];
    for (const em of currentGroup.items) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'chat-emoji-btn';
      btn.textContent = em;
      btn.setAttribute('aria-label', `إدراج ${em}`);
      btn.addEventListener('click', () => {
        if (!dom.messageInput) return;
        const start = dom.messageInput.selectionStart ?? dom.messageInput.value.length;
        const end = dom.messageInput.selectionEnd ?? dom.messageInput.value.length;
        const val = dom.messageInput.value;
        dom.messageInput.value = val.slice(0, start) + em + val.slice(end);
        dom.messageInput.focus();
        const pos = start + em.length;
        dom.messageInput.setSelectionRange(pos, pos);
        updateCharCounter();
      });
      grid.appendChild(btn);
    }
    dom.emojiPopover.appendChild(grid);
  }

  function renderPrivateRoomsAndRequests() {
    if (!dom.dmRequestsWrap || !dom.dmRequestsList || !dom.dmRoomsList) return;
    const incomingPending = state.privateRooms.filter((r) => r.status === 'pending' && r.direction === 'incoming');
    const outgoingPending = state.privateRooms.filter((r) => r.status === 'pending' && r.direction === 'outgoing');
    const acceptedRooms = state.privateRooms.filter((r) => r.status === 'accepted');

    dom.dmRequestsWrap.classList.toggle('hidden', incomingPending.length === 0 && outgoingPending.length === 0);
    if (dom.dmRequestsCount) dom.dmRequestsCount.textContent = String(incomingPending.length);

    dom.dmRequestsList.replaceChildren();
    for (const reqRoom of incomingPending) {
      const card = document.createElement('div');
      card.className = 'chat-dm-req-card';

      const top = document.createElement('div');
      top.className = 'chat-dm-req-top';
      top.appendChild(buildAvatarEl(reqRoom.peer.nickname, reqRoom.peer.avatarUrl, reqRoom.peer.avatarPreset, 'chat-avatar chat-avatar-sm'));
      const info = document.createElement('div');
      info.className = 'chat-dm-req-info';
      const nm = document.createElement('div');
      nm.className = 'chat-dm-req-name';
      nm.textContent = reqRoom.peer.nickname;
      const hint = document.createElement('div');
      hint.className = 'chat-dm-req-hint';
      hint.textContent = 'يطلب محادثة خاصة معك';
      info.appendChild(nm);
      info.appendChild(hint);
      top.appendChild(info);
      card.appendChild(top);

      const actions = document.createElement('div');
      actions.className = 'chat-dm-req-actions';

      const acceptBtn = document.createElement('button');
      acceptBtn.type = 'button';
      acceptBtn.className = 'btn btn-primary btn-xs';
      acceptBtn.textContent = 'قبول';
      acceptBtn.addEventListener('click', () => respondDmRequest(reqRoom.id, 'accept'));

      const rejectBtn = document.createElement('button');
      rejectBtn.type = 'button';
      rejectBtn.className = 'btn btn-secondary btn-xs';
      rejectBtn.textContent = 'رفض';
      rejectBtn.addEventListener('click', () => respondDmRequest(reqRoom.id, 'reject'));

      actions.appendChild(acceptBtn);
      actions.appendChild(rejectBtn);
      card.appendChild(actions);
      dom.dmRequestsList.appendChild(card);
    }

    for (const outRoom of outgoingPending) {
      const card = document.createElement('div');
      card.className = 'chat-dm-req-card is-outgoing';
      const txt = document.createElement('div');
      txt.className = 'chat-dm-req-hint';
      txt.textContent = `بانتظار موافقة ${outRoom.peer.nickname} على المحادثة الخاصة...`;
      card.appendChild(txt);
      dom.dmRequestsList.appendChild(card);
    }

    dom.dmRoomsList.replaceChildren();
    if (acceptedRooms.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'chat-empty-hint';
      empty.textContent = 'لا توجد محادثات خاصة بعد. اختر متصلاً لإرسال طلب.';
      dom.dmRoomsList.appendChild(empty);
    } else {
      for (const room of acceptedRooms) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `chat-room-btn${state.activeRoomType === 'private' && state.activeRoomId === room.roomId ? ' active' : ''}`;
        btn.addEventListener('click', () => selectRoom('private', room.roomId));

        btn.appendChild(buildAvatarEl(room.peer.nickname, room.peer.avatarUrl, room.peer.avatarPreset, 'chat-avatar chat-avatar-sm'));

        const meta = document.createElement('div');
        meta.className = 'chat-room-meta';
        const titleRow = document.createElement('div');
        titleRow.className = 'chat-room-title';
        titleRow.textContent = room.peer.nickname;
        const subRow = document.createElement('div');
        subRow.className = 'chat-room-preview';
        subRow.textContent = room.lastMessagePreview || (room.peer.isOnline ? 'متصل الآن' : 'محادثة خاصة');
        meta.appendChild(titleRow);
        meta.appendChild(subRow);
        btn.appendChild(meta);

        const unread = state.unreadByRoom.get(room.roomId) || 0;
        if (unread > 0) {
          const badge = document.createElement('span');
          badge.className = 'chat-unread-pill';
          badge.textContent = String(unread);
          btn.appendChild(badge);
        }
        dom.dmRoomsList.appendChild(btn);
      }
    }

    if (dom.publicRoomBtn) {
      dom.publicRoomBtn.classList.toggle('active', state.activeRoomType === 'public');
    }
  }

  function renderOnlineUsers() {
    if (!dom.onlineUsersList) return;
    dom.onlineUsersList.replaceChildren();

    if (state.onlineUsers.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'chat-empty-hint';
      empty.textContent = 'لا يوجد متصلون حالياً.';
      dom.onlineUsersList.appendChild(empty);
      return;
    }

    for (const user of state.onlineUsers) {
      const isMe = state.me && user.participantKey === state.me.participantKey;
      const row = document.createElement('div');
      row.className = 'chat-online-item';

      const main = document.createElement('div');
      main.className = 'chat-online-main';
      const avatarWrap = document.createElement('div');
      avatarWrap.className = 'chat-avatar-status-wrap';
      avatarWrap.appendChild(buildAvatarEl(user.nickname, user.avatarUrl, user.avatarPreset, 'chat-avatar chat-avatar-sm'));
      const dot = document.createElement('span');
      dot.className = `chat-presence-dot is-${user.presenceStatus || 'online'}`;
      dot.title = STATUS_LABELS[user.presenceStatus] || 'متصل';
      avatarWrap.appendChild(dot);
      main.appendChild(avatarWrap);

      const info = document.createElement('div');
      info.className = 'chat-online-info';
      const nameLine = document.createElement('div');
      nameLine.className = 'chat-online-name';
      nameLine.textContent = isMe ? `${user.nickname} (أنت)` : user.nickname;

      if (user.role === 'admin' || user.role === 'moderator') {
        const roleTag = document.createElement('span');
        roleTag.className = `chat-role-badge role-${user.role}`;
        roleTag.textContent = ROLE_LABELS[user.role] || user.role;
        nameLine.appendChild(roleTag);
      }

      const subLine = document.createElement('div');
      subLine.className = 'chat-online-status';
      subLine.textContent = user.isMuted
        ? 'مكتوم حالياً'
        : (STATUS_LABELS[user.presenceStatus] || 'متصل');

      info.appendChild(nameLine);
      info.appendChild(subLine);
      main.appendChild(info);
      row.appendChild(main);

      if (!isMe) {
        const actions = document.createElement('div');
        actions.className = 'chat-online-actions';

        const dmBtn = document.createElement('button');
        dmBtn.type = 'button';
        dmBtn.className = 'chat-mini-btn';
        dmBtn.title = 'طلب محادثة خاصة';
        dmBtn.textContent = 'خاص';
        dmBtn.addEventListener('click', () => sendDmRequest(user.participantKey));
        actions.appendChild(dmBtn);

        if (state.canModerate && user.role !== 'admin') {
          const muteBtn = document.createElement('button');
          muteBtn.type = 'button';
          muteBtn.className = 'chat-mini-btn is-warn';
          muteBtn.textContent = user.isMuted ? 'فك كتم' : 'كتم';
          muteBtn.addEventListener('click', () => moderateUserAction(user, user.isMuted ? 'unmute' : 'mute'));
          actions.appendChild(muteBtn);

          const banBtn = document.createElement('button');
          banBtn.type = 'button';
          banBtn.className = 'chat-mini-btn is-danger';
          banBtn.textContent = 'حظر';
          banBtn.addEventListener('click', () => moderateUserAction(user, 'ban'));
          actions.appendChild(banBtn);
        }
        row.appendChild(actions);
      }

      dom.onlineUsersList.appendChild(row);
    }
  }

  function renderActiveRoomHeader() {
    if (!dom.activeRoomTitle || !dom.activeRoomSub) return;
    if (state.activeRoomType === 'public') {
      dom.activeRoomTitle.textContent = 'غرفة الدردشة العامة';
      dom.activeRoomSub.textContent = `دردشة مشتركي استراحة الكامل على الشبكة المحلية • ${state.onlineUsers.length} متصل`;
    } else {
      const room = state.privateRooms.find((r) => r.roomId === state.activeRoomId);
      dom.activeRoomTitle.textContent = room ? `محادثة خاصة مع ${room.peer.nickname}` : 'محادثة خاصة';
      dom.activeRoomSub.textContent = room && room.peer.isOnline ? 'متصل الآن • محادثة خاصة محمية' : 'محادثة خاصة محفوظة';
    }
  }

  function renderMessages(scrollToBottom = true) {
    if (!dom.messagesFeed) return;
    const roomKey = state.activeRoomType === 'public' ? 'public' : state.activeRoomId;
    const list = state.messagesByRoom.get(roomKey) || [];
    dom.messagesFeed.replaceChildren();

    if (list.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'chat-empty-feed';
      empty.textContent = state.activeRoomType === 'public'
        ? 'مرحباً بك في غرفة الدردشة العامة! ابدأ المحادثة بإرسال أول رسالة.'
        : 'تم قبول المحادثة الخاصة. رسائلكما محفوظة ولا يطلع عليها أحد غيركما.';
      dom.messagesFeed.appendChild(empty);
      return;
    }

    for (const msg of list) {
      const isMine = state.me && msg.senderKey === state.me.participantKey;
      const item = document.createElement('article');
      item.className = `chat-msg${isMine ? ' is-mine' : ''}${msg.isHidden ? ' is-hidden-msg' : ''}${msg.isDeleted ? ' is-deleted-msg' : ''}`;
      item.dataset.msgId = String(msg.id);

      item.appendChild(buildAvatarEl(msg.senderName, msg.senderAvatarUrl, msg.senderAvatarPreset, 'chat-avatar chat-avatar-sm'));

      const bubble = document.createElement('div');
      bubble.className = 'chat-msg-bubble';

      const head = document.createElement('div');
      head.className = 'chat-msg-head';

      const senderEl = document.createElement('span');
      senderEl.className = 'chat-msg-sender';
      senderEl.textContent = msg.senderName || 'مستخدم';
      head.appendChild(senderEl);

      if (msg.senderRole === 'admin' || msg.senderRole === 'moderator') {
        const badge = document.createElement('span');
        badge.className = `chat-role-badge role-${msg.senderRole}`;
        badge.textContent = ROLE_LABELS[msg.senderRole] || msg.senderRole;
        head.appendChild(badge);
      }

      const timeEl = document.createElement('span');
      timeEl.className = 'chat-msg-time';
      timeEl.textContent = formatMsgTime(msg.createdAtMs, msg.createdAt);
      head.appendChild(timeEl);
      bubble.appendChild(head);

      const bodyEl = document.createElement('div');
      bodyEl.className = 'chat-msg-body';
      bodyEl.textContent = msg.body || '';
      bubble.appendChild(bodyEl);

      if (msg.isHidden && state.canModerate && !msg.isDeleted) {
        const modNote = document.createElement('div');
        modNote.className = 'chat-msg-mod-note';
        modNote.textContent = `مخفية عن الأعضاء بواسطة ${msg.hiddenBy || 'المشرف'}`;
        bubble.appendChild(modNote);
      }

      if (state.canModerate && !msg.isDeleted) {
        const modBar = document.createElement('div');
        modBar.className = 'chat-msg-mod-actions';

        const hideBtn = document.createElement('button');
        hideBtn.type = 'button';
        hideBtn.className = 'chat-mini-btn';
        hideBtn.textContent = msg.isHidden ? 'إظهار' : 'إخفاء';
        hideBtn.addEventListener('click', () => moderateMessageAction(msg.id, msg.isHidden ? 'unhide' : 'hide'));
        modBar.appendChild(hideBtn);

        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'chat-mini-btn is-danger';
        delBtn.textContent = 'حذف';
        delBtn.addEventListener('click', () => moderateMessageAction(msg.id, 'delete'));
        modBar.appendChild(delBtn);

        if (!isMine && msg.senderRole !== 'admin') {
          const muteBtn = document.createElement('button');
          muteBtn.type = 'button';
          muteBtn.className = 'chat-mini-btn is-warn';
          muteBtn.textContent = 'كتم 10د';
          muteBtn.addEventListener('click', () => moderateUserAction({ participantKey: msg.senderKey, nickname: msg.senderName }, 'mute', 10));
          modBar.appendChild(muteBtn);
        }
        bubble.appendChild(modBar);
      }

      item.appendChild(bubble);
      dom.messagesFeed.appendChild(item);
    }

    if (scrollToBottom) {
      dom.messagesFeed.scrollTop = dom.messagesFeed.scrollHeight;
    }
  }

  function updateMobileLayout() {
    if (!dom.modal) return;
    dom.modal.dataset.mobileTab = state.mobileTab;
    if (dom.mobileTabsBar) {
      dom.mobileTabsBar.querySelectorAll('[data-chat-tab]').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.chatTab === state.mobileTab);
      });
    }
  }

  function updateCharCounter() {
    if (!dom.charCounter || !dom.messageInput) return;
    const maxLen = Number(state.settings.maxMessageLength || 600);
    const len = Array.from(dom.messageInput.value || '').length;
    dom.charCounter.textContent = `${len} / ${maxLen}`;
    dom.charCounter.classList.toggle('is-limit', len >= maxLen);
  }

  async function selectRoom(roomType, roomId) {
    state.activeRoomType = roomType;
    state.activeRoomId = roomType === 'public' ? 'public' : roomId;
    state.unreadByRoom.delete(state.activeRoomId);
    state.mobileTab = 'chat';
    updateMobileLayout();
    renderPrivateRoomsAndRequests();
    renderActiveRoomHeader();
    updateTopBadges();

    if (!state.messagesByRoom.has(state.activeRoomId)) {
      const url = `/api/chat/messages?roomType=${encodeURIComponent(roomType)}&roomId=${encodeURIComponent(state.activeRoomId)}&limit=80`;
      const res = await apiFetch(url);
      if (res.ok && res.data && Array.isArray(res.data.messages)) {
        state.messagesByRoom.set(state.activeRoomId, res.data.messages);
      }
    }
    renderMessages(true);
  }

  function upsertRoomInList(roomObj) {
    if (!roomObj || !roomObj.id) return;
    const idx = state.privateRooms.findIndex((r) => r.id === roomObj.id);
    if (idx >= 0) state.privateRooms[idx] = roomObj;
    else state.privateRooms.unshift(roomObj);
  }

  function appendIncomingMessage(msg) {
    if (!msg || !msg.roomId) return;
    const key = msg.roomType === 'public' ? 'public' : msg.roomId;
    const list = state.messagesByRoom.get(key) || [];
    const existingIdx = list.findIndex((m) => m.id === msg.id);
    if (existingIdx >= 0) {
      list[existingIdx] = msg;
    } else {
      list.push(msg);
      if (list.length > 250) list.shift();
    }
    state.messagesByRoom.set(key, list);

    // Update DM preview snippet
    if (msg.roomType === 'private') {
      const dmRoom = state.privateRooms.find((r) => r.roomId === msg.roomId);
      if (dmRoom) {
        dmRoom.lastMessagePreview = String(msg.body || '').slice(0, 60);
        dmRoom.updatedAtMs = msg.createdAtMs || Date.now();
      }
    }

    const isViewingRoom = state.open && state.activeRoomId === key;
    if (isViewingRoom) {
      renderMessages(true);
    } else if (!state.me || msg.senderKey !== state.me.participantKey) {
      state.unreadByRoom.set(key, (state.unreadByRoom.get(key) || 0) + 1);
    }
    renderPrivateRoomsAndRequests();
    updateTopBadges();
  }

  function applyModeratedMessage(msg) {
    if (!msg || !msg.roomId) return;
    const key = msg.roomType === 'public' ? 'public' : msg.roomId;
    const list = state.messagesByRoom.get(key);
    if (!list) return;
    const idx = list.findIndex((m) => m.id === msg.id);
    if (idx >= 0) {
      list[idx] = msg;
      if (state.open && state.activeRoomId === key) {
        renderMessages(false);
      }
    }
  }

  // --------------------------------------------------------------------------
  // Actions (WebSocket primary with REST fallback)
  // --------------------------------------------------------------------------
  function wsSend(payload) {
    if (state.ws && state.ws.readyState === WebSocket.OPEN) {
      state.ws.send(JSON.stringify(payload));
      return true;
    }
    return false;
  }

  async function handleSendMessage(e) {
    e.preventDefault();
    if (!dom.messageInput) return;
    const body = dom.messageInput.value.trim();
    if (!body) return;

    state.emojiOpen = false;
    renderEmojiPopover();

    const payload = {
      type: 'chat:send',
      roomType: state.activeRoomType,
      roomId: state.activeRoomId,
      body
    };

    if (wsSend(payload)) {
      dom.messageInput.value = '';
      updateCharCounter();
      return;
    }

    // Fallback to REST if WebSocket is reconnecting
    const res = await apiFetch('/api/chat/messages', {
      method: 'POST',
      body: JSON.stringify({
        roomType: state.activeRoomType,
        roomId: state.activeRoomId,
        body
      })
    });
    if (!res.ok) {
      showToast(res.data?.message || 'تعذر إرسال الرسالة.');
      return;
    }
    dom.messageInput.value = '';
    updateCharCounter();
    if (res.data?.message) appendIncomingMessage(res.data.message);
  }

  async function saveProfileChanges() {
    if (!state.me) return;
    const nickname = dom.nickInput ? dom.nickInput.value.trim() : state.me.nickname;
    const presenceStatus = dom.presenceSelect ? dom.presenceSelect.value : state.me.presenceStatus;

    let avatarDataUrl = '';
    if (dom.avatarFileInput && dom.avatarFileInput.files && dom.avatarFileInput.files[0]) {
      const file = dom.avatarFileInput.files[0];
      if (file.size > 2 * 1024 * 1024) {
        showToast('حجم الصورة يجب ألا يتجاوز 2 ميجابايت.');
        return;
      }
      avatarDataUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(new Error('تعذر قراءة الصورة'));
        reader.readAsDataURL(file);
      });
    }

    const res = await apiFetch('/api/chat/profile', {
      method: 'POST',
      body: JSON.stringify({
        nickname,
        avatarPreset: state.me.avatarPreset,
        presenceStatus,
        ...(avatarDataUrl ? { avatarDataUrl } : {})
      })
    });
    if (!res.ok) {
      showToast(res.data?.message || 'تعذر حفظ الملف الشخصي.');
      return;
    }
    if (res.data?.me) {
      state.me = res.data.me;
      if (state.me.guestToken) saveStoredGuestToken(state.me.guestToken);
    }
    if (dom.avatarFileInput) dom.avatarFileInput.value = '';
    state.profilePanelOpen = false;
    renderProfilePanel();
    renderOnlineUsers();
    showToast('تم تحديث الاسم المستعار والصورة بنجاح.');
  }

  async function clearUploadedAvatar() {
    const res = await apiFetch('/api/chat/profile', {
      method: 'POST',
      body: JSON.stringify({ clearAvatar: true })
    });
    if (res.ok && res.data?.me) {
      state.me = res.data.me;
      renderProfilePanel();
      showToast('تم إزالة الصورة المخصصة.');
    }
  }

  async function sendDmRequest(targetKey) {
    const res = await apiFetch('/api/chat/dm/request', {
      method: 'POST',
      body: JSON.stringify({ targetKey })
    });
    if (!res.ok) {
      showToast(res.data?.message || 'تعذر إرسال طلب المحادثة الخاصة.');
      return;
    }
    if (res.data?.room) {
      upsertRoomInList(res.data.room);
      renderPrivateRoomsAndRequests();
      if (res.data.room.status === 'accepted') {
        selectRoom('private', res.data.room.roomId);
      } else {
        showToast(`تم إرسال طلب محادثة خاصة إلى ${res.data.room.peer.nickname}.`);
      }
    }
  }

  async function respondDmRequest(roomId, decision) {
    const res = await apiFetch(`/api/chat/dm/${encodeURIComponent(roomId)}/respond`, {
      method: 'POST',
      body: JSON.stringify({ decision })
    });
    if (!res.ok) {
      showToast(res.data?.message || 'تعذر تنفيذ الطلب.');
      return;
    }
    if (res.data?.room) {
      upsertRoomInList(res.data.room);
      renderPrivateRoomsAndRequests();
      updateTopBadges();
      if (decision === 'accept') {
        showToast(`تم قبول المحادثة الخاصة مع ${res.data.room.peer.nickname}.`);
        selectRoom('private', res.data.room.roomId);
      } else {
        showToast('تم رفض طلب المحادثة الخاصة.');
      }
    }
  }

  async function moderateMessageAction(messageId, action) {
    const res = await apiFetch(`/api/chat/moderate/message/${encodeURIComponent(messageId)}`, {
      method: 'POST',
      body: JSON.stringify({ action })
    });
    if (!res.ok) {
      showToast(res.data?.message || 'تعذر تنفيذ إجراء الإشراف.');
      return;
    }
    if (res.data?.message) applyModeratedMessage(res.data.message);
    showToast(action === 'delete' ? 'تم حذف الرسالة.' : (action === 'hide' ? 'تم إخفاء الرسالة.' : 'تم إظهار الرسالة.'));
  }

  async function moderateUserAction(user, action, presetMinutes = null) {
    let durationMinutes = presetMinutes ?? 0;
    let reason = '';
    if (action === 'mute' && presetMinutes === null) {
      const input = window.prompt(`مدة كتم «${user.nickname}» بالدقائق (اتركه 0 للكتم الدائم):`, '10');
      if (input === null) return;
      durationMinutes = Math.max(0, Number.parseInt(input, 10) || 0);
      reason = 'كتم إداري بواسطة المشرف';
    } else if (action === 'ban') {
      const ok = window.confirm(`هل تريد حظر «${user.nickname}» من الدردشة وفصل اتصاله فوراً؟`);
      if (!ok) return;
      reason = 'حظر إداري بواسطة المشرف';
    }

    const res = await apiFetch('/api/chat/moderate/user', {
      method: 'POST',
      body: JSON.stringify({
        targetKey: user.participantKey,
        action,
        durationMinutes,
        reason
      })
    });
    if (!res.ok) {
      showToast(res.data?.message || 'تعذر تطبيق الإجراء على المستخدم.');
      return;
    }
    const labels = {
      mute: `تم كتم ${user.nickname}.`,
      unmute: `تم فك الكتم عن ${user.nickname}.`,
      ban: `تم حظر ${user.nickname} وفصل اتصاله.`,
      unban: `تم فك الحظر عن ${user.nickname}.`
    };
    showToast(labels[action] || 'تم التحديث.');
  }

  // --------------------------------------------------------------------------
  // WebSocket Connection & Auto-Reconnect
  // --------------------------------------------------------------------------
  function connectWebSocket() {
    if (state.ws && (state.ws.readyState === WebSocket.OPEN || state.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    if (state.bannedMessage) {
      setConnectionStatus('banned');
      return;
    }

    clearTimeout(state.reconnectTimer);
    setConnectionStatus(state.reconnectAttempts > 0 ? 'reconnecting' : 'connecting');

    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const qs = state.guestToken ? `?guestToken=${encodeURIComponent(state.guestToken)}` : '';
    const wsUrl = `${proto}//${window.location.host}/ws/chat${qs}`;

    let ws;
    try {
      ws = new WebSocket(wsUrl);
    } catch (_e) {
      scheduleReconnect();
      return;
    }
    state.ws = ws;

    ws.addEventListener('open', () => {
      state.reconnectAttempts = 0;
      setConnectionStatus('connected');
      clearInterval(state.pingTimer);
      state.pingTimer = setInterval(() => {
        wsSend({ type: 'ping' });
      }, 25000);
    });

    ws.addEventListener('message', (ev) => {
      let data;
      try {
        data = JSON.parse(String(ev.data || '{}'));
      } catch (_e) {
        return;
      }
      handleWsEvent(data);
    });

    ws.addEventListener('close', (ev) => {
      clearInterval(state.pingTimer);
      state.ws = null;
      if (ev.code === 4003) {
        setConnectionStatus('banned', 'محظور من الدردشة');
        renderModerationBanner();
        return;
      }
      setConnectionStatus('disconnected');
      scheduleReconnect();
    });

    ws.addEventListener('error', () => {
      // close event will trigger reconnect
    });
  }

  function scheduleReconnect() {
    if (state.bannedMessage) return;
    clearTimeout(state.reconnectTimer);
    state.reconnectAttempts += 1;
    const delayMs = Math.min(15000, 1200 * Math.pow(1.6, Math.min(state.reconnectAttempts, 6)));
    setConnectionStatus('reconnecting');
    state.reconnectTimer = setTimeout(() => {
      connectWebSocket();
    }, delayMs);
  }

  function handleWsEvent(data) {
    const type = String(data.type || '');
    if (type === 'chat:welcome') {
      if (data.me) {
        state.me = data.me;
        if (data.me.guestToken) saveStoredGuestToken(data.me.guestToken);
      }
      state.canModerate = Boolean(data.canModerate);
      if (Array.isArray(data.onlineUsers)) state.onlineUsers = data.onlineUsers;
      if (Array.isArray(data.privateRooms)) state.privateRooms = data.privateRooms;
      if (data.settings) state.settings = data.settings;
      renderProfilePanel();
      renderOnlineUsers();
      renderPrivateRoomsAndRequests();
      renderActiveRoomHeader();
      renderModerationBanner();
      updateTopBadges();
      updateCharCounter();
      return;
    }

    if (type === 'presence:update') {
      if (Array.isArray(data.onlineUsers)) {
        state.onlineUsers = data.onlineUsers;
        renderOnlineUsers();
        renderActiveRoomHeader();
        updateTopBadges();
      }
      return;
    }

    if (type === 'chat:message' && data.message) {
      appendIncomingMessage(data.message);
      return;
    }

    if (type === 'message:moderated' && data.message) {
      applyModeratedMessage(data.message);
      return;
    }

    if (type === 'dm:request' && data.room) {
      upsertRoomInList(data.room);
      renderPrivateRoomsAndRequests();
      updateTopBadges();
      showToast(`طلب محادثة خاصة جديد من ${data.room.peer.nickname}`);
      return;
    }

    if (type === 'dm:updated' && data.room) {
      upsertRoomInList(data.room);
      renderPrivateRoomsAndRequests();
      updateTopBadges();
      if (data.decision === 'accepted' && data.room.direction === 'outgoing') {
        showToast(`وافق ${data.room.peer.nickname} على طلب المحادثة الخاصة.`);
      } else if (data.decision === 'rejected' && data.room.direction === 'outgoing') {
        showToast(`رفض ${data.room.peer.nickname} طلب المحادثة الخاصة.`);
      }
      return;
    }

    if (type === 'profile:updated' && data.me) {
      state.me = data.me;
      renderProfilePanel();
      return;
    }

    if (type === 'moderation:status') {
      if (state.me) {
        state.me.isMuted = Boolean(data.isMuted);
        state.me.mutedUntilMs = Number(data.mutedUntilMs || 0);
        state.me.muteReason = data.muteReason || '';
      }
      renderModerationBanner();
      if (data.isMuted) showToast(data.muteReason || 'تم كتمك مؤقتاً في الدردشة.');
      else showToast('تم فك الكتم عنك، يمكنك المشاركة الآن.');
      return;
    }

    if (type === 'moderation:banned') {
      state.bannedMessage = data.reason || 'تم حظرك من الدردشة بواسطة الإدارة.';
      if (state.me) state.me.isBanned = true;
      setConnectionStatus('banned');
      renderModerationBanner();
      showToast(state.bannedMessage);
      return;
    }

    if (type === 'notification:new' || type === 'announcement:active' || type === 'announcement:stopped') {
      try {
        window.dispatchEvent(new CustomEvent('alkamel:ws-event', { detail: data }));
      } catch (_e) { /* ignore */ }
      return;
    }

    if (type === 'chat:error' && data.message) {
      showToast(data.message);
    }
  }

  async function bootstrapChat() {
    state.guestToken = loadStoredGuestToken();
    const res = await apiFetch('/api/chat/bootstrap');
    if (res.status === 403 && res.data?.error === 'CHAT_BANNED') {
      state.bannedMessage = res.data.message || 'تم حظرك من الدردشة.';
      state.me = res.data.me || null;
      setConnectionStatus('banned');
      renderModerationBanner();
      return;
    }
    if (!res.ok || !res.data) {
      setConnectionStatus('disconnected', res.data?.message || 'الدردشة غير متاحة حالياً');
      return;
    }

    state.bootstrapped = true;
    state.me = res.data.me || null;
    if (state.me?.guestToken) saveStoredGuestToken(state.me.guestToken);
    state.canModerate = Boolean(res.data.canModerate);
    state.settings = res.data.settings || {};
    state.onlineUsers = Array.isArray(res.data.onlineUsers) ? res.data.onlineUsers : [];
    state.privateRooms = Array.isArray(res.data.privateRooms) ? res.data.privateRooms : [];
    state.messagesByRoom.set('public', Array.isArray(res.data.messages) ? res.data.messages : []);

    renderProfilePanel();
    renderOnlineUsers();
    renderPrivateRoomsAndRequests();
    renderActiveRoomHeader();
    renderMessages(true);
    renderModerationBanner();
    updateTopBadges();
    updateCharCounter();
    connectWebSocket();
  }

  function openChatModal() {
    if (!dom.modal) return;
    const wasOpen = state.open;
    state.open = true;
    dom.modal.classList.remove('hidden');
    state.unreadByRoom.delete(state.activeRoomId);
    updateTopBadges();
    updateMobileLayout();
    if (!wasOpen && window.AlkamelNav && typeof window.AlkamelNav.pushOverlay === 'function') {
      window.AlkamelNav.pushOverlay('chatModal', () => closeChatModal(true));
    }
    if (!state.bootstrapped) {
      bootstrapChat();
    } else {
      renderMessages(true);
      if (!state.ws || state.ws.readyState !== WebSocket.OPEN) connectWebSocket();
    }
    if (dom.messageInput && !dom.messageInput.disabled) {
      setTimeout(() => dom.messageInput.focus(), 80);
    }
  }

  function closeChatModal(fromPopstate = false) {
    if (!dom.modal) return;
    const wasOpen = state.open;
    state.open = false;
    state.emojiOpen = false;
    renderEmojiPopover();
    dom.modal.classList.add('hidden');
    if (wasOpen && window.AlkamelNav && typeof window.AlkamelNav.popOverlay === 'function') {
      window.AlkamelNav.popOverlay('chatModal', fromPopstate);
    }
  }

  function bindEvents() {
    if (dom.openBtn) dom.openBtn.addEventListener('click', openChatModal);
    document.querySelectorAll('[data-action="open-chat"]').forEach((el) => {
      el.addEventListener('click', openChatModal);
    });
    if (dom.closeBtn) dom.closeBtn.addEventListener('click', closeChatModal);
    if (dom.modal) {
      dom.modal.addEventListener('click', (e) => {
        if (e.target === dom.modal) closeChatModal();
      });
    }
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && state.open) closeChatModal();
    });

    if (dom.publicRoomBtn) {
      dom.publicRoomBtn.addEventListener('click', () => selectRoom('public', 'public'));
    }

    if (dom.mobileTabsBar) {
      dom.mobileTabsBar.querySelectorAll('[data-chat-tab]').forEach((btn) => {
        btn.addEventListener('click', () => {
          state.mobileTab = btn.dataset.chatTab || 'chat';
          updateMobileLayout();
        });
      });
    }

    if (dom.profileToggleBtn) {
      dom.profileToggleBtn.addEventListener('click', () => {
        state.profilePanelOpen = !state.profilePanelOpen;
        renderProfilePanel();
      });
    }
    if (dom.profileSaveBtn) dom.profileSaveBtn.addEventListener('click', saveProfileChanges);
    if (dom.avatarClearBtn) dom.avatarClearBtn.addEventListener('click', clearUploadedAvatar);

    if (dom.presenceSelect) {
      dom.presenceSelect.addEventListener('change', () => {
        const nextStatus = dom.presenceSelect.value;
        if (state.me) state.me.presenceStatus = nextStatus;
        if (!wsSend({ type: 'profile:update', presenceStatus: nextStatus })) {
          apiFetch('/api/chat/profile', { method: 'POST', body: JSON.stringify({ presenceStatus: nextStatus }) });
        }
      });
    }

    if (dom.emojiToggleBtn) {
      dom.emojiToggleBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        state.emojiOpen = !state.emojiOpen;
        renderEmojiPopover();
      });
    }
    document.addEventListener('click', (e) => {
      if (state.emojiOpen && dom.emojiPopover && !dom.emojiPopover.contains(e.target) && e.target !== dom.emojiToggleBtn) {
        state.emojiOpen = false;
        renderEmojiPopover();
      }
    });

    if (dom.composerForm) dom.composerForm.addEventListener('submit', handleSendMessage);
    if (dom.messageInput) {
      dom.messageInput.addEventListener('input', updateCharCounter);
      dom.messageInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault();
          if (dom.composerForm) dom.composerForm.requestSubmit();
        }
      });
    }
  }

  document.addEventListener('DOMContentLoaded', () => {
    cacheDom();
    if (!dom.modal) return;
    bindEvents();
    // Connect quietly in the background so online count & incoming private chat requests show immediately
    bootstrapChat();
  });
})();
