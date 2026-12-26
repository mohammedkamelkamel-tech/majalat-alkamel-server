(() => {
  'use strict';

  const SHELF_PREFERENCES = [
    {
      key: 'movies',
      matchTypes: ['movies', 'video'],
      matchKeywords: ['أفلام', 'افلام', 'فيلم', 'movie', 'cinema'],
      icon: '🎞️'
    },
    {
      key: 'series',
      matchTypes: ['series'],
      matchKeywords: ['مسلسلات', 'مسلسل', 'رمضان', 'series'],
      icon: '📺'
    },
    {
      key: 'turkish',
      matchTypes: ['series'],
      matchKeywords: ['تركي', 'تركية', 'turkish'],
      icon: '🎬'
    },
    {
      key: 'foreign',
      matchTypes: ['series', 'movies'],
      matchKeywords: ['أجنبي', 'اجنبي', 'أجنبية', 'اجنبية', 'foreign'],
      icon: '🌍'
    }
  ];

  const FALLBACK_POSTER_SVG =
    'data:image/svg+xml;charset=UTF-8,' +
    encodeURIComponent(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 260"><rect width="200" height="260" fill="#10211c"/><circle cx="100" cy="112" r="28" fill="#193a2c"/><polygon points="93,99 116,112 93,125" fill="#34e073"/></svg>'
    );

  const ROUTE_CACHE_TTL_MS = 20000;
  const routeCache = new Map();

  function getDeviceId() {
    try {
      let id = localStorage.getItem('alkamel_device_id');
      if (!id) {
        id = `sg_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 9)}`;
        localStorage.setItem('alkamel_device_id', id);
      }
      return id;
    } catch (_e) {
      return 'sg_guest';
    }
  }

  const DEVICE_ID = getDeviceId();

  const state = {
    sections: [],
    shortcuts: [null, null, null],
    browseCtx: { sectionId: null, itemId: null, filter: '', title: '', page: 1, hasMore: false, items: [], breadcrumbs: [], parentTarget: null },
    currentRoute: { view: 'home', sectionId: null, itemId: null, filter: '', title: '', q: '' },
    navDepth: 0,
    overlayStack: [],
    scrollByHash: new Map(),
    suppressNextPop: false,
    lastHandledHash: '',
    historyStack: [],
    currentPlaylist: [],
    currentIndex: -1,
    currentItem: null,
    favorites: new Set(),
    progressMap: new Map(),
    notifications: [],
    browseAbort: null,
    playerCleanup: null,
    liveCleanup: null,
    deferredInstallPrompt: null,
    appPromo: {
      showPromoCard: true,
      showHeroCta: true,
      showWideBanner: true,
      url: ''
    },
    promoBanners: {
      enabled: true,
      intervalSec: 5,
      lines: [
        '📱 التطبيق الرسمي لاستراحة الكامل | تجربة أسرع على جوالك ✨',
        '🎬 أفلام، مسلسلات، بث مباشر وبودكاست في مكان واحد 🔥',
        '⚡ مجاني 100% بدون استهلاك باقة الإنترنت',
        '🔄 تحديث يومي تلقائي لأحدث الأفلام والمسلسلات والأقسام'
      ],
      slides: [],
      slideItems: [],
      activeIndex: 0,
      lineIndex: 0,
      slideTimer: null,
      lineTimer: null,
      paused: false
    },
    wasaitiCleanup: null,
    wasaitiSuppressClickUntil: 0
  };

  if ('scrollRestoration' in history) {
    try { history.scrollRestoration = 'manual'; } catch (_e) {}
  }

  function buildSgHash(route) {
    const r = route || { view: 'home' };
    if (r.view === 'search') {
      return r.q ? `#/search?q=${encodeURIComponent(r.q)}` : '#/search';
    }
    if (r.view === 'browse') {
      if (r.itemId) return `#/item/${encodeURIComponent(r.itemId)}`;
      if (r.sectionId) return `#/section/${encodeURIComponent(r.sectionId)}`;
      if (r.filter) return `#/filter/${encodeURIComponent(r.filter)}`;
    }
    return '#/';
  }

  function parseSgHash(rawInput) {
    const full = String(rawInput !== undefined ? rawInput : (window.location.hash || ''));
    const base = full.split('__view=')[0].replace(/^#\/?/, '').trim();
    if (!base) return { view: 'home', sectionId: null, itemId: null, filter: '', title: '', q: '' };
    if (base.startsWith('search')) {
      const qIdx = base.indexOf('?');
      const params = qIdx >= 0 ? new URLSearchParams(base.slice(qIdx + 1)) : new URLSearchParams();
      return { view: 'search', sectionId: null, itemId: null, filter: '', title: 'البحث', q: (params.get('q') || '').trim() };
    }
    const secM = base.match(/^section\/(\d+)/i);
    if (secM) {
      const found = (state.sections || []).find((s) => String(s.id) === String(secM[1]));
      return { view: 'browse', sectionId: secM[1], itemId: null, filter: '', title: found ? getSectionTitle(found) : 'القسم', q: '' };
    }
    const itemM = base.match(/^item\/(\d+)/i);
    if (itemM) {
      return { view: 'browse', sectionId: null, itemId: itemM[1], filter: '', title: 'المحتوى', q: '' };
    }
    const filterM = base.match(/^filter\/([a-z0-9_]+)/i);
    if (filterM) {
      const f = filterM[1].toLowerCase();
      const map = {
        most_viewed_titles: 'الأكثر مشاهدة',
        most_viewed: 'الأكثر مشاهدة',
        favorites: 'المفضلة',
        featured: 'المحتوى المميز',
        exclusive: 'الحصريات'
      };
      return {
        view: 'browse',
        sectionId: null,
        itemId: null,
        filter: f === 'most_viewed' ? 'most_viewed_titles' : f,
        title: map[f] || 'تصفح',
        q: ''
      };
    }
    const lower = base.toLowerCase();
    if (['featured', 'exclusive', 'favorites', 'most_viewed', 'most_viewed_titles'].includes(lower)) {
      const map = {
        most_viewed_titles: 'الأكثر مشاهدة',
        most_viewed: 'الأكثر مشاهدة',
        favorites: 'المفضلة',
        featured: 'المحتوى المميز',
        exclusive: 'الحصريات'
      };
      return {
        view: 'browse',
        sectionId: null,
        itemId: null,
        filter: lower === 'most_viewed' ? 'most_viewed_titles' : lower,
        title: map[lower] || 'تصفح',
        q: ''
      };
    }
    return { view: 'home', sectionId: null, itemId: null, filter: '', title: '', q: '' };
  }

  function saveCurrentSgScroll() {
    const curHash = buildSgHash(state.currentRoute);
    const y = Math.max(0, Math.round(window.scrollY || window.pageYOffset || 0));
    state.scrollByHash.set(curHash, y);
    try {
      const curSt = history.state && history.state.sgNav ? history.state : null;
      if (curSt && curSt.kind === 'route') {
        history.replaceState({ ...curSt, scrollY: y }, '', window.location.hash || curHash);
      }
    } catch (_e) {}
  }

  function restoreSgScroll(targetY = 0) {
    const y = Math.max(0, Number(targetY || 0));
    requestAnimationFrame(() => {
      window.scrollTo({ top: y, behavior: 'auto' });
      if (y > 0) {
        setTimeout(() => {
          if (Math.abs((window.scrollY || 0) - y) > 24) {
            window.scrollTo({ top: y, behavior: 'auto' });
          }
        }, 80);
      }
    });
  }

  function closeAllSgOverlaysSilently() {
    while (state.overlayStack.length > 0) {
      const top = state.overlayStack.pop();
      try { top.closeFn(true); } catch (_e) {}
    }
  }

  function pushSgOverlay(overlayId, closeFn, { replaceSameType = false } = {}) {
    if (!overlayId || typeof closeFn !== 'function') return;
    const baseHash = buildSgHash(state.currentRoute);
    const overlayHash = `${baseHash}__view=${encodeURIComponent(overlayId)}`;
    const existingIdx = state.overlayStack.findIndex((o) => o.id === overlayId);
    if (existingIdx !== -1) {
      state.overlayStack[existingIdx].closeFn = closeFn;
      if (replaceSameType) {
        try {
          history.replaceState({
            sgNav: 1,
            kind: 'overlay',
            overlayId,
            baseHash,
            route: { ...state.currentRoute },
            depth: state.navDepth,
            scrollY: Math.max(0, Math.round(window.scrollY || 0))
          }, '', overlayHash);
          state.lastHandledHash = overlayHash;
        } catch (_e) {}
      }
      return;
    }

    const replacingDrawer = Boolean(
      history.state && history.state.sgNav && history.state.kind === 'overlay' && history.state.overlayId === 'drawer'
    );
    if (!replacingDrawer) saveCurrentSgScroll();

    state.overlayStack.push({ id: overlayId, closeFn });
    const nextDepth = replacingDrawer ? state.navDepth : (state.navDepth + 1);
    state.navDepth = nextDepth;
    const payload = {
      sgNav: 1,
      kind: 'overlay',
      overlayId,
      baseHash,
      route: { ...state.currentRoute },
      depth: nextDepth,
      scrollY: Math.max(0, Math.round(window.scrollY || 0))
    };
    try {
      if (replacingDrawer) history.replaceState(payload, '', overlayHash);
      else history.pushState(payload, '', overlayHash);
      state.lastHandledHash = overlayHash;
    } catch (_e) {}
  }

  let sgSuppressPopTimer = null;

  function popSgOverlay(overlayId, fromPopstate = false) {
    const idx = state.overlayStack.findIndex((o) => o.id === overlayId);
    if (idx !== -1) state.overlayStack.splice(idx, 1);
    if (!fromPopstate && state.navDepth > 0) {
      const cur = history.state;
      if (cur && cur.sgNav && cur.kind === 'overlay' && cur.overlayId === overlayId) {
        state.suppressNextPop = true;
        clearTimeout(sgSuppressPopTimer);
        sgSuppressPopTimer = setTimeout(() => { state.suppressNextPop = false; }, 180);
        try { history.back(); } catch (_e) { state.suppressNextPop = false; }
      }
    }
  }

  function commitSgRoute(nextRoute, { push = true, breadcrumbs = [] } = {}) {
    const hash = buildSgHash(nextRoute);
    const snapshot = { ...nextRoute };
    if (push) {
      const replacingOverlay = Boolean(history.state && history.state.sgNav && history.state.kind === 'overlay');
      if (state.overlayStack.length > 0) closeAllSgOverlaysSilently();
      if (!replacingOverlay) saveCurrentSgScroll();

      if (window.location.hash !== hash || replacingOverlay) {
        const nextDepth = replacingOverlay ? state.navDepth : (state.navDepth + 1);
        state.navDepth = nextDepth;
        const payload = {
          sgNav: 1,
          kind: 'route',
          route: snapshot,
          hash,
          breadcrumbs: Array.isArray(breadcrumbs) ? breadcrumbs.slice() : [],
          depth: nextDepth,
          scrollY: 0
        };
        try {
          if (replacingOverlay) history.replaceState(payload, '', hash);
          else history.pushState(payload, '', hash);
          state.lastHandledHash = hash;
        } catch (_e) {}
      }
    } else {
      const payload = {
        sgNav: 1,
        kind: 'route',
        route: snapshot,
        hash,
        breadcrumbs: Array.isArray(breadcrumbs) ? breadcrumbs.slice() : [],
        depth: state.navDepth,
        scrollY: Math.max(0, Math.round(window.scrollY || 0))
      };
      try {
        history.replaceState(payload, '', hash);
        state.lastHandledHash = hash;
      } catch (_e) {}
    }
    state.currentRoute = snapshot;
  }

  function esc(val) {
    return String(val ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function getSectionTitle(sec) {
    return String((sec && (sec.title || sec.name)) || '').trim();
  }

  const LAST_WATCHED_STORAGE_KEY = 'alkamel_last_watched_episodes_v1';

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
      localStorage.setItem(LAST_WATCHED_STORAGE_KEY, JSON.stringify(map || {}));
    } catch (_e) {}
  }

  function getSgSeriesKey(item) {
    if (item && item.parentItemId) return `item:${item.parentItemId}`;
    if (state.browseCtx && state.browseCtx.itemId) return `item:${state.browseCtx.itemId}`;
    if (item && item.sectionId) return `sec:${item.sectionId}`;
    if (state.browseCtx && state.browseCtx.sectionId) return `sec:${state.browseCtx.sectionId}`;
    return '';
  }

  function isSgItemLastWatched(item) {
    if (!item || !item.id || item.kind === 'section' || item.type === 'folder') return null;
    const key = getSgSeriesKey(item);
    if (!key) return null;
    const rec = loadLastWatchedMap()[key];
    return rec && String(rec.episodeId) === String(item.id) ? rec : null;
  }

  function recordSgLastWatched(item, positionSeconds = 0, durationSeconds = 0) {
    if (!item || !item.id || item.kind === 'section' || item.type === 'folder') return;
    const key = getSgSeriesKey(item);
    if (!key) return;
    const map = loadLastWatchedMap();
    const prev = map[key] && String(map[key].episodeId) === String(item.id) ? map[key] : null;
    map[key] = {
      episodeId: String(item.id),
      episodeTitle: String(item.title || item.name || 'حلقة'),
      seriesKey: key,
      positionSeconds: Math.max(0, Math.floor(Number(positionSeconds || (prev && prev.positionSeconds) || 0))),
      durationSeconds: Math.max(0, Math.floor(Number(durationSeconds || (prev && prev.durationSeconds) || 0))),
      updatedAt: Date.now()
    };
    saveLastWatchedMap(map);
  }

  function formatSgTimeMMSS(sec) {
    const s = Math.max(0, Math.floor(Number(sec || 0)));
    if (!s) return '';
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    const pad = (n) => String(n).padStart(2, '0');
    return h > 0 ? `${h}:${pad(m)}:${pad(r)}` : `${pad(m)}:${pad(r)}`;
  }

  function showToast(msg) {
    const el = document.getElementById('sgToast');
    if (!el) return;
    el.textContent = String(msg || '');
    el.classList.remove('sg-hidden');
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => el.classList.add('sg-hidden'), 2800);
  }

  function clearContainerMedia(container) {
    if (!container) return;
    const imgs = container.querySelectorAll('img');
    for (let i = 0; i < imgs.length; i += 1) {
      imgs[i].onload = null;
      imgs[i].onerror = null;
      imgs[i].removeAttribute('src');
    }
    container.textContent = '';
  }

  function bindFallbackImages(root) {
    if (!root) return;
    const imgs = root.querySelectorAll('img.sg-card-img, img.sg-wasaiti-tile');
    for (let i = 0; i < imgs.length; i += 1) {
      if (imgs[i].dataset.sgBound) continue;
      imgs[i].dataset.sgBound = '1';
      imgs[i].onerror = function onImgErr() {
        this.onerror = null;
        this.src = FALLBACK_POSTER_SVG;
      };
    }
  }

  function peekRouteCache(url) {
    const hit = routeCache.get(url);
    if (hit && Date.now() - hit.ts < ROUTE_CACHE_TTL_MS) {
      return hit.data;
    }
    return null;
  }

  async function apiGet(url, { signal, useCache = false } = {}) {
    if (useCache) {
      const hit = routeCache.get(url);
      if (hit && Date.now() - hit.ts < ROUTE_CACHE_TTL_MS) {
        return hit.data;
      }
    }
    const res = await fetch(url, {
      credentials: 'same-origin',
      cache: useCache ? 'default' : 'no-store',
      headers: { 'X-Alkamel-Device': DEVICE_ID },
      signal
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (useCache) {
      if (routeCache.size > 40) routeCache.delete(routeCache.keys().next().value);
      routeCache.set(url, { ts: Date.now(), data });
    }
    return data;
  }

  async function apiMutate(url, method = 'POST', payload = {}) {
    const res = await fetch(url, {
      method,
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'X-Requested-With': 'XMLHttpRequest',
        'X-Alkamel-Device': DEVICE_ID
      },
      body: method === 'DELETE' ? undefined : JSON.stringify(payload || {})
    });
    return res.json().catch(() => ({}));
  }

  function formatViews(v) {
    const n = Number(v || 0);
    if (n >= 1000) return `${(n / 1000).toFixed(1)}K`;
    return String(n);
  }

  function setActiveNav(navKey) {
    document.querySelectorAll('.sg-nav-item').forEach((btn) => {
      btn.classList.toggle('is-active', btn.dataset.nav === navKey);
    });
  }

  function showView(viewId, { restoreScrollY = null } = {}) {
    ['sgHomeView', 'sgBrowseView', 'sgSearchView'].forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.classList.toggle('sg-hidden', id !== viewId);
    });
    if (restoreScrollY !== null && restoreScrollY !== undefined) {
      restoreSgScroll(restoreScrollY);
    } else {
      window.scrollTo({ top: 0, behavior: 'auto' });
    }
  }

  function goHomeView({ push = true, restoreScrollY = null } = {}) {
    const homeRoute = { view: 'home', sectionId: null, itemId: null, filter: '', title: '', q: '' };
    state.historyStack = [];
    setActiveNav('home');
    if (push) commitSgRoute(homeRoute, { push: true });
    else state.currentRoute = homeRoute;
    showView('sgHomeView', { restoreScrollY: restoreScrollY !== null ? restoreScrollY : 0 });
  }

  function openSearchView({ q = '', push = true, restoreScrollY = null, focusInput = false } = {}) {
    const searchRoute = { view: 'search', sectionId: null, itemId: null, filter: '', title: 'البحث', q: String(q || '').trim() };
    setActiveNav('search');
    if (push) commitSgRoute(searchRoute, { push: true });
    else state.currentRoute = searchRoute;
    showView('sgSearchView', { restoreScrollY: restoreScrollY !== null ? restoreScrollY : 0 });
    const inp = document.getElementById('sgSearchInput');
    if (inp) {
      if (q && inp.value !== q) inp.value = q;
      if (focusInput) inp.focus();
    }
    if (q) runSearch(q);
  }

  function getRootSections(sections) {
    const list = Array.isArray(sections) ? sections : [];
    const roots = list.filter((s) => Number(s.depth || 0) === 0 && !s.parentId);
    return roots.length > 0 ? roots : list;
  }

  function sectionIconFor(sec) {
    const t = String((sec && (sec.sectionType || sec.type)) || '').toLowerCase();
    if (t === 'movies' || t === 'video') return '🎞️';
    if (t === 'series') return '📺';
    if (t === 'audio') return '🎵';
    if (t === 'apps') return '📦';
    if (t === 'gallery') return '🖼️';
    return '📂';
  }

  function matchSectionForShelf(pref, sections, usedIds) {
    const candidates = sections.filter((s) => s && !usedIds.has(s.id));
    for (const kw of pref.matchKeywords || []) {
      const kwLower = kw.toLowerCase();
      const found = candidates.find((s) => getSectionTitle(s).toLowerCase().includes(kwLower));
      if (found) return found;
    }
    for (const tp of pref.matchTypes || []) {
      const found = candidates.find((s) => String(s.sectionType || s.type || '').toLowerCase() === tp);
      if (found) return found;
    }
    return null;
  }

  function renderPosterCard(item, fallbackIcon) {
    const imgSrc = item.posterUrl || item.mobileImageUrl || item.imageUrl || item.thumbUrl || '';
    const title = item.title || item.name || 'محتوى';
    const isSection = item.kind === 'section';
    const kind = isSection ? 'section' : (item.type || 'item');
    const itemsCount = Number(item.itemsCount ?? item.childCount ?? 0);
    const metaRight = isSection
      ? (itemsCount > 0 ? `${itemsCount} عنصر` : 'قسم')
      : (item.mostViewedEntity === 'series_folder' || kind === 'folder'
        ? (item.badgeLabel || 'مسلسل')
        : (item.releaseYear || item.year || item.badgeLabel || (item.createdAt ? String(item.createdAt).slice(0, 4) : '')));
    const viewsText = formatViews(item.totalViews ?? item.views ?? 0);
    const lwRec = isSgItemLastWatched(item);
    const lwTime = lwRec && lwRec.positionSeconds > 5 ? ` • ${formatSgTimeMMSS(lwRec.positionSeconds)}` : '';
    return `
      <button type="button" class="sg-card ${lwRec ? 'is-last-watched' : ''}" data-item-id="${esc(item.id || '')}" data-section-id="${esc(item.sectionId || (isSection ? item.id : ''))}" data-item-kind="${esc(kind)}" data-title="${esc(title)}">
        ${imgSrc
          ? `<img src="${esc(imgSrc)}" alt="${esc(title)}" class="sg-card-img" loading="lazy" decoding="async" />`
          : `<div class="sg-card-art">${esc(fallbackIcon || (isSection || kind === 'folder' ? '📂' : '🎬'))}</div>`
        }
        <div class="sg-card-shade"></div>
        ${lwRec ? `<span class="sg-badge-last-watched">آخر مشاهدة ✓${esc(lwTime)}</span>` : (!isSection && item.isNew ? '<span class="sg-badge-new">NEW</span>' : '')}
        <div class="sg-card-info">
          <div class="sg-card-title">${esc(title)}</div>
          <div class="sg-card-meta">
            <span>👁 ${esc(viewsText)}</span>
            ${metaRight ? `<span>${esc(metaRight)}</span>` : ''}
          </div>
        </div>
      </button>
    `;
  }

  function renderWasaitiSectionCard(sec, isClone = false) {
    const title = getSectionTitle(sec) || 'قسم';
    const itemsCount = Number(sec.itemsCount ?? sec.childCount ?? 0);
    const subLabel = itemsCount > 0 ? `${itemsCount} عنصر` : (sec.sectionTypeLabel || 'قسم');
    const icon = sectionIconFor(sec);
    const rawCollage = Array.isArray(sec.collagePosters) ? sec.collagePosters.filter(Boolean) : [];
    const posters = rawCollage.length ? rawCollage.slice(0, 6) : (sec.posterUrl ? [sec.posterUrl] : []);

    let mediaHtml = '';
    if (posters.length >= 6) {
      mediaHtml = `<div class="sg-wasaiti-collage tiles-6">${posters.slice(0, 6).map((u) => `<img src="${esc(u)}" alt="" class="sg-wasaiti-tile" loading="lazy" decoding="async" />`).join('')}</div>`;
    } else if (posters.length >= 4) {
      mediaHtml = `<div class="sg-wasaiti-collage tiles-4">${posters.slice(0, 4).map((u) => `<img src="${esc(u)}" alt="" class="sg-wasaiti-tile" loading="lazy" decoding="async" />`).join('')}</div>`;
    } else if (posters.length >= 2) {
      mediaHtml = `<div class="sg-wasaiti-collage tiles-2">${posters.slice(0, 2).map((u) => `<img src="${esc(u)}" alt="" class="sg-wasaiti-tile" loading="lazy" decoding="async" />`).join('')}</div>`;
    } else if (posters.length === 1) {
      mediaHtml = `<div class="sg-wasaiti-collage tiles-1"><img src="${esc(posters[0])}" alt="${esc(title)}" class="sg-wasaiti-tile" loading="lazy" decoding="async" /></div>`;
    } else {
      mediaHtml = `<div class="sg-wasaiti-emblem"><span aria-hidden="true">${esc(icon)}</span><span class="sg-wasaiti-emblem-badge">استراحة الكامل</span></div>`;
    }

    return `
      <button type="button" class="sg-card sg-wasaiti-card" ${isClone ? 'aria-hidden="true" tabindex="-1"' : ''} data-item-id="${esc(sec.id || '')}" data-section-id="${esc(sec.id || '')}" data-item-kind="section" data-title="${esc(title)}">
        <div class="sg-wasaiti-media">
          ${mediaHtml}
          <div class="sg-wasaiti-media-shade"></div>
        </div>
        <div class="sg-wasaiti-footer">
          <div class="sg-wasaiti-title">${esc(title)}</div>
          <div class="sg-wasaiti-sub">${esc(subLabel)}</div>
        </div>
      </button>
    `;
  }

  function initWasaitiCarousel(viewport, track, roots) {
    if (state.wasaitiCleanup) {
      state.wasaitiCleanup();
      state.wasaitiCleanup = null;
    }
    const list = Array.isArray(roots) ? roots : [];
    if (!viewport || !track || !list.length) return;

    const CARD_GAP_PX = 12;
    let rafId = null;
    let lastTs = 0;
    let lastFocusCheck = 0;
    let paused = false;
    let resumeTimer = null;
    let offsetPx = 0;
    let loopWidth = 0;

    let isMouseDragging = false;
    let isTouchDragging = false;
    let touchAxis = ''; // 'x' | 'y' | ''
    let dragStartX = 0;
    let dragStartY = 0;
    let dragStartOffset = 0;
    let movedPx = 0;

    function buildLoopedTrack() {
      clearContainerMedia(track);
      const vpWidth = Math.max(viewport.clientWidth || window.innerWidth || 360, 320);
      const estCardW = window.innerWidth >= 680 ? 264 : 218;
      const estSingleSetW = list.length * (estCardW + CARD_GAP_PX);
      const setsPerCycle = Math.max(1, Math.ceil((vpWidth + estCardW * 1.5) / Math.max(1, estSingleSetW)));

      const cycleParts = [];
      for (let s = 0; s < setsPerCycle; s += 1) {
        const isDupSet = s > 0;
        for (let i = 0; i < list.length; i += 1) {
          cycleParts.push(renderWasaitiSectionCard(list[i], isDupSet));
        }
      }
      const firstCycleHtml = cycleParts.join('');
      const secondCycleHtml = [];
      for (let s = 0; s < setsPerCycle; s += 1) {
        for (let i = 0; i < list.length; i += 1) {
          secondCycleHtml.push(renderWasaitiSectionCard(list[i], true));
        }
      }
      track.innerHTML = firstCycleHtml + secondCycleHtml.join('');
      bindFallbackImages(track);

      const totalCards = track.children.length;
      const halfCount = Math.floor(totalCards / 2);
      if (halfCount > 0 && track.children[halfCount] && track.children[0]) {
        const measured = track.children[halfCount].offsetLeft - track.children[0].offsetLeft;
        loopWidth = measured > 20 ? measured : (track.scrollWidth / 2);
      } else {
        loopWidth = Math.max(estSingleSetW * setsPerCycle, track.scrollWidth / 2);
      }
    }

    function applyTransform() {
      if (loopWidth > 10) {
        offsetPx = ((offsetPx % loopWidth) + loopWidth) % loopWidth;
      } else {
        offsetPx = 0;
      }
      track.style.transform = `translate3d(${(-offsetPx).toFixed(2)}px, 0, 0)`;
    }

    function updateFocusedCard() {
      const cards = track.querySelectorAll('.sg-wasaiti-card');
      if (!cards.length) return;
      const vpRect = viewport.getBoundingClientRect();
      if (vpRect.width <= 0) return;
      const vpCenter = vpRect.left + vpRect.width / 2;
      let bestCard = null;
      let bestDist = Infinity;
      for (let i = 0; i < cards.length; i += 1) {
        const r = cards[i].getBoundingClientRect();
        if (r.right < vpRect.left - 40 || r.left > vpRect.right + 40) continue;
        const c = r.left + r.width / 2;
        const dist = Math.abs(c - vpCenter);
        if (dist < bestDist) {
          bestDist = dist;
          bestCard = cards[i];
        }
      }
      for (let i = 0; i < cards.length; i += 1) {
        cards[i].classList.toggle('is-focused', cards[i] === bestCard);
      }
    }

    function pauseNow() {
      paused = true;
      clearTimeout(resumeTimer);
    }

    function scheduleResume(delayMs = 1100) {
      clearTimeout(resumeTimer);
      resumeTimer = setTimeout(() => {
        paused = false;
        lastTs = 0;
      }, delayMs);
    }

    const onTouchStart = (e) => {
      if (!e.touches || !e.touches[0]) return;
      isTouchDragging = true;
      touchAxis = '';
      movedPx = 0;
      dragStartX = e.touches[0].clientX;
      dragStartY = e.touches[0].clientY;
      dragStartOffset = offsetPx;
      pauseNow();
    };

    const onTouchMove = (e) => {
      if (!isTouchDragging || !e.touches || !e.touches[0]) return;
      const dx = e.touches[0].clientX - dragStartX;
      const dy = e.touches[0].clientY - dragStartY;
      if (!touchAxis) {
        if (Math.abs(dx) < 6 && Math.abs(dy) < 6) return;
        touchAxis = Math.abs(dx) >= Math.abs(dy) ? 'x' : 'y';
      }
      if (touchAxis === 'x') {
        if (e.cancelable) e.preventDefault();
        movedPx = Math.max(movedPx, Math.abs(dx));
        offsetPx = dragStartOffset - dx;
        applyTransform();
        const now = performance.now();
        if (now - lastFocusCheck > 90) {
          lastFocusCheck = now;
          updateFocusedCard();
        }
      }
    };

    const onTouchEnd = () => {
      if (!isTouchDragging) return;
      isTouchDragging = false;
      touchAxis = '';
      if (movedPx > 8) {
        state.wasaitiSuppressClickUntil = Date.now() + 260;
      }
      updateFocusedCard();
      scheduleResume(1100);
    };

    const onMouseEnter = () => pauseNow();
    const onMouseLeave = () => {
      if (!isMouseDragging) scheduleResume(900);
    };
    const onMouseDown = (e) => {
      if (e.button !== 0) return;
      isMouseDragging = true;
      movedPx = 0;
      dragStartX = e.clientX;
      dragStartOffset = offsetPx;
      pauseNow();
    };
    const onMouseMove = (e) => {
      if (!isMouseDragging) return;
      const dx = e.clientX - dragStartX;
      movedPx = Math.max(movedPx, Math.abs(dx));
      offsetPx = dragStartOffset - dx;
      applyTransform();
      const now = performance.now();
      if (now - lastFocusCheck > 90) {
        lastFocusCheck = now;
        updateFocusedCard();
      }
    };
    const onMouseUp = () => {
      if (!isMouseDragging) return;
      isMouseDragging = false;
      if (movedPx > 8) {
        state.wasaitiSuppressClickUntil = Date.now() + 260;
      }
      updateFocusedCard();
      scheduleResume(1100);
    };

    let resizeTimer = null;
    const onResize = () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        const prevRatio = loopWidth > 0 ? (offsetPx / loopWidth) : 0;
        buildLoopedTrack();
        offsetPx = prevRatio * loopWidth;
        applyTransform();
        updateFocusedCard();
      }, 180);
    };

    buildLoopedTrack();
    // Start slightly offset so cards peek symmetrically on both edges
    offsetPx = Math.min(loopWidth * 0.15, 76);
    applyTransform();
    requestAnimationFrame(() => updateFocusedCard());

    viewport.addEventListener('touchstart', onTouchStart, { passive: true });
    viewport.addEventListener('touchmove', onTouchMove, { passive: false });
    viewport.addEventListener('touchend', onTouchEnd, { passive: true });
    viewport.addEventListener('touchcancel', onTouchEnd, { passive: true });
    viewport.addEventListener('mouseenter', onMouseEnter);
    viewport.addEventListener('mouseleave', onMouseLeave);
    viewport.addEventListener('mousedown', onMouseDown);
    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
    window.addEventListener('resize', onResize, { passive: true });

    const SPEED_PX_PER_SEC = 38;
    function step(ts) {
      rafId = requestAnimationFrame(step);
      const homeView = document.getElementById('sgHomeView');
      const homeHidden = !homeView || homeView.classList.contains('sg-hidden');
      if (paused || isMouseDragging || isTouchDragging || document.hidden || homeHidden || loopWidth <= 10) {
        lastTs = ts;
        return;
      }
      if (!lastTs) {
        lastTs = ts;
        return;
      }
      const dt = Math.min(0.05, Math.max(0, (ts - lastTs) / 1000));
      lastTs = ts;
      offsetPx += SPEED_PX_PER_SEC * dt;
      applyTransform();
      if (ts - lastFocusCheck > 110) {
        lastFocusCheck = ts;
        updateFocusedCard();
      }
    }
    rafId = requestAnimationFrame(step);

    state.wasaitiCleanup = () => {
      if (rafId) cancelAnimationFrame(rafId);
      clearTimeout(resumeTimer);
      clearTimeout(resizeTimer);
      viewport.removeEventListener('touchstart', onTouchStart);
      viewport.removeEventListener('touchmove', onTouchMove);
      viewport.removeEventListener('touchend', onTouchEnd);
      viewport.removeEventListener('touchcancel', onTouchEnd);
      viewport.removeEventListener('mouseenter', onMouseEnter);
      viewport.removeEventListener('mouseleave', onMouseLeave);
      viewport.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
      window.removeEventListener('resize', onResize);
    };
  }

  function renderMainSections() {
    const wrap = document.getElementById('sgMainSectionsWrap');
    const track = document.getElementById('sgMainSectionsGrid');
    const viewport = document.getElementById('sgWasaitiViewport');
    const countEl = document.getElementById('sgMainSectionsCount');
    if (!wrap || !track) return;

    if (state.wasaitiCleanup) {
      state.wasaitiCleanup();
      state.wasaitiCleanup = null;
    }

    const roots = getRootSections(state.sections);
    clearContainerMedia(track);
    if (!roots.length) {
      wrap.classList.add('sg-hidden');
      if (countEl) countEl.textContent = '';
      return;
    }

    if (countEl) countEl.textContent = `${roots.length} قسم`;
    wrap.classList.remove('sg-hidden');
    initWasaitiCarousel(viewport, track, roots);
  }

  function renderMostViewed(rawList) {
    const wrap = document.getElementById('sgMostViewedWrap');
    const grid = document.getElementById('sgMostViewedGrid');
    if (!wrap || !grid) return;
    // Series (series/season folders) or individual Movies only — never root/sub sections
    const filtered = (Array.isArray(rawList) ? rawList : [])
      .filter((c) => c && c.kind !== 'section' && (
        c.mostViewedEntity === 'series_folder'
        || c.mostViewedEntity === 'movie'
        || c.type === 'movie'
        || c.type === 'video'
        || c.type === 'folder'
      ))
      .sort((a, b) => Number(b.totalViews ?? b.views ?? 0) - Number(a.totalViews ?? a.views ?? 0))
      .slice(0, 16);

    if (!filtered.length) {
      wrap.classList.add('sg-hidden');
      clearContainerMedia(grid);
      return;
    }
    clearContainerMedia(grid);
    grid.innerHTML = filtered.map((c) => renderPosterCard(c, c.type === 'folder' ? '📺' : '🎬')).join('');
    bindFallbackImages(grid);
    wrap.classList.remove('sg-hidden');
  }

  async function buildHomeShelves() {
    const container = document.getElementById('sgShelvesContainer');
    if (!container) return;

    const allSections = Array.isArray(state.sections) ? state.sections : [];
    const rootSections = getRootSections(allSections);
    const usedIds = new Set();
    const orderedSections = [];

    for (const pref of SHELF_PREFERENCES) {
      const matched = matchSectionForShelf(pref, rootSections, usedIds) || matchSectionForShelf(pref, allSections, usedIds);
      if (matched) {
        usedIds.add(matched.id);
        orderedSections.push({ section: matched, icon: pref.icon || sectionIconFor(matched) });
      }
    }

    for (const sec of rootSections) {
      if (!usedIds.has(sec.id) && orderedSections.length < 12) {
        usedIds.add(sec.id);
        orderedSections.push({ section: sec, icon: sectionIconFor(sec) });
      }
    }

    if (!orderedSections.length) {
      clearContainerMedia(container);
      container.innerHTML = '<div class="sg-empty-state">لا توجد أقسام مضافة في السيرفر حالياً. يمكنك إضافة الأقسام أو استعادة نسخة احتياطية من لوحة الإدارة.</div>';
      return;
    }

    const idsParam = orderedSections.map((o) => o.section.id).join(',');
    let resolved = [];
    try {
      const batchRes = await apiGet(`/api/library/shelves?ids=${encodeURIComponent(idsParam)}&limit=10`, { useCache: true });
      const shelvesMap = (batchRes && batchRes.shelves && typeof batchRes.shelves === 'object') ? batchRes.shelves : null;
      if (shelvesMap) {
        resolved = orderedSections.map(({ section, icon }) => ({
          title: `الأحدث — ${getSectionTitle(section)}`,
          section,
          icon,
          cards: Array.isArray(shelvesMap[String(section.id)]) ? shelvesMap[String(section.id)] : []
        }));
      }
    } catch (_e) {
      resolved = [];
    }

    if (!resolved.length) {
      resolved = await Promise.all(orderedSections.map(async ({ section, icon }) => {
        try {
          const res = await apiGet(`/api/library/browse?sectionId=${encodeURIComponent(section.id)}&sort=newest&page=1&limit=10`, { useCache: true });
          const items = Array.isArray(res.items) ? res.items : [];
          return {
            title: `الأحدث — ${getSectionTitle(section)}`,
            section,
            icon,
            cards: items
          };
        } catch (_e) {
          return { title: `الأحدث — ${getSectionTitle(section)}`, section, icon, cards: [] };
        }
      }));
    }

    // Strictly hide any shelf with zero real items (never show fake preview cards)
    const nonEmpty = resolved.filter((s) => s.cards.length > 0);
    clearContainerMedia(container);
    if (!nonEmpty.length) return;

    container.innerHTML = nonEmpty.map((shelf, idx) => {
      const secTitle = getSectionTitle(shelf.section);
      return `
        <section class="sg-shelf" data-shelf-idx="${idx}">
          <div class="sg-shelf-head">
            <h2 class="sg-shelf-title">${esc(shelf.title)}</h2>
            <button type="button" class="sg-shelf-more" data-open-section="${esc(shelf.section.id)}" data-open-title="${esc(secTitle)}" aria-label="عرض المزيد في ${esc(secTitle)}">‹</button>
          </div>
          <div class="sg-row-scroll">
            ${shelf.cards.map((it) => renderPosterCard(it, shelf.icon)).join('')}
          </div>
        </section>
      `;
    }).join('');
    bindFallbackImages(container);
  }

  function updateBottomShortcuts() {
    const allSections = Array.isArray(state.sections) ? state.sections : [];
    const rootSections = getRootSections(allSections);
    const used = new Set();
    const targets = [
      matchSectionForShelf(SHELF_PREFERENCES[0], rootSections, used) || matchSectionForShelf(SHELF_PREFERENCES[0], allSections, used),
      matchSectionForShelf(SHELF_PREFERENCES[1], rootSections, used) || matchSectionForShelf(SHELF_PREFERENCES[1], allSections, used),
      matchSectionForShelf(SHELF_PREFERENCES[2], rootSections, used) || matchSectionForShelf(SHELF_PREFERENCES[2], allSections, used)
    ];
    targets.forEach((s) => { if (s) used.add(s.id); });
    const fallbackPool = rootSections.filter((s) => !used.has(s.id)).concat(allSections.filter((s) => !used.has(s.id)));
    for (let i = 0; i < 3; i += 1) {
      if (!targets[i]) {
        while (fallbackPool.length) {
          const cand = fallbackPool.shift();
          if (cand && !used.has(cand.id)) {
            targets[i] = cand;
            used.add(cand.id);
            break;
          }
        }
      }
      state.shortcuts[i] = targets[i] || null;
      const btn = document.getElementById(`sgNavShort${i}`);
      const lbl = document.getElementById(`sgNavShortLabel${i}`);
      if (targets[i]) {
        if (lbl) lbl.textContent = getSectionTitle(targets[i]);
        if (btn) btn.classList.remove('sg-hidden');
      } else if (btn) {
        btn.classList.add('sg-hidden');
      }
    }
  }

  function renderDrawerSections() {
    const nav = document.getElementById('sgDrawerNav');
    if (!nav) return;
    const items = [
      `<button type="button" class="sg-drawer-link" data-drawer-action="home"><span>🏠 الرئيسية</span><span>‹</span></button>`,
      `<button type="button" class="sg-drawer-link" data-drawer-action="live"><span>📡 البث المباشر TV</span><span>LIVE</span></button>`,
      `<button type="button" class="sg-drawer-link" data-drawer-action="favorites"><span>♥ المفضلة</span><span>${state.favorites.size}</span></button>`,
      `<button type="button" class="sg-drawer-link" data-drawer-action="most_viewed"><span>🔥 الأكثر مشاهدة</span><span>‹</span></button>`,
      `<button type="button" class="sg-drawer-link" data-drawer-action="search"><span>🔍 البحث</span><span>‹</span></button>`
    ];
    (state.sections || []).forEach((s) => {
      const title = getSectionTitle(s);
      items.push(`<button type="button" class="sg-drawer-link" data-drawer-section="${esc(s.id)}" data-drawer-title="${esc(title)}"><span>📂 ${esc(title)}</span><span>${Number(s.itemsCount || s.childCount || 0)}</span></button>`);
    });
    nav.innerHTML = items.join('');
  }

  function setDrawerOpen(open, fromPopstate = false) {
    const drawer = document.getElementById('sgDrawer');
    const backdrop = document.getElementById('sgDrawerBackdrop');
    if (!drawer || !backdrop) return;
    const wasOpen = drawer.classList.contains('is-open');
    drawer.classList.toggle('is-open', open);
    drawer.setAttribute('aria-hidden', open ? 'false' : 'true');
    backdrop.classList.toggle('sg-hidden', !open);
    if (open && !wasOpen) {
      pushSgOverlay('drawer', () => setDrawerOpen(false, true));
    } else if (!open && wasOpen) {
      popSgOverlay('drawer', fromPopstate);
    }
  }

  function renderSgBreadcrumbs(crumbs) {
    const nav = document.getElementById('sgBreadcrumbs');
    if (!nav) return;
    const list = Array.isArray(crumbs) ? crumbs : [];
    if (list.length <= 1) {
      nav.classList.add('sg-hidden');
      nav.textContent = '';
      return;
    }
    nav.innerHTML = list.map((c, idx) => {
      const isLast = idx === list.length - 1;
      const label = idx === 0 && c.kind === 'root' ? 'الرئيسية' : (c.title || 'القسم');
      const sep = idx > 0 ? '<span class="sg-crumb-sep" aria-hidden="true">‹</span>' : '';
      if (isLast) {
        return `${sep}<span class="sg-crumb-current">${esc(label)}</span>`;
      }
      return `${sep}<button type="button" class="sg-crumb-btn" data-crumb-kind="${esc(c.kind || '')}" data-crumb-id="${esc(c.id || '')}" data-crumb-title="${esc(label)}">${esc(label)}</button>`;
    }).join('');
    nav.classList.remove('sg-hidden');
  }

  async function openSectionOrFolder({ sectionId = null, itemId = null, filter = '', title = '', page = 1, append = false, push = true, restoreScrollY = null }) {
    if (state.browseAbort) {
      try { state.browseAbort.abort(); } catch (_e) {}
    }
    state.browseAbort = new AbortController();
    const grid = document.getElementById('sgBrowseGrid');
    const routeObj = { view: 'browse', sectionId: sectionId || null, itemId: itemId || null, filter: filter || '', title: title || '', q: '' };

    let qs = `page=${page}&limit=24`;
    if (filter) qs += `&filter=${encodeURIComponent(filter)}`;
    else if (itemId) qs += `&itemId=${encodeURIComponent(itemId)}`;
    else if (sectionId) qs += `&sectionId=${encodeURIComponent(sectionId)}`;
    const reqUrl = `/api/library/browse?${qs}`;
    const hasSyncCache = !append && page === 1 && Boolean(peekRouteCache(reqUrl));

    if (!append) {
      if (push) commitSgRoute(routeObj, { push: true });
      else state.currentRoute = routeObj;

      state.browseCtx = { sectionId, itemId, filter, title, page: 1, hasMore: false, items: [], breadcrumbs: [], parentTarget: null };
      document.getElementById('sgBrowseTitle').textContent = title || 'تصفح القسم';
      document.getElementById('sgBrowseCount').textContent = '';
      if (!hasSyncCache) {
        renderSgBreadcrumbs([]);
        clearContainerMedia(grid);
        grid.innerHTML = '<div class="sg-empty-state">جاري التحميل...</div>';
      }
      showView('sgBrowseView', { restoreScrollY: restoreScrollY !== null ? restoreScrollY : 0 });
      if (sectionId && !itemId && !filter) {
        apiMutate(`/api/library/section/${encodeURIComponent(sectionId)}/view`, 'POST', {}).catch(() => {});
      }
    }

    try {
      const res = await apiGet(reqUrl, {
        signal: state.browseAbort.signal,
        useCache: page === 1
      });
      const list = Array.isArray(res.items) ? res.items : [];
      state.browseCtx.page = page;
      state.browseCtx.hasMore = Boolean(res.pagination && res.pagination.hasMore);
      state.browseCtx.items = append ? state.browseCtx.items.concat(list) : list;
      state.browseCtx.parentTarget = res.parentTarget || null;
      if (Array.isArray(res.breadcrumbs) && res.breadcrumbs.length) {
        state.browseCtx.breadcrumbs = res.breadcrumbs;
        const lastCrumb = res.breadcrumbs[res.breadcrumbs.length - 1];
        if (!title && lastCrumb && lastCrumb.title) {
          document.getElementById('sgBrowseTitle').textContent = lastCrumb.title;
        }
        renderSgBreadcrumbs(res.breadcrumbs);
      }

      const total = Number(res.pagination?.total ?? state.browseCtx.items.length);
      document.getElementById('sgBrowseCount').textContent = `(${total})`;

      if (append && list.length > 0) {
        // Incremental DOM append (avoids destroying & redrawing already-loaded cards/images)
        const tmp = document.createElement('div');
        tmp.innerHTML = list.map((it) => renderPosterCard(it, it.type === 'folder' || it.kind === 'section' ? '📁' : '🎬')).join('');
        bindFallbackImages(tmp);
        const frag = document.createDocumentFragment();
        while (tmp.firstChild) frag.appendChild(tmp.firstChild);
        grid.appendChild(frag);
      } else if (!append) {
        clearContainerMedia(grid);
        if (state.browseCtx.items.length === 0) {
          grid.innerHTML = '<div class="sg-empty-state">لا توجد عناصر في هذا القسم حالياً</div>';
        } else {
          grid.innerHTML = state.browseCtx.items.map((it) => renderPosterCard(it, it.type === 'folder' || it.kind === 'section' ? '📁' : '🎬')).join('');
          bindFallbackImages(grid);
        }
      }
      document.getElementById('sgBrowseMoreWrap').classList.toggle('sg-hidden', !state.browseCtx.hasMore);
      if (!append && restoreScrollY !== null && restoreScrollY !== undefined) {
        restoreSgScroll(restoreScrollY);
      }
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      if (!append) {
        clearContainerMedia(grid);
        grid.innerHTML = '<div class="sg-empty-state">تعذر تحميل محتوى هذا القسم حالياً.</div>';
      }
    }
  }

  function toggleShellFullscreen(shellEl, videoEl, exitBtn) {
    if (!shellEl) return;
    const isPseudo = shellEl.classList.contains('is-pseudo-fullscreen');
    const isNativeFs = Boolean(document.fullscreenElement || document.webkitFullscreenElement);

    if (isPseudo) {
      shellEl.classList.remove('is-pseudo-fullscreen');
      document.documentElement.classList.remove('sg-has-pseudo-fs');
      if (exitBtn) exitBtn.classList.add('sg-hidden');
      return;
    }
    if (isNativeFs) {
      const exitFn = document.exitFullscreen || document.webkitExitFullscreen;
      if (exitFn) exitFn.call(document).catch(() => {});
      return;
    }

    const enterPseudo = () => {
      shellEl.classList.add('is-pseudo-fullscreen');
      document.documentElement.classList.add('sg-has-pseudo-fs');
      if (exitBtn) exitBtn.classList.remove('sg-hidden');
    };

    if (typeof shellEl.requestFullscreen === 'function') {
      shellEl.requestFullscreen().catch(() => {
        if (videoEl && typeof videoEl.webkitEnterFullscreen === 'function') {
          try { videoEl.webkitEnterFullscreen(); return; } catch (_e) {}
        }
        enterPseudo();
      });
    } else if (videoEl && typeof videoEl.webkitEnterFullscreen === 'function') {
      try { videoEl.webkitEnterFullscreen(); } catch (_e) { enterPseudo(); }
    } else {
      enterPseudo();
    }
  }

  function exitAllFullscreen() {
    if (document.fullscreenElement && typeof document.exitFullscreen === 'function') {
      document.exitFullscreen().catch(() => {});
    }
    document.querySelectorAll('.sg-player-shell.is-pseudo-fullscreen').forEach((el) => el.classList.remove('is-pseudo-fullscreen'));
    document.querySelectorAll('.sg-fs-exit-btn').forEach((el) => el.classList.add('sg-hidden'));
    document.documentElement.classList.remove('sg-has-pseudo-fs');
  }

  function savePlaybackProgress(itemId, positionSeconds, durationSeconds) {
    if (!itemId || !Number.isFinite(positionSeconds) || positionSeconds < 3) return;
    state.progressMap.set(String(itemId), { positionSeconds, durationSeconds: Number(durationSeconds || 0) });
    apiMutate('/api/playback/progress', 'POST', {
      itemId: Number(itemId),
      positionSeconds: Math.floor(positionSeconds),
      durationSeconds: Math.floor(durationSeconds || 0)
    }).catch(() => {});
  }

  async function openItemPlayer(itemId, playlist = []) {
    try {
      const res = await apiGet(`/api/library/item/${encodeURIComponent(itemId)}`);
      const item = res.item;
      if (!item) return;

      if (item.type === 'folder' || item.kind === 'section') {
        state.historyStack.push({ ...state.browseCtx });
        await openSectionOrFolder({ itemId: item.id, title: item.title || item.name });
        return;
      }

      if (state.playerCleanup) {
        state.playerCleanup();
        state.playerCleanup = null;
      }

      state.currentItem = item;
      const playableList = Array.isArray(playlist) && playlist.length
        ? playlist.filter((p) => p.type !== 'folder' && p.kind !== 'section')
        : [item];
      state.currentPlaylist = playableList;
      state.currentIndex = playableList.findIndex((p) => String(p.id) === String(item.id));

      document.getElementById('sgPlayerTitle').textContent = item.title || 'عرض المحتوى';
      const metaParts = [];
      if (item.releaseYear) metaParts.push(item.releaseYear);
      if (item.fileSizeFormatted) metaParts.push(item.fileSizeFormatted);
      metaParts.push(`${formatViews(item.views || 0)} مشاهدة`);
      document.getElementById('sgPlayerMeta').textContent = metaParts.join(' • ');

      const stage = document.getElementById('sgPlayerStage');
      const dlBtn = document.getElementById('sgDownloadBtn');
      const dlPausedBadge = document.getElementById('sgDownloadPausedBadge');
      const fsBtn = document.getElementById('sgFsBtn');
      const videos = Array.isArray(item.movieAssets?.videos) ? item.movieAssets.videos : [];
      const subtitles = Array.isArray(item.movieAssets?.subtitles) ? item.movieAssets.subtitles : [];
      const streamUrl = (videos[0] && videos[0].streamUrl) || item.streamUrl || item.mediaUrl || '';
      const downloadAllowed = item.downloadAllowed !== false;
      const downloadUrl = downloadAllowed
        ? ((videos[0] && videos[0].downloadUrl) || item.downloadUrl || '')
        : '';

      if (dlBtn) {
        dlBtn.href = downloadUrl || '#';
        dlBtn.classList.toggle('sg-hidden', !downloadAllowed || !downloadUrl);
      }
      if (dlPausedBadge) {
        const hasDownloadableMedia = Boolean(streamUrl || item.mediaUrl || Number(item.fileSize || 0) > 0 || videos.length > 0);
        const showPaused = !downloadAllowed && hasDownloadableMedia;
        dlPausedBadge.classList.toggle('sg-hidden', !showPaused);
        dlPausedBadge.textContent = showPaused
          ? `⏸ ${item.downloadBadgeText || item.downloadBlockedReason || 'التحميل متوقف مؤقتاً للمشاهدة فقط'}`
          : '';
      }

      const isVideo = item.type === 'video' || item.type === 'movie' || videos.length > 0 || /\.(mp4|mkv|webm|m3u8)$/i.test(streamUrl);
      if (fsBtn) fsBtn.classList.toggle('sg-hidden', !isVideo);

      if (isVideo && streamUrl) {
        const tracksHtml = subtitles.map((sub, i) => (
          `<track kind="subtitles" srclang="ar" label="${esc(sub.label || `ترجمة ${i + 1}`)}" src="${esc(sub.vttUrl)}" ${i === 0 ? 'default' : ''} />`
        )).join('');
        const dlGuardAttrs = downloadAllowed ? '' : ' controlsList="nodownload noplaybackrate" disableRemotePlayback';
        stage.innerHTML = `<video id="sgActiveVideo" controls playsinline preload="metadata"${dlGuardAttrs} src="${esc(streamUrl)}">${tracksHtml}</video>`;

        const vid = document.getElementById('sgActiveVideo');
        const blockContextMenu = (ev) => {
          ev.preventDefault();
          return false;
        };
        if (!downloadAllowed && vid) {
          vid.setAttribute('controlsList', 'nodownload noplaybackrate');
          vid.dataset.downloadBlocked = '1';
          vid.addEventListener('contextmenu', blockContextMenu);
          vid.addEventListener('dragstart', blockContextMenu);
        }
        let lastSavedAt = 0;
        const savedProg = state.progressMap.get(String(item.id)) || item.resumeProgress;
        const onLoadedMeta = () => {
          if (savedProg && Number(savedProg.positionSeconds) > 5 && Number(vid.duration || 0) > Number(savedProg.positionSeconds) + 10) {
            try { vid.currentTime = Number(savedProg.positionSeconds); } catch (_e) {}
          }
        };
        const onTimeUpdate = () => {
          const now = Date.now();
          if (now - lastSavedAt >= 8000 && vid.currentTime > 4) {
            lastSavedAt = now;
            savePlaybackProgress(item.id, vid.currentTime, vid.duration);
            recordSgLastWatched(item, vid.currentTime, vid.duration);
          }
        };
        const onPause = () => {
          if (vid.currentTime > 4) {
            savePlaybackProgress(item.id, vid.currentTime, vid.duration);
            recordSgLastWatched(item, vid.currentTime, vid.duration);
          }
        };
        const onEnded = () => {
          state.progressMap.delete(String(item.id));
          apiMutate(`/api/playback/progress/${encodeURIComponent(item.id)}`, 'DELETE').catch(() => {});
          recordSgLastWatched(item, 0, vid.duration);
        };
        vid.addEventListener('loadedmetadata', onLoadedMeta);
        vid.addEventListener('timeupdate', onTimeUpdate);
        vid.addEventListener('pause', onPause);
        vid.addEventListener('ended', onEnded);

        state.playerCleanup = () => {
          if (vid.currentTime > 4 && !vid.ended) {
            savePlaybackProgress(item.id, vid.currentTime, vid.duration);
            recordSgLastWatched(item, vid.currentTime, vid.duration);
          }
          vid.removeEventListener('loadedmetadata', onLoadedMeta);
          vid.removeEventListener('timeupdate', onTimeUpdate);
          vid.removeEventListener('pause', onPause);
          vid.removeEventListener('ended', onEnded);
          vid.removeEventListener('contextmenu', blockContextMenu);
          vid.removeEventListener('dragstart', blockContextMenu);
          try { vid.pause(); vid.removeAttribute('src'); vid.load(); } catch (_e) {}
        };
      } else if (item.type === 'audio' && streamUrl) {
        const dlGuardAttrs = downloadAllowed ? '' : ' controlsList="nodownload noplaybackrate"';
        stage.innerHTML = `<div style="padding:18px;"><audio id="sgActiveAudio" controls${dlGuardAttrs} src="${esc(streamUrl)}" style="width:100%;"></audio></div>`;
        const aud = document.getElementById('sgActiveAudio');
        if (!downloadAllowed && aud) {
          aud.addEventListener('contextmenu', (ev) => ev.preventDefault());
        }
      } else if (item.type === 'image') {
        stage.innerHTML = `<img src="${esc(item.fullImageUrl || streamUrl || item.posterUrl || '')}" alt="${esc(item.title || '')}" decoding="async" />`;
      } else if (item.type === 'article') {
        const art = await apiGet(`/api/library/article/${encodeURIComponent(item.id)}`).catch(() => ({}));
        stage.innerHTML = `<div class="sg-article-box">${esc(art.body || item.articleBody || item.description || '')}</div>`;
      } else {
        stage.innerHTML = `<div class="sg-article-box">${esc(item.description || 'يمكنك تحميل هذا الملف مباشرة عبر زر التحميل أدناه.')}</div>`;
      }

      recordSgLastWatched(item, Number((state.progressMap.get(String(item.id)) || item.resumeProgress || {}).positionSeconds || 0), 0);

      document.getElementById('sgPrevEpBtn').disabled = state.currentIndex <= 0;
      document.getElementById('sgNextEpBtn').disabled = state.currentIndex < 0 || state.currentIndex >= state.currentPlaylist.length - 1;

      const isFav = state.favorites.has(String(item.id)) || Boolean(item.isFavorite);
      if (isFav) state.favorites.add(String(item.id));
      document.getElementById('sgFavBtn').textContent = isFav ? 'المفضلة ❤️' : 'المفضلة 🤍';

      const epList = document.getElementById('sgEpisodeList');
      if (state.currentPlaylist.length > 1) {
        const lwKey = getSgSeriesKey(item);
        const lwRec = lwKey ? loadLastWatchedMap()[lwKey] : null;
        epList.innerHTML = state.currentPlaylist.map((ep) => {
          const isCur = String(ep.id) === String(item.id);
          const isLw = lwRec && String(lwRec.episodeId) === String(ep.id);
          return `<button type="button" class="sg-ep-btn ${isCur ? 'is-current' : ''} ${isLw ? 'is-last-watched' : ''}" data-play-ep="${esc(ep.id)}">${esc(ep.title || ep.name || 'عنصر')}${isLw ? '<span class="sg-ep-last-tag">آخر مشاهدة ✓</span>' : ''}</button>`;
        }).join('');
      } else {
        epList.innerHTML = '';
      }

      const playerModal = document.getElementById('sgPlayerModal');
      const alreadyOpen = !playerModal.classList.contains('sg-hidden');
      playerModal.classList.remove('sg-hidden');
      pushSgOverlay('player', () => closePlayerModal(true), { replaceSameType: alreadyOpen });
      apiMutate(`/api/library/item/${encodeURIComponent(item.id)}/view`, 'POST', {}).catch(() => {});
    } catch (_e) {
      showToast('تعذر فتح هذا العنصر حالياً.');
    }
  }

  function closePlayerModal(fromPopstate = false) {
    exitAllFullscreen();
    if (state.playerCleanup) {
      state.playerCleanup();
      state.playerCleanup = null;
    }
    const stage = document.getElementById('sgPlayerStage');
    clearContainerMedia(stage);
    document.getElementById('sgEpisodeList').textContent = '';
    const modal = document.getElementById('sgPlayerModal');
    const wasOpen = modal && !modal.classList.contains('sg-hidden');
    if (modal) modal.classList.add('sg-hidden');
    if (wasOpen) popSgOverlay('player', fromPopstate);
  }

  async function openLiveModal() {
    const modal = document.getElementById('sgLiveModal');
    const listEl = document.getElementById('sgLiveList');
    const shell = document.getElementById('sgLivePlayerShell');
    const wrap = document.getElementById('sgLivePlayerWrap');
    const fsBtn = document.getElementById('sgLiveFsBtn');
    shell.classList.add('sg-hidden');
    fsBtn.classList.add('sg-hidden');
    clearContainerMedia(wrap);
    listEl.innerHTML = '<div class="sg-empty-state">جاري تحميل قنوات البث المباشر...</div>';
    const wasHidden = modal.classList.contains('sg-hidden');
    modal.classList.remove('sg-hidden');
    if (wasHidden) pushSgOverlay('live', () => closeLiveModal(true));

    try {
      const res = await apiGet('/api/live');
      const channels = Array.isArray(res.channels) ? res.channels : [];
      if (!channels.length) {
        listEl.innerHTML = '<div class="sg-empty-state">لا توجد قنوات بث مباشر مضافة حالياً — يمكنك إضافتها من لوحة الإدارة.</div>';
        return;
      }
      listEl.innerHTML = channels.map((ch) => `
        <button type="button" class="sg-live-item" data-live-id="${esc(ch.id)}" data-live-url="${esc(ch.streamUrl || '')}" data-live-name="${esc(ch.name || 'قناة')}">
          <span>📡 ${esc(ch.name || 'قناة بث')}</span>
          <span style="color:#34e073; font-size:11px;">LIVE</span>
        </button>
      `).join('');
    } catch (_e) {
      listEl.innerHTML = '<div class="sg-empty-state">تعذر تحميل قائمة البث المباشر.</div>';
    }
  }

  function closeLiveModal(fromPopstate = false) {
    exitAllFullscreen();
    const wrap = document.getElementById('sgLivePlayerWrap');
    const vid = wrap.querySelector('video');
    if (vid) {
      try { vid.pause(); vid.removeAttribute('src'); vid.load(); } catch (_e) {}
    }
    clearContainerMedia(wrap);
    document.getElementById('sgLivePlayerShell').classList.add('sg-hidden');
    document.getElementById('sgLiveFsBtn').classList.add('sg-hidden');
    const modal = document.getElementById('sgLiveModal');
    const wasOpen = modal && !modal.classList.contains('sg-hidden');
    if (modal) modal.classList.add('sg-hidden');
    if (wasOpen) popSgOverlay('live', fromPopstate);
  }

  function updateNotifBadge(unreadCount) {
    const badge = document.getElementById('sgNotifBadge');
    if (!badge) return;
    const count = Number(unreadCount || 0);
    if (count > 0) {
      badge.textContent = count > 99 ? '99+' : String(count);
      badge.classList.remove('sg-hidden');
    } else {
      badge.classList.add('sg-hidden');
    }
  }

  async function loadNotifications() {
    try {
      const data = await apiGet('/api/notifications/bootstrap');
      state.notifications = Array.isArray(data.notifications) ? data.notifications : [];
      const unread = Number(data.unreadCount ?? state.notifications.filter((n) => !n.isRead).length);
      updateNotifBadge(unread);
    } catch (_e) {}
  }

  function openNotifModal() {
    const list = document.getElementById('sgNotifList');
    if (!state.notifications.length) {
      list.innerHTML = '<div class="sg-empty-state">لا توجد إشعارات جديدة حالياً.</div>';
    } else {
      list.innerHTML = state.notifications.map((n) => `
        <article class="sg-notif-item">
          <strong>${esc(n.title || 'إشعار')}</strong>
          <p>${esc(n.message || n.body || '')}</p>
        </article>
      `).join('');
    }
    const modal = document.getElementById('sgNotifModal');
    const wasHidden = modal.classList.contains('sg-hidden');
    modal.classList.remove('sg-hidden');
    if (wasHidden) pushSgOverlay('notif', () => closeNotifModal(true));
  }

  function closeNotifModal(fromPopstate = false) {
    const modal = document.getElementById('sgNotifModal');
    const wasOpen = modal && !modal.classList.contains('sg-hidden');
    if (modal) modal.classList.add('sg-hidden');
    if (wasOpen) popSgOverlay('notif', fromPopstate);
  }

  let sgSearchDebounceTimer = null;
  let sgSearchAbort = null;

  async function runSearch(query) {
    const q = String(query || '').trim();
    const resEl = document.getElementById('sgSearchResults');
    const hintEl = document.getElementById('sgSearchHint');

    if (sgSearchAbort) {
      try { sgSearchAbort.abort(); } catch (_e) {}
      sgSearchAbort = null;
    }

    if (!q) {
      clearContainerMedia(resEl);
      if (hintEl) {
        hintEl.classList.add('sg-hidden');
        hintEl.classList.remove('is-fuzzy');
        hintEl.innerHTML = '';
      }
      resEl.innerHTML = '<div class="sg-empty-state">اكتب اسم الفيلم أو المسلسل للبحث الذكي في استراحة الكامل.</div>';
      return;
    }

    const reqUrl = `/api/library/browse?q=${encodeURIComponent(q)}&page=1&limit=40`;
    if (!peekRouteCache(reqUrl)) {
      clearContainerMedia(resEl);
      resEl.innerHTML = '<div class="sg-empty-state">جاري البحث...</div>';
    }

    sgSearchAbort = new AbortController();
    try {
      const res = await apiGet(reqUrl, { useCache: true, signal: sgSearchAbort.signal });
      const items = Array.isArray(res.items) ? res.items : [];
      const total = Number(res.counts?.total ?? res.pagination?.total ?? items.length);
      const fuzzyNotice = String(res.fuzzyNotice || '').trim();

      if (hintEl) {
        if (items.length > 0 && fuzzyNotice) {
          hintEl.classList.remove('sg-hidden');
          hintEl.classList.add('is-fuzzy');
          hintEl.innerHTML = `<span>✨ ${esc(fuzzyNotice)}</span><span class="sg-search-hint-count">${esc(total)} نتيجة</span>`;
        } else if (items.length > 0) {
          hintEl.classList.remove('sg-hidden');
          hintEl.classList.remove('is-fuzzy');
          hintEl.innerHTML = `<span>🔎 نتائج البحث عن «${esc(q)}»</span><span class="sg-search-hint-count">${esc(total)} نتيجة</span>`;
        } else {
          hintEl.classList.add('sg-hidden');
          hintEl.classList.remove('is-fuzzy');
          hintEl.innerHTML = '';
        }
      }

      clearContainerMedia(resEl);
      if (!items.length) {
        resEl.innerHTML = `<div class="sg-empty-state">لم يتم العثور على نتائج مطابقة لـ «${esc(q)}».</div>`;
        return;
      }
      resEl.innerHTML = items.map((it) => renderPosterCard(it, it.type === 'folder' || it.kind === 'section' ? '📁' : '🎬')).join('');
      bindFallbackImages(resEl);
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      if (hintEl) {
        hintEl.classList.add('sg-hidden');
        hintEl.innerHTML = '';
      }
      resEl.innerHTML = '<div class="sg-empty-state">تعذر تنفيذ البحث حالياً.</div>';
    }
  }

  function stopPromoBannerTimers() {
    clearInterval(state.promoBanners.slideTimer);
    clearInterval(state.promoBanners.lineTimer);
    state.promoBanners.slideTimer = null;
    state.promoBanners.lineTimer = null;
  }

  function restartPromoSlideTimer() {
    clearInterval(state.promoBanners.slideTimer);
    state.promoBanners.slideTimer = null;
    const items = state.promoBanners.slideItems || [];
    if (items.length < 2) return;
    const intervalMs = Math.max(2, Math.min(60, Number(state.promoBanners.intervalSec || 5))) * 1000;
    state.promoBanners.slideTimer = setInterval(() => {
      if (document.hidden || state.promoBanners.paused) return;
      setActivePromoSlide(state.promoBanners.activeIndex + 1, false);
    }, intervalMs);
  }

  function setActivePromoSlide(index, resetTimer = true) {
    const items = state.promoBanners.slideItems || [];
    if (!items.length) return;
    const total = items.length;
    const nextIdx = ((index % total) + total) % total;
    state.promoBanners.activeIndex = nextIdx;

    const heroCard = document.getElementById('sgHeroCard');
    const heroCard2 = document.getElementById('sgHeroCard2');
    const customBtns = document.querySelectorAll('#sgPromoSlidesLayer .sg-promo-slide-btn');
    const dots = document.querySelectorAll('#sgBannerDots .sg-banner-dot');
    const activeSlide = items[nextIdx];

    if (heroCard) {
      heroCard.classList.toggle('is-active', Boolean(activeSlide && activeSlide.kind === 'hero'));
    }
    if (heroCard2) {
      heroCard2.classList.toggle('is-active', Boolean(activeSlide && activeSlide.kind === 'hero2'));
    }
    customBtns.forEach((btn) => {
      const slideIdx = Number(btn.dataset.slidePos);
      btn.classList.toggle('is-active', slideIdx === nextIdx);
    });
    dots.forEach((dot) => {
      const dotIdx = Number(dot.dataset.slideDot);
      const active = dotIdx === nextIdx;
      dot.classList.toggle('is-active', active);
      dot.setAttribute('aria-selected', active ? 'true' : 'false');
    });

    if (activeSlide && activeSlide.kind === 'custom' && activeSlide.title) {
      setPromoRotatorLine(activeSlide.title);
    }
    if (resetTimer && total >= 2) {
      restartPromoSlideTimer();
    }
  }

  function setPromoRotatorLine(text) {
    const el = document.getElementById('sgPromoRotatorText');
    if (!el || !text) return;
    el.classList.add('is-switching');
    clearTimeout(setPromoRotatorLine._t);
    setPromoRotatorLine._t = setTimeout(() => {
      el.textContent = text;
      el.classList.remove('is-switching');
    }, 180);
  }

  function applyPromoBannerSlider(cfg) {
    stopPromoBannerTimers();
    const pb = (cfg && cfg.promoBanners) || {};
    const sliderEnabled = pb.enabled !== false;
    const intervalSec = Math.max(2, Math.min(60, Number(pb.intervalSec || 5)));
    const lines = Array.isArray(pb.lines) && pb.lines.length
      ? pb.lines.map((s) => String(s || '').trim()).filter(Boolean)
      : state.promoBanners.lines;
    const uploadedSlides = sliderEnabled && Array.isArray(pb.slides)
      ? pb.slides.filter((s) => s && s.isActive !== false && s.imageUrl && /^\/uploads\/banners\/[a-zA-Z0-9._%-]+$/.test(s.imageUrl))
      : [];

    state.promoBanners.enabled = sliderEnabled;
    state.promoBanners.intervalSec = intervalSec;
    state.promoBanners.lines = lines;
    state.promoBanners.slides = uploadedSlides;

    const section = document.getElementById('sgPromoSliderSection');
    const stage = document.getElementById('sgPromoStage');
    const layer = document.getElementById('sgPromoSlidesLayer');
    const heroCard = document.getElementById('sgHeroCard');
    const heroCard2 = document.getElementById('sgHeroCard2');
    const prevBtn = document.getElementById('sgBannerPrevBtn');
    const nextBtn = document.getElementById('sgBannerNextBtn');
    const dotsEl = document.getElementById('sgBannerDots');
    const rotatorBtn = document.getElementById('sgPromoRotator');
    const rotatorText = document.getElementById('sgPromoRotatorText');

    const slideItems = [];
    if (state.appPromo.showPromoCard) {
      slideItems.push({ kind: 'hero', targetUrl: state.appPromo.url || '' });
    }
    if (sliderEnabled && uploadedSlides.length) {
      uploadedSlides.forEach((s) => {
        slideItems.push({
          kind: 'custom',
          id: s.id,
          title: s.title || '',
          imageUrl: s.imageUrl,
          targetUrl: s.targetUrl || ''
        });
      });
    } else if (sliderEnabled && state.appPromo.showPromoCard) {
      // Built-in secondary Alkamel promo slide so top banner always rotates cleanly even before custom uploads
      slideItems.push({ kind: 'hero2', targetUrl: '#/most_viewed' });
    }
    state.promoBanners.slideItems = slideItems;

    if (layer) clearContainerMedia(layer);

    if (!slideItems.length) {
      if (section) section.classList.add('sg-hidden');
      if (heroCard) heroCard.classList.add('sg-hidden');
      if (heroCard2) heroCard2.classList.add('sg-hidden');
      return;
    }

    const hasHero1 = slideItems.some((it) => it.kind === 'hero');
    const hasHero2 = slideItems.some((it) => it.kind === 'hero2');
    if (section) section.classList.remove('sg-hidden');
    if (heroCard) heroCard.classList.toggle('sg-hidden', !hasHero1);
    if (heroCard2) heroCard2.classList.toggle('sg-hidden', !hasHero2);

    if (layer) {
      const customHtml = slideItems
        .map((item, pos) => {
          if (item.kind !== 'custom') return '';
          return `
            <button type="button" class="sg-promo-slide-btn${pos === 0 ? ' is-active' : ''}" data-slide-pos="${pos}" data-banner-url="${esc(item.targetUrl || '')}" aria-label="${esc(item.title || 'إعلان استراحة الكامل')}">
              <img src="${esc(item.imageUrl)}" alt="${esc(item.title || 'بنر استراحة الكامل')}" class="sg-promo-slide-img" loading="${pos <= 1 ? 'eager' : 'lazy'}" decoding="async" />
              ${item.title ? `<span class="sg-promo-slide-caption">${esc(item.title)}</span>` : ''}
            </button>
          `;
        })
        .join('');
      layer.innerHTML = customHtml;
    }

    const multi = slideItems.length >= 2;
    if (prevBtn) prevBtn.classList.toggle('sg-hidden', !multi);
    if (nextBtn) nextBtn.classList.toggle('sg-hidden', !multi);
    if (dotsEl) {
      dotsEl.classList.toggle('sg-hidden', !multi);
      dotsEl.innerHTML = multi
        ? slideItems.map((_, i) => `<button type="button" class="sg-banner-dot${i === 0 ? ' is-active' : ''}" data-slide-dot="${i}" role="tab" aria-label="الشريحة ${i + 1}" aria-selected="${i === 0 ? 'true' : 'false'}"></button>`).join('')
        : '';
    }

    setActivePromoSlide(0, false);

    if (rotatorBtn && rotatorText) {
      const showRotator = sliderEnabled || state.appPromo.showPromoCard;
      rotatorBtn.classList.toggle('sg-hidden', !showRotator || !lines.length);
      if (lines.length) {
        state.promoBanners.lineIndex = 0;
        rotatorText.textContent = lines[0];
        if (lines.length >= 2) {
          state.promoBanners.lineTimer = setInterval(() => {
            if (document.hidden) return;
            state.promoBanners.lineIndex = (state.promoBanners.lineIndex + 1) % lines.length;
            setPromoRotatorLine(lines[state.promoBanners.lineIndex]);
          }, 3400);
        }
      }
    }

    if (multi) {
      restartPromoSlideTimer();
    }

    if (stage && !stage.dataset.swipeBound) {
      stage.dataset.swipeBound = '1';
      let touchStartX = 0;
      stage.addEventListener('mouseenter', () => { state.promoBanners.paused = true; });
      stage.addEventListener('mouseleave', () => { state.promoBanners.paused = false; });
      stage.addEventListener('touchstart', (e) => {
        state.promoBanners.paused = true;
        if (e.touches && e.touches[0]) touchStartX = e.touches[0].clientX;
      }, { passive: true });
      stage.addEventListener('touchend', (e) => {
        if (e.changedTouches && e.changedTouches[0] && (state.promoBanners.slideItems || []).length >= 2) {
          const dx = e.changedTouches[0].clientX - touchStartX;
          if (Math.abs(dx) > 40) {
            setActivePromoSlide(state.promoBanners.activeIndex + (dx > 0 ? -1 : 1));
          }
        }
        setTimeout(() => { state.promoBanners.paused = false; }, 1600);
      }, { passive: true });
    }
  }

  function applyAppPromoConfig(cfg) {
    const promo = (cfg && cfg.appPromo) || {};
    state.appPromo = {
      showPromoCard: promo.showPromoCard !== false,
      showHeroCta: promo.showHeroCta !== false,
      showWideBanner: promo.showWideBanner !== false,
      url: String(promo.url || '').trim()
    };

    const showLive = !(cfg && cfg.showLiveButton === false);
    const heroBtn = document.getElementById('sgHeroAppBtn');
    const quickAppBtn = document.getElementById('sgQuickAppBtn');
    const quickLiveBtn = document.getElementById('sgQuickLiveBtn');
    const quickActions = document.getElementById('sgQuickActions');
    const wideWrap = document.getElementById('sgWideAppWrap');

    if (heroBtn) heroBtn.classList.toggle('sg-hidden', !state.appPromo.showHeroCta);
    if (quickAppBtn) quickAppBtn.classList.toggle('sg-hidden', !state.appPromo.showHeroCta);
    if (quickLiveBtn) quickLiveBtn.classList.toggle('sg-hidden', !showLive);
    if (wideWrap) wideWrap.classList.toggle('sg-hidden', !state.appPromo.showWideBanner);

    if (quickActions) {
      const visibleCount = (showLive ? 1 : 0) + (state.appPromo.showHeroCta ? 1 : 0);
      quickActions.classList.toggle('sg-hidden', visibleCount === 0);
      quickActions.classList.toggle('is-single', visibleCount === 1);
    }

    applyPromoBannerSlider(cfg);
  }

  function navigateAppPromoLink(rawUrl) {
    const target = String(rawUrl || '').trim();
    if (!target) return false;
    if (/^https?:\/\//i.test(target)) {
      window.open(target, '_blank', 'noopener,noreferrer');
      return true;
    }
    if (target.startsWith('#/')) {
      const secMatch = target.match(/^#\/section\/(\d+)/i);
      if (secMatch) {
        const secId = secMatch[1];
        const found = (state.sections || []).find((s) => String(s.id) === String(secId));
        state.historyStack = [];
        openSectionOrFolder({ sectionId: secId, title: found ? getSectionTitle(found) : 'القسم' });
        return true;
      }
      const itemMatch = target.match(/^#\/item\/(\d+)/i);
      if (itemMatch) {
        openItemPlayer(itemMatch[1], []);
        return true;
      }
      const lower = target.toLowerCase();
      if (lower.startsWith('#/most_viewed')) {
        state.historyStack = [];
        openSectionOrFolder({ filter: 'most_viewed_titles', title: 'الأكثر مشاهدة' });
        return true;
      }
      if (lower.startsWith('#/favorites')) {
        state.historyStack = [];
        openSectionOrFolder({ filter: 'favorites', title: 'المفضلة' });
        return true;
      }
      if (lower.startsWith('#/featured')) {
        state.historyStack = [];
        openSectionOrFolder({ filter: 'featured', title: 'المحتوى المميز' });
        return true;
      }
      if (lower.startsWith('#/exclusive')) {
        state.historyStack = [];
        openSectionOrFolder({ filter: 'exclusive', title: 'الحصريات' });
        return true;
      }
      if (lower.startsWith('#/live')) {
        openLiveModal();
        return true;
      }
      if (lower.startsWith('#/search')) {
        openSearchView({ push: true });
        return true;
      }
      window.location.hash = target;
      return true;
    }
    if (target.startsWith('/') && !target.startsWith('//')) {
      window.location.assign(target);
      return true;
    }
    return false;
  }

  function openAppModal() {
    if (state.appPromo && state.appPromo.url && navigateAppPromoLink(state.appPromo.url)) {
      return;
    }
    if (state.deferredInstallPrompt) {
      state.deferredInstallPrompt.prompt();
      state.deferredInstallPrompt = null;
      return;
    }
    const modal = document.getElementById('sgAppModal');
    const wasHidden = modal.classList.contains('sg-hidden');
    modal.classList.remove('sg-hidden');
    if (wasHidden) pushSgOverlay('app', () => closeAppModal(true));
  }

  function closeAppModal(fromPopstate = false) {
    const modal = document.getElementById('sgAppModal');
    const wasOpen = modal && !modal.classList.contains('sg-hidden');
    if (modal) modal.classList.add('sg-hidden');
    if (wasOpen) popSgOverlay('app', fromPopstate);
  }

  function handleSgBackStep() {
    if (document.querySelector('.sg-player-shell.is-pseudo-fullscreen')) {
      exitAllFullscreen();
      return;
    }
    if (state.overlayStack.length > 0) {
      if (state.navDepth > 0) {
        history.back();
        return;
      }
      const top = state.overlayStack.pop();
      if (top) top.closeFn(true);
      return;
    }
    if (state.navDepth > 0 && state.currentRoute.view !== 'home') {
      history.back();
      return;
    }
    const parent = state.browseCtx && state.browseCtx.parentTarget;
    if (parent && parent.id) {
      if (parent.kind === 'item') {
        openSectionOrFolder({ itemId: parent.id, title: parent.title || 'المجلد', push: false });
        return;
      }
      if (parent.kind === 'section') {
        openSectionOrFolder({ sectionId: parent.id, title: parent.title || 'القسم', push: false });
        return;
      }
    }
    const prev = state.historyStack.pop();
    if (prev && (prev.sectionId || prev.itemId || prev.filter)) {
      openSectionOrFolder({ sectionId: prev.sectionId, itemId: prev.itemId, filter: prev.filter, title: prev.title, push: false });
    } else {
      goHomeView({ push: false });
    }
  }

  function handleSgHistoryPop(ev) {
    if (state.suppressNextPop) {
      state.suppressNextPop = false;
      state.navDepth = Math.max(0, state.navDepth - 1);
      state.lastHandledHash = window.location.hash || '#/';
      return;
    }

    const curHash = window.location.hash || '#/';
    const st = (ev && ev.state && ev.state.sgNav) ? ev.state : (history.state && history.state.sgNav ? history.state : null);

    // 1) Exit fullscreen first if active
    if (document.querySelector('.sg-player-shell.is-pseudo-fullscreen')) {
      exitAllFullscreen();
    }

    // 2) Close top open modal/player/drawer first without reloading underlying view
    if (state.overlayStack.length > 0) {
      const expectedOverlayId = st && st.kind === 'overlay' ? st.overlayId : null;
      while (state.overlayStack.length > 0) {
        const top = state.overlayStack[state.overlayStack.length - 1];
        if (expectedOverlayId && top.id === expectedOverlayId) break;
        state.overlayStack.pop();
        try { top.closeFn(true); } catch (_e) {}
      }
      state.navDepth = st && typeof st.depth === 'number' ? Math.max(0, st.depth) : Math.max(0, state.navDepth - 1);
      state.lastHandledHash = curHash;

      const targetRoute = (st && st.route) ? st.route : parseSgHash(curHash);
      if (buildSgHash(targetRoute) === buildSgHash(state.currentRoute)) {
        const savedY = st && typeof st.scrollY === 'number' ? st.scrollY : state.scrollByHash.get(buildSgHash(targetRoute));
        if (savedY !== undefined) restoreSgScroll(savedY);
        return;
      }
    }

    // 3) Step back to previous route level (Episode/Modal -> Season -> Series -> Section -> Home) and restore scroll position
    const nextRoute = (st && st.route) ? st.route : parseSgHash(curHash);
    const nextHash = buildSgHash(nextRoute);
    const savedY = (st && typeof st.scrollY === 'number')
      ? st.scrollY
      : (state.scrollByHash.get(nextHash) || 0);

    state.navDepth = st && typeof st.depth === 'number' ? Math.max(0, st.depth) : Math.max(0, state.navDepth - 1);
    state.lastHandledHash = curHash;

    if (nextRoute.view === 'home') {
      goHomeView({ push: false, restoreScrollY: savedY });
    } else if (nextRoute.view === 'search') {
      openSearchView({ q: nextRoute.q || '', push: false, restoreScrollY: savedY });
    } else if (nextRoute.view === 'browse') {
      openSectionOrFolder({
        sectionId: nextRoute.sectionId,
        itemId: nextRoute.itemId,
        filter: nextRoute.filter,
        title: nextRoute.title,
        push: false,
        restoreScrollY: savedY
      });
    } else {
      goHomeView({ push: false, restoreScrollY: savedY });
    }
  }

  function bindEvents() {
    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      state.deferredInstallPrompt = e;
    });

    window.addEventListener('popstate', handleSgHistoryPop);
    window.addEventListener('hashchange', () => {
      const curHash = window.location.hash || '#/';
      if (curHash === state.lastHandledHash) return;
      handleSgHistoryPop(null);
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        if (document.querySelector('.sg-player-shell.is-pseudo-fullscreen')) {
          exitAllFullscreen();
        } else if (state.overlayStack.length > 0) {
          handleSgBackStep();
        }
      }
    });

    document.getElementById('sgBrandLink').addEventListener('click', (e) => {
      e.preventDefault();
      goHomeView({ push: true });
    });

    document.getElementById('sgMenuBtn').addEventListener('click', () => setDrawerOpen(true));
    document.getElementById('sgDrawerCloseBtn').addEventListener('click', () => setDrawerOpen(false));
    document.getElementById('sgDrawerBackdrop').addEventListener('click', () => setDrawerOpen(false));

    document.getElementById('sgTopLiveBtn').addEventListener('click', openLiveModal);
    document.getElementById('sgQuickLiveBtn').addEventListener('click', openLiveModal);
    document.getElementById('sgLiveCloseBtn').addEventListener('click', () => closeLiveModal(false));

    document.getElementById('sgNotifBtn').addEventListener('click', async () => {
      await loadNotifications();
      openNotifModal();
    });
    document.getElementById('sgNotifCloseBtn').addEventListener('click', () => closeNotifModal(false));
    document.getElementById('sgNotifReadAllBtn').addEventListener('click', async () => {
      await apiMutate('/api/notifications/read-all', 'POST', {}).catch(() => {});
      updateNotifBadge(0);
      showToast('تم تحديد جميع الإشعارات كمقروءة');
    });

    document.getElementById('sgMostViewedAllBtn').addEventListener('click', () => {
      state.historyStack = [];
      openSectionOrFolder({ filter: 'most_viewed_titles', title: 'الأكثر مشاهدة' });
    });

    ['sgQuickAppBtn', 'sgHeroAppBtn', 'sgWideAppBtn'].forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.addEventListener('click', openAppModal);
    });
    const heroCard2Btn = document.getElementById('sgHeroCard2Btn');
    if (heroCard2Btn) {
      heroCard2Btn.addEventListener('click', () => {
        state.historyStack = [];
        openSectionOrFolder({ filter: 'most_viewed_titles', title: 'الأكثر مشاهدة' });
      });
    }
    const bannerPrevBtn = document.getElementById('sgBannerPrevBtn');
    const bannerNextBtn = document.getElementById('sgBannerNextBtn');
    const bannerDots = document.getElementById('sgBannerDots');
    const promoSlidesLayer = document.getElementById('sgPromoSlidesLayer');
    const promoRotatorBtn = document.getElementById('sgPromoRotator');
    if (bannerPrevBtn) bannerPrevBtn.addEventListener('click', () => setActivePromoSlide(state.promoBanners.activeIndex - 1));
    if (bannerNextBtn) bannerNextBtn.addEventListener('click', () => setActivePromoSlide(state.promoBanners.activeIndex + 1));
    if (bannerDots) {
      bannerDots.addEventListener('click', (e) => {
        const dot = e.target.closest('.sg-banner-dot');
        if (dot && dot.dataset.slideDot !== undefined) {
          setActivePromoSlide(Number(dot.dataset.slideDot));
        }
      });
    }
    if (promoSlidesLayer) {
      promoSlidesLayer.addEventListener('click', (e) => {
        const slideBtn = e.target.closest('.sg-promo-slide-btn');
        if (!slideBtn) return;
        const url = String(slideBtn.dataset.bannerUrl || '').trim();
        if (url) navigateAppPromoLink(url);
      });
    }
    if (promoRotatorBtn) {
      promoRotatorBtn.addEventListener('click', () => {
        const active = (state.promoBanners.slideItems || [])[state.promoBanners.activeIndex];
        if (active && active.targetUrl && navigateAppPromoLink(active.targetUrl)) return;
        openAppModal();
      });
    }
    document.getElementById('sgAppCloseBtn').addEventListener('click', () => closeAppModal(false));
    document.getElementById('sgAppOkBtn').addEventListener('click', () => closeAppModal(false));

    document.getElementById('sgDrawerNav').addEventListener('click', (e) => {
      const btn = e.target.closest('button');
      if (!btn) return;
      // Close drawer silently so next route/overlay cleanly replaces the transient drawer state
      setDrawerOpen(false, true);
      if (btn.dataset.drawerAction === 'home') {
        goHomeView({ push: true });
      } else if (btn.dataset.drawerAction === 'live') {
        openLiveModal();
      } else if (btn.dataset.drawerAction === 'favorites') {
        state.historyStack = [];
        openSectionOrFolder({ filter: 'favorites', title: 'المفضلة' });
      } else if (btn.dataset.drawerAction === 'most_viewed') {
        state.historyStack = [];
        openSectionOrFolder({ filter: 'most_viewed_titles', title: 'الأكثر مشاهدة' });
      } else if (btn.dataset.drawerAction === 'search') {
        openSearchView({ push: true, focusInput: true });
      } else if (btn.dataset.drawerSection) {
        state.historyStack = [];
        openSectionOrFolder({ sectionId: btn.dataset.drawerSection, title: btn.dataset.drawerTitle || 'القسم' });
      }
    });

    document.getElementById('sgBottomNav').addEventListener('click', (e) => {
      const btn = e.target.closest('.sg-nav-item');
      if (!btn) return;
      const key = btn.dataset.nav;
      setActiveNav(key);
      if (key === 'home') {
        goHomeView({ push: true });
      } else if (key === 'search') {
        openSearchView({ push: true, focusInput: true });
      } else if (key && key.startsWith('shortcut-')) {
        const idx = Number(key.split('-')[1]);
        const sec = state.shortcuts[idx];
        if (sec) {
          state.historyStack = [];
          openSectionOrFolder({ sectionId: sec.id, title: getSectionTitle(sec) });
        } else {
          showToast('يمكنك ربط هذا القسم بإضافته من لوحة الإدارة ← الأقسام.');
        }
      }
    });

    const breadcrumbsEl = document.getElementById('sgBreadcrumbs');
    if (breadcrumbsEl) {
      breadcrumbsEl.addEventListener('click', (e) => {
        const btn = e.target.closest('.sg-crumb-btn');
        if (!btn) return;
        const kind = btn.dataset.crumbKind;
        const id = btn.dataset.crumbId;
        const title = btn.dataset.crumbTitle || '';
        if (kind === 'root') {
          goHomeView({ push: true });
        } else if (kind === 'section' && id) {
          openSectionOrFolder({ sectionId: id, title });
        } else if (kind === 'item' && id) {
          openSectionOrFolder({ itemId: id, title });
        }
      });
    }

    document.getElementById('sgBackBtn').addEventListener('click', handleSgBackStep);
    document.getElementById('sgSearchBackBtn').addEventListener('click', handleSgBackStep);

    document.getElementById('sgBrowseMoreBtn').addEventListener('click', () => {
      if (!state.browseCtx.hasMore) return;
      openSectionOrFolder({
        sectionId: state.browseCtx.sectionId,
        itemId: state.browseCtx.itemId,
        filter: state.browseCtx.filter,
        title: state.browseCtx.title,
        page: state.browseCtx.page + 1,
        append: true,
        push: false
      });
    });

    document.getElementById('sgSearchForm').addEventListener('submit', (e) => {
      e.preventDefault();
      clearTimeout(sgSearchDebounceTimer);
      const q = (document.getElementById('sgSearchInput').value || '').trim();
      commitSgRoute({ view: 'search', sectionId: null, itemId: null, filter: '', title: 'البحث', q }, { push: false });
      runSearch(q);
    });

    document.getElementById('sgSearchInput').addEventListener('input', (e) => {
      const q = (e.target.value || '').trim();
      clearTimeout(sgSearchDebounceTimer);
      sgSearchDebounceTimer = setTimeout(() => {
        commitSgRoute({ view: 'search', sectionId: null, itemId: null, filter: '', title: 'البحث', q }, { push: false });
        runSearch(q);
      }, 250);
    });

    document.getElementById('sgMain').addEventListener('click', (e) => {
      const moreBtn = e.target.closest('.sg-shelf-more');
      if (moreBtn) {
        const secId = moreBtn.dataset.openSection;
        const secTitle = moreBtn.dataset.openTitle;
        if (secId) {
          state.historyStack = [];
          openSectionOrFolder({ sectionId: secId, title: secTitle });
        }
        return;
      }

      const card = e.target.closest('.sg-card');
      if (!card) return;
      if (card.classList.contains('sg-wasaiti-card') && Date.now() < state.wasaitiSuppressClickUntil) {
        return;
      }
      const itemId = card.dataset.itemId;
      const kind = card.dataset.itemKind;
      const inBrowse = !document.getElementById('sgBrowseView').classList.contains('sg-hidden');
      if (kind === 'section') {
        if (inBrowse && (state.browseCtx.sectionId || state.browseCtx.itemId || state.browseCtx.filter)) {
          state.historyStack.push({ ...state.browseCtx });
        } else {
          state.historyStack = [];
        }
        openSectionOrFolder({ sectionId: itemId || card.dataset.sectionId, title: card.dataset.title || 'القسم' });
      } else if (kind === 'folder') {
        state.historyStack.push({ ...state.browseCtx });
        openSectionOrFolder({ itemId, title: card.dataset.title || 'المجلد' });
      } else if (itemId) {
        openItemPlayer(itemId, state.browseCtx.items);
      }
    });

    document.getElementById('sgPlayerCloseBtn').addEventListener('click', () => closePlayerModal(false));
    document.getElementById('sgFsBtn').addEventListener('click', () => {
      toggleShellFullscreen(
        document.getElementById('sgPlayerShell'),
        document.getElementById('sgActiveVideo'),
        document.getElementById('sgPlayerFsExitBtn')
      );
    });
    document.getElementById('sgPlayerFsExitBtn').addEventListener('click', exitAllFullscreen);
    document.getElementById('sgLiveFsBtn').addEventListener('click', () => {
      const wrap = document.getElementById('sgLivePlayerWrap');
      toggleShellFullscreen(
        document.getElementById('sgLivePlayerShell'),
        wrap ? wrap.querySelector('video') : null,
        document.getElementById('sgLiveFsExitBtn')
      );
    });
    document.getElementById('sgLiveFsExitBtn').addEventListener('click', exitAllFullscreen);

    document.getElementById('sgPrevEpBtn').addEventListener('click', () => {
      if (state.currentIndex > 0) {
        const prev = state.currentPlaylist[state.currentIndex - 1];
        if (prev) openItemPlayer(prev.id, state.currentPlaylist);
      }
    });
    document.getElementById('sgNextEpBtn').addEventListener('click', () => {
      if (state.currentIndex >= 0 && state.currentIndex < state.currentPlaylist.length - 1) {
        const next = state.currentPlaylist[state.currentIndex + 1];
        if (next) openItemPlayer(next.id, state.currentPlaylist);
      }
    });
    document.getElementById('sgFavBtn').addEventListener('click', async () => {
      if (!state.currentItem) return;
      const itemId = state.currentItem.id;
      try {
        const res = await apiMutate(`/api/favorites/${encodeURIComponent(itemId)}/toggle`, 'POST', {});
        const nowFav = Boolean(res.isFavorite);
        if (nowFav) state.favorites.add(String(itemId));
        else state.favorites.delete(String(itemId));
        document.getElementById('sgFavBtn').textContent = nowFav ? 'المفضلة ❤️' : 'المفضلة 🤍';
        renderDrawerSections();
        showToast(nowFav ? 'تمت الإضافة إلى المفضلة' : 'تمت الإزالة من المفضلة');
      } catch (_e) {
        showToast('تعذر تحديث المفضلة حالياً.');
      }
    });
    document.getElementById('sgReportBtn').addEventListener('click', async () => {
      if (!state.currentItem) return;
      try {
        await apiMutate('/api/public/reports', 'POST', {
          itemId: state.currentItem.id,
          itemTitle: state.currentItem.title || '',
          reason: 'مشكلة تشغيل أو ملف غير متاح',
          details: 'تم الإبلاغ من الواجهة الخضراء'
        });
        showToast('تم إرسال البلاغ بنجاح لإدارة استراحة الكامل.');
      } catch (_e) {
        showToast('تعذر إرسال البلاغ حالياً.');
      }
    });
    document.getElementById('sgEpisodeList').addEventListener('click', (e) => {
      const btn = e.target.closest('.sg-ep-btn');
      if (btn && btn.dataset.playEp) openItemPlayer(btn.dataset.playEp, state.currentPlaylist);
    });

    document.getElementById('sgLiveList').addEventListener('click', (e) => {
      const btn = e.target.closest('.sg-live-item');
      if (!btn || !btn.dataset.liveUrl) return;
      const shell = document.getElementById('sgLivePlayerShell');
      const wrap = document.getElementById('sgLivePlayerWrap');
      clearContainerMedia(wrap);
      wrap.innerHTML = `<video controls autoplay playsinline src="${esc(btn.dataset.liveUrl)}"></video>`;
      shell.classList.remove('sg-hidden');
      document.getElementById('sgLiveFsBtn').classList.remove('sg-hidden');
      if (btn.dataset.liveId) {
        apiMutate(`/api/live/${encodeURIComponent(btn.dataset.liveId)}/view`, 'POST', {}).catch(() => {});
      }
    });
  }

  async function init() {
    bindEvents();
    try {
      const [cfg, secRes, mvTitlesRes, favRes, progRes] = await Promise.all([
        apiGet('/api/public/config').catch(() => ({})),
        apiGet('/api/library/sections').catch(() => ({ sections: [] })),
        apiGet('/api/library/browse?filter=most_viewed_titles&page=1&limit=16', { useCache: true }).catch(() => ({ items: [] })),
        apiGet('/api/favorites').catch(() => ({ items: [] })),
        apiGet('/api/playback/progress').catch(() => ({ items: [] }))
      ]);

      if (cfg && cfg.siteName) {
        document.getElementById('sgSiteTitle').textContent = cfg.siteName;
        document.title = cfg.siteName;
      }
      const topLiveBtn = document.getElementById('sgTopLiveBtn');
      if (topLiveBtn) {
        topLiveBtn.classList.toggle('sg-hidden', cfg && cfg.showLiveButton === false);
      }
      const topLiveDot = document.getElementById('sgTopLiveDot');
      if (topLiveDot) {
        topLiveDot.classList.toggle('sg-hidden', !(cfg && Number(cfg.liveChannelsCount || 0) > 0));
      }
      applyAppPromoConfig(cfg);
      if (cfg && cfg.siteTagline && String(cfg.siteTagline).trim().length > 8) {
        const text = `${cfg.siteTagline} — تجديد المسلسلات والأفلام مستمر بشكل يومي على استراحة الكامل`;
        const t1 = document.getElementById('sgTickerText');
        const t2 = document.getElementById('sgTickerTextDup');
        if (t1) t1.textContent = text;
        if (t2) t2.textContent = text;
      }

      state.sections = Array.isArray(secRes.sections) ? secRes.sections : [];
      (Array.isArray(favRes.items) ? favRes.items : []).forEach((f) => state.favorites.add(String(f.itemId || f.id)));
      (Array.isArray(progRes.items) ? progRes.items : []).forEach((p) => {
        state.progressMap.set(String(p.itemId || p.id), {
          positionSeconds: Number(p.positionSeconds || 0),
          durationSeconds: Number(p.durationSeconds || 0)
        });
      });

      renderMainSections();
      renderMostViewed(mvTitlesRes.items);
    } catch (_e) {
      state.sections = [];
      renderMainSections();
    }

    updateBottomShortcuts();
    renderDrawerSections();
    await buildHomeShelves();
    loadNotifications();

    // Hydrate initial History & Hash entry cleanly (supports deep links without losing root back behavior)
    const initialRoute = parseSgHash(window.location.hash);
    commitSgRoute(initialRoute, { push: false });
    if (initialRoute.view === 'browse') {
      openSectionOrFolder({
        sectionId: initialRoute.sectionId,
        itemId: initialRoute.itemId,
        filter: initialRoute.filter,
        title: initialRoute.title,
        push: false
      });
    } else if (initialRoute.view === 'search') {
      openSearchView({ q: initialRoute.q, push: false });
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
