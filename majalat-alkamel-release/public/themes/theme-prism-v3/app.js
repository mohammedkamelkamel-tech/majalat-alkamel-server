(() => {
  'use strict';

  const THEME_ID = 'theme-prism-v3';
  const ROUTE_CACHE_TTL_MS = 120000;
  const ROUTE_CACHE_MAX = 64;
  const API_DEFAULT_TIMEOUT_MS = 8500;
  const BROWSE_SESSION_CACHE_KEY = 'alkamel_pr_browse_cache_v1';
  const BROWSE_SESSION_TTL_MS = 300000;
  const POSTER_CACHE_NAME = 'alkamel-prism-posters-v1';
  const HOME_SNAPSHOT_KEY = 'alkamel_pr_home_snapshot_v2';
  const HOME_SNAPSHOT_TTL_MS = 24 * 60 * 60 * 1000;
  const ANN_TOUCH_STORAGE_KEY = 'alkamel_pr_ann_touch_v1';
  const LAST_WATCHED_STORAGE_KEY = 'alkamel_last_watched_episodes_v1';
  const routeCache = new Map();
  const inflightRequests = new Map();
  const preloadedImageUrls = new Set();

  const FALLBACK_POSTER_SVG =
    'data:image/svg+xml;charset=UTF-8,' +
    encodeURIComponent(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 340"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#3B1D6E"/><stop offset="52%" stop-color="#6D28D9"/><stop offset="100%" stop-color="#A78BFA"/></linearGradient></defs><rect width="240" height="340" fill="url(#g)"/><circle cx="120" cy="155" r="34" fill="#1E0B38" fill-opacity="0.82"/><polygon points="111,139 140,155 111,171" fill="#FBBF24"/></svg>'
    );

  const STORY_RING_CLASSES = [
    'ring-series',
    'ring-movies',
    'ring-islamic',
    'ring-anime',
    'ring-docs',
    'ring-live'
  ];

  function getDeviceId() {
    try {
      let id = localStorage.getItem('alkamel_device_id');
      if (!id) {
        id = `pr_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 9)}`;
        localStorage.setItem('alkamel_device_id', id);
      }
      return id;
    } catch (_e) {
      return 'pr_guest';
    }
  }

  const DEVICE_ID = getDeviceId();

  const state = {
    sections: [],
    mostViewed: [],
    exclusiveSeries: [],
    exclusiveMovies: [],
    heroSlides: [],
    heroActiveIdx: 0,
    heroTimer: null,
    heroCleanup: null,
    promoBanners: { enabled: true, intervalSec: 5, slides: [], activeIdx: 0, timer: null, paused: false },
    liveChannels: [],
    favorites: new Set(),
    progressMap: new Map(),
    notifications: [],
    unreadCount: 0,
    announcementQueue: [],
    currentAnnouncement: null,
    annCountdownTimer: null,
    annPollTimer: null,
    browseCtx: { sectionId: null, itemId: null, filter: '', title: '', page: 1, hasMore: false, items: [], breadcrumbs: [], parentTarget: null, signature: '' },
    currentRoute: { view: 'home', sectionId: null, itemId: null, filter: '', title: '', q: '' },
    overlayStack: [],
    scrollByHash: new Map(),
    suppressNextPop: false,
    suppressPopTimer: null,
    navDepth: 0,
    currentPlaylist: [],
    currentIndex: -1,
    currentItem: null,
    isPlayerOpen: false,
    player: {
      isOpen: false,
      userDismissed: false,
      itemId: null,
      item: null,
      openedAt: 0,
      pendingCatalogRefresh: false
    },
    playerCleanup: null,
    browseAbort: null,
    browseSeq: 0,
    browseInFlightKey: '',
    browseSlowTimer: null,
    browseBgRetryTimer: null,
    capsuleAutoCleanup: null,
    homeShelves: [],
    cacheVersion: 0,
    lastCacheCheckAt: 0,
    cacheCheckInFlight: false,
    flushDeferredCatalogRefresh: null,
    renderSigs: {
      stories: '',
      sections: '',
      hero: '',
      promo: '',
      series: '',
      movies: '',
      live: '',
      shelves: ''
    },
    chat: {
      isOpen: false,
      initialized: false,
      guestToken: '',
      me: null,
      canModerate: false,
      settings: { enabled: true, allowGuests: true, maxMessageLength: 600 },
      messages: [],
      onlineUsers: [],
      unreadCount: 0,
      ws: null,
      wsConnected: false,
      reconnectTimer: null,
      reconnectAttempt: 0,
      pingTimer: null,
      muteTimer: null,
      statusMode: 'idle',
      statusText: '',
      sending: false,
      previousBottomTab: 'home'
    }
  };

  if ('scrollRestoration' in history) {
    try { history.scrollRestoration = 'manual'; } catch (_e) {}
  }

  const $ = (id) => document.getElementById(id);

  function esc(val) {
    return String(val == null ? '' : val)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function normalizeAr(text) {
    return String(text || '')
      .toLowerCase()
      .replace(/[أإآ]/g, 'ا')
      .replace(/ة/g, 'ه')
      .replace(/ى/g, 'ي')
      .replace(/[\u064B-\u065F]/g, '')
      .trim();
  }

  function formatViews(num) {
    const n = Math.max(0, Number(num || 0));
    if (n >= 1000000) return `${(n / 1000000).toFixed(1).replace(/\.0$/, '')}M`;
    if (n >= 1000) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}K`;
    return String(n);
  }

  function getSectionTitle(sec) {
    return String(sec?.name || sec?.title || 'قسم').trim();
  }

  function getSectionIcon(sec) {
    const name = normalizeAr(getSectionTitle(sec));
    const type = String(sec?.type || sec?.sectionType || '').toLowerCase();
    if (name.includes('اسلام') || name.includes('واحه') || name.includes('قران')) return '🕌';
    if (name.includes('انمي') || name.includes('كرتون') || name.includes('اطفال')) return '✨';
    if (name.includes('وثائق') || name.includes('برامج')) return '🌍';
    if (name.includes('رمضان')) return '🌙';
    if (name.includes('مسلسل') || type === 'series') return '📺';
    if (name.includes('فيلم') || name.includes('افلام') || type === 'movies') return '🎬';
    if (name.includes('صوت') || name.includes('بودكاست') || type === 'audio') return '🎙️';
    if (name.includes('كتب') || name.includes('مقال')) return '📚';
    return '🎞️';
  }

  function resolveAssetUrl(rawUrl) {
    const s = String(rawUrl || '').trim();
    if (!s) return '';
    if (s.startsWith('data:') || s.startsWith('blob:') || /^https?:\/\//i.test(s) || s.startsWith('/')) {
      return s;
    }
    if (/^(uploads|posters|api|assets|themes)\//i.test(s)) {
      return `/${s}`;
    }
    return `/${s.replace(/^\.\/+/, '')}`;
  }

  function getItemPoster(item) {
    const raw = item?.posterUrl || item?.thumbnailUrl || item?.imageUrl || item?.coverUrl || '';
    return resolveAssetUrl(raw) || FALLBACK_POSTER_SVG;
  }

  function getSectionPosterCandidates(sec) {
    if (!sec || typeof sec !== 'object') return [];
    const seen = new Set();
    const out = [];
    const pushUrl = (raw) => {
      const resolved = resolveAssetUrl(raw);
      if (!resolved || resolved === FALLBACK_POSTER_SVG || seen.has(resolved)) return;
      seen.add(resolved);
      out.push(resolved);
    };
    pushUrl(sec.posterUrl);
    if (Array.isArray(sec.collagePosters)) {
      for (const cp of sec.collagePosters.slice(0, 2)) pushUrl(cp);
    }
    if (sec.id !== undefined && sec.id !== null && String(sec.id).trim() !== '') {
      const ver = Math.max(1, Number(state.cacheVersion || 1));
      pushUrl(`/api/section-poster/${encodeURIComponent(sec.id)}?fallback=1&v=${ver}`);
    }
    return out;
  }

  function getItemTypeLabel(item) {
    if (!item) return '';
    if (item.type === 'folder') return 'مسلسل';
    if (item.type === 'movie' || item.type === 'video') return 'فيلم';
    if (item.type === 'audio') return 'صوتي';
    if (item.type === 'article') return 'مقال';
    return '';
  }

  function isSeriesTitle(item) {
    if (!item || typeof item !== 'object') return false;
    if (item.kind === 'section') return false;
    if (item.mostViewedEntity === 'series_folder') return true;
    if (item.mostViewedEntity === 'movie') return false;
    return String(item.type || '').toLowerCase() === 'folder';
  }

  function isMovieTitle(item) {
    if (!item || typeof item !== 'object') return false;
    if (item.kind === 'section') return false;
    if (item.mostViewedEntity === 'movie') return true;
    if (item.mostViewedEntity === 'series_folder') return false;
    const t = String(item.type || '').toLowerCase();
    if (t === 'movie') return true;
    if (t === 'video' && !item.parentItemId && !item.parent_item_id) return true;
    return false;
  }

  function isSeriesOrMovieTitle(item) {
    return isSeriesTitle(item) || isMovieTitle(item);
  }

  function buildBrowseSignature(items) {
    if (!Array.isArray(items)) return '';
    return items.map((it) => `${it.id}:${getItemPoster(it)}:${it.views || 0}:${it.isFavorite ? 1 : 0}`).join('|');
  }

  function warmPosterCacheStorage(urls) {
    if (!Array.isArray(urls) || !urls.length) return;
    if (typeof window === 'undefined' || !window.caches || typeof window.caches.open !== 'function') return;
    const clean = urls.filter((u) => u && !u.startsWith('data:') && u.startsWith('/')).slice(0, 12);
    if (!clean.length) return;
    window.caches.open(POSTER_CACHE_NAME).then((cache) => {
      for (const u of clean) {
        cache.match(u).then((hit) => {
          if (!hit) cache.add(u).catch(() => {});
        }).catch(() => {});
      }
    }).catch(() => {});
  }

  function preloadImageUrls(urls, { maxCount = 12, cacheWarm = false } = {}) {
    if (!Array.isArray(urls)) return;
    const queued = [];
    for (const raw of urls) {
      if (queued.length >= maxCount) break;
      const u = resolveAssetUrl(raw);
      if (!u || u.startsWith('data:') || preloadedImageUrls.has(u)) continue;
      preloadedImageUrls.add(u);
      queued.push(u);
      try {
        const img = new Image();
        img.decoding = 'async';
        img.src = u;
      } catch (_e) {}
    }
    if (cacheWarm && queued.length) {
      warmPosterCacheStorage(queued);
    }
  }

  function preloadSectionImages(sections) {
    if (!Array.isArray(sections) || !sections.length) return;
    const urls = [];
    for (const sec of sections.slice(0, 12)) {
      const candidates = getSectionPosterCandidates(sec);
      if (candidates[0]) urls.push(candidates[0]);
    }
    preloadImageUrls(urls, { maxCount: 12, cacheWarm: true });
  }

  function compactSnapshotItem(it) {
    if (!it || typeof it !== 'object') return null;
    return {
      id: it.id,
      title: it.title || it.name || '',
      type: it.type || '',
      kind: it.kind || '',
      mostViewedEntity: it.mostViewedEntity || '',
      posterUrl: it.posterUrl || it.thumbnailUrl || it.imageUrl || it.coverUrl || '',
      sectionName: it.sectionName || '',
      releaseYear: it.releaseYear || '',
      views: Number(it.views || 0),
      totalViews: Number(it.totalViews ?? it.views ?? 0),
      episodesCount: Number(it.episodesCount || it.childrenCount || 0),
      childrenCount: Number(it.childrenCount || 0),
      rating: it.rating || '',
      badgeLabel: it.badgeLabel || '',
      isNew: Boolean(it.isNew || it.isRecentlyUpdated),
      latestActivityMs: Number(it.latestActivityMs || 0),
      updatedAt: it.updatedAt || ''
    };
  }

  function compactSnapshotSection(sec) {
    if (!sec || typeof sec !== 'object') return null;
    return {
      id: sec.id,
      name: sec.name || sec.title || '',
      type: sec.type || sec.sectionType || '',
      posterUrl: sec.posterUrl || '',
      collagePosters: Array.isArray(sec.collagePosters) ? sec.collagePosters.slice(0, 1) : [],
      itemsCount: Number(sec.itemsCount || sec.itemCount || sec.totalItems || 0)
    };
  }

  function saveHomeSnapshot(payload) {
    try {
      const compact = {
        ts: Date.now(),
        cacheVersion: Number(payload.cfg?.cacheVersion || state.cacheVersion || 0),
        cfg: payload.cfg ? {
          siteName: payload.cfg.siteName || '',
          showLiveButton: payload.cfg.showLiveButton !== false,
          promoBanners: payload.cfg.promoBanners || null,
          cacheVersion: Number(payload.cfg.cacheVersion || state.cacheVersion || 0)
        } : null,
        sections: Array.isArray(payload.sections) ? payload.sections.map(compactSnapshotSection).filter(Boolean) : [],
        exclusiveSeries: Array.isArray(payload.exclusiveSeries) ? payload.exclusiveSeries.slice(0, 10).map(compactSnapshotItem).filter(Boolean) : [],
        exclusiveMovies: Array.isArray(payload.exclusiveMovies) ? payload.exclusiveMovies.slice(0, 10).map(compactSnapshotItem).filter(Boolean) : [],
        featuredItems: Array.isArray(payload.featuredItems) ? payload.featuredItems.slice(0, 6).map(compactSnapshotItem).filter(Boolean) : [],
        liveChannels: Array.isArray(payload.liveChannels)
          ? payload.liveChannels.slice(0, 12).map((ch) => ({
            id: ch.id,
            name: ch.name || '',
            category: ch.category || 'مباشر',
            streamUrl: ch.streamUrl || ''
          }))
          : [],
        shelves: Array.isArray(payload.shelves)
          ? payload.shelves.slice(0, 4).map((sh) => ({
            section: compactSnapshotSection(sh.section),
            items: Array.isArray(sh.items) ? sh.items.slice(0, 8).map(compactSnapshotItem).filter(Boolean) : []
          })).filter((sh) => sh.section && sh.items.length > 0)
          : []
      };
      localStorage.setItem(HOME_SNAPSHOT_KEY, JSON.stringify(compact));
    } catch (_e) {}
  }

  function loadHomeSnapshot() {
    try {
      const raw = localStorage.getItem(HOME_SNAPSHOT_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return null;
      if (Date.now() - Number(parsed.ts || 0) > HOME_SNAPSHOT_TTL_MS) return null;
      return parsed;
    } catch (_e) {
      return null;
    }
  }

  function buildSectionsSig(list) {
    if (!Array.isArray(list) || !list.length) return 'empty';
    return list.map((s) => `${s.id}:${getSectionTitle(s)}:${s.posterUrl || s.collagePosters?.[0] || ''}:${Number(s.itemsCount || s.itemCount || s.totalItems || 0)}`).join('|');
  }

  function buildCardsSig(list) {
    if (!Array.isArray(list) || !list.length) return 'empty';
    return list.map((it) => `${it.id}:${it.title || it.name || ''}:${getItemPoster(it)}:${Number(it.totalViews ?? it.views ?? 0)}:${Number(it.episodesCount || 0)}:${Number(it.latestActivityMs || 0)}:${it.updatedAt || ''}`).join('|');
  }

  function syncFavoriteButtonsInDom() {
    document.querySelectorAll('[data-hero-fav]').forEach((btn) => {
      const id = String(btn.dataset.heroFav || '');
      if (!id) return;
      const isFav = state.favorites.has(id);
      btn.classList.toggle('is-saved', isFav);
      btn.textContent = formatFavoriteLabel(isFav);
    });
    if (state.currentItem && $('prFavBtn')) {
      const isFav = state.favorites.has(String(state.currentItem.id));
      $('prFavBtn').classList.toggle('is-saved', isFav);
      $('prFavBtn').textContent = formatFavoriteLabel(isFav);
    }
  }

  let prDelegatedImgListenersBound = false;

  function markPrImageLoaded(img) {
    if (img && img.naturalWidth > 0) {
      img.classList.add('is-loaded');
    }
  }

  function handlePrImageError(img) {
    if (!img) return;
    const rawQueue = String(img.dataset.fallbacks || '').trim();
    if (rawQueue) {
      const parts = rawQueue.split('|').map((s) => s.trim()).filter(Boolean);
      const nextUrl = parts.shift();
      img.dataset.fallbacks = parts.join('|');
      if (nextUrl && img.getAttribute('src') !== nextUrl) {
        img.src = nextUrl;
        return;
      }
    }
    if (String(img.dataset.fallbackMode || '') === 'emblem') {
      img.classList.remove('is-loaded');
      img.style.display = 'none';
      return;
    }
    const curSrc = img.getAttribute('src') || '';
    if (curSrc && curSrc !== FALLBACK_POSTER_SVG) {
      img.src = FALLBACK_POSTER_SVG;
    }
    img.classList.add('is-loaded');
  }

  function ensureDelegatedImageListeners() {
    if (prDelegatedImgListenersBound) return;
    prDelegatedImgListenersBound = true;
    document.addEventListener('load', (ev) => {
      const img = ev.target;
      if (img && img.tagName === 'IMG' && img.dataset.prBound === '1') {
        markPrImageLoaded(img);
      }
    }, true);
    document.addEventListener('error', (ev) => {
      const img = ev.target;
      if (img && img.tagName === 'IMG' && img.dataset.prBound === '1') {
        handlePrImageError(img);
      }
    }, true);
  }

  function bindFallbackImages(rootEl) {
    if (!rootEl) return;
    ensureDelegatedImageListeners();
    rootEl.querySelectorAll('img').forEach((img) => {
      if (img.dataset.prBound === '1') return;
      img.dataset.prBound = '1';
      if (img.complete) {
        if (img.naturalWidth > 0) {
          markPrImageLoaded(img);
        } else {
          handlePrImageError(img);
        }
      }
    });
  }

  function renderCardsInBatches(grid, items, cardOpts = {}, { append = false, batchSize = 18 } = {}) {
    if (!grid) return;
    const token = (Number(grid._prBatchToken || 0) + 1);
    grid._prBatchToken = token;
    if (!append) grid.textContent = '';
    if (!Array.isArray(items) || !items.length) return;

    const mountSlice = (startIdx) => {
      if (grid._prBatchToken !== token) return;
      const slice = items.slice(startIdx, startIdx + batchSize);
      if (!slice.length) return;
      const tmp = document.createElement('div');
      tmp.innerHTML = slice.map((it) => buildMediaCardHtml(it, cardOpts)).join('');
      const frag = document.createDocumentFragment();
      while (tmp.firstChild) frag.appendChild(tmp.firstChild);
      grid.appendChild(frag);
      bindFallbackImages(grid);
      const nextIdx = startIdx + slice.length;
      if (nextIdx < items.length) {
        if (typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(() => mountSlice(nextIdx));
        } else {
          setTimeout(() => mountSlice(nextIdx), 16);
        }
      }
    };
    mountSlice(0);
  }

  let toastTimer = null;
  function showToast(msg) {
    const el = $('prToast');
    if (!el) return;
    el.textContent = String(msg || '');
    el.classList.remove('pr-hidden');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('pr-hidden'), 2600);
  }

  function peekRouteCacheEntry(url) {
    const hit = routeCache.get(url);
    if (hit && Date.now() - hit.ts < ROUTE_CACHE_TTL_MS) return hit;
    return null;
  }

  function peekRouteCache(url) {
    const hit = peekRouteCacheEntry(url);
    return hit ? hit.data : null;
  }

  function readBrowseSessionStore() {
    try {
      const raw = sessionStorage.getItem(BROWSE_SESSION_CACHE_KEY);
      if (!raw) return { version: state.cacheVersion || 0, entries: {} };
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || !parsed.entries || typeof parsed.entries !== 'object') {
        return { version: state.cacheVersion || 0, entries: {} };
      }
      if (state.cacheVersion > 0 && Number(parsed.version || 0) !== state.cacheVersion) {
        return { version: state.cacheVersion, entries: {} };
      }
      return parsed;
    } catch (_e) {
      return { version: state.cacheVersion || 0, entries: {} };
    }
  }

  function readBrowseSessionCache(url) {
    try {
      const store = readBrowseSessionStore();
      const entry = store.entries[url];
      if (!entry || !entry.data || !Array.isArray(entry.data.items)) return null;
      if (Date.now() - Number(entry.ts || 0) > BROWSE_SESSION_TTL_MS) return null;
      return entry;
    } catch (_e) {
      return null;
    }
  }

  function writeBrowseSessionCache(url, data) {
    try {
      if (!url || !data || !Array.isArray(data.items)) return;
      const store = readBrowseSessionStore();
      store.version = state.cacheVersion || store.version || 0;
      store.entries[url] = { ts: Date.now(), data };
      const keys = Object.keys(store.entries);
      if (keys.length > 16) {
        keys.sort((a, b) => Number(store.entries[b]?.ts || 0) - Number(store.entries[a]?.ts || 0));
        const trimmed = {};
        for (const k of keys.slice(0, 16)) trimmed[k] = store.entries[k];
        store.entries = trimmed;
      }
      sessionStorage.setItem(BROWSE_SESSION_CACHE_KEY, JSON.stringify(store));
    } catch (_e) {}
  }

  function clearBrowseSessionCache() {
    try { sessionStorage.removeItem(BROWSE_SESSION_CACHE_KEY); } catch (_e) {}
  }

  function formatTimeMMSS(sec) {
    const total = Math.max(0, Math.floor(Number(sec || 0)));
    if (!total) return '';
    const hrs = Math.floor(total / 3600);
    const mins = Math.floor((total % 3600) / 60);
    const rem = total % 60;
    const mm = String(mins).padStart(2, '0');
    const ss = String(rem).padStart(2, '0');
    return hrs > 0 ? `${hrs}:${mm}:${ss}` : `${mm}:${ss}`;
  }

  function loadLastWatchedMap() {
    try {
      const raw = localStorage.getItem(LAST_WATCHED_STORAGE_KEY);
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (_e) {
      return {};
    }
  }

  function saveLastWatchedMap(map) {
    try {
      const entries = Object.entries(map || {});
      if (entries.length > 200) {
        entries.sort((a, b) => Number(b[1]?.updatedAt || 0) - Number(a[1]?.updatedAt || 0));
        localStorage.setItem(LAST_WATCHED_STORAGE_KEY, JSON.stringify(Object.fromEntries(entries.slice(0, 200))));
      } else {
        localStorage.setItem(LAST_WATCHED_STORAGE_KEY, JSON.stringify(map || {}));
      }
    } catch (_e) {}
  }

  function getSeriesWatchKey(parentItemId, sectionId) {
    if (parentItemId) return `parent:${String(parentItemId)}`;
    if (sectionId) return `section:${String(sectionId)}`;
    return '';
  }

  function getLastWatchedForSeries(parentItemId, sectionId) {
    const key = getSeriesWatchKey(parentItemId, sectionId);
    if (!key) return null;
    const map = loadLastWatchedMap();
    return map[key] || null;
  }

  function setLastWatchedEpisode(parentItemId, sectionId, ep, positionSeconds = null, durationSeconds = null) {
    const key = getSeriesWatchKey(parentItemId, sectionId);
    if (!key || !ep || !ep.id) return null;
    const map = loadLastWatchedMap();
    const prev = map[key] && String(map[key].episodeId) === String(ep.id) ? map[key] : null;
    const entry = {
      episodeId: String(ep.id),
      episodeTitle: String(ep.title || ep.name || 'حلقة'),
      positionSeconds: positionSeconds !== null && Number.isFinite(Number(positionSeconds))
        ? Math.max(0, Math.floor(Number(positionSeconds)))
        : Number(prev?.positionSeconds || 0),
      durationSeconds: durationSeconds !== null && Number.isFinite(Number(durationSeconds))
        ? Math.max(0, Math.floor(Number(durationSeconds)))
        : Number(prev?.durationSeconds || 0),
      updatedAt: Date.now()
    };
    map[key] = entry;
    saveLastWatchedMap(map);
    return entry;
  }

  function clearLastWatchedEpisode(parentItemId, sectionId) {
    const key = getSeriesWatchKey(parentItemId, sectionId);
    if (!key) return;
    const map = loadLastWatchedMap();
    if (map[key]) {
      delete map[key];
      saveLastWatchedMap(map);
    }
  }

  function formatFavoriteLabel(isFav) {
    return isFav ? 'المفضلة ❤️' : 'المفضلة 🤍';
  }

  async function apiGet(url, { useCache = false, signal, timeoutMs = API_DEFAULT_TIMEOUT_MS } = {}) {
    if (useCache) {
      const hit = peekRouteCache(url);
      if (hit) return hit;
      if (!signal && inflightRequests.has(url)) {
        return inflightRequests.get(url);
      }
    }
    const runFetch = (async () => {
      const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
      let timedOut = false;
      let timeoutHandle = null;
      const onExternalAbort = () => {
        if (ctrl) {
          try { ctrl.abort(); } catch (_e) {}
        }
      };
      if (signal && ctrl) {
        if (signal.aborted) {
          ctrl.abort();
        } else {
          signal.addEventListener('abort', onExternalAbort, { once: true });
        }
      }
      if (ctrl && Number(timeoutMs) > 0) {
        timeoutHandle = setTimeout(() => {
          timedOut = true;
          try { ctrl.abort(); } catch (_e) {}
        }, Number(timeoutMs));
      }

      try {
        const res = await fetch(url, {
          credentials: 'same-origin',
          cache: useCache ? 'default' : 'no-store',
          headers: { 'X-Device-Id': DEVICE_ID },
          signal: ctrl ? ctrl.signal : signal
        });
        if (!res.ok) {
          let serverMsg = '';
          try {
            const errJson = await res.json();
            serverMsg = String(errJson?.message || errJson?.error || '').trim();
          } catch (_e) {}
          const err = new Error(serverMsg || `HTTP ${res.status}`);
          err.status = res.status;
          err.serverMessage = serverMsg;
          throw err;
        }
        const data = await res.json();
        if (useCache) {
          routeCache.set(url, { ts: Date.now(), data });
          if (routeCache.size > ROUTE_CACHE_MAX) {
            const oldestKey = routeCache.keys().next().value;
            if (oldestKey) routeCache.delete(oldestKey);
          }
        }
        return data;
      } catch (err) {
        if (timedOut) {
          const tErr = new Error('انتهت مهلة تحميل المحتوى — اضغط إعادة المحاولة.');
          tErr.isTimeout = true;
          tErr.serverMessage = tErr.message;
          throw tErr;
        }
        throw err;
      } finally {
        if (timeoutHandle) clearTimeout(timeoutHandle);
        if (signal && ctrl) {
          try { signal.removeEventListener('abort', onExternalAbort); } catch (_e) {}
        }
      }
    })();

    if (useCache && !signal) {
      inflightRequests.set(url, runFetch);
      runFetch.finally(() => {
        if (inflightRequests.get(url) === runFetch) inflightRequests.delete(url);
      }).catch(() => {});
    }
    return runFetch;
  }

  async function apiMutate(url, method = 'POST', body = {}) {
    const res = await fetch(url, {
      method,
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
        'X-Device-Id': DEVICE_ID
      },
      body: method === 'DELETE' ? undefined : JSON.stringify(body || {})
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json().catch(() => ({ ok: true }));
  }

  function clearContainerMedia(container) {
    if (!container) return;
    container.querySelectorAll('video, audio').forEach((m) => {
      try { m.pause(); m.removeAttribute('src'); m.load(); } catch (_e) {}
    });
    container.textContent = '';
  }

  function navigateSafeTarget(rawTarget) {
    const target = String(rawTarget || '').trim();
    if (!target) return false;
    const low = target.toLowerCase();
    if (low.startsWith('javascript:') || low.startsWith('data:') || low.startsWith('vbscript:')) return false;

    if (target.startsWith('#/')) {
      const parsed = parseHash(target);
      if (parsed.view === 'home') goHome();
      else if (parsed.view === 'sections') openSectionsDirectory();
      else if (parsed.view === 'search') openSearchView(parsed.q);
      else if (parsed.view === 'browse') openBrowse(parsed);
      return true;
    }
    if (target === '/live' || low === '#live') {
      openLiveModal();
      return true;
    }
    if (/^https?:\/\//i.test(target) || target.startsWith('/')) {
      window.open(target, '_blank', 'noopener');
      return true;
    }
    return false;
  }

  // =========================================================================
  // Real History & Hash Navigation Stack (WebView/Mobile Safe Back)
  // =========================================================================
  function buildHash(route) {
    const r = route || { view: 'home' };
    if (r.view === 'sections') return '#/sections';
    if (r.view === 'search') return r.q ? `#/search?q=${encodeURIComponent(r.q)}` : '#/search';
    if (r.view === 'browse') {
      if (r.itemId) return `#/item/${encodeURIComponent(r.itemId)}`;
      if (r.sectionId) return `#/section/${encodeURIComponent(r.sectionId)}`;
      if (r.filter) return `#/filter/${encodeURIComponent(r.filter)}`;
    }
    return '#/';
  }

  function parseHash(raw) {
    const full = String(raw !== undefined ? raw : (window.location.hash || ''));
    const base = full.split('__ov=')[0].replace(/^#\/?/, '').trim();
    if (!base) return { view: 'home', sectionId: null, itemId: null, filter: '', title: '', q: '' };
    if (base === 'sections') return { view: 'sections', sectionId: null, itemId: null, filter: '', title: 'الأقسام الرئيسية', q: '' };
    if (base.startsWith('search')) {
      const idx = base.indexOf('?');
      const params = idx >= 0 ? new URLSearchParams(base.slice(idx + 1)) : new URLSearchParams();
      return { view: 'search', sectionId: null, itemId: null, filter: '', title: 'البحث', q: (params.get('q') || '').trim() };
    }
    const secM = base.match(/^section\/(\d+)/i);
    if (secM) {
      const sec = state.sections.find((s) => String(s.id) === String(secM[1]));
      return { view: 'browse', sectionId: secM[1], itemId: null, filter: '', title: sec ? getSectionTitle(sec) : 'القسم', q: '' };
    }
    const itemM = base.match(/^item\/(\d+)/i);
    if (itemM) return { view: 'browse', sectionId: null, itemId: itemM[1], filter: '', title: 'المحتوى', q: '' };
    const filterM = base.match(/^filter\/([a-z0-9_]+)/i);
    if (filterM) {
      const f = filterM[1].toLowerCase();
      const map = {
        exclusive_series: '🔥 حصري المسلسلات',
        exclusive_movies: '🎬 حصري الأفلام',
        most_viewed_titles: '🔥 الأكثر مشاهدة',
        most_viewed: '🔥 الأكثر مشاهدة',
        favorites: 'قائمتي المفضلة',
        featured: 'العروض المميزة',
        exclusive: 'العروض الحصرية'
      };
      return { view: 'browse', sectionId: null, itemId: null, filter: f === 'most_viewed' ? 'most_viewed_titles' : f, title: map[f] || 'تصفح', q: '' };
    }
    return { view: 'home', sectionId: null, itemId: null, filter: '', title: '', q: '' };
  }

  function saveScroll() {
    const curHash = buildHash(state.currentRoute);
    const y = Math.max(0, Math.round(window.scrollY || window.pageYOffset || 0));
    state.scrollByHash.set(curHash, y);
    try {
      const st = history.state && history.state.prNav ? history.state : null;
      if (st && st.kind === 'route') {
        history.replaceState({ ...st, scrollY: y }, '', window.location.hash || curHash);
      }
    } catch (_e) {}
  }

  function restoreScroll(y = 0) {
    const target = Math.max(0, Number(y || 0));
    requestAnimationFrame(() => {
      window.scrollTo({ top: target, behavior: 'auto' });
      if (target > 0) {
        setTimeout(() => {
          if (Math.abs((window.scrollY || 0) - target) > 24) {
            window.scrollTo({ top: target, behavior: 'auto' });
          }
        }, 80);
      }
    });
  }

  function pushRouteHistory(route, { replace = false } = {}) {
    const hash = buildHash(route);
    if (!replace) {
      saveScroll();
      state.navDepth += 1;
    }
    state.currentRoute = { ...route };
    const payload = { prNav: 1, kind: 'route', route: { ...route }, depth: state.navDepth, scrollY: 0 };
    try {
      if (replace) history.replaceState(payload, '', hash);
      else history.pushState(payload, '', hash);
    } catch (_e) {}
  }

  function pushOverlay(id, closeFn) {
    const existing = state.overlayStack.find((o) => o.id === id);
    if (existing) {
      existing.closeFn = closeFn;
      return;
    }
    saveScroll();
    state.overlayStack.push({ id, closeFn });
    state.navDepth += 1;
    const baseHash = buildHash(state.currentRoute);
    const ovHash = `${baseHash}__ov=${encodeURIComponent(id)}`;
    try {
      history.pushState({
        prNav: 1,
        kind: 'overlay',
        overlayId: id,
        route: { ...state.currentRoute },
        depth: state.navDepth,
        scrollY: Math.max(0, Math.round(window.scrollY || 0))
      }, '', ovHash);
    } catch (_e) {}
  }

  function isAnyMediaPlayerOpen() {
    const playerModal = $('prPlayerModal');
    const liveModal = $('prLiveModal');
    const playerDomOpen = Boolean(playerModal && !playerModal.classList.contains('pr-hidden'));
    const liveDomOpen = Boolean(liveModal && !liveModal.classList.contains('pr-hidden'));
    return Boolean(state.isPlayerOpen || state.player.isOpen || playerDomOpen || liveDomOpen);
  }

  function popOverlay(id, fromPopstate = false) {
    const idx = state.overlayStack.findIndex((o) => o.id === id);
    if (idx !== -1) state.overlayStack.splice(idx, 1);
    if (!fromPopstate && history.state && history.state.prNav && history.state.kind === 'overlay' && history.state.overlayId === id) {
      state.suppressNextPop = true;
      if (state.suppressPopTimer) clearTimeout(state.suppressPopTimer);
      state.suppressPopTimer = setTimeout(() => { state.suppressNextPop = false; }, 450);
      if (state.navDepth > 0) state.navDepth -= 1;
      try { history.back(); } catch (_e) { state.suppressNextPop = false; }
    }
  }

  function closeAllOverlaysSilently({ includePlayer = false } = {}) {
    const kept = [];
    while (state.overlayStack.length) {
      const top = state.overlayStack.pop();
      if (!top) continue;
      if (!includePlayer && (top.id === 'player' || top.id === 'live')) {
        kept.unshift(top);
        continue;
      }
      try { top.closeFn(true, { userInitiated: Boolean(includePlayer), reason: 'silent-close' }); } catch (_e) {}
    }
    if (kept.length) {
      state.overlayStack.push(...kept);
    }
  }

  // =========================================================================
  // View & Bottom Navigation Switching
  // =========================================================================
  function setActiveBottomTab(tabKey) {
    document.querySelectorAll('#prBottomNav .pr-bnav-item').forEach((btn) => {
      btn.classList.toggle('is-active', btn.dataset.nav === tabKey);
    });
  }

  function showView(viewName) {
    $('prHomeView')?.classList.toggle('pr-hidden', viewName !== 'home');
    $('prSectionsDirView')?.classList.toggle('pr-hidden', viewName !== 'sections');
    $('prBrowseView')?.classList.toggle('pr-hidden', viewName !== 'browse');
    $('prSearchView')?.classList.toggle('pr-hidden', viewName !== 'search');
  }

  function cancelPendingBrowseWork() {
    state.browseSeq += 1;
    state.browseInFlightKey = '';
    if (state.browseSlowTimer) {
      clearTimeout(state.browseSlowTimer);
      state.browseSlowTimer = null;
    }
    if (state.browseBgRetryTimer) {
      clearTimeout(state.browseBgRetryTimer);
      state.browseBgRetryTimer = null;
    }
    if (state.browseAbort) {
      try { state.browseAbort.abort(); } catch (_e) {}
      state.browseAbort = null;
    }
  }

  function goHome({ fromHistory = false, scrollY = null } = {}) {
    if (!fromHistory && state.currentRoute.view === 'home' && !state.overlayStack.length) {
      window.scrollTo({ top: 0, behavior: 'smooth' });
      return;
    }
    cancelPendingBrowseWork();
    closeAllOverlaysSilently();
    showView('home');
    setActiveBottomTab('home');
    if (!fromHistory) {
      if (buildHash(state.currentRoute) !== '#/') {
        pushRouteHistory({ view: 'home', sectionId: null, itemId: null, filter: '', title: '', q: '' });
      }
      restoreScroll(scrollY != null ? scrollY : (state.scrollByHash.get('#/') || 0));
    } else {
      state.currentRoute = { view: 'home', sectionId: null, itemId: null, filter: '', title: '', q: '' };
      restoreScroll(scrollY != null ? scrollY : (state.scrollByHash.get('#/') || 0));
    }
  }

  function openSectionsDirectory({ fromHistory = false, scrollY = 0 } = {}) {
    if (!fromHistory && state.currentRoute.view === 'sections' && !state.overlayStack.length) {
      window.scrollTo({ top: 0, behavior: 'smooth' });
      return;
    }
    cancelPendingBrowseWork();
    closeAllOverlaysSilently();
    renderSectionsDirectory();
    showView('sections');
    setActiveBottomTab('sections');
    const route = { view: 'sections', sectionId: null, itemId: null, filter: '', title: 'الأقسام الرئيسية', q: '' };
    if (!fromHistory) pushRouteHistory(route);
    else state.currentRoute = route;
    restoreScroll(scrollY);
  }

  function openSearchView(initialQuery = '', { fromHistory = false } = {}) {
    cancelPendingBrowseWork();
    closeAllOverlaysSilently();
    showView('search');
    setActiveBottomTab('search');
    const input = $('prSearchInput');
    if (input && initialQuery !== undefined) input.value = initialQuery;
    const route = { view: 'search', sectionId: null, itemId: null, filter: '', title: 'البحث', q: String(initialQuery || '').trim() };
    if (!fromHistory) pushRouteHistory(route);
    else state.currentRoute = route;
    if (route.q) runSearch(route.q);
    else if (input) setTimeout(() => { try { input.focus(); } catch (_e) {} }, 60);
  }

  // =========================================================================
  // 1. Main Sections Circular Strip ("الأقسام الرئيسية" — Real Sections Only)
  // =========================================================================
  function renderStoriesStrip() {
    const track = $('prStoriesTrack');
    const countEl = $('prStoriesCount');
    if (!track) return;

    const realSections = Array.isArray(state.sections) ? state.sections : [];
    const sig = buildSectionsSig(realSections);
    if (state.renderSigs.stories === sig && track.children.length > 0) return;
    state.renderSigs.stories = sig;
    if (countEl) countEl.textContent = realSections.length ? `${realSections.length} قسم` : '';

    if (!realSections.length) {
      track.innerHTML = '<div class="pr-empty-note">لا توجد أقسام مضافة حالياً — أضف الأقسام من لوحة التحكم.</div>';
      return;
    }

    track.innerHTML = realSections.map((sec, idx) => {
      const title = getSectionTitle(sec);
      const ringClass = STORY_RING_CLASSES[idx % STORY_RING_CLASSES.length];
      const candidates = getSectionPosterCandidates(sec);
      const primaryPoster = candidates[0] || '';
      const fallbackList = candidates.slice(1).join('|');
      const emblem = getSectionIcon(sec);
      const imgLoadAttrs = idx < 6
        ? 'width="60" height="60" loading="eager" fetchpriority="high" decoding="async"'
        : 'width="60" height="60" loading="lazy" decoding="async"';

      const innerMarkup = primaryPoster
        ? `<span class="pr-story-emblem" aria-hidden="true">${emblem}</span><img src="${esc(primaryPoster)}" data-fallbacks="${esc(fallbackList)}" data-fallback-mode="emblem" alt="${esc(title)}" class="pr-story-img" ${imgLoadAttrs} />`
        : `<span class="pr-story-emblem" aria-hidden="true">${emblem}</span>`;

      return `
        <button
          type="button"
          class="pr-story-item"
          role="listitem"
          data-open-section="${esc(sec.id)}"
          data-section-id="${esc(sec.id)}"
          data-section-title="${esc(title)}"
          aria-label="${esc(title)}"
        >
          <span class="pr-story-ring ${esc(ringClass)}">
            <span class="pr-story-inner">${innerMarkup}</span>
          </span>
          <span class="pr-story-label">${esc(title)}</span>
        </button>
      `;
    }).join('');

    bindFallbackImages(track);
  }

  // =========================================================================
  // 2. Hero Carousel
  // =========================================================================
  function buildHeroSpecLine(item) {
    const parts = [];
    if (item.type === 'folder') parts.push('الموسم الجديد');
    else if (item.sectionName) parts.push(item.sectionName);
    else parts.push('عرض مميز');

    parts.push(item.releaseYear ? `دقة 4K HDR • ${item.releaseYear}` : 'دقة 4K HDR');

    if (item.type === 'folder' && Number(item.childrenCount || item.episodesCount || 0) > 0) {
      parts.push(`الحلقة ${Number(item.childrenCount || item.episodesCount)} متاحة الآن`);
    } else if (Number(item.views || 0) > 0) {
      parts.push(`${formatViews(item.views)} مشاهدة متاحة الآن`);
    } else {
      parts.push('متاح للمشاهدة الآن');
    }
    return parts.join(' • ');
  }

  function buildHeroRating(item, idx) {
    if (item && Number(item.rating) > 0) return Number(item.rating).toFixed(1);
    return (9.4 - Math.min(idx, 5) * 0.1).toFixed(1);
  }

  function renderHeroCarousel() {
    const track = $('prHeroTrack');
    const dotsEl = $('prHeroDots');
    if (!track || !dotsEl) return;

    const slides = state.heroSlides.slice(0, 6);
    const sig = buildCardsSig(slides);
    if (state.renderSigs.hero === sig && track.children.length > 0) {
      syncFavoriteButtonsInDom();
      return;
    }
    state.renderSigs.hero = sig;
    if (!slides.length) {
      track.innerHTML = `
        <article class="pr-hero-slide">
          <div class="pr-hero-bg-fallback" aria-hidden="true"></div>
          <div class="pr-hero-scrim" aria-hidden="true"></div>
          <div class="pr-hero-body">
            <div class="pr-hero-top-pills">
              <span class="pr-rating-pill">9.4 ★</span>
              <span class="pr-popular-pill">الأكثر شعبية 🔥</span>
              <span class="pr-badge-new pr-badge-sm"><span class="pr-dot-glow"></span><span>NEW</span></span>
            </div>
            <h1 class="pr-hero-slide-title">استراحة الكامل — مكتبتك المحلية الشاملة</h1>
            <p class="pr-hero-specs">الموسم الجديد • دقة 4K HDR • بث مباشر سريع عبر الشبكة المحلية</p>
            <div class="pr-hero-cta-row">
              <button type="button" class="pr-btn-watch" data-hero-action="browse-sections">شاهد الآن ▶</button>
              <button type="button" class="pr-btn-mylist" data-hero-action="open-favorites">المفضلة ❤️</button>
            </div>
          </div>
        </article>
      `;
      dotsEl.innerHTML = '<button type="button" class="pr-hero-dot is-active" aria-label="الشريحة 1"></button>';
      return;
    }

    track.innerHTML = slides.map((item, idx) => {
      const poster = getItemPoster(item);
      const isFav = state.favorites.has(String(item.id)) || Boolean(item.isFavorite);
      const rating = buildHeroRating(item, idx);
      const specs = buildHeroSpecLine(item);
      const isNew = Boolean(item.isNew) || idx === 0;
      return `
        <article class="pr-hero-slide" data-slide-index="${idx}" data-item-id="${esc(item.id)}">
          ${poster !== FALLBACK_POSTER_SVG
            ? `<img src="${esc(poster)}" alt="${esc(item.title || '')}" class="pr-hero-bg" width="640" height="360" ${idx === 0 ? 'loading="eager" fetchpriority="high"' : 'loading="lazy"'} decoding="async" />`
            : '<div class="pr-hero-bg-fallback" aria-hidden="true"></div>'}
          <div class="pr-hero-scrim" aria-hidden="true"></div>
          <div class="pr-hero-body">
            <div class="pr-hero-top-pills">
              <span class="pr-rating-pill">${esc(rating)} ★</span>
              <span class="pr-popular-pill">الأكثر شعبية 🔥</span>
              ${isNew ? '<span class="pr-badge-new pr-badge-sm"><span class="pr-dot-glow"></span><span>NEW</span></span>' : ''}
            </div>
            <h1 class="pr-hero-slide-title">${esc(item.title || 'عرض مميز')}</h1>
            <p class="pr-hero-specs">${esc(specs)}</p>
            <div class="pr-hero-cta-row">
              <button type="button" class="pr-btn-watch" data-hero-watch="${esc(item.id)}" data-hero-type="${esc(item.type || '')}">شاهد الآن ▶</button>
              <button type="button" class="pr-btn-mylist ${isFav ? 'is-saved' : ''}" data-hero-fav="${esc(item.id)}">${formatFavoriteLabel(isFav)}</button>
            </div>
          </div>
        </article>
      `;
    }).join('');

    dotsEl.innerHTML = slides.map((_, idx) => (
      `<button type="button" class="pr-hero-dot ${idx === 0 ? 'is-active' : ''}" data-hero-dot="${idx}" aria-label="الشريحة ${idx + 1}"></button>`
    )).join('');

    bindFallbackImages(track);
    bindHeroCarouselScroll(track, dotsEl, slides.length);
  }

  function setHeroDotActive(dotsEl, activeIdx) {
    state.heroActiveIdx = activeIdx;
    dotsEl.querySelectorAll('.pr-hero-dot').forEach((d, i) => {
      d.classList.toggle('is-active', i === activeIdx);
    });
  }

  function scrollCarouselHorizontally(track, slide) {
    if (!track || !slide) return;
    // Scroll ONLY the horizontal carousel track (never scrollIntoView, which hijacks vertical mobile scroll)
    const targetLeft = slide.offsetLeft - Math.max(0, (track.clientWidth - slide.clientWidth) / 2);
    try {
      track.scrollTo({ left: targetLeft, behavior: 'smooth' });
    } catch (_e) {
      track.scrollLeft = targetLeft;
    }
  }

  function bindHeroCarouselScroll(track, dotsEl, total) {
    if (state.heroCleanup) {
      state.heroCleanup();
      state.heroCleanup = null;
    }
    if (state.heroTimer) {
      clearInterval(state.heroTimer);
      state.heroTimer = null;
    }
    if (total <= 1) return;

    let scrollDebounce = null;
    let resumeTimer = null;
    let paused = false;

    const onScroll = () => {
      if (scrollDebounce) clearTimeout(scrollDebounce);
      scrollDebounce = setTimeout(() => {
        const slides = track.querySelectorAll('.pr-hero-slide');
        if (!slides.length) return;
        const center = track.getBoundingClientRect().left + track.clientWidth / 2;
        let closest = 0;
        let minDist = Infinity;
        for (let idx = 0; idx < slides.length; idx++) {
          const rect = slides[idx].getBoundingClientRect();
          const dist = Math.abs((rect.left + rect.width / 2) - center);
          if (dist < minDist) {
            minDist = dist;
            closest = idx;
          }
        }
        setHeroDotActive(dotsEl, closest);
      }, 90);
    };

    const pauseAuto = () => {
      paused = true;
      if (resumeTimer) {
        clearTimeout(resumeTimer);
        resumeTimer = null;
      }
    };

    const resumeAuto = () => {
      if (resumeTimer) clearTimeout(resumeTimer);
      resumeTimer = setTimeout(() => { paused = false; }, 4500);
    };

    track.addEventListener('scroll', onScroll, { passive: true });
    track.addEventListener('pointerdown', pauseAuto, { passive: true });
    track.addEventListener('pointerup', resumeAuto, { passive: true });
    track.addEventListener('touchstart', pauseAuto, { passive: true });
    track.addEventListener('touchend', resumeAuto, { passive: true });

    dotsEl.onclick = (ev) => {
      const btn = ev.target.closest('[data-hero-dot]');
      if (!btn) return;
      const idx = Number(btn.dataset.heroDot || 0);
      const slide = track.querySelector(`.pr-hero-slide[data-slide-index="${idx}"]`);
      if (slide) {
        scrollCarouselHorizontally(track, slide);
        setHeroDotActive(dotsEl, idx);
      }
    };

    state.heroTimer = setInterval(() => {
      if (paused || document.hidden || $('prHomeView')?.classList.contains('pr-hidden')) return;
      // Only auto-advance while hero is near viewport so off-screen scrolling stays 100% smooth
      if ((window.scrollY || 0) > 420) return;
      const next = (state.heroActiveIdx + 1) % total;
      const slide = track.querySelector(`.pr-hero-slide[data-slide-index="${next}"]`);
      if (slide) {
        scrollCarouselHorizontally(track, slide);
        setHeroDotActive(dotsEl, next);
      }
    }, 6500);

    state.heroCleanup = () => {
      if (scrollDebounce) clearTimeout(scrollDebounce);
      if (resumeTimer) clearTimeout(resumeTimer);
      if (state.heroTimer) {
        clearInterval(state.heroTimer);
        state.heroTimer = null;
      }
      track.removeEventListener('scroll', onScroll);
      track.removeEventListener('pointerdown', pauseAuto);
      track.removeEventListener('pointerup', resumeAuto);
      track.removeEventListener('touchstart', pauseAuto);
      track.removeEventListener('touchend', resumeAuto);
    };
  }

  // =========================================================================
  // Admin Rotating Promo Banner Slider (Synced with Admin & ZIP Backup)
  // =========================================================================
  function renderPromoBanners() {
    const wrap = $('prPromoBannerWrap');
    const stage = $('prPromoStage');
    const dots = $('prPromoDots');
    if (!wrap || !stage || !dots) return;

    const pb = state.promoBanners;
    const promoSig = pb.enabled && Array.isArray(pb.slides) && pb.slides.length
      ? `${pb.intervalSec}|` + pb.slides.map((s) => `${s.imageUrl || ''}:${s.title || ''}:${s.targetUrl || ''}`).join('|')
      : 'hidden';
    if (state.renderSigs.promo === promoSig) return;
    state.renderSigs.promo = promoSig;

    if (pb.timer) {
      clearInterval(pb.timer);
      pb.timer = null;
    }

    if (!pb.enabled || !Array.isArray(pb.slides) || !pb.slides.length) {
      wrap.classList.add('pr-hidden');
      stage.textContent = '';
      dots.classList.add('pr-hidden');
      return;
    }

    wrap.classList.remove('pr-hidden');
    const showSlide = (idx) => {
      const safeIdx = ((idx % pb.slides.length) + pb.slides.length) % pb.slides.length;
      pb.activeIdx = safeIdx;
      const slide = pb.slides[safeIdx];
      const slideImg = resolveAssetUrl(slide.imageUrl || '');
      stage.innerHTML = `
        <button type="button" class="pr-promo-slide" data-promo-url="${esc(slide.targetUrl || '')}">
          <img src="${esc(slideImg)}" alt="${esc(slide.title || 'إعلان استراحة الكامل')}" width="640" height="360" ${safeIdx === 0 ? 'loading="eager"' : 'loading="lazy"'} decoding="async" />
          ${(slide.title || slide.subtitle) ? `
            <div class="pr-promo-caption">
              ${slide.title ? `<div class="pr-promo-caption-title">${esc(slide.title)}</div>` : ''}
              ${slide.subtitle ? `<div class="pr-promo-caption-sub">${esc(slide.subtitle)}</div>` : ''}
            </div>
          ` : ''}
        </button>
      `;
      bindFallbackImages(stage);
      dots.querySelectorAll('.pr-hero-dot').forEach((d, i) => d.classList.toggle('is-active', i === safeIdx));
    };

    if (pb.slides.length > 1) {
      dots.classList.remove('pr-hidden');
      dots.innerHTML = pb.slides.map((_, i) => (
        `<button type="button" class="pr-hero-dot ${i === 0 ? 'is-active' : ''}" data-promo-dot="${i}" aria-label="إعلان ${i + 1}"></button>`
      )).join('');
      dots.onclick = (ev) => {
        const b = ev.target.closest('[data-promo-dot]');
        if (b) showSlide(Number(b.dataset.promoDot || 0));
      };
      const ms = Math.max(3, Math.min(20, Number(pb.intervalSec || 5))) * 1000;
      pb.timer = setInterval(() => {
        if (!pb.paused && !document.hidden && !$('prHomeView')?.classList.contains('pr-hidden') && (window.scrollY || 0) <= 650) {
          showSlide(pb.activeIdx + 1);
        }
      }, ms);
    } else {
      dots.classList.add('pr-hidden');
    }

    if (pb.resumeTimer) {
      clearTimeout(pb.resumeTimer);
      pb.resumeTimer = null;
    }
    stage.onpointerdown = () => {
      pb.paused = true;
      if (pb.resumeTimer) {
        clearTimeout(pb.resumeTimer);
        pb.resumeTimer = null;
      }
    };
    stage.onpointerup = () => {
      if (pb.resumeTimer) clearTimeout(pb.resumeTimer);
      pb.resumeTimer = setTimeout(() => { pb.paused = false; pb.resumeTimer = null; }, 3500);
    };
    showSlide(0);
  }

  // =========================================================================
  // 3. Main Sections Capsule Strip ("الأقسام الرئيسية")
  // =========================================================================
  function renderMainSections() {
    const wrap = $('prMainSectionsWrap');
    const track = $('prMainSectionsTrack');
    const countEl = $('prMainSectionsCount');
    const drawerNav = $('prDrawerNav');
    if (!track || !wrap) return;

    const list = state.sections;
    const sig = buildSectionsSig(list);
    if (state.renderSigs.sections === sig && track.children.length > 0) return;
    state.renderSigs.sections = sig;
    if (countEl) countEl.textContent = list.length ? `${list.length} قسم` : '';

    if (!list.length) {
      track.innerHTML = '<div class="pr-empty-note">لا توجد أقسام مضافة حالياً — أضف الأقسام من لوحة الإدارة.</div>';
    } else {
      track.innerHTML = list.map((sec, i) => {
        const icon = getSectionIcon(sec);
        const title = getSectionTitle(sec);
        const cnt = Number(sec.itemsCount || sec.itemCount || sec.totalItems || 0);
        return `
          <button type="button" class="pr-section-capsule pr-cap-${i % 6}" data-open-section="${esc(sec.id)}" data-section-title="${esc(title)}">
            <span class="pr-capsule-icon" aria-hidden="true">${icon}</span>
            <span>${esc(title)}</span>
            ${cnt > 0 ? `<span class="pr-capsule-count">${cnt}</span>` : ''}
          </button>
        `;
      }).join('');
    }

    if (drawerNav) {
      const baseLinks = `
        <button type="button" class="pr-drawer-item is-active" data-drawer-action="home"><span>🏠 الصفحة الرئيسية</span></button>
        <button type="button" class="pr-drawer-item" data-drawer-action="exclusive-series"><span>🔥 حصري المسلسلات</span></button>
        <button type="button" class="pr-drawer-item" data-drawer-action="exclusive-movies"><span>🎬 حصري الأفلام</span></button>
        <button type="button" class="pr-drawer-item" data-drawer-action="favorites"><span>♥ قائمتي المفضلة</span></button>
        <button type="button" class="pr-drawer-item" data-drawer-action="live"><span>📡 البث المباشر</span></button>
        <button type="button" class="pr-drawer-item" data-drawer-action="notifications"><span>🔔 الإشعارات</span></button>
      `;
      const secLinks = list.map((sec) => (
        `<button type="button" class="pr-drawer-item" data-open-section="${esc(sec.id)}" data-section-title="${esc(getSectionTitle(sec))}">
          <span>${getSectionIcon(sec)} ${esc(getSectionTitle(sec))}</span>
        </button>`
      )).join('');
      drawerNav.innerHTML = baseLinks + secLinks;
    }

    setupGentleCapsuleAutoScroll();
  }

  function setupGentleCapsuleAutoScroll() {
    // Native CSS horizontal scroll only: eliminates 60fps forced layout reflows on mobile devices
    if (state.capsuleAutoCleanup) {
      state.capsuleAutoCleanup();
      state.capsuleAutoCleanup = null;
    }
  }

  function renderSectionsDirectory() {
    const grid = $('prSectionsDirGrid');
    const countEl = $('prSectionsDirCount');
    if (!grid) return;
    if (countEl) countEl.textContent = `${state.sections.length} قسم`;
    if (!state.sections.length) {
      grid.innerHTML = '<div class="pr-empty-note">لا توجد أقسام مضافة حالياً.</div>';
      return;
    }
    grid.innerHTML = state.sections.map((sec, i) => {
      const title = getSectionTitle(sec);
      const cnt = Number(sec.itemsCount || sec.itemCount || sec.totalItems || 0);
      const candidates = getSectionPosterCandidates(sec);
      const primaryPoster = candidates[0] || '';
      const fallbackList = candidates.slice(1).join('|');
      const emblem = getSectionIcon(sec);
      const visualHtml = primaryPoster
        ? `<span class="pr-section-dir-visual"><span class="pr-section-dir-icon" aria-hidden="true">${emblem}</span><img src="${esc(primaryPoster)}" data-fallbacks="${esc(fallbackList)}" data-fallback-mode="emblem" alt="${esc(title)}" class="pr-section-dir-thumb" width="56" height="56" loading="lazy" decoding="async" /></span>`
        : `<span class="pr-section-dir-visual"><span class="pr-section-dir-icon" aria-hidden="true">${emblem}</span></span>`;
      return `
        <button type="button" class="pr-section-dir-card pr-cap-${i % 6}" data-open-section="${esc(sec.id)}" data-section-title="${esc(title)}">
          ${visualHtml}
          <span class="pr-section-dir-name">${esc(title)}</span>
          <span class="pr-section-dir-meta">${cnt > 0 ? `${cnt} عنصر` : 'تصفح القسم ←'}</span>
        </button>
      `;
    }).join('');
    bindFallbackImages(grid);
  }

  // =========================================================================
  // 4. Exclusive Series ("🔥 حصري المسلسلات") & Exclusive Movies ("🎬 حصري الأفلام")
  // =========================================================================
  function buildMediaCardHtml(item, { showNewBadge = true, lastWatchedEntry = null, showLastWatchedToggle = false, seriesParentId = null, seriesSectionId = null } = {}) {
    const isSectionCard = item.kind === 'section';
    const sectionCandidates = isSectionCard ? getSectionPosterCandidates({ ...item, id: item.sectionId || item.id }) : [];
    const poster = isSectionCard
      ? (sectionCandidates[0] || FALLBACK_POSTER_SVG)
      : getItemPoster(item);
    const fallbackList = isSectionCard ? sectionCandidates.slice(1).join('|') : '';
    const title = item.title || item.name || (isSectionCard ? 'قسم' : 'عنصر');
    const typeLabel = isSectionCard ? (item.sectionTypeLabel || 'قسم') : (item.badgeLabel || getItemTypeLabel(item));
    const views = Number(item.totalViews ?? item.views ?? 0);
    const isNew = !isSectionCard && showNewBadge && Boolean(item.isNew || item.isRecentlyUpdated);
    const isPlayableEpisode = !isSectionCard && item.type !== 'folder' && showLastWatchedToggle;
    const isLastWatched = Boolean(
      isPlayableEpisode &&
      lastWatchedEntry &&
      String(lastWatchedEntry.episodeId) === String(item.id)
    );
    const lwTimeText = isLastWatched && Number(lastWatchedEntry?.positionSeconds || 0) > 3
      ? formatTimeMMSS(lastWatchedEntry.positionSeconds)
      : '';

    const metaParts = [];
    if (isSectionCard) {
      const secCnt = Number(item.itemsCount ?? item.childCount ?? 0);
      if (secCnt > 0) metaParts.push(`${secCnt} عنصر`);
      if (item.sectionTypeLabel) metaParts.push(item.sectionTypeLabel);
    } else {
      if (item.releaseYear) metaParts.push(String(item.releaseYear));
      if (isSeriesTitle(item) && Number(item.episodesCount || 0) > 0) {
        metaParts.push(`${Number(item.episodesCount)} حلقة`);
      }
      if (item.sectionName) metaParts.push(item.sectionName);
      else if (typeLabel) metaParts.push(typeLabel);
    }

    const dataAttrs = isSectionCard
      ? `data-open-section="${esc(item.sectionId || item.id)}" data-section-title="${esc(title)}"`
      : `data-open-item="${esc(item.id)}" data-item-type="${esc(item.type || '')}" data-item-title="${esc(title)}"`;

    const imgLoadAttrs = 'width="160" height="240" loading="lazy" decoding="async"';

    const cardHtml = `
      <button type="button" class="pr-media-card ${isLastWatched ? 'is-last-watched' : ''}" ${dataAttrs}>
        <div class="pr-card-poster-wrap">
          <img src="${esc(poster)}" ${fallbackList ? `data-fallbacks="${esc(fallbackList)}"` : ''} alt="${esc(title)}" class="pr-card-poster" ${imgLoadAttrs} />
          <div class="pr-card-top-badges">
            ${isLastWatched
              ? `<span class="pr-card-last-watched-tag">آخر مشاهدة ✓${lwTimeText ? ` • ${esc(lwTimeText)}` : ''}</span>`
              : (isNew ? '<span class="pr-card-new-tag"><span class="pr-dot-glow"></span>NEW</span>' : '<span></span>')}
            ${item.browserCompatible === false
              ? `<span class="pr-card-codec-tag" title="${esc(item.compatibilityNote || 'ترميز غير مدعوم داخل المتصفح — يُنصح بمشغّل خارجي')}">⚠️ ترميز خارجي</span>`
              : ''}
          </div>
          ${typeLabel ? `<span class="pr-card-type-tag">${esc(typeLabel)}</span>` : ''}
          <span class="pr-card-views-tag">👁 ${esc(formatViews(views))}</span>
        </div>
        <div class="pr-card-info">
          <div class="pr-card-title">${esc(title)}</div>
          <div class="pr-card-meta">${esc(metaParts.join(' • ') || 'استراحة الكامل')}</div>
        </div>
      </button>
    `;

    if (!isPlayableEpisode) return cardHtml;
    return `
      <div class="pr-card-wrap">
        ${cardHtml}
        <button
          type="button"
          class="pr-card-mark-ep-btn ${isLastWatched ? 'is-marked' : ''}"
          data-mark-last-watched="${esc(item.id)}"
          data-mark-ep-title="${esc(title)}"
          data-mark-parent-id="${esc(seriesParentId || item.parentItemId || '')}"
          data-mark-section-id="${esc(seriesSectionId || item.sectionId || '')}"
          aria-label="${isLastWatched ? 'إزالة علامة آخر مشاهدة' : 'تعيين كآخر حلقة تمت مشاهدتها'}"
        >${isLastWatched ? '✓ آخر مشاهدة (إزالة)' : '📌 تعيين كآخر مشاهدة'}</button>
      </div>
    `;
  }

  function renderExclusiveSeries() {
    const wrap = $('prMostViewedWrap');
    const grid = $('prMostViewedGrid');
    if (!wrap || !grid) return;

    const cleanSeries = state.exclusiveSeries.filter(isSeriesTitle).slice(0, 10);
    const sig = buildCardsSig(cleanSeries);
    if (state.renderSigs.series === sig) return;
    state.renderSigs.series = sig;

    if (!cleanSeries.length) {
      wrap.classList.add('pr-hidden');
      grid.textContent = '';
      return;
    }

    wrap.classList.remove('pr-hidden');
    grid.innerHTML = cleanSeries.map((item, idx) => (
      buildMediaCardHtml(
        { ...item, isNew: Boolean(item.isNew || item.isRecentlyUpdated) || idx < 2 },
        { eager: idx < 6 }
      )
    )).join('');
    bindFallbackImages(grid);
  }

  function renderExclusiveMovies() {
    const wrap = $('prExclusiveMoviesWrap');
    const grid = $('prExclusiveMoviesGrid');
    if (!wrap || !grid) return;

    const cleanMovies = state.exclusiveMovies.filter(isMovieTitle).slice(0, 10);
    const sig = buildCardsSig(cleanMovies);
    if (state.renderSigs.movies === sig) return;
    state.renderSigs.movies = sig;

    if (!cleanMovies.length) {
      wrap.classList.add('pr-hidden');
      grid.textContent = '';
      return;
    }

    wrap.classList.remove('pr-hidden');
    grid.innerHTML = cleanMovies.map((item, idx) => (
      buildMediaCardHtml(
        { ...item, isNew: Boolean(item.isNew || item.isRecentlyUpdated) || idx < 2 },
        { eager: idx < 6 }
      )
    )).join('');
    bindFallbackImages(grid);
  }

  // =========================================================================
  // 5. Quick Live TV Strip ("البث المباشر السريع")
  // =========================================================================
  function renderQuickLiveStrip() {
    const wrap = $('prQuickLiveWrap');
    const track = $('prQuickLiveTrack');
    if (!wrap || !track) return;

    const channels = state.liveChannels.slice(0, 12);
    const sig = channels.length
      ? channels.map((ch) => `${ch.id}:${ch.name || ''}:${ch.category || ''}`).join('|')
      : 'empty';
    if (state.renderSigs.live === sig && track.children.length > 0) return;
    state.renderSigs.live = sig;

    if (!channels.length) {
      track.innerHTML = `
        <button type="button" class="pr-live-chip" data-open-live-modal="1">
          <span class="pr-dot-red" aria-hidden="true"></span>
          <span>فتح مركز البث المباشر</span>
          <span class="pr-live-chip-tag">مباشر</span>
        </button>
      `;
      return;
    }

    track.innerHTML = channels.map((ch) => `
      <button
        type="button"
        class="pr-live-chip"
        data-quick-live-id="${esc(ch.id)}"
        data-quick-live-url="${esc(ch.streamUrl || '')}"
        data-quick-live-name="${esc(ch.name || 'قناة بث')}"
      >
        <span class="pr-dot-red" aria-hidden="true"></span>
        <span>${esc(ch.name || 'قناة بث')}</span>
        <span class="pr-live-chip-tag">${esc(ch.category || 'مباشر')}</span>
      </button>
    `).join('');
  }

  // =========================================================================
  // Batched Home Shelves (/api/library/shelves)
  // =========================================================================
  function renderHomeShelvesFromData(shelvesList) {
    const container = $('prShelvesContainer');
    if (!container) return;
    const nonEmpty = (Array.isArray(shelvesList) ? shelvesList : []).filter(
      (sh) => sh && sh.section && Array.isArray(sh.items) && sh.items.length > 0
    );
    const sig = nonEmpty.length
      ? nonEmpty.map((sh) => `${sh.section.id}=[${buildCardsSig(sh.items)}]`).join('||')
      : 'empty';
    if (state.renderSigs.shelves === sig) return;
    state.renderSigs.shelves = sig;

    if (!nonEmpty.length) {
      container.textContent = '';
      return;
    }

    container.innerHTML = nonEmpty.map((sh, shIdx) => {
      const sec = sh.section || {};
      const title = getSectionTitle(sec);
      const icon = getSectionIcon(sec);
      return `
        <section class="pr-block">
          <div class="pr-block-head">
            <h2 class="pr-block-title">${icon} أحدث ${esc(title)}</h2>
            <button type="button" class="pr-more-link" data-open-section="${esc(sec.id)}" data-section-title="${esc(title)}">عرض الكل ‹</button>
          </div>
          <div class="pr-row-scroll">
            ${sh.items.map((it, itIdx) => buildMediaCardHtml(it, { eager: shIdx === 0 && itIdx < 4 })).join('')}
          </div>
        </section>
      `;
    }).join('');
    bindFallbackImages(container);
  }

  async function loadHomeShelves() {
    const container = $('prShelvesContainer');
    if (!container || !state.sections.length) return [];

    const topSections = state.sections.slice(0, 4);
    const ids = topSections.map((s) => s.id).filter(Boolean).join(',');
    if (!ids) return [];

    try {
      const res = await apiGet(`/api/library/shelves?ids=${encodeURIComponent(ids)}&limit=8`, { useCache: true });
      let normalizedShelves = [];
      if (Array.isArray(res?.shelves)) {
        normalizedShelves = res.shelves;
      } else if (res?.shelves && typeof res.shelves === 'object') {
        normalizedShelves = topSections.map((sec) => ({
          section: sec,
          items: Array.isArray(res.shelves[String(sec.id)]) ? res.shelves[String(sec.id)] : []
        }));
      }
      const nonEmpty = normalizedShelves.filter((sh) => Array.isArray(sh.items) && sh.items.length > 0);
      state.homeShelves = nonEmpty;
      renderHomeShelvesFromData(nonEmpty);
      return nonEmpty;
    } catch (_e) {
      // Keep cached/visible shelves intact on transient error
      return state.homeShelves;
    }
  }

  // =========================================================================
  // Real Browse View (Zero-Thrash Cache + Incremental Append + Last Watched)
  // =========================================================================
  function isEpisodeBrowseContext(ctx) {
    if (!ctx || !Array.isArray(ctx.items)) return false;
    const playable = ctx.items.filter((it) => it && it.kind !== 'section' && it.type !== 'folder');
    if (ctx.itemId && playable.length >= 1) return true;
    return Boolean(ctx.sectionId && playable.length >= 2);
  }

  function renderLastWatchedBanner() {
    const banner = $('prLastWatchedBanner');
    if (!banner) return;
    const ctx = state.browseCtx;
    if (!isEpisodeBrowseContext(ctx)) {
      banner.classList.add('pr-hidden');
      banner.textContent = '';
      return;
    }
    const lw = getLastWatchedForSeries(ctx.itemId, ctx.sectionId);
    if (!lw || !lw.episodeId) {
      banner.classList.add('pr-hidden');
      banner.textContent = '';
      return;
    }
    const matchingEp = ctx.items.find((it) => String(it.id) === String(lw.episodeId));
    if (!matchingEp) {
      banner.classList.add('pr-hidden');
      banner.textContent = '';
      return;
    }
    const timeText = Number(lw.positionSeconds || 0) > 3 ? ` • توقفت عند ${formatTimeMMSS(lw.positionSeconds)}` : '';
    banner.classList.remove('pr-hidden');
    banner.innerHTML = `
      <div class="pr-lw-info">
        <span class="pr-lw-label">آخر مشاهدة ✓${esc(timeText)}</span>
        <span class="pr-lw-title">${esc(matchingEp.title || lw.episodeTitle || 'الحلقة')}</span>
      </div>
      <div class="pr-lw-actions">
        <button type="button" class="pr-lw-resume-btn" data-open-item="${esc(matchingEp.id)}" data-item-type="${esc(matchingEp.type || '')}" data-item-title="${esc(matchingEp.title || '')}">▶ متابعة المشاهدة</button>
        <button type="button" class="pr-lw-clear-btn" data-clear-last-watched="1" data-mark-parent-id="${esc(ctx.itemId || '')}" data-mark-section-id="${esc(ctx.sectionId || '')}">إزالة العلامة</button>
      </div>
    `;
  }

  function refreshCurrentBrowseMarkers() {
    const grid = $('prBrowseGrid');
    const ctx = state.browseCtx;
    if (!grid || !ctx || !Array.isArray(ctx.items) || !ctx.items.length) return;
    if ($('prBrowseView')?.classList.contains('pr-hidden')) return;
    const showLw = isEpisodeBrowseContext(ctx);
    const lw = showLw ? getLastWatchedForSeries(ctx.itemId, ctx.sectionId) : null;
    renderLastWatchedBanner();
    grid.innerHTML = ctx.items.map((it) => buildMediaCardHtml(it, {
      lastWatchedEntry: lw,
      showLastWatchedToggle: showLw,
      seriesParentId: ctx.itemId,
      seriesSectionId: ctx.sectionId
    })).join('');
    bindFallbackImages(grid);
  }

  function renderBrowseData(data, { sectionId = null, itemId = null, filter = '', title = '', page = 1, append = false, forceRefresh = false } = {}) {
    const rawItems = Array.isArray(data?.items) ? data.items : [];
    const items = filter === 'most_viewed_titles'
      ? rawItems.filter(isSeriesOrMovieTitle)
      : (filter === 'exclusive_series'
        ? rawItems.filter(isSeriesTitle)
        : (filter === 'exclusive_movies' ? rawItems.filter(isMovieTitle) : rawItems));

    const resolvedTitle = data?.title || data?.section?.title || data?.section?.name || data?.folder?.title || title || 'تصفح';
    const nextItems = append ? state.browseCtx.items.concat(items) : items;
    const totalCount = Number(data?.counts?.total ?? data?.pagination?.totalItems ?? data?.total ?? nextItems.length);
    const hasMore = Boolean(data?.pagination?.hasMore ?? data?.hasMore ?? (totalCount > nextItems.length));
    const resolvedSectionId = sectionId || data?.section?.id || data?.folder?.sectionId || null;
    const showLw = (Boolean(itemId) && nextItems.some((it) => it && it.kind !== 'section' && it.type !== 'folder'))
      || (Boolean(resolvedSectionId) && nextItems.filter((it) => it && it.kind !== 'section' && it.type !== 'folder').length >= 2);
    const lwEntry = showLw ? getLastWatchedForSeries(itemId, resolvedSectionId) : null;
    const nextSig = `${buildBrowseSignature(nextItems)}::${lwEntry ? `${lwEntry.episodeId}:${lwEntry.positionSeconds || 0}` : ''}`;
    const isIdentical = !append && !forceRefresh && nextSig && nextSig === state.browseCtx.signature && $('prBrowseGrid')?.children.length === nextItems.length;

    state.browseCtx = {
      sectionId: resolvedSectionId,
      itemId,
      filter,
      title: resolvedTitle,
      page,
      hasMore,
      items: nextItems,
      breadcrumbs: Array.isArray(data?.breadcrumbs) ? data.breadcrumbs : [],
      parentTarget: data?.parentTarget || null,
      signature: nextSig
    };

    $('prBrowseTitle').textContent = resolvedTitle;
    $('prBrowseCount').textContent = `${totalCount} عنصر`;
    renderBreadcrumbs(state.browseCtx.breadcrumbs);
    renderLastWatchedBanner();

    const cardOpts = {
      lastWatchedEntry: lwEntry,
      showLastWatchedToggle: showLw,
      seriesParentId: itemId,
      seriesSectionId: resolvedSectionId
    };

    const grid = $('prBrowseGrid');
    if (!nextItems.length) {
      if (data?.syncingInBackground) {
        grid.innerHTML = `
          <div class="pr-error-box is-syncing">
            <div class="pr-error-msg">جاري فهرسة محتوى المجلد في الخلفية — سيظهر المحتوى تلقائياً خلال ثوانٍ.</div>
            <button type="button" class="pr-btn-watch" data-retry-browse="1">إعادة المحاولة الآن</button>
          </div>
        `;
      } else if (filter === 'favorites') {
        grid.innerHTML = `<div class="pr-empty-note">قائمة المفضلة فارغة حالياً — اضغط «المفضلة ❤️» على أي عرض لإضافته.</div>`;
      } else {
        grid.innerHTML = `
          <div class="pr-empty-note">
            <div>لا توجد عناصر متاحة في هذا القسم حالياً.</div>
            <div style="margin-top:12px;">
              <button type="button" class="pr-btn-watch" data-retry-browse="1">🔄 إعادة المحاولة</button>
            </div>
          </div>
        `;
      }
    } else if (append) {
      renderCardsInBatches(grid, items, cardOpts, { append: true, batchSize: 18 });
    } else if (!isIdentical) {
      renderCardsInBatches(grid, nextItems, cardOpts, { append: false, batchSize: 18 });
    }
    bindFallbackImages(grid);
    $('prBrowseMoreWrap')?.classList.toggle('pr-hidden', !state.browseCtx.hasMore);
    return { nextItems, syncingInBackground: Boolean(data?.syncingInBackground) };
  }

  async function openBrowse({ sectionId = null, itemId = null, filter = '', title = '', page = 1, append = false, fromHistory = false, scrollY = 0, forceRefresh = false, backgroundRefresh = false } = {}) {
    const queryParts = [];
    if (itemId) queryParts.push(`itemId=${encodeURIComponent(String(itemId))}`);
    else if (sectionId) queryParts.push(`sectionId=${encodeURIComponent(String(sectionId))}`);
    else if (filter) queryParts.push(`filter=${encodeURIComponent(String(filter))}`);
    queryParts.push(`page=${encodeURIComponent(String(page))}`);
    queryParts.push('limit=24');

    const reqUrl = `/api/library/browse?${queryParts.join('&')}`;
    const browseKey = `${sectionId || ''}|${itemId || ''}|${filter || ''}|${page}`;
    const route = { view: 'browse', sectionId, itemId, filter, title: title || 'تصفح', q: '' };

    // Prevent duplicate concurrent fetches when user taps the same folder/section rapidly
    if (!append && !forceRefresh && !backgroundRefresh && state.browseInFlightKey === browseKey) {
      return;
    }

    const reqSeq = ++state.browseSeq;
    state.browseInFlightKey = browseKey;
    if (state.browseSlowTimer) {
      clearTimeout(state.browseSlowTimer);
      state.browseSlowTimer = null;
    }
    if (state.browseBgRetryTimer) {
      clearTimeout(state.browseBgRetryTimer);
      state.browseBgRetryTimer = null;
    }
    if (state.browseAbort) {
      try { state.browseAbort.abort(); } catch (_e) {}
    }
    state.browseAbort = new AbortController();

    const canUseCache = !forceRefresh && page === 1 && !append && filter !== 'favorites';
    const memHit = canUseCache ? peekRouteCacheEntry(reqUrl) : null;
    const sessHit = (!memHit && canUseCache) ? readBrowseSessionCache(reqUrl) : null;
    const cachedEntry = memHit || sessHit;
    const hasCachedInstant = Boolean(
      cachedEntry &&
      cachedEntry.data &&
      Array.isArray(cachedEntry.data.items) &&
      cachedEntry.data.items.length > 0 &&
      !cachedEntry.data.syncingInBackground
    );
    const isCacheFresh = Boolean(hasCachedInstant && (Date.now() - Number(cachedEntry.ts || 0) < 45000));

    if (!append && !backgroundRefresh) {
      closeAllOverlaysSilently({ includePlayer: false });
      showView('browse');
      setActiveBottomTab(filter === 'favorites' ? 'favorites' : (sectionId ? 'sections' : 'home'));
      if (!fromHistory && buildHash(state.currentRoute) !== buildHash(route)) {
        pushRouteHistory(route);
      } else {
        state.currentRoute = route;
      }
      $('prBrowseTitle').textContent = title || 'تصفح';
      $('prBrowseCount').textContent = '';
      $('prLastWatchedBanner')?.classList.add('pr-hidden');
      $('prBrowseMoreWrap')?.classList.add('pr-hidden');

      if (hasCachedInstant) {
        renderBrowseData(cachedEntry.data, { sectionId, itemId, filter, title, page, append: false, forceRefresh: false });
      } else {
        state.browseCtx.signature = '';
        $('prBrowseGrid').innerHTML = `
          <div class="pr-loading-note" id="prBrowseLoadingNote">
            <span>جاري التحميل...</span>
            <div class="pr-loading-slow-actions pr-hidden" id="prBrowseSlowRetry">
              <button type="button" class="pr-btn-watch" data-retry-browse="1">إعادة المحاولة</button>
            </div>
          </div>
        `;
        state.browseSlowTimer = setTimeout(() => {
          if (reqSeq !== state.browseSeq) return;
          const slowBox = $('prBrowseSlowRetry');
          if (slowBox) slowBox.classList.remove('pr-hidden');
        }, 3500);
      }
      restoreScroll(fromHistory ? (scrollY || state.scrollByHash.get(buildHash(route)) || 0) : 0);
    }

    // Fresh cache hit: zero network delay, instant 0ms response!
    if (isCacheFresh && !backgroundRefresh) {
      state.browseInFlightKey = '';
      if (sectionId && page === 1 && !append) {
        apiMutate(`/api/library/section/${encodeURIComponent(sectionId)}/view`, 'POST', {}).catch(() => {});
      }
      return;
    }

    try {
      const data = await apiGet(reqUrl, {
        useCache: !forceRefresh && page === 1 && filter !== 'favorites' && !hasCachedInstant,
        signal: state.browseAbort.signal,
        timeoutMs: API_DEFAULT_TIMEOUT_MS
      });
      if (reqSeq !== state.browseSeq) return;
      if (!data || !Array.isArray(data.items)) {
        throw new Error('استجابة غير مكتملة من الخادم.');
      }
      if (page === 1 && !append && filter !== 'favorites') {
        if (data.items.length > 0 && !data.syncingInBackground) {
          routeCache.set(reqUrl, { ts: Date.now(), data });
          writeBrowseSessionCache(reqUrl, data);
        } else {
          routeCache.delete(reqUrl);
        }
      }

      const { nextItems, syncingInBackground } = renderBrowseData(data, {
        sectionId,
        itemId,
        filter,
        title,
        page,
        append,
        forceRefresh
      });

      if (syncingInBackground && nextItems.length === 0 && !append) {
        state.browseBgRetryTimer = setTimeout(() => {
          if (reqSeq !== state.browseSeq || document.hidden || isAnyMediaPlayerOpen()) return;
          openBrowse({ sectionId, itemId, filter, title, page: 1, append: false, fromHistory: true, forceRefresh: true, backgroundRefresh: true });
        }, 3500);
      }

      if (sectionId && page === 1 && !append && !backgroundRefresh) {
        apiMutate(`/api/library/section/${encodeURIComponent(sectionId)}/view`, 'POST', {}).catch(() => {});
      }
    } catch (err) {
      if (reqSeq !== state.browseSeq) return;
      if (err && err.name === 'AbortError') return;
      // Keep cached cards visible on silent background revalidation failures
      if (hasCachedInstant && !forceRefresh) return;
      const reason = String(err?.serverMessage || err?.message || '').trim();
      const detail = reason && !/^HTTP \d+$/i.test(reason)
        ? reason
        : 'تعذر الاتصال بالخادم أو تأخرت استجابة القسم.';
      $('prBrowseGrid').innerHTML = `
        <div class="pr-error-box">
          <div class="pr-error-msg">تعذر تحميل المحتوى: ${esc(detail)}</div>
          <button type="button" class="pr-btn-watch" data-retry-browse="1">إعادة المحاولة</button>
        </div>
      `;
    } finally {
      if (reqSeq === state.browseSeq) {
        state.browseInFlightKey = '';
        if (state.browseSlowTimer) {
          clearTimeout(state.browseSlowTimer);
          state.browseSlowTimer = null;
        }
      }
    }
  }

  function renderBreadcrumbs(crumbs) {
    const nav = $('prBreadcrumbs');
    if (!nav) return;
    if (!Array.isArray(crumbs) || crumbs.length <= 1) {
      nav.classList.add('pr-hidden');
      nav.textContent = '';
      return;
    }
    nav.classList.remove('pr-hidden');
    nav.innerHTML = crumbs.map((c) => {
      const label = c.label || c.title || '';
      if (c.kind === 'root') {
        return `<button type="button" class="pr-crumb-btn" data-crumb-home="1">${esc(label || 'الرئيسية')}</button>`;
      }
      const secId = c.sectionId || (c.kind === 'section' ? c.id : null);
      if (secId) {
        return `<button type="button" class="pr-crumb-btn" data-open-section="${esc(secId)}" data-section-title="${esc(label || 'قسم')}">${esc(label || 'قسم')}</button>`;
      }
      const itId = c.itemId || (c.kind === 'item' ? c.id : null);
      if (itId) {
        return `<button type="button" class="pr-crumb-btn" data-open-item="${esc(itId)}" data-item-type="folder" data-item-title="${esc(label || 'مجلد')}">${esc(label || 'مجلد')}</button>`;
      }
      return `<span class="pr-crumb-btn">${esc(label)}</span>`;
    }).join('');
  }

  // =========================================================================
  // Real Smart Search View (250ms Debounce + Cache + Fuzzy Hint)
  // =========================================================================
  let prSearchDebounceTimer = null;
  let prSearchAbort = null;

  async function runSearch(query) {
    const q = String(query || '').trim();
    const grid = $('prSearchResults');
    const hintEl = $('prSearchHint');
    if (!grid) return;

    if (prSearchAbort) {
      try { prSearchAbort.abort(); } catch (_e) {}
      prSearchAbort = null;
    }

    if (!q) {
      if (hintEl) {
        hintEl.classList.add('pr-hidden');
        hintEl.classList.remove('is-fuzzy');
        hintEl.innerHTML = '';
      }
      grid.innerHTML = '<div class="pr-empty-note">اكتب اسم فيلم أو مسلسل أو قسم للبحث الذكي (عربي أو إنجليزي).</div>';
      return;
    }

    const reqUrl = `/api/library/browse?q=${encodeURIComponent(q)}&page=1&limit=40`;
    const cachedHit = peekRouteCache(reqUrl);
    if (!cachedHit) {
      grid.innerHTML = '<div class="pr-empty-note">جاري البحث...</div>';
    }

    prSearchAbort = new AbortController();
    try {
      const res = await apiGet(reqUrl, { useCache: true, signal: prSearchAbort.signal });
      const items = Array.isArray(res.items) ? res.items : [];
      const total = Number(res.counts?.total ?? res.pagination?.total ?? items.length);
      const fuzzyNotice = String(res.fuzzyNotice || '').trim();

      if (hintEl) {
        if (items.length > 0 && fuzzyNotice) {
          hintEl.classList.remove('pr-hidden');
          hintEl.classList.add('is-fuzzy');
          hintEl.innerHTML = `
            <span>✨ ${esc(fuzzyNotice)}</span>
            <span class="pr-search-hint-count">${esc(total)} نتيجة</span>
          `;
        } else if (items.length > 0) {
          hintEl.classList.remove('pr-hidden');
          hintEl.classList.remove('is-fuzzy');
          hintEl.innerHTML = `
            <span>🔎 نتائج البحث عن «${esc(q)}»</span>
            <span class="pr-search-hint-count">${esc(total)} نتيجة</span>
          `;
        } else {
          hintEl.classList.add('pr-hidden');
          hintEl.classList.remove('is-fuzzy');
          hintEl.innerHTML = '';
        }
      }

      if (!items.length) {
        grid.innerHTML = `<div class="pr-empty-note">لا توجد نتائج مطابقة لـ «${esc(q)}». جرّب كتابة جزء من الاسم أو نطقه بالعربية أو الإنجليزية.</div>`;
        return;
      }
      renderCardsInBatches(grid, items, {}, { append: false, batchSize: 18 });
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      if (hintEl) {
        hintEl.classList.add('pr-hidden');
        hintEl.innerHTML = '';
      }
      grid.innerHTML = `<div class="pr-empty-note">${esc((err && err.message) || 'تعذر إتمام البحث حالياً.')}</div>`;
    }
  }

  // =========================================================================
  // Integrated HTML5 Video Player + Multi-Quality + Fullscreen + Progress
  // =========================================================================
  function toggleShellFullscreen(shellEl, exitBtn) {
    if (!shellEl) return;
    const isPseudo = shellEl.classList.contains('is-pseudo-fullscreen');
    if (document.fullscreenElement || isPseudo) {
      exitAllFullscreen();
      return;
    }
    if (typeof shellEl.requestFullscreen === 'function') {
      shellEl.requestFullscreen().catch(() => {
        shellEl.classList.add('is-pseudo-fullscreen');
        if (exitBtn) exitBtn.classList.remove('pr-hidden');
      });
    } else {
      shellEl.classList.add('is-pseudo-fullscreen');
      if (exitBtn) exitBtn.classList.remove('pr-hidden');
    }
  }

  function exitAllFullscreen() {
    if (document.fullscreenElement && typeof document.exitFullscreen === 'function') {
      document.exitFullscreen().catch(() => {});
    }
    document.querySelectorAll('.pr-player-shell.is-pseudo-fullscreen').forEach((el) => el.classList.remove('is-pseudo-fullscreen'));
    document.querySelectorAll('.pr-fs-exit-btn').forEach((el) => el.classList.add('pr-hidden'));
  }

  function savePlaybackProgress(itemId, pos, dur, itemObj = null) {
    if (!itemId || !Number.isFinite(pos) || pos < 3) return;
    state.progressMap.set(String(itemId), { positionSeconds: pos, durationSeconds: Number(dur || 0) });
    const ref = itemObj || state.currentItem;
    if (ref && String(ref.id) === String(itemId) && (ref.parentItemId || state.browseCtx.itemId || state.currentPlaylist.length > 1)) {
      const parentId = ref.parentItemId || state.browseCtx.itemId || null;
      const secId = ref.sectionId || state.browseCtx.sectionId || null;
      setLastWatchedEpisode(parentId, secId, ref, pos, dur);
    }
    apiMutate('/api/playback/progress', 'POST', {
      itemId: Number(itemId),
      positionSeconds: Math.floor(pos),
      durationSeconds: Math.floor(dur || 0)
    }).catch(() => {});
  }

  function renderPlayerEpisodeList() {
    const epList = $('prEpisodeList');
    if (!epList) return;
    if (state.currentPlaylist.length <= 1 || !state.currentItem) {
      epList.textContent = '';
      return;
    }
    const parentId = state.currentItem.parentItemId || state.browseCtx.itemId || null;
    const secId = state.currentItem.sectionId || state.browseCtx.sectionId || null;
    const lw = getLastWatchedForSeries(parentId, secId);
    epList.innerHTML = state.currentPlaylist.map((ep) => {
      const isCurrent = String(ep.id) === String(state.currentItem.id);
      const isLw = Boolean(lw && String(lw.episodeId) === String(ep.id));
      const lwTime = isLw && Number(lw?.positionSeconds || 0) > 3 ? ` ${formatTimeMMSS(lw.positionSeconds)}` : '';
      const isIncompat = ep.browserCompatible === false;
      return `
        <div class="pr-ep-row">
          <button type="button" class="pr-ep-btn ${isCurrent ? 'is-current' : ''} ${isLw ? 'is-last-watched' : ''}" data-play-ep="${esc(ep.id)}">
            <span>${esc(ep.title || ep.name || 'حلقة')}</span>
            <span style="display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap;justify-content:flex-end;">
              ${isIncompat ? `<span class="pr-ep-codec-badge" title="${esc(ep.compatibilityNote || 'ترميز غير مدعوم في المتصفح — يُنصح بمشغّل خارجي')}">⚠️ ترميز خارجي</span>` : ''}
              ${isLw ? `<span class="pr-ep-last-badge">آخر مشاهدة ✓${esc(lwTime)}</span>` : ''}
              <span>▶</span>
            </span>
          </button>
          <button
            type="button"
            class="pr-ep-mark-btn ${isLw ? 'is-marked' : ''}"
            data-mark-last-watched="${esc(ep.id)}"
            data-mark-ep-title="${esc(ep.title || ep.name || 'حلقة')}"
            data-mark-parent-id="${esc(parentId || '')}"
            data-mark-section-id="${esc(secId || '')}"
            title="${isLw ? 'إزالة علامة آخر مشاهدة' : 'تعيين كآخر حلقة تمت مشاهدتها'}"
            aria-label="${isLw ? 'إزالة علامة آخر مشاهدة' : 'تعيين كآخر حلقة تمت مشاهدتها'}"
          >${isLw ? '✓' : '📌'}</button>
        </div>
      `;
    }).join('');
  }

  async function openItemOrPlayer(itemId, knownType = '', titleHint = '') {
    if (!itemId) return;
    if (knownType === 'section') {
      await openBrowse({ sectionId: itemId, title: titleHint || 'القسم' });
      return;
    }
    if (knownType === 'folder') {
      await openBrowse({ itemId, title: titleHint || 'المسلسل' });
      return;
    }
    try {
      const res = await apiGet(`/api/library/item/${encodeURIComponent(itemId)}`);
      const item = res.item;
      if (!item) return;

      if (item.kind === 'section') {
        await openBrowse({ sectionId: item.sectionId || item.id, title: item.title || titleHint || 'القسم' });
        return;
      }
      if (item.type === 'folder') {
        await openBrowse({ itemId: item.id, title: item.title || titleHint || 'المسلسل' });
        return;
      }

      if (state.playerCleanup) {
        state.playerCleanup();
        state.playerCleanup = null;
      }

      state.currentItem = item;
      const list = state.browseCtx.items.filter((p) => p.type !== 'folder' && p.kind !== 'section');
      const playableList = list.some((p) => String(p.id) === String(item.id)) ? list : [item];
      state.currentPlaylist = playableList;
      state.currentIndex = playableList.findIndex((p) => String(p.id) === String(item.id));

      // Automatically record as Last Watched Episode for this series/season
      const epParentId = item.parentItemId || state.browseCtx.itemId || null;
      const epSectionId = item.sectionId || state.browseCtx.sectionId || null;
      if (epParentId || playableList.length > 1) {
        const savedPos = state.progressMap.get(String(item.id))?.positionSeconds || item.resumeProgress?.positionSeconds || null;
        const savedDur = state.progressMap.get(String(item.id))?.durationSeconds || item.resumeProgress?.durationSeconds || null;
        setLastWatchedEpisode(epParentId, epSectionId, item, savedPos, savedDur);
      }

      $('prPlayerTitle').textContent = item.title || 'المشغّل المدمج';
      const meta = [];
      if (item.releaseYear) meta.push(item.releaseYear);
      if (item.fileSizeFormatted) meta.push(item.fileSizeFormatted);
      meta.push(`${formatViews(item.views || 0)} مشاهدة`);
      $('prPlayerMeta').textContent = meta.join(' • ');

      const stage = $('prPlayerStage');
      const dlBtn = $('prDownloadBtn');
      const dlPausedBadge = $('prDownloadPausedBadge');
      const extBtn = $('prExternalBtn');
      const fsBtn = $('prFsBtn');
      const qualityBar = $('prQualityBar');
      const videos = Array.isArray(item.movieAssets?.videos) ? item.movieAssets.videos : [];
      const subtitles = Array.isArray(item.movieAssets?.subtitles) ? item.movieAssets.subtitles : [];
      const activeVideoObj = videos[0] || null;
      const streamUrl = (activeVideoObj && activeVideoObj.streamUrl) || item.streamUrl || item.mediaUrl || '';
      const activeMimeType = (activeVideoObj && activeVideoObj.mimeType) || item.mimeType || '';
      const activeVideoCodec = (activeVideoObj && activeVideoObj.videoCodec) || item.videoCodec || '';
      const activeCompatNote = (activeVideoObj && activeVideoObj.compatibilityNote) || item.compatibilityNote || '';
      const downloadAllowed = item.downloadAllowed !== false;
      const downloadUrl = downloadAllowed
        ? ((activeVideoObj && activeVideoObj.downloadUrl) || item.downloadUrl || '')
        : '';

      hideCodecFallbackOverlay();

      if (dlBtn) {
        dlBtn.href = downloadUrl || '#';
        dlBtn.classList.toggle('pr-hidden', !downloadAllowed || !downloadUrl);
      }
      if (dlPausedBadge) {
        const hasDownloadableMedia = Boolean(streamUrl || item.mediaUrl || Number(item.fileSize || 0) > 0 || videos.length > 0);
        const showPaused = !downloadAllowed && hasDownloadableMedia;
        dlPausedBadge.classList.toggle('pr-hidden', !showPaused);
        dlPausedBadge.textContent = showPaused
          ? `⏸ ${item.downloadBadgeText || item.downloadBlockedReason || 'التحميل متوقف مؤقتاً للمشاهدة فقط'}`
          : '';
      }

      const isVideo = item.type === 'video' || item.type === 'movie' || videos.length > 0 || /\.(mp4|mkv|webm|m3u8|avi|mov|ts|m4v|wmv|flv|3gp|mpg|mpeg|rm|rmvb)$/i.test(streamUrl);
      if (fsBtn) fsBtn.classList.toggle('pr-hidden', !isVideo);
      if (extBtn) {
        if (isVideo && streamUrl) {
          const extLinks = buildExternalPlayerUrls(streamUrl, item.title || '', activeMimeType);
          extBtn.href = extLinks.intentUrl;
          extBtn.classList.remove('pr-hidden');
        } else {
          extBtn.href = '#';
          extBtn.classList.add('pr-hidden');
        }
      }

      if (qualityBar) {
        if (videos.length > 1) {
          qualityBar.classList.remove('pr-hidden');
          qualityBar.innerHTML = videos.map((v, idx) => (
            `<button type="button" class="pr-quality-chip ${idx === 0 ? 'is-active' : ''}" data-quality-idx="${idx}" data-quality-url="${esc(v.streamUrl || '')}" data-download-url="${esc(v.downloadUrl || '')}" data-mime-type="${esc(v.mimeType || '')}" data-video-codec="${esc(v.videoCodec || '')}" data-compat-note="${esc(v.compatibilityNote || '')}">${esc(v.quality || v.qualityLabel || v.label || `جودة ${idx + 1}`)}</button>`
          )).join('');
        } else {
          qualityBar.classList.add('pr-hidden');
          qualityBar.textContent = '';
        }
      }

      if (isVideo && streamUrl) {
        const tracks = subtitles.map((sub, i) => (
          `<track kind="subtitles" srclang="ar" label="${esc(sub.label || `ترجمة ${i + 1}`)}" src="${esc(sub.vttUrl)}" ${i === 0 ? 'default' : ''} />`
        )).join('');
        const dlGuardAttrs = downloadAllowed ? '' : ' controlsList="nodownload noplaybackrate" disableRemotePlayback';
        stage.innerHTML = `<video id="prActiveVideo" controls playsinline preload="metadata"${dlGuardAttrs} src="${esc(streamUrl)}">${tracks}</video>`;
        const vid = $('prActiveVideo');
        const blockMediaDownloadMenu = (ev) => {
          ev.preventDefault();
          return false;
        };
        if (!downloadAllowed && vid) {
          vid.setAttribute('controlsList', 'nodownload noplaybackrate');
          vid.dataset.downloadBlocked = '1';
          vid.addEventListener('contextmenu', blockMediaDownloadMenu);
          vid.addEventListener('dragstart', blockMediaDownloadMenu);
          stage.addEventListener('contextmenu', blockMediaDownloadMenu);
        }
        let lastSavedAt = 0;
        const saved = state.progressMap.get(String(item.id)) || item.resumeProgress;

        const onLoadedMeta = () => {
          if (saved && Number(saved.positionSeconds) > 5 && Number(vid.duration || 0) > Number(saved.positionSeconds) + 10) {
            try { vid.currentTime = Number(saved.positionSeconds); } catch (_e) {}
          }
        };
        const onTimeUpdate = () => {
          const now = Date.now();
          if (now - lastSavedAt >= 8000 && vid.currentTime > 4) {
            lastSavedAt = now;
            savePlaybackProgress(item.id, vid.currentTime, vid.duration, item);
          }
        };
        const onPause = () => {
          if (vid.currentTime > 4) savePlaybackProgress(item.id, vid.currentTime, vid.duration, item);
        };
        const onEnded = () => {
          state.progressMap.delete(String(item.id));
          apiMutate(`/api/playback/progress/${encodeURIComponent(item.id)}`, 'DELETE').catch(() => {});
        };

        vid.addEventListener('loadedmetadata', onLoadedMeta);
        vid.addEventListener('timeupdate', onTimeUpdate);
        vid.addEventListener('pause', onPause);
        vid.addEventListener('ended', onEnded);

        state.player.videoSources = videos;
        state.player.activeVideoIdx = 0;
        state.player.triedVideoIdxs = new Set([0]);
        state.player.retryCount = 0;
        state.player.activeStreamUrl = streamUrl;
        state.player.activeDownloadUrl = downloadUrl;
        state.player.activeMimeType = activeMimeType;
        state.player.activeVideoCodec = activeVideoCodec;
        state.player.activeCompatNote = activeCompatNote;
        state.player.downloadAllowed = downloadAllowed;

        let codecMonitorCleanup = attachVideoCodecMonitor(vid, {
          item,
          streamUrl,
          downloadUrl,
          downloadAllowed,
          mimeType: activeMimeType,
          videoCodec: activeVideoCodec,
          compatibilityNote: activeCompatNote
        });
        state.player.rebindCodecMonitor = (nextOpts) => {
          if (codecMonitorCleanup) {
            codecMonitorCleanup();
            codecMonitorCleanup = null;
          }
          hideCodecFallbackOverlay();
          if (nextOpts) {
            if (nextOpts.streamUrl) state.player.activeStreamUrl = nextOpts.streamUrl;
            if (nextOpts.downloadUrl !== undefined) state.player.activeDownloadUrl = nextOpts.downloadUrl;
            if (nextOpts.mimeType !== undefined) state.player.activeMimeType = nextOpts.mimeType;
            if (nextOpts.videoCodec !== undefined) state.player.activeVideoCodec = nextOpts.videoCodec;
            if (nextOpts.compatibilityNote !== undefined) state.player.activeCompatNote = nextOpts.compatibilityNote;
            if (nextOpts.downloadAllowed !== undefined) state.player.downloadAllowed = nextOpts.downloadAllowed;
          }
          codecMonitorCleanup = attachVideoCodecMonitor(vid, nextOpts);
        };

        state.playerCleanup = () => {
          if (codecMonitorCleanup) {
            codecMonitorCleanup();
            codecMonitorCleanup = null;
          }
          state.player.rebindCodecMonitor = null;
          hideCodecFallbackOverlay();
          if (vid.currentTime > 4 && !vid.ended) savePlaybackProgress(item.id, vid.currentTime, vid.duration, item);
          vid.removeEventListener('loadedmetadata', onLoadedMeta);
          vid.removeEventListener('timeupdate', onTimeUpdate);
          vid.removeEventListener('pause', onPause);
          vid.removeEventListener('ended', onEnded);
          vid.removeEventListener('contextmenu', blockMediaDownloadMenu);
          vid.removeEventListener('dragstart', blockMediaDownloadMenu);
          stage.removeEventListener('contextmenu', blockMediaDownloadMenu);
          try { vid.pause(); vid.removeAttribute('src'); vid.load(); } catch (_e) {}
        };
      } else if (item.type === 'audio' && streamUrl) {
        const dlGuardAttrs = downloadAllowed ? '' : ' controlsList="nodownload noplaybackrate"';
        stage.innerHTML = `<div style="padding:18px; width:100%;"><audio id="prActiveAudio" controls${dlGuardAttrs} src="${esc(streamUrl)}" style="width:100%;"></audio></div>`;
        const aud = $('prActiveAudio');
        if (!downloadAllowed && aud) {
          aud.addEventListener('contextmenu', (ev) => ev.preventDefault());
        }
      } else if (item.type === 'image') {
        stage.innerHTML = `<img src="${esc(item.fullImageUrl || streamUrl || getItemPoster(item))}" alt="${esc(item.title || '')}" loading="eager" decoding="async" />`;
      } else if (item.type === 'article') {
        const art = await apiGet(`/api/library/article/${encodeURIComponent(item.id)}`).catch(() => ({}));
        stage.innerHTML = `<div class="pr-article-box">${esc(art.body || item.articleBody || item.description || '')}</div>`;
      } else {
        stage.innerHTML = `<div class="pr-article-box">${esc(item.description || 'يمكنك تحميل هذا الملف مباشرة عبر زر التحميل أدناه.')}</div>`;
      }

      $('prPrevEpBtn').disabled = state.currentIndex <= 0;
      $('prNextEpBtn').disabled = state.currentIndex < 0 || state.currentIndex >= state.currentPlaylist.length - 1;

      const isFav = state.favorites.has(String(item.id)) || Boolean(item.isFavorite);
      if (isFav) state.favorites.add(String(item.id));
      const favBtnEl = $('prFavBtn');
      if (favBtnEl) {
        favBtnEl.classList.toggle('is-saved', isFav);
        favBtnEl.textContent = formatFavoriteLabel(isFav);
      }

      renderPlayerEpisodeList();

      const playerModalEl = $('prPlayerModal');
      state.isPlayerOpen = true;
      state.player.isOpen = true;
      state.player.userDismissed = false;
      state.player.itemId = String(item.id);
      state.player.item = item;
      state.player.openedAt = Date.now();
      if (playerModalEl) {
        playerModalEl.dataset.playerOpen = '1';
        playerModalEl.classList.remove('pr-hidden');
      }
      pushOverlay('player', (fromPop = true, opts = {}) => {
        closePlayerModal(Boolean(fromPop), {
          userInitiated: opts && typeof opts.userInitiated === 'boolean' ? opts.userInitiated : Boolean(fromPop),
          reason: opts?.reason || (fromPop ? 'history-back' : 'overlay-close')
        });
      });
      apiMutate(`/api/library/item/${encodeURIComponent(item.id)}/view`, 'POST', {}).catch(() => {});
    } catch (_e) {
      showToast('تعذر فتح هذا العنصر حالياً.');
    }
  }

  function closePlayerModal(fromPopstate = false, { userInitiated = false, reason = '' } = {}) {
    const modal = $('prPlayerModal');
    const wasOpen = Boolean((modal && !modal.classList.contains('pr-hidden')) || state.isPlayerOpen || state.player.isOpen);

    // Hard lock: refuse any non-user / background / automatic close while the player is open
    if (wasOpen && !userInitiated) {
      return false;
    }

    state.player.userDismissed = true;
    state.player.isOpen = false;
    state.isPlayerOpen = false;
    state.player.itemId = null;
    state.player.item = null;
    if (modal) {
      modal.dataset.playerOpen = '0';
      modal.classList.add('pr-hidden');
    }

    exitAllFullscreen();
    hideCodecFallbackOverlay();
    if (state.playerCleanup) {
      state.playerCleanup();
      state.playerCleanup = null;
    }
    clearContainerMedia($('prPlayerStage'));
    if ($('prExternalBtn')) {
      $('prExternalBtn').href = '#';
      $('prExternalBtn').classList.add('pr-hidden');
    }
    if ($('prEpisodeList')) $('prEpisodeList').textContent = '';
    if ($('prQualityBar')) {
      $('prQualityBar').textContent = '';
      $('prQualityBar').classList.add('pr-hidden');
    }

    if (wasOpen) {
      popOverlay('player', fromPopstate);
      refreshCurrentBrowseMarkers();
      if (state.player.pendingCatalogRefresh && typeof state.flushDeferredCatalogRefresh === 'function') {
        state.player.pendingCatalogRefresh = false;
        setTimeout(() => {
          if (!isAnyMediaPlayerOpen()) state.flushDeferredCatalogRefresh();
        }, 120);
      }
      if (state.announcementQueue.length > 0 && !fromPopstate) {
        setTimeout(() => {
          if (!isAnyMediaPlayerOpen()) showNextAnnouncement();
        }, 350);
      }
    }
    return true;
  }

  // =========================================================================
  // Browser Video Codec / Blank-Video Detector & External Player Launcher
  // =========================================================================
  function buildExternalPlayerUrls(streamUrl, title, mimeType) {
    let absUrl = String(streamUrl || '').trim();
    try {
      absUrl = new URL(absUrl, window.location.href).href;
    } catch (_e) {}
    const scheme = /^https:/i.test(absUrl) ? 'https' : 'http';
    const stripped = absUrl.replace(/^https?:\/\//i, '');
    const safeMime = mimeType && /^video\//i.test(mimeType) ? mimeType : 'video/*';
    const titleEnc = encodeURIComponent(String(title || 'فيديو استراحة الكامل').slice(0, 120));
    const ua = navigator.userAgent || '';
    const isAndroid = /android/i.test(ua);
    const isIOS = /iphone|ipad|ipod/i.test(ua);

    const intentUrl = isAndroid
      ? `intent://${stripped}#Intent;action=android.intent.action.VIEW;scheme=${scheme};type=${safeMime};S.title=${titleEnc};end`
      : (isIOS
        ? `vlc-x-callback://x-callback-url/stream?url=${encodeURIComponent(absUrl)}`
        : `vlc://${absUrl}`);

    const vlcUrl = isAndroid
      ? `intent://${stripped}#Intent;scheme=${scheme};package=org.videolan.vlc;type=${safeMime};S.title=${titleEnc};end`
      : (isIOS
        ? `vlc-x-callback://x-callback-url/stream?url=${encodeURIComponent(absUrl)}`
        : `vlc://${absUrl}`);

    const mxUrl = isAndroid
      ? `intent://${stripped}#Intent;scheme=${scheme};package=com.mxtech.videoplayer.ad;type=${safeMime};S.title=${titleEnc};end`
      : absUrl;

    return { absUrl, intentUrl, vlcUrl, mxUrl };
  }

  const LEGACY_UNSUPPORTED_VIDEO_EXTS = new Set(['.avi', '.rm', '.rmvb', '.mpg', '.mpeg']);
  const LEGACY_UNSUPPORTED_VIDEO_MIMES = new Set([
    'video/x-msvideo',
    'application/vnd.rn-realmedia',
    'video/vnd.rn-realvideo',
    'video/mpeg'
  ]);

  function isLegacyBrowserIncompatibleMedia(item, mimeType, streamUrl) {
    const extRaw = String(item?.extension || '').trim().toLowerCase();
    const extDot = extRaw ? (extRaw.startsWith('.') ? extRaw : `.${extRaw}`) : '';
    const mime = String(mimeType || item?.mimeType || '').trim().toLowerCase().split(';')[0];
    if (LEGACY_UNSUPPORTED_VIDEO_EXTS.has(extDot)) return true;
    if (LEGACY_UNSUPPORTED_VIDEO_MIMES.has(mime)) return true;
    if (/\.(avi|rm|rmvb|mpeg|mpg)(\?|#|$)/i.test(String(streamUrl || ''))) return true;
    return false;
  }

  function hideCodecFallbackOverlay() {
    const box = $('prCodecFallback');
    if (box) box.classList.add('pr-hidden');
  }

  function showCodecFallbackOverlay({ item, streamUrl, downloadUrl, downloadAllowed, mimeType, videoCodec, titleText, detailText } = {}) {
    const box = $('prCodecFallback');
    if (!box) return;
    const titleEl = $('prCodecFallbackTitle');
    const descEl = $('prCodecFallbackDesc');
    const metaEl = $('prCodecFallbackMeta');
    const intentBtn = $('prExtPlayerIntentBtn');
    const vlcBtn = $('prExtVlcBtn');
    const mxBtn = $('prExtMxBtn');
    const copyBtn = $('prCopyStreamBtn');
    const dlBtn = $('prCodecDownloadBtn');
    const pausedBadge = $('prCodecPausedBadge');

    const links = buildExternalPlayerUrls(streamUrl, item?.title || '', mimeType);
    if (titleEl) titleEl.textContent = titleText || 'هذا الترميز غير مدعوم داخل المتصفح — الصوت يعمل فقط';
    if (descEl) {
      descEl.textContent = detailText || 'يعمل الصوت بدون صورة لأن ترميز هذا الفيديو غير مدعوم داخل متصفح الهاتف، بينما يعمل صوتاً وصورة في مشغّل خارجي (VLC / MX) أو بعد التنزيل.';
    }
    const metaParts = [];
    if (videoCodec) metaParts.push(`الترميز: ${videoCodec}`);
    if (item?.extension) metaParts.push(String(item.extension).toUpperCase().replace(/^\./, ''));
    if (metaEl) {
      metaEl.textContent = metaParts.join(' • ');
      metaEl.classList.toggle('pr-hidden', metaParts.length === 0);
    }

    if (intentBtn) intentBtn.href = links.intentUrl;
    if (vlcBtn) vlcBtn.href = links.vlcUrl;
    if (mxBtn) mxBtn.href = links.mxUrl;
    if (copyBtn) copyBtn.dataset.streamUrl = links.absUrl;

    const canDownload = downloadAllowed !== false && Boolean(downloadUrl);
    if (dlBtn) {
      dlBtn.href = canDownload ? downloadUrl : '#';
      dlBtn.classList.toggle('pr-hidden', !canDownload);
    }
    if (pausedBadge) {
      const showPaused = downloadAllowed === false;
      pausedBadge.classList.toggle('pr-hidden', !showPaused);
      pausedBadge.textContent = showPaused
        ? `⏸ ${item?.downloadBadgeText || item?.downloadBlockedReason || 'التحميل متوقف مؤقتاً للمشاهدة فقط'}`
        : '';
    }
    box.classList.remove('pr-hidden');
  }

  function attachVideoCodecMonitor(vid, opts = {}) {
    if (!vid) return () => {};
    let disposed = false;
    let hasValidVideoFrame = false;
    let dismissedByUser = false;
    let playingStartTime = 0;
    let instantTimer = null;
    let metaTimer = null;
    let frameTimer = null;
    let rvfcId = null;

    const clearTimers = () => {
      if (instantTimer) { clearTimeout(instantTimer); instantTimer = null; }
      if (metaTimer) { clearTimeout(metaTimer); metaTimer = null; }
      if (frameTimer) { clearTimeout(frameTimer); frameTimer = null; }
      if (rvfcId !== null && typeof vid.cancelVideoFrameCallback === 'function') {
        try { vid.cancelVideoFrameCallback(rvfcId); } catch (_e) {}
        rvfcId = null;
      }
    };

    const markVideoWorking = () => {
      if (hasValidVideoFrame) return;
      hasValidVideoFrame = true;
      clearTimers();
      hideCodecFallbackOverlay();
    };

    const triggerIncompatible = (detailText, titleText = '') => {
      if (disposed || hasValidVideoFrame || dismissedByUser) return;
      clearTimers();
      showCodecFallbackOverlay({ ...opts, detailText, titleText });
    };

    const hasNonZeroVideoDimensions = () => Number(vid.videoWidth || 0) > 0 && Number(vid.videoHeight || 0) > 0;

    const checkDimensionsNow = () => {
      if (hasNonZeroVideoDimensions()) {
        markVideoWorking();
        return true;
      }
      return false;
    };

    // Instant pre-flight check for legacy containers (AVI, RM, RMVB, MPEG, MPG) that mobile browsers cannot natively decode
    const legacyContainer = isLegacyBrowserIncompatibleMedia(opts.item, opts.mimeType, opts.streamUrl);
    if (legacyContainer) {
      const probeMime = String(opts.mimeType || opts.item?.mimeType || '').trim();
      let browserCanPlay = '';
      try {
        browserCanPlay = typeof vid.canPlayType === 'function' && probeMime ? String(vid.canPlayType(probeMime) || '') : '';
      } catch (_e) {
        browserCanPlay = '';
      }
      if (!browserCanPlay || browserCanPlay === 'no') {
        const extBadge = String(opts.item?.extension || '').toUpperCase().replace(/^\./, '') || String(opts.videoCodec || 'هذا الملف');
        instantTimer = setTimeout(() => {
          if (disposed || hasValidVideoFrame || dismissedByUser) return;
          if (!checkDimensionsNow()) {
            triggerIncompatible(
              opts.compatibilityNote || `صيغة ${extBadge} غير مدعومة مباشرة داخل متصفح الهاتف — يمكنك تشغيلها فوراً عبر مشغّل خارجي (VLC أو MX Player) أو تحميلها مباشرة.`,
              `صيغة ${extBadge} غير مدعومة داخل المتصفح — استخدم مشغّلاً خارجياً`
            );
          }
        }, 180);
      }
    }

    if (typeof vid.requestVideoFrameCallback === 'function') {
      try {
        rvfcId = vid.requestVideoFrameCallback((_now, metadata) => {
          rvfcId = null;
          if (!disposed && ((metadata && Number(metadata.width || 0) > 0) || hasNonZeroVideoDimensions())) {
            markVideoWorking();
          }
        });
      } catch (_e) {}
    }

    const onError = () => {
      const errCode = Number(vid.error?.code || 0);
      if (errCode === 3 || errCode === 4 || errCode === 2 || errCode === 0) {
        triggerIncompatible('تعذّر تشغيل ترميز هذا الملف داخل المتصفح. افتحه في مشغّل خارجي (VLC / MX) أو قم بتحميله مباشرة.');
      }
    };

    const onLoadedMeta = () => {
      if (checkDimensionsNow()) return;
      // Classic audio-only decode (e.g., HEVC/H.265 video + AAC audio): duration loads while videoWidth stays 0
      if (Number(vid.duration || 0) > 0 && Number(vid.videoWidth || 0) === 0) {
        if (metaTimer) clearTimeout(metaTimer);
        metaTimer = setTimeout(() => {
          if (disposed || hasValidVideoFrame) return;
          if (!checkDimensionsNow()) {
            triggerIncompatible(opts.compatibilityNote || 'تم تحميل الصوت فقط بدون صورة (videoWidth = 0) لأن ترميز الفيديو غير مدعوم في المتصفح.');
          }
        }, 1400);
      }
    };

    const onLoadedData = () => { checkDimensionsNow(); };
    const onCanPlay = () => { checkDimensionsNow(); };

    const onPlay = () => {
      if (checkDimensionsNow()) return;
      if (opts.item?.browserCompatible === false && !frameTimer) {
        frameTimer = setTimeout(() => {
          if (disposed || hasValidVideoFrame || vid.paused) return;
          if (!checkDimensionsNow()) {
            triggerIncompatible(opts.compatibilityNote || 'تأخر عرض أول إطار فيديو لأن ترميز هذا الملف غير مدعوم داخل المتصفح.');
          }
        }, 3200);
      }
    };

    const onPlaying = () => {
      if (checkDimensionsNow()) return;
      playingStartTime = Number(vid.currentTime || 0);
      if (frameTimer) clearTimeout(frameTimer);
      frameTimer = setTimeout(() => {
        if (disposed || hasValidVideoFrame || vid.paused) return;
        if (checkDimensionsNow()) return;
        const quality = typeof vid.getVideoPlaybackQuality === 'function' ? vid.getVideoPlaybackQuality() : null;
        const zeroFrames = quality ? Number(quality.totalVideoFrames || 0) === 0 : true;
        if (Number(vid.videoWidth || 0) === 0 || Number(vid.videoHeight || 0) === 0 || (zeroFrames && Number(vid.currentTime || 0) - playingStartTime >= 1.0)) {
          triggerIncompatible(opts.compatibilityNote || 'بدأ التشغيل الصوتي لكن لم يظهر أي إطار فيديو لأن الترميز غير مدعوم داخل المتصفح.');
        }
      }, 2000);
    };

    const onTimeUpdate = () => {
      if (checkDimensionsNow()) return;
      if (!vid.paused && Number(vid.currentTime || 0) >= 0.7 && (Number(vid.videoWidth || 0) === 0 || Number(vid.videoHeight || 0) === 0)) {
        triggerIncompatible(opts.compatibilityNote || 'يعمل الصوت ويتقدّم المؤقت بدون صورة لأن ترميز هذا الملف غير مدعوم داخل المتصفح.');
      }
    };

    const onDismissClick = () => {
      dismissedByUser = true;
      hideCodecFallbackOverlay();
    };
    const dismissBtn = $('prCodecDismissBtn');
    if (dismissBtn) dismissBtn.addEventListener('click', onDismissClick);

    vid.addEventListener('error', onError);
    vid.addEventListener('loadedmetadata', onLoadedMeta);
    vid.addEventListener('loadeddata', onLoadedData);
    vid.addEventListener('canplay', onCanPlay);
    vid.addEventListener('play', onPlay);
    vid.addEventListener('playing', onPlaying);
    vid.addEventListener('timeupdate', onTimeUpdate);

    return () => {
      disposed = true;
      clearTimers();
      if (dismissBtn) dismissBtn.removeEventListener('click', onDismissClick);
      vid.removeEventListener('error', onError);
      vid.removeEventListener('loadedmetadata', onLoadedMeta);
      vid.removeEventListener('loadeddata', onLoadedData);
      vid.removeEventListener('canplay', onCanPlay);
      vid.removeEventListener('play', onPlay);
      vid.removeEventListener('playing', onPlaying);
      vid.removeEventListener('timeupdate', onTimeUpdate);
    };
  }

  /**
   * Re-initialize the active <video> element or try an alternate video stream without ever closing the player.
   */
  function retryCurrentVideoPlayback() {
    const vid = $('prActiveVideo');
    const item = state.currentItem;
    if (!vid || !item) return;

    const curT = Number(vid.currentTime || 0);
    const videos = Array.isArray(state.player.videoSources) ? state.player.videoSources : [];
    const tried = state.player.triedVideoIdxs instanceof Set ? state.player.triedVideoIdxs : new Set([0]);
    state.player.triedVideoIdxs = tried;

    // 1) If an alternate untried video stream exists (preferring browser-friendly tracks), switch to it first
    let nextAltIdx = -1;
    if (videos.length > 1) {
      nextAltIdx = videos.findIndex((v, idx) => !tried.has(idx) && v.streamUrl && v.browserFriendly !== false && v.browserCompatible !== false);
      if (nextAltIdx < 0) {
        nextAltIdx = videos.findIndex((v, idx) => !tried.has(idx) && v.streamUrl);
      }
    }

    let nextStreamUrl = state.player.activeStreamUrl || item.streamUrl || '';
    let nextDownloadUrl = state.player.activeDownloadUrl || item.downloadUrl || '';
    let nextMime = state.player.activeMimeType || item.mimeType || '';
    let nextCodec = state.player.activeVideoCodec || item.videoCodec || '';
    let nextCompatNote = state.player.activeCompatNote || item.compatibilityNote || '';
    const downloadAllowed = state.player.downloadAllowed !== false && item.downloadAllowed !== false;
    let switchedAlternate = false;

    if (nextAltIdx >= 0 && videos[nextAltIdx]) {
      const alt = videos[nextAltIdx];
      tried.add(nextAltIdx);
      state.player.activeVideoIdx = nextAltIdx;
      nextStreamUrl = alt.streamUrl;
      nextDownloadUrl = downloadAllowed ? (alt.downloadUrl || nextDownloadUrl) : '';
      nextMime = alt.mimeType || nextMime;
      nextCodec = alt.videoCodec || nextCodec;
      nextCompatNote = alt.compatibilityNote || '';
      switchedAlternate = true;

      const qualityBar = $('prQualityBar');
      if (qualityBar) {
        qualityBar.querySelectorAll('.pr-quality-chip').forEach((chip) => {
          chip.classList.toggle('is-active', Number(chip.dataset.qualityIdx) === nextAltIdx);
        });
      }
    } else {
      state.player.retryCount = Number(state.player.retryCount || 0) + 1;
      const baseNoRetry = String(nextStreamUrl || '').replace(/([?&])retry=\d+(&?)/g, (_m, sep, trail) => (trail ? sep : '')).replace(/[?&]$/, '');
      const joiner = baseNoRetry.includes('?') ? '&' : '?';
      nextStreamUrl = `${baseNoRetry}${joiner}retry=${state.player.retryCount}`;
    }

    if (typeof state.player.rebindCodecMonitor === 'function') {
      state.player.rebindCodecMonitor({
        item,
        streamUrl: nextStreamUrl,
        downloadUrl: downloadAllowed ? nextDownloadUrl : '',
        downloadAllowed,
        mimeType: nextMime,
        videoCodec: nextCodec,
        compatibilityNote: nextCompatNote
      });
    } else {
      hideCodecFallbackOverlay();
    }

    const extBtn = $('prExternalBtn');
    if (extBtn && nextStreamUrl) {
      extBtn.href = buildExternalPlayerUrls(nextStreamUrl, item.title || '', nextMime).intentUrl;
    }
    const dlBtn = $('prDownloadBtn');
    if (dlBtn) {
      const canDl = downloadAllowed && Boolean(nextDownloadUrl);
      dlBtn.href = canDl ? nextDownloadUrl : '#';
      dlBtn.classList.toggle('pr-hidden', !canDl);
    }

    try {
      vid.pause();
      vid.src = nextStreamUrl;
      vid.load();
      vid.addEventListener('loadedmetadata', () => {
        if (curT > 2 && Number(vid.duration || 0) > curT + 3) {
          try { vid.currentTime = curT; } catch (_e) {}
        }
        vid.play().catch(() => {});
      }, { once: true });
      vid.play().catch(() => {});
    } catch (_e) {}

    showToast(switchedAlternate ? 'جاري تجربة مسار بديل للفيديو...' : 'جاري إعادة تهيئة المشغّل...');
  }

  // =========================================================================
  // Built-in Live TV Modal
  // =========================================================================
  function playLiveChannelInModal(ch) {
    if (!ch || !ch.streamUrl) {
      showToast('رابط البث غير متوفر لهذه القناة حالياً.');
      return;
    }
    const shell = $('prLivePlayerShell');
    const wrap = $('prLivePlayerWrap');
    const fsBtn = $('prLiveFsBtn');
    const meta = $('prLiveMeta');
    clearContainerMedia(wrap);
    shell?.classList.remove('pr-hidden');
    fsBtn?.classList.remove('pr-hidden');
    if (meta) meta.textContent = `جاري تشغيل: ${ch.name || 'قناة بث مباشر'}`;

    wrap.innerHTML = `<video id="prLiveVideo" controls autoplay playsinline src="${esc(ch.streamUrl)}"></video>`;
    document.querySelectorAll('#prLiveList .pr-live-row-btn').forEach((b) => {
      b.classList.toggle('is-current', String(b.dataset.liveId) === String(ch.id));
    });
    if (ch.id) {
      apiMutate(`/api/live/${encodeURIComponent(ch.id)}/view`, 'POST', {}).catch(() => {});
    }
  }

  async function openLiveModal(autoPlayChannel = null) {
    const modal = $('prLiveModal');
    const listEl = $('prLiveList');
    const shell = $('prLivePlayerShell');
    const wrap = $('prLivePlayerWrap');
    const fsBtn = $('prLiveFsBtn');

    clearContainerMedia(wrap);
    shell?.classList.add('pr-hidden');
    fsBtn?.classList.add('pr-hidden');
    if ($('prLiveMeta')) $('prLiveMeta').textContent = 'مشغّل مدمج مباشر عبر الشبكة المحلية';

    const wasHidden = modal?.classList.contains('pr-hidden');
    modal?.classList.remove('pr-hidden');
    setActiveBottomTab('live');
    if (wasHidden) pushOverlay('live', () => closeLiveModal(true));

    if (!state.liveChannels.length) {
      listEl.innerHTML = '<div class="pr-empty-note">جاري تحميل قنوات البث المباشر...</div>';
      try {
        const res = await apiGet('/api/live');
        state.liveChannels = Array.isArray(res.channels) ? res.channels : [];
        renderQuickLiveStrip();
      } catch (_e) {
        listEl.innerHTML = '<div class="pr-empty-note">تعذر تحميل قنوات البث المباشر.</div>';
        return;
      }
    }

    if (!state.liveChannels.length) {
      listEl.innerHTML = '<div class="pr-empty-note">لا توجد قنوات بث مباشر مضافة حالياً — يمكنك إضافتها من لوحة الإدارة.</div>';
      return;
    }

    listEl.innerHTML = state.liveChannels.map((ch) => `
      <button type="button" class="pr-live-row-btn" data-live-id="${esc(ch.id)}" data-live-url="${esc(ch.streamUrl || '')}" data-live-name="${esc(ch.name || 'قناة بث')}">
        <span><span class="pr-dot-red" style="display:inline-block; margin-left:7px;"></span>${esc(ch.name || 'قناة بث')}</span>
        <span class="pr-badge-live pr-badge-sm">مباشر</span>
      </button>
    `).join('');

    if (autoPlayChannel) playLiveChannelInModal(autoPlayChannel);
  }

  function closeLiveModal(fromPopstate = false) {
    exitAllFullscreen();
    clearContainerMedia($('prLivePlayerWrap'));
    $('prLivePlayerShell')?.classList.add('pr-hidden');
    $('prLiveFsBtn')?.classList.add('pr-hidden');
    const modal = $('prLiveModal');
    const wasOpen = modal && !modal.classList.contains('pr-hidden');
    if (modal) modal.classList.add('pr-hidden');
    const curView = state.currentRoute.view;
    setActiveBottomTab(curView === 'sections' ? 'sections' : (curView === 'search' ? 'search' : (state.currentRoute.filter === 'favorites' ? 'favorites' : 'home')));
    if (wasOpen) popOverlay('live', fromPopstate);
  }

  // =========================================================================
  // Scheduled Popup Announcements (Synced with Admin & ZIP Backup)
  // =========================================================================
  function readAnnTouchMap() {
    try {
      return JSON.parse(localStorage.getItem(ANN_TOUCH_STORAGE_KEY) || '{}') || {};
    } catch (_e) {
      return {};
    }
  }

  function recordAnnTouch(id) {
    try {
      const map = readAnnTouchMap();
      const key = String(id);
      const prev = map[key] || { count: 0, lastAt: 0 };
      map[key] = { count: prev.count + 1, lastAt: Date.now() };
      localStorage.setItem(ANN_TOUCH_STORAGE_KEY, JSON.stringify(map));
    } catch (_e) {}
  }

  function canShowAnnouncement(ann) {
    if (!ann || !ann.id) return false;
    const map = readAnnTouchMap();
    const rec = map[String(ann.id)];
    if (!rec) return true;
    const maxShows = Math.max(1, Number(ann.maxShowsPerUser || 1));
    if (rec.count >= maxShows) return false;
    const cooldownMs = Math.max(0, Number(ann.cooldownMinutes || 0)) * 60000;
    if (cooldownMs > 0 && Date.now() - rec.lastAt < cooldownMs) return false;
    return true;
  }

  function showAnnouncementModal(ann) {
    if (!ann) return;
    state.currentAnnouncement = ann;
    if (state.annCountdownTimer) {
      clearInterval(state.annCountdownTimer);
      state.annCountdownTimer = null;
    }

    $('prAnnTitle').textContent = ann.title || 'إعلان من استراحة الكامل';
    $('prAnnBody').textContent = ann.body || '';

    const imgWrap = $('prAnnImgWrap');
    const imgEl = $('prAnnImg');
    if (ann.imageUrl && imgWrap && imgEl) {
      imgEl.src = ann.imageUrl;
      imgWrap.classList.remove('pr-hidden');
    } else if (imgWrap) {
      imgWrap.classList.add('pr-hidden');
    }

    const ctaBtn = $('prAnnCtaBtn');
    if (ctaBtn) {
      if (ann.internalLink) {
        ctaBtn.textContent = ann.ctaLabel || 'عرض التفاصيل';
        ctaBtn.classList.remove('pr-hidden');
      } else {
        ctaBtn.classList.add('pr-hidden');
      }
    }

    const timerEl = $('prAnnTimer');
    const displaySecs = Math.max(0, Number(ann.displaySeconds || 0));
    if (displaySecs > 0 && timerEl) {
      let rem = displaySecs;
      timerEl.textContent = `يُغلق تلقائياً خلال ${rem} ث`;
      timerEl.classList.remove('pr-hidden');
      state.annCountdownTimer = setInterval(() => {
        rem -= 1;
        if (rem <= 0) {
          closeAnnouncementModal(false, 'dismiss');
          return;
        }
        timerEl.textContent = `يُغلق تلقائياً خلال ${rem} ث`;
      }, 1000);
    } else if (timerEl) {
      timerEl.classList.add('pr-hidden');
    }

    $('prAnnModal')?.classList.remove('pr-hidden');
    pushOverlay('announcement', () => closeAnnouncementModal(true, 'dismiss'));

    recordAnnTouch(ann.id);
    apiMutate(`/api/announcements/${encodeURIComponent(ann.id)}/track`, 'POST', { event: 'impression' }).catch(() => {});
  }

  function closeAnnouncementModal(fromPopstate = false, trackEvent = 'dismiss') {
    if (state.annCountdownTimer) {
      clearInterval(state.annCountdownTimer);
      state.annCountdownTimer = null;
    }
    const cur = state.currentAnnouncement;
    state.currentAnnouncement = null;
    const modal = $('prAnnModal');
    const wasOpen = modal && !modal.classList.contains('pr-hidden');
    if (modal) modal.classList.add('pr-hidden');
    if (wasOpen) popOverlay('announcement', fromPopstate);
    if (cur && cur.id && trackEvent) {
      apiMutate(`/api/announcements/${encodeURIComponent(cur.id)}/track`, 'POST', { event: trackEvent }).catch(() => {});
    }
    if (state.announcementQueue.length > 0 && !fromPopstate) {
      setTimeout(() => showNextAnnouncement(), 350);
    }
  }

  function showNextAnnouncement() {
    if (state.currentAnnouncement || isAnyMediaPlayerOpen()) return;
    while (state.announcementQueue.length > 0) {
      const next = state.announcementQueue.shift();
      if (canShowAnnouncement(next)) {
        showAnnouncementModal(next);
        return;
      }
    }
  }

  function enqueueAnnouncements(list) {
    if (!Array.isArray(list) || !list.length) return;
    for (const ann of list) {
      if (!canShowAnnouncement(ann)) continue;
      if (state.currentAnnouncement && state.currentAnnouncement.id === ann.id) continue;
      if (state.announcementQueue.some((q) => q.id === ann.id)) continue;
      state.announcementQueue.push(ann);
    }
    showNextAnnouncement();
  }

  // =========================================================================
  // Favorites, Drawer, Search & Notifications
  // =========================================================================
  async function toggleFavorite(itemId, buttonEl = null) {
    if (!itemId) return;
    try {
      const res = await apiMutate(`/api/favorites/${encodeURIComponent(itemId)}/toggle`, 'POST', {});
      const isFav = Boolean(res.isFavorite);
      if (isFav) state.favorites.add(String(itemId));
      else state.favorites.delete(String(itemId));

      const label = formatFavoriteLabel(isFav);
      if (buttonEl) {
        buttonEl.classList.toggle('is-saved', isFav);
        buttonEl.textContent = label;
      }
      document.querySelectorAll(`[data-hero-fav="${CSS.escape(String(itemId))}"]`).forEach((btn) => {
        btn.classList.toggle('is-saved', isFav);
        btn.textContent = label;
      });
      if (state.currentItem && String(state.currentItem.id) === String(itemId) && $('prFavBtn')) {
        $('prFavBtn').classList.toggle('is-saved', isFav);
        $('prFavBtn').textContent = label;
      }
      showToast(isFav ? 'تمت الإضافة إلى المفضلة ❤️' : 'تمت الإزالة من المفضلة');
    } catch (_e) {
      showToast('تعذر تحديث المفضلة حالياً.');
    }
  }

  function setDrawerOpen(open, fromPopstate = false) {
    const drawer = $('prDrawer');
    const backdrop = $('prDrawerBackdrop');
    if (!drawer || !backdrop) return;
    const isOpen = Boolean(open);
    const wasOpen = drawer.classList.contains('is-open');
    drawer.classList.toggle('is-open', isOpen);
    drawer.setAttribute('aria-hidden', isOpen ? 'false' : 'true');
    backdrop.classList.toggle('pr-hidden', !isOpen);
    if ($('prMenuBtn')) $('prMenuBtn').setAttribute('aria-expanded', isOpen ? 'true' : 'false');
    if (isOpen && !wasOpen) pushOverlay('drawer', () => setDrawerOpen(false, true));
    else if (!isOpen && wasOpen) popOverlay('drawer', fromPopstate);
  }

  function setSearchBarOpen(open) {
    const bar = $('prQuickSearchBar');
    if (!bar) return;
    const isOpen = Boolean(open);
    bar.classList.toggle('pr-hidden', !isOpen);
    if ($('prSearchBtn')) $('prSearchBtn').setAttribute('aria-expanded', isOpen ? 'true' : 'false');
    if (isOpen) {
      setTimeout(() => { try { $('prQuickSearchInput')?.focus(); } catch (_e) {} }, 40);
    }
  }

  function updateNotifBadge(unreadCount) {
    state.unreadCount = Math.max(0, Number(unreadCount || 0));
    const badge = $('prNotifBadge');
    if (!badge) return;
    if (state.unreadCount > 0) {
      badge.textContent = state.unreadCount > 99 ? '99+' : String(state.unreadCount);
      badge.classList.remove('pr-hidden');
    } else {
      badge.textContent = '0';
      badge.classList.add('pr-hidden');
    }
  }

  function renderNotificationsList() {
    const listEl = $('prNotifList');
    if (!listEl) return;
    if (!state.notifications.length) {
      listEl.innerHTML = '<div class="pr-empty-note">لا توجد إشعارات جديدة حالياً.</div>';
      return;
    }
    listEl.innerHTML = state.notifications.slice(0, 24).map((item) => `
      <button type="button" class="pr-notif-card ${item.isRead ? '' : 'is-unread'}" data-notif-id="${esc(item.id)}" data-notif-link="${esc(item.internalLink || '')}" data-notif-sec="${esc(item.sectionId || '')}" data-notif-item="${esc(item.itemId || '')}">
        <div class="pr-notif-card-title">${esc(item.title || 'إشعار')}</div>
        ${item.body ? `<div class="pr-notif-card-body">${esc(item.body)}</div>` : ''}
      </button>
    `).join('');
  }

  function setNotifModalOpen(open, fromPopstate = false) {
    const modal = $('prNotifModal');
    if (!modal) return;
    const isOpen = Boolean(open);
    const wasOpen = !modal.classList.contains('pr-hidden');
    modal.classList.toggle('pr-hidden', !isOpen);
    if (isOpen) {
      renderNotificationsList();
      if (!wasOpen) pushOverlay('notif', () => setNotifModalOpen(false, true));
    } else if (wasOpen) {
      popOverlay('notif', fromPopstate);
    }
  }

  // =========================================================================
  // Local Subscriber Chat (Opened Strictly from Bottom Navigation Bar)
  // =========================================================================
  const CHAT_GUEST_TOKEN_KEY = 'alkamel_chat_guest_token_v1';
  const CHAT_MAX_MESSAGES_MEM = 120;

  function loadChatGuestToken() {
    if (state.chat.guestToken) return state.chat.guestToken;
    try {
      const saved = String(localStorage.getItem(CHAT_GUEST_TOKEN_KEY) || '').trim();
      if (saved) state.chat.guestToken = saved;
    } catch (_e) {}
    return state.chat.guestToken;
  }

  function saveChatGuestToken(token) {
    const clean = String(token || '').trim();
    if (!clean) return;
    state.chat.guestToken = clean;
    try { localStorage.setItem(CHAT_GUEST_TOKEN_KEY, clean); } catch (_e) {}
  }

  function getActiveBottomTabForCurrentRoute() {
    const view = state.currentRoute?.view || 'home';
    if (view === 'sections') return 'sections';
    if (view === 'search') return 'search';
    if (view === 'browse' && state.currentRoute?.filter === 'favorites') return 'favorites';
    if (view === 'browse') return 'sections';
    return 'home';
  }

  function updateChatUnreadBadge() {
    const badge = $('prNavChatBadge');
    if (!badge) return;
    const count = Math.max(0, Number(state.chat.unreadCount || 0));
    if (count > 0 && !state.chat.isOpen) {
      badge.textContent = count > 99 ? '99+' : String(count);
      badge.classList.remove('pr-hidden');
    } else {
      badge.textContent = '0';
      badge.classList.add('pr-hidden');
    }
  }

  function setChatBanner(text, variant = '') {
    const banner = $('prChatStatusBanner');
    if (!banner) return;
    const clean = String(text || '').trim();
    banner.className = 'pr-chat-banner';
    if (!clean) {
      banner.textContent = '';
      banner.classList.add('pr-hidden');
      return;
    }
    if (variant) banner.classList.add(variant);
    banner.textContent = clean;
    banner.classList.remove('pr-hidden');
  }

  function updateChatConnBadge() {
    const badge = $('prChatConnBadge');
    if (!badge) return;
    const mode = state.chat.statusMode;
    badge.className = 'pr-chat-pill';
    if (mode === 'disabled') {
      badge.classList.add('is-disabled');
      badge.textContent = 'الدردشة معطلة';
    } else if (mode === 'banned') {
      badge.classList.add('is-disabled');
      badge.textContent = 'محظور';
    } else if (mode === 'login_required') {
      badge.classList.add('is-disabled');
      badge.textContent = 'للأعضاء فقط';
    } else if (state.chat.wsConnected) {
      badge.classList.add('is-online');
      badge.textContent = 'متصل مباشر';
    } else if (mode === 'offline') {
      badge.classList.add('is-offline');
      badge.textContent = 'غير متصل';
    } else {
      badge.classList.add('is-connecting');
      badge.textContent = 'جاري الاتصال...';
    }
  }

  function formatChatTime(ms, fallbackIso) {
    try {
      const d = ms ? new Date(Number(ms)) : (fallbackIso ? new Date(fallbackIso) : null);
      if (!d || Number.isNaN(d.getTime())) return '';
      return d.toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit' });
    } catch (_e) {
      return '';
    }
  }

  function getChatRoleLabel(role) {
    if (role === 'admin') return 'إدارة';
    if (role === 'moderator') return 'مشرف';
    if (role === 'editor') return 'محرر';
    return '';
  }

  function renderChatOnlineUsers() {
    const badge = $('prChatOnlineBadge');
    const strip = $('prChatOnlineStrip');
    const list = Array.isArray(state.chat.onlineUsers) ? state.chat.onlineUsers : [];
    if (badge) badge.textContent = `متصلون: ${list.length}`;
    if (!strip) return;
    if (!list.length || state.chat.statusMode === 'disabled' || state.chat.statusMode === 'banned' || state.chat.statusMode === 'login_required') {
      strip.innerHTML = '';
      strip.classList.add('pr-hidden');
      return;
    }
    strip.innerHTML = '';
    const frag = document.createDocumentFragment();
    list.slice(0, 24).forEach((u) => {
      const chip = document.createElement('span');
      chip.className = 'pr-chat-online-chip';
      const dot = document.createElement('span');
      dot.className = 'pr-chat-online-dot';
      const name = document.createElement('span');
      name.textContent = u.nickname || 'زائر';
      chip.appendChild(dot);
      chip.appendChild(name);
      frag.appendChild(chip);
    });
    strip.appendChild(frag);
    strip.classList.remove('pr-hidden');
  }

  function syncChatComposerState() {
    const input = $('prChatInput');
    const sendBtn = $('prChatSendBtn');
    const nickToggle = $('prChatNickToggleBtn');
    const nickInput = $('prChatNickInput');
    const nickSave = $('prChatNickSaveBtn');
    const meLabel = $('prChatMeLabel');
    const charCount = $('prChatCharCount');

    const maxLen = Math.max(50, Math.min(2000, Number(state.chat.settings?.maxMessageLength) || 600));
    if (input) {
      input.maxLength = maxLen;
      if (charCount) charCount.textContent = `${Array.from(input.value || '').length}/${maxLen}`;
    }

    const me = state.chat.me;
    if (meLabel) meLabel.textContent = me?.nickname ? me.nickname : 'الاسم';
    if (nickInput && me?.nickname && document.activeElement !== nickInput) {
      nickInput.value = me.nickname;
    }

    if (state.chat.muteTimer) {
      clearTimeout(state.chat.muteTimer);
      state.chat.muteTimer = null;
    }

    const now = Date.now();
    const isMutedNow = Boolean(me && me.isMuted && (!me.mutedUntilMs || Number(me.mutedUntilMs) > now));
    if (isMutedNow && me.mutedUntilMs && Number(me.mutedUntilMs) > now) {
      const waitMs = Math.min(60000, Number(me.mutedUntilMs) - now + 400);
      state.chat.muteTimer = setTimeout(() => {
        if (state.chat.me && state.chat.me.mutedUntilMs && Date.now() >= Number(state.chat.me.mutedUntilMs)) {
          state.chat.me.isMuted = false;
          state.chat.me.mutedUntilMs = 0;
          state.chat.me.muteReason = '';
          syncChatComposerState();
        }
      }, waitMs);
    }

    let locked = false;
    let lockPlaceholder = 'اكتب رسالتك في الغرفة العامة...';

    if (state.chat.statusMode === 'disabled') {
      locked = true;
      lockPlaceholder = 'الدردشة معطلة حالياً من الإدارة';
      setChatBanner(state.chat.statusText || 'الدردشة المحلية معطلة حالياً من لوحة الإدارة.', 'is-warn');
    } else if (state.chat.statusMode === 'login_required') {
      locked = true;
      lockPlaceholder = 'يرجى تسجيل الدخول للمشاركة في الدردشة';
      setChatBanner(state.chat.statusText || 'الدردشة متاحة للأعضاء المسجلين فقط (مشاركة الضيوف غير مفعلة من الإدارة).', 'is-warn');
    } else if (state.chat.statusMode === 'banned' || me?.isBanned) {
      locked = true;
      lockPlaceholder = 'حسابك محظور من الدردشة';
      const banMsg = me?.banReason ? `تم حظرك من الدردشة: ${me.banReason}` : (state.chat.statusText || 'تم حظرك من الدردشة بواسطة الإدارة.');
      setChatBanner(banMsg, 'is-danger');
    } else if (isMutedNow) {
      locked = true;
      lockPlaceholder = 'أنت مكتوم مؤقتاً في الدردشة';
      const minsLeft = me.mutedUntilMs ? Math.max(1, Math.ceil((Number(me.mutedUntilMs) - now) / 60000)) : 0;
      const reasonPart = me.muteReason ? ` (${me.muteReason})` : '';
      const durPart = minsLeft > 0 ? ` — متبقي ~${minsLeft} دقيقة` : '';
      setChatBanner(`تم كتمك مؤقتاً عن إرسال الرسائل${durPart}${reasonPart}.`, 'is-warn');
    } else if (state.chat.statusMode === 'offline') {
      setChatBanner(state.chat.statusText || 'انقطع الاتصال بشبكة الدردشة — جاري إعادة المحاولة تلقائياً...', 'is-warn');
    } else {
      setChatBanner('');
    }

    if (input) {
      input.disabled = locked || state.chat.sending;
      input.placeholder = lockPlaceholder;
    }
    if (sendBtn) sendBtn.disabled = locked || state.chat.sending;
    const hideNickEdit = state.chat.statusMode === 'disabled' || state.chat.statusMode === 'banned' || state.chat.statusMode === 'login_required';
    if (nickToggle) nickToggle.disabled = hideNickEdit;
    if (nickInput) nickInput.disabled = hideNickEdit;
    if (nickSave) nickSave.disabled = hideNickEdit;
    updateChatConnBadge();
  }

  function renderChatMessages({ forceScrollBottom = false } = {}) {
    const feed = $('prChatFeed');
    if (!feed) return;
    const nearBottom = forceScrollBottom || (feed.scrollHeight - feed.scrollTop - feed.clientHeight < 90);
    const list = Array.isArray(state.chat.messages) ? state.chat.messages : [];
    const myKey = state.chat.me?.participantKey || '';

    feed.innerHTML = '';
    if (!list.length) {
      const empty = document.createElement('div');
      empty.className = 'pr-chat-empty';
      if (state.chat.statusMode === 'disabled') empty.textContent = 'الدردشة المحلية معطلة حالياً من لوحة الإدارة.';
      else if (state.chat.statusMode === 'login_required') empty.textContent = 'مشاركة الضيوف غير مفعلة حالياً من لوحة الإدارة.';
      else if (state.chat.statusMode === 'banned') empty.textContent = 'تعذر عرض الدردشة بسبب حظر الحساب.';
      else empty.textContent = 'لا توجد رسائل في الغرفة العامة بعد — ابدأ المحادثة الآن!';
      feed.appendChild(empty);
      return;
    }

    const frag = document.createDocumentFragment();
    list.forEach((msg) => {
      const isMine = Boolean(myKey && msg.senderKey === myKey);
      const isModerated = Boolean(msg.isDeleted || msg.isHidden);
      const card = document.createElement('article');
      card.className = `pr-chat-msg${isMine ? ' is-mine' : ''}${isModerated ? ' is-moderated' : ''}`;
      card.dataset.msgId = String(msg.id || '');

      const head = document.createElement('div');
      head.className = 'pr-chat-msg-head';

      const authorWrap = document.createElement('span');
      authorWrap.className = 'pr-chat-msg-author';
      const authorName = document.createElement('span');
      authorName.textContent = msg.senderName || 'زائر';
      authorWrap.appendChild(authorName);

      const roleText = getChatRoleLabel(msg.senderRole);
      if (roleText) {
        const roleBadge = document.createElement('span');
        roleBadge.className = 'pr-chat-role-badge';
        roleBadge.textContent = roleText;
        authorWrap.appendChild(roleBadge);
      }

      const timeEl = document.createElement('span');
      timeEl.className = 'pr-chat-msg-time';
      timeEl.textContent = formatChatTime(msg.createdAtMs, msg.createdAt);

      head.appendChild(authorWrap);
      head.appendChild(timeEl);
      card.appendChild(head);

      const bodyEl = document.createElement('div');
      bodyEl.className = 'pr-chat-msg-body';
      bodyEl.textContent = msg.body || '';
      card.appendChild(bodyEl);

      if (state.chat.canModerate && !msg.isDeleted) {
        const actions = document.createElement('div');
        actions.className = 'pr-chat-mod-actions';

        const hideBtn = document.createElement('button');
        hideBtn.type = 'button';
        hideBtn.className = 'pr-chat-mod-btn';
        hideBtn.dataset.chatModAction = msg.isHidden ? 'unhide' : 'hide';
        hideBtn.dataset.chatMsgId = String(msg.id);
        hideBtn.textContent = msg.isHidden ? 'إظهار' : 'إخفاء';
        actions.appendChild(hideBtn);

        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'pr-chat-mod-btn is-danger';
        delBtn.dataset.chatModAction = 'delete';
        delBtn.dataset.chatMsgId = String(msg.id);
        delBtn.textContent = 'حذف';
        actions.appendChild(delBtn);

        if (!isMine && msg.senderKey && msg.senderRole !== 'admin') {
          const muteBtn = document.createElement('button');
          muteBtn.type = 'button';
          muteBtn.className = 'pr-chat-mod-btn';
          muteBtn.dataset.chatModUser = 'mute';
          muteBtn.dataset.chatTargetKey = String(msg.senderKey);
          muteBtn.textContent = 'كتم 15د';
          actions.appendChild(muteBtn);

          const banBtn = document.createElement('button');
          banBtn.type = 'button';
          banBtn.className = 'pr-chat-mod-btn is-danger';
          banBtn.dataset.chatModUser = 'ban';
          banBtn.dataset.chatTargetKey = String(msg.senderKey);
          banBtn.textContent = 'حظر';
          actions.appendChild(banBtn);
        }
        card.appendChild(actions);
      }

      frag.appendChild(card);
    });

    feed.appendChild(frag);
    if (nearBottom) {
      feed.scrollTop = feed.scrollHeight;
    }
  }

  function upsertPublicChatMessage(msg, { allowUnread = true } = {}) {
    if (!msg || !msg.id) return;
    if (msg.roomType && msg.roomType !== 'public') return;
    const idx = state.chat.messages.findIndex((m) => Number(m.id) === Number(msg.id));
    if (idx !== -1) {
      state.chat.messages[idx] = { ...state.chat.messages[idx], ...msg };
    } else {
      state.chat.messages.push(msg);
      if (state.chat.messages.length > CHAT_MAX_MESSAGES_MEM) {
        state.chat.messages = state.chat.messages.slice(-CHAT_MAX_MESSAGES_MEM);
      }
      if (allowUnread && !state.chat.isOpen && msg.senderKey !== state.chat.me?.participantKey) {
        state.chat.unreadCount = Math.min(99, Number(state.chat.unreadCount || 0) + 1);
        updateChatUnreadBadge();
      }
    }
    if (state.chat.isOpen) {
      renderChatMessages();
    }
  }

  async function chatFetch(url, options = {}) {
    const token = loadChatGuestToken();
    const headers = {
      Accept: 'application/json',
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { 'X-Chat-Guest-Token': token } : {}),
      ...(options.headers || {})
    };
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), options.timeoutMs || 8000);
    try {
      const res = await fetch(url, {
        method: options.method || 'GET',
        headers,
        body: options.body,
        credentials: 'same-origin',
        cache: 'no-store',
        signal: ctrl.signal
      });
      const data = await res.json().catch(() => ({}));
      return { ok: res.ok, status: res.status, data };
    } finally {
      clearTimeout(timer);
    }
  }

  function stopChatReconnect() {
    if (state.chat.reconnectTimer) {
      clearTimeout(state.chat.reconnectTimer);
      state.chat.reconnectTimer = null;
    }
  }

  function disconnectChatWs() {
    stopChatReconnect();
    if (state.chat.pingTimer) {
      clearInterval(state.chat.pingTimer);
      state.chat.pingTimer = null;
    }
    const ws = state.chat.ws;
    state.chat.ws = null;
    state.chat.wsConnected = false;
    if (ws) {
      try { ws.onclose = null; ws.onerror = null; ws.onmessage = null; ws.close(); } catch (_e) {}
    }
  }

  function scheduleChatReconnect() {
    stopChatReconnect();
    if (state.chat.statusMode === 'disabled' || state.chat.statusMode === 'banned' || state.chat.statusMode === 'login_required') return;
    if (!state.chat.isOpen) return;
    if (document.hidden) return;
    const delayMs = Math.min(15000, 2000 * Math.pow(1.6, Math.min(5, state.chat.reconnectAttempt)));
    state.chat.reconnectAttempt += 1;
    state.chat.reconnectTimer = setTimeout(() => {
      if (!state.chat.isOpen) return;
      bootstrapAndConnectChat({ silent: true });
    }, delayMs);
  }

  function connectChatWs() {
    if (state.chat.statusMode === 'disabled' || state.chat.statusMode === 'banned' || state.chat.statusMode === 'login_required') return;
    if (state.chat.ws && (state.chat.ws.readyState === WebSocket.OPEN || state.chat.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    disconnectChatWs();
    try {
      const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      const token = loadChatGuestToken();
      const qs = token ? `?guestToken=${encodeURIComponent(token)}` : '';
      const ws = new WebSocket(`${proto}//${location.host}/ws/chat${qs}`);
      state.chat.ws = ws;
      state.chat.statusMode = 'connecting';
      updateChatConnBadge();

      ws.onopen = () => {
        if (state.chat.ws !== ws) return;
        state.chat.wsConnected = true;
        state.chat.reconnectAttempt = 0;
        state.chat.statusMode = 'online';
        state.chat.statusText = '';
        syncChatComposerState();
        if (state.chat.pingTimer) clearInterval(state.chat.pingTimer);
        state.chat.pingTimer = setInterval(() => {
          if (state.chat.ws && state.chat.ws.readyState === WebSocket.OPEN) {
            try { state.chat.ws.send(JSON.stringify({ type: 'ping' })); } catch (_e) {}
          }
        }, 25000);
      };

      ws.onmessage = (ev) => {
        if (state.chat.ws !== ws) return;
        let payload;
        try { payload = JSON.parse(ev.data); } catch (_e) { return; }
        if (!payload || typeof payload !== 'object') return;

        if (payload.type === 'chat:welcome') {
          if (payload.me) {
            state.chat.me = payload.me;
            if (payload.me.guestToken) saveChatGuestToken(payload.me.guestToken);
          }
          if (payload.canModerate !== undefined) state.chat.canModerate = Boolean(payload.canModerate);
          if (payload.settings) state.chat.settings = { ...state.chat.settings, ...payload.settings };
          if (Array.isArray(payload.onlineUsers)) state.chat.onlineUsers = payload.onlineUsers;
          renderChatOnlineUsers();
          syncChatComposerState();
          return;
        }

        if (payload.type === 'presence:update') {
          if (Array.isArray(payload.onlineUsers)) {
            state.chat.onlineUsers = payload.onlineUsers;
            renderChatOnlineUsers();
          }
          return;
        }

        if (payload.type === 'chat:message' && payload.message) {
          upsertPublicChatMessage(payload.message, { allowUnread: true });
          return;
        }

        if (payload.type === 'message:moderated' && payload.message) {
          upsertPublicChatMessage(payload.message, { allowUnread: false });
          return;
        }

        if (payload.type === 'profile:updated' && payload.me) {
          state.chat.me = payload.me;
          syncChatComposerState();
          return;
        }

        if (payload.type === 'moderation:status') {
          if (!state.chat.me) state.chat.me = {};
          state.chat.me.isMuted = Boolean(payload.isMuted);
          state.chat.me.mutedUntilMs = Number(payload.mutedUntilMs || 0);
          state.chat.me.muteReason = payload.muteReason || '';
          if (payload.isBanned) {
            state.chat.me.isBanned = true;
            state.chat.statusMode = 'banned';
          }
          syncChatComposerState();
          showToast(payload.isMuted ? 'تم كتمك مؤقتاً في الدردشة' : 'تم رفع الكتم عنك في الدردشة');
          return;
        }

        if (payload.type === 'moderation:banned') {
          if (!state.chat.me) state.chat.me = {};
          state.chat.me.isBanned = true;
          state.chat.me.banReason = payload.reason || '';
          state.chat.statusMode = 'banned';
          state.chat.statusText = payload.message || (payload.reason ? `تم حظرك من الدردشة: ${payload.reason}` : 'تم حظرك من الدردشة بواسطة الإدارة.');
          disconnectChatWs();
          syncChatComposerState();
          return;
        }

        if (payload.type === 'chat:settings' && payload.settings) {
          state.chat.settings = { ...state.chat.settings, ...payload.settings };
          if (state.chat.settings.enabled === false && !state.chat.canModerate) {
            state.chat.statusMode = 'disabled';
            state.chat.statusText = 'الدردشة المحلية معطلة حالياً من لوحة الإدارة.';
            disconnectChatWs();
            renderChatOnlineUsers();
            syncChatComposerState();
          } else if (state.chat.settings.enabled !== false && state.chat.statusMode === 'disabled') {
            state.chat.statusMode = 'idle';
            bootstrapAndConnectChat({ silent: true });
          } else {
            syncChatComposerState();
          }
          return;
        }

        if (payload.type === 'chat:error') {
          if (payload.code === 'CHAT_DISABLED') {
            state.chat.statusMode = 'disabled';
            state.chat.statusText = payload.message || 'الدردشة معطلة حالياً من قبل الإدارة.';
            disconnectChatWs();
            syncChatComposerState();
          } else {
            showToast(payload.message || 'تعذر تنفيذ العملية في الدردشة');
          }
        }
      };

      ws.onerror = () => {
        if (state.chat.ws !== ws) return;
        state.chat.wsConnected = false;
      };

      ws.onclose = (ev) => {
        if (state.chat.ws !== ws) return;
        state.chat.ws = null;
        state.chat.wsConnected = false;
        if (state.chat.pingTimer) {
          clearInterval(state.chat.pingTimer);
          state.chat.pingTimer = null;
        }
        if (ev && ev.code === 4003) {
          state.chat.statusMode = 'banned';
          state.chat.statusText = ev.reason || 'تم حظرك من الدردشة بواسطة الإدارة.';
          syncChatComposerState();
          return;
        }
        if (state.chat.statusMode !== 'disabled' && state.chat.statusMode !== 'banned' && state.chat.statusMode !== 'login_required') {
          state.chat.statusMode = 'offline';
          state.chat.statusText = 'انقطع الاتصال بشبكة الدردشة — جاري إعادة المحاولة تلقائياً...';
          syncChatComposerState();
          scheduleChatReconnect();
        }
      };
    } catch (_e) {
      state.chat.statusMode = 'offline';
      state.chat.statusText = 'تعذر إنشاء الاتصال المباشر بالدردشة — سيتم الإرسال عبر الاتصال الاحتياطي.';
      syncChatComposerState();
      scheduleChatReconnect();
    }
  }

  async function bootstrapAndConnectChat({ silent = false } = {}) {
    if (!silent) {
      state.chat.statusMode = 'connecting';
      state.chat.statusText = '';
      updateChatConnBadge();
    }
    try {
      const res = await chatFetch('/api/chat/bootstrap', { timeoutMs: 8000 });
      if (!res.ok) {
        const errCode = String(res.data?.error || '');
        if (res.status === 503 || errCode === 'CHAT_DISABLED') {
          state.chat.statusMode = 'disabled';
          state.chat.statusText = res.data?.message || 'الدردشة المحلية معطلة حالياً من لوحة الإدارة.';
          state.chat.messages = [];
          state.chat.onlineUsers = [];
          disconnectChatWs();
          renderChatOnlineUsers();
          renderChatMessages({ forceScrollBottom: true });
          syncChatComposerState();
          return;
        }
        if (res.status === 401 || errCode === 'LOGIN_REQUIRED') {
          state.chat.statusMode = 'login_required';
          state.chat.statusText = res.data?.message || 'يرجى تسجيل الدخول للمشاركة في الدردشة (الضيوف غير مفعلين حالياً).';
          state.chat.messages = [];
          state.chat.onlineUsers = [];
          disconnectChatWs();
          renderChatOnlineUsers();
          renderChatMessages({ forceScrollBottom: true });
          syncChatComposerState();
          return;
        }
        if (res.status === 403 || errCode === 'CHAT_BANNED') {
          state.chat.me = res.data?.me || state.chat.me || { isBanned: true };
          state.chat.me.isBanned = true;
          state.chat.statusMode = 'banned';
          state.chat.statusText = res.data?.message || 'تم حظرك من الدردشة بواسطة الإدارة.';
          disconnectChatWs();
          renderChatOnlineUsers();
          renderChatMessages({ forceScrollBottom: true });
          syncChatComposerState();
          return;
        }
        throw new Error(res.data?.message || 'CHAT_BOOTSTRAP_FAILED');
      }

      const data = res.data || {};
      if (data.me) {
        state.chat.me = data.me;
        if (data.me.guestToken) saveChatGuestToken(data.me.guestToken);
      }
      state.chat.canModerate = Boolean(data.canModerate);
      if (data.settings) state.chat.settings = { ...state.chat.settings, ...data.settings };
      state.chat.onlineUsers = Array.isArray(data.onlineUsers) ? data.onlineUsers : [];
      state.chat.messages = Array.isArray(data.messages) ? data.messages.slice(-CHAT_MAX_MESSAGES_MEM) : [];
      state.chat.initialized = true;
      state.chat.statusMode = state.chat.wsConnected ? 'online' : 'connecting';
      state.chat.statusText = '';

      renderChatOnlineUsers();
      renderChatMessages({ forceScrollBottom: true });
      syncChatComposerState();
      connectChatWs();
    } catch (_e) {
      state.chat.statusMode = 'offline';
      state.chat.statusText = 'انقطع الاتصال بشبكة الدردشة المحلية — جاري إعادة المحاولة تلقائياً...';
      renderChatOnlineUsers();
      if (!state.chat.messages.length) renderChatMessages();
      syncChatComposerState();
      scheduleChatReconnect();
    }
  }

  async function sendChatMessage(rawBody) {
    const cleanBody = String(rawBody || '').trim();
    if (!cleanBody || state.chat.sending) return;
    if (state.chat.statusMode === 'disabled' || state.chat.statusMode === 'banned' || state.chat.statusMode === 'login_required') return;

    const input = $('prChatInput');
    state.chat.sending = true;
    syncChatComposerState();
    try {
      if (state.chat.ws && state.chat.ws.readyState === WebSocket.OPEN) {
        state.chat.ws.send(JSON.stringify({
          type: 'chat:send',
          roomType: 'public',
          roomId: 'public',
          body: cleanBody
        }));
        if (input) input.value = '';
      } else {
        const res = await chatFetch('/api/chat/messages', {
          method: 'POST',
          body: JSON.stringify({ roomType: 'public', roomId: 'public', body: cleanBody })
        });
        if (!res.ok) {
          if (res.status === 503 || res.data?.error === 'CHAT_DISABLED') {
            state.chat.statusMode = 'disabled';
            state.chat.statusText = res.data?.message || 'الدردشة المحلية معطلة حالياً من لوحة الإدارة.';
            disconnectChatWs();
          } else {
            showToast(res.data?.message || 'تعذر إرسال الرسالة');
          }
          return;
        }
        if (res.data?.message) {
          upsertPublicChatMessage(res.data.message, { allowUnread: false });
        }
        if (input) input.value = '';
      }
    } catch (_e) {
      state.chat.statusMode = 'offline';
      state.chat.statusText = 'انقطع الاتصال أثناء إرسال الرسالة — تحقق من الشبكة وحاول مجدداً.';
      showToast('تعذر إرسال الرسالة بسبب انقطاع الشبكة');
      scheduleChatReconnect();
    } finally {
      state.chat.sending = false;
      syncChatComposerState();
      if (input && !input.disabled) {
        try { input.focus(); } catch (_e) {}
      }
    }
  }

  async function saveChatNickname(rawNick) {
    const clean = String(rawNick || '').trim();
    if (clean.length < 2) {
      showToast('يرجى إدخال اسم مستعار من حرفين على الأقل');
      return;
    }
    try {
      const res = await chatFetch('/api/chat/profile', {
        method: 'POST',
        body: JSON.stringify({ nickname: clean })
      });
      if (!res.ok) {
        showToast(res.data?.message || 'تعذر تحديث الاسم المستعار');
        return;
      }
      if (res.data?.me) {
        state.chat.me = res.data.me;
        if (res.data.me.guestToken) saveChatGuestToken(res.data.me.guestToken);
      }
      $('prChatNickBar')?.classList.add('pr-hidden');
      $('prChatNickToggleBtn')?.setAttribute('aria-expanded', 'false');
      syncChatComposerState();
      showToast('تم حفظ الاسم المستعار بنجاح');
    } catch (_e) {
      showToast('تعذر حفظ الاسم بسبب انقطاع الاتصال');
    }
  }

  async function handleChatModerationClick(ev) {
    const msgBtn = ev.target.closest('[data-chat-mod-action]');
    if (msgBtn && state.chat.canModerate) {
      const action = msgBtn.dataset.chatModAction;
      const msgId = msgBtn.dataset.chatMsgId;
      if (!action || !msgId) return;
      try {
        const res = await chatFetch(`/api/chat/moderate/message/${encodeURIComponent(msgId)}`, {
          method: 'POST',
          body: JSON.stringify({ action })
        });
        if (!res.ok) {
          showToast(res.data?.message || 'تعذر تنفيذ إجراء الإشراف');
          return;
        }
        if (res.data?.message) upsertPublicChatMessage(res.data.message, { allowUnread: false });
        showToast(action === 'delete' ? 'تم حذف الرسالة' : action === 'hide' ? 'تم إخفاء الرسالة' : 'تم إظهار الرسالة');
      } catch (_e) {
        showToast('تعذر الاتصال بالخادم لتنفيذ الإشراف');
      }
      return;
    }

    const userBtn = ev.target.closest('[data-chat-mod-user]');
    if (userBtn && state.chat.canModerate) {
      const action = userBtn.dataset.chatModUser;
      const targetKey = userBtn.dataset.chatTargetKey;
      if (!action || !targetKey) return;
      try {
        const res = await chatFetch('/api/chat/moderate/user', {
          method: 'POST',
          body: JSON.stringify({
            targetKey,
            action,
            durationMinutes: action === 'mute' ? 15 : 0
          })
        });
        if (!res.ok) {
          showToast(res.data?.message || 'تعذر تطبيق الإجراء على المستخدم');
          return;
        }
        showToast(action === 'mute' ? 'تم كتم المستخدم لمدة 15 دقيقة' : 'تم حظر المستخدم من الدردشة');
      } catch (_e) {
        showToast('تعذر الاتصال بالخادم لتنفيذ الإشراف');
      }
    }
  }

  function openChatModal() {
    const modal = $('prChatModal');
    if (!modal) return;
    if (state.chat.isOpen) {
      setActiveBottomTab('chat');
      return;
    }
    state.chat.previousBottomTab = getActiveBottomTabForCurrentRoute();
    state.chat.isOpen = true;
    state.chat.unreadCount = 0;
    updateChatUnreadBadge();
    modal.classList.remove('pr-hidden');
    setActiveBottomTab('chat');
    pushOverlay('chat', () => closeChatModal(true));
    bootstrapAndConnectChat();
  }

  function closeChatModal(fromPopstate = false) {
    const modal = $('prChatModal');
    if (!modal) return;
    const wasOpen = state.chat.isOpen || !modal.classList.contains('pr-hidden');
    state.chat.isOpen = false;
    stopChatReconnect();
    modal.classList.add('pr-hidden');
    $('prChatNickBar')?.classList.add('pr-hidden');
    $('prChatNickToggleBtn')?.setAttribute('aria-expanded', 'false');
    if (wasOpen) {
      popOverlay('chat', fromPopstate);
      setActiveBottomTab(getActiveBottomTabForCurrentRoute());
    }
  }

  // =========================================================================
  // Event Delegation & History Handlers
  // =========================================================================
  function bindEvents() {
    $('prMenuBtn')?.addEventListener('click', () => setDrawerOpen(!$('prDrawer')?.classList.contains('is-open')));
    $('prDrawerCloseBtn')?.addEventListener('click', () => setDrawerOpen(false));
    $('prDrawerBackdrop')?.addEventListener('click', () => setDrawerOpen(false));

    $('prBrandLink')?.addEventListener('click', (ev) => {
      ev.preventDefault();
      goHome();
    });

    $('prTopLiveBtn')?.addEventListener('click', () => openLiveModal());
    $('prNotifBtn')?.addEventListener('click', () => setNotifModalOpen(true));
    $('prNotifCloseBtn')?.addEventListener('click', () => setNotifModalOpen(false));
    $('prNotifModal')?.addEventListener('click', (ev) => {
      if (ev.target === $('prNotifModal')) setNotifModalOpen(false);
    });
    $('prNotifReadAllBtn')?.addEventListener('click', async () => {
      await apiMutate('/api/notifications/read-all', 'POST', {}).catch(() => {});
      state.notifications.forEach((n) => { n.isRead = true; });
      updateNotifBadge(0);
      renderNotificationsList();
      showToast('تم تحديد جميع الإشعارات كمقروءة');
    });

    $('prNotifList')?.addEventListener('click', (ev) => {
      const btn = ev.target.closest('[data-notif-id]');
      if (!btn) return;
      const id = btn.dataset.notifId;
      const found = state.notifications.find((n) => String(n.id) === String(id));
      if (found && !found.isRead) {
        found.isRead = true;
        updateNotifBadge(Math.max(0, state.unreadCount - 1));
        apiMutate(`/api/notifications/${encodeURIComponent(id)}/read`, 'POST', {}).catch(() => {});
      }
      setNotifModalOpen(false);
      if (btn.dataset.notifLink) navigateSafeTarget(btn.dataset.notifLink);
      else if (btn.dataset.notifItem) openItemOrPlayer(btn.dataset.notifItem);
      else if (btn.dataset.notifSec) openBrowse({ sectionId: btn.dataset.notifSec, title: 'القسم' });
    });

    // Announcement Modal Events
    $('prAnnCloseBtn')?.addEventListener('click', () => closeAnnouncementModal(false, 'dismiss'));
    $('prAnnDismissBtn')?.addEventListener('click', () => closeAnnouncementModal(false, 'dismiss'));
    $('prAnnModal')?.addEventListener('click', (ev) => {
      if (ev.target === $('prAnnModal')) closeAnnouncementModal(false, 'dismiss');
    });
    $('prAnnCtaBtn')?.addEventListener('click', () => {
      const link = state.currentAnnouncement?.internalLink || '';
      closeAnnouncementModal(false, 'click');
      if (link) navigateSafeTarget(link);
    });

    $('prSearchBtn')?.addEventListener('click', () => setSearchBarOpen($('prQuickSearchBar')?.classList.contains('pr-hidden')));
    $('prQuickSearchCloseBtn')?.addEventListener('click', () => setSearchBarOpen(false));
    $('prQuickSearchForm')?.addEventListener('submit', (ev) => {
      ev.preventDefault();
      const q = String($('prQuickSearchInput')?.value || '').trim();
      setSearchBarOpen(false);
      openSearchView(q);
    });

    $('prSearchForm')?.addEventListener('submit', (ev) => {
      ev.preventDefault();
      clearTimeout(prSearchDebounceTimer);
      const q = String($('prSearchInput')?.value || '').trim();
      pushRouteHistory({ view: 'search', sectionId: null, itemId: null, filter: '', title: 'البحث', q }, { replace: true });
      runSearch(q);
    });

    $('prSearchInput')?.addEventListener('input', (ev) => {
      const q = String(ev.target.value || '').trim();
      clearTimeout(prSearchDebounceTimer);
      prSearchDebounceTimer = setTimeout(() => {
        pushRouteHistory({ view: 'search', sectionId: null, itemId: null, filter: '', title: 'البحث', q }, { replace: true });
        runSearch(q);
      }, 250);
    });

    $('prStoriesAllBtn')?.addEventListener('click', () => openSectionsDirectory());
    $('prSectionsAllBtn')?.addEventListener('click', () => openSectionsDirectory());
    $('prSectionsBackBtn')?.addEventListener('click', () => goHome());
    $('prSearchBackBtn')?.addEventListener('click', () => goHome());
    $('prMostViewedAllBtn')?.addEventListener('click', () => openBrowse({ filter: 'exclusive_series', title: '🔥 حصري المسلسلات' }));
    $('prExclusiveMoviesAllBtn')?.addEventListener('click', () => openBrowse({ filter: 'exclusive_movies', title: '🎬 حصري الأفلام' }));
    $('prQuickLiveAllBtn')?.addEventListener('click', () => openLiveModal());

    $('prBackBtn')?.addEventListener('click', () => {
      if (state.navDepth > 0) {
        try { history.back(); return; } catch (_e) {}
      }
      const pt = state.browseCtx.parentTarget;
      const ptItemId = pt && (pt.itemId || (pt.kind === 'item' ? pt.id : null));
      const ptSecId = pt && (pt.sectionId || (pt.kind === 'section' ? pt.id : null));
      if (ptItemId) openBrowse({ itemId: ptItemId, title: pt.title || 'رجوع' });
      else if (ptSecId) openBrowse({ sectionId: ptSecId, title: pt.title || 'القسم' });
      else goHome();
    });

    $('prBrowseMoreBtn')?.addEventListener('click', () => {
      if (!state.browseCtx.hasMore) return;
      openBrowse({
        sectionId: state.browseCtx.sectionId,
        itemId: state.browseCtx.itemId,
        filter: state.browseCtx.filter,
        title: state.browseCtx.title,
        page: state.browseCtx.page + 1,
        append: true
      });
    });

    $('prBottomNav')?.addEventListener('click', (ev) => {
      const btn = ev.target.closest('.pr-bnav-item');
      if (!btn) return;
      const nav = btn.dataset.nav;
      if (nav === 'home') goHome();
      else if (nav === 'sections') openSectionsDirectory();
      else if (nav === 'favorites') openBrowse({ filter: 'favorites', title: 'قائمتي المفضلة' });
      else if (nav === 'search') openSearchView('');
      else if (nav === 'live') openLiveModal();
      else if (nav === 'chat') openChatModal();
    });

    // Local Chat Modal Controls (Bottom-Nav Only — Never Interrupts Video/Live Player)
    $('prChatCloseBtn')?.addEventListener('click', () => closeChatModal(false));
    $('prChatModal')?.addEventListener('click', (ev) => {
      if (ev.target === $('prChatModal')) closeChatModal(false);
    });
    $('prChatNickToggleBtn')?.addEventListener('click', () => {
      const bar = $('prChatNickBar');
      if (!bar) return;
      const willOpen = bar.classList.contains('pr-hidden');
      bar.classList.toggle('pr-hidden', !willOpen);
      $('prChatNickToggleBtn')?.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
      if (willOpen) {
        const inp = $('prChatNickInput');
        if (inp) {
          if (state.chat.me?.nickname) inp.value = state.chat.me.nickname;
          setTimeout(() => { try { inp.focus(); inp.select(); } catch (_e) {} }, 40);
        }
      }
    });
    $('prChatNickBar')?.addEventListener('submit', (ev) => {
      ev.preventDefault();
      saveChatNickname($('prChatNickInput')?.value || '');
    });
    $('prChatInput')?.addEventListener('input', () => {
      const inp = $('prChatInput');
      const countEl = $('prChatCharCount');
      const maxLen = Math.max(50, Math.min(2000, Number(state.chat.settings?.maxMessageLength) || 600));
      if (inp && countEl) countEl.textContent = `${Array.from(inp.value || '').length}/${maxLen}`;
    });
    $('prChatEmojiBar')?.addEventListener('click', (ev) => {
      const btn = ev.target.closest('[data-emoji]');
      const inp = $('prChatInput');
      if (!btn || !inp || inp.disabled) return;
      const emoji = btn.dataset.emoji || '';
      if (!emoji) return;
      inp.value = `${inp.value}${emoji}`;
      inp.dispatchEvent(new Event('input'));
      try { inp.focus(); } catch (_e) {}
    });
    $('prChatForm')?.addEventListener('submit', (ev) => {
      ev.preventDefault();
      sendChatMessage($('prChatInput')?.value || '');
    });
    $('prChatFeed')?.addEventListener('click', (ev) => {
      handleChatModerationClick(ev);
    });
    window.addEventListener('offline', () => {
      if (!state.chat.isOpen) return;
      state.chat.wsConnected = false;
      if (state.chat.statusMode !== 'disabled' && state.chat.statusMode !== 'banned') {
        state.chat.statusMode = 'offline';
        state.chat.statusText = 'انقطع الاتصال بالشبكة المحلية — جاري انتظار عودة الاتصال دون إغلاق المشغّل.';
        syncChatComposerState();
      }
    });
    window.addEventListener('online', () => {
      if (!state.chat.isOpen) return;
      if (state.chat.statusMode === 'offline') {
        state.chat.reconnectAttempt = 0;
        bootstrapAndConnectChat({ silent: true });
      }
    });

    // Player Modal Controls & Multi-Quality Switcher (explicit user dismissal only)
    $('prPlayerCloseBtn')?.addEventListener('click', () => closePlayerModal(false, { userInitiated: true, reason: 'close-btn' }));
    $('prPlayerModal')?.addEventListener('click', (ev) => {
      if (ev.target === $('prPlayerModal')) closePlayerModal(false, { userInitiated: true, reason: 'backdrop' });
    });
    $('prFsBtn')?.addEventListener('click', () => toggleShellFullscreen($('prPlayerShell'), $('prPlayerFsExitBtn')));
    $('prPlayerFsExitBtn')?.addEventListener('click', exitAllFullscreen);
    $('prPrevEpBtn')?.addEventListener('click', () => {
      if (state.currentIndex > 0) openItemOrPlayer(state.currentPlaylist[state.currentIndex - 1].id);
    });
    $('prNextEpBtn')?.addEventListener('click', () => {
      if (state.currentIndex >= 0 && state.currentIndex < state.currentPlaylist.length - 1) {
        openItemOrPlayer(state.currentPlaylist[state.currentIndex + 1].id);
      }
    });
    $('prFavBtn')?.addEventListener('click', () => {
      if (state.currentItem) toggleFavorite(state.currentItem.id, $('prFavBtn'));
    });
    $('prQualityBar')?.addEventListener('click', (ev) => {
      const btn = ev.target.closest('[data-quality-url]');
      const vid = $('prActiveVideo');
      if (!btn || !vid || !btn.dataset.qualityUrl) return;
      const curT = vid.currentTime || 0;
      const wasPaused = vid.paused;
      const nextStreamUrl = btn.dataset.qualityUrl;
      const nextDownloadUrl = btn.dataset.downloadUrl || '';
      const nextMime = btn.dataset.mimeType || state.currentItem?.mimeType || '';
      const nextCodec = btn.dataset.videoCodec || state.currentItem?.videoCodec || '';
      const nextCompatNote = btn.dataset.compatNote || state.currentItem?.compatibilityNote || '';
      const canDl = state.currentItem?.downloadAllowed !== false && Boolean(nextDownloadUrl);

      if (typeof state.player.rebindCodecMonitor === 'function') {
        state.player.rebindCodecMonitor({
          item: state.currentItem,
          streamUrl: nextStreamUrl,
          downloadUrl: canDl ? nextDownloadUrl : '',
          downloadAllowed: state.currentItem?.downloadAllowed !== false,
          mimeType: nextMime,
          videoCodec: nextCodec,
          compatibilityNote: nextCompatNote
        });
      }
      const extBtn = $('prExternalBtn');
      if (extBtn) {
        extBtn.href = buildExternalPlayerUrls(nextStreamUrl, state.currentItem?.title || '', nextMime).intentUrl;
      }

      vid.src = nextStreamUrl;
      vid.addEventListener('loadedmetadata', () => {
        try { vid.currentTime = curT; } catch (_e) {}
        if (!wasPaused) vid.play().catch(() => {});
      }, { once: true });
      const dlBtn = $('prDownloadBtn');
      if (dlBtn) {
        dlBtn.href = canDl ? nextDownloadUrl : '#';
        dlBtn.classList.toggle('pr-hidden', !canDl);
      }
      $('prQualityBar').querySelectorAll('.pr-quality-chip').forEach((c) => c.classList.toggle('is-active', c === btn));
    });
    $('prCopyStreamBtn')?.addEventListener('click', async () => {
      const url = $('prCopyStreamBtn')?.dataset?.streamUrl || '';
      if (!url) return;
      try {
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          await navigator.clipboard.writeText(url);
        } else {
          const ta = document.createElement('textarea');
          ta.value = url;
          ta.style.position = 'fixed';
          ta.style.opacity = '0';
          document.body.appendChild(ta);
          ta.select();
          document.execCommand('copy');
          ta.remove();
        }
        showToast('تم نسخ رابط البث — يمكنك لصقه داخل VLC أو MX Player');
      } catch (_e) {
        showToast('تعذّر نسخ الرابط تلقائياً.');
      }
    });
    $('prCodecRetryBtn')?.addEventListener('click', () => {
      retryCurrentVideoPlayback();
    });
    $('prReportBtn')?.addEventListener('click', async () => {
      if (!state.currentItem) return;
      try {
        await apiMutate('/api/public/reports', 'POST', {
          itemId: state.currentItem.id,
          itemTitle: state.currentItem.title || '',
          reason: 'مشكلة في التشغيل',
          details: 'إبلاغ من الواجهة الثالثة (الطيف)'
        });
        showToast('تم إرسال البلاغ للإدارة بنجاح');
      } catch (_e) {
        showToast('تعذر إرسال البلاغ حالياً.');
      }
    });
    $('prEpisodeList')?.addEventListener('click', (ev) => {
      const btn = ev.target.closest('[data-play-ep]');
      if (btn) openItemOrPlayer(btn.dataset.playEp);
    });

    // Live Modal Controls
    $('prLiveCloseBtn')?.addEventListener('click', () => closeLiveModal(false));
    $('prLiveModal')?.addEventListener('click', (ev) => {
      if (ev.target === $('prLiveModal')) closeLiveModal(false);
    });
    $('prLiveFsBtn')?.addEventListener('click', () => toggleShellFullscreen($('prLivePlayerShell'), $('prLiveFsExitBtn')));
    $('prLiveFsExitBtn')?.addEventListener('click', exitAllFullscreen);
    $('prLiveList')?.addEventListener('click', (ev) => {
      const btn = ev.target.closest('[data-live-id]');
      if (!btn) return;
      playLiveChannelInModal({
        id: btn.dataset.liveId,
        streamUrl: btn.dataset.liveUrl,
        name: btn.dataset.liveName
      });
    });

    // Global Delegation
    document.addEventListener('click', (ev) => {
      const retryBrowse = ev.target.closest('[data-retry-browse]');
      if (retryBrowse) {
        openBrowse({
          sectionId: state.currentRoute.sectionId,
          itemId: state.currentRoute.itemId,
          filter: state.currentRoute.filter,
          title: state.currentRoute.title,
          fromHistory: true,
          forceRefresh: true
        });
        return;
      }

      if (ev.target.closest('[data-crumb-home]')) {
        goHome();
        return;
      }

      const clearLwBtn = ev.target.closest('[data-clear-last-watched]');
      if (clearLwBtn) {
        ev.stopPropagation();
        clearLastWatchedEpisode(clearLwBtn.dataset.markParentId || null, clearLwBtn.dataset.markSectionId || null);
        refreshCurrentBrowseMarkers();
        renderPlayerEpisodeList();
        showToast('تمت إزالة علامة آخر مشاهدة');
        return;
      }

      const markLwBtn = ev.target.closest('[data-mark-last-watched]');
      if (markLwBtn) {
        ev.stopPropagation();
        const epId = markLwBtn.dataset.markLastWatched;
        const epTitle = markLwBtn.dataset.markEpTitle || 'حلقة';
        const pId = markLwBtn.dataset.markParentId || null;
        const sId = markLwBtn.dataset.markSectionId || null;
        const existing = getLastWatchedForSeries(pId, sId);
        if (existing && String(existing.episodeId) === String(epId)) {
          clearLastWatchedEpisode(pId, sId);
          showToast('تمت إزالة علامة آخر مشاهدة');
        } else {
          const savedPos = state.progressMap.get(String(epId))?.positionSeconds || 0;
          const savedDur = state.progressMap.get(String(epId))?.durationSeconds || 0;
          setLastWatchedEpisode(pId, sId, { id: epId, title: epTitle }, savedPos, savedDur);
          showToast(`تم تعيين «${epTitle}» كآخر مشاهدة ✓`);
        }
        refreshCurrentBrowseMarkers();
        renderPlayerEpisodeList();
        return;
      }

      const promoSlide = ev.target.closest('[data-promo-url]');
      if (promoSlide) {
        if (promoSlide.dataset.promoUrl) navigateSafeTarget(promoSlide.dataset.promoUrl);
        return;
      }

      const storyBtn = ev.target.closest('[data-story-key]');
      if (storyBtn) {
        const key = storyBtn.dataset.storyKey;
        if (key === 'live') openLiveModal(state.liveChannels[0] || null);
        else if (storyBtn.dataset.sectionId) openBrowse({ sectionId: storyBtn.dataset.sectionId, title: storyBtn.dataset.sectionTitle });
        else openBrowse({ filter: 'most_viewed_titles', title: storyBtn.dataset.sectionTitle || '🔥 الأكثر مشاهدة' });
        return;
      }

      const heroWatch = ev.target.closest('[data-hero-watch]');
      if (heroWatch) {
        openItemOrPlayer(heroWatch.dataset.heroWatch, heroWatch.dataset.heroType || '');
        return;
      }

      const heroFav = ev.target.closest('[data-hero-fav]');
      if (heroFav) {
        toggleFavorite(heroFav.dataset.heroFav, heroFav);
        return;
      }

      const heroAction = ev.target.closest('[data-hero-action]');
      if (heroAction) {
        if (heroAction.dataset.heroAction === 'browse-sections') openSectionsDirectory();
        else if (heroAction.dataset.heroAction === 'open-favorites') openBrowse({ filter: 'favorites', title: 'قائمتي المفضلة' });
        return;
      }

      const quickLive = ev.target.closest('[data-quick-live-id]');
      if (quickLive) {
        openLiveModal({
          id: quickLive.dataset.quickLiveId,
          streamUrl: quickLive.dataset.quickLiveUrl,
          name: quickLive.dataset.quickLiveName
        });
        return;
      }

      if (ev.target.closest('[data-open-live-modal]')) {
        openLiveModal();
        return;
      }

      const secBtn = ev.target.closest('[data-open-section]');
      if (secBtn) {
        setDrawerOpen(false);
        openBrowse({ sectionId: secBtn.dataset.openSection, title: secBtn.dataset.sectionTitle || 'القسم' });
        return;
      }

      const itemBtn = ev.target.closest('[data-open-item]');
      if (itemBtn) {
        openItemOrPlayer(itemBtn.dataset.openItem, itemBtn.dataset.itemType || '', itemBtn.dataset.itemTitle || '');
        return;
      }

      const drawerAct = ev.target.closest('[data-drawer-action]');
      if (drawerAct) {
        const act = drawerAct.dataset.drawerAction;
        setDrawerOpen(false);
        if (act === 'home') goHome();
        else if (act === 'exclusive-series') openBrowse({ filter: 'exclusive_series', title: '🔥 حصري المسلسلات' });
        else if (act === 'exclusive-movies') openBrowse({ filter: 'exclusive_movies', title: '🎬 حصري الأفلام' });
        else if (act === 'most-viewed') openBrowse({ filter: 'most_viewed_titles', title: '🔥 الأكثر مشاهدة' });
        else if (act === 'favorites') openBrowse({ filter: 'favorites', title: 'قائمتي المفضلة' });
        else if (act === 'live') openLiveModal();
        else if (act === 'notifications') setNotifModalOpen(true);
      }
    });

    document.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape') {
        if (state.overlayStack.length) {
          const top = state.overlayStack[state.overlayStack.length - 1];
          if (top) top.closeFn(false, { userInitiated: true, reason: 'escape' });
        }
        setSearchBarOpen(false);
      }
    });

    let lastPopAt = 0;
    const handleHistoryNavigation = (ev) => {
      if (state.suppressNextPop) {
        state.suppressNextPop = false;
        return;
      }
      const isHashChange = Boolean(ev && ev.type === 'hashchange');
      if (ev && ev.type === 'popstate') {
        lastPopAt = Date.now();
      } else if (isHashChange && Date.now() - lastPopAt < 120) {
        // Avoid duplicate navigation + duplicate fetch when popstate already handled this hash change
        return;
      }

      if (state.overlayStack.length) {
        const top = state.overlayStack[state.overlayStack.length - 1];
        // Guard the active player against stray/delayed hashchange events on mobile browsers:
        // only close the player on genuine user Back navigation when the player overlay hash was actually popped.
        if (top && top.id === 'player') {
          const curHash = String(window.location.hash || '');
          if (isHashChange || curHash.includes('__ov=player')) {
            return;
          }
          if (state.navDepth > 0) state.navDepth -= 1;
          state.overlayStack.pop();
          try { top.closeFn(true, { userInitiated: true, reason: 'history-back' }); } catch (_e) {}
          return;
        }
        if (state.navDepth > 0) state.navDepth -= 1;
        state.overlayStack.pop();
        try { top.closeFn(true, { userInitiated: true, reason: 'history-back' }); } catch (_e) {}
        return;
      }

      if (isAnyMediaPlayerOpen()) {
        // Never re-route the underlying view while media player is open
        return;
      }

      if (state.navDepth > 0) state.navDepth -= 1;

      const st = ev && ev.state && ev.state.prNav ? ev.state : null;
      const route = (st && st.route) ? st.route : parseHash(window.location.hash);
      const savedY = (st && typeof st.scrollY === 'number') ? st.scrollY : (state.scrollByHash.get(buildHash(route)) || 0);

      if (route.view === 'home') goHome({ fromHistory: true, scrollY: savedY });
      else if (route.view === 'sections') openSectionsDirectory({ fromHistory: true, scrollY: savedY });
      else if (route.view === 'search') openSearchView(route.q, { fromHistory: true });
      else if (route.view === 'browse') openBrowse({ ...route, fromHistory: true, scrollY: savedY });
    };

    window.addEventListener('popstate', handleHistoryNavigation);
    window.addEventListener('hashchange', handleHistoryNavigation);
  }

  // =========================================================================
  // Bootstrap Real Data (Instant SWR Snapshot + Progressive Non-Blocking Paint)
  // =========================================================================
  function applySiteConfig(cfg) {
    if (!cfg || typeof cfg !== 'object') return;
    $('prTopLiveBtn')?.classList.toggle('pr-hidden', cfg.showLiveButton === false);
    if (cfg.siteName) {
      const parts = String(cfg.siteName).trim().split(/\s+/).filter(Boolean);
      if (parts.length >= 2 && $('prBrandLine1') && $('prBrandLine2')) {
        $('prBrandLine1').textContent = parts[0];
        $('prBrandLine2').textContent = parts.slice(1).join(' ');
      }
    }
    if (cfg.promoBanners) {
      state.promoBanners.enabled = cfg.promoBanners.enabled !== false;
      state.promoBanners.intervalSec = Number(cfg.promoBanners.intervalSec || 5);
      state.promoBanners.slides = Array.isArray(cfg.promoBanners.slides) ? cfg.promoBanners.slides : [];
    }
  }

  function rebuildHeroSlides(featuredRaw = []) {
    const featuredItems = (Array.isArray(featuredRaw) ? featuredRaw : []).filter(isSeriesOrMovieTitle);
    const seenHero = new Set();
    state.heroSlides = [];
    for (const it of [...featuredItems, ...state.exclusiveSeries, ...state.exclusiveMovies]) {
      const key = String(it.id);
      if (seenHero.has(key)) continue;
      seenHero.add(key);
      state.heroSlides.push(it);
      if (state.heroSlides.length >= 6) break;
    }
  }

  async function init() {
    bindEvents();

    const initialRoute = parseHash(window.location.hash);
    try {
      // Seed clean root history entry so Back from any sub-route returns safely to Home without closing WebView
      if (initialRoute.view !== 'home') {
        history.replaceState({ prNav: 1, kind: 'route', route: { view: 'home', sectionId: null, itemId: null, filter: '', title: '', q: '' }, depth: 0, scrollY: 0 }, '', '#/');
        history.pushState({ prNav: 1, kind: 'route', route: initialRoute, depth: 1, scrollY: 0 }, '', buildHash(initialRoute));
        state.navDepth = 1;
      } else {
        history.replaceState({ prNav: 1, kind: 'route', route: initialRoute, depth: 0, scrollY: 0 }, '', '#/');
      }
    } catch (_e) {}

    // 1) Instant SWR Paint from persistent localStorage snapshot (0ms sections, posters, hero & shelves on reload/reopen)
    const snap = loadHomeSnapshot();
    const snapCacheVersion = Number(snap?.cacheVersion || snap?.cfg?.cacheVersion || 0);
    if (snap && Array.isArray(snap.sections) && snap.sections.length) {
      state.cacheVersion = snapCacheVersion;
      applySiteConfig(snap.cfg);
      state.sections = snap.sections;
      state.exclusiveSeries = Array.isArray(snap.exclusiveSeries) ? snap.exclusiveSeries.filter(isSeriesTitle) : [];
      state.exclusiveMovies = Array.isArray(snap.exclusiveMovies) ? snap.exclusiveMovies.filter(isMovieTitle) : [];
      state.mostViewed = [...state.exclusiveSeries, ...state.exclusiveMovies];
      state.liveChannels = Array.isArray(snap.liveChannels) ? snap.liveChannels : [];
      state.homeShelves = Array.isArray(snap.shelves) ? snap.shelves : [];
      rebuildHeroSlides(snap.featuredItems || []);
      preloadSectionImages(state.sections);
      renderStoriesStrip();
      renderHeroCarousel();
      renderPromoBanners();
      renderMainSections();
      renderExclusiveSeries();
      renderExclusiveMovies();
      renderQuickLiveStrip();
      if (state.homeShelves.length) renderHomeShelvesFromData(state.homeShelves);
    }

    // 2) Gentle 2-wave bootstrap so mobile HTTP/1.1's 6-connection limit is never saturated
    // Wave 1 (Critical): site config, main sections, exclusive series & movies
    const cfgPromise = apiGet('/api/public/config', { timeoutMs: 7000 }).catch(() => ({}));
    const secPromise = apiGet('/api/library/sections', { useCache: false, timeoutMs: 7000 }).catch(() => ({ sections: [] }));
    const exSeriesPromise = apiGet('/api/library/browse?filter=exclusive_series&page=1&limit=10', { useCache: false, timeoutMs: 8500 }).catch(() => ({ items: [] }));
    const exMoviesPromise = apiGet('/api/library/browse?filter=exclusive_movies&page=1&limit=10', { useCache: false, timeoutMs: 8500 }).catch(() => ({ items: [] }));

    // Paint main sections & preload their posters IMMEDIATELY when /api/library/sections resolves
    const [cfg, secRes] = await Promise.all([cfgPromise, secPromise]);
    const liveCacheVersion = Number(cfg?.cacheVersion || secRes?.cacheVersion || 0);
    if (liveCacheVersion > 0 && liveCacheVersion !== state.cacheVersion) {
      routeCache.clear();
      clearBrowseSessionCache();
      state.cacheVersion = liveCacheVersion;
    }
    applySiteConfig(cfg);
    state.sections = Array.isArray(secRes?.sections) ? secRes.sections : [];
    preloadSectionImages(state.sections);
    renderStoriesStrip();
    renderMainSections();
    renderPromoBanners();
    if (!isAnyMediaPlayerOpen()) {
      if (initialRoute.view === 'sections') openSectionsDirectory({ fromHistory: true });
      else if (initialRoute.view === 'search') openSearchView(initialRoute.q, { fromHistory: true });
      else if (initialRoute.view === 'browse') openBrowse({ ...initialRoute, fromHistory: true });
    }

    // Wave 2 (Secondary feeds): start featured, live & batched shelves after sections have painted
    const featPromise = apiGet('/api/library/browse?filter=featured&page=1&limit=6', { useCache: false, timeoutMs: 8500 }).catch(() => ({ items: [] }));
    const livePromise = apiGet('/api/live', { useCache: false, timeoutMs: 7000 }).catch(() => ({ channels: [] }));
    const shelvesPromise = loadHomeShelves();

    // Paint Hero, Exclusive Series/Movies, and Live Strip as soon as content feeds arrive (diff-guarded)
    const [exSeriesRes, exMoviesRes, featRes, liveRes] = await Promise.all([
      exSeriesPromise,
      exMoviesPromise,
      featPromise,
      livePromise
    ]);

    state.exclusiveSeries = Array.isArray(exSeriesRes?.items) ? exSeriesRes.items.filter(isSeriesTitle) : [];
    state.exclusiveMovies = Array.isArray(exMoviesRes?.items) ? exMoviesRes.items.filter(isMovieTitle) : [];
    state.mostViewed = [...state.exclusiveSeries, ...state.exclusiveMovies];
    state.liveChannels = Array.isArray(liveRes?.channels) ? liveRes.channels : [];
    const featuredItems = (Array.isArray(featRes?.items) ? featRes.items : []).filter(isSeriesOrMovieTitle);
    rebuildHeroSlides(featuredItems);

    preloadImageUrls([
      ...state.heroSlides.slice(0, 1).map((it) => getItemPoster(it))
    ], { maxCount: 2 });

    renderHeroCarousel();
    renderExclusiveSeries();
    renderExclusiveMovies();
    renderQuickLiveStrip();

    // Wave 3 (User personalization): favorites, progress, notifications & shelves without blocking paint
    const [favRes, progRes, notifRes, freshShelves] = await Promise.all([
      apiGet('/api/favorites', { timeoutMs: 7000 }).catch(() => ({ items: [] })),
      apiGet('/api/playback/progress', { timeoutMs: 7000 }).catch(() => ({ items: [] })),
      apiGet('/api/notifications/bootstrap', { timeoutMs: 7000 }).catch(() => ({ notifications: [], unreadCount: 0, announcements: [] })),
      shelvesPromise
    ]);

    // Persist compact SWR snapshot to localStorage (including cacheVersion + fresh shelves) for 0ms next launch/reload
    saveHomeSnapshot({
      cfg,
      sections: state.sections,
      exclusiveSeries: state.exclusiveSeries,
      exclusiveMovies: state.exclusiveMovies,
      featuredItems,
      liveChannels: state.liveChannels,
      shelves: Array.isArray(freshShelves) ? freshShelves : state.homeShelves
    });

    const favItems = Array.isArray(favRes?.items) ? favRes.items : [];
    favItems.forEach((f) => state.favorites.add(String(f.id || f.itemId)));
    if (favItems.length) syncFavoriteButtonsInDom();

    const progItems = Array.isArray(progRes?.items) ? progRes.items : [];
    progItems.forEach((p) => state.progressMap.set(String(p.itemId || p.id), p));

    state.notifications = Array.isArray(notifRes?.notifications)
      ? notifRes.notifications
      : (Array.isArray(notifRes?.items) ? notifRes.items : []);
    updateNotifBadge(notifRes?.unreadCount || 0);

    if (Array.isArray(notifRes?.announcements) && notifRes.announcements.length > 0) {
      setTimeout(() => enqueueAnnouncements(notifRes.announcements), 700);
    }

    // Auto-refresh Home + Active Browse/Sections/Search views when server cacheVersion bumps
    // Strictly serialized (no overlapping refresh storms) and isolated from any active media player
    async function refreshHomeFeedsIfCacheBumped({ forceCheck = false } = {}) {
      if (document.hidden || state.cacheCheckInFlight) return;
      if (isAnyMediaPlayerOpen()) {
        state.player.pendingCatalogRefresh = true;
        return;
      }
      const now = Date.now();
      if (!forceCheck && now - state.lastCacheCheckAt < 15000) return;
      state.lastCacheCheckAt = now;
      state.cacheCheckInFlight = true;
      try {
        const freshCfg = await apiGet('/api/public/config', { useCache: false, timeoutMs: 6000 });
        if (isAnyMediaPlayerOpen()) {
          state.player.pendingCatalogRefresh = true;
          return;
        }
        const nextVer = Number(freshCfg?.cacheVersion || 0);
        if (nextVer > 0 && nextVer !== state.cacheVersion) {
          state.cacheVersion = nextVer;
          routeCache.clear();
          clearBrowseSessionCache();
          applySiteConfig(freshCfg);
          const [nextSec, nextExSeries, nextExMovies, nextFeat] = await Promise.all([
            apiGet('/api/library/sections', { useCache: false, timeoutMs: 7000 }).catch(() => null),
            apiGet('/api/library/browse?filter=exclusive_series&page=1&limit=10', { useCache: false, timeoutMs: 8500 }).catch(() => null),
            apiGet('/api/library/browse?filter=exclusive_movies&page=1&limit=10', { useCache: false, timeoutMs: 8500 }).catch(() => null),
            apiGet('/api/library/browse?filter=featured&page=1&limit=6', { useCache: false, timeoutMs: 8500 }).catch(() => null)
          ]);
          if (isAnyMediaPlayerOpen()) {
            state.player.pendingCatalogRefresh = true;
            return;
          }
          if (Array.isArray(nextSec?.sections)) {
            state.sections = nextSec.sections;
            preloadSectionImages(state.sections);
            renderStoriesStrip();
            renderMainSections();
            if (state.currentRoute.view === 'sections') renderSectionsDirectory();
          }
          if (Array.isArray(nextExSeries?.items)) {
            state.exclusiveSeries = nextExSeries.items.filter(isSeriesTitle);
            renderExclusiveSeries();
          }
          if (Array.isArray(nextExMovies?.items)) {
            state.exclusiveMovies = nextExMovies.items.filter(isMovieTitle);
            renderExclusiveMovies();
          }
          state.mostViewed = [...state.exclusiveSeries, ...state.exclusiveMovies];
          const nextFeatured = (Array.isArray(nextFeat?.items) ? nextFeat.items : []).filter(isSeriesOrMovieTitle);
          rebuildHeroSlides(nextFeatured);
          renderHeroCarousel();
          const updatedShelves = await loadHomeShelves().catch(() => state.homeShelves);
          saveHomeSnapshot({
            cfg: freshCfg,
            sections: state.sections,
            exclusiveSeries: state.exclusiveSeries,
            exclusiveMovies: state.exclusiveMovies,
            featuredItems: nextFeatured,
            liveChannels: state.liveChannels,
            shelves: Array.isArray(updatedShelves) ? updatedShelves : state.homeShelves
          });
          // Re-render currently open Browse or Search view in place ONLY when player is closed (backgroundRefresh protects overlays)
          if (isAnyMediaPlayerOpen()) {
            state.player.pendingCatalogRefresh = true;
            return;
          }
          if (state.currentRoute.view === 'browse') {
            openBrowse({
              ...state.currentRoute,
              page: 1,
              append: false,
              fromHistory: true,
              forceRefresh: true,
              backgroundRefresh: true,
              scrollY: window.scrollY || 0
            });
          } else if (state.currentRoute.view === 'search' && state.currentRoute.q) {
            runSearch(state.currentRoute.q);
          }
        }
      } catch (_e) {
      } finally {
        state.cacheCheckInFlight = false;
      }
    }

    state.flushDeferredCatalogRefresh = () => {
      if (!isAnyMediaPlayerOpen()) {
        refreshHomeFeedsIfCacheBumped({ forceCheck: true });
      }
    };

    let lastFocusRefreshAt = 0;
    const maybeRefreshOnResume = () => {
      if (document.hidden || isAnyMediaPlayerOpen()) return;
      const now = Date.now();
      if (now - lastFocusRefreshAt < 15000) return;
      lastFocusRefreshAt = now;
      refreshHomeFeedsIfCacheBumped();
    };

    document.addEventListener('visibilitychange', () => {
      if (isAnyMediaPlayerOpen()) return;
      if (!document.hidden) maybeRefreshOnResume();
    });

    window.addEventListener('pageshow', () => {
      if (isAnyMediaPlayerOpen()) return;
    });

    window.addEventListener('focus', () => {
      maybeRefreshOnResume();
    });

    state.cachePollTimer = setInterval(() => {
      if (document.hidden || isAnyMediaPlayerOpen()) return;
      refreshHomeFeedsIfCacheBumped();
    }, 60000);

    state.annPollTimer = setInterval(async () => {
      if (document.hidden || isAnyMediaPlayerOpen()) return;
      try {
        const activeRes = await apiGet('/api/announcements/active', { timeoutMs: 6000 });
        if (Array.isArray(activeRes?.announcements) && activeRes.announcements.length > 0) {
          enqueueAnnouncements(activeRes.announcements);
        }
      } catch (_e) {}
    }, 90000);
  }

  window.AlkamelPrismTheme = {
    id: THEME_ID,
    stage: 3,
    goHome,
    openBrowse,
    openLiveModal,
    openChatModal,
    closeChatModal,
    openItemOrPlayer,
    closeAnnouncementModal
  };

  init();
})();
