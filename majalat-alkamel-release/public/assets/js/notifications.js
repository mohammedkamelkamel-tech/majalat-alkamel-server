'use strict';

/**
 * مجلة الكامل — المرحلة الثانية عشرة: نظام الإشعارات والإعلانات الداخلية
 * • جرس الإشعارات + مركز الإشعارات + إشعارات فورية داخل الصفحة عبر WebSocket
 * • نافذة الإعلان المنبثقة (صورة مرفقة + رابط داخلي آمن + عداد عرض اختياري + منع التكرار المزعج)
 * • إعدادات التحكم بالإشعارات للمستخدم (تفعيل/إيقاف حسب النوع + صوت تنبيه خفيف)
 * • عرض آمن بالكامل عبر textContent / createElement بدون innerHTML
 */
(function () {
  const VIEWER_KEY_STORAGE = 'alkamel_notif_viewer_v1';
  const LOCAL_SEEN_STORAGE = 'alkamel_ann_seen_v1';

  const LEVEL_META = {
    info: { label: 'معلومة', icon: 'ℹ', cls: 'is-info' },
    success: { label: 'جديد', icon: '✨', cls: 'is-success' },
    warning: { label: 'تنبيه', icon: '⚠', cls: 'is-warning' },
    urgent: { label: 'عاجل', icon: '🔔', cls: 'is-urgent' }
  };

  const TYPE_LABELS = {
    new_content: 'محتوى جديد',
    admin: 'إشعار إداري',
    system: 'النظام'
  };

  const state = {
    viewerId: '',
    notifications: [],
    unreadCount: 0,
    preferences: {
      enabled: true,
      newContentEnabled: true,
      adminNoticesEnabled: true,
      popupsEnabled: true,
      soundEnabled: false
    },
    globalSettings: {
      notificationsEnabled: true,
      popupsEnabled: true
    },
    activeTab: 'list', // 'list' | 'settings'
    listFilter: 'all', // 'all' | 'unread'
    modalOpen: false,
    announcementQueue: [],
    currentAnnouncement: null,
    countdownTimer: null,
    countdownRemaining: 0,
    schedulePollTimer: null,
    inPageBannerCount: 0
  };

  const dom = {};

  function getEl(id) {
    return document.getElementById(id);
  }

  function cacheDom() {
    dom.bellBtn = getEl('openNotifBtn');
    dom.bellBadge = getEl('notifBellBadge');
    dom.notifModal = getEl('notifModal');
    dom.notifCloseBtn = getEl('notifCloseBtn');
    dom.notifTabListBtn = getEl('notifTabListBtn');
    dom.notifTabSettingsBtn = getEl('notifTabSettingsBtn');
    dom.notifListPane = getEl('notifListPane');
    dom.notifSettingsPane = getEl('notifSettingsPane');
    dom.notifFilterAllBtn = getEl('notifFilterAllBtn');
    dom.notifFilterUnreadBtn = getEl('notifFilterUnreadBtn');
    dom.notifMarkAllReadBtn = getEl('notifMarkAllReadBtn');
    dom.notifListWrap = getEl('notifListWrap');
    dom.notifGlobalBanner = getEl('notifGlobalBanner');
    dom.prefEnabled = getEl('notifPrefEnabled');
    dom.prefNewContent = getEl('notifPrefNewContent');
    dom.prefAdmin = getEl('notifPrefAdmin');
    dom.prefPopups = getEl('notifPrefPopups');
    dom.prefSound = getEl('notifPrefSound');
    dom.prefSaveStatus = getEl('notifPrefSaveStatus');

    dom.inPageStack = getEl('inPageNotifStack');

    dom.popupModal = getEl('announcementPopupModal');
    dom.popupCard = getEl('announcementPopupCard');
    dom.popupPriorityBadge = getEl('announcementPriorityBadge');
    dom.popupTimerChip = getEl('announcementTimerChip');
    dom.popupCloseBtn = getEl('announcementCloseBtn');
    dom.popupMediaWrap = getEl('announcementMediaWrap');
    dom.popupTitle = getEl('announcementPopupTitle');
    dom.popupBody = getEl('announcementPopupBody');
    dom.popupMeta = getEl('announcementPopupMeta');
    dom.popupCtaBtn = getEl('announcementCtaBtn');
    dom.popupDismissBtn = getEl('announcementDismissBtn');
    dom.popupProgressTrack = getEl('announcementProgressTrack');
    dom.popupProgressFill = getEl('announcementProgressFill');
    dom.toast = getEl('toast');
  }

  function showToast(text) {
    if (!dom.toast || !text) return;
    dom.toast.textContent = String(text);
    dom.toast.classList.add('show');
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => {
      dom.toast.classList.remove('show');
    }, 3200);
  }

  function ensureViewerId() {
    try {
      const saved = window.localStorage.getItem(VIEWER_KEY_STORAGE) || '';
      if (/^[a-zA-Z0-9_-]{12,64}$/.test(saved)) {
        state.viewerId = saved;
        return saved;
      }
      let next = '';
      if (window.crypto && typeof window.crypto.getRandomValues === 'function') {
        const bytes = new Uint8Array(16);
        window.crypto.getRandomValues(bytes);
        next = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
      } else {
        next = `v_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
      }
      window.localStorage.setItem(VIEWER_KEY_STORAGE, next);
      state.viewerId = next;
      return next;
    } catch (_e) {
      state.viewerId = `v_${Date.now().toString(36)}`;
      return state.viewerId;
    }
  }

  function apiHeaders(extra = {}) {
    const h = {
      'Content-Type': 'application/json; charset=utf-8',
      'X-Requested-With': 'XMLHttpRequest',
      ...extra
    };
    if (state.viewerId) {
      h['X-Alkamel-Viewer-Id'] = state.viewerId;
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

  function isSafeInternalLink(link) {
    const clean = String(link || '').trim();
    if (!clean || clean.length > 300 || clean.includes('..') || clean.startsWith('//')) return false;
    if (clean.startsWith('#/')) return /^#\/[a-zA-Z0-9_\-/?=&.%]*$/.test(clean);
    if (clean.startsWith('/')) return /^\/[a-zA-Z0-9_\-/?=&.%#]*$/.test(clean);
    return false;
  }

  function isSafeAnnouncementImage(url) {
    const clean = String(url || '').trim();
    return Boolean(
      clean &&
      !clean.includes('..') &&
      /^\/(uploads\/(announcements|posters|avatars)\/[a-zA-Z0-9._%-]+|api\/(item-poster|section-poster|image)\/\d+(\?[^\s"<>]*)?)$/.test(clean)
    );
  }

  function navigateInternalLink(link) {
    if (!isSafeInternalLink(link)) return false;
    if (link.startsWith('#/')) {
      window.location.hash = link;
      return true;
    }
    window.location.assign(link);
    return true;
  }

  function formatRelativeTime(ms, fallbackStr) {
    const num = Number(ms || 0);
    if (!num) return fallbackStr ? String(fallbackStr).slice(0, 16) : '';
    const diffSec = Math.max(0, Math.floor((Date.now() - num) / 1000));
    if (diffSec < 60) return 'الآن';
    if (diffSec < 3600) return `منذ ${Math.floor(diffSec / 60)} د`;
    if (diffSec < 86400) return `منذ ${Math.floor(diffSec / 3600)} س`;
    const d = new Date(num);
    return d.toLocaleDateString('ar-EG', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  }

  function playSubtleChime() {
    if (!state.preferences.soundEnabled) return;
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(660, ctx.currentTime);
      osc.frequency.exponentialRampToValueAtTime(880, ctx.currentTime + 0.12);
      gain.gain.setValueAtTime(0.06, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.28);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.29);
      setTimeout(() => {
        try { ctx.close(); } catch (_e) { /* ignore */ }
      }, 400);
    } catch (_e) { /* ignore autoplay blocks */ }
  }

  // --------------------------------------------------------------------------
  // Local Anti-Repeat Backup Store (mirrors server announcement_impressions)
  // --------------------------------------------------------------------------
  function readLocalSeenMap() {
    try {
      const raw = window.localStorage.getItem(LOCAL_SEEN_STORAGE);
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (_e) {
      return {};
    }
  }

  function writeLocalSeenMap(map) {
    try {
      window.localStorage.setItem(LOCAL_SEEN_STORAGE, JSON.stringify(map));
    } catch (_e) { /* ignore */ }
  }

  function recordLocalAnnouncementTouch(annId, eventType) {
    const map = readLocalSeenMap();
    const key = String(annId);
    const prev = map[key] || { shown: 0, lastMs: 0, dismissedMs: 0 };
    const now = Date.now();
    if (eventType === 'impression') {
      prev.shown = Number(prev.shown || 0) + 1;
      prev.lastMs = now;
    } else if (eventType === 'dismiss') {
      prev.dismissedMs = now;
      if (!prev.lastMs) prev.lastMs = now;
      if (!prev.shown) prev.shown = 1;
    }
    map[key] = prev;
    writeLocalSeenMap(map);
  }

  function canShowAnnouncementLocally(ann) {
    if (!ann || !ann.id) return false;
    if (!state.globalSettings.popupsEnabled) return false;
    if (!state.preferences.popupsEnabled && ann.priority !== 'important') return false;
    const now = Date.now();
    if (ann.startsAtMs > 0 && ann.startsAtMs > now) return false;
    if (ann.endsAtMs > 0 && ann.endsAtMs <= now) return false;
    if (ann.status === 'stopped' || ann.lifecycleState === 'stopped' || ann.lifecycleState === 'expired') return false;

    const map = readLocalSeenMap();
    const rec = map[String(ann.id)];
    if (!rec) return true;
    const maxShows = Math.max(1, Number(ann.maxShowsPerUser || 1));
    const cooldownMs = Math.max(0, Number(ann.cooldownMinutes || 0)) * 60 * 1000;
    if (Number(rec.shown || 0) >= maxShows) return false;
    if (Number(rec.dismissedMs || 0) > 0 && maxShows <= 1) return false;
    const lastTouch = Math.max(Number(rec.lastMs || 0), Number(rec.dismissedMs || 0));
    if (lastTouch > 0 && cooldownMs > 0 && (now - lastTouch) < cooldownMs) return false;
    return true;
  }

  // --------------------------------------------------------------------------
  // Bell Badge & Notification Center Rendering (100% textContent)
  // --------------------------------------------------------------------------
  function updateBellBadge() {
    const unread = state.notifications.filter((n) => !n.isRead).length;
    state.unreadCount = unread;
    if (!dom.bellBadge) return;
    dom.bellBadge.textContent = unread > 99 ? '99+' : String(unread);
    dom.bellBadge.classList.toggle('hidden', unread === 0);
    if (dom.bellBtn) {
      dom.bellBtn.classList.toggle('has-unread', unread > 0);
    }
  }

  function syncPreferencesUI() {
    if (dom.prefEnabled) dom.prefEnabled.checked = Boolean(state.preferences.enabled);
    if (dom.prefNewContent) dom.prefNewContent.checked = Boolean(state.preferences.newContentEnabled);
    if (dom.prefAdmin) dom.prefAdmin.checked = Boolean(state.preferences.adminNoticesEnabled);
    if (dom.prefPopups) dom.prefPopups.checked = Boolean(state.preferences.popupsEnabled);
    if (dom.prefSound) dom.prefSound.checked = Boolean(state.preferences.soundEnabled);

    const disabledSub = !state.preferences.enabled;
    if (dom.prefNewContent) dom.prefNewContent.disabled = disabledSub;
    if (dom.prefAdmin) dom.prefAdmin.disabled = disabledSub;
  }

  function renderNotificationList() {
    if (!dom.notifListWrap) return;
    dom.notifListWrap.textContent = '';

    if (dom.notifGlobalBanner) {
      if (!state.globalSettings.notificationsEnabled) {
        dom.notifGlobalBanner.textContent = 'نظام الإشعارات متوقف مؤقتاً من لوحة الإدارة.';
        dom.notifGlobalBanner.classList.remove('hidden');
      } else if (!state.preferences.enabled) {
        dom.notifGlobalBanner.textContent = 'قمت بإيقاف الإشعارات لهذا الجهاز. يمكنك إعادة تفعيلها من تبويب الإعدادات.';
        dom.notifGlobalBanner.classList.remove('hidden');
      } else {
        dom.notifGlobalBanner.classList.add('hidden');
      }
    }

    const items = state.listFilter === 'unread'
      ? state.notifications.filter((n) => !n.isRead)
      : state.notifications;

    if (!items.length) {
      const empty = document.createElement('div');
      empty.className = 'notif-empty';
      const icon = document.createElement('div');
      icon.className = 'notif-empty-icon';
      icon.textContent = '🔔';
      const title = document.createElement('div');
      title.className = 'notif-empty-title';
      title.textContent = state.listFilter === 'unread' ? 'لا توجد إشعارات غير مقروءة' : 'لا توجد إشعارات حالياً';
      const sub = document.createElement('div');
      sub.className = 'notif-empty-sub';
      sub.textContent = 'ستظهر هنا إشعارات المحتوى الجديد وتنبيهات الإدارة فور وصولها.';
      empty.append(icon, title, sub);
      dom.notifListWrap.appendChild(empty);
      return;
    }

    for (const item of items) {
      const meta = LEVEL_META[item.level] || LEVEL_META.info;
      const card = document.createElement('article');
      card.className = `notif-item ${meta.cls}${item.isRead ? ' is-read' : ' is-unread'}`;

      const iconBox = document.createElement('div');
      iconBox.className = `notif-item-icon ${meta.cls}`;
      iconBox.setAttribute('aria-hidden', 'true');
      iconBox.textContent = meta.icon;

      const content = document.createElement('div');
      content.className = 'notif-item-content';

      const head = document.createElement('div');
      head.className = 'notif-item-head';

      const titleEl = document.createElement('h3');
      titleEl.className = 'notif-item-title';
      titleEl.textContent = item.title;

      const timeEl = document.createElement('span');
      timeEl.className = 'notif-item-time';
      timeEl.textContent = formatRelativeTime(item.createdAtMs, item.createdAt);

      head.append(titleEl, timeEl);
      content.appendChild(head);

      if (item.body) {
        const bodyEl = document.createElement('p');
        bodyEl.className = 'notif-item-body';
        bodyEl.textContent = item.body;
        content.appendChild(bodyEl);
      }

      const foot = document.createElement('div');
      foot.className = 'notif-item-foot';

      const typeBadge = document.createElement('span');
      typeBadge.className = 'notif-type-chip';
      typeBadge.textContent = TYPE_LABELS[item.type] || 'إشعار';
      foot.appendChild(typeBadge);

      const actions = document.createElement('div');
      actions.className = 'notif-item-actions';

      if (isSafeInternalLink(item.internalLink)) {
        const goBtn = document.createElement('button');
        goBtn.type = 'button';
        goBtn.className = 'btn btn-primary btn-xs';
        goBtn.textContent = 'فتح المحتوى';
        goBtn.addEventListener('click', () => {
          markSingleRead(item.id);
          closeNotifModal();
          navigateInternalLink(item.internalLink);
        });
        actions.appendChild(goBtn);
      }

      if (!item.isRead) {
        const readBtn = document.createElement('button');
        readBtn.type = 'button';
        readBtn.className = 'btn btn-secondary btn-xs';
        readBtn.textContent = 'تحديد كمقروء';
        readBtn.addEventListener('click', () => markSingleRead(item.id));
        actions.appendChild(readBtn);
      }

      foot.appendChild(actions);
      content.appendChild(foot);

      card.append(iconBox, content);
      dom.notifListWrap.appendChild(card);
    }
  }

  function switchNotifTab(tab) {
    state.activeTab = tab === 'settings' ? 'settings' : 'list';
    if (dom.notifTabListBtn) dom.notifTabListBtn.classList.toggle('active', state.activeTab === 'list');
    if (dom.notifTabSettingsBtn) dom.notifTabSettingsBtn.classList.toggle('active', state.activeTab === 'settings');
    if (dom.notifListPane) dom.notifListPane.classList.toggle('hidden', state.activeTab !== 'list');
    if (dom.notifSettingsPane) dom.notifSettingsPane.classList.toggle('hidden', state.activeTab !== 'settings');
  }

  function openNotifModal() {
    if (!dom.notifModal) return;
    const wasOpen = state.modalOpen;
    state.modalOpen = true;
    dom.notifModal.classList.remove('hidden');
    switchNotifTab(state.activeTab);
    renderNotificationList();
    syncPreferencesUI();
    if (!wasOpen && window.AlkamelNav && typeof window.AlkamelNav.pushOverlay === 'function') {
      window.AlkamelNav.pushOverlay('notifModal', () => closeNotifModal(true));
    }
  }

  function closeNotifModal(fromPopstate = false) {
    if (!dom.notifModal) return;
    const wasOpen = state.modalOpen;
    state.modalOpen = false;
    dom.notifModal.classList.add('hidden');
    if (wasOpen && window.AlkamelNav && typeof window.AlkamelNav.popOverlay === 'function') {
      window.AlkamelNav.popOverlay('notifModal', fromPopstate);
    }
  }

  async function markSingleRead(id) {
    const found = state.notifications.find((n) => n.id === id);
    if (found && !found.isRead) {
      found.isRead = true;
      updateBellBadge();
      renderNotificationList();
    }
    await apiFetch(`/api/notifications/${encodeURIComponent(id)}/read`, { method: 'POST', body: '{}' });
  }

  async function markAllRead() {
    for (const n of state.notifications) n.isRead = true;
    updateBellBadge();
    renderNotificationList();
    const res = await apiFetch('/api/notifications/read-all', { method: 'POST', body: '{}' });
    if (res.ok) showToast('تم تحديد جميع الإشعارات كمقروءة.');
  }

  async function savePreferencesFromUI() {
    const payload = {
      enabled: dom.prefEnabled ? dom.prefEnabled.checked : true,
      newContentEnabled: dom.prefNewContent ? dom.prefNewContent.checked : true,
      adminNoticesEnabled: dom.prefAdmin ? dom.prefAdmin.checked : true,
      popupsEnabled: dom.prefPopups ? dom.prefPopups.checked : true,
      soundEnabled: dom.prefSound ? dom.prefSound.checked : false
    };
    state.preferences = { ...state.preferences, ...payload };
    syncPreferencesUI();
    if (dom.prefSaveStatus) dom.prefSaveStatus.textContent = 'جاري الحفظ...';
    const res = await apiFetch('/api/notifications/preferences', {
      method: 'PUT',
      body: JSON.stringify(payload)
    });
    if (res.ok && res.data?.preferences) {
      state.preferences = res.data.preferences;
      syncPreferencesUI();
      if (dom.prefSaveStatus) dom.prefSaveStatus.textContent = 'تم حفظ إعدادات الإشعارات لهذا الجهاز.';
      await loadBootstrap(false);
    } else if (dom.prefSaveStatus) {
      dom.prefSaveStatus.textContent = 'تعذر حفظ الإعدادات.';
    }
  }

  // --------------------------------------------------------------------------
  // In-Page Live Floating Notification Banner (Toast Stack)
  // --------------------------------------------------------------------------
  function shouldDisplayNotificationForViewer(notif) {
    if (!notif) return false;
    if (!state.globalSettings.notificationsEnabled) return false;
    if (!state.preferences.enabled) return false;
    if (notif.type === 'new_content' && !state.preferences.newContentEnabled) return false;
    if (notif.type === 'admin' && !state.preferences.adminNoticesEnabled && notif.level !== 'urgent') return false;
    return true;
  }

  function showInPageNotificationBanner(notif) {
    if (!dom.inPageStack || !shouldDisplayNotificationForViewer(notif)) return;
    const meta = LEVEL_META[notif.level] || LEVEL_META.info;

    // Limit max visible stacked banners to 3 so the screen never feels cluttered
    while (dom.inPageStack.children.length >= 3) {
      dom.inPageStack.removeChild(dom.inPageStack.firstChild);
    }

    const banner = document.createElement('div');
    banner.className = `inpage-notif-card ${meta.cls}`;
    banner.setAttribute('role', 'status');

    const icon = document.createElement('span');
    icon.className = `inpage-notif-icon ${meta.cls}`;
    icon.setAttribute('aria-hidden', 'true');
    icon.textContent = meta.icon;

    const main = document.createElement('div');
    main.className = 'inpage-notif-main';

    const title = document.createElement('div');
    title.className = 'inpage-notif-title';
    title.textContent = notif.title;
    main.appendChild(title);

    if (notif.body) {
      const body = document.createElement('div');
      body.className = 'inpage-notif-body';
      body.textContent = notif.body;
      main.appendChild(body);
    }

    const actionRow = document.createElement('div');
    actionRow.className = 'inpage-notif-actions';
    if (isSafeInternalLink(notif.internalLink)) {
      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'btn btn-primary btn-xs';
      openBtn.textContent = 'عرض الآن';
      openBtn.addEventListener('click', () => {
        markSingleRead(notif.id);
        banner.remove();
        navigateInternalLink(notif.internalLink);
      });
      actionRow.appendChild(openBtn);
    }
    const dismissBtn = document.createElement('button');
    dismissBtn.type = 'button';
    dismissBtn.className = 'inpage-notif-close';
    dismissBtn.setAttribute('aria-label', 'إغلاق الإشعار');
    dismissBtn.textContent = '✕';
    dismissBtn.addEventListener('click', () => banner.remove());

    if (actionRow.children.length > 0) main.appendChild(actionRow);
    banner.append(icon, main, dismissBtn);
    dom.inPageStack.appendChild(banner);

    playSubtleChime();

    setTimeout(() => {
      if (banner.parentNode) {
        banner.classList.add('is-leaving');
        setTimeout(() => banner.remove(), 260);
      }
    }, 7500);
  }

  // --------------------------------------------------------------------------
  // Popup Announcement Modal (Image, Internal Link, Display Countdown, Anti-Repeat)
  // --------------------------------------------------------------------------
  function clearAnnouncementTimer() {
    if (state.countdownTimer) {
      clearInterval(state.countdownTimer);
      state.countdownTimer = null;
    }
  }

  function closeCurrentAnnouncement(trackDismiss = false, fromPopstate = false) {
    clearAnnouncementTimer();
    const current = state.currentAnnouncement;
    state.currentAnnouncement = null;
    if (dom.popupModal) dom.popupModal.classList.add('hidden');
    if (current && window.AlkamelNav && typeof window.AlkamelNav.popOverlay === 'function') {
      window.AlkamelNav.popOverlay('popupModal', fromPopstate);
    }

    if (current && trackDismiss) {
      recordLocalAnnouncementTouch(current.id, 'dismiss');
      apiFetch(`/api/announcements/${encodeURIComponent(current.id)}/track`, {
        method: 'POST',
        body: JSON.stringify({ event: 'dismiss' })
      });
    }

    // Show next eligible announcement in queue after a brief pause if any
    if (state.announcementQueue.length > 0) {
      setTimeout(() => showNextQueuedAnnouncement(), 400);
    }
  }

  function showAnnouncementModal(ann) {
    if (!dom.popupModal || !ann || !canShowAnnouncementLocally(ann)) return;
    clearAnnouncementTimer();
    state.currentAnnouncement = ann;

    if (dom.popupPriorityBadge) {
      const isImportant = ann.priority === 'important';
      dom.popupPriorityBadge.textContent = isImportant ? 'إعلان مهم' : 'إعلان من الإدارة';
      dom.popupPriorityBadge.classList.toggle('is-important', isImportant);
    }

    if (dom.popupTitle) dom.popupTitle.textContent = ann.title;
    if (dom.popupBody) {
      dom.popupBody.textContent = ann.body || '';
      dom.popupBody.classList.toggle('hidden', !ann.body);
    }

    if (dom.popupMediaWrap) {
      dom.popupMediaWrap.textContent = '';
      if (isSafeAnnouncementImage(ann.imageUrl)) {
        const img = document.createElement('img');
        img.src = ann.imageUrl;
        img.alt = ann.title || 'صورة الإعلان';
        img.className = 'ann-popup-image';
        img.loading = 'lazy';
        img.decoding = 'async';
        dom.popupMediaWrap.appendChild(img);
        dom.popupMediaWrap.classList.remove('hidden');
      } else {
        dom.popupMediaWrap.classList.add('hidden');
      }
    }

    if (dom.popupMeta) {
      const parts = [];
      if (ann.endsAtMs > 0) {
        const endDate = new Date(ann.endsAtMs).toLocaleString('ar-EG', {
          month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'
        });
        parts.push(`متاح حتى: ${endDate}`);
      }
      dom.popupMeta.textContent = parts.join(' • ');
      dom.popupMeta.classList.toggle('hidden', parts.length === 0);
    }

    if (dom.popupCtaBtn) {
      if (isSafeInternalLink(ann.internalLink)) {
        dom.popupCtaBtn.textContent = ann.ctaLabel || 'عرض التفاصيل';
        dom.popupCtaBtn.classList.remove('hidden');
      } else {
        dom.popupCtaBtn.classList.add('hidden');
      }
    }

    // Optional on-screen auto-close countdown (displaySeconds > 0)
    const displaySecs = Math.max(0, Number(ann.displaySeconds || 0));
    if (displaySecs > 0 && dom.popupTimerChip && dom.popupProgressTrack && dom.popupProgressFill) {
      state.countdownRemaining = displaySecs;
      dom.popupTimerChip.textContent = `يُغلق تلقائياً خلال ${state.countdownRemaining} ث`;
      dom.popupTimerChip.classList.remove('hidden');
      dom.popupProgressTrack.classList.remove('hidden');
      dom.popupProgressFill.style.width = '100%';

      state.countdownTimer = setInterval(() => {
        state.countdownRemaining -= 1;
        if (state.countdownRemaining <= 0) {
          closeCurrentAnnouncement(false);
          return;
        }
        dom.popupTimerChip.textContent = `يُغلق تلقائياً خلال ${state.countdownRemaining} ث`;
        const pct = Math.max(0, Math.min(100, (state.countdownRemaining / displaySecs) * 100));
        dom.popupProgressFill.style.width = `${pct}%`;
      }, 1000);
    } else {
      if (dom.popupTimerChip) dom.popupTimerChip.classList.add('hidden');
      if (dom.popupProgressTrack) dom.popupProgressTrack.classList.add('hidden');
    }

    dom.popupModal.classList.remove('hidden');
    if (window.AlkamelNav && typeof window.AlkamelNav.pushOverlay === 'function') {
      window.AlkamelNav.pushOverlay('popupModal', () => closeCurrentAnnouncement(true, true));
    }

    // Track impression both locally & server-side to prevent annoying repeats
    recordLocalAnnouncementTouch(ann.id, 'impression');
    apiFetch(`/api/announcements/${encodeURIComponent(ann.id)}/track`, {
      method: 'POST',
      body: JSON.stringify({ event: 'impression' })
    });
  }

  function showNextQueuedAnnouncement() {
    if (state.currentAnnouncement) return;
    while (state.announcementQueue.length > 0) {
      const next = state.announcementQueue.shift();
      if (canShowAnnouncementLocally(next)) {
        showAnnouncementModal(next);
        return;
      }
    }
  }

  function enqueueAnnouncements(list) {
    if (!Array.isArray(list) || !list.length) return;
    for (const ann of list) {
      if (!canShowAnnouncementLocally(ann)) continue;
      if (state.currentAnnouncement && state.currentAnnouncement.id === ann.id) continue;
      if (state.announcementQueue.some((q) => q.id === ann.id)) continue;
      state.announcementQueue.push(ann);
    }
    showNextQueuedAnnouncement();
  }

  // --------------------------------------------------------------------------
  // Bootstrap, Live WS Events & Scheduled Announcements Polling
  // --------------------------------------------------------------------------
  async function loadBootstrap(allowPopups = true) {
    const res = await apiFetch('/api/notifications/bootstrap');
    if (!res.ok || !res.data) return;

    state.notifications = Array.isArray(res.data.notifications) ? res.data.notifications : [];
    if (res.data.preferences) state.preferences = res.data.preferences;
    if (res.data.settings) state.globalSettings = res.data.settings;

    updateBellBadge();
    syncPreferencesUI();
    if (state.modalOpen) renderNotificationList();

    if (allowPopups && Array.isArray(res.data.announcements) && res.data.announcements.length > 0) {
      // Short polite delay so the main magazine grid renders cleanly before popup appears
      setTimeout(() => enqueueAnnouncements(res.data.announcements), 650);
    }
  }

  async function pollScheduledAnnouncements() {
    if (!state.globalSettings.popupsEnabled) return;
    const res = await apiFetch('/api/announcements/active');
    if (res.ok && Array.isArray(res.data?.announcements) && res.data.announcements.length > 0) {
      enqueueAnnouncements(res.data.announcements);
    }
  }

  function handleLiveWsEvent(data) {
    if (!data || !data.type) return;

    if (data.type === 'notification:new' && data.notification) {
      const notif = data.notification;
      if (!shouldDisplayNotificationForViewer(notif)) return;
      if (!state.notifications.some((n) => n.id === notif.id)) {
        state.notifications.unshift({ ...notif, isRead: false });
        if (state.notifications.length > 100) state.notifications.length = 100;
      }
      updateBellBadge();
      if (state.modalOpen) renderNotificationList();
      showInPageNotificationBanner(notif);
      return;
    }

    if (data.type === 'announcement:active' && data.announcement) {
      state.globalSettings.popupsEnabled = true;
      enqueueAnnouncements([data.announcement]);
      return;
    }

    if (data.type === 'announcement:stopped') {
      const stopId = Number(data.announcementId || 0);
      state.announcementQueue = state.announcementQueue.filter((a) => a.id !== stopId);
      if (state.currentAnnouncement && state.currentAnnouncement.id === stopId) {
        closeCurrentAnnouncement(false);
      }
    }
  }

  function bindEvents() {
    if (dom.bellBtn) dom.bellBtn.addEventListener('click', openNotifModal);
    if (dom.notifCloseBtn) dom.notifCloseBtn.addEventListener('click', closeNotifModal);
    if (dom.notifModal) {
      dom.notifModal.addEventListener('click', (e) => {
        if (e.target === dom.notifModal) closeNotifModal();
      });
    }

    if (dom.notifTabListBtn) dom.notifTabListBtn.addEventListener('click', () => switchNotifTab('list'));
    if (dom.notifTabSettingsBtn) dom.notifTabSettingsBtn.addEventListener('click', () => switchNotifTab('settings'));

    if (dom.notifFilterAllBtn) {
      dom.notifFilterAllBtn.addEventListener('click', () => {
        state.listFilter = 'all';
        dom.notifFilterAllBtn.classList.add('active');
        if (dom.notifFilterUnreadBtn) dom.notifFilterUnreadBtn.classList.remove('active');
        renderNotificationList();
      });
    }
    if (dom.notifFilterUnreadBtn) {
      dom.notifFilterUnreadBtn.addEventListener('click', () => {
        state.listFilter = 'unread';
        dom.notifFilterUnreadBtn.classList.add('active');
        if (dom.notifFilterAllBtn) dom.notifFilterAllBtn.classList.remove('active');
        renderNotificationList();
      });
    }
    if (dom.notifMarkAllReadBtn) dom.notifMarkAllReadBtn.addEventListener('click', markAllRead);

    [dom.prefEnabled, dom.prefNewContent, dom.prefAdmin, dom.prefPopups, dom.prefSound].forEach((input) => {
      if (input) input.addEventListener('change', savePreferencesFromUI);
    });

    if (dom.popupCloseBtn) dom.popupCloseBtn.addEventListener('click', () => closeCurrentAnnouncement(true));
    if (dom.popupDismissBtn) dom.popupDismissBtn.addEventListener('click', () => closeCurrentAnnouncement(true));
    if (dom.popupModal) {
      dom.popupModal.addEventListener('click', (e) => {
        if (e.target === dom.popupModal) closeCurrentAnnouncement(true);
      });
    }
    if (dom.popupCtaBtn) {
      dom.popupCtaBtn.addEventListener('click', () => {
        const ann = state.currentAnnouncement;
        if (!ann) return;
        const link = ann.internalLink;
        recordLocalAnnouncementTouch(ann.id, 'dismiss');
        apiFetch(`/api/announcements/${encodeURIComponent(ann.id)}/track`, {
          method: 'POST',
          body: JSON.stringify({ event: 'click' })
        });
        closeCurrentAnnouncement(false);
        if (isSafeInternalLink(link)) navigateInternalLink(link);
      });
    }

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        if (state.currentAnnouncement) closeCurrentAnnouncement(true);
        else if (state.modalOpen) closeNotifModal();
      }
    });

    window.addEventListener('alkamel:ws-event', (e) => {
      handleLiveWsEvent(e.detail);
    });
  }

  document.addEventListener('DOMContentLoaded', () => {
    cacheDom();
    if (!dom.bellBtn && !dom.popupModal) return;
    ensureViewerId();
    bindEvents();
    loadBootstrap(true);
    // Periodically check for scheduled announcements whose start time has just arrived
    state.schedulePollTimer = setInterval(pollScheduledAnnouncements, 60 * 1000);
  });
})();
