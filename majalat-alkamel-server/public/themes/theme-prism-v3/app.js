(() => {
  'use strict';

  const THEME_ID = 'theme-prism-v3';
  const ROUTE_CACHE_TTL_MS = 30000;
  const ROUTE_CACHE_MAX = 36;
  const ANN_TOUCH_STORAGE_KEY = 'alkamel_pr_ann_touch_v1';
  const routeCache = new Map();

  const FALLBACK_POSTER_SVG =
    'data:image/svg+xml;charset=UTF-8,' +
    encodeURIComponent(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 340"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#FDBA74"/><stop offset="50%" stop-color="#6EE7B7"/><stop offset="100%" stop-color="#DDD6FE"/></linearGradient></defs><rect width="240" height="340" fill="url(#g)"/><circle cx="120" cy="155" r="34" fill="#0F172A" fill-opacity="0.82"/><polygon points="111,139 140,155 111,171" fill="#FBBF24"/></svg>'
    );

  const STORY_PRESETS = [
    { key: 'live', label: 'مباشر الآن •', ringClass: 'ring-live', emblem: '📡', isLive: true, keywords: [] },
    { key: 'series2026', label: 'مسلسلات 2026', ringClass: 'ring-series', emblem: '📺', keywords: ['2026', 'رمضان', 'مسلسلات', 'مسلسل', 'دراما', 'series'] },
    { key: 'exclusiveMovies', label: 'أفلام حصرية', ringClass: 'ring-movies', emblem: '🎬', keywords: ['أفلام', 'افلام', 'فيلم', 'حصرية', 'سينما', 'movie'] },
    { key: 'islamic', label: 'الواحة الإسلامية', ringClass: 'ring-islamic', emblem: '🕌', keywords: ['الواحة', 'اسلام', 'إسلام', 'ديني', 'قرآن', 'قران', 'خطب', 'محاضرات'] },
    { key: 'anime', label: 'أنمي وكرتون', ringClass: 'ring-anime', emblem: '✨', keywords: ['أنمي', 'انمي', 'أنيم', 'انيم', 'كرتون', 'أطفال', 'اطفال', 'anime', 'cartoon'] },
    { key: 'docs', label: 'وثائقيات', ringClass: 'ring-docs', emblem: '🌍', keywords: ['وثائق', 'وثائقيات', 'برامج', 'ثقاف', 'تاريخ', 'علوم', 'doc'] }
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
    heroSlides: [],
    heroActiveIdx: 0,
    heroTimer: null,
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
    playerCleanup: null,
    browseAbort: null,
    capsuleAutoCleanup: null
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

  function getItemPoster(item) {
    return item?.posterUrl || item?.thumbnailUrl || item?.imageUrl || item?.coverUrl || FALLBACK_POSTER_SVG;
  }

  function getItemTypeLabel(item) {
    if (!item) return '';
    if (item.type === 'folder') return 'مسلسل';
    if (item.type === 'movie' || item.type === 'video') return 'فيلم';
    if (item.type === 'audio') return 'صوتي';
    if (item.type === 'article') return 'مقال';
    return '';
  }

  function isSeriesOrMovieTitle(item) {
    if (!item || typeof item !== 'object') return false;
    if (item.kind === 'section') return false;
    const t = String(item.type || '').toLowerCase();
    if (t === 'folder' || t === 'movie') return true;
    if (t === 'video' && !item.parentItemId && !item.parent_item_id) return true;
    return false;
  }

  function buildBrowseSignature(items) {
    if (!Array.isArray(items)) return '';
    return items.map((it) => `${it.id}:${it.views || 0}:${it.isFavorite ? 1 : 0}`).join('|');
  }

  function bindFallbackImages(rootEl) {
    if (!rootEl) return;
    rootEl.querySelectorAll('img').forEach((img) => {
      if (img.dataset.prBound) return;
      img.dataset.prBound = '1';
      img.addEventListener('error', () => {
        if (img.src !== FALLBACK_POSTER_SVG) img.src = FALLBACK_POSTER_SVG;
      });
    });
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

  function peekRouteCache(url) {
    const hit = routeCache.get(url);
    if (hit && Date.now() - hit.ts < ROUTE_CACHE_TTL_MS) return hit.data;
    return null;
  }

  async function apiGet(url, { useCache = false, signal } = {}) {
    if (useCache) {
      const hit = peekRouteCache(url);
      if (hit) return hit;
    }
    const res = await fetch(url, {
      credentials: 'same-origin',
      headers: { 'X-Device-Id': DEVICE_ID },
      signal
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (useCache) {
      routeCache.set(url, { ts: Date.now(), data });
      if (routeCache.size > ROUTE_CACHE_MAX) {
        const oldestKey = routeCache.keys().next().value;
        if (oldestKey) routeCache.delete(oldestKey);
      }
    }
    return data;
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
        most_viewed_titles: '🔥 الأكثر مشاهدة',
        most_viewed: '🔥 الأكثر مشاهدة',
        favorites: 'قائمتي المفضلة',
        featured: 'العروض المميزة',
        exclusive: 'أفلام حصرية'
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

  function popOverlay(id, fromPopstate = false) {
    const idx = state.overlayStack.findIndex((o) => o.id === id);
    if (idx !== -1) state.overlayStack.splice(idx, 1);
    if (!fromPopstate && history.state && history.state.prNav && history.state.kind === 'overlay' && history.state.overlayId === id) {
      state.suppressNextPop = true;
      if (state.suppressPopTimer) clearTimeout(state.suppressPopTimer);
      state.suppressPopTimer = setTimeout(() => { state.suppressNextPop = false; }, 180);
      if (state.navDepth > 0) state.navDepth -= 1;
      try { history.back(); } catch (_e) { state.suppressNextPop = false; }
    }
  }

  function closeAllOverlaysSilently() {
    while (state.overlayStack.length) {
      const top = state.overlayStack.pop();
      try { top.closeFn(true); } catch (_e) {}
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

  function goHome({ fromHistory = false, scrollY = null } = {}) {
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
  // 1. Stories Strip ("قصص البث والعروض")
  // =========================================================================
  function findSectionByKeywords(keywords) {
    if (!Array.isArray(keywords) || !keywords.length || !state.sections.length) return null;
    for (const kw of keywords) {
      const normKw = normalizeAr(kw);
      const match = state.sections.find((s) => normalizeAr(getSectionTitle(s)).includes(normKw));
      if (match) return match;
    }
    return null;
  }

  function renderStoriesStrip() {
    const track = $('prStoriesTrack');
    if (!track) return;

    const firstLive = state.liveChannels[0] || null;
    const usedSecIds = new Set();

    track.innerHTML = STORY_PRESETS.map((preset) => {
      let matchedSec = null;
      if (!preset.isLive) {
        matchedSec = findSectionByKeywords(preset.keywords);
        if (!matchedSec && state.sections.length) {
          matchedSec = state.sections.find((s) => !usedSecIds.has(String(s.id))) || state.sections[0];
        }
        if (matchedSec) usedSecIds.add(String(matchedSec.id));
      }

      const storyPoster = preset.isLive
        ? (firstLive?.posterUrl || '')
        : (matchedSec?.collagePosters?.[0] || matchedSec?.posterUrl || '');

      const innerMarkup = storyPoster
        ? `<img src="${esc(storyPoster)}" alt="${esc(preset.label)}" class="pr-story-img" loading="lazy" decoding="async" />`
        : `<span class="pr-story-emblem" aria-hidden="true">${preset.emblem}</span>`;

      return `
        <button
          type="button"
          class="pr-story-item"
          role="listitem"
          data-story-key="${esc(preset.key)}"
          data-section-id="${matchedSec ? esc(matchedSec.id) : ''}"
          data-section-title="${matchedSec ? esc(getSectionTitle(matchedSec)) : esc(preset.label)}"
          aria-label="${esc(preset.label)}"
        >
          <span class="pr-story-ring ${esc(preset.ringClass)}">
            <span class="pr-story-inner">${innerMarkup}</span>
            ${preset.isLive ? '<span class="pr-story-live-pill">LIVE</span>' : ''}
          </span>
          <span class="pr-story-label">${esc(preset.label)}</span>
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
              <button type="button" class="pr-btn-mylist" data-hero-action="open-favorites">+ قائمتي</button>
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
            ? `<img src="${esc(poster)}" alt="${esc(item.title || '')}" class="pr-hero-bg" ${idx === 0 ? 'loading="eager"' : 'loading="lazy"'} decoding="async" />`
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
              <button type="button" class="pr-btn-mylist ${isFav ? 'is-saved' : ''}" data-hero-fav="${esc(item.id)}">${isFav ? '✓ في قائمتي' : '+ قائمتي'}</button>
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

  function bindHeroCarouselScroll(track, dotsEl, total) {
    if (state.heroTimer) {
      clearInterval(state.heroTimer);
      state.heroTimer = null;
    }
    if (total <= 1) return;

    let scrollDebounce = null;
    track.onscroll = () => {
      if (scrollDebounce) clearTimeout(scrollDebounce);
      scrollDebounce = setTimeout(() => {
        const slides = track.querySelectorAll('.pr-hero-slide');
        if (!slides.length) return;
        const center = track.getBoundingClientRect().left + track.clientWidth / 2;
        let closest = 0;
        let minDist = Infinity;
        slides.forEach((s, idx) => {
          const rect = s.getBoundingClientRect();
          const dist = Math.abs((rect.left + rect.width / 2) - center);
          if (dist < minDist) {
            minDist = dist;
            closest = idx;
          }
        });
        setHeroDotActive(dotsEl, closest);
      }, 60);
    };

    dotsEl.onclick = (ev) => {
      const btn = ev.target.closest('[data-hero-dot]');
      if (!btn) return;
      const idx = Number(btn.dataset.heroDot || 0);
      const slide = track.querySelector(`.pr-hero-slide[data-slide-index="${idx}"]`);
      if (slide) {
        slide.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
        setHeroDotActive(dotsEl, idx);
      }
    };

    let paused = false;
    track.onpointerdown = () => { paused = true; };
    track.onpointerup = () => { setTimeout(() => { paused = false; }, 4500); };
    track.ontouchstart = () => { paused = true; };
    track.ontouchend = () => { setTimeout(() => { paused = false; }, 4500); };

    state.heroTimer = setInterval(() => {
      if (paused || document.hidden || $('prHomeView')?.classList.contains('pr-hidden')) return;
      const next = (state.heroActiveIdx + 1) % total;
      const slide = track.querySelector(`.pr-hero-slide[data-slide-index="${next}"]`);
      if (slide) {
        slide.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
        setHeroDotActive(dotsEl, next);
      }
    }, 6500);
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
      stage.innerHTML = `
        <button type="button" class="pr-promo-slide" data-promo-url="${esc(slide.targetUrl || '')}">
          <img src="${esc(slide.imageUrl || '')}" alt="${esc(slide.title || 'إعلان استراحة الكامل')}" loading="lazy" decoding="async" />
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
        if (!pb.paused && !document.hidden && !$('prHomeView')?.classList.contains('pr-hidden')) {
          showSlide(pb.activeIdx + 1);
        }
      }, ms);
    } else {
      dots.classList.add('pr-hidden');
    }

    stage.onpointerdown = () => { pb.paused = true; };
    stage.onpointerup = () => { setTimeout(() => { pb.paused = false; }, 3500); };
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
    if (countEl) countEl.textContent = `${list.length} قسم`;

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
        <button type="button" class="pr-drawer-item" data-drawer-action="most-viewed"><span>🔥 الأكثر مشاهدة</span></button>
        <button type="button" class="pr-drawer-item" data-drawer-action="favorites"><span>♥ قائمتي المفضلة</span></button>
        <button type="button" class="pr-drawer-item" data-drawer-action="live"><span>📡 البث المباشر LIVE</span></button>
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
    if (state.capsuleAutoCleanup) {
      state.capsuleAutoCleanup();
      state.capsuleAutoCleanup = null;
    }
    const viewport = $('prCapsulesViewport');
    if (!viewport || state.sections.length < 3) return;

    let paused = false;
    let rafId = null;
    let lastTs = 0;

    const pause = () => { paused = true; };
    const resume = () => { setTimeout(() => { paused = false; }, 1600); };

    viewport.addEventListener('pointerdown', pause, { passive: true });
    viewport.addEventListener('pointerup', resume, { passive: true });
    viewport.addEventListener('touchstart', pause, { passive: true });
    viewport.addEventListener('touchend', resume, { passive: true });
    viewport.addEventListener('mouseenter', pause);
    viewport.addEventListener('mouseleave', resume);

    const step = (ts) => {
      if (!lastTs) lastTs = ts;
      const dt = Math.min(40, ts - lastTs);
      lastTs = ts;
      if (!paused && !document.hidden && !$('prHomeView')?.classList.contains('pr-hidden')) {
        const maxScroll = viewport.scrollWidth - viewport.clientWidth;
        if (maxScroll > 20) {
          const before = viewport.scrollLeft;
          viewport.scrollLeft = before - (dt * 0.028);
          if (Math.abs(viewport.scrollLeft - before) < 0.05) {
            viewport.scrollLeft = 0;
          }
        }
      }
      rafId = requestAnimationFrame(step);
    };

    rafId = requestAnimationFrame(step);
    state.capsuleAutoCleanup = () => {
      if (rafId) cancelAnimationFrame(rafId);
      viewport.removeEventListener('pointerdown', pause);
      viewport.removeEventListener('pointerup', resume);
      viewport.removeEventListener('touchstart', pause);
      viewport.removeEventListener('touchend', resume);
      viewport.removeEventListener('mouseenter', pause);
      viewport.removeEventListener('mouseleave', resume);
    };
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
      return `
        <button type="button" class="pr-section-dir-card pr-cap-${i % 6}" data-open-section="${esc(sec.id)}" data-section-title="${esc(title)}">
          <span class="pr-section-dir-icon" aria-hidden="true">${getSectionIcon(sec)}</span>
          <span class="pr-section-dir-name">${esc(title)}</span>
          <span class="pr-section-dir-meta">${cnt > 0 ? `${cnt} عنصر` : 'تصفح القسم ←'}</span>
        </button>
      `;
    }).join('');
  }

  // =========================================================================
  // 4. Most Viewed ("🔥 الأكثر مشاهدة" — Horizontal Series & Movies Only)
  // =========================================================================
  function buildMediaCardHtml(item, { showNewBadge = true } = {}) {
    const poster = getItemPoster(item);
    const title = item.title || item.name || 'عنصر';
    const typeLabel = getItemTypeLabel(item);
    const views = Number(item.views || 0);
    const isNew = showNewBadge && Boolean(item.isNew);
    const metaParts = [];
    if (item.releaseYear) metaParts.push(String(item.releaseYear));
    if (item.sectionName) metaParts.push(item.sectionName);
    else if (typeLabel) metaParts.push(typeLabel);

    return `
      <button type="button" class="pr-media-card" data-open-item="${esc(item.id)}" data-item-type="${esc(item.type || '')}" data-item-title="${esc(title)}">
        <div class="pr-card-poster-wrap">
          <img src="${esc(poster)}" alt="${esc(title)}" class="pr-card-poster" loading="lazy" decoding="async" />
          <div class="pr-card-top-badges">
            ${isNew ? '<span class="pr-card-new-tag"><span class="pr-dot-glow"></span>NEW</span>' : '<span></span>'}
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
  }

  function renderMostViewed() {
    const wrap = $('prMostViewedWrap');
    const grid = $('prMostViewedGrid');
    if (!wrap || !grid) return;

    const cleanList = state.mostViewed.filter(isSeriesOrMovieTitle);
    if (!cleanList.length) {
      wrap.classList.add('pr-hidden');
      grid.textContent = '';
      return;
    }

    wrap.classList.remove('pr-hidden');
    grid.innerHTML = cleanList.slice(0, 16).map((item, idx) => (
      buildMediaCardHtml({ ...item, isNew: Boolean(item.isNew) || idx < 3 })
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

    if (!state.liveChannels.length) {
      track.innerHTML = `
        <button type="button" class="pr-live-chip" data-open-live-modal="1">
          <span class="pr-dot-red" aria-hidden="true"></span>
          <span>فتح مركز البث المباشر TV</span>
          <span class="pr-live-chip-tag">LIVE</span>
        </button>
      `;
      return;
    }

    track.innerHTML = state.liveChannels.slice(0, 14).map((ch) => `
      <button
        type="button"
        class="pr-live-chip"
        data-quick-live-id="${esc(ch.id)}"
        data-quick-live-url="${esc(ch.streamUrl || '')}"
        data-quick-live-name="${esc(ch.name || 'قناة بث')}"
      >
        <span class="pr-dot-red" aria-hidden="true"></span>
        <span>${esc(ch.name || 'قناة بث')}</span>
        <span class="pr-live-chip-tag">${esc(ch.category || 'LIVE')}</span>
      </button>
    `).join('');
  }

  // =========================================================================
  // Batched Home Shelves (/api/library/shelves)
  // =========================================================================
  async function loadHomeShelves() {
    const container = $('prShelvesContainer');
    if (!container || !state.sections.length) return;

    const topSections = state.sections.slice(0, 6);
    const ids = topSections.map((s) => s.id).filter(Boolean).join(',');
    if (!ids) return;

    try {
      const res = await apiGet(`/api/library/shelves?ids=${encodeURIComponent(ids)}&limit=10`, { useCache: true });
      const shelves = Array.isArray(res?.shelves) ? res.shelves : [];
      const nonEmpty = shelves.filter((sh) => Array.isArray(sh.items) && sh.items.length > 0);
      if (!nonEmpty.length) {
        container.textContent = '';
        return;
      }

      container.innerHTML = nonEmpty.map((sh) => {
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
              ${sh.items.map((it) => buildMediaCardHtml(it)).join('')}
            </div>
          </section>
        `;
      }).join('');
      bindFallbackImages(container);
    } catch (_e) {
      // Keep main sections & most viewed cleanly visible
    }
  }

  // =========================================================================
  // Real Browse View (Zero-Thrash Cache + Incremental Append)
  // =========================================================================
  async function openBrowse({ sectionId = null, itemId = null, filter = '', title = '', page = 1, append = false, fromHistory = false, scrollY = 0 } = {}) {
    if (state.browseAbort) {
      try { state.browseAbort.abort(); } catch (_e) {}
    }
    state.browseAbort = new AbortController();

    const params = new URLSearchParams();
    if (itemId) params.set('itemId', String(itemId));
    else if (sectionId) params.set('sectionId', String(sectionId));
    else if (filter) params.set('filter', String(filter));
    params.set('page', String(page));
    params.set('limit', '24');

    const reqUrl = `/api/library/browse?${params.toString()}`;
    const route = { view: 'browse', sectionId, itemId, filter, title: title || 'تصفح', q: '' };

    if (!append) {
      closeAllOverlaysSilently();
      showView('browse');
      setActiveBottomTab(filter === 'favorites' ? 'favorites' : (sectionId ? 'sections' : 'home'));
      if (!fromHistory) pushRouteHistory(route);
      else state.currentRoute = route;
      $('prBrowseTitle').textContent = title || 'تصفح';
      $('prBrowseCount').textContent = '';
      if (!peekRouteCache(reqUrl)) {
        $('prBrowseGrid').innerHTML = '<div class="pr-empty-note">جاري التحميل...</div>';
        state.browseCtx.signature = '';
      }
      $('prBrowseMoreWrap')?.classList.add('pr-hidden');
      restoreScroll(fromHistory ? (scrollY || state.scrollByHash.get(buildHash(route)) || 0) : 0);
    }

    try {
      const data = await apiGet(reqUrl, { useCache: page === 1 && filter !== 'favorites', signal: state.browseAbort.signal });
      const rawItems = Array.isArray(data.items) ? data.items : [];
      const items = filter === 'most_viewed_titles' ? rawItems.filter(isSeriesOrMovieTitle) : rawItems;

      const resolvedTitle = data.title || data.section?.name || data.folder?.title || title || 'تصفح';
      const nextItems = append ? state.browseCtx.items.concat(items) : items;
      const nextSig = buildBrowseSignature(nextItems);
      const isIdentical = !append && nextSig && nextSig === state.browseCtx.signature && $('prBrowseGrid')?.children.length === nextItems.length;

      state.browseCtx = {
        sectionId,
        itemId,
        filter,
        title: resolvedTitle,
        page,
        hasMore: Boolean(data.hasMore || (Number(data.total || 0) > page * 24)),
        items: nextItems,
        breadcrumbs: Array.isArray(data.breadcrumbs) ? data.breadcrumbs : [],
        parentTarget: data.parentTarget || null,
        signature: nextSig
      };

      $('prBrowseTitle').textContent = resolvedTitle;
      $('prBrowseCount').textContent = `${Number(data.total || nextItems.length)} عنصر`;
      renderBreadcrumbs(state.browseCtx.breadcrumbs);

      const grid = $('prBrowseGrid');
      if (!nextItems.length) {
        grid.innerHTML = `<div class="pr-empty-note">${filter === 'favorites' ? 'قائمتك المفضلة فارغة حالياً — اضغط «+ قائمتي» على أي عرض لإضافته.' : 'لا توجد عناصر متاحة في هذا القسم حالياً.'}</div>`;
      } else if (append) {
        const tmp = document.createElement('div');
        tmp.innerHTML = items.map((it) => buildMediaCardHtml(it)).join('');
        const frag = document.createDocumentFragment();
        while (tmp.firstChild) frag.appendChild(tmp.firstChild);
        grid.appendChild(frag);
      } else if (!isIdentical) {
        grid.innerHTML = nextItems.map((it) => buildMediaCardHtml(it)).join('');
      }
      bindFallbackImages(grid);

      $('prBrowseMoreWrap')?.classList.toggle('pr-hidden', !state.browseCtx.hasMore);

      if (sectionId && page === 1 && !append) {
        apiMutate(`/api/library/section/${encodeURIComponent(sectionId)}/view`, 'POST', {}).catch(() => {});
      }
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      $('prBrowseGrid').innerHTML = '<div class="pr-empty-note">تعذر تحميل المحتوى حالياً — حاول مرة أخرى.</div>';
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
      if (c.sectionId) {
        return `<button type="button" class="pr-crumb-btn" data-open-section="${esc(c.sectionId)}" data-section-title="${esc(c.label || c.title || 'قسم')}">${esc(c.label || c.title || 'قسم')}</button>`;
      }
      if (c.itemId) {
        return `<button type="button" class="pr-crumb-btn" data-open-item="${esc(c.itemId)}" data-item-type="folder" data-item-title="${esc(c.label || c.title || 'مجلد')}">${esc(c.label || c.title || 'مجلد')}</button>`;
      }
      return `<span class="pr-crumb-btn">${esc(c.label || c.title || '')}</span>`;
    }).join('');
  }

  // =========================================================================
  // Real Search View
  // =========================================================================
  async function runSearch(query) {
    const q = String(query || '').trim();
    const grid = $('prSearchResults');
    if (!grid) return;
    if (!q) {
      grid.innerHTML = '<div class="pr-empty-note">اكتب اسم فيلم أو مسلسل أو قسم للبحث.</div>';
      return;
    }
    grid.innerHTML = '<div class="pr-empty-note">جاري البحث...</div>';
    try {
      const res = await apiGet(`/api/library/browse?q=${encodeURIComponent(q)}&page=1&limit=30`);
      const items = Array.isArray(res.items) ? res.items : [];
      if (!items.length) {
        grid.innerHTML = `<div class="pr-empty-note">لا توجد نتائج مطابقة لـ «${esc(q)}».</div>`;
        return;
      }
      grid.innerHTML = items.map((it) => buildMediaCardHtml(it)).join('');
      bindFallbackImages(grid);
    } catch (_e) {
      grid.innerHTML = '<div class="pr-empty-note">تعذر إتمام البحث حالياً.</div>';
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

  function savePlaybackProgress(itemId, pos, dur) {
    if (!itemId || !Number.isFinite(pos) || pos < 3) return;
    state.progressMap.set(String(itemId), { positionSeconds: pos, durationSeconds: Number(dur || 0) });
    apiMutate('/api/playback/progress', 'POST', {
      itemId: Number(itemId),
      positionSeconds: Math.floor(pos),
      durationSeconds: Math.floor(dur || 0)
    }).catch(() => {});
  }

  async function openItemOrPlayer(itemId, knownType = '', titleHint = '') {
    if (!itemId) return;
    if (knownType === 'folder') {
      await openBrowse({ itemId, title: titleHint || 'المسلسل' });
      return;
    }
    try {
      const res = await apiGet(`/api/library/item/${encodeURIComponent(itemId)}`);
      const item = res.item;
      if (!item) return;

      if (item.type === 'folder' || item.kind === 'section') {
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

      $('prPlayerTitle').textContent = item.title || 'المشغّل المدمج';
      const meta = [];
      if (item.releaseYear) meta.push(item.releaseYear);
      if (item.fileSizeFormatted) meta.push(item.fileSizeFormatted);
      meta.push(`${formatViews(item.views || 0)} مشاهدة`);
      $('prPlayerMeta').textContent = meta.join(' • ');

      const stage = $('prPlayerStage');
      const dlBtn = $('prDownloadBtn');
      const fsBtn = $('prFsBtn');
      const qualityBar = $('prQualityBar');
      const videos = Array.isArray(item.movieAssets?.videos) ? item.movieAssets.videos : [];
      const subtitles = Array.isArray(item.movieAssets?.subtitles) ? item.movieAssets.subtitles : [];
      const streamUrl = (videos[0] && videos[0].streamUrl) || item.streamUrl || item.mediaUrl || '';
      const downloadUrl = (videos[0] && (videos[0].downloadUrl || videos[0].streamUrl)) || item.downloadUrl || '';

      if (dlBtn) {
        dlBtn.href = downloadUrl || '#';
        dlBtn.classList.toggle('pr-hidden', !downloadUrl || item.downloadAllowed === false);
      }

      const isVideo = item.type === 'video' || item.type === 'movie' || videos.length > 0 || /\.(mp4|mkv|webm|m3u8)$/i.test(streamUrl);
      if (fsBtn) fsBtn.classList.toggle('pr-hidden', !isVideo);

      if (qualityBar) {
        if (videos.length > 1) {
          qualityBar.classList.remove('pr-hidden');
          qualityBar.innerHTML = videos.map((v, idx) => (
            `<button type="button" class="pr-quality-chip ${idx === 0 ? 'is-active' : ''}" data-quality-idx="${idx}" data-quality-url="${esc(v.streamUrl || '')}">${esc(v.quality || v.label || `جودة ${idx + 1}`)}</button>`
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
        stage.innerHTML = `<video id="prActiveVideo" controls playsinline preload="metadata" src="${esc(streamUrl)}">${tracks}</video>`;
        const vid = $('prActiveVideo');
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
            savePlaybackProgress(item.id, vid.currentTime, vid.duration);
          }
        };
        const onPause = () => {
          if (vid.currentTime > 4) savePlaybackProgress(item.id, vid.currentTime, vid.duration);
        };
        const onEnded = () => {
          state.progressMap.delete(String(item.id));
          apiMutate(`/api/playback/progress/${encodeURIComponent(item.id)}`, 'DELETE').catch(() => {});
        };

        vid.addEventListener('loadedmetadata', onLoadedMeta);
        vid.addEventListener('timeupdate', onTimeUpdate);
        vid.addEventListener('pause', onPause);
        vid.addEventListener('ended', onEnded);

        state.playerCleanup = () => {
          if (vid.currentTime > 4 && !vid.ended) savePlaybackProgress(item.id, vid.currentTime, vid.duration);
          vid.removeEventListener('loadedmetadata', onLoadedMeta);
          vid.removeEventListener('timeupdate', onTimeUpdate);
          vid.removeEventListener('pause', onPause);
          vid.removeEventListener('ended', onEnded);
          try { vid.pause(); vid.removeAttribute('src'); vid.load(); } catch (_e) {}
        };
      } else if (item.type === 'audio' && streamUrl) {
        stage.innerHTML = `<div style="padding:18px; width:100%;"><audio controls src="${esc(streamUrl)}" style="width:100%;"></audio></div>`;
      } else if (item.type === 'image') {
        stage.innerHTML = `<img src="${esc(item.fullImageUrl || streamUrl || getItemPoster(item))}" alt="${esc(item.title || '')}" loading="lazy" decoding="async" />`;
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
      $('prFavBtn').textContent = isFav ? '✓ في قائمتي' : '+ قائمتي';

      const epList = $('prEpisodeList');
      epList.innerHTML = state.currentPlaylist.length > 1
        ? state.currentPlaylist.map((ep) => (
            `<button type="button" class="pr-ep-btn ${String(ep.id) === String(item.id) ? 'is-current' : ''}" data-play-ep="${esc(ep.id)}">
              <span>${esc(ep.title || ep.name || 'حلقة')}</span>
              <span>▶</span>
            </button>`
          )).join('')
        : '';

      $('prPlayerModal')?.classList.remove('pr-hidden');
      pushOverlay('player', () => closePlayerModal(true));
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
    clearContainerMedia($('prPlayerStage'));
    if ($('prEpisodeList')) $('prEpisodeList').textContent = '';
    if ($('prQualityBar')) {
      $('prQualityBar').textContent = '';
      $('prQualityBar').classList.add('pr-hidden');
    }
    const modal = $('prPlayerModal');
    const wasOpen = modal && !modal.classList.contains('pr-hidden');
    if (modal) modal.classList.add('pr-hidden');
    if (wasOpen) popOverlay('player', fromPopstate);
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
        <span class="pr-badge-live pr-badge-sm">LIVE</span>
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
    if (state.currentAnnouncement) return;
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

      if (buttonEl) {
        buttonEl.classList.toggle('is-saved', isFav);
        buttonEl.textContent = isFav ? '✓ في قائمتي' : '+ قائمتي';
      }
      document.querySelectorAll(`[data-hero-fav="${CSS.escape(String(itemId))}"]`).forEach((btn) => {
        btn.classList.toggle('is-saved', isFav);
        btn.textContent = isFav ? '✓ في قائمتي' : '+ قائمتي';
      });
      if (state.currentItem && String(state.currentItem.id) === String(itemId) && $('prFavBtn')) {
        $('prFavBtn').textContent = isFav ? '✓ في قائمتي' : '+ قائمتي';
      }
      showToast(isFav ? 'تمت الإضافة إلى قائمتي المفضلة' : 'تمت الإزالة من قائمتي المفضلة');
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
      const q = String($('prSearchInput')?.value || '').trim();
      pushRouteHistory({ view: 'search', sectionId: null, itemId: null, filter: '', title: 'البحث', q }, { replace: true });
      runSearch(q);
    });

    $('prSectionsAllBtn')?.addEventListener('click', () => openSectionsDirectory());
    $('prSectionsBackBtn')?.addEventListener('click', () => goHome());
    $('prSearchBackBtn')?.addEventListener('click', () => goHome());
    $('prMostViewedAllBtn')?.addEventListener('click', () => openBrowse({ filter: 'most_viewed_titles', title: '🔥 الأكثر مشاهدة' }));
    $('prQuickLiveAllBtn')?.addEventListener('click', () => openLiveModal());

    $('prBackBtn')?.addEventListener('click', () => {
      if (state.navDepth > 0) {
        try { history.back(); return; } catch (_e) {}
      }
      const pt = state.browseCtx.parentTarget;
      if (pt && pt.itemId) openBrowse({ itemId: pt.itemId, title: pt.title || 'رجوع' });
      else if (pt && pt.sectionId) openBrowse({ sectionId: pt.sectionId, title: pt.title || 'القسم' });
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
    });

    // Player Modal Controls & Multi-Quality Switcher
    $('prPlayerCloseBtn')?.addEventListener('click', () => closePlayerModal(false));
    $('prPlayerModal')?.addEventListener('click', (ev) => {
      if (ev.target === $('prPlayerModal')) closePlayerModal(false);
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
      vid.src = btn.dataset.qualityUrl;
      vid.addEventListener('loadedmetadata', () => {
        try { vid.currentTime = curT; } catch (_e) {}
        if (!wasPaused) vid.play().catch(() => {});
      }, { once: true });
      $('prQualityBar').querySelectorAll('.pr-quality-chip').forEach((c) => c.classList.toggle('is-active', c === btn));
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
          if (top) top.closeFn(false);
        }
        setSearchBarOpen(false);
      }
    });

    const handleHistoryNavigation = (ev) => {
      if (state.suppressNextPop) {
        state.suppressNextPop = false;
        return;
      }
      if (state.navDepth > 0) state.navDepth -= 1;

      if (state.overlayStack.length) {
        const top = state.overlayStack.pop();
        try { top.closeFn(true); } catch (_e) {}
        return;
      }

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
  // Bootstrap Real Data
  // =========================================================================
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

    const [cfg, secRes, mvRes, featRes, liveRes, favRes, progRes, notifRes] = await Promise.all([
      apiGet('/api/public/config').catch(() => ({})),
      apiGet('/api/library/sections', { useCache: true }).catch(() => ({ sections: [] })),
      apiGet('/api/library/browse?filter=most_viewed_titles&page=1&limit=16', { useCache: true }).catch(() => ({ items: [] })),
      apiGet('/api/library/browse?filter=featured&page=1&limit=8', { useCache: true }).catch(() => ({ items: [] })),
      apiGet('/api/live', { useCache: true }).catch(() => ({ channels: [] })),
      apiGet('/api/favorites').catch(() => ({ items: [] })),
      apiGet('/api/playback/progress').catch(() => ({ items: [] })),
      apiGet('/api/notifications/bootstrap').catch(() => ({ notifications: [], unreadCount: 0, announcements: [] }))
    ]);

    if (cfg && cfg.showLiveButton === false) {
      $('prTopLiveBtn')?.classList.add('pr-hidden');
    }
    if (cfg && cfg.siteName) {
      const parts = String(cfg.siteName).trim().split(/\s+/).filter(Boolean);
      if (parts.length >= 2 && $('prBrandLine1') && $('prBrandLine2')) {
        $('prBrandLine1').textContent = parts[0];
        $('prBrandLine2').textContent = parts.slice(1).join(' ');
      }
    }
    if (cfg && cfg.promoBanners) {
      state.promoBanners.enabled = cfg.promoBanners.enabled !== false;
      state.promoBanners.intervalSec = Number(cfg.promoBanners.intervalSec || 5);
      state.promoBanners.slides = Array.isArray(cfg.promoBanners.slides) ? cfg.promoBanners.slides : [];
    }

    state.sections = Array.isArray(secRes?.sections) ? secRes.sections : [];
    state.mostViewed = Array.isArray(mvRes?.items) ? mvRes.items.filter(isSeriesOrMovieTitle) : [];
    state.liveChannels = Array.isArray(liveRes?.channels) ? liveRes.channels : [];

    const favItems = Array.isArray(favRes?.items) ? favRes.items : [];
    favItems.forEach((f) => state.favorites.add(String(f.id || f.itemId)));

    const progItems = Array.isArray(progRes?.items) ? progRes.items : [];
    progItems.forEach((p) => state.progressMap.set(String(p.itemId || p.id), p));

    state.notifications = Array.isArray(notifRes?.notifications)
      ? notifRes.notifications
      : (Array.isArray(notifRes?.items) ? notifRes.items : []);
    updateNotifBadge(notifRes?.unreadCount || 0);

    const featuredItems = (Array.isArray(featRes?.items) ? featRes.items : []).filter(isSeriesOrMovieTitle);
    const seenHero = new Set();
    state.heroSlides = [];
    for (const it of [...featuredItems, ...state.mostViewed]) {
      const key = String(it.id);
      if (seenHero.has(key)) continue;
      seenHero.add(key);
      state.heroSlides.push(it);
      if (state.heroSlides.length >= 6) break;
    }

    renderStoriesStrip();
    renderHeroCarousel();
    renderPromoBanners();
    renderMainSections();
    renderMostViewed();
    renderQuickLiveStrip();
    loadHomeShelves();

    if (Array.isArray(notifRes?.announcements) && notifRes.announcements.length > 0) {
      setTimeout(() => enqueueAnnouncements(notifRes.announcements), 700);
    }

    state.annPollTimer = setInterval(async () => {
      if (document.hidden) return;
      try {
        const activeRes = await apiGet('/api/announcements/active');
        if (Array.isArray(activeRes?.announcements) && activeRes.announcements.length > 0) {
          enqueueAnnouncements(activeRes.announcements);
        }
      } catch (_e) {}
    }, 60000);

    if (initialRoute.view === 'sections') openSectionsDirectory({ fromHistory: true });
    else if (initialRoute.view === 'search') openSearchView(initialRoute.q, { fromHistory: true });
    else if (initialRoute.view === 'browse') openBrowse({ ...initialRoute, fromHistory: true });
  }

  window.AlkamelPrismTheme = {
    id: THEME_ID,
    stage: 3,
    goHome,
    openBrowse,
    openLiveModal,
    openItemOrPlayer,
    closeAnnouncementModal
  };

  init();
})();
