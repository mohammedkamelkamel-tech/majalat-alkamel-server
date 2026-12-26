'use strict';

/**
 * استراحة الكامل — منطق الواجهة الرئيسية
 * متصل فعلياً بخادم استراحة الكامل المحلي دون أي محتوى تجريبي وهمي.
 */
(() => {
  const THEME_STORAGE_KEY = 'alkamel_magazine_theme';
  const DEVICE_ID_STORAGE_KEY = 'alkamel_device_client_id';
  const LOCAL_PROGRESS_STORAGE_KEY = 'alkamel_playback_progress_v1';
  const VOLUME_STORAGE_KEY = 'alkamel_player_volume';
  const MUTED_STORAGE_KEY = 'alkamel_player_muted';

  const state = {
    config: {
      siteName: 'استراحة الكامل',
      siteSubtitle: 'المكتبة المحلية',
      configuredUrl: 'http://10.10.10.10:3000',
      defaultTheme: 'dark',
      showLiveButton: true,
      showNewBadge: true,
      showViewsCounter: true,
      termsText: '',
      news: []
    },
    sections: [],
    pinnedFeatured: [],
    recentlyWatched: [],
    mostViewed: [],
    favoriteIds: new Set(),
    facets: { sections: [], categories: [], years: [] },
    searchElapsedMs: null,
    route: {
      mode: 'root', // 'root' | 'section' | 'item' | 'exclusive' | 'featured' | 'favorites' | 'recent' | 'most_viewed' | 'search'
      sectionId: null,
      itemId: null,
      filter: 'all',
      q: '',
      category: '',
      year: '',
      type: ''
    },
    sort: 'default', // 'default' | 'name' | 'date' | 'newest' | 'views' | 'year'
    parentTarget: null,
    breadcrumbs: [{ kind: 'root', id: null, title: 'المكتبة' }],
    items: [],
    progressMap: {},
    activePlayerCleanup: null,
    activeSectionId: null,
    activeLeafSectionId: null,
    articleFontScale: 1,
    activeRequestToken: 0,
    searchTimer: null,
    suggestTimer: null,
    suggestToken: 0,
    activeSuggestIndex: -1,
    activeSuggestions: [],
    sectionSearchTimer: null,
    toastTimer: null,
    user: null,
    accountTab: 'profile',
    pendingAvatarDataUrl: '',
    pagination: { page: 1, limit: 16, total: 0, totalPages: 1, hasMore: false },
    loadingMore: false,
    loadMoreObserver: null
  };
  function getBrowsePageSize() {
    return window.innerWidth <= 768 ? 16 : 24;
  }
  const cardElementDataMap = new WeakMap();

  function clearGridContainer(container) {
    if (!container) return;
    const imgs = container.querySelectorAll('img');
    for (let i = 0; i < imgs.length; i += 1) {
      imgs[i].onload = null;
      imgs[i].onerror = null;
      imgs[i].removeAttribute('src');
    }
    container.replaceChildren();
  }

  // DOM References
  const el = {
    metaThemeColor: document.getElementById('metaThemeColor'),
    brandHomeLink: document.getElementById('brandHomeLink'),
    brandTitle: document.getElementById('brandTitle'),
    brandSubtitle: document.getElementById('brandSubtitle'),
    footerSiteName: document.getElementById('footerSiteName'),
    drawerBrandTitle: document.getElementById('drawerBrandTitle'),
    drawerServerUrl: document.getElementById('drawerServerUrl'),
    sidebarServerUrl: document.getElementById('sidebarServerUrl'),

    topLiveNavBtn: document.getElementById('topLiveNavBtn'),
    topLiveActionBtn: document.getElementById('topLiveActionBtn'),
    topLiveBadge: document.getElementById('topLiveBadge'),
    sidebarLiveBtn: document.getElementById('sidebarLiveBtn'),
    drawerLiveBtn: document.getElementById('drawerLiveBtn'),
    homeSectionsHeader: document.getElementById('homeSectionsHeader'),
    homeSectionsCountChip: document.getElementById('homeSectionsCountChip'),
    homeFiltersToggleBtn: document.getElementById('homeFiltersToggleBtn'),
    filtersToggleBtn: document.getElementById('filtersToggleBtn'),
    sidebarFavCount: document.getElementById('sidebarFavCount'),
    drawerFavCount: document.getElementById('drawerFavCount'),

    themeToggleBtn: document.getElementById('themeToggleBtn'),
    themeIconSun: document.getElementById('themeIconSun'),
    themeIconMoon: document.getElementById('themeIconMoon'),

    globalSearchInput: document.getElementById('globalSearchInput'),
    globalSearchClear: document.getElementById('globalSearchClear'),
    globalSearchSuggestions: document.getElementById('globalSearchSuggestions'),
    mobileSearchToggle: document.getElementById('mobileSearchToggle'),
    mobileSearchBar: document.getElementById('mobileSearchBar'),
    mobileSearchInput: document.getElementById('mobileSearchInput'),
    mobileSearchClear: document.getElementById('mobileSearchClear'),
    mobileSearchSuggestions: document.getElementById('mobileSearchSuggestions'),

    searchFiltersBar: document.getElementById('searchFiltersBar'),
    filterSectionSelect: document.getElementById('filterSectionSelect'),
    filterCategorySelect: document.getElementById('filterCategorySelect'),
    filterYearSelect: document.getElementById('filterYearSelect'),
    filterTypeSelect: document.getElementById('filterTypeSelect'),
    resetSearchFiltersBtn: document.getElementById('resetSearchFiltersBtn'),
    searchSpeedBadge: document.getElementById('searchSpeedBadge'),

    sectionSearchBar: document.getElementById('sectionSearchBar'),
    sectionSearchInput: document.getElementById('sectionSearchInput'),
    sectionSearchClear: document.getElementById('sectionSearchClear'),
    sectionSearchScopeLabel: document.getElementById('sectionSearchScopeLabel'),

    recentWatchedSection: document.getElementById('recentWatchedSection'),
    recentCountChip: document.getElementById('recentCountChip'),
    recentWatchedGrid: document.getElementById('recentWatchedGrid'),

    mostViewedSection: document.getElementById('mostViewedSection'),
    mostViewedCountChip: document.getElementById('mostViewedCountChip'),
    mostViewedGrid: document.getElementById('mostViewedGrid'),

    pinnedFeaturedSection: document.getElementById('pinnedFeaturedSection'),
    pinnedCountChip: document.getElementById('pinnedCountChip'),
    pinnedFeaturedGrid: document.getElementById('pinnedFeaturedGrid'),

    newsBar: document.getElementById('newsBar'),
    newsBarText: document.getElementById('newsBarText'),

    mobileMenuBtn: document.getElementById('mobileMenuBtn'),
    closeDrawerBtn: document.getElementById('closeDrawerBtn'),
    drawerBackdrop: document.getElementById('drawerBackdrop'),
    mobileDrawer: document.getElementById('mobileDrawer'),

    sidebarSectionsCount: document.getElementById('sidebarSectionsCount'),
    drawerSectionsCount: document.getElementById('drawerSectionsCount'),
    desktopSectionsList: document.getElementById('desktopSectionsList'),
    mobileDrawerSectionsList: document.getElementById('mobileDrawerSectionsList'),
    mobileSectionsStrip: document.getElementById('mobileSectionsStrip'),

    backBtn: document.getElementById('backBtn'),
    clearRecentBtn: document.getElementById('clearRecentBtn'),
    refreshLibraryBtn: document.getElementById('refreshLibraryBtn'),
    viewTitle: document.getElementById('viewTitle'),
    itemsCountBadge: document.getElementById('itemsCountBadge'),
    breadcrumbsNav: document.getElementById('breadcrumbsNav'),
    cardsGrid: document.getElementById('cardsGrid'),
    loadMoreWrap: document.getElementById('loadMoreWrap'),
    loadMoreMeta: document.getElementById('loadMoreMeta'),
    loadMoreBtn: document.getElementById('loadMoreBtn'),
    loadMoreSentinel: document.getElementById('loadMoreSentinel'),

    playerModal: document.getElementById('playerModal'),
    playerModalTitle: document.getElementById('playerModalTitle'),
    playerModalMeta: document.getElementById('playerModalMeta'),
    playerPrevTopBtn: document.getElementById('playerPrevTopBtn'),
    playerNextTopBtn: document.getElementById('playerNextTopBtn'),
    playerStage: document.getElementById('playerStage'),
    playerInfoCard: document.getElementById('playerInfoCard'),
    playerMovieControls: document.getElementById('playerMovieControls'),
    playerActions: document.getElementById('playerActions'),
    playerDescription: document.getElementById('playerDescription'),
    playerSiblingsWrap: document.getElementById('playerSiblingsWrap'),
    playerSiblingsList: document.getElementById('playerSiblingsList'),

    liveModal: document.getElementById('liveModal'),
    livePlayerWrap: document.getElementById('livePlayerWrap'),
    liveChannelsGrid: document.getElementById('liveChannelsGrid'),

    articleModal: document.getElementById('articleModal'),
    articleModalTitle: document.getElementById('articleModalTitle'),
    articleModalMeta: document.getElementById('articleModalMeta'),
    articleBody: document.getElementById('articleBody'),
    articleDownloadBtn: document.getElementById('articleDownloadBtn'),
    fontMinusBtn: document.getElementById('fontMinusBtn'),
    fontResetBtn: document.getElementById('fontResetBtn'),
    fontPlusBtn: document.getElementById('fontPlusBtn'),

    imageModal: document.getElementById('imageModal'),
    imageModalTitle: document.getElementById('imageModalTitle'),
    imageModalMeta: document.getElementById('imageModalMeta'),
    imagePrevBtn: document.getElementById('imagePrevBtn'),
    imageNextBtn: document.getElementById('imageNextBtn'),
    imageViewerToolbar: document.getElementById('imageViewerToolbar'),
    imageModalStage: document.getElementById('imageModalStage'),
    imageModalDesc: document.getElementById('imageModalDesc'),
    imageModalActions: document.getElementById('imageModalActions'),

    utilityModal: document.getElementById('utilityModal'),
    utilityModalTitle: document.getElementById('utilityModalTitle'),
    utilityModalBody: document.getElementById('utilityModalBody'),

    userAccountBtn: document.getElementById('userAccountBtn'),
    userAccountAvatar: document.getElementById('userAccountAvatar'),
    userAccountLabel: document.getElementById('userAccountLabel'),

    loginModal: document.getElementById('loginModal'),
    loginForm: document.getElementById('loginForm'),
    loginUsername: document.getElementById('loginUsername'),
    loginPassword: document.getElementById('loginPassword'),
    loginRemember: document.getElementById('loginRemember'),
    loginSubmitBtn: document.getElementById('loginSubmitBtn'),
    loginErrorBox: document.getElementById('loginErrorBox'),

    accountModal: document.getElementById('accountModal'),
    accountModalSubtitle: document.getElementById('accountModalSubtitle'),
    accountHero: document.getElementById('accountHero'),
    accountTabsBar: document.getElementById('accountTabsBar'),
    accountTabBody: document.getElementById('accountTabBody'),

    downloadManagerTray: document.getElementById('downloadManagerTray'),
    downloadTrayToggle: document.getElementById('downloadTrayToggle'),
    downloadTrayCollapseBtn: document.getElementById('downloadTrayCollapseBtn'),
    downloadTrayCount: document.getElementById('downloadTrayCount'),
    downloadTrayList: document.getElementById('downloadTrayList'),
    downloadTrayClearBtn: document.getElementById('downloadTrayClearBtn'),

    toast: document.getElementById('toast')
  };

  // ========================================================================
  // Helpers: Device ID, Playback Progress, API, Icons, Gradients, Toast
  // ========================================================================
  function getClientDeviceId() {
    try {
      let existing = localStorage.getItem(DEVICE_ID_STORAGE_KEY);
      if (existing && /^[a-zA-Z0-9_-]{8,64}$/.test(existing)) return existing;
      const randBytes = new Uint8Array(12);
      if (window.crypto && typeof window.crypto.getRandomValues === 'function') {
        window.crypto.getRandomValues(randBytes);
      } else {
        for (let i = 0; i < randBytes.length; i += 1) randBytes[i] = Math.floor(Math.random() * 256);
      }
      const hex = Array.from(randBytes, (b) => b.toString(16).padStart(2, '0')).join('');
      existing = `dev_${hex}`;
      localStorage.setItem(DEVICE_ID_STORAGE_KEY, existing);
      return existing;
    } catch (_e) {
      return '';
    }
  }

  function readLocalProgressMap() {
    try {
      const raw = localStorage.getItem(LOCAL_PROGRESS_STORAGE_KEY);
      const parsed = raw ? JSON.parse(raw) : {};
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (_e) {
      return {};
    }
  }

  function writeLocalProgressEntry(itemId, entry) {
    try {
      const map = readLocalProgressMap();
      if (!entry) delete map[String(itemId)];
      else map[String(itemId)] = entry;
      localStorage.setItem(LOCAL_PROGRESS_STORAGE_KEY, JSON.stringify(map));
    } catch (_e) {
      // ignore storage quota errors
    }
  }

  function formatPlayerTime(totalSeconds) {
    const secs = Math.max(0, Math.floor(Number(totalSeconds) || 0));
    const hrs = Math.floor(secs / 3600);
    const mins = Math.floor((secs % 3600) / 60);
    const rem = secs % 60;
    const pad = (n) => String(n).padStart(2, '0');
    return hrs > 0 ? `${hrs}:${pad(mins)}:${pad(rem)}` : `${pad(mins)}:${pad(rem)}`;
  }

  function createPlayerSvg(name) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2.1');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');

    const addPath = (d, fillVal = null) => {
      const p = document.createElementNS(ns, 'path');
      p.setAttribute('d', d);
      if (fillVal) p.setAttribute('fill', fillVal);
      svg.appendChild(p);
    };

    if (name === 'play') {
      addPath('M7 4.5v15l12-7.5-12-7.5z', 'currentColor');
    } else if (name === 'pause') {
      addPath('M6 4h4v16H6zM14 4h4v16h-4z', 'currentColor');
    } else if (name === 'prev') {
      addPath('M19 20L9 12l10-8v16zM5 19V5');
    } else if (name === 'next') {
      addPath('M5 4l10 8-10 8V4zM19 5v14');
    } else if (name === 'vol-on') {
      addPath('M11 5L6 9H2v6h4l5 4V5z');
      addPath('M15.54 8.46a5 5 0 0 1 0 7.07');
      addPath('M19.07 4.93a10 10 0 0 1 0 14.14');
    } else if (name === 'vol-mute') {
      addPath('M11 5L6 9H2v6h4l5 4V5z');
      addPath('M23 9l-6 6M17 9l6 6');
    } else if (name === 'cc') {
      addPath('M3 6h18v12H3z');
      addPath('M10.5 10.2a2.2 2.2 0 1 0 0 3.6M16.5 10.2a2.2 2.2 0 1 0 0 3.6');
    } else if (name === 'hd') {
      addPath('M3 6h18v12H3z');
      addPath('M7 9v6M11 9v6M7 12h4M14.5 9v6h1.8a2.5 2.5 0 0 0 0-6h-1.8z');
    } else if (name === 'fullscreen') {
      addPath('M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3m0 18h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3');
    } else if (name === 'fullscreen-exit') {
      addPath('M8 3v3a2 2 0 0 1-2 2H3m18 0h-3a2 2 0 0 1-2-2V3m0 18v-3a2 2 0 0 1 2-2h3M3 16h3a2 2 0 0 1 2 2v3');
    } else if (name === 'alert') {
      addPath('M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z');
      addPath('M12 9v4M12 17h.01');
    } else if (name === 'seek-back') {
      addPath('M11 17l-5-5 5-5M18 17l-5-5 5-5');
    } else if (name === 'seek-fwd') {
      addPath('M13 17l5-5-5-5M6 17l5-5-5-5');
    }
    return svg;
  }

  async function apiFetch(url, options = {}) {
    const devId = getClientDeviceId();
    const baseHeaders = {
      Accept: 'application/json',
      'X-Requested-With': 'XMLHttpRequest'
    };
    if (devId) baseHeaders['X-Alkamel-Device'] = devId;
    const res = await fetch(url, {
      credentials: 'same-origin',
      ...options,
      headers: { ...baseHeaders, ...(options.headers || {}) }
    });
    const text = await res.text();
    let data = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch (_err) {
      data = {};
    }
    if (!res.ok) {
      const err = new Error(data.message || data.error || `خطأ في الاتصال (${res.status})`);
      err.status = res.status;
      err.code = data.error || '';
      throw err;
    }
    return data;
  }

  function showToast(message) {
    if (!el.toast) return;
    el.toast.textContent = message;
    el.toast.classList.add('show');
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => {
      el.toast.classList.remove('show');
    }, 3000);
  }

  function formatNumber(n) {
    const num = Number(n || 0);
    if (!Number.isFinite(num)) return '0';
    return num.toLocaleString('ar-EG');
  }

  function toAbsoluteUrl(url) {
    if (!url) return '';
    try {
      const parsed = new URL(String(url), window.location.origin);
      // Ensure non-ASCII / Arabic path segments are safely percent-encoded without double-encoding
      parsed.pathname = parsed.pathname
        .split('/')
        .map((seg) => {
          if (!seg) return '';
          try {
            return encodeURIComponent(decodeURIComponent(seg));
          } catch (_e) {
            return encodeURIComponent(seg);
          }
        })
        .join('/');
      return parsed.href;
    } catch (_e) {
      return String(url);
    }
  }

  function appendRetryParam(url) {
    if (!url) return '';
    try {
      const parsed = new URL(toAbsoluteUrl(url));
      parsed.searchParams.set('_r', String(Date.now()));
      return parsed.href;
    } catch (_e) {
      const sep = String(url).includes('?') ? '&' : '?';
      return `${url}${sep}_r=${Date.now()}`;
    }
  }

  function resolveGradientClass(gradientStr) {
    const g = String(gradientStr || '').toLowerCase();
    if (g.includes('emerald') || g.includes('green')) return 'grad-emerald';
    if (g.includes('amber') || g.includes('yellow') || g.includes('orange')) return 'grad-amber';
    if (g.includes('rose') || g.includes('red') || g.includes('pink')) return 'grad-rose';
    if (g.includes('indigo') || g.includes('blue')) return 'grad-indigo';
    if (g.includes('teal') || g.includes('cyan')) return 'grad-teal';
    if (g.includes('purple') || g.includes('violet')) return 'grad-purple';
    if (g.includes('sky')) return 'grad-sky';
    return 'grad-slate';
  }

  function isSafeHttpUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return false;
    try {
      const parsed = new URL(rawUrl.trim());
      return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch (_e) {
      return false;
    }
  }

  function createSvgIcon(type) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');

    const paths = {
      video: ['M5 5h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2Z', 'M10 9l5 3-5 3V9Z'],
      movie: ['M4 6h16v12H4z', 'M8 6v12', 'M16 6v12', 'M4 10h4', 'M16 10h4', 'M4 14h4', 'M16 14h4'],
      movies: ['M4 6h16v12H4z', 'M8 6v12', 'M16 6v12', 'M4 10h4', 'M16 10h4', 'M4 14h4', 'M16 14h4'],
      film: ['M4 6h16v12H4z', 'M8 6v12', 'M16 6v12', 'M4 10h4', 'M16 10h4', 'M4 14h4', 'M16 14h4'],
      series: ['M3 6h18v11H3z', 'M8 20h8', 'M12 17v3', 'M10 9.5l4.5 2.5-4.5 2.5v-5Z'],
      audio: ['M9 18V6l11-2v12', 'M6 18a3 3 0 1 0 3-3 3 3 0 0 0-3 3Z', 'M17 16a3 3 0 1 0 3-3 3 3 0 0 0-3 3Z'],
      article: ['M6 3h9l5 5v13a1 1 0 0 1-1 1H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z', 'M14 3v5h5', 'M8 13h8', 'M8 17h6'],
      book: ['M4 19.5A2.5 2.5 0 0 1 6.5 17H20', 'M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z'],
      download: ['M12 4v11', 'M7 10l5 5 5-5', 'M5 20h14'],
      file: ['M13 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z', 'M13 2v7h7'],
      image: ['M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5Z', 'M8.5 10a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3Z', 'M21 15l-5-5L5 21'],
      link: ['M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71', 'M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71'],
      apps: ['M4 4h6v6H4z', 'M14 4h6v6h-6z', 'M4 14h6v6H4z', 'M14 14h6v6h-6z'],
      newspaper: ['M4 22h16a2 2 0 0 0 2-2V4a2 2 0 0 0-2-2H8a2 2 0 0 0-2 2v16a2 2 0 0 1-2 2Zm0 0a2 2 0 0 1-2-2v-9c0-1.1.9-2 2-2h2', 'M10 6h8', 'M10 10h8', 'M10 14h4'],
      sport: ['M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20Z', 'M12 7l4 3-1.5 5h-5L8 10l4-3Z'],
      mosque: ['M12 3c-2.5 2-4 4.5-4 7h8c0-2.5-1.5-5-4-7Z', 'M4 21V11h16v10', 'M9 21v-5a3 3 0 0 1 6 0v5'],
      graduation: ['M22 10l-10-5L2 10l10 5 10-5Z', 'M6 12v5c0 1.7 2.7 3 6 3s6-1.3 6-3v-5'],
      gamepad: ['M6 12h4', 'M8 10v4', 'M15 13h.01', 'M18 11h.01', 'M4 9a4 4 0 0 1 4-4h8a4 4 0 0 1 4 4l1 6a3 3 0 0 1-5 2l-2-2h-4l-2 2a3 3 0 0 1-5-2l1-6Z'],
      globe: ['M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20Z', 'M2 12h20', 'M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10Z'],
      star: ['M12 3l2.6 5.4 6 .9-4.3 4.2 1 6-5.3-2.8-5.3 2.8 1-6-4.3-4.2 6-.9L12 3Z'],
      eye: ['M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6-10-6-10-6Z', 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z'],
      folder: ['M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z']
    };

    const key = paths[type] ? type : 'folder';
    for (const d of paths[key]) {
      const p = document.createElementNS(ns, 'path');
      p.setAttribute('d', d);
      svg.appendChild(p);
    }
    return svg;
  }

  function iconKeyForSection(section) {
    const explicit = String(section.icon || '').trim().toLowerCase();
    const validExplicit = [
      'folder', 'film', 'movies', 'series', 'video', 'audio', 'book', 'article',
      'apps', 'image', 'link', 'file', 'download', 'newspaper', 'sport', 'mosque',
      'graduation', 'gamepad', 'globe', 'star'
    ];
    if (explicit && validExplicit.includes(explicit) && explicit !== 'folder') {
      return explicit;
    }
    const t = String(section.sectionType || explicit || '').toLowerCase();
    if (t.includes('movie') || t.includes('film')) return 'movies';
    if (t.includes('series') || t.includes('tv')) return 'series';
    if (t.includes('audio') || t.includes('islam') || t.includes('quran')) return 'audio';
    if (t.includes('article') || t.includes('book') || t.includes('doc')) return 'article';
    if (t.includes('gallery') || t.includes('image') || t.includes('photo')) return 'image';
    if (t.includes('link')) return 'link';
    if (t.includes('file')) return 'file';
    if (t.includes('app') || t.includes('game') || t.includes('download')) return 'apps';
    return explicit || 'folder';
  }

  // ========================================================================
  // Theme Management (Dark / Light)
  // ========================================================================
  function applyTheme(theme, persist = false) {
    const normalized = theme === 'light' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', normalized);
    if (el.metaThemeColor) {
      el.metaThemeColor.setAttribute('content', normalized === 'light' ? '#f4f7fb' : '#080d18');
    }
    if (el.themeIconSun && el.themeIconMoon) {
      el.themeIconSun.classList.toggle('hidden', normalized === 'light');
      el.themeIconMoon.classList.toggle('hidden', normalized !== 'light');
    }
    if (el.themeToggleBtn) {
      el.themeToggleBtn.setAttribute(
        'aria-label',
        normalized === 'light' ? 'التبديل إلى الوضع الداكن' : 'التبديل إلى الوضع الفاتح'
      );
    }
    if (persist) {
      try {
        localStorage.setItem(THEME_STORAGE_KEY, normalized);
      } catch (_e) { /* ignore storage errors */ }
    }
  }

  function initTheme(defaultFromServer) {
    let saved = null;
    try {
      saved = localStorage.getItem(THEME_STORAGE_KEY);
    } catch (_e) { /* ignore */ }
    applyTheme(saved || defaultFromServer || 'dark', false);
  }

  function toggleTheme() {
    const current = document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
    const next = current === 'light' ? 'dark' : 'light';
    applyTheme(next, true);
    syncUserPreference({ theme: next });
    showToast(next === 'light' ? 'تم تفعيل الوضع الفاتح' : 'تم تفعيل الوضع الداكن');
  }

  // ========================================================================
  // Drawer & Mobile Search Controls
  // ========================================================================
  function setDrawerOpen(open, fromPopstate = false) {
    const wasOpen = el.mobileDrawer.classList.contains('open');
    el.mobileDrawer.classList.toggle('open', open);
    el.drawerBackdrop.classList.toggle('open', open);
    el.mobileDrawer.setAttribute('aria-hidden', String(!open));
    el.mobileMenuBtn.setAttribute('aria-expanded', String(open));
    document.body.style.overflow = open ? 'hidden' : '';
    if (open && !wasOpen) {
      pushOverlayHistory('mobileDrawer', () => setDrawerOpen(false, true));
    } else if (!open && wasOpen) {
      popOverlayHistory('mobileDrawer', fromPopstate);
    }
  }

  function setMobileSearchOpen(open) {
    el.mobileSearchBar.classList.toggle('hidden', !open);
    el.mobileSearchToggle.classList.toggle('is-active', open);
    el.mobileSearchToggle.setAttribute('aria-expanded', String(open));
    if (open) {
      el.mobileSearchInput.focus();
    }
  }

  // ========================================================================
  // Dynamic Sections Rendering (Desktop Sidebar + Mobile Drawer + Quick Strip)
  // Extensible: automatically renders any section added later in /admin/sections
  // ========================================================================
  function countSectionTreeNodes(nodes) {
    let total = 0;
    for (const s of nodes || []) {
      total += 1;
      if (Array.isArray(s.children) && s.children.length) {
        total += countSectionTreeNodes(s.children);
      }
    }
    return total;
  }

  let lastRenderedSectionsSig = '';

  function computeSectionsSignature(list) {
    if (!Array.isArray(list) || !list.length) return 'empty';
    return list.map((s) => `${s.id}:${s.title || ''}:${Number(s.childCount || 0)}:[${computeSectionsSignature(s.children || [])}]`).join('|');
  }

  function renderDynamicSections(forceRebuild = false) {
    const sections = state.sections || [];
    const sig = computeSectionsSignature(sections);
    if (!forceRebuild && sig === lastRenderedSectionsSig && lastRenderedSectionsSig !== '') {
      syncActiveNavHighlights();
      return;
    }
    lastRenderedSectionsSig = sig;

    const countLabel = String(countSectionTreeNodes(sections));
    if (el.sidebarSectionsCount) el.sidebarSectionsCount.textContent = countLabel;
    if (el.drawerSectionsCount) el.drawerSectionsCount.textContent = countLabel;

    const appendSectionBranch = (container, list, closeDrawerOnClick, depth = 0) => {
      for (const sec of list) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = depth > 0 ? 'sidebar-item sidebar-subitem' : 'sidebar-item';
        btn.dataset.sectionId = String(sec.id);
        if (state.activeLeafSectionId === sec.id || (depth === 0 && state.activeSectionId === sec.id && !state.activeLeafSectionId)) {
          btn.classList.add('active');
        }

        const main = document.createElement('span');
        main.className = 'sidebar-item-main';

        const iconWrap = document.createElement('span');
        iconWrap.className = 'sidebar-item-icon';
        iconWrap.appendChild(createSvgIcon(iconKeyForSection(sec)));

        const label = document.createElement('span');
        label.className = 'sidebar-item-label';
        label.textContent = sec.title;

        main.append(iconWrap, label);
        btn.appendChild(main);

        if (Number(sec.childCount || 0) > 0) {
          const badge = document.createElement('span');
          badge.className = 'sidebar-badge';
          badge.textContent = formatNumber(sec.childCount);
          btn.appendChild(badge);
        }

        btn.addEventListener('click', () => {
          if (closeDrawerOnClick) setDrawerOpen(false);
          navigateToSection(sec.id);
        });
        container.appendChild(btn);

        if (Array.isArray(sec.children) && sec.children.length > 0) {
          const subWrap = document.createElement('div');
          subWrap.className = 'sidebar-sublist';
          appendSectionBranch(subWrap, sec.children, closeDrawerOnClick, depth + 1);
          container.appendChild(subWrap);
        }
      }
    };

    const buildSidebarList = (container, closeDrawerOnClick) => {
      if (!container) return;
      container.replaceChildren();

      if (!sections.length) {
        const empty = document.createElement('div');
        empty.className = 'sidebar-item';
        empty.style.cursor = 'default';
        empty.style.opacity = '0.75';
        empty.textContent = 'لا توجد أقسام مضافة بعد';
        container.appendChild(empty);
        return;
      }

      appendSectionBranch(container, sections, closeDrawerOnClick, 0);
    };

    buildSidebarList(el.desktopSectionsList, false);
    buildSidebarList(el.mobileDrawerSectionsList, true);

    // Mobile horizontal quick sections strip (root sections dynamically from DB)
    if (el.mobileSectionsStrip) {
      el.mobileSectionsStrip.replaceChildren();

      const allChip = document.createElement('button');
      allChip.type = 'button';
      allChip.dataset.stripRoot = '1';
      allChip.className = 'section-chip' + (state.route.mode === 'root' ? ' active' : '');
      allChip.textContent = 'الكل';
      allChip.addEventListener('click', () => navigateToRoot());
      el.mobileSectionsStrip.appendChild(allChip);

      for (const sec of sections) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.dataset.stripSectionId = String(sec.id);
        chip.className = 'section-chip' + (state.activeSectionId === sec.id ? ' active' : '');
        chip.textContent = sec.title;
        chip.addEventListener('click', () => navigateToSection(sec.id));
        el.mobileSectionsStrip.appendChild(chip);
      }
    }

    syncActiveNavHighlights();
  }

  function syncFiltersBarCollapseState() {
    const mode = state.route.mode;
    const isRoot = mode === 'root';
    const hasFilters = Boolean(
      state.route.sectionId ||
      state.route.category ||
      state.route.year ||
      state.route.contentType ||
      (state.route.mode === 'search' && state.route.q)
    );
    const shouldShow = Boolean(state.filtersPanelOpen || hasFilters);
    if (el.searchFiltersBar) {
      const collapse = isRoot ? !shouldShow : (window.innerWidth <= 767 ? !shouldShow : false);
      el.searchFiltersBar.classList.toggle('is-collapsed', collapse);
    }
    document.body.classList.toggle('home-tools-open', Boolean(isRoot && state.filtersPanelOpen));
    [el.homeFiltersToggleBtn, el.filtersToggleBtn].forEach((btn) => {
      if (btn) btn.setAttribute('aria-expanded', shouldShow ? 'true' : 'false');
    });
  }

  function syncActiveNavHighlights() {
    const mode = state.route.mode;
    const isRoot = mode === 'root';
    document.body.classList.toggle('route-root', isRoot);
    if (el.homeSectionsHeader) {
      el.homeSectionsHeader.classList.toggle('hidden', !isRoot);
    }
    if (el.homeSectionsCountChip && isRoot) {
      const totalSecs = Number(state.pagination?.total || state.items?.length || state.sections?.length || 0);
      el.homeSectionsCountChip.textContent = formatNumber(totalSecs);
    }
    syncFiltersBarCollapseState();

    document.querySelectorAll('[data-nav]').forEach((node) => {
      const target = node.getAttribute('data-nav');
      const isActive =
        (target === 'root' && mode === 'root') ||
        (target === 'exclusive' && mode === 'exclusive') ||
        (target === 'featured' && mode === 'featured') ||
        (target === 'favorites' && mode === 'favorites') ||
        (target === 'recent' && mode === 'recent') ||
        (target === 'most_viewed' && mode === 'most_viewed');
      node.classList.toggle('active', isActive);
    });

    const highlightId = state.activeLeafSectionId || state.activeSectionId;
    document.querySelectorAll('[data-section-id]').forEach((node) => {
      const id = Number.parseInt(node.getAttribute('data-section-id'), 10);
      node.classList.toggle('active', highlightId === id);
    });

    if (el.mobileSectionsStrip) {
      el.mobileSectionsStrip.querySelectorAll('[data-strip-root]').forEach((node) => {
        node.classList.toggle('active', isRoot);
      });
      el.mobileSectionsStrip.querySelectorAll('[data-strip-section-id]').forEach((node) => {
        const id = Number.parseInt(node.getAttribute('data-strip-section-id'), 10);
        node.classList.toggle('active', state.activeSectionId === id);
      });
    }

    const normalizedSort = state.sort === 'newest' ? 'date' : state.sort;
    document.querySelectorAll('.sort-btn[data-sort]').forEach((node) => {
      node.classList.toggle('active', node.getAttribute('data-sort') === normalizedSort);
    });

    if (el.clearRecentBtn) {
      el.clearRecentBtn.classList.toggle('hidden', mode !== 'recent' || !(state.items && state.items.length));
    }
  }

  function updateFavoritesBadgeUi() {
    const count = state.favoriteIds ? state.favoriteIds.size : 0;
    [el.sidebarFavCount, el.drawerFavCount].forEach((badge) => {
      if (!badge) return;
      badge.textContent = formatNumber(count);
      badge.classList.toggle('hidden', count <= 0);
    });
  }

  function createHeartSvg(filled = false) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', filled ? 'currentColor' : 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', 'M12 21s-7-4.35-9.33-8.55A5.4 5.4 0 0 1 12 6.09a5.4 5.4 0 0 1 9.33 6.36C19 16.65 12 21 12 21Z');
    svg.appendChild(path);
    return svg;
  }

  function syncFavoriteButtonsForItem(itemId, isFav) {
    const idStr = String(itemId);
    document.querySelectorAll(`[data-fav-item-id="${idStr}"]`).forEach((btn) => {
      btn.classList.toggle('is-fav', isFav);
      btn.setAttribute('aria-pressed', isFav ? 'true' : 'false');
      btn.title = isFav ? 'إزالة من المفضلة' : 'إضافة إلى المفضلة';
      if (btn.classList.contains('card-fav-btn')) {
        btn.replaceChildren(createHeartSvg(isFav));
      } else {
        btn.replaceChildren(createHeartSvg(isFav), document.createTextNode(isFav ? 'في المفضلة' : 'إضافة للمفضلة'));
      }
    });
  }

  async function toggleFavoriteForItem(itemId, itemTitle = '') {
    const safeId = Number(itemId);
    if (!Number.isInteger(safeId) || safeId <= 0) return false;
    try {
      const res = await apiFetch(`/api/favorites/${safeId}/toggle`, {
        method: 'POST',
        headers: { 'X-Requested-With': 'XMLHttpRequest' }
      });
      const isFav = Boolean(res.isFavorite);
      if (isFav) state.favoriteIds.add(safeId);
      else state.favoriteIds.delete(safeId);
      invalidateRouteCache();
      syncFavoriteButtonsForItem(safeId, isFav);
      updateFavoritesBadgeUi();
      showToast(isFav ? `تمت إضافة «${itemTitle || 'العنصر'}» إلى المفضلة` : 'تمت الإزالة من المفضلة');

      if (state.route.mode === 'favorites' && !isFav) {
        state.items = (state.items || []).filter((x) => Number(x.id) !== safeId);
        renderCardsGrid();
      }
      return isFav;
    } catch (err) {
      showToast(err.message || 'تعذر تحديث المفضلة');
      return state.favoriteIds.has(safeId);
    }
  }

  async function removeFromRecentWatched(itemId) {
    const safeId = Number(itemId);
    if (!Number.isInteger(safeId) || safeId <= 0) return;
    try {
      await apiFetch(`/api/recent-watched/${safeId}`, {
        method: 'DELETE',
        headers: { 'X-Requested-With': 'XMLHttpRequest' }
      });
      delete state.progressMap[String(safeId)];
      invalidateRouteCache();
      state.recentlyWatched = (state.recentlyWatched || []).filter((x) => Number(x.id) !== safeId);
      if (state.route.mode === 'recent') {
        state.items = (state.items || []).filter((x) => Number(x.id) !== safeId);
        renderCardsGrid();
      } else {
        renderRecentWatched();
      }
      showToast('تمت إزالة العنصر من قائمة آخر المشاهدات');
    } catch (err) {
      showToast(err.message || 'تعذر إزالة العنصر من السجل');
    }
  }

  async function clearAllRecentWatched() {
    try {
      await apiFetch('/api/recent-watched', {
        method: 'DELETE',
        headers: { 'X-Requested-With': 'XMLHttpRequest' }
      });
      state.progressMap = {};
      invalidateRouteCache();
      state.recentlyWatched = [];
      if (state.route.mode === 'recent') {
        state.items = [];
        renderCardsGrid();
      } else {
        renderRecentWatched();
      }
      showToast('تم مسح قائمة آخر المشاهدات');
    } catch (err) {
      showToast(err.message || 'تعذر مسح السجل');
    }
  }

  async function loadSearchFacets(sectionId = null) {
    try {
      const qs = sectionId ? `?sectionId=${encodeURIComponent(sectionId)}` : '';
      const data = await apiFetch(`/api/search/facets${qs}`);
      if (data && !data.error) {
        state.facets = {
          sections: Array.isArray(data.sections) ? data.sections : [],
          categories: Array.isArray(data.categories) ? data.categories : [],
          years: Array.isArray(data.years) ? data.years : []
        };
        renderSearchFilterOptions();
      }
    } catch (_e) {
      // ignore facets fetch failure gracefully
    }
  }

  function renderSearchFilterOptions() {
    if (el.filterSectionSelect) {
      const curVal = state.route.sectionId ? String(state.route.sectionId) : '';
      el.filterSectionSelect.replaceChildren();
      const allOpt = document.createElement('option');
      allOpt.value = '';
      allOpt.textContent = 'كل الأقسام';
      el.filterSectionSelect.appendChild(allOpt);
      for (const s of (state.facets.sections || [])) {
        const opt = document.createElement('option');
        opt.value = String(s.id);
        opt.textContent = s.parentId ? `↳ ${s.name}` : s.name;
        el.filterSectionSelect.appendChild(opt);
      }
      el.filterSectionSelect.value = curVal;
    }

    if (el.filterCategorySelect) {
      const curCat = state.route.category || '';
      el.filterCategorySelect.replaceChildren();
      const allOpt = document.createElement('option');
      allOpt.value = '';
      allOpt.textContent = 'كل التصنيفات';
      el.filterCategorySelect.appendChild(allOpt);
      for (const c of (state.facets.categories || [])) {
        const opt = document.createElement('option');
        opt.value = c.name;
        opt.textContent = `${c.name} (${formatNumber(c.count)})`;
        el.filterCategorySelect.appendChild(opt);
      }
      el.filterCategorySelect.value = curCat;
    }

    if (el.filterYearSelect) {
      const curYear = state.route.year ? String(state.route.year) : '';
      el.filterYearSelect.replaceChildren();
      const allOpt = document.createElement('option');
      allOpt.value = '';
      allOpt.textContent = 'كل السنوات';
      el.filterYearSelect.appendChild(allOpt);
      for (const y of (state.facets.years || [])) {
        const opt = document.createElement('option');
        opt.value = String(y.year);
        opt.textContent = `${y.year} (${formatNumber(y.count)})`;
        el.filterYearSelect.appendChild(opt);
      }
      el.filterYearSelect.value = curYear;
    }

    if (el.filterTypeSelect) {
      el.filterTypeSelect.value = state.route.type || '';
    }

    const hasActiveFilters = Boolean(
      state.route.q ||
      state.route.category ||
      state.route.year ||
      state.route.type ||
      (state.route.mode === 'search' && state.route.sectionId)
    );
    if (el.resetSearchFiltersBtn) {
      el.resetSearchFiltersBtn.classList.toggle('hidden', !hasActiveFilters);
    }
    if (el.searchSpeedBadge) {
      const showSpeed = state.route.mode === 'search' && typeof state.searchElapsedMs === 'number';
      el.searchSpeedBadge.classList.toggle('hidden', !showSpeed);
      if (showSpeed) {
        el.searchSpeedBadge.textContent = `سرعة البحث: ${Math.max(1, Math.round(state.searchElapsedMs))} مللي ثانية`;
      }
    }
  }

  function hideSearchSuggestions() {
    state.activeSuggestIndex = -1;
    state.activeSuggestions = [];
    [el.globalSearchSuggestions, el.mobileSearchSuggestions].forEach((box) => {
      if (!box) return;
      box.classList.add('hidden');
      box.replaceChildren();
    });
    if (el.globalSearchInput) el.globalSearchInput.setAttribute('aria-expanded', 'false');
  }

  function renderSearchSuggestionsBox(box, data, queryText) {
    if (!box) return;
    const items = Array.isArray(data?.suggestions) ? data.suggestions : [];
    const sections = Array.isArray(data?.sections) ? data.sections : [];
    const categories = Array.isArray(data?.categories) ? data.categories : [];

    box.replaceChildren();
    state.activeSuggestions = [];
    state.activeSuggestIndex = -1;

    if (!items.length && !sections.length && !categories.length) {
      const empty = document.createElement('div');
      empty.className = 'suggest-group-title';
      empty.textContent = `لا توجد اقتراحات مطابقة لـ «${queryText}»`;
      box.appendChild(empty);
      box.classList.remove('hidden');
      if (el.globalSearchInput) el.globalSearchInput.setAttribute('aria-expanded', 'true');
      return;
    }

    if (categories.length) {
      const catHead = document.createElement('div');
      catHead.className = 'suggest-group-title';
      catHead.textContent = 'تصنيفات مطابقة';
      box.appendChild(catHead);

      const chipRow = document.createElement('div');
      chipRow.className = 'suggest-chips-row';
      for (const c of categories) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'suggest-chip';
        chip.textContent = `${c.name} (${formatNumber(c.count)})`;
        chip.addEventListener('click', () => {
          hideSearchSuggestions();
          applySearchFilters({ q: '', category: c.name });
        });
        chipRow.appendChild(chip);
      }
      box.appendChild(chipRow);
    }

    if (sections.length) {
      const secHead = document.createElement('div');
      secHead.className = 'suggest-group-title';
      secHead.textContent = 'أقسام مطابقة';
      box.appendChild(secHead);

      for (const s of sections) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'suggest-item';
        btn.setAttribute('role', 'option');
        const thumb = document.createElement('span');
        thumb.className = 'suggest-thumb';
        thumb.textContent = 'قسم';
        const txt = document.createElement('div');
        txt.className = 'suggest-text';
        const title = document.createElement('div');
        title.className = 'suggest-title';
        title.textContent = s.name;
        const meta = document.createElement('div');
        meta.className = 'suggest-meta';
        meta.textContent = s.subtitle || 'قسم في المكتبة';
        txt.append(title, meta);
        btn.append(thumb, txt);
        const onPick = () => {
          hideSearchSuggestions();
          navigateToSection(s.id);
        };
        btn.addEventListener('click', onPick);
        state.activeSuggestions.push({ btn, onPick });
        box.appendChild(btn);
      }
    }

    if (items.length) {
      const itemHead = document.createElement('div');
      itemHead.className = 'suggest-group-title';
      itemHead.textContent = 'أفلام ومحتوى مقترح';
      box.appendChild(itemHead);

      for (const it of items) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'suggest-item';
        btn.setAttribute('role', 'option');

        if (it.posterUrl) {
          const img = document.createElement('img');
          img.className = 'suggest-thumb';
          img.src = it.posterUrl;
          img.alt = it.title || '';
          img.loading = 'lazy';
          img.decoding = 'async';
          btn.appendChild(img);
        } else {
          const fallback = document.createElement('span');
          fallback.className = 'suggest-thumb';
          fallback.textContent = it.badgeLabel ? it.badgeLabel.slice(0, 4) : 'ملف';
          btn.appendChild(fallback);
        }

        const txt = document.createElement('div');
        txt.className = 'suggest-text';
        const title = document.createElement('div');
        title.className = 'suggest-title';
        title.textContent = it.title;
        const meta = document.createElement('div');
        meta.className = 'suggest-meta';
        const parts = [];
        if (it.sectionName) parts.push(it.sectionName);
        if (it.category && it.category !== it.sectionName) parts.push(it.category);
        if (it.releaseYear) parts.push(String(it.releaseYear));
        if (it.views > 0) parts.push(`${formatNumber(it.views)} مشاهدة`);
        meta.textContent = parts.join(' • ');
        txt.append(title, meta);
        btn.appendChild(txt);

        const onPick = () => {
          hideSearchSuggestions();
          if (it.type === 'movie' || it.type === 'video' || it.type === 'audio') {
            openMediaPlayer(it.id);
          } else if (it.type === 'article') {
            openArticleReader(it.id, null);
          } else if (it.type === 'folder') {
            navigateToFolder(it.id);
          } else {
            applySearchFilters({ q: it.title });
          }
        };
        btn.addEventListener('click', onPick);
        state.activeSuggestions.push({ btn, onPick });
        box.appendChild(btn);
      }
    }

    const footerBtn = document.createElement('button');
    footerBtn.type = 'button';
    footerBtn.className = 'suggest-footer-btn';
    footerBtn.textContent = `عرض كل النتائج لـ «${queryText}» (${formatNumber(data.totalMatches || items.length)})`;
    footerBtn.addEventListener('click', () => {
      hideSearchSuggestions();
      applySearchFilters({ q: queryText });
    });
    box.appendChild(footerBtn);

    box.classList.remove('hidden');
    if (el.globalSearchInput) el.globalSearchInput.setAttribute('aria-expanded', 'true');
  }

  async function requestSearchSuggestions(rawQuery, targetBox) {
    const clean = String(rawQuery || '').trim();
    if (!clean) {
      hideSearchSuggestions();
      return;
    }
    const token = ++state.suggestToken;
    try {
      const qs = new URLSearchParams({ q: clean, limit: '7' });
      if (state.route.sectionId && (state.route.mode === 'section' || state.route.mode === 'search')) {
        qs.set('sectionId', String(state.route.sectionId));
      }
      const data = await apiFetch(`/api/search/suggest?${qs.toString()}`);
      if (token !== state.suggestToken) return;
      renderSearchSuggestionsBox(targetBox, data, clean);
    } catch (_e) {
      if (token === state.suggestToken) hideSearchSuggestions();
    }
  }

  function handleSuggestionKeydown(ev, inputEl) {
    if (!state.activeSuggestions.length) {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        hideSearchSuggestions();
        applySearchFilters({ q: inputEl.value });
      }
      return;
    }
    if (ev.key === 'ArrowDown') {
      ev.preventDefault();
      state.activeSuggestIndex = (state.activeSuggestIndex + 1) % state.activeSuggestions.length;
      state.activeSuggestions.forEach((s, idx) => s.btn.classList.toggle('is-active', idx === state.activeSuggestIndex));
    } else if (ev.key === 'ArrowUp') {
      ev.preventDefault();
      state.activeSuggestIndex = (state.activeSuggestIndex - 1 + state.activeSuggestions.length) % state.activeSuggestions.length;
      state.activeSuggestions.forEach((s, idx) => s.btn.classList.toggle('is-active', idx === state.activeSuggestIndex));
    } else if (ev.key === 'Enter') {
      ev.preventDefault();
      const chosen = state.activeSuggestions[state.activeSuggestIndex];
      if (chosen) {
        chosen.onPick();
      } else {
        hideSearchSuggestions();
        applySearchFilters({ q: inputEl.value });
      }
    } else if (ev.key === 'Escape') {
      hideSearchSuggestions();
    }
  }

  // ========================================================================
  // Optimized Card & Skeleton Rendering (Zero Fake Content, Smooth Lazy Images)
  // ========================================================================
  function renderSkeletonGrid(count = 6) {
    clearGridContainer(el.cardsGrid);
    const safeCount = window.innerWidth <= 768 ? Math.min(count, 4) : count;
    const frag = document.createDocumentFragment();
    for (let i = 0; i < safeCount; i++) {
      const card = document.createElement('div');
      card.className = 'skeleton-card';
      card.setAttribute('aria-hidden', 'true');

      const poster = document.createElement('div');
      poster.className = 'skeleton-poster';

      const lines = document.createElement('div');
      lines.className = 'skeleton-lines';

      const l1 = document.createElement('div');
      l1.className = 'skeleton-line';
      const l2 = document.createElement('div');
      l2.className = 'skeleton-line short';

      lines.append(l1, l2);
      card.append(poster, lines);
      frag.appendChild(card);
    }
    el.cardsGrid.appendChild(frag);
  }

  function buildPosterFallback(card) {
    const fallback = document.createElement('div');
    fallback.className = `poster-fallback ${resolveGradientClass(card.gradient)}`;

    const iconBox = document.createElement('div');
    iconBox.className = 'poster-fallback-icon';
    const iconType = card.kind === 'section' ? iconKeyForSection(card) : (card.type || 'folder');
    iconBox.appendChild(createSvgIcon(iconType));

    const title = document.createElement('div');
    title.className = 'poster-fallback-title';
    title.textContent = card.title || '';

    fallback.append(iconBox, title);
    return fallback;
  }

  function buildContentCard(card, index) {
    const article = document.createElement('button');
    article.type = 'button';
    article.className = 'content-card';
    article.setAttribute('aria-label', `${card.title}${card.subtitle ? ' — ' + card.subtitle : ''}`);

    const posterBox = document.createElement('div');
    posterBox.className = 'poster-box';

    if (card.posterUrl) {
      const shimmer = document.createElement('div');
      shimmer.className = 'poster-shimmer';
      posterBox.appendChild(shimmer);

      const img = document.createElement('img');
      img.className = 'poster-img';
      img.alt = card.title || 'غلاف';
      img.decoding = 'async';
      img.loading = 'lazy';
      if ('fetchPriority' in img) {
        img.fetchPriority = index < 2 ? 'high' : 'low';
      }

      img.onload = () => {
        img.classList.add('is-loaded');
        posterBox.classList.add('img-ready');
        if (shimmer.parentNode) shimmer.remove();
      };
      img.onerror = () => {
        img.onload = null;
        img.onerror = null;
        img.remove();
        if (shimmer.parentNode) shimmer.remove();
        posterBox.classList.add('has-fallback');
        posterBox.insertBefore(buildPosterFallback(card), posterBox.firstChild);
      };

      img.src = card.posterUrl;
      posterBox.appendChild(img);
    } else {
      posterBox.classList.add('has-fallback');
      posterBox.appendChild(buildPosterFallback(card));
    }

    const scrim = document.createElement('div');
    scrim.className = 'poster-scrim';
    posterBox.appendChild(scrim);

    // Top Badges
    const topBadges = document.createElement('div');
    topBadges.className = 'card-badges-top';

    const typeBadge = document.createElement('span');
    typeBadge.className = 'badge badge-type';
    typeBadge.textContent = card.badgeLabel || (card.kind === 'section' ? 'قسم' : 'عنصر');
    topBadges.appendChild(typeBadge);

    if (card.isFeatured) {
      const pinBadge = document.createElement('span');
      pinBadge.className = 'badge badge-pinned';
      pinBadge.textContent = '★ مميّز';
      topBadges.appendChild(pinBadge);
    } else if (card.isExclusive) {
      const exBadge = document.createElement('span');
      exBadge.className = 'badge badge-exclusive';
      exBadge.textContent = 'حصري';
      topBadges.appendChild(exBadge);
    } else if (card.isNew && state.config.showNewBadge) {
      const newBadge = document.createElement('span');
      newBadge.className = 'badge badge-new';
      newBadge.textContent = 'جديد';
      topBadges.appendChild(newBadge);
    }
    posterBox.appendChild(topBadges);

    // Bottom Poster Meta (Child Count / File Size / Views)
    const bottomRow = document.createElement('div');
    bottomRow.className = 'card-poster-bottom';

    if ((card.kind === 'section' || card.type === 'folder') && Number(card.childCount || 0) > 0) {
      const countPill = document.createElement('span');
      countPill.className = 'poster-meta-pill';
      countPill.textContent = `${formatNumber(card.childCount)} عنصر`;
      bottomRow.appendChild(countPill);
    } else if (card.type === 'movie' && (card.subtitleCount || card.videoCount || card.movieAssets)) {
      const subCount = Number(card.subtitleCount ?? (Array.isArray(card.movieAssets?.subtitles) ? card.movieAssets.subtitles.length : 0));
      const vidCount = Number(card.videoCount ?? (Array.isArray(card.movieAssets?.videos) ? card.movieAssets.videos.length : 0));
      if (subCount > 0) {
        const subPill = document.createElement('span');
        subPill.className = 'badge badge-sub';
        subPill.textContent = subCount > 1 ? `${formatNumber(subCount)} ترجمة` : 'مترجم';
        bottomRow.appendChild(subPill);
      }
      if (vidCount > 1) {
        const vidPill = document.createElement('span');
        vidPill.className = 'poster-meta-pill';
        vidPill.textContent = `${formatNumber(vidCount)} فيديو`;
        bottomRow.appendChild(vidPill);
      } else if (card.fileSizeFormatted) {
        const sizePill = document.createElement('span');
        sizePill.className = 'poster-meta-pill';
        sizePill.textContent = card.fileSizeFormatted;
        bottomRow.appendChild(sizePill);
      }
    } else if (card.fileSizeFormatted) {
      const sizePill = document.createElement('span');
      sizePill.className = 'poster-meta-pill';
      sizePill.textContent = card.fileSizeFormatted;
      bottomRow.appendChild(sizePill);
    }

    if (state.config.showViewsCounter && Number(card.views || 0) > 0) {
      const viewsPill = document.createElement('span');
      viewsPill.className = 'poster-meta-pill';
      viewsPill.append(createSvgIcon('eye'), document.createTextNode(formatNumber(card.views)));
      bottomRow.appendChild(viewsPill);
    }

    if (bottomRow.childNodes.length > 0) {
      posterBox.appendChild(bottomRow);
    }

    // Favorite heart toggle button on all non-folder item cards (handled via grid event delegation)
    if (card.kind === 'item' && card.type !== 'folder') {
      const itemId = Number(card.itemId || card.id);
      const isFav = Boolean(card.isFavorite || state.favoriteIds.has(itemId));
      if (isFav) state.favoriteIds.add(itemId);

      const favBtn = document.createElement('button');
      favBtn.type = 'button';
      favBtn.className = 'card-fav-btn' + (isFav ? ' is-fav' : '');
      favBtn.setAttribute('data-fav-item-id', String(itemId));
      favBtn.setAttribute('aria-label', isFav ? 'إزالة من المفضلة' : 'إضافة إلى المفضلة');
      favBtn.setAttribute('aria-pressed', isFav ? 'true' : 'false');
      favBtn.title = isFav ? 'إزالة من المفضلة' : 'إضافة إلى المفضلة';
      favBtn.appendChild(createHeartSvg(isFav));
      posterBox.appendChild(favBtn);

      // Allow removing an item directly from Recently Watched view
      if (card._showRemoveRecent) {
        const rmBtn = document.createElement('button');
        rmBtn.type = 'button';
        rmBtn.className = 'card-remove-recent-btn';
        rmBtn.setAttribute('data-remove-recent-id', String(itemId));
        rmBtn.setAttribute('aria-label', 'إزالة من آخر المشاهدات');
        rmBtn.title = 'إزالة من آخر المشاهدات';
        rmBtn.textContent = '×';
        posterBox.appendChild(rmBtn);
      }
    }

    // Subtle Watch Progress Bar on Movie/Video cards for current device
    if (card.kind === 'item' && (card.type === 'movie' || card.type === 'video' || card.type === 'audio')) {
      const savedProg = card.resumeProgress || state.progressMap[String(card.itemId || card.id)];
      if (savedProg && !savedProg.completed && Number(savedProg.percent || 0) >= 2 && Number(savedProg.percent || 0) < 98) {
        const track = document.createElement('div');
        track.className = 'card-progress-track';
        track.title = `واصل المشاهدة من ${formatPlayerTime(savedProg.positionSeconds)}`;
        const fill = document.createElement('div');
        fill.className = 'card-progress-fill';
        fill.style.width = `${Math.min(100, Math.max(2, Number(savedProg.percent)))}%`;
        track.appendChild(fill);
        posterBox.appendChild(track);
      }
    }

    // Card Text Body
    const body = document.createElement('div');
    body.className = 'card-body';

    const title = document.createElement('h2');
    title.className = 'card-title';
    title.textContent = card.title || 'بدون عنوان';

    const subtitle = document.createElement('p');
    subtitle.className = 'card-subtitle';
    subtitle.textContent = card.subtitle || '';

    body.append(title, subtitle);

    // Category & Release Year pills for quick visual scanning and one-click filtering
    if (card.kind === 'item' && card.type !== 'folder' && (card.category || card.releaseYear)) {
      const tagsRow = document.createElement('div');
      tagsRow.className = 'card-meta-tags';
      if (card.releaseYear) {
        const yrTag = document.createElement('span');
        yrTag.className = 'card-meta-tag tag-year';
        yrTag.textContent = String(card.releaseYear);
        tagsRow.appendChild(yrTag);
      }
      if (card.category) {
        const catTag = document.createElement('span');
        catTag.className = 'card-meta-tag';
        catTag.textContent = card.category;
        tagsRow.appendChild(catTag);
      }
      body.appendChild(tagsRow);
    }

    if (card.description && card.description.trim() && card.description.trim() !== String(card.subtitle || '').trim()) {
      const desc = document.createElement('p');
      desc.className = 'card-desc';
      desc.textContent = card.description.trim();
      body.appendChild(desc);
    }

    article.append(posterBox, body);
    cardElementDataMap.set(article, card);
    return article;
  }

  function handleDelegatedCardGridClick(ev) {
    const target = ev.target;
    if (!target || typeof target.closest !== 'function') return;

    const favBtn = target.closest('.card-fav-btn[data-fav-item-id]');
    if (favBtn) {
      ev.stopPropagation();
      const cardEl = favBtn.closest('.content-card');
      const card = cardEl ? cardElementDataMap.get(cardEl) : null;
      const itemId = Number(favBtn.getAttribute('data-fav-item-id') || 0);
      if (itemId > 0) toggleFavoriteForItem(itemId, card ? card.title : '');
      return;
    }

    const rmBtn = target.closest('.card-remove-recent-btn[data-remove-recent-id]');
    if (rmBtn) {
      ev.stopPropagation();
      const itemId = Number(rmBtn.getAttribute('data-remove-recent-id') || 0);
      if (itemId > 0) removeFromRecentWatched(itemId);
      return;
    }

    const cardEl = target.closest('.content-card');
    if (cardEl) {
      const card = cardElementDataMap.get(cardEl);
      if (card) handleCardActivate(card);
    }
  }

  function bindCardGridDelegation() {
    [el.cardsGrid, el.mostViewedGrid, el.recentWatchedGrid, el.pinnedFeaturedGrid]
      .filter(Boolean)
      .forEach((grid) => {
        grid.addEventListener('click', handleDelegatedCardGridClick);
      });
  }

  function renderRecentWatched() {
    if (!el.recentWatchedSection || !el.recentWatchedGrid) return;
    const list = state.route.mode === 'root' && Array.isArray(state.recentlyWatched)
      ? state.recentlyWatched
      : [];
    if (!list.length) {
      el.recentWatchedSection.classList.add('hidden');
      clearGridContainer(el.recentWatchedGrid);
      return;
    }
    el.recentWatchedSection.classList.remove('hidden');
    if (el.recentCountChip) el.recentCountChip.textContent = formatNumber(list.length);
    clearGridContainer(el.recentWatchedGrid);
    const frag = document.createDocumentFragment();
    list.forEach((card, idx) => {
      frag.appendChild(buildContentCard({ ...card, _showRemoveRecent: true }, idx));
    });
    el.recentWatchedGrid.appendChild(frag);
  }

  function renderMostViewed() {
    if (!el.mostViewedSection || !el.mostViewedGrid) return;
    const list = state.route.mode === 'root' && Array.isArray(state.mostViewed)
      ? state.mostViewed
          .filter((card) => card && (card.kind === 'section' || card.type === 'folder'))
          .slice(0, 4)
      : [];
    if (!list.length) {
      el.mostViewedSection.classList.add('hidden');
      clearGridContainer(el.mostViewedGrid);
      return;
    }
    el.mostViewedSection.classList.remove('hidden');
    if (el.mostViewedCountChip) el.mostViewedCountChip.textContent = formatNumber(list.length);
    clearGridContainer(el.mostViewedGrid);
    const frag = document.createDocumentFragment();
    list.forEach((card, idx) => {
      frag.appendChild(buildContentCard(card, idx));
    });
    el.mostViewedGrid.appendChild(frag);
  }

  function renderPinnedFeatured() {
    if (!el.pinnedFeaturedSection || !el.pinnedFeaturedGrid) return;
    const list = state.route.mode === 'root' && Array.isArray(state.pinnedFeatured)
      ? state.pinnedFeatured
      : [];

    if (!list.length) {
      el.pinnedFeaturedSection.classList.add('hidden');
      clearGridContainer(el.pinnedFeaturedGrid);
      return;
    }

    el.pinnedFeaturedSection.classList.remove('hidden');
    if (el.pinnedCountChip) el.pinnedCountChip.textContent = formatNumber(list.length);
    clearGridContainer(el.pinnedFeaturedGrid);
    const frag = document.createDocumentFragment();
    list.forEach((card, idx) => {
      frag.appendChild(buildContentCard(card, idx));
    });
    el.pinnedFeaturedGrid.appendChild(frag);
  }

  function renderEmptyState(titleText, descText, showResetBtn = true) {
    clearGridContainer(el.cardsGrid);
    const panel = document.createElement('div');
    panel.className = 'state-panel';

    const icon = document.createElement('div');
    icon.className = 'state-icon';
    icon.appendChild(createSvgIcon('folder'));

    const title = document.createElement('h2');
    title.className = 'state-title';
    title.textContent = titleText;

    const desc = document.createElement('p');
    desc.className = 'state-desc';
    desc.textContent = descText;

    panel.append(icon, title, desc);

    const actions = document.createElement('div');
    actions.className = 'state-actions';

    if (showResetBtn) {
      const backHome = document.createElement('button');
      backHome.type = 'button';
      backHome.className = 'btn btn-primary';
      backHome.textContent = 'العودة إلى المكتبة';
      backHome.addEventListener('click', () => navigateToRoot());
      actions.appendChild(backHome);
    }

    const adminLink = document.createElement('a');
    adminLink.href = '/admin/sections';
    adminLink.className = 'btn btn-secondary';
    adminLink.textContent = 'إدارة الأقسام والمجلدات';
    actions.appendChild(adminLink);

    panel.appendChild(actions);
    el.cardsGrid.appendChild(panel);
  }

  function renderBreadcrumbs() {
    el.breadcrumbsNav.replaceChildren();
    const crumbs = state.breadcrumbs || [{ kind: 'root', id: null, title: 'المكتبة' }];

    crumbs.forEach((crumb, idx) => {
      const isLast = idx === crumbs.length - 1;
      if (idx > 0) {
        const sep = document.createElement('span');
        sep.className = 'crumb-sep';
        sep.setAttribute('aria-hidden', 'true');
        sep.textContent = '/';
        el.breadcrumbsNav.appendChild(sep);
      }

      if (isLast || crumb.kind === 'virtual') {
        const current = document.createElement('span');
        current.className = 'crumb-current';
        current.textContent = crumb.title;
        el.breadcrumbsNav.appendChild(current);
      } else {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'crumb-btn';
        btn.textContent = crumb.title;
        btn.addEventListener('click', () => {
          if (crumb.kind === 'root') navigateToRoot();
          else if (crumb.kind === 'section') navigateToSection(crumb.id);
          else if (crumb.kind === 'item') navigateToFolder(crumb.id);
        });
        el.breadcrumbsNav.appendChild(btn);
      }
    });

    const lastCrumb = crumbs[crumbs.length - 1];
    el.viewTitle.textContent = lastCrumb ? lastCrumb.title : 'المكتبة';
    el.backBtn.classList.toggle('hidden', state.route.mode === 'root');
  }

  function updateLoadMoreUi() {
    if (!el.loadMoreWrap) return;
    const total = Number(state.pagination?.total || state.items.length || 0);
    const shown = state.items.length;
    const hasMore = Boolean(state.pagination?.hasMore && shown < total);

    if (!shown || !hasMore) {
      el.loadMoreWrap.classList.add('hidden');
      return;
    }

    el.loadMoreWrap.classList.remove('hidden');
    if (el.loadMoreMeta) {
      el.loadMoreMeta.textContent = `عرض ${formatNumber(shown)} من أصل ${formatNumber(total)} عنصر`;
    }
    if (el.loadMoreBtn) {
      const pageSize = getBrowsePageSize();
      el.loadMoreBtn.disabled = Boolean(state.loadingMore);
      el.loadMoreBtn.textContent = state.loadingMore
        ? 'جاري تحميل المزيد...'
        : `تحميل المزيد (${formatNumber(Math.min(pageSize, total - shown))} عنصر)`;
    }
  }

  function renderCardsGrid() {
    const items = state.items || [];
    const totalCount = Number(state.pagination?.total || items.length || 0);
    const fuzzyLabel = state.searchFuzzyNotice && items.length > 0 ? ` — ✨ ${state.searchFuzzyNotice}` : '';
    el.itemsCountBadge.textContent = `${formatNumber(totalCount)} عنصر${fuzzyLabel}`;
    renderBreadcrumbs();
    renderRecentWatched();
    renderMostViewed();
    renderPinnedFeatured();
    renderSearchFilterOptions();
    syncSectionSearchUi();
    syncActiveNavHighlights();
    updateFavoritesBadgeUi();

    if (!items.length) {
      if (el.loadMoreWrap) el.loadMoreWrap.classList.add('hidden');
      if (state.route.mode === 'favorites') {
        renderEmptyState(
          'قائمة المفضلة فارغة حالياً',
          'اضغط على أيقونة القلب على أي فيلم أو عنصر لإضافته بسرعة إلى مفضلتك والرجوع إليه في أي وقت.',
          true
        );
      } else if (state.route.mode === 'recent') {
        renderEmptyState(
          'لا توجد مشاهدات مسجلة بعد',
          'عند تشغيل أي فيلم أو فتح مقالة سيتم حفظها هنا تلقائياً لمتابعة المشاهدة من آخر نقطة.',
          true
        );
      } else if (state.route.mode === 'most_viewed') {
        renderEmptyState(
          'لا توجد مشاهدات مسجلة بعد',
          'سيتم ترتيب المحتوى الأكثر مشاهدة هنا تلقائياً فور بدء المشاهدات على الشبكة المحلية.',
          true
        );
      } else if (state.route.mode === 'search' || (state.route.mode === 'section' && state.route.q)) {
        const desc = state.route.q
          ? `لا توجد نتائج مطابقة لـ «${state.route.q}»`
          : 'لا توجد عناصر تطابق الفلاتر المحددة';
        renderEmptyState(
          desc,
          'جرّب كلمة بحث أخرى أو غيّر فلاتر القسم والتصنيف والسنة لعرض مزيد من النتائج.',
          true
        );
      } else if (state.route.mode === 'exclusive' || state.route.mode === 'featured') {
        renderEmptyState(
          'لا توجد عناصر مصنّفة هنا حالياً',
          'عند تمييز عناصر أو إضافتها إلى الحصريات من لوحة الإدارة ستظهر هنا تلقائياً.',
          true
        );
      } else {
        renderEmptyState(
          'هذا القسم فارغ حالياً',
          'لم يتم إضافة ملفات أو مجلدات داخل هذا المسار بعد. يمكنك ربط مسار القرص أو إضافة عناصر من لوحة إدارة الأقسام.',
          state.route.mode !== 'root'
        );
      }
      return;
    }

    clearGridContainer(el.cardsGrid);
    const frag = document.createDocumentFragment();
    const isRecentMode = state.route.mode === 'recent';
    items.forEach((card, idx) => {
      frag.appendChild(buildContentCard(isRecentMode ? { ...card, _showRemoveRecent: true } : card, idx));
    });
    el.cardsGrid.appendChild(frag);
    updateLoadMoreUi();
  }

  function appendMoreCards(newItems) {
    if (!Array.isArray(newItems) || !newItems.length) {
      updateLoadMoreUi();
      return;
    }
    const startIdx = state.items.length - newItems.length;
    const frag = document.createDocumentFragment();
    const isRecentMode = state.route.mode === 'recent';
    newItems.forEach((card, i) => {
      frag.appendChild(buildContentCard(isRecentMode ? { ...card, _showRemoveRecent: true } : card, startIdx + i));
    });
    el.cardsGrid.appendChild(frag);
    updateLoadMoreUi();
  }

  // ========================================================================
  // Routing, Real History & Hash Stack, Overlay Back Stack & Scroll Restoration
  // ========================================================================
  if ('scrollRestoration' in history) {
    try { history.scrollRestoration = 'manual'; } catch (_e) {}
  }

  const navHistory = {
    depth: 0,
    overlayStack: [],
    scrollByHash: new Map(),
    suppressNextPop: false,
    lastHandledHash: ''
  };

  function buildHashFromRoute(r) {
    if (!r) return '#/';
    const p = new URLSearchParams();
    if (r.mode === 'section' && r.sectionId) {
      p.set('section', String(r.sectionId));
      if (r.q) p.set('q', r.q);
      if (r.category) p.set('category', r.category);
      if (r.year) p.set('year', String(r.year));
      if (r.type) p.set('type', r.type);
      return `#${p.toString()}`;
    }
    if (r.mode === 'item' && r.itemId) {
      return `#item=${r.itemId}`;
    }
    if (['exclusive', 'featured', 'favorites', 'recent', 'most_viewed'].includes(r.mode)) {
      return `#filter=${r.mode}`;
    }
    if (r.mode === 'search') {
      if (r.q) p.set('q', r.q);
      if (r.sectionId) p.set('section', String(r.sectionId));
      if (r.category) p.set('category', r.category);
      if (r.year) p.set('year', String(r.year));
      if (r.type) p.set('type', r.type);
      return p.toString() ? `#${p.toString()}` : '#/';
    }
    return '#/';
  }

  function saveCurrentRouteScroll() {
    const curHash = buildHashFromRoute(state.route);
    const y = Math.max(0, Math.round(window.scrollY || window.pageYOffset || 0));
    navHistory.scrollByHash.set(curHash, y);
    try {
      const curState = history.state && history.state.alkamel ? history.state : null;
      if (curState && curState.kind === 'route') {
        history.replaceState({ ...curState, scrollY: y }, '', window.location.hash || curHash);
      }
    } catch (_e) {}
  }

  function restoreScrollPosition(targetY = 0) {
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

  function pushOverlayHistory(overlayId, closeFn) {
    if (!overlayId || typeof closeFn !== 'function') return;
    const existingIdx = navHistory.overlayStack.findIndex((o) => o.id === overlayId);
    if (existingIdx !== -1) {
      navHistory.overlayStack[existingIdx].closeFn = closeFn;
      return;
    }
    saveCurrentRouteScroll();
    const baseHash = buildHashFromRoute(state.route);
    const overlayHash = `${baseHash}__view=${encodeURIComponent(overlayId)}`;
    navHistory.depth += 1;
    navHistory.overlayStack.push({ id: overlayId, closeFn });
    try {
      history.pushState({
        alkamel: 1,
        kind: 'overlay',
        overlayId,
        baseHash,
        route: { ...state.route },
        breadcrumbs: Array.isArray(state.breadcrumbs) ? state.breadcrumbs.slice() : [],
        depth: navHistory.depth,
        scrollY: Math.max(0, Math.round(window.scrollY || 0))
      }, '', overlayHash);
      navHistory.lastHandledHash = overlayHash;
    } catch (_e) {}
  }

  let suppressPopResetTimer = null;

  function popOverlayHistory(overlayId, fromPopstate = false) {
    const idx = navHistory.overlayStack.findIndex((o) => o.id === overlayId);
    if (idx !== -1) navHistory.overlayStack.splice(idx, 1);
    if (!fromPopstate && navHistory.depth > 0) {
      const cur = history.state;
      if (cur && cur.alkamel && cur.kind === 'overlay' && cur.overlayId === overlayId) {
        navHistory.suppressNextPop = true;
        clearTimeout(suppressPopResetTimer);
        suppressPopResetTimer = setTimeout(() => { navHistory.suppressNextPop = false; }, 180);
        try { history.back(); } catch (_e) { navHistory.suppressNextPop = false; }
      }
    }
  }

  function closeAllOverlaysSilently() {
    while (navHistory.overlayStack.length > 0) {
      const top = navHistory.overlayStack.pop();
      try { top.closeFn(true); } catch (_e) {}
    }
  }

  window.AlkamelNav = {
    pushOverlay: pushOverlayHistory,
    popOverlay: popOverlayHistory
  };

  function updateUrlHash(push = true) {
    const hash = buildHashFromRoute(state.route);
    const routeSnapshot = { ...state.route };
    const crumbsSnapshot = Array.isArray(state.breadcrumbs) ? state.breadcrumbs.slice() : [];

    if (push) {
      const replacingOverlay = Boolean(history.state && history.state.alkamel && history.state.kind === 'overlay');
      if (navHistory.overlayStack.length > 0) {
        closeAllOverlaysSilently();
      }
      if (!replacingOverlay) {
        saveCurrentRouteScroll();
      }
      if (window.location.hash !== hash || replacingOverlay) {
        if (replacingOverlay) {
          const nextState = {
            alkamel: 1,
            kind: 'route',
            route: routeSnapshot,
            hash,
            breadcrumbs: crumbsSnapshot,
            depth: navHistory.depth,
            scrollY: 0
          };
          history.replaceState(nextState, '', hash);
        } else {
          navHistory.depth += 1;
          const nextState = {
            alkamel: 1,
            kind: 'route',
            route: routeSnapshot,
            hash,
            breadcrumbs: crumbsSnapshot,
            depth: navHistory.depth,
            scrollY: 0
          };
          history.pushState(nextState, '', hash);
        }
        navHistory.lastHandledHash = hash;
      }
    } else {
      const nextState = {
        alkamel: 1,
        kind: 'route',
        route: routeSnapshot,
        hash,
        breadcrumbs: crumbsSnapshot,
        depth: navHistory.depth,
        scrollY: Math.max(0, Math.round(window.scrollY || 0))
      };
      history.replaceState(nextState, '', hash);
      navHistory.lastHandledHash = hash;
    }
  }

  function parseRouteFromHash(rawInput) {
    const full = String(rawInput !== undefined ? rawInput : (window.location.hash || ''));
    const withoutOverlay = full.split('__view=')[0];
    const raw = withoutOverlay.replace(/^#\/?/, '');
    if (!raw) {
      return { mode: 'root', sectionId: null, itemId: null, filter: 'all', q: '', category: '', year: '', type: '' };
    }

    // Support slash-style internal hashes too (#/section/1, #/item/5, #/featured, #/exclusive, #/most_viewed, #/favorites)
    const slashSec = raw.match(/^section\/(\d+)/i);
    if (slashSec) {
      return { mode: 'section', sectionId: Number(slashSec[1]), itemId: null, filter: 'all', q: '', category: '', year: '', type: '' };
    }
    const slashItem = raw.match(/^item\/(\d+)/i);
    if (slashItem) {
      return { mode: 'item', sectionId: null, itemId: Number(slashItem[1]), filter: 'all', q: '', category: '', year: '', type: '' };
    }
    const lowerRaw = raw.toLowerCase();
    if (['exclusive', 'featured', 'favorites', 'recent', 'most_viewed'].includes(lowerRaw)) {
      return { mode: lowerRaw, sectionId: null, itemId: null, filter: lowerRaw, q: '', category: '', year: '', type: '' };
    }

    const params = new URLSearchParams(raw);
    const q = (params.get('q') || '').trim();
    const category = (params.get('category') || '').trim();
    const year = (params.get('year') || '').trim();
    const type = (params.get('type') || '').trim();
    const sectionId = Number.parseInt(params.get('section') || '', 10);
    const validSec = Number.isInteger(sectionId) && sectionId > 0 ? sectionId : null;

    if (q || category || year || type) {
      return {
        mode: validSec && !category && !year && !type ? 'section' : 'search',
        sectionId: validSec,
        itemId: null,
        filter: 'all',
        q,
        category,
        year,
        type
      };
    }

    if (validSec) {
      return { mode: 'section', sectionId: validSec, itemId: null, filter: 'all', q: '', category: '', year: '', type: '' };
    }

    const filter = (params.get('filter') || '').trim();
    if (['exclusive', 'featured', 'favorites', 'recent', 'most_viewed'].includes(filter)) {
      return { mode: filter, sectionId: null, itemId: null, filter, q: '', category: '', year: '', type: '' };
    }

    const itemId = Number.parseInt(params.get('item') || '', 10);
    if (Number.isInteger(itemId) && itemId > 0) {
      return { mode: 'item', sectionId: null, itemId, filter: 'all', q: '', category: '', year: '', type: '' };
    }

    return { mode: 'root', sectionId: null, itemId: null, filter: 'all', q: '', category: '', year: '', type: '' };
  }

  function syncSearchInputs(value) {
    if (el.globalSearchInput.value !== value) el.globalSearchInput.value = value;
    if (el.mobileSearchInput.value !== value) el.mobileSearchInput.value = value;
    el.globalSearchClear.classList.toggle('hidden', !value);
    el.mobileSearchClear.classList.toggle('hidden', !value);
  }

  function syncSectionSearchUi() {
    if (!el.sectionSearchBar || !el.sectionSearchInput) return;
    const activeSecId = state.route.mode === 'section'
      ? state.route.sectionId
      : (state.route.mode === 'item' ? state.activeLeafSectionId : null);

    if (!activeSecId) {
      el.sectionSearchBar.classList.add('hidden');
      if (el.sectionSearchInput.value) el.sectionSearchInput.value = '';
      if (el.sectionSearchClear) el.sectionSearchClear.classList.add('hidden');
      return;
    }

    el.sectionSearchBar.classList.remove('hidden');
    const qVal = state.route.mode === 'section' ? (state.route.q || '') : '';
    if (document.activeElement !== el.sectionSearchInput && el.sectionSearchInput.value !== qVal) {
      el.sectionSearchInput.value = qVal;
    }
    if (el.sectionSearchClear) {
      el.sectionSearchClear.classList.toggle('hidden', !el.sectionSearchInput.value);
    }
    const sectionCrumbs = (state.breadcrumbs || []).filter((c) => c.kind === 'section');
    const secName = sectionCrumbs.length ? sectionCrumbs[sectionCrumbs.length - 1].title : 'القسم';
    if (el.sectionSearchScopeLabel) {
      el.sectionSearchScopeLabel.textContent = `داخل: ${secName}`;
    }
    el.sectionSearchInput.placeholder = `ابحث داخل قسم «${secName}» وأقسامه الفرعية...`;
  }

  function buildBrowseQueryParams(page = 1, limit = getBrowsePageSize()) {
    const params = new URLSearchParams();
    params.set('sort', state.sort);
    params.set('page', String(page));
    params.set('limit', String(limit));

    if (state.route.mode === 'section' && state.route.sectionId) {
      params.set('sectionId', String(state.route.sectionId));
      if (state.route.q) params.set('q', state.route.q);
      if (state.route.category) params.set('category', state.route.category);
      if (state.route.year) params.set('year', String(state.route.year));
      if (state.route.type) params.set('type', state.route.type);
    } else if (state.route.mode === 'search') {
      if (state.route.q) params.set('q', state.route.q);
      if (state.route.sectionId) params.set('sectionId', String(state.route.sectionId));
      if (state.route.category) params.set('category', state.route.category);
      if (state.route.year) params.set('year', String(state.route.year));
      if (state.route.type) params.set('type', state.route.type);
    } else if (['exclusive', 'featured', 'favorites', 'recent', 'most_viewed'].includes(state.route.mode)) {
      params.set('filter', state.route.mode);
    } else if (state.route.mode === 'item' && state.route.itemId) {
      params.set('itemId', String(state.route.itemId));
    }
    return params;
  }

  const ROUTE_CACHE_TTL_MS = 30000;
  const ROUTE_CACHE_STALE_MS = 10000;
  const ROUTE_CACHE_MAX = 24;
  const routeCache = new Map();
  let lastRenderedGridSig = '';

  function buildBrowseSignature(data) {
    const mode = String(data?.mode || state.route.mode || '');
    const list = Array.isArray(data?.items) ? data.items : [];
    const total = Number(data?.pagination?.total ?? data?.counts?.total ?? list.length);
    const itemsSig = list.map((c) => `${c.kind || 'i'}:${c.id}:${c.views || 0}:${c.isFavorite ? 1 : 0}:${c.posterUrl || ''}`).join(',');
    const mvSig = (Array.isArray(data?.mostViewed) ? data.mostViewed : []).map((c) => `${c.kind || 'i'}:${c.id}:${c.views || 0}`).join(',');
    return `${mode}|${total}|${itemsSig}|${mvSig}`;
  }

  function invalidateRouteCache() {
    routeCache.clear();
    lastRenderedGridSig = '';
  }

  function readRouteCache(key) {
    const entry = routeCache.get(key);
    if (!entry) return null;
    const age = Date.now() - entry.ts;
    if (age > ROUTE_CACHE_TTL_MS) {
      routeCache.delete(key);
      return null;
    }
    return { data: entry.data, isStale: age > ROUTE_CACHE_STALE_MS };
  }

  function writeRouteCache(key, data) {
    if (routeCache.size >= ROUTE_CACHE_MAX) {
      const oldestKey = routeCache.keys().next().value;
      if (oldestKey !== undefined) routeCache.delete(oldestKey);
    }
    routeCache.set(key, { ts: Date.now(), data });
  }

  function applyBrowseData(data, { skipIfIdentical = false } = {}) {
    const nextSig = buildBrowseSignature(data);
    if (skipIfIdentical && nextSig === lastRenderedGridSig && el.cardsGrid && el.cardsGrid.childElementCount > 0) {
      return;
    }
    const pageSize = getBrowsePageSize();
    state.items = Array.isArray(data.items) ? data.items : [];
    state.pinnedFeatured = Array.isArray(data.pinnedFeatured) ? data.pinnedFeatured : [];
    state.recentlyWatched = Array.isArray(data.recentlyWatched) ? data.recentlyWatched : [];
    state.mostViewed = Array.isArray(data.mostViewed) ? data.mostViewed : [];
    state.searchElapsedMs = typeof data.elapsedMs === 'number' ? data.elapsedMs : null;
    state.searchFuzzyNotice = typeof data.fuzzyNotice === 'string' ? data.fuzzyNotice : '';
    const totalFromServer = Number(data.pagination?.total ?? data.counts?.total ?? state.items.length);
    state.pagination = {
      page: Number(data.pagination?.page || 1),
      limit: Number(data.pagination?.limit || pageSize),
      total: totalFromServer,
      totalPages: Number(data.pagination?.totalPages || 1),
      hasMore: Boolean(data.pagination?.hasMore && state.items.length < totalFromServer)
    };
    state.breadcrumbs = Array.isArray(data.breadcrumbs) && data.breadcrumbs.length
      ? data.breadcrumbs
      : [{ kind: 'root', id: null, title: 'المكتبة' }];
    state.parentTarget = data.parentTarget || null;

    // Keep local favoriteIds set hydrated from server cards
    if (state.route.mode === 'favorites') {
      state.favoriteIds = new Set(state.items.map((x) => Number(x.id)));
    } else {
      for (const it of [...state.items, ...state.pinnedFeatured, ...state.recentlyWatched, ...state.mostViewed]) {
        if (it && it.kind === 'item') {
          if (it.isFavorite) state.favoriteIds.add(Number(it.id));
        }
      }
    }

    // Determine top-level and leaf active section for nested sidebar highlight
    const sectionCrumbs = state.breadcrumbs.filter((c) => c.kind === 'section');
    state.activeSectionId = sectionCrumbs.length ? Number(sectionCrumbs[0].id) : null;
    state.activeLeafSectionId = sectionCrumbs.length ? Number(sectionCrumbs[sectionCrumbs.length - 1].id) : null;

    lastRenderedGridSig = nextSig;
    renderDynamicSections();
    renderCardsGrid();
  }

  async function loadCurrentRoute(pushHash = false, opts = {}) {
    const token = ++state.activeRequestToken;
    const pageSize = getBrowsePageSize();
    state.loadingMore = false;
    state.pagination = { page: 1, limit: pageSize, total: 0, totalPages: 1, hasMore: false };
    if (el.loadMoreWrap) el.loadMoreWrap.classList.add('hidden');
    if (pushHash) updateUrlHash(true);

    const params = buildBrowseQueryParams(1, pageSize);
    const cacheKey = `${state.user ? state.user.id : 'guest'}|${params.toString()}`;
    const cached = opts.forceRefresh ? null : readRouteCache(cacheKey);

    if (cached) {
      applyBrowseData(cached.data, { skipIfIdentical: !opts.forceRefresh });
      if (opts.restoreScrollY !== undefined) restoreScrollPosition(opts.restoreScrollY);
      else if (pushHash) restoreScrollPosition(0);
      if (!cached.isStale) return;
      // Background stale-while-revalidate refresh without flashing skeletons or redrawing unchanged DOM
      apiFetch(`/api/library/browse?${params.toString()}`)
        .then((fresh) => {
          writeRouteCache(cacheKey, fresh);
          if (token === state.activeRequestToken) {
            const keepY = window.scrollY;
            applyBrowseData(fresh, { skipIfIdentical: true });
            if (keepY > 0) restoreScrollPosition(keepY);
          }
        })
        .catch(() => {});
      return;
    }

    renderSkeletonGrid(state.route.mode === 'root' ? 4 : 6);

    try {
      const data = await apiFetch(`/api/library/browse?${params.toString()}`);
      if (token !== state.activeRequestToken) return;
      writeRouteCache(cacheKey, data);
      applyBrowseData(data);
      if (opts.restoreScrollY !== undefined) restoreScrollPosition(opts.restoreScrollY);
      else if (pushHash) restoreScrollPosition(0);
    } catch (err) {
      if (token !== state.activeRequestToken) return;
      if (el.loadMoreWrap) el.loadMoreWrap.classList.add('hidden');
      if (err && (err.status === 403 || err.code === 'FORBIDDEN_SECTION')) {
        state.items = [];
        state.pinnedFeatured = [];
        state.recentlyWatched = [];
        state.mostViewed = [];
        renderEmptyState(
          'ليست لديك صلاحية الوصول إلى هذا القسم',
          err.message || 'هذا القسم غير مدرج ضمن الأقسام المسموح لحسابك بالوصول إليها.',
          true
        );
        return;
      }
      renderEmptyState('تعذر تحميل المحتوى من السيرفر', err.message || 'تأكد من تشغيل السيرفر المحلي وإعادة المحاولة.', true);
    }
  }

  async function loadMoreCards() {
    if (state.loadingMore || !state.pagination?.hasMore) return;
    const token = state.activeRequestToken;
    const pageSize = getBrowsePageSize();
    const nextPage = Number(state.pagination.page || 1) + 1;
    state.loadingMore = true;
    updateLoadMoreUi();

    try {
      const params = buildBrowseQueryParams(nextPage, pageSize);
      const data = await apiFetch(`/api/library/browse?${params.toString()}`);
      if (token !== state.activeRequestToken) return;

      const incoming = Array.isArray(data.items) ? data.items : [];
      const existingKeys = new Set(state.items.map((x) => `${x.kind || 'item'}:${x.id}`));
      const uniqueIncoming = incoming.filter((x) => !existingKeys.has(`${x.kind || 'item'}:${x.id}`));

      for (const it of uniqueIncoming) {
        if (it && it.kind === 'item' && it.isFavorite) {
          state.favoriteIds.add(Number(it.id));
        }
      }

      state.items = [...state.items, ...uniqueIncoming];
      const totalFromServer = Number(data.pagination?.total ?? data.counts?.total ?? state.items.length);
      state.pagination = {
        page: nextPage,
        limit: Number(data.pagination?.limit || pageSize),
        total: totalFromServer,
        totalPages: Number(data.pagination?.totalPages || Math.ceil(totalFromServer / pageSize)),
        hasMore: Boolean(data.pagination?.hasMore && uniqueIncoming.length > 0 && state.items.length < totalFromServer)
      };
      state.loadingMore = false;
      appendMoreCards(uniqueIncoming);
    } catch (_err) {
      if (token !== state.activeRequestToken) return;
      state.loadingMore = false;
      updateLoadMoreUi();
    }
  }

  function initProgressivePagination() {
    if (el.loadMoreBtn) {
      el.loadMoreBtn.addEventListener('click', () => {
        loadMoreCards();
      });
    }
    if ('IntersectionObserver' in window && el.loadMoreSentinel) {
      if (state.loadMoreObserver) state.loadMoreObserver.disconnect();
      state.loadMoreObserver = new IntersectionObserver((entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting && state.pagination?.hasMore && !state.loadingMore) {
            loadMoreCards();
          }
        }
      }, { rootMargin: '280px 0px' });
      state.loadMoreObserver.observe(el.loadMoreSentinel);
    }
  }

  function applySearchFilters(patch = {}) {
    const nextQ = patch.q !== undefined ? String(patch.q).trim() : (state.route.q || '');
    const nextSec = patch.sectionId !== undefined
      ? (patch.sectionId ? Number(patch.sectionId) : null)
      : state.route.sectionId;
    const nextCat = patch.category !== undefined ? String(patch.category).trim() : (state.route.category || '');
    const nextYear = patch.year !== undefined ? String(patch.year).trim() : (state.route.year || '');
    const nextType = patch.type !== undefined ? String(patch.type).trim() : (state.route.type || '');

    syncSearchInputs(nextQ);

    if (!nextQ && !nextCat && !nextYear && !nextType) {
      if (nextSec) {
        navigateToSection(nextSec);
      } else {
        navigateToRoot();
      }
      return;
    }

    state.route = {
      mode: 'search',
      sectionId: nextSec,
      itemId: null,
      filter: 'all',
      q: nextQ,
      category: nextCat,
      year: nextYear,
      type: nextType
    };
    loadCurrentRoute(true);
  }

  function navigateToRoot() {
    hideSearchSuggestions();
    state.route = { mode: 'root', sectionId: null, itemId: null, filter: 'all', q: '', category: '', year: '', type: '' };
    syncSearchInputs('');
    loadCurrentRoute(true);
  }

  function navigateToSection(sectionId) {
    hideSearchSuggestions();
    state.route = { mode: 'section', sectionId: Number(sectionId), itemId: null, filter: 'all', q: '', category: '', year: '', type: '' };
    syncSearchInputs('');
    fetch(`/api/library/section/${sectionId}/view`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'X-Requested-With': 'XMLHttpRequest' }
    }).catch(() => {});
    loadCurrentRoute(true);
  }

  function navigateToSectionSearch(sectionId, query) {
    const secId = Number(sectionId);
    if (!Number.isInteger(secId) || secId <= 0) {
      navigateToSearch(query);
      return;
    }
    const clean = String(query || '').trim();
    state.route = {
      mode: 'section',
      sectionId: secId,
      itemId: null,
      filter: 'all',
      q: clean,
      category: state.route.category || '',
      year: state.route.year || '',
      type: state.route.type || ''
    };
    loadCurrentRoute(true);
  }

  function navigateToFolder(itemId) {
    hideSearchSuggestions();
    state.route = { mode: 'item', sectionId: null, itemId: Number(itemId), filter: 'all', q: '', category: '', year: '', type: '' };
    syncSearchInputs('');
    loadCurrentRoute(true);
  }

  function navigateToFilter(filterMode) {
    hideSearchSuggestions();
    state.route = { mode: filterMode, sectionId: null, itemId: null, filter: filterMode, q: '', category: '', year: '', type: '' };
    syncSearchInputs('');
    loadCurrentRoute(true);
  }

  function navigateToSearch(query) {
    const clean = String(query || '').trim();
    if (!clean && !state.route.category && !state.route.year && !state.route.type) {
      navigateToRoot();
      return;
    }
    applySearchFilters({ q: clean });
  }

  function navigateBack() {
    if (navHistory.overlayStack.length > 0) {
      if (navHistory.depth > 0) {
        history.back();
        return;
      }
      const top = navHistory.overlayStack.pop();
      if (top) top.closeFn(true);
      return;
    }
    if (navHistory.depth > 0 && state.route.mode !== 'root') {
      history.back();
      return;
    }
    if (state.route.mode === 'section' && state.route.q) {
      return navigateToSection(state.route.sectionId);
    }
    if (state.parentTarget) {
      if (state.parentTarget.kind === 'item') return navigateToFolder(state.parentTarget.id);
      if (state.parentTarget.kind === 'section') return navigateToSection(state.parentTarget.id);
    }
    navigateToRoot();
  }

  // ========================================================================
  // Card Click Dispatcher (Sections, Folders, Videos, Audio, Images, Articles, Links, Files)
  // ========================================================================
  function handleCardActivate(card) {
    if (!card) return;
    if (card.kind === 'section') {
      navigateToSection(card.sectionId || card.id);
      return;
    }
    if (card.type === 'folder') {
      navigateToFolder(card.itemId || card.id);
      return;
    }
    if (card.type === 'movie' || card.type === 'video' || card.type === 'audio') {
      openMediaPlayer(card.itemId || card.id);
      return;
    }
    if (card.type === 'article') {
      openArticleReader(card.itemId || card.id, card.downloadUrl);
      return;
    }
    if (card.type === 'image' || card.type === 'link' || card.type === 'download' || card.type === 'file') {
      openImageOrFileModal(card);
      return;
    }
    if (card.downloadUrl) {
      openImageOrFileModal(card);
      return;
    }
    showToast('لا يوجد ملف متاح للتشغيل أو التنزيل لهذا العنصر');
  }

  // ========================================================================
  // Modal Management (Synced with Browser/WebView Back Stack)
  // ========================================================================
  function openModal(modalId) {
    const modal = document.getElementById(modalId);
    if (!modal) return;
    const wasHidden = modal.classList.contains('hidden');
    modal.classList.remove('hidden');
    document.body.style.overflow = 'hidden';
    if (wasHidden) {
      pushOverlayHistory(modalId, () => closeModal(modalId, true));
    }
  }

  function closeModal(modalId, fromPopstate = false) {
    const modal = document.getElementById(modalId);
    if (!modal) return;
    const wasOpen = !modal.classList.contains('hidden');
    if (modalId === 'playerModal') {
      if (typeof state.activePlayerCleanup === 'function') {
        const fn = state.activePlayerCleanup;
        state.activePlayerCleanup = null;
        fn(true);
      }
      if (document.fullscreenElement && typeof document.exitFullscreen === 'function') {
        document.exitFullscreen().catch(() => {});
      } else if (document.webkitFullscreenElement && typeof document.webkitExitFullscreen === 'function') {
        try { document.webkitExitFullscreen(); } catch (_e) {}
      } else if (document.msFullscreenElement && typeof document.msExitFullscreen === 'function') {
        try { document.msExitFullscreen(); } catch (_e) {}
      }
      document.documentElement.classList.remove('has-pseudo-fullscreen');
      try {
        if (screen.orientation && typeof screen.orientation.unlock === 'function') {
          screen.orientation.unlock();
        }
      } catch (_e) {}
      el.playerStage.replaceChildren();
      if (el.playerInfoCard) {
        el.playerInfoCard.replaceChildren();
        el.playerInfoCard.classList.add('hidden');
      }
      if (el.playerMovieControls) {
        el.playerMovieControls.replaceChildren();
        el.playerMovieControls.classList.add('hidden');
      }
      if (el.playerPrevTopBtn) el.playerPrevTopBtn.classList.add('hidden');
      if (el.playerNextTopBtn) el.playerNextTopBtn.classList.add('hidden');
    } else if (modalId === 'liveModal') {
      if (typeof state.activeLiveCleanup === 'function') {
        const liveCleanup = state.activeLiveCleanup;
        state.activeLiveCleanup = null;
        liveCleanup();
      }
      if (document.fullscreenElement && typeof document.exitFullscreen === 'function') {
        document.exitFullscreen().catch(() => {});
      } else if (document.webkitFullscreenElement && typeof document.webkitExitFullscreen === 'function') {
        try { document.webkitExitFullscreen(); } catch (_e) {}
      } else if (document.msFullscreenElement && typeof document.msExitFullscreen === 'function') {
        try { document.msExitFullscreen(); } catch (_e) {}
      }
      document.documentElement.classList.remove('has-pseudo-fullscreen');
      try {
        if (screen.orientation && typeof screen.orientation.unlock === 'function') {
          screen.orientation.unlock();
        }
      } catch (_e) {}
      el.livePlayerWrap.replaceChildren();
      el.livePlayerWrap.classList.add('hidden');
    } else if (modalId === 'imageModal') {
      if (el.imageModalStage) el.imageModalStage.replaceChildren();
      if (el.imageModalActions) el.imageModalActions.replaceChildren();
      if (el.imagePrevBtn) el.imagePrevBtn.classList.add('hidden');
      if (el.imageNextBtn) el.imageNextBtn.classList.add('hidden');
    }

    modal.classList.add('hidden');

    const anyOpen = Array.from(document.querySelectorAll('.modal-overlay')).some(
      (m) => !m.classList.contains('hidden')
    );
    if (!anyOpen && !el.mobileDrawer.classList.contains('open')) {
      document.body.style.overflow = '';
    }
    if (wasOpen) {
      popOverlayHistory(modalId, fromPopstate);
    }
  }

  function closeAllModals(fromPopstate = false) {
    ['playerModal', 'liveModal', 'articleModal', 'imageModal', 'utilityModal'].forEach((id) => closeModal(id, fromPopstate));
  }

  // ========================================================================
  // Integrated Cinema Media Player (In-Page, Resume, Subtitles, Quality, Prev/Next)
  // ========================================================================
  async function persistPlaybackProgress(payload, useBeacon = false) {
    const entry = {
      itemId: Number(payload.itemId),
      videoIndex: Number(payload.videoIndex || 0),
      subtitleIndex: Number(payload.subtitleIndex ?? -1),
      positionSeconds: Number(payload.positionSeconds || 0),
      durationSeconds: Number(payload.durationSeconds || 0),
      percent: payload.durationSeconds > 0
        ? Math.min(100, Math.max(0, Math.round((payload.positionSeconds / payload.durationSeconds) * 100)))
        : 0,
      completed: Boolean(payload.completed)
    };
    state.progressMap[String(entry.itemId)] = entry;
    writeLocalProgressEntry(entry.itemId, entry.completed ? null : entry);

    const bodyStr = JSON.stringify(payload);
    if (useBeacon && typeof navigator.sendBeacon === 'function') {
      try {
        const blob = new Blob([bodyStr], { type: 'text/plain; charset=utf-8' });
        navigator.sendBeacon('/api/playback/progress', blob);
        return;
      } catch (_e) {
        // fallback to fetch below
      }
    }

    try {
      const devId = getClientDeviceId();
      const headers = {
        'Content-Type': 'application/json; charset=utf-8',
        'X-Requested-With': 'XMLHttpRequest'
      };
      if (devId) headers['X-Alkamel-Device'] = devId;
      await fetch('/api/playback/progress', {
        method: 'POST',
        credentials: 'same-origin',
        keepalive: Boolean(useBeacon),
        headers,
        body: bodyStr
      });
    } catch (_e) {
      // Local storage fallback already saved
    }
  }

  async function openMediaPlayer(itemId) {
    // Clean up any previously open item cleanly and flush its progress first
    if (typeof state.activePlayerCleanup === 'function') {
      const prevCleanup = state.activePlayerCleanup;
      state.activePlayerCleanup = null;
      prevCleanup(true);
    }

    try {
      const data = await apiFetch(`/api/library/item/${itemId}`);
      const item = data.item;
      if (!item) return;

      const prevItem = data.prevItem || null;
      const nextItem = data.nextItem || null;
      const sectionName = data.sectionName || '';

      fetch(`/api/library/item/${item.id}/view`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'X-Requested-With': 'XMLHttpRequest' }
      }).catch(() => {});

      el.playerModalTitle.textContent = item.title || 'مشغل الفيديو المتكامل';

      // Wire Header Next / Previous buttons
      if (el.playerPrevTopBtn) {
        el.playerPrevTopBtn.classList.toggle('hidden', !prevItem && !nextItem);
        el.playerPrevTopBtn.disabled = !prevItem;
        el.playerPrevTopBtn.title = prevItem ? `السابق: ${prevItem.title}` : 'لا يوجد عنصر سابق';
        el.playerPrevTopBtn.onclick = prevItem ? () => openMediaPlayer(prevItem.id) : null;
      }
      if (el.playerNextTopBtn) {
        el.playerNextTopBtn.classList.toggle('hidden', !prevItem && !nextItem);
        el.playerNextTopBtn.disabled = !nextItem;
        el.playerNextTopBtn.title = nextItem ? `التالي: ${nextItem.title}` : 'لا يوجد عنصر تالٍ';
        el.playerNextTopBtn.onclick = nextItem ? () => openMediaPlayer(nextItem.id) : null;
      }

      const assets = item.movieAssets || null;
      const movieVideos = assets && Array.isArray(assets.videos) ? assets.videos : [];
      const movieSubtitles = assets && Array.isArray(assets.subtitles) ? assets.subtitles : [];
      const movieImages = assets && Array.isArray(assets.images) ? assets.images : [];

      // Merge server resume progress with local mirror
      const localMap = readLocalProgressMap();
      const serverProg = data.resumeProgress || null;
      const localProg = localMap[String(item.id)] || null;
      const initialResume = (serverProg && Number(serverProg.positionSeconds || 0) >= 3 && !serverProg.completed)
        ? serverProg
        : (localProg && Number(localProg.positionSeconds || 0) >= 3 && !localProg.completed ? localProg : null);

      let activeVideoIdx = movieVideos.length > 0
        ? Math.max(0, movieVideos.findIndex((v) => v.isSelected || v.selected))
        : 0;
      if (initialResume && Number.isInteger(initialResume.videoIndex) && initialResume.videoIndex >= 0 && initialResume.videoIndex < movieVideos.length) {
        activeVideoIdx = initialResume.videoIndex;
      }

      let activeSubIdx = movieSubtitles.findIndex((s) => s.isSelected || s.selected);
      if (initialResume && Number.isInteger(initialResume.subtitleIndex) && initialResume.subtitleIndex >= -1 && initialResume.subtitleIndex < movieSubtitles.length) {
        activeSubIdx = initialResume.subtitleIndex;
      }

      let activeImageIdx = movieImages.findIndex((im) => im.isSelected || im.selected);
      let activeSpeed = 1;
      let resumeApplied = false;
      let lastSavedAtMs = 0;
      let lastSavedSec = -1;
      let mediaElement = null;
      let playerShell = null;
      let idleTimer = null;
      let controlsSyncRefs = null;
      let closedFlag = false;

      function getCurrentVideo() {
        if (movieVideos.length > 0) {
          return movieVideos[activeVideoIdx] || movieVideos[0];
        }
        return item.streamUrl
          ? {
              index: 0,
              name: item.title,
              ext: item.extension || '',
              sizeFormatted: item.fileSizeFormatted || '',
              qualityLabel: item.extension ? item.extension.replace('.', '').toUpperCase() : 'فيديو',
              browserFriendly: true,
              mimeType: '',
              streamUrl: item.streamUrl,
              downloadUrl: item.downloadUrl || ''
            }
          : null;
      }

      function getCurrentPosterUrl() {
        if (activeImageIdx >= 0 && movieImages[activeImageIdx]) {
          return movieImages[activeImageIdx].imageUrl || movieImages[activeImageIdx].url || '';
        }
        return item.posterUrl || '';
      }

      function flushCurrentProgress(force = false, useBeacon = false, isEnded = false) {
        if (!mediaElement || !item.id) return;
        const pos = Number(mediaElement.currentTime || 0);
        const dur = Number(mediaElement.duration || 0);
        if (!Number.isFinite(pos)) return;
        if (!force && !isEnded) {
          const now = Date.now();
          if (now - lastSavedAtMs < 4500 && Math.abs(pos - lastSavedSec) < 5) return;
        }
        if (pos < 2 && !isEnded) return;
        lastSavedAtMs = Date.now();
        lastSavedSec = pos;
        persistPlaybackProgress(
          {
            itemId: item.id,
            videoIndex: activeVideoIdx,
            subtitleIndex: activeSubIdx,
            positionSeconds: isEnded ? 0 : pos,
            durationSeconds: Number.isFinite(dur) ? dur : 0,
            completed: Boolean(isEnded)
          },
          useBeacon
        );
      }

      function updateMetaHeader(activeVideo) {
        const metaParts = [];
        if (item.badgeLabel) metaParts.push(item.badgeLabel);
        if (activeVideo && activeVideo.qualityLabel) metaParts.push(activeVideo.qualityLabel);
        if (activeVideo && activeVideo.sizeFormatted) metaParts.push(activeVideo.sizeFormatted);
        else if (item.fileSizeFormatted) metaParts.push(item.fileSizeFormatted);
        if (movieSubtitles.length > 0) metaParts.push(`${formatNumber(movieSubtitles.length)} ترجمة`);
        if (state.config.showViewsCounter) metaParts.push(`${formatNumber((item.views || 0) + 1)} مشاهدة`);
        el.playerModalMeta.textContent = metaParts.join(' • ');
      }

      function renderInfoCard(activeVideo) {
        if (!el.playerInfoCard) return;
        el.playerInfoCard.replaceChildren();
        el.playerInfoCard.classList.remove('hidden');

        const posterUrl = getCurrentPosterUrl();
        if (posterUrl) {
          const img = document.createElement('img');
          img.className = 'player-info-poster';
          img.src = posterUrl;
          img.alt = item.title || 'غلاف الفيلم';
          img.loading = 'lazy';
          img.decoding = 'async';
          el.playerInfoCard.appendChild(img);
        } else {
          const fallback = document.createElement('div');
          fallback.className = `player-info-poster-fallback ${resolveGradientClass(item.gradient)}`;
          fallback.appendChild(createSvgIcon(item.icon || 'film'));
          el.playerInfoCard.appendChild(fallback);
        }

        const body = document.createElement('div');
        body.className = 'player-info-body';

        const titleEl = document.createElement('div');
        titleEl.className = 'player-info-title';
        titleEl.textContent = item.title || 'بدون عنوان';
        body.appendChild(titleEl);

        const chips = document.createElement('div');
        chips.className = 'player-info-chips';

        const addChip = (text, accent = false) => {
          if (!text) return;
          const chip = document.createElement('span');
          chip.className = accent ? 'player-info-chip chip-accent' : 'player-info-chip';
          chip.textContent = text;
          chips.appendChild(chip);
        };

        addChip(sectionName || item.subtitle || item.badgeLabel, true);
        if (activeVideo && activeVideo.qualityLabel) addChip(activeVideo.qualityLabel);
        if (activeVideo && activeVideo.sizeFormatted) addChip(activeVideo.sizeFormatted);
        else if (item.fileSizeFormatted) addChip(item.fileSizeFormatted);
        if (movieSubtitles.length > 0) {
          addChip(activeSubIdx >= 0 && movieSubtitles[activeSubIdx]
            ? `الترجمة: ${movieSubtitles[activeSubIdx].name}`
            : `${formatNumber(movieSubtitles.length)} ملف ترجمة`);
        }
        if (state.config.showViewsCounter) {
          addChip(`${formatNumber((item.views || 0) + 1)} مشاهدة`);
        }
        body.appendChild(chips);

        if (activeVideo && activeVideo.name) {
          const fileLine = document.createElement('div');
          fileLine.className = 'player-info-file';
          fileLine.textContent = activeVideo.name;
          body.appendChild(fileLine);
        }

        el.playerInfoCard.appendChild(body);
      }

      function applySubtitleTrack() {
        if (!mediaElement || mediaElement.tagName !== 'VIDEO') return;
        Array.from(mediaElement.querySelectorAll('track')).forEach((t) => t.remove());
        if (activeSubIdx >= 0 && movieSubtitles[activeSubIdx]) {
          const sub = movieSubtitles[activeSubIdx];
          const track = document.createElement('track');
          track.kind = 'subtitles';
          track.srclang = 'ar';
          track.label = sub.name || 'الترجمة';
          track.src = sub.vttUrl;
          track.default = true;
          mediaElement.appendChild(track);
          const enableShowing = () => {
            if (!mediaElement || !mediaElement.textTracks) return;
            for (let i = 0; i < mediaElement.textTracks.length; i += 1) {
              mediaElement.textTracks[i].mode = i === mediaElement.textTracks.length - 1 ? 'showing' : 'disabled';
            }
          };
          track.addEventListener('load', enableShowing);
          setTimeout(enableShowing, 90);
        }
        if (controlsSyncRefs && controlsSyncRefs.syncSubMenu) controlsSyncRefs.syncSubMenu();
        renderInfoCard(getCurrentVideo());
      }

      function renderActionButtons(activeVideo) {
        el.playerActions.replaceChildren();
        const streamUrl = activeVideo ? activeVideo.streamUrl : item.streamUrl;
        const downloadAllowed = item.downloadAllowed !== false;
        const downloadUrl = downloadAllowed
          ? ((activeVideo && activeVideo.downloadUrl) || item.downloadUrl || '')
          : '';

        const isFavNow = Boolean(item.isFavorite || state.favoriteIds.has(Number(item.id)));
        const favBtn = document.createElement('button');
        favBtn.type = 'button';
        favBtn.className = 'btn btn-fav-action' + (isFavNow ? ' is-fav' : '');
        favBtn.setAttribute('data-fav-item-id', String(item.id));
        favBtn.setAttribute('aria-pressed', isFavNow ? 'true' : 'false');
        favBtn.append(createHeartSvg(isFavNow), document.createTextNode(isFavNow ? 'في المفضلة' : 'إضافة للمفضلة'));
        favBtn.addEventListener('click', async () => {
          const next = await toggleFavoriteForItem(item.id, item.title);
          item.isFavorite = next;
        });
        el.playerActions.appendChild(favBtn);

        if (prevItem) {
          const prevBtn = document.createElement('button');
          prevBtn.type = 'button';
          prevBtn.className = 'btn btn-secondary';
          prevBtn.textContent = `السابق: ${prevItem.title}`;
          prevBtn.addEventListener('click', () => openMediaPlayer(prevItem.id));
          el.playerActions.appendChild(prevBtn);
        }

        if (nextItem) {
          const nextBtn = document.createElement('button');
          nextBtn.type = 'button';
          nextBtn.className = 'btn btn-secondary';
          nextBtn.textContent = `التالي: ${nextItem.title}`;
          nextBtn.addEventListener('click', () => openMediaPlayer(nextItem.id));
          el.playerActions.appendChild(nextBtn);
        }

        if (downloadAllowed && downloadUrl) {
          const activeSizeBytes = Number((activeVideo && activeVideo.size) || item.fileSize || 0);
          const activeSizeLabel = (activeVideo && activeVideo.sizeFormatted) || item.fileSizeFormatted || (activeSizeBytes > 0 ? formatBytesClient(activeSizeBytes) : '');
          const dlBtn = document.createElement('button');
          dlBtn.type = 'button';
          dlBtn.className = 'btn btn-secondary';
          dlBtn.append(
            createSvgIcon('download'),
            document.createTextNode(activeSizeLabel ? `تحميل مباشر (${activeSizeLabel})` : 'تحميل مباشر')
          );
          dlBtn.addEventListener('click', () => {
            flushCurrentProgress(true, false, false);
            startManagedDownload({
              itemId: item.id,
              url: toAbsoluteUrl(downloadUrl),
              fileName: (activeVideo && activeVideo.name) || `${item.title || 'video'}${item.extension || '.mp4'}`,
              totalBytes: activeSizeBytes,
              videoIndex: activeVideo ? activeVideo.index : null
            });
          });
          el.playerActions.appendChild(dlBtn);
        } else if (!downloadAllowed && (streamUrl || item.mediaUrl || Number(item.fileSize || 0) > 0 || movieVideos.length > 0)) {
          const pausedBadge = document.createElement('span');
          pausedBadge.className = 'download-paused-badge';
          pausedBadge.setAttribute('role', 'status');
          pausedBadge.textContent = `⏸ ${item.downloadBadgeText || item.downloadBlockedReason || 'التحميل متوقف مؤقتاً للمشاهدة فقط'}`;
          el.playerActions.appendChild(pausedBadge);
        }

        if (activeSubIdx >= 0 && movieSubtitles[activeSubIdx] && movieSubtitles[activeSubIdx].rawUrl) {
          const subDl = document.createElement('a');
          subDl.href = toAbsoluteUrl(movieSubtitles[activeSubIdx].rawUrl);
          subDl.className = 'btn btn-secondary';
          subDl.setAttribute('download', movieSubtitles[activeSubIdx].name || 'subtitle.srt');
          subDl.textContent = 'تنزيل ملف الترجمة';
          el.playerActions.appendChild(subDl);
        }

        const reportBtn = document.createElement('button');
        reportBtn.type = 'button';
        reportBtn.className = 'btn btn-danger-ghost';
        reportBtn.textContent = 'الإبلاغ عن مشكلة';
        reportBtn.addEventListener('click', () => {
          closeModal('playerModal');
          openReportModal(item);
        });
        el.playerActions.appendChild(reportBtn);
      }

      function describeVideoError(videoEl, activeVideo) {
        const err = videoEl ? videoEl.error : null;
        const extLabel = activeVideo && activeVideo.ext ? activeVideo.ext.toUpperCase() : '';
        if (!err) {
          return {
            title: 'تعذر تشغيل الفيديو داخل المتصفح',
            message: 'لم يتمكن المشغل من تحميل دفق الفيديو من السيرفر. تأكد من اتصالك بالشبكة المحلية أو جرّب إعادة المحاولة.'
          };
        }
        if (err.code === 1) {
          return {
            title: 'تم إيقاف تحميل الفيديو',
            message: 'توقف جلب ملف الفيديو قبل اكتماله. اضغط «إعادة المحاولة» لاستئناف التشغيل.'
          };
        }
        if (err.code === 2) {
          return {
            title: 'انقطع الاتصال بالسيرفر المحلي',
            message: 'حدث خطأ شبكي أثناء جلب بيانات الفيديو (HTTP Range). تأكد من استقرار الشبكة وتشغيل سيرفر استراحة الكامل.'
          };
        }
        if (err.code === 3) {
          return {
            title: 'تعذر فك ترميز ملف الفيديو',
            message: `ملف الفيديو (${extLabel || 'الوسائط'}) يستخدم ترميزاً غير مدعوم بالكامل في هذا المتصفح أو أن الملف تالف. يمكنك إعادة المحاولة أو تنزيل الملف مباشرة.`
          };
        }
        return {
          title: 'صيغة الفيديو غير مدعومة في هذا المتصفح',
          message: extLabel
            ? `متصفحك لا يدعم تشغيل الصيغة ${extLabel} مباشرة. يُفضّل استخدام نسخ MP4 أو WebM داخل المتصفح، أو تنزيل الملف مباشرة.`
            : 'تعذر العثور على مصدر الفيديو أو أن صيغته غير مدعومة في هذا المتصفح.'
        };
      }

      function mountMediaSource(autoplay = true, preserveTimeSec = null) {
        const activeVideo = getCurrentVideo();
        updateMetaHeader(activeVideo);
        renderInfoCard(activeVideo);
        renderActionButtons(activeVideo);

        el.playerStage.replaceChildren();
        mediaElement = null;
        playerShell = null;
        controlsSyncRefs = null;

        if (!activeVideo || !activeVideo.streamUrl) {
          const emptyErr = document.createElement('div');
          emptyErr.className = 'vp-error-overlay';
          emptyErr.style.position = 'relative';
          emptyErr.style.minHeight = '220px';
          const ico = document.createElement('div');
          ico.className = 'vp-error-icon';
          ico.appendChild(createPlayerSvg('alert'));
          const t = document.createElement('div');
          t.className = 'vp-error-title';
          t.textContent = 'لا يوجد ملف فيديو قابل للتشغيل';
          const m = document.createElement('div');
          m.className = 'vp-error-msg';
          m.textContent = 'لم يتم العثور على ملف فيديو صالح لهذا العنصر على السيرفر.';
          emptyErr.append(ico, t, m);
          el.playerStage.appendChild(emptyErr);
          return;
        }

        // Plain Audio Mode
        if (item.type === 'audio') {
          const audio = document.createElement('audio');
          audio.controls = true;
          audio.preload = 'metadata';
          if (!downloadAllowed) {
            audio.setAttribute('controlsList', 'nodownload noplaybackrate');
            audio.addEventListener('contextmenu', (ev) => ev.preventDefault());
          }
          audio.src = activeVideo.streamUrl;
          el.playerStage.appendChild(audio);
          mediaElement = audio;
          if (initialResume && !resumeApplied && initialResume.positionSeconds >= 3) {
            audio.addEventListener('loadedmetadata', () => {
              if (!resumeApplied && Number.isFinite(audio.duration) && initialResume.positionSeconds < audio.duration - 4) {
                audio.currentTime = initialResume.positionSeconds;
                resumeApplied = true;
              }
            }, { once: true });
          }
          audio.addEventListener('timeupdate', () => flushCurrentProgress(false, false, false));
          audio.addEventListener('pause', () => flushCurrentProgress(true, false, false));
          audio.addEventListener('ended', () => flushCurrentProgress(true, false, true));
          if (autoplay) audio.play().catch(() => {});
          return;
        }

        // Integrated Cinema Video Player Shell
        const shell = document.createElement('div');
        shell.className = 'alkamel-player';
        playerShell = shell;

        const video = document.createElement('video');
        video.preload = 'metadata';
        video.setAttribute('playsinline', '');
        video.setAttribute('webkit-playsinline', '');
        video.setAttribute('x5-playsinline', '');
        video.setAttribute('controlsList', downloadAllowed ? 'nodownload' : 'nodownload noplaybackrate');
        if (!downloadAllowed) {
          video.setAttribute('disableRemotePlayback', '');
          video.dataset.downloadBlocked = '1';
          video.addEventListener('contextmenu', (ev) => ev.preventDefault());
          video.addEventListener('dragstart', (ev) => ev.preventDefault());
          shell.addEventListener('contextmenu', (ev) => ev.preventDefault());
        }
        const poster = getCurrentPosterUrl();
        if (poster) video.poster = toAbsoluteUrl(poster);
        const safeStreamUrl = toAbsoluteUrl(activeVideo.streamUrl);
        video.src = safeStreamUrl;
        video.playbackRate = activeSpeed;

        let stallTimer = null;
        let loadWatchdogTimer = null;
        let autoRetryCount = 0;
        let pendingRetrySeekSec = null;
        let isReconnecting = false;

        // Restore saved device volume & mute preference
        try {
          const savedVol = Number.parseFloat(localStorage.getItem(VOLUME_STORAGE_KEY) || '');
          if (Number.isFinite(savedVol) && savedVol >= 0 && savedVol <= 1) video.volume = savedVol;
          video.muted = localStorage.getItem(MUTED_STORAGE_KEY) === '1';
        } catch (_e) { /* ignore */ }

        // Loading spinner overlay
        const loader = document.createElement('div');
        loader.className = 'vp-loader';
        const ring = document.createElement('div');
        ring.className = 'vp-loader-ring';
        const loaderText = document.createElement('span');
        loaderText.textContent = 'جارٍ تحميل الفيديو...';
        loader.append(ring, loaderText);

        // Resume notification banner (shown only when genuinely resumed)
        const resumeBanner = document.createElement('div');
        resumeBanner.className = 'vp-resume-banner hidden';
        const resumeLabel = document.createElement('span');
        const restartBtn = document.createElement('button');
        restartBtn.type = 'button';
        restartBtn.className = 'vp-resume-reset';
        restartBtn.textContent = 'من البداية';
        restartBtn.addEventListener('click', () => {
          video.currentTime = 0;
          resumeBanner.classList.add('hidden');
          const devId = getClientDeviceId();
          const hdrs = { 'X-Requested-With': 'XMLHttpRequest' };
          if (devId) hdrs['X-Alkamel-Device'] = devId;
          fetch(`/api/playback/progress/${item.id}`, { method: 'DELETE', credentials: 'same-origin', headers: hdrs }).catch(() => {});
          delete state.progressMap[String(item.id)];
          writeLocalProgressEntry(item.id, null);
        });
        resumeBanner.append(resumeLabel, restartBtn);

        // Clear Error Overlay (hidden until real playback error occurs)
        const errorOverlay = document.createElement('div');
        errorOverlay.className = 'vp-error-overlay hidden';

        function clearPlaybackWatchdogs() {
          clearTimeout(stallTimer);
          clearTimeout(loadWatchdogTimer);
          stallTimer = null;
          loadWatchdogTimer = null;
        }

        function reloadVideoStreamCleanly(targetTimeSec = null, shouldPlay = true) {
          if (closedFlag) return;
          clearPlaybackWatchdogs();
          isReconnecting = true;
          const fallbackSec = Number.isFinite(video.currentTime) && video.currentTime > 1
            ? video.currentTime
            : (preserveTimeSec !== null && Number.isFinite(preserveTimeSec) ? preserveTimeSec : 0);
          pendingRetrySeekSec = Number.isFinite(targetTimeSec) && targetTimeSec > 0 ? targetTimeSec : fallbackSec;
          errorOverlay.classList.add('hidden');
          loaderText.textContent = 'جارٍ إعادة الاتصال ببث الفيديو...';
          loader.classList.remove('hidden');
          try { video.pause(); } catch (_e) {}
          video.src = appendRetryParam(activeVideo.streamUrl);
          video.load();
          startLoadWatchdog();
          if (shouldPlay) {
            video.play().catch(() => {
              if (!closedFlag && video.readyState >= 2) {
                loader.classList.add('hidden');
                syncPlayButton();
              }
            });
          }
        }

        function startLoadWatchdog() {
          clearTimeout(loadWatchdogTimer);
          loadWatchdogTimer = setTimeout(() => {
            if (closedFlag || !errorOverlay.classList.contains('hidden')) return;
            if (video.readyState < 2 && !video.ended) {
              showPlayerError(
                'استغرق تحميل الفيديو وقتاً أطول من المعتاد',
                'قد يكون الاتصال بالشبكة المحلية بطيئاً أو انقطع طلب البث (HTTP Range). اضغط «إعادة المحاولة» لاستئناف التشغيل.'
              );
            }
          }, 15000);
        }

        function showPlayerError(titleText, msgText) {
          clearPlaybackWatchdogs();
          isReconnecting = false;
          loader.classList.add('hidden');
          errorOverlay.replaceChildren();
          const ico = document.createElement('div');
          ico.className = 'vp-error-icon';
          ico.appendChild(createPlayerSvg('alert'));
          const t = document.createElement('div');
          t.className = 'vp-error-title';
          t.textContent = titleText;
          const m = document.createElement('div');
          m.className = 'vp-error-msg';
          m.textContent = msgText;

          const acts = document.createElement('div');
          acts.className = 'vp-error-actions';

          const retryBtn = document.createElement('button');
          retryBtn.type = 'button';
          retryBtn.className = 'btn btn-primary';
          retryBtn.textContent = 'إعادة المحاولة';
          retryBtn.addEventListener('click', (ev) => {
            ev.stopPropagation();
            autoRetryCount = 0;
            reloadVideoStreamCleanly(null, true);
          });
          acts.appendChild(retryBtn);

          // If another browser-friendly copy (MP4/WebM) exists in folder, offer one-click switch
          const compatIdx = movieVideos.findIndex((v, idx) => idx !== activeVideoIdx && v.browserFriendly);
          if (compatIdx >= 0) {
            const switchBtn = document.createElement('button');
            switchBtn.type = 'button';
            switchBtn.className = 'btn btn-secondary';
            switchBtn.textContent = `تجربة نسخة متوافقة (${movieVideos[compatIdx].qualityLabel})`;
            switchBtn.addEventListener('click', (ev) => {
              ev.stopPropagation();
              activeVideoIdx = compatIdx;
              mountMediaSource(true, video.currentTime || 0);
            });
            acts.appendChild(switchBtn);
          }

          if (activeVideo && activeVideo.downloadUrl) {
            const dlErrBtn = document.createElement('button');
            dlErrBtn.type = 'button';
            dlErrBtn.className = 'btn btn-secondary';
            dlErrBtn.textContent = 'تحميل مباشر';
            dlErrBtn.addEventListener('click', (ev) => {
              ev.stopPropagation();
              flushCurrentProgress(true, false, false);
              startManagedDownload({
                itemId: item.id,
                url: toAbsoluteUrl(activeVideo.downloadUrl),
                fileName: activeVideo.name || `${item.title || 'video'}${item.extension || '.mp4'}`,
                totalBytes: Number(activeVideo.size || item.fileSize || 0),
                videoIndex: activeVideo.index
              });
            });
            acts.appendChild(dlErrBtn);
          }

          errorOverlay.append(ico, t, m, acts);
          errorOverlay.classList.remove('hidden');
        }

        // Controls Bar
        const controls = document.createElement('div');
        controls.className = 'vp-controls';

        // Progress Scrubber Row (LTR)
        const progressRow = document.createElement('div');
        progressRow.className = 'vp-progress-row';

        const currentTimeEl = document.createElement('span');
        currentTimeEl.className = 'vp-time';
        currentTimeEl.textContent = '00:00';

        const seekWrap = document.createElement('div');
        seekWrap.className = 'vp-seek-wrap';
        const seekRange = document.createElement('input');
        seekRange.type = 'range';
        seekRange.className = 'vp-seek-range';
        seekRange.min = '0';
        seekRange.max = '1000';
        seekRange.value = '0';
        seekRange.setAttribute('aria-label', 'شريط التقديم والترجيع');
        seekWrap.appendChild(seekRange);

        const durationTimeEl = document.createElement('span');
        durationTimeEl.className = 'vp-time';
        durationTimeEl.textContent = '00:00';

        progressRow.append(currentTimeEl, seekWrap, durationTimeEl);

        // Buttons Row
        const buttonsRow = document.createElement('div');
        buttonsRow.className = 'vp-buttons-row';

        const rightGroup = document.createElement('div');
        rightGroup.className = 'vp-group';

        const playBtn = document.createElement('button');
        playBtn.type = 'button';
        playBtn.className = 'vp-btn';
        playBtn.setAttribute('aria-label', 'تشغيل أو إيقاف مؤقت');
        playBtn.appendChild(createPlayerSvg('play'));

        const back10Btn = document.createElement('button');
        back10Btn.type = 'button';
        back10Btn.className = 'vp-btn';
        back10Btn.title = 'ترجيع 10 ثوانٍ';
        back10Btn.setAttribute('aria-label', 'ترجيع 10 ثوانٍ');
        back10Btn.append(createPlayerSvg('seek-back'), document.createTextNode('10'));

        const fwd10Btn = document.createElement('button');
        fwd10Btn.type = 'button';
        fwd10Btn.className = 'vp-btn';
        fwd10Btn.title = 'تقديم 10 ثوانٍ';
        fwd10Btn.setAttribute('aria-label', 'تقديم 10 ثوانٍ');
        fwd10Btn.append(document.createTextNode('10'), createPlayerSvg('seek-fwd'));

        const prevBtn = document.createElement('button');
        prevBtn.type = 'button';
        prevBtn.className = 'vp-btn';
        prevBtn.disabled = !prevItem;
        prevBtn.title = prevItem ? `السابق: ${prevItem.title}` : 'لا يوجد عنصر سابق';
        prevBtn.setAttribute('aria-label', 'السابق');
        prevBtn.append(createPlayerSvg('prev'), document.createTextNode('السابق'));
        if (prevItem) prevBtn.addEventListener('click', () => openMediaPlayer(prevItem.id));

        const nextBtn = document.createElement('button');
        nextBtn.type = 'button';
        nextBtn.className = 'vp-btn';
        nextBtn.disabled = !nextItem;
        nextBtn.title = nextItem ? `التالي: ${nextItem.title}` : 'لا يوجد عنصر تالٍ';
        nextBtn.setAttribute('aria-label', 'التالي');
        nextBtn.append(document.createTextNode('التالي'), createPlayerSvg('next'));
        if (nextItem) nextBtn.addEventListener('click', () => openMediaPlayer(nextItem.id));

        // Volume Control Group
        const volWrap = document.createElement('div');
        volWrap.className = 'vp-volume-wrap';
        const muteBtn = document.createElement('button');
        muteBtn.type = 'button';
        muteBtn.className = 'vp-btn';
        muteBtn.style.background = 'transparent';
        muteBtn.setAttribute('aria-label', 'كتم الصوت أو تشغيله');
        const volSlider = document.createElement('input');
        volSlider.type = 'range';
        volSlider.className = 'vp-volume-slider';
        volSlider.min = '0';
        volSlider.max = '1';
        volSlider.step = '0.05';
        volSlider.value = String(video.muted ? 0 : video.volume);
        volSlider.setAttribute('aria-label', 'مستوى الصوت');
        volWrap.append(muteBtn, volSlider);

        rightGroup.append(playBtn, back10Btn, fwd10Btn, prevBtn, nextBtn, volWrap);

        const leftGroup = document.createElement('div');
        leftGroup.className = 'vp-group';

        // Close any open popovers helper
        const popovers = [];
        function closeAllPopovers(except = null) {
          popovers.forEach((p) => {
            if (p !== except) p.classList.add('hidden');
          });
        }

        // In-player Subtitle Popover Menu (CC)
        let syncSubMenu = () => {};
        if (movieSubtitles.length > 0) {
          const subAnchor = document.createElement('div');
          subAnchor.className = 'vp-menu-anchor';

          const subBtn = document.createElement('button');
          subBtn.type = 'button';
          subBtn.className = 'vp-btn' + (activeSubIdx >= 0 ? ' active' : '');
          subBtn.title = 'قائمة الترجمة';
          subBtn.setAttribute('aria-label', 'اختيار الترجمة');
          subBtn.append(createPlayerSvg('cc'), document.createTextNode('الترجمة'));

          const subPopover = document.createElement('div');
          subPopover.className = 'vp-popover hidden';
          popovers.push(subPopover);

          syncSubMenu = () => {
            subBtn.classList.toggle('active', activeSubIdx >= 0);
            subPopover.replaceChildren();
            const heading = document.createElement('div');
            heading.className = 'vp-popover-title';
            heading.textContent = `ملفات الترجمة (${formatNumber(movieSubtitles.length)})`;
            subPopover.appendChild(heading);

            const offItem = document.createElement('button');
            offItem.type = 'button';
            offItem.className = 'vp-popover-item' + (activeSubIdx < 0 ? ' active' : '');
            offItem.textContent = 'إيقاف الترجمة';
            offItem.addEventListener('click', () => {
              activeSubIdx = -1;
              applySubtitleTrack();
              renderActionButtons(getCurrentVideo());
              flushCurrentProgress(true, false, false);
              subPopover.classList.add('hidden');
            });
            subPopover.appendChild(offItem);

            movieSubtitles.forEach((sub, idx) => {
              const opt = document.createElement('button');
              opt.type = 'button';
              opt.className = 'vp-popover-item' + (idx === activeSubIdx ? ' active' : '');
              const nameSpan = document.createElement('span');
              nameSpan.textContent = sub.name;
              const extSpan = document.createElement('span');
              extSpan.style.fontSize = '0.68rem';
              extSpan.style.opacity = '0.8';
              extSpan.textContent = String(sub.ext || '').replace('.', '').toUpperCase();
              opt.append(nameSpan, extSpan);
              opt.addEventListener('click', () => {
                activeSubIdx = idx;
                applySubtitleTrack();
                renderActionButtons(getCurrentVideo());
                flushCurrentProgress(true, false, false);
                subPopover.classList.add('hidden');
              });
              subPopover.appendChild(opt);
            });
          };
          syncSubMenu();

          subBtn.addEventListener('click', (ev) => {
            ev.stopPropagation();
            const willOpen = subPopover.classList.contains('hidden');
            closeAllPopovers();
            if (willOpen) subPopover.classList.remove('hidden');
          });

          subAnchor.append(subBtn, subPopover);
          leftGroup.appendChild(subAnchor);
        }

        // In-player Quality / Version Popover Menu (shown when multiple video files exist)
        if (movieVideos.length > 1) {
          const qualAnchor = document.createElement('div');
          qualAnchor.className = 'vp-menu-anchor';

          const qualBtn = document.createElement('button');
          qualBtn.type = 'button';
          qualBtn.className = 'vp-btn active';
          qualBtn.title = 'اختيار جودة أو نسخة الفيديو';
          qualBtn.setAttribute('aria-label', 'اختيار الجودة');
          qualBtn.append(createPlayerSvg('hd'), document.createTextNode(activeVideo.qualityLabel || 'الجودة'));

          const qualPopover = document.createElement('div');
          qualPopover.className = 'vp-popover hidden';
          popovers.push(qualPopover);

          const qHeading = document.createElement('div');
          qHeading.className = 'vp-popover-title';
          qHeading.textContent = `الجودة والنسخ المتوفرة (${formatNumber(movieVideos.length)})`;
          qualPopover.appendChild(qHeading);

          movieVideos.forEach((vid, idx) => {
            const opt = document.createElement('button');
            opt.type = 'button';
            opt.className = 'vp-popover-item' + (idx === activeVideoIdx ? ' active' : '');
            const lbl = document.createElement('span');
            lbl.textContent = vid.qualityLabel || vid.name;
            const sz = document.createElement('span');
            sz.style.fontSize = '0.68rem';
            sz.style.opacity = '0.8';
            sz.textContent = vid.sizeFormatted || '';
            opt.append(lbl, sz);
            opt.addEventListener('click', () => {
              qualPopover.classList.add('hidden');
              if (idx === activeVideoIdx) return;
              const keepTime = Number(video.currentTime || 0);
              const wasPlaying = !video.paused;
              activeVideoIdx = idx;
              mountMediaSource(wasPlaying, keepTime);
            });
            qualPopover.appendChild(opt);
          });

          qualBtn.addEventListener('click', (ev) => {
            ev.stopPropagation();
            const willOpen = qualPopover.classList.contains('hidden');
            closeAllPopovers();
            if (willOpen) qualPopover.classList.remove('hidden');
          });

          qualAnchor.append(qualBtn, qualPopover);
          leftGroup.appendChild(qualAnchor);
        }

        // Playback Speed Popover
        const speedAnchor = document.createElement('div');
        speedAnchor.className = 'vp-menu-anchor';
        const speedBtn = document.createElement('button');
        speedBtn.type = 'button';
        speedBtn.className = 'vp-btn';
        speedBtn.title = 'سرعة التشغيل';
        speedBtn.textContent = `${activeSpeed}x`;

        const speedPopover = document.createElement('div');
        speedPopover.className = 'vp-popover hidden';
        popovers.push(speedPopover);
        const sHeading = document.createElement('div');
        sHeading.className = 'vp-popover-title';
        sHeading.textContent = 'سرعة التشغيل';
        speedPopover.appendChild(sHeading);

        [0.75, 1, 1.25, 1.5, 2].forEach((spd) => {
          const opt = document.createElement('button');
          opt.type = 'button';
          opt.className = 'vp-popover-item' + (spd === activeSpeed ? ' active' : '');
          opt.textContent = spd === 1 ? '1x (عادي)' : `${spd}x`;
          opt.addEventListener('click', () => {
            activeSpeed = spd;
            video.playbackRate = spd;
            speedBtn.textContent = `${spd}x`;
            speedPopover.querySelectorAll('.vp-popover-item').forEach((b) => {
              b.classList.toggle('active', b === opt);
            });
            speedPopover.classList.add('hidden');
          });
          speedPopover.appendChild(opt);
        });

        speedBtn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          const willOpen = speedPopover.classList.contains('hidden');
          closeAllPopovers();
          if (willOpen) speedPopover.classList.remove('hidden');
        });
        speedAnchor.append(speedBtn, speedPopover);
        leftGroup.appendChild(speedAnchor);

        // Fullscreen Toggle Button
        const fsBtn = document.createElement('button');
        fsBtn.type = 'button';
        fsBtn.className = 'vp-btn';
        fsBtn.title = 'ملء الشاشة (F)';
        fsBtn.setAttribute('aria-label', 'ملء الشاشة');
        fsBtn.appendChild(createPlayerSvg('fullscreen'));
        leftGroup.appendChild(fsBtn);

        buttonsRow.append(rightGroup, leftGroup);
        controls.append(progressRow, buttonsRow);

        shell.append(video, loader, resumeBanner, errorOverlay, controls);
        el.playerStage.appendChild(shell);

        mediaElement = video;
        controlsSyncRefs = { syncSubMenu };

        // Sync UI helpers
        function syncPlayButton() {
          playBtn.replaceChildren(createPlayerSvg(video.paused ? 'play' : 'pause'));
          playBtn.title = video.paused ? 'تشغيل (Space)' : 'إيقاف مؤقت (Space)';
        }

        function syncVolumeUi() {
          const isMuted = video.muted || video.volume === 0;
          muteBtn.replaceChildren(createPlayerSvg(isMuted ? 'vol-mute' : 'vol-on'));
          volSlider.value = String(isMuted ? 0 : video.volume);
        }

        function isAnyFullscreenActive() {
          return (
            document.fullscreenElement === shell ||
            document.fullscreenElement === video ||
            document.webkitFullscreenElement === shell ||
            document.webkitFullscreenElement === video ||
            document.msFullscreenElement === shell ||
            document.msFullscreenElement === video ||
            Boolean(video.webkitDisplayingFullscreen) ||
            shell.classList.contains('is-pseudo-fullscreen')
          );
        }

        function tryLockLandscape() {
          try {
            if (window.innerWidth <= 960 && screen.orientation && typeof screen.orientation.lock === 'function') {
              screen.orientation.lock('landscape').catch(() => {});
            }
          } catch (_e) { /* unsupported */ }
        }

        function tryUnlockOrientation() {
          try {
            if (screen.orientation && typeof screen.orientation.unlock === 'function') {
              screen.orientation.unlock();
            }
          } catch (_e) { /* unsupported */ }
        }

        function enterPseudoFullscreen() {
          shell.classList.add('is-pseudo-fullscreen');
          document.documentElement.classList.add('has-pseudo-fullscreen');
          tryLockLandscape();
          syncFsIcon();
          bumpIdleControls();
        }

        function exitPseudoFullscreen() {
          if (!shell.classList.contains('is-pseudo-fullscreen')) return;
          shell.classList.remove('is-pseudo-fullscreen');
          document.documentElement.classList.remove('has-pseudo-fullscreen');
          tryUnlockOrientation();
          syncFsIcon();
        }

        function tryVideoWebkitFullscreen() {
          if (typeof video.webkitEnterFullscreen === 'function') {
            try {
              video.webkitEnterFullscreen();
              return true;
            } catch (_e) {
              return false;
            }
          }
          if (typeof video.webkitEnterFullScreen === 'function') {
            try {
              video.webkitEnterFullScreen();
              return true;
            } catch (_e) {
              return false;
            }
          }
          return false;
        }

        function syncFsIcon() {
          const isFs = isAnyFullscreenActive();
          fsBtn.replaceChildren(createPlayerSvg(isFs ? 'fullscreen-exit' : 'fullscreen'));
          fsBtn.title = isFs ? 'الخروج من ملء الشاشة (F)' : 'ملء الشاشة (F)';
          fsBtn.setAttribute('aria-label', isFs ? 'الخروج من ملء الشاشة' : 'ملء الشاشة');
          if (!isFs) {
            shell.classList.remove('controls-idle');
            document.documentElement.classList.remove('has-pseudo-fullscreen');
            tryUnlockOrientation();
          } else {
            bumpIdleControls();
          }
        }

        function togglePlay() {
          if (video.paused) {
            video.play().catch(() => {});
          } else {
            video.pause();
          }
        }

        function toggleFullscreen() {
          closeAllPopovers();
          if (isAnyFullscreenActive()) {
            if (shell.classList.contains('is-pseudo-fullscreen')) {
              exitPseudoFullscreen();
              return;
            }
            if (document.fullscreenElement && typeof document.exitFullscreen === 'function') {
              document.exitFullscreen().catch(() => exitPseudoFullscreen());
            } else if (document.webkitFullscreenElement && typeof document.webkitExitFullscreen === 'function') {
              try { document.webkitExitFullscreen(); } catch (_e) { exitPseudoFullscreen(); }
            } else if (document.msFullscreenElement && typeof document.msExitFullscreen === 'function') {
              try { document.msExitFullscreen(); } catch (_e) { exitPseudoFullscreen(); }
            } else if (video.webkitDisplayingFullscreen && typeof video.webkitExitFullscreen === 'function') {
              try { video.webkitExitFullscreen(); } catch (_e) {}
            } else {
              exitPseudoFullscreen();
            }
            tryUnlockOrientation();
            return;
          }

          // Prefer shell Fullscreen API so custom Arabic controls & subtitles stay visible
          if (typeof shell.requestFullscreen === 'function') {
            try {
              const reqPromise = shell.requestFullscreen();
              if (reqPromise && typeof reqPromise.then === 'function') {
                reqPromise
                  .then(() => { tryLockLandscape(); syncFsIcon(); })
                  .catch(() => {
                    if (!tryVideoWebkitFullscreen()) enterPseudoFullscreen();
                  });
              } else {
                tryLockLandscape();
                syncFsIcon();
              }
              return;
            } catch (_e) {
              if (!tryVideoWebkitFullscreen()) enterPseudoFullscreen();
              return;
            }
          }

          if (typeof shell.webkitRequestFullscreen === 'function') {
            try {
              shell.webkitRequestFullscreen();
              tryLockLandscape();
              setTimeout(() => {
                if (!closedFlag && !isAnyFullscreenActive()) {
                  if (!tryVideoWebkitFullscreen()) enterPseudoFullscreen();
                } else {
                  syncFsIcon();
                }
              }, 180);
              return;
            } catch (_e) {
              // fall through to native video fullscreen / pseudo-fullscreen
            }
          }

          if (typeof shell.msRequestFullscreen === 'function') {
            try {
              shell.msRequestFullscreen();
              syncFsIcon();
              return;
            } catch (_e) { /* fall through */ }
          }

          // iOS Safari & mobile WebViews: native video webkitEnterFullscreen, then pseudo-fullscreen
          if (!tryVideoWebkitFullscreen()) {
            enterPseudoFullscreen();
          }
        }

        function bumpIdleControls() {
          shell.classList.remove('controls-idle');
          clearTimeout(idleTimer);
          if (isAnyFullscreenActive() && !video.paused) {
            idleTimer = setTimeout(() => {
              shell.classList.add('controls-idle');
            }, 3200);
          }
        }

        syncPlayButton();
        syncVolumeUi();
        syncFsIcon();

        // Bind Player Events
        controls.addEventListener('click', (ev) => {
          ev.stopPropagation();
          bumpIdleControls();
        });
        playBtn.addEventListener('click', togglePlay);
        video.addEventListener('click', (ev) => {
          ev.stopPropagation();
          closeAllPopovers();
          if (isAnyFullscreenActive() && shell.classList.contains('controls-idle')) {
            bumpIdleControls();
            return;
          }
          togglePlay();
          bumpIdleControls();
        });
        video.addEventListener('dblclick', toggleFullscreen);
        shell.addEventListener('click', () => closeAllPopovers());
        shell.addEventListener('mousemove', bumpIdleControls);
        shell.addEventListener('touchstart', bumpIdleControls, { passive: true });

        back10Btn.addEventListener('click', () => {
          video.currentTime = Math.max(0, (video.currentTime || 0) - 10);
        });
        fwd10Btn.addEventListener('click', () => {
          const maxDur = Number.isFinite(video.duration) ? video.duration : (video.currentTime || 0) + 10;
          video.currentTime = Math.min(maxDur, (video.currentTime || 0) + 10);
        });

        muteBtn.addEventListener('click', () => {
          video.muted = !video.muted;
          if (!video.muted && video.volume === 0) video.volume = 0.7;
          try { localStorage.setItem(MUTED_STORAGE_KEY, video.muted ? '1' : '0'); } catch (_e) {}
          syncVolumeUi();
        });

        volSlider.addEventListener('input', () => {
          const v = Number.parseFloat(volSlider.value);
          if (Number.isFinite(v)) {
            video.volume = Math.max(0, Math.min(1, v));
            video.muted = video.volume === 0;
            try {
              localStorage.setItem(VOLUME_STORAGE_KEY, String(video.volume));
              localStorage.setItem(MUTED_STORAGE_KEY, video.muted ? '1' : '0');
            } catch (_e) {}
            syncVolumeUi();
          }
        });

        let isScrubbing = false;
        seekRange.addEventListener('input', () => {
          isScrubbing = true;
          const dur = Number(video.duration || 0);
          if (dur > 0) {
            const target = (Number(seekRange.value) / 1000) * dur;
            currentTimeEl.textContent = formatPlayerTime(target);
          }
        });
        seekRange.addEventListener('change', () => {
          const dur = Number(video.duration || 0);
          if (dur > 0) {
            video.currentTime = (Number(seekRange.value) / 1000) * dur;
          }
          isScrubbing = false;
          flushCurrentProgress(true, false, false);
        });

        fsBtn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          toggleFullscreen();
        });

        video.addEventListener('loadedmetadata', () => {
          clearTimeout(loadWatchdogTimer);
          isReconnecting = false;
          const dur = Number(video.duration || 0);
          if (Number.isFinite(dur) && dur > 0) {
            durationTimeEl.textContent = formatPlayerTime(dur);
          }
          // Restore timestamp after clean reconnect retry
          if (pendingRetrySeekSec !== null && Number.isFinite(pendingRetrySeekSec) && pendingRetrySeekSec > 0) {
            const target = Number.isFinite(dur) && dur > 0 ? Math.min(pendingRetrySeekSec, Math.max(0, dur - 1)) : pendingRetrySeekSec;
            pendingRetrySeekSec = null;
            video.currentTime = target;
            resumeApplied = true;
          } else if (preserveTimeSec !== null && Number.isFinite(preserveTimeSec) && preserveTimeSec > 0) {
            // Preserve timestamp on quality switch OR resume from saved watch position
            video.currentTime = Number.isFinite(dur) && dur > 0 ? Math.min(preserveTimeSec, Math.max(0, dur - 1)) : preserveTimeSec;
            resumeApplied = true;
          } else if (initialResume && !resumeApplied && Number(initialResume.positionSeconds) >= 5) {
            const targetSec = Number(initialResume.positionSeconds);
            if (!Number.isFinite(dur) || dur <= 0 || targetSec < dur - 5) {
              video.currentTime = targetSec;
              resumeApplied = true;
              resumeLabel.textContent = `تم استئناف المشاهدة من ${formatPlayerTime(targetSec)}`;
              resumeBanner.classList.remove('hidden');
              setTimeout(() => {
                if (!closedFlag) resumeBanner.classList.add('hidden');
              }, 7500);
            }
          }
        });

        const clearLoadingState = () => {
          clearPlaybackWatchdogs();
          isReconnecting = false;
          loader.classList.add('hidden');
          loaderText.textContent = 'جارٍ تحميل الفيديو...';
          errorOverlay.classList.add('hidden');
        };

        video.addEventListener('loadeddata', clearLoadingState);
        video.addEventListener('canplay', clearLoadingState);
        video.addEventListener('playing', () => {
          clearLoadingState();
          autoRetryCount = 0;
          syncPlayButton();
          bumpIdleControls();
        });

        const handleBufferingOrStall = (isStallEvent) => {
          if (closedFlag || !errorOverlay.classList.contains('hidden') || video.ended) return;
          if (!video.paused) {
            loaderText.textContent = isStallEvent ? 'انقطع التدفق مؤقتاً، جارٍ الاستئناف...' : 'جارٍ التخزين المؤقت...';
            loader.classList.remove('hidden');
            clearTimeout(stallTimer);
            stallTimer = setTimeout(() => {
              if (closedFlag || video.paused || video.ended || !errorOverlay.classList.contains('hidden')) return;
              if (autoRetryCount < 1) {
                autoRetryCount += 1;
                reloadVideoStreamCleanly(video.currentTime || 0, true);
              } else {
                showPlayerError(
                  'توقف تدفق الفيديو بسبب الشبكة',
                  'لم تصل بيانات جديدة من السيرفر المحلي (HTTP Range). اضغط «إعادة المحاولة» للاستئناف من نفس الثانية.'
                );
              }
            }, 12000);
          }
        };

        video.addEventListener('waiting', () => handleBufferingOrStall(false));
        video.addEventListener('stalled', () => handleBufferingOrStall(true));
        video.addEventListener('abort', () => {
          if (!closedFlag && !isReconnecting) {
            loader.classList.add('hidden');
          }
        });
        video.addEventListener('pause', () => {
          clearTimeout(stallTimer);
          syncPlayButton();
          shell.classList.remove('controls-idle');
          flushCurrentProgress(true, false, false);
        });
        video.addEventListener('seeked', () => {
          flushCurrentProgress(true, false, false);
        });
        video.addEventListener('timeupdate', () => {
          clearTimeout(stallTimer);
          if (!loader.classList.contains('hidden') && !video.paused) {
            loader.classList.add('hidden');
          }
          const cur = Number(video.currentTime || 0);
          const dur = Number(video.duration || 0);
          if (!isScrubbing) {
            currentTimeEl.textContent = formatPlayerTime(cur);
            if (dur > 0) {
              seekRange.value = String(Math.round((cur / dur) * 1000));
            }
          }
          flushCurrentProgress(false, false, false);
        });
        video.addEventListener('ended', () => {
          clearPlaybackWatchdogs();
          syncPlayButton();
          flushCurrentProgress(true, false, true);
        });
        video.addEventListener('error', () => {
          if (closedFlag) return;
          const mediaErr = video.error;
          // Auto-retry once on transient network/Range drops before showing error overlay
          if (mediaErr && mediaErr.code === 2 && autoRetryCount < 1) {
            autoRetryCount += 1;
            reloadVideoStreamCleanly(video.currentTime || 0, !video.paused);
            return;
          }
          const errInfo = describeVideoError(video, activeVideo);
          showPlayerError(errInfo.title, errInfo.message);
        });

        video.addEventListener('webkitbeginfullscreen', syncFsIcon);
        video.addEventListener('webkitendfullscreen', syncFsIcon);

        applySubtitleTrack();

        // Keyboard shortcuts scoped while player modal is open
        const onPlayerKeyDown = (ev) => {
          if (el.playerModal.classList.contains('hidden')) return;
          if (document.activeElement && ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName)) {
            return;
          }
          if (ev.key === 'Escape' && shell.classList.contains('is-pseudo-fullscreen')) {
            ev.preventDefault();
            ev.stopImmediatePropagation();
            exitPseudoFullscreen();
            return;
          }
          if (ev.code === 'Space' || ev.key === 'k' || ev.key === 'K') {
            ev.preventDefault();
            togglePlay();
          } else if (ev.key === 'f' || ev.key === 'F') {
            ev.preventDefault();
            toggleFullscreen();
          } else if (ev.key === 'm' || ev.key === 'M') {
            ev.preventDefault();
            muteBtn.click();
          } else if (ev.key === 'ArrowRight') {
            ev.preventDefault();
            fwd10Btn.click();
          } else if (ev.key === 'ArrowLeft') {
            ev.preventDefault();
            back10Btn.click();
          }
        };

        const onPageHide = () => flushCurrentProgress(true, true, false);
        document.addEventListener('keydown', onPlayerKeyDown);
        document.addEventListener('fullscreenchange', syncFsIcon);
        document.addEventListener('webkitfullscreenchange', syncFsIcon);
        document.addEventListener('msfullscreenchange', syncFsIcon);
        window.addEventListener('pagehide', onPageHide);

        state.activePlayerCleanup = (shouldFlush) => {
          closedFlag = true;
          clearTimeout(idleTimer);
          clearPlaybackWatchdogs();
          exitPseudoFullscreen();
          if (shouldFlush) flushCurrentProgress(true, false, false);
          document.removeEventListener('keydown', onPlayerKeyDown);
          document.removeEventListener('fullscreenchange', syncFsIcon);
          document.removeEventListener('webkitfullscreenchange', syncFsIcon);
          document.removeEventListener('msfullscreenchange', syncFsIcon);
          window.removeEventListener('pagehide', onPageHide);
          try {
            video.pause();
            video.removeAttribute('src');
            video.load();
          } catch (_e) {}
          renderCardsGrid();
        };

        startLoadWatchdog();
        if (autoplay) {
          video.play().catch(() => {
            // Autoplay blocked by browser policy — hide spinner so user can click Play cleanly
            clearTimeout(loadWatchdogTimer);
            loader.classList.add('hidden');
            syncPlayButton();
          });
        } else {
          clearTimeout(loadWatchdogTimer);
          loader.classList.add('hidden');
        }
      }

      function renderMovieControls() {
        if (!el.playerMovieControls) return;
        el.playerMovieControls.replaceChildren();

        const hasMultiImages = movieImages.length > 1;
        if (!hasMultiImages) {
          el.playerMovieControls.classList.add('hidden');
          return;
        }

        el.playerMovieControls.classList.remove('hidden');

        const galleryGroup = document.createElement('div');
        galleryGroup.className = 'movie-control-group';

        const label = document.createElement('div');
        label.className = 'movie-control-label';
        label.textContent = `صور وغلاف الفيلم (${formatNumber(movieImages.length)})`;

        const strip = document.createElement('div');
        strip.className = 'movie-gallery-strip';

        movieImages.forEach((imgObj, idx) => {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'movie-gallery-thumb' + (idx === activeImageIdx ? ' active' : '');
          btn.title = imgObj.name || 'صورة الفيلم';
          btn.setAttribute('aria-label', imgObj.name || 'اختيار صورة الغلاف');

          const imgUrl = imgObj.imageUrl || imgObj.url || '';
          const img = document.createElement('img');
          img.src = imgUrl;
          img.alt = imgObj.name || '';
          img.loading = 'lazy';
          img.decoding = 'async';
          btn.appendChild(img);

          btn.addEventListener('click', () => {
            activeImageIdx = idx;
            strip.querySelectorAll('.movie-gallery-thumb').forEach((b, i) => {
              b.classList.toggle('active', i === idx);
            });
            if (mediaElement && mediaElement.tagName === 'VIDEO' && imgUrl) {
              mediaElement.poster = imgUrl;
            }
            renderInfoCard(getCurrentVideo());
          });

          strip.appendChild(btn);
        });

        galleryGroup.append(label, strip);
        el.playerMovieControls.appendChild(galleryGroup);
      }

      renderMovieControls();
      mountMediaSource(true, null);

      // Description
      if (item.description) {
        el.playerDescription.textContent = item.description;
        el.playerDescription.classList.remove('hidden');
      } else {
        el.playerDescription.classList.add('hidden');
      }

      // Siblings / Playlist Switcher
      const siblings = Array.isArray(data.siblings) ? data.siblings : [];
      if (siblings.length > 1) {
        el.playerSiblingsList.replaceChildren();
        siblings.forEach((sib) => {
          const b = document.createElement('button');
          b.type = 'button';
          b.className = 'sibling-btn' + (sib.id === item.id ? ' active' : '');
          b.textContent = sib.title;
          b.addEventListener('click', () => openMediaPlayer(sib.id));
          el.playerSiblingsList.appendChild(b);
        });
        el.playerSiblingsWrap.classList.remove('hidden');
      } else {
        el.playerSiblingsWrap.classList.add('hidden');
      }

      openModal('playerModal');
    } catch (err) {
      showToast(err.message || 'تعذر فتح المشغل');
    }
  }

  // ========================================================================
  // Live TV Modal
  // ========================================================================
  async function openLiveTvModal() {
    openModal('liveModal');
    el.livePlayerWrap.classList.add('hidden');
    el.livePlayerWrap.replaceChildren();
    el.liveChannelsGrid.replaceChildren();

    const loading = document.createElement('div');
    loading.className = 'state-panel';
    loading.textContent = 'جارٍ تحميل قنوات البث المباشر...';
    el.liveChannelsGrid.appendChild(loading);

    try {
      const data = await apiFetch('/api/live');
      const channels = Array.isArray(data.channels) ? data.channels : [];
      el.liveChannelsGrid.replaceChildren();

      if (!channels.length) {
        const empty = document.createElement('div');
        empty.className = 'state-panel';
        const title = document.createElement('div');
        title.className = 'state-title';
        title.textContent = 'لا توجد قنوات بث مباشر مضافة حالياً';
        const desc = document.createElement('p');
        desc.className = 'state-desc';
        desc.textContent = 'يمكن للإدارة إضافة روابط البث المباشر من لوحة الإدارة (/admin).';
        empty.append(title, desc);
        el.liveChannelsGrid.appendChild(empty);
        return;
      }

      channels.forEach((ch) => {
        const card = document.createElement('div');
        card.className = 'live-card';

        const head = document.createElement('div');
        head.className = 'live-card-head';

        const name = document.createElement('div');
        name.className = 'live-card-name';
        name.textContent = ch.name;

        const dot = document.createElement('span');
        dot.className = 'live-dot';

        head.append(name, dot);

        const cat = document.createElement('div');
        cat.className = 'live-card-cat';
        cat.textContent = ch.category || 'بث مباشر';

        const actions = document.createElement('div');
        actions.className = 'player-actions-row';

        const playBtn = document.createElement('button');
        playBtn.type = 'button';
        playBtn.className = 'btn btn-primary';
        playBtn.textContent = 'تشغيل القناة';
        playBtn.addEventListener('click', () => {
          fetch(`/api/live/${ch.id}/view`, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'X-Requested-With': 'XMLHttpRequest' }
          }).catch(() => {});

          if (typeof state.activeLiveCleanup === 'function') {
            const prevCleanup = state.activeLiveCleanup;
            state.activeLiveCleanup = null;
            prevCleanup();
          }

          el.livePlayerWrap.replaceChildren();
          const liveShell = document.createElement('div');
          liveShell.className = 'alkamel-player live-player-shell';

          const video = document.createElement('video');
          video.controls = true;
          video.autoplay = true;
          video.preload = 'auto';
          video.setAttribute('playsinline', '');
          video.setAttribute('webkit-playsinline', '');
          video.setAttribute('x5-playsinline', '');
          video.setAttribute('controlsList', 'nodownload');
          if (ch.posterUrl) video.poster = toAbsoluteUrl(ch.posterUrl);
          video.src = ch.streamUrl;

          const liveErr = document.createElement('div');
          liveErr.className = 'vp-error-overlay hidden';

          const bar = document.createElement('div');
          bar.className = 'live-player-bar';

          const barTitle = document.createElement('div');
          barTitle.className = 'live-player-bar-title';
          const liveDot = document.createElement('span');
          liveDot.className = 'live-dot';
          const titleSpan = document.createElement('span');
          titleSpan.textContent = ch.name || 'البث المباشر';
          barTitle.append(liveDot, titleSpan);

          const barActions = document.createElement('div');
          barActions.className = 'live-player-bar-actions';

          const fsLiveBtn = document.createElement('button');
          fsLiveBtn.type = 'button';
          fsLiveBtn.className = 'vp-btn';
          fsLiveBtn.title = 'ملء الشاشة';
          fsLiveBtn.setAttribute('aria-label', 'ملء الشاشة');
          fsLiveBtn.append(createPlayerSvg('fullscreen'), document.createTextNode('تكبير'));

          const isLiveFsActive = () => (
            document.fullscreenElement === liveShell ||
            document.fullscreenElement === video ||
            document.webkitFullscreenElement === liveShell ||
            document.webkitFullscreenElement === video ||
            document.msFullscreenElement === liveShell ||
            document.msFullscreenElement === video ||
            Boolean(video.webkitDisplayingFullscreen) ||
            liveShell.classList.contains('is-pseudo-fullscreen')
          );

          const tryLiveLockLandscape = () => {
            try {
              if (window.innerWidth <= 960 && screen.orientation && typeof screen.orientation.lock === 'function') {
                screen.orientation.lock('landscape').catch(() => {});
              }
            } catch (_e) {}
          };

          const tryLiveUnlockOrientation = () => {
            try {
              if (screen.orientation && typeof screen.orientation.unlock === 'function') {
                screen.orientation.unlock();
              }
            } catch (_e) {}
          };

          const syncLiveFsUi = () => {
            const active = isLiveFsActive();
            fsLiveBtn.replaceChildren(
              createPlayerSvg(active ? 'fullscreen-exit' : 'fullscreen'),
              document.createTextNode(active ? 'تصغير' : 'تكبير')
            );
            fsLiveBtn.title = active ? 'الخروج من ملء الشاشة' : 'ملء الشاشة';
            if (!active) {
              document.documentElement.classList.remove('has-pseudo-fullscreen');
              tryLiveUnlockOrientation();
            }
          };

          const enterLivePseudoFs = () => {
            liveShell.classList.add('is-pseudo-fullscreen');
            document.documentElement.classList.add('has-pseudo-fullscreen');
            tryLiveLockLandscape();
            syncLiveFsUi();
          };

          const exitLivePseudoFs = () => {
            if (!liveShell.classList.contains('is-pseudo-fullscreen')) return;
            liveShell.classList.remove('is-pseudo-fullscreen');
            document.documentElement.classList.remove('has-pseudo-fullscreen');
            tryLiveUnlockOrientation();
            syncLiveFsUi();
          };

          const tryLiveWebkitVideoFs = () => {
            if (typeof video.webkitEnterFullscreen === 'function') {
              try { video.webkitEnterFullscreen(); return true; } catch (_e) { return false; }
            }
            if (typeof video.webkitEnterFullScreen === 'function') {
              try { video.webkitEnterFullScreen(); return true; } catch (_e) { return false; }
            }
            return false;
          };

          const toggleLiveFullscreen = () => {
            if (isLiveFsActive()) {
              if (liveShell.classList.contains('is-pseudo-fullscreen')) {
                exitLivePseudoFs();
                return;
              }
              if (document.fullscreenElement && typeof document.exitFullscreen === 'function') {
                document.exitFullscreen().catch(() => exitLivePseudoFs());
              } else if (document.webkitFullscreenElement && typeof document.webkitExitFullscreen === 'function') {
                try { document.webkitExitFullscreen(); } catch (_e) { exitLivePseudoFs(); }
              } else if (document.msFullscreenElement && typeof document.msExitFullscreen === 'function') {
                try { document.msExitFullscreen(); } catch (_e) { exitLivePseudoFs(); }
              } else if (video.webkitDisplayingFullscreen && typeof video.webkitExitFullscreen === 'function') {
                try { video.webkitExitFullscreen(); } catch (_e) {}
              } else {
                exitLivePseudoFs();
              }
              tryLiveUnlockOrientation();
              return;
            }

            if (typeof liveShell.requestFullscreen === 'function') {
              try {
                const p = liveShell.requestFullscreen();
                if (p && typeof p.then === 'function') {
                  p.then(() => { tryLiveLockLandscape(); syncLiveFsUi(); })
                    .catch(() => { if (!tryLiveWebkitVideoFs()) enterLivePseudoFs(); });
                } else {
                  tryLiveLockLandscape();
                  syncLiveFsUi();
                }
                return;
              } catch (_e) {
                if (!tryLiveWebkitVideoFs()) enterLivePseudoFs();
                return;
              }
            }
            if (typeof liveShell.webkitRequestFullscreen === 'function') {
              try {
                liveShell.webkitRequestFullscreen();
                tryLiveLockLandscape();
                setTimeout(() => {
                  if (!isLiveFsActive() && !tryLiveWebkitVideoFs()) enterLivePseudoFs();
                  else syncLiveFsUi();
                }, 180);
                return;
              } catch (_e) {}
            }
            if (!tryLiveWebkitVideoFs()) {
              enterLivePseudoFs();
            }
          };

          fsLiveBtn.addEventListener('click', toggleLiveFullscreen);

          video.addEventListener('error', () => {
            liveErr.replaceChildren();
            const t = document.createElement('div');
            t.className = 'vp-error-title';
            t.textContent = 'تعذر تشغيل قناة البث المباشر';
            const m = document.createElement('div');
            m.className = 'vp-error-msg';
            m.textContent = 'تحقق من جاهزية مصدر البث المباشر أو أعد المحاولة.';
            const retryLiveBtn = document.createElement('button');
            retryLiveBtn.type = 'button';
            retryLiveBtn.className = 'btn btn-primary';
            retryLiveBtn.textContent = 'إعادة المحاولة';
            retryLiveBtn.addEventListener('click', () => {
              liveErr.classList.add('hidden');
              video.src = appendRetryParam(ch.streamUrl);
              video.load();
              video.play().catch(() => {});
            });
            liveErr.append(t, m, retryLiveBtn);
            liveErr.classList.remove('hidden');
          });
          video.addEventListener('playing', () => liveErr.classList.add('hidden'));
          video.addEventListener('webkitbeginfullscreen', syncLiveFsUi);
          video.addEventListener('webkitendfullscreen', syncLiveFsUi);
          document.addEventListener('fullscreenchange', syncLiveFsUi);
          document.addEventListener('webkitfullscreenchange', syncLiveFsUi);
          document.addEventListener('msfullscreenchange', syncLiveFsUi);

          state.activeLiveCleanup = () => {
            document.removeEventListener('fullscreenchange', syncLiveFsUi);
            document.removeEventListener('webkitfullscreenchange', syncLiveFsUi);
            document.removeEventListener('msfullscreenchange', syncLiveFsUi);
            exitLivePseudoFs();
            try {
              video.pause();
              video.removeAttribute('src');
              video.load();
            } catch (_e) {}
          };

          barActions.appendChild(fsLiveBtn);
          bar.append(barTitle, barActions);
          liveShell.append(video, liveErr, bar);
          el.livePlayerWrap.appendChild(liveShell);
          el.livePlayerWrap.classList.remove('hidden');
          video.play().catch(() => {});
        });

        actions.append(playBtn);
        card.append(head, cat, actions);
        el.liveChannelsGrid.appendChild(card);
      });
    } catch (err) {
      el.liveChannelsGrid.replaceChildren();
      const fail = document.createElement('div');
      fail.className = 'state-panel';
      fail.textContent = err.message || 'تعذر تحميل القنوات';
      el.liveChannelsGrid.appendChild(fail);
    }
  }

  // ========================================================================
  // Article Reader Modal
  // ========================================================================
  function applyArticleFontScale() {
    el.articleBody.style.fontSize = `${state.articleFontScale}rem`;
  }

  async function openArticleReader(itemId, downloadUrl) {
    try {
      const data = await apiFetch(`/api/library/article/${itemId}`);
      fetch(`/api/library/item/${itemId}/view`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'X-Requested-With': 'XMLHttpRequest' }
      }).catch(() => {});

      el.articleModalTitle.textContent = data.title || 'مقالة';
      el.articleModalMeta.textContent = `${data.subtitle || 'مقالات وتقارير'} • ${formatNumber((data.views || 0) + 1)} قراءة`;
      el.articleBody.textContent = data.content || 'لا يوجد محتوى نصي.';
      state.articleFontScale = 1;
      applyArticleFontScale();

      if (downloadUrl) {
        el.articleDownloadBtn.href = downloadUrl;
        el.articleDownloadBtn.classList.remove('hidden');
      } else {
        el.articleDownloadBtn.classList.add('hidden');
      }

      openModal('articleModal');
    } catch (err) {
      showToast(err.message || 'تعذر فتح المقالة');
    }
  }

  // ========================================================================
  // Phase 10: Smart Resumable Download Manager (Progress, Pause, Resume, Safe RAM)
  // ========================================================================
  const downloadTasks = new Map();
  let downloadTaskSeq = 1;
  let downloadTrayCollapsed = false;

  function formatBytesClient(bytes) {
    const val = Number(bytes || 0);
    if (!Number.isFinite(val) || val <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let idx = 0;
    let cur = val;
    while (cur >= 1024 && idx < units.length - 1) {
      cur /= 1024;
      idx += 1;
    }
    return `${cur >= 100 || idx === 0 ? Math.round(cur) : cur.toFixed(1)} ${units[idx]}`;
  }

  function formatEtaArabic(seconds) {
    const sec = Math.round(Number(seconds || 0));
    if (!Number.isFinite(sec) || sec <= 0 || sec > 86400) return '';
    if (sec < 60) return `متبقي ${sec} ث`;
    const mins = Math.floor(sec / 60);
    const rem = sec % 60;
    return rem > 0 ? `متبقي ${mins} د ${rem} ث` : `متبقي ${mins} د`;
  }

  function isLikelyMobileDevice() {
    return window.innerWidth <= 768 || /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || '');
  }

  function triggerBrowserDirectDownload(url, fileName) {
    const a = document.createElement('a');
    a.href = url;
    a.setAttribute('download', fileName || '');
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  function setDownloadTrayCollapsed(collapsed) {
    downloadTrayCollapsed = Boolean(collapsed);
    if (el.downloadManagerTray) {
      el.downloadManagerTray.classList.toggle('collapsed', downloadTrayCollapsed);
    }
    if (el.downloadTrayToggle) {
      el.downloadTrayToggle.setAttribute('aria-expanded', downloadTrayCollapsed ? 'false' : 'true');
    }
    if (el.downloadTrayCollapseBtn) {
      el.downloadTrayCollapseBtn.textContent = downloadTrayCollapsed ? '▴' : '▾';
    }
  }

  function renderDownloadTray() {
    if (!el.downloadManagerTray || !el.downloadTrayList) return;
    const tasks = Array.from(downloadTasks.values()).reverse();
    if (tasks.length === 0) {
      el.downloadManagerTray.classList.add('hidden');
      return;
    }
    el.downloadManagerTray.classList.remove('hidden');
    if (el.downloadTrayCount) {
      const activeCount = tasks.filter((t) => t.status === 'downloading' || t.status === 'paused').length;
      el.downloadTrayCount.textContent = formatNumber(activeCount || tasks.length);
    }

    el.downloadTrayList.replaceChildren();
    for (const task of tasks) {
      const card = document.createElement('div');
      card.className = 'dl-task-card';

      const top = document.createElement('div');
      top.className = 'dl-task-top';
      const nameEl = document.createElement('div');
      nameEl.className = 'dl-task-name';
      nameEl.textContent = task.fileName || 'ملف';

      const pct = task.totalBytes > 0
        ? Math.min(100, Math.round((task.receivedBytes / task.totalBytes) * 100))
        : (task.status === 'completed' ? 100 : 0);
      const pctEl = document.createElement('div');
      pctEl.className = 'dl-task-pct';
      pctEl.textContent = task.status === 'native' ? 'تنزيل مباشر' : `${pct}%`;
      top.append(nameEl, pctEl);

      const track = document.createElement('div');
      track.className = 'dl-progress-track';
      const fill = document.createElement('div');
      fill.className = 'dl-progress-fill';
      if (task.status === 'completed' || task.status === 'native') fill.classList.add('is-done');
      else if (task.status === 'paused') fill.classList.add('is-paused');
      else if (task.status === 'interrupted' || task.status === 'error') fill.classList.add('is-error');
      fill.style.width = `${task.status === 'native' ? 100 : pct}%`;
      track.appendChild(fill);

      const meta = document.createElement('div');
      meta.className = 'dl-task-meta';
      const sizeSpan = document.createElement('span');
      if (task.status === 'native') {
        sizeSpan.textContent = task.totalBytes > 0
          ? `الحجم: ${formatBytesClient(task.totalBytes)} • يتولى المتصفح الاستكمال`
          : 'بدأ التنزيل المباشر عبر المتصفح';
      } else {
        sizeSpan.textContent = task.totalBytes > 0
          ? `${formatBytesClient(task.receivedBytes)} / ${formatBytesClient(task.totalBytes)}`
          : `${formatBytesClient(task.receivedBytes)}`;
      }
      const statusSpan = document.createElement('span');
      if (task.status === 'downloading') {
        const speedTxt = task.speedBps > 0 ? `${formatBytesClient(task.speedBps)}/ث` : 'جاري الاتصال...';
        const etaTxt = task.etaSec > 0 ? ` • ${formatEtaArabic(task.etaSec)}` : '';
        statusSpan.textContent = `${speedTxt}${etaTxt}`;
      } else if (task.status === 'paused') {
        statusSpan.textContent = 'متوقف مؤقتاً (يدعم الاستكمال)';
      } else if (task.status === 'interrupted') {
        statusSpan.textContent = task.errorMsg || 'انقطع الاتصال — يمكنك الاستكمال';
      } else if (task.status === 'completed') {
        statusSpan.textContent = 'تم التنزيل والحفظ بنجاح';
      } else if (task.status === 'native') {
        statusSpan.textContent = 'ملف كبير • تنزيل مباشر آمن للذاكرة';
      } else if (task.status === 'error') {
        statusSpan.textContent = task.errorMsg || 'تعذر التنزيل';
      } else if (task.status === 'cancelled') {
        statusSpan.textContent = 'تم الإلغاء';
      }
      meta.append(sizeSpan, statusSpan);

      const actions = document.createElement('div');
      actions.className = 'dl-task-actions';

      if (task.status === 'downloading') {
        const pauseBtn = document.createElement('button');
        pauseBtn.type = 'button';
        pauseBtn.className = 'btn btn-secondary btn-xs';
        pauseBtn.textContent = 'إيقاف مؤقت';
        pauseBtn.addEventListener('click', () => pauseDownloadTask(task.id));
        actions.appendChild(pauseBtn);
      }

      if (task.status === 'paused' || task.status === 'interrupted') {
        const resumeBtn = document.createElement('button');
        resumeBtn.type = 'button';
        resumeBtn.className = 'btn btn-primary btn-xs';
        resumeBtn.textContent = 'استكمال التنزيل';
        resumeBtn.addEventListener('click', () => resumeDownloadTask(task.id));
        actions.appendChild(resumeBtn);
      }

      if (task.status === 'downloading' || task.status === 'paused' || task.status === 'interrupted') {
        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'btn btn-danger-ghost btn-xs';
        cancelBtn.textContent = 'إلغاء';
        cancelBtn.addEventListener('click', () => cancelDownloadTask(task.id));
        actions.appendChild(cancelBtn);
      } else {
        const dismissBtn = document.createElement('button');
        dismissBtn.type = 'button';
        dismissBtn.className = 'btn btn-secondary btn-xs';
        dismissBtn.textContent = 'إخفاء';
        dismissBtn.addEventListener('click', () => {
          downloadTasks.delete(task.id);
          renderDownloadTray();
        });
        actions.appendChild(dismissBtn);
      }

      card.append(top, track, meta, actions);
      el.downloadTrayList.appendChild(card);
    }
  }

  function pauseDownloadTask(taskId) {
    const task = downloadTasks.get(taskId);
    if (!task || task.status !== 'downloading') return;
    task.userPaused = true;
    task.status = 'paused';
    task.speedBps = 0;
    task.etaSec = 0;
    if (task.controller) {
      try { task.controller.abort(); } catch (_e) {}
    }
    renderDownloadTray();
  }

  async function cancelDownloadTask(taskId) {
    const task = downloadTasks.get(taskId);
    if (!task) return;
    task.userCancelled = true;
    task.status = 'cancelled';
    if (task.controller) {
      try { task.controller.abort(); } catch (_e) {}
    }
    if (task.writableStream) {
      try { await task.writableStream.abort(); } catch (_e) {}
      task.writableStream = null;
    }
    task.chunks = [];
    downloadTasks.delete(taskId);
    renderDownloadTray();
  }

  function clearCompletedDownloads() {
    for (const [id, task] of downloadTasks.entries()) {
      if (['completed', 'error', 'cancelled', 'native'].includes(task.status)) {
        downloadTasks.delete(id);
      }
    }
    renderDownloadTray();
  }

  function resumeDownloadTask(taskId) {
    const task = downloadTasks.get(taskId);
    if (!task || !['paused', 'interrupted'].includes(task.status)) return;
    task.userPaused = false;
    task.errorMsg = '';
    pumpDownloadTask(task);
  }

  async function pumpDownloadTask(task) {
    task.status = 'downloading';
    task.controller = new AbortController();
    renderDownloadTray();

    const reqHeaders = {};
    if (task.receivedBytes > 0) {
      reqHeaders.Range = `bytes=${task.receivedBytes}-`;
      if (task.etag) {
        reqHeaders['If-Range'] = task.etag;
      }
    }

    let lastUiUpdate = 0;
    let windowBytes = 0;
    let windowStart = Date.now();

    try {
      const response = await fetch(task.url, {
        method: 'GET',
        headers: reqHeaders,
        credentials: 'same-origin',
        signal: task.controller.signal
      });

      if (!response.ok && response.status !== 206) {
        let errMsg = `فشل التنزيل (${response.status})`;
        try {
          const errJson = await response.json();
          if (errJson && errJson.message) errMsg = errJson.message;
        } catch (_e) {}
        task.status = 'error';
        task.errorMsg = errMsg;
        showToast(errMsg);
        renderDownloadTray();
        return;
      }

      const respEtag = response.headers.get('ETag') || '';
      if (respEtag) task.etag = respEtag;

      // If we requested Range resume and server returned 200 OK (file changed), restart cleanly from 0
      if (task.receivedBytes > 0 && response.status === 200) {
        task.receivedBytes = 0;
        task.chunks = [];
        if (task.writableStream) {
          try { await task.writableStream.truncate(0); } catch (_e) {}
        }
      }

      const contentRange = response.headers.get('Content-Range') || '';
      const rangeMatch = /\/(\d+)$/.exec(contentRange);
      if (rangeMatch) {
        task.totalBytes = Number.parseInt(rangeMatch[1], 10);
      } else {
        const lenHdr = Number.parseInt(response.headers.get('Content-Length') || '0', 10);
        if (lenHdr > 0 && response.status === 200) {
          task.totalBytes = lenHdr;
        }
      }

      if (!response.body || typeof response.body.getReader !== 'function') {
        const blob = await response.blob();
        task.receivedBytes = blob.size;
        task.totalBytes = blob.size;
        const blobUrl = URL.createObjectURL(blob);
        triggerBrowserDirectDownload(blobUrl, task.fileName);
        setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
        task.status = 'completed';
        renderDownloadTray();
        return;
      }

      const reader = response.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;

        if (task.writableStream) {
          await task.writableStream.write(value);
        } else {
          task.chunks.push(value);
        }
        task.receivedBytes += value.byteLength;
        windowBytes += value.byteLength;

        const now = Date.now();
        if (now - lastUiUpdate >= 180) {
          const dt = Math.max(0.05, (now - windowStart) / 1000);
          task.speedBps = Math.round(windowBytes / dt);
          if (task.totalBytes > task.receivedBytes && task.speedBps > 0) {
            task.etaSec = (task.totalBytes - task.receivedBytes) / task.speedBps;
          } else {
            task.etaSec = 0;
          }
          if (now - windowStart >= 1500) {
            windowStart = now;
            windowBytes = 0;
          }
          lastUiUpdate = now;
          renderDownloadTray();
        }
      }

      // Finalize & save to disk
      if (task.writableStream) {
        await task.writableStream.close();
        task.writableStream = null;
      } else {
        const finalBlob = new Blob(task.chunks, { type: task.mimeType || 'application/octet-stream' });
        task.chunks = [];
        const blobUrl = URL.createObjectURL(finalBlob);
        triggerBrowserDirectDownload(blobUrl, task.fileName);
        setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
      }

      task.status = 'completed';
      task.speedBps = 0;
      task.etaSec = 0;
      if (task.totalBytes === 0) task.totalBytes = task.receivedBytes;
      showToast(`اكتمل تنزيل: ${task.fileName}`);
      renderDownloadTray();
    } catch (err) {
      if (task.userCancelled) return;
      if (task.userPaused) {
        task.status = 'paused';
        renderDownloadTray();
        return;
      }
      // Network interruption — preserve partial bytes & ETag so user can resume cleanly!
      task.status = 'interrupted';
      task.speedBps = 0;
      task.etaSec = 0;
      task.errorMsg = task.receivedBytes > 0
        ? `توقف الاتصال عند ${task.totalBytes > 0 ? Math.round((task.receivedBytes / task.totalBytes) * 100) : 0}% — اضغط استكمال`
        : 'انقطع الاتصال بالسيرفر — اضغط استكمال لإعادة المحاولة';
      renderDownloadTray();
    }
  }

  async function startManagedDownload({ itemId = null, url, fileName = '', totalBytes = 0, mimeType = '', videoIndex = null }) {
    if (!url) return;
    let resolvedUrl = url;
    let resolvedName = fileName;
    let resolvedSize = Number(totalBytes || 0);
    let resolvedMime = mimeType;
    let resolvedEtag = '';

    // Fetch exact real-time file metadata (size, allowlist, schedule policy, ETag) before starting download
    const isSameOriginDownload = resolvedUrl.startsWith('/') || resolvedUrl.startsWith(`${window.location.origin}/`);
    if (itemId && isSameOriginDownload) {
      try {
        const infoUrl = Number.isInteger(videoIndex)
          ? `/api/file/${itemId}/info?videoIndex=${videoIndex}`
          : `/api/file/${itemId}/info`;
        const info = await apiFetch(infoUrl);
        if (info) {
          if (info.downloadAllowed === false) {
            showToast(info.downloadBlockedReason || info.downloadBadgeText || 'التحميل متوقف حالياً لهذا المحتوى.');
            return;
          }
          if (info.fileSize) resolvedSize = Number(info.fileSize);
          if (info.fileName) resolvedName = info.fileName;
          if (info.mimeType) resolvedMime = info.mimeType;
          if (info.etag) resolvedEtag = info.etag;
          if (info.downloadUrl) resolvedUrl = info.downloadUrl;
        }
      } catch (_e) { /* proceed with existing metadata */ }
    }

    // Memory-safe threshold for in-browser Blob buffering (mobile 48MB, desktop 128MB)
    const maxBlobBytes = isLikelyMobileDevice() ? 48 * 1024 * 1024 : 128 * 1024 * 1024;
    let writableStream = null;

    // On desktop browsers with File System Access API, stream directly to disk (0 RAM even for 10GB files!)
    if (resolvedSize > maxBlobBytes && typeof window.showSaveFilePicker === 'function') {
      try {
        const handle = await window.showSaveFilePicker({ suggestedName: resolvedName || 'download' });
        writableStream = await handle.createWritable();
      } catch (pickErr) {
        if (pickErr && pickErr.name === 'AbortError') return;
        writableStream = null;
      }
    }

    // If file is very large and direct-to-disk streaming isn't available (e.g., mobile browser),
    // hand off to browser's native resumable download manager (Accept-Ranges + ETag) to protect device RAM!
    if (resolvedSize > maxBlobBytes && !writableStream) {
      const nativeId = downloadTaskSeq++;
      downloadTasks.set(nativeId, {
        id: nativeId,
        url: resolvedUrl,
        fileName: resolvedName || 'ملف',
        totalBytes: resolvedSize,
        receivedBytes: resolvedSize,
        status: 'native',
        chunks: []
      });
      setDownloadTrayCollapsed(false);
      renderDownloadTray();
      triggerBrowserDirectDownload(resolvedUrl, resolvedName);
      showToast(`بدأ التنزيل المباشر (${formatBytesClient(resolvedSize)}) عبر مدير تنزيلات المتصفح`);
      return;
    }

    const taskId = downloadTaskSeq++;
    const task = {
      id: taskId,
      itemId,
      url: resolvedUrl,
      fileName: resolvedName || 'ملف',
      mimeType: resolvedMime || 'application/octet-stream',
      totalBytes: resolvedSize,
      receivedBytes: 0,
      etag: resolvedEtag,
      chunks: [],
      writableStream,
      controller: null,
      status: 'downloading',
      speedBps: 0,
      etaSec: 0,
      userPaused: false,
      userCancelled: false,
      errorMsg: ''
    };
    downloadTasks.set(taskId, task);
    setDownloadTrayCollapsed(false);
    renderDownloadTray();
    pumpDownloadTask(task);
  }

  // ========================================================================
  // Phase 10: Image Lightbox (Mobile-Fit + Full-Size 1:1 + Zoom) & File Preview Modal
  // ========================================================================
  async function openImageOrFileModal(cardOrId) {
    const itemId = typeof cardOrId === 'object' ? (cardOrId.itemId || cardOrId.id) : Number(cardOrId);
    let item = typeof cardOrId === 'object' ? cardOrId : null;
    let prevItem = null;
    let nextItem = null;
    let sectionName = item?.sectionName || '';
    let fileInfo = null;
    let filePreview = null;

    if (itemId) {
      const [itemRes, infoRes] = await Promise.allSettled([
        apiFetch(`/api/library/item/${itemId}`),
        apiFetch(`/api/file/${itemId}/info`)
      ]);
      if (itemRes.status === 'fulfilled' && itemRes.value && itemRes.value.item) {
        item = itemRes.value.item;
        prevItem = itemRes.value.prevItem || null;
        nextItem = itemRes.value.nextItem || null;
        sectionName = itemRes.value.sectionName || sectionName;
      } else if (!item) {
        showToast('تعذر تحميل تفاصيل العنصر');
        return;
      }
      if (infoRes.status === 'fulfilled' && infoRes.value && !infoRes.value.error) {
        fileInfo = infoRes.value;
      }
      fetch(`/api/library/item/${itemId}/view`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'X-Requested-With': 'XMLHttpRequest' }
      }).catch(() => {});
    }

    if (!item || !el.imageModal) return;

    const effectiveSizeBytes = Number((fileInfo && fileInfo.fileSize) || item.fileSize || 0);
    const effectiveSizeLabel = (fileInfo && fileInfo.fileSizeFormatted) || item.fileSizeFormatted || (effectiveSizeBytes > 0 ? formatBytesClient(effectiveSizeBytes) : '');
    const effectiveExt = (fileInfo && fileInfo.extension) || item.extension || '';
    const effectivePreviewType = (fileInfo && fileInfo.previewType) || item.previewType || (item.type === 'image' ? 'image' : 'none');
    const downloadAllowed = fileInfo ? Boolean(fileInfo.downloadAllowed) : Boolean(item.downloadUrl);
    const downloadBlockedReason = (fileInfo && fileInfo.downloadBlockedReason) || item.downloadBlockedReason || '';
    const effectiveDownloadUrl = downloadAllowed ? ((fileInfo && fileInfo.downloadUrl) || item.downloadUrl || null) : null;
    const dims = fileInfo && fileInfo.imageDimensions ? fileInfo.imageDimensions : null;

    el.imageModalTitle.textContent = item.title || 'عرض المحتوى';
    const metaParts = [];
    if (item.badgeLabel) metaParts.push(item.badgeLabel);
    if (sectionName) metaParts.push(sectionName);
    if (dims) metaParts.push(`${dims.width} × ${dims.height}`);
    if (effectiveSizeLabel) metaParts.push(effectiveSizeLabel);
    if (state.config.showViewsCounter) metaParts.push(`${formatNumber((item.views || 0) + 1)} مشاهدة`);
    el.imageModalMeta.textContent = metaParts.join(' • ');

    const isImage = effectivePreviewType === 'image' || item.type === 'image';
    if (el.imagePrevBtn) {
      const showNav = isImage && (prevItem || nextItem);
      el.imagePrevBtn.classList.toggle('hidden', !showNav);
      el.imagePrevBtn.disabled = !prevItem;
      el.imagePrevBtn.onclick = prevItem ? () => openImageOrFileModal(prevItem.id) : null;
    }
    if (el.imageNextBtn) {
      const showNav = isImage && (prevItem || nextItem);
      el.imageNextBtn.classList.toggle('hidden', !showNav);
      el.imageNextBtn.disabled = !nextItem;
      el.imageNextBtn.onclick = nextItem ? () => openImageOrFileModal(nextItem.id) : null;
    }

    el.imageModalStage.classList.remove('is-fullsize');
    el.imageModalStage.replaceChildren();
    el.imageModalActions.replaceChildren();
    if (el.imageViewerToolbar) {
      el.imageViewerToolbar.replaceChildren();
      el.imageViewerToolbar.classList.add('hidden');
    }

    const mobileImgSrc = (fileInfo && fileInfo.mobileImageUrl) || item.mobileImageUrl || item.mediaUrl || item.posterUrl || '';
    const fullImgSrc = (fileInfo && fileInfo.fullImageUrl) || item.fullImageUrl || item.mediaUrl || mobileImgSrc;

    if (isImage && mobileImgSrc) {
      let isFullSize = false;
      let zoomScale = 1;

      const img = document.createElement('img');
      img.className = 'image-lightbox-img';
      img.decoding = 'async';
      img.src = isLikelyMobileDevice() ? mobileImgSrc : fullImgSrc;
      img.alt = item.title || 'صورة';
      el.imageModalStage.appendChild(img);

      const zoomPill = document.createElement('span');
      zoomPill.className = 'image-zoom-pill';
      const toggleFullBtn = document.createElement('button');
      toggleFullBtn.type = 'button';
      toggleFullBtn.className = 'btn btn-primary btn-xs';

      const syncImageViewMode = () => {
        el.imageModalStage.classList.toggle('is-fullsize', isFullSize);
        if (isFullSize) {
          if (img.src !== new URL(fullImgSrc, window.location.origin).href) {
            img.src = fullImgSrc;
          }
          const natW = img.naturalWidth || (dims ? dims.width : 0);
          if (natW > 0) {
            img.style.width = `${Math.round(natW * zoomScale)}px`;
            img.style.height = 'auto';
          } else {
            img.style.transform = `scale(${zoomScale})`;
          }
          toggleFullBtn.textContent = 'ملاءمة الشاشة';
          zoomPill.textContent = `الحجم الكامل ${Math.round(zoomScale * 100)}%${dims ? ` (${dims.width}×${dims.height})` : ''}`;
        } else {
          img.style.width = '';
          img.style.height = '';
          img.style.transform = zoomScale === 1 ? '' : `scale(${zoomScale})`;
          toggleFullBtn.textContent = 'عرض بالحجم الكامل';
          zoomPill.textContent = `مناسب للشاشة${dims ? ` • ${dims.width}×${dims.height}` : ''}`;
        }
      };

      toggleFullBtn.addEventListener('click', () => {
        isFullSize = !isFullSize;
        zoomScale = 1;
        syncImageViewMode();
      });

      img.addEventListener('click', () => {
        isFullSize = !isFullSize;
        zoomScale = 1;
        syncImageViewMode();
      });

      img.addEventListener('load', () => {
        if (!dims && img.naturalWidth && img.naturalHeight) {
          zoomPill.textContent = `${isFullSize ? 'الحجم الكامل' : 'مناسب للشاشة'} • ${img.naturalWidth}×${img.naturalHeight}`;
        }
      });

      const zoomOutBtn = document.createElement('button');
      zoomOutBtn.type = 'button';
      zoomOutBtn.className = 'btn btn-secondary btn-xs';
      zoomOutBtn.textContent = '−';
      zoomOutBtn.setAttribute('aria-label', 'تصغير الصورة');
      zoomOutBtn.addEventListener('click', () => {
        isFullSize = true;
        zoomScale = Math.max(0.5, Number((zoomScale - 0.25).toFixed(2)));
        syncImageViewMode();
      });

      const zoomInBtn = document.createElement('button');
      zoomInBtn.type = 'button';
      zoomInBtn.className = 'btn btn-secondary btn-xs';
      zoomInBtn.textContent = '+';
      zoomInBtn.setAttribute('aria-label', 'تكبير الصورة');
      zoomInBtn.addEventListener('click', () => {
        isFullSize = true;
        zoomScale = Math.min(3, Number((zoomScale + 0.25).toFixed(2)));
        syncImageViewMode();
      });

      const fsBtn = document.createElement('button');
      fsBtn.type = 'button';
      fsBtn.className = 'btn btn-secondary btn-xs';
      fsBtn.textContent = 'ملء الشاشة';
      fsBtn.addEventListener('click', () => {
        if (document.fullscreenElement) {
          document.exitFullscreen().catch(() => {});
        } else if (el.imageModalStage.requestFullscreen) {
          el.imageModalStage.requestFullscreen().catch(() => {});
        }
      });

      const openOrigLink = document.createElement('a');
      openOrigLink.href = fullImgSrc;
      openOrigLink.target = '_blank';
      openOrigLink.rel = 'noopener noreferrer';
      openOrigLink.className = 'btn btn-secondary btn-xs';
      openOrigLink.textContent = 'فتح الأصل';

      if (el.imageViewerToolbar) {
        const leftGrp = document.createElement('div');
        leftGrp.className = 'image-toolbar-group';
        leftGrp.append(toggleFullBtn, zoomOutBtn, zoomInBtn, fsBtn, openOrigLink);
        el.imageViewerToolbar.append(leftGrp, zoomPill);
        el.imageViewerToolbar.classList.remove('hidden');
      }
      syncImageViewMode();
    } else if (item.type === 'link') {
      const box = document.createElement('div');
      box.className = 'file-preview-box';
      if (item.posterUrl) {
        const cover = document.createElement('img');
        cover.className = 'image-lightbox-img';
        cover.style.maxHeight = '260px';
        cover.style.borderRadius = '12px';
        cover.loading = 'lazy';
        cover.decoding = 'async';
        cover.src = item.posterUrl;
        cover.alt = item.title || '';
        box.appendChild(cover);
      } else {
        const ico = document.createElement('div');
        ico.className = 'file-preview-icon';
        ico.appendChild(createSvgIcon('link'));
        box.appendChild(ico);
      }
      const urlBox = document.createElement('div');
      urlBox.className = 'file-preview-url';
      urlBox.textContent = isSafeHttpUrl(item.externalUrl) ? item.externalUrl : 'رابط غير صالح';
      box.appendChild(urlBox);
      el.imageModalStage.appendChild(box);
    } else if (effectivePreviewType === 'pdf' && (item.mediaUrl || (fileInfo && fileInfo.mediaUrl))) {
      const frame = document.createElement('iframe');
      frame.className = 'file-preview-frame';
      frame.src = (fileInfo && fileInfo.mediaUrl) || item.mediaUrl;
      frame.title = item.title || 'معاينة PDF';
      el.imageModalStage.appendChild(frame);
    } else if (effectivePreviewType === 'text' && itemId) {
      const loadingTxt = document.createElement('div');
      loadingTxt.className = 'state-desc';
      loadingTxt.textContent = 'جاري تحميل معاينة الملف...';
      el.imageModalStage.appendChild(loadingTxt);

      try {
        filePreview = await apiFetch(`/api/file/${itemId}/preview`);
      } catch (_e) { filePreview = null; }

      el.imageModalStage.replaceChildren();
      if (filePreview && filePreview.previewType === 'text') {
        const wrap = document.createElement('div');
        wrap.className = 'file-text-preview-wrap';
        const bar = document.createElement('div');
        bar.className = 'file-text-preview-bar';
        const leftInfo = document.createElement('span');
        leftInfo.textContent = `${filePreview.fileName || item.title} • ${effectiveSizeLabel || formatBytesClient(filePreview.totalBytes)}`;
        const rightInfo = document.createElement('span');
        rightInfo.textContent = filePreview.truncated
          ? `معاينة أول ${formatBytesClient(filePreview.previewBytes)} من الملف الكامل`
          : 'معاينة كاملة للملف';
        bar.append(leftInfo, rightInfo);

        const pre = document.createElement('pre');
        pre.className = 'file-text-preview';
        pre.textContent = filePreview.text || '(الملف فارغ)';
        wrap.append(bar, pre);
        el.imageModalStage.appendChild(wrap);
      } else {
        const errBox = document.createElement('div');
        errBox.className = 'state-desc';
        errBox.textContent = 'تعذر عرض المعاينة النصية لهذا الملف — يمكنك تنزيله مباشرة.';
        el.imageModalStage.appendChild(errBox);
      }
    } else if (effectivePreviewType === 'audio' && (item.streamUrl || item.mediaUrl)) {
      const box = document.createElement('div');
      box.className = 'file-preview-box';
      const ico = document.createElement('div');
      ico.className = 'file-preview-icon';
      ico.appendChild(createSvgIcon('audio'));
      const audio = document.createElement('audio');
      audio.className = 'file-audio-preview';
      audio.controls = true;
      audio.preload = 'metadata';
      if (!downloadAllowed) {
        audio.setAttribute('controlsList', 'nodownload noplaybackrate');
        audio.addEventListener('contextmenu', (ev) => ev.preventDefault());
      }
      audio.src = item.streamUrl || item.mediaUrl;
      box.append(ico, audio);
      el.imageModalStage.appendChild(box);
    } else {
      const box = document.createElement('div');
      box.className = 'file-preview-box';
      if (item.posterUrl) {
        const cover = document.createElement('img');
        cover.className = 'image-lightbox-img';
        cover.style.maxHeight = '220px';
        cover.style.borderRadius = '12px';
        cover.loading = 'lazy';
        cover.decoding = 'async';
        cover.src = item.posterUrl;
        cover.alt = item.title || '';
        box.appendChild(cover);
      } else {
        const ico = document.createElement('div');
        ico.className = 'file-preview-icon';
        ico.appendChild(createSvgIcon('file'));
        box.appendChild(ico);
      }
      const metaGrid = document.createElement('div');
      metaGrid.className = 'file-meta-grid';
      const extUpper = String(effectiveExt || '').replace('.', '').toUpperCase();
      if (extUpper) {
        const extPill = document.createElement('span');
        extPill.className = 'file-meta-pill';
        extPill.textContent = `النوع: ${extUpper}`;
        metaGrid.appendChild(extPill);
      }
      if (effectiveSizeLabel) {
        const sizePill = document.createElement('span');
        sizePill.className = 'file-meta-pill pill-size';
        sizePill.textContent = `الحجم قبل التنزيل: ${effectiveSizeLabel}`;
        metaGrid.appendChild(sizePill);
      }
      if (downloadAllowed) {
        const resPill = document.createElement('span');
        resPill.className = 'file-meta-pill pill-resume';
        resPill.textContent = 'يدعم الإيقاف والاستكمال';
        metaGrid.appendChild(resPill);
      }
      box.appendChild(metaGrid);
      el.imageModalStage.appendChild(box);
    }

    if (item.description && item.description.trim()) {
      el.imageModalDesc.textContent = item.description.trim();
      el.imageModalDesc.classList.remove('hidden');
    } else {
      el.imageModalDesc.classList.add('hidden');
    }

    // Actions row
    if (item.type === 'link' && isSafeHttpUrl(item.externalUrl)) {
      const openLink = document.createElement('a');
      openLink.href = item.externalUrl;
      openLink.target = '_blank';
      openLink.rel = 'noopener noreferrer';
      openLink.className = 'btn btn-primary';
      openLink.append(createSvgIcon('link'), document.createTextNode('فتح الرابط الخارجي'));
      el.imageModalActions.appendChild(openLink);
    }

    if (effectivePreviewType === 'pdf' && (item.mediaUrl || (fileInfo && fileInfo.mediaUrl))) {
      const openPdfTab = document.createElement('a');
      openPdfTab.href = (fileInfo && fileInfo.mediaUrl) || item.mediaUrl;
      openPdfTab.target = '_blank';
      openPdfTab.rel = 'noopener noreferrer';
      openPdfTab.className = 'btn btn-secondary';
      openPdfTab.textContent = 'فتح PDF في تبويب مستقل';
      el.imageModalActions.appendChild(openPdfTab);
    }

    if (effectiveDownloadUrl) {
      const dlBtn = document.createElement('button');
      dlBtn.type = 'button';
      dlBtn.className = item.type === 'link' ? 'btn btn-secondary' : 'btn btn-primary';
      const dlLabel = effectiveSizeLabel ? `تنزيل الملف (${effectiveSizeLabel})` : 'تنزيل الملف';
      dlBtn.append(createSvgIcon('download'), document.createTextNode(dlLabel));
      dlBtn.addEventListener('click', () => {
        startManagedDownload({
          itemId: item.id,
          url: effectiveDownloadUrl,
          fileName: (fileInfo && fileInfo.fileName) || `${item.title || 'file'}${effectiveExt}`,
          totalBytes: effectiveSizeBytes,
          mimeType: (fileInfo && fileInfo.mimeType) || ''
        });
      });
      el.imageModalActions.appendChild(dlBtn);
    } else if (item.type !== 'link' && (item.downloadBadgeText || downloadBlockedReason)) {
      const blockedBox = document.createElement('div');
      blockedBox.className = item.downloadPausedUntil || item.downloadBlockedCode === 'DOWNLOADS_PAUSED_BY_SCHEDULE'
        ? 'download-paused-badge'
        : 'download-blocked-box';
      blockedBox.setAttribute('role', 'status');
      blockedBox.textContent = `⏸ ${item.downloadBadgeText || downloadBlockedReason}`;
      el.imageModalActions.appendChild(blockedBox);
    }

    const reportBtn = document.createElement('button');
    reportBtn.type = 'button';
    reportBtn.className = 'btn btn-danger-ghost';
    reportBtn.textContent = 'الإبلاغ عن مشكلة';
    reportBtn.addEventListener('click', () => {
      closeModal('imageModal');
      openReportModal(item);
    });
    el.imageModalActions.appendChild(reportBtn);

    openModal('imageModal');
  }

  // ========================================================================
  // Utility Modals (Request Content / Report Issue / Contact Admin / Terms)
  // ========================================================================
  function openRequestModal() {
    el.utilityModalTitle.textContent = 'طلب محتوى جديد';
    el.utilityModalBody.replaceChildren();

    const form = document.createElement('form');
    form.className = 'form-stack';

    const createField = (labelText, inputEl) => {
      const group = document.createElement('div');
      group.className = 'form-group';
      const label = document.createElement('label');
      label.className = 'form-label';
      label.textContent = labelText;
      group.append(label, inputEl);
      return group;
    };

    const nameInput = document.createElement('input');
    nameInput.className = 'form-input';
    nameInput.placeholder = 'الاسم (اختياري)';

    const titleInput = document.createElement('input');
    titleInput.className = 'form-input';
    titleInput.required = true;
    titleInput.placeholder = 'اسم الفيلم، المسلسل، البرنامج، أو المقالة';

    const sectionInput = document.createElement('input');
    sectionInput.className = 'form-input';
    sectionInput.placeholder = 'القسم المقترح (مثال: أفلام، مسلسلات...)';

    const notesInput = document.createElement('textarea');
    notesInput.className = 'form-textarea';
    notesInput.placeholder = 'ملاحظات إضافية مثل سنة الإصدار أو الجودة...';

    const submitBtn = document.createElement('button');
    submitBtn.type = 'submit';
    submitBtn.className = 'btn btn-primary';
    submitBtn.textContent = 'إرسال الطلب للإدارة';

    form.append(
      createField('اسمك', nameInput),
      createField('المحتوى المطلوب *', titleInput),
      createField('القسم', sectionInput),
      createField('ملاحظات', notesInput),
      submitBtn
    );

    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      submitBtn.disabled = true;
      try {
        await apiFetch('/api/public/requests', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            requesterName: nameInput.value.trim(),
            itemTitle: titleInput.value.trim(),
            sectionName: sectionInput.value.trim(),
            notes: notesInput.value.trim()
          })
        });
        closeModal('utilityModal');
        showToast('تم إرسال طلبك بنجاح إلى إدارة استراحة الكامل');
      } catch (err) {
        showToast(err.message || 'تعذر إرسال الطلب');
      } finally {
        submitBtn.disabled = false;
      }
    });

    el.utilityModalBody.appendChild(form);
    openModal('utilityModal');
  }

  function openReportModal(item) {
    el.utilityModalTitle.textContent = 'الإبلاغ عن مشكلة في محتوى';
    el.utilityModalBody.replaceChildren();

    const form = document.createElement('form');
    form.className = 'form-stack';

    const itemInfo = document.createElement('div');
    itemInfo.className = 'player-desc';
    itemInfo.textContent = `العنصر: ${item?.title || 'غير محدد'}`;

    const reasonSelect = document.createElement('select');
    reasonSelect.className = 'form-select';
    ['الملف لا يعمل', 'مشكلة في الصوت أو الصورة', 'ترجمة غير متزامنة', 'خطأ في التصنيف أو العنوان', 'مشكلة أخرى'].forEach((opt) => {
      const o = document.createElement('option');
      o.value = opt;
      o.textContent = opt;
      reasonSelect.appendChild(o);
    });

    const detailsInput = document.createElement('textarea');
    detailsInput.className = 'form-textarea';
    detailsInput.placeholder = 'اشرح المشكلة باختصار...';

    const submitBtn = document.createElement('button');
    submitBtn.type = 'submit';
    submitBtn.className = 'btn btn-primary';
    submitBtn.textContent = 'إرسال البلاغ';

    const g1 = document.createElement('div');
    g1.className = 'form-group';
    const l1 = document.createElement('label');
    l1.className = 'form-label';
    l1.textContent = 'سبب التبليغ';
    g1.append(l1, reasonSelect);

    const g2 = document.createElement('div');
    g2.className = 'form-group';
    const l2 = document.createElement('label');
    l2.className = 'form-label';
    l2.textContent = 'تفاصيل إضافية';
    g2.append(l2, detailsInput);

    form.append(itemInfo, g1, g2, submitBtn);

    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      submitBtn.disabled = true;
      try {
        await apiFetch('/api/public/reports', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            itemId: item?.id || null,
            itemTitle: item?.title || '',
            reason: reasonSelect.value,
            details: detailsInput.value.trim()
          })
        });
        closeModal('utilityModal');
        showToast('شكراً لك، تم إرسال البلاغ للإدارة');
      } catch (err) {
        showToast(err.message || 'تعذر إرسال البلاغ');
      } finally {
        submitBtn.disabled = false;
      }
    });

    el.utilityModalBody.appendChild(form);
    openModal('utilityModal');
  }

  function openMessageModal() {
    el.utilityModalTitle.textContent = 'مراسلة إدارة استراحة الكامل';
    el.utilityModalBody.replaceChildren();

    const form = document.createElement('form');
    form.className = 'form-stack';

    const createField = (labelText, inputEl) => {
      const group = document.createElement('div');
      group.className = 'form-group';
      const label = document.createElement('label');
      label.className = 'form-label';
      label.textContent = labelText;
      group.append(label, inputEl);
      return group;
    };

    const senderInput = document.createElement('input');
    senderInput.className = 'form-input';
    senderInput.placeholder = 'الاسم';

    const subjectInput = document.createElement('input');
    subjectInput.className = 'form-input';
    subjectInput.placeholder = 'عنوان الرسالة';

    const bodyInput = document.createElement('textarea');
    bodyInput.className = 'form-textarea';
    bodyInput.required = true;
    bodyInput.placeholder = 'اكتب رسالتك هنا...';

    const submitBtn = document.createElement('button');
    submitBtn.type = 'submit';
    submitBtn.className = 'btn btn-primary';
    submitBtn.textContent = 'إرسال الرسالة';

    form.append(
      createField('الاسم', senderInput),
      createField('الموضوع', subjectInput),
      createField('نص الرسالة *', bodyInput),
      submitBtn
    );

    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      submitBtn.disabled = true;
      try {
        await apiFetch('/api/public/messages', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            senderName: senderInput.value.trim(),
            subject: subjectInput.value.trim(),
            body: bodyInput.value.trim()
          })
        });
        closeModal('utilityModal');
        showToast('تم إرسال رسالتك إلى الإدارة بنجاح');
      } catch (err) {
        showToast(err.message || 'تعذر إرسال الرسالة');
      } finally {
        submitBtn.disabled = false;
      }
    });

    el.utilityModalBody.appendChild(form);
    openModal('utilityModal');
  }

  function openTermsModal() {
    el.utilityModalTitle.textContent = 'الشروط والأحكام';
    el.utilityModalBody.replaceChildren();
    const box = document.createElement('div');
    box.className = 'article-body';
    box.textContent =
      state.config.termsText ||
      'استراحة الكامل منصة محلية مخصصة للشبكة الداخلية فقط. يرجى احترام حقوق الاستخدام والالتزام بضوابط الشبكة.';
    el.utilityModalBody.appendChild(box);
    openModal('utilityModal');
  }

  // ========================================================================
  // User Authentication, Profile, Preferences, Sessions & Logs (Phase 8)
  // ========================================================================
  function getArabicRoleLabel(role) {
    if (role === 'admin') return 'مدير عام';
    if (role === 'moderator') return 'مشرف';
    if (role === 'editor') return 'محرر';
    if (role === 'contributor') return 'كاتب / ناشر';
    if (role === 'viewer') return 'مشاهد إداري';
    return 'مستخدم';
  }

  function getArabicAuthEventLabel(eventType) {
    const map = {
      admin_setup: 'إعداد المدير',
      login_success: 'دخول ناجح',
      logout: 'تسجيل خروج',
      login_failed: 'محاولة دخول فاشلة',
      login_blocked_disabled: 'حساب معطّل',
      login_blocked_admin: 'منع دخول الإدارة',
      password_changed: 'تغيير كلمة المرور',
      account_created: 'إنشاء الحساب',
      account_disabled: 'تعطيل الحساب',
      account_enabled: 'تفعيل الحساب',
      session_revoked: 'إنهاء جلسة'
    };
    return map[eventType] || eventType || 'حدث';
  }

  function renderAvatarInto(container, user) {
    if (!container) return;
    container.replaceChildren();
    if (user && user.avatarUrl) {
      const img = document.createElement('img');
      img.src = user.avatarUrl;
      img.alt = user.displayName || user.username || 'صورة المستخدم';
      img.loading = 'lazy';
      img.decoding = 'async';
      container.appendChild(img);
    } else if (user) {
      const ch = (user.displayName || user.username || 'م').trim().charAt(0).toUpperCase();
      container.textContent = ch || 'م';
    } else {
      container.textContent = 'د';
    }
  }

  function applyUserPreferences(prefs) {
    if (!prefs || typeof prefs !== 'object') return;
    if (prefs.theme === 'dark' || prefs.theme === 'light') {
      applyTheme(prefs.theme, true);
    }
    if (prefs.defaultSort && ['default', 'name', 'date', 'newest', 'views', 'year'].includes(prefs.defaultSort)) {
      state.sort = prefs.defaultSort === 'newest' ? 'date' : prefs.defaultSort;
    }
    if (typeof prefs.articleFontScale === 'number' && Number.isFinite(prefs.articleFontScale)) {
      state.articleFontScale = Math.min(1.5, Math.max(0.85, prefs.articleFontScale));
    }
    if (typeof prefs.defaultVolume === 'number' && Number.isFinite(prefs.defaultVolume)) {
      try {
        localStorage.setItem(VOLUME_STORAGE_KEY, String(Math.min(1, Math.max(0, prefs.defaultVolume))));
      } catch (_e) { /* ignore */ }
    }
  }

  async function syncUserPreference(patch) {
    if (!state.user || !patch || typeof patch !== 'object') return;
    try {
      const res = await apiFetch('/api/auth/preferences', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch)
      });
      if (res && res.preferences && state.user) {
        state.user.preferences = res.preferences;
      }
    } catch (_e) {
      // ignore transient network errors on background preference sync
    }
  }

  function renderUserAccountButton() {
    const user = state.user;
    if (el.userAccountBtn) {
      el.userAccountBtn.classList.toggle('is-signed-in', Boolean(user));
    }
    renderAvatarInto(el.userAccountAvatar, user);
    if (el.userAccountLabel) {
      el.userAccountLabel.textContent = user ? (user.displayName || user.username) : 'دخول';
    }
    // Hide admin shortcut links only when a signed-in regular user has no admin-panel permission
    const hideAdminLinks = Boolean(user && !user.canAccessAdmin);
    document.querySelectorAll('[data-admin-link="1"]').forEach((node) => {
      node.classList.toggle('hidden', hideAdminLinks);
    });
  }

  async function loadAuthState(applyPrefs = true) {
    try {
      const res = await apiFetch('/api/auth/me');
      state.user = res && res.authenticated && res.user ? res.user : null;
      if (state.user && applyPrefs && state.user.preferences) {
        applyUserPreferences(state.user.preferences);
      }
    } catch (_e) {
      state.user = null;
    }
    renderUserAccountButton();
    return state.user;
  }

  async function refreshAfterAuthChange() {
    const [sectionsRes, progressRes, favRes, facetsRes] = await Promise.allSettled([
      apiFetch('/api/library/sections'),
      apiFetch('/api/playback/progress'),
      apiFetch('/api/favorites'),
      apiFetch('/api/search/facets')
    ]);
    if (sectionsRes.status === 'fulfilled' && Array.isArray(sectionsRes.value?.sections)) {
      state.sections = sectionsRes.value.sections;
    }
    if (progressRes.status === 'fulfilled' && progressRes.value?.progressMap) {
      state.progressMap = { ...readLocalProgressMap(), ...progressRes.value.progressMap };
    }
    if (favRes.status === 'fulfilled' && Array.isArray(favRes.value?.favoriteIds)) {
      state.favoriteIds = new Set(favRes.value.favoriteIds.map((id) => Number(id)));
    } else {
      state.favoriteIds = new Set();
    }
    updateFavoritesBadgeUi();
    if (facetsRes.status === 'fulfilled' && facetsRes.value && !facetsRes.value.error) {
      state.facets = {
        sections: Array.isArray(facetsRes.value.sections) ? facetsRes.value.sections : [],
        categories: Array.isArray(facetsRes.value.categories) ? facetsRes.value.categories : [],
        years: Array.isArray(facetsRes.value.years) ? facetsRes.value.years : []
      };
      populateSearchFilterSelects();
    }
    invalidateRouteCache();
    renderDynamicSections();
    await loadCurrentRoute(false, { forceRefresh: true });
  }

  function openLoginModal() {
    if (el.loginErrorBox) {
      el.loginErrorBox.textContent = '';
      el.loginErrorBox.classList.add('hidden');
    }
    if (el.loginPassword) el.loginPassword.value = '';
    openModal('loginModal');
    if (el.loginUsername) el.loginUsername.focus();
  }

  async function handleLoginSubmit(ev) {
    ev.preventDefault();
    if (!el.loginUsername || !el.loginPassword) return;
    if (el.loginErrorBox) {
      el.loginErrorBox.textContent = '';
      el.loginErrorBox.classList.add('hidden');
    }
    const username = el.loginUsername.value.trim();
    const password = el.loginPassword.value;
    const remember = el.loginRemember ? el.loginRemember.checked : true;
    if (el.loginSubmitBtn) el.loginSubmitBtn.disabled = true;

    try {
      const res = await apiFetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password, remember })
      });
      state.user = res.user || null;
      if (state.user && state.user.preferences) {
        applyUserPreferences(state.user.preferences);
      }
      renderUserAccountButton();
      closeModal('loginModal');
      showToast(`أهلاً بك ${state.user ? (state.user.displayName || state.user.username) : ''}`);
      await refreshAfterAuthChange();
    } catch (err) {
      if (el.loginErrorBox) {
        el.loginErrorBox.textContent = err.message || 'تعذر تسجيل الدخول.';
        el.loginErrorBox.classList.remove('hidden');
      }
    } finally {
      if (el.loginSubmitBtn) el.loginSubmitBtn.disabled = false;
    }
  }

  async function handleUserLogout() {
    try {
      await apiFetch('/api/auth/logout', { method: 'POST' });
    } catch (_e) { /* ignore */ }
    state.user = null;
    renderUserAccountButton();
    closeModal('accountModal');
    showToast('تم تسجيل الخروج بنجاح');
    await refreshAfterAuthChange();
  }

  function renderAccountHero() {
    if (!el.accountHero || !state.user) return;
    el.accountHero.replaceChildren();
    const info = document.createElement('div');
    info.className = 'account-hero-info';

    const av = document.createElement('div');
    av.className = 'account-avatar-lg';
    renderAvatarInto(av, state.user);

    const textWrap = document.createElement('div');
    const nameEl = document.createElement('div');
    nameEl.className = 'account-hero-name';
    nameEl.textContent = state.user.displayName || state.user.username;

    const metaEl = document.createElement('div');
    metaEl.className = 'account-hero-meta';
    const secInfo = Array.isArray(state.user.allowedSectionIds) && state.user.allowedSectionIds.length > 0
      ? ` • ${formatNumber(state.user.allowedSectionIds.length)} قسم مسموح`
      : ' • جميع الأقسام';
    metaEl.textContent = `@${state.user.username} • ${getArabicRoleLabel(state.user.role)}${secInfo}`;

    textWrap.append(nameEl, metaEl);
    info.append(av, textWrap);

    const actions = document.createElement('div');
    actions.style.display = 'flex';
    actions.style.gap = '8px';
    actions.style.flexWrap = 'wrap';

    if (state.user.canAccessAdmin) {
      const adminLink = document.createElement('a');
      adminLink.href = '/admin';
      adminLink.className = 'btn btn-secondary btn-sm';
      adminLink.textContent = 'لوحة الإدارة';
      actions.appendChild(adminLink);
    }

    const logoutBtn = document.createElement('button');
    logoutBtn.type = 'button';
    logoutBtn.className = 'btn btn-danger-ghost btn-sm';
    logoutBtn.textContent = 'تسجيل الخروج';
    logoutBtn.addEventListener('click', handleUserLogout);
    actions.appendChild(logoutBtn);

    el.accountHero.append(info, actions);
  }

  function renderAccountTabs() {
    if (!el.accountTabsBar) return;
    el.accountTabsBar.replaceChildren();
    const tabs = [
      { id: 'profile', label: 'الملف الشخصي والصورة' },
      { id: 'prefs', label: 'إعداداتي' },
      { id: 'security', label: 'تغيير كلمة المرور' },
      { id: 'sessions', label: 'جلساتي وسجل الدخول' }
    ];
    for (const t of tabs) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `account-tab${state.accountTab === t.id ? ' active' : ''}`;
      btn.textContent = t.label;
      btn.setAttribute('role', 'tab');
      btn.setAttribute('aria-selected', String(state.accountTab === t.id));
      btn.addEventListener('click', () => {
        state.accountTab = t.id;
        renderAccountTabs();
        renderAccountTabContent();
      });
      el.accountTabsBar.appendChild(btn);
    }
  }

  function renderProfileTab(container) {
    state.pendingAvatarDataUrl = '';
    const form = document.createElement('form');
    form.className = 'account-form';

    const nameGroup = document.createElement('div');
    nameGroup.className = 'form-group';
    const nameLbl = document.createElement('label');
    nameLbl.textContent = 'الاسم الظاهر';
    const nameInp = document.createElement('input');
    nameInp.className = 'form-input';
    nameInp.type = 'text';
    nameInp.required = true;
    nameInp.maxLength = 80;
    nameInp.value = state.user.displayName || state.user.username;
    nameGroup.append(nameLbl, nameInp);

    const avGroup = document.createElement('div');
    avGroup.className = 'form-group';
    const avLbl = document.createElement('label');
    avLbl.textContent = 'تغيير الصورة الشخصية (JPG / PNG / WEBP — حتى 4 ميجابايت)';
    const avInp = document.createElement('input');
    avInp.className = 'form-input';
    avInp.type = 'file';
    avInp.accept = 'image/*';
    const avStatus = document.createElement('div');
    avStatus.className = 'account-hero-meta';

    const clearLabel = document.createElement('label');
    clearLabel.className = 'form-check-row';
    const clearChk = document.createElement('input');
    clearChk.type = 'checkbox';
    const clearTxt = document.createElement('span');
    clearTxt.textContent = 'إزالة الصورة الشخصية الحالية';
    clearLabel.append(clearChk, clearTxt);

    avInp.addEventListener('change', () => {
      const f = avInp.files && avInp.files[0];
      if (!f) return;
      if (f.size > 4 * 1024 * 1024) {
        showToast('حجم الصورة يجب ألا يتجاوز 4 ميجابايت');
        avInp.value = '';
        return;
      }
      const reader = new FileReader();
      reader.onload = () => {
        state.pendingAvatarDataUrl = String(reader.result || '');
        clearChk.checked = false;
        avStatus.textContent = `تم اختيار الصورة: ${f.name}`;
      };
      reader.readAsDataURL(f);
    });

    avGroup.append(avLbl, avInp, avStatus, clearLabel);

    const saveBtn = document.createElement('button');
    saveBtn.type = 'submit';
    saveBtn.className = 'btn btn-primary';
    saveBtn.textContent = 'حفظ الملف الشخصي';

    form.append(nameGroup, avGroup, saveBtn);
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      saveBtn.disabled = true;
      try {
        const body = {
          displayName: nameInp.value.trim(),
          clearAvatar: clearChk.checked
        };
        if (state.pendingAvatarDataUrl) body.avatarDataUrl = state.pendingAvatarDataUrl;
        const res = await apiFetch('/api/auth/profile', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body)
        });
        if (res.user) state.user = res.user;
        state.pendingAvatarDataUrl = '';
        renderUserAccountButton();
        renderAccountHero();
        showToast('تم حفظ بيانات الملف الشخصي بنجاح');
      } catch (err) {
        showToast(err.message || 'تعذر حفظ الملف الشخصي');
      } finally {
        saveBtn.disabled = false;
      }
    });

    container.appendChild(form);
  }

  function renderPreferencesTab(container) {
    const prefs = (state.user && state.user.preferences) || {};
    const form = document.createElement('form');
    form.className = 'account-form';

    const themeGroup = document.createElement('div');
    themeGroup.className = 'form-group';
    const themeLbl = document.createElement('label');
    themeLbl.textContent = 'المظهر المفضّل';
    const themeSel = document.createElement('select');
    themeSel.className = 'form-input';
    [
      ['dark', 'الوضع الداكن'],
      ['light', 'الوضع الفاتح']
    ].forEach(([val, txt]) => {
      const o = document.createElement('option');
      o.value = val;
      o.textContent = txt;
      if ((prefs.theme || 'dark') === val) o.selected = true;
      themeSel.appendChild(o);
    });
    themeGroup.append(themeLbl, themeSel);

    const sortGroup = document.createElement('div');
    sortGroup.className = 'form-group';
    const sortLbl = document.createElement('label');
    sortLbl.textContent = 'الترتيب الافتراضي للمحتوى';
    const sortSel = document.createElement('select');
    sortSel.className = 'form-input';
    [
      ['default', 'الافتراضي'],
      ['newest', 'الأحدث'],
      ['views', 'الأكثر مشاهدة']
    ].forEach(([val, txt]) => {
      const o = document.createElement('option');
      o.value = val;
      o.textContent = txt;
      if ((prefs.defaultSort || 'default') === val) o.selected = true;
      sortSel.appendChild(o);
    });
    sortGroup.append(sortLbl, sortSel);

    const fontGroup = document.createElement('div');
    fontGroup.className = 'form-group';
    const fontLbl = document.createElement('label');
    fontLbl.textContent = 'حجم خط المقالات الافتراضي';
    const fontSel = document.createElement('select');
    fontSel.className = 'form-input';
    [
      ['0.9', 'صغير'],
      ['1', 'متوسط (افتراضي)'],
      ['1.15', 'كبير'],
      ['1.3', 'كبير جداً']
    ].forEach(([val, txt]) => {
      const o = document.createElement('option');
      o.value = val;
      o.textContent = txt;
      if (Math.abs(Number(prefs.articleFontScale || 1) - Number(val)) < 0.08) o.selected = true;
      fontSel.appendChild(o);
    });
    fontGroup.append(fontLbl, fontSel);

    const autoRow = document.createElement('label');
    autoRow.className = 'form-check-row';
    const autoChk = document.createElement('input');
    autoChk.type = 'checkbox';
    autoChk.checked = prefs.autoplayNext !== false;
    const autoTxt = document.createElement('span');
    autoTxt.textContent = 'التشغيل التلقائي للعنصر التالي في قائمة التشغيل';
    autoRow.append(autoChk, autoTxt);

    const subRow = document.createElement('label');
    subRow.className = 'form-check-row';
    const subChk = document.createElement('input');
    subChk.type = 'checkbox';
    subChk.checked = prefs.subtitlesDefaultOn !== false;
    const subTxt = document.createElement('span');
    subTxt.textContent = 'تفعيل الترجمة تلقائياً عند توفرها';
    subRow.append(subChk, subTxt);

    const saveBtn = document.createElement('button');
    saveBtn.type = 'submit';
    saveBtn.className = 'btn btn-primary';
    saveBtn.textContent = 'حفظ إعداداتي';

    form.append(themeGroup, sortGroup, fontGroup, autoRow, subRow, saveBtn);
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      saveBtn.disabled = true;
      try {
        const res = await apiFetch('/api/auth/preferences', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            theme: themeSel.value,
            defaultSort: sortSel.value,
            articleFontScale: Number(fontSel.value),
            autoplayNext: autoChk.checked,
            subtitlesDefaultOn: subChk.checked
          })
        });
        if (res.preferences && state.user) {
          state.user.preferences = res.preferences;
          applyUserPreferences(res.preferences);
          syncActiveNavHighlights();
          loadCurrentRoute(false);
        }
        showToast('تم حفظ إعدادات حسابك بنجاح');
      } catch (err) {
        showToast(err.message || 'تعذر حفظ الإعدادات');
      } finally {
        saveBtn.disabled = false;
      }
    });

    container.appendChild(form);
  }

  function renderSecurityTab(container) {
    const form = document.createElement('form');
    form.className = 'account-form';

    const curGroup = document.createElement('div');
    curGroup.className = 'form-group';
    const curLbl = document.createElement('label');
    curLbl.textContent = 'كلمة المرور الحالية';
    const curInp = document.createElement('input');
    curInp.className = 'form-input';
    curInp.dir = 'ltr';
    curInp.type = 'password';
    curInp.required = true;
    curInp.autocomplete = 'current-password';
    curGroup.append(curLbl, curInp);

    const newGroup = document.createElement('div');
    newGroup.className = 'form-group';
    const newLbl = document.createElement('label');
    newLbl.textContent = 'كلمة المرور الجديدة (6 أحرف على الأقل)';
    const newInp = document.createElement('input');
    newInp.className = 'form-input';
    newInp.dir = 'ltr';
    newInp.type = 'password';
    newInp.required = true;
    newInp.minLength = 6;
    newInp.autocomplete = 'new-password';
    newGroup.append(newLbl, newInp);

    const confGroup = document.createElement('div');
    confGroup.className = 'form-group';
    const confLbl = document.createElement('label');
    confLbl.textContent = 'تأكيد كلمة المرور الجديدة';
    const confInp = document.createElement('input');
    confInp.className = 'form-input';
    confInp.dir = 'ltr';
    confInp.type = 'password';
    confInp.required = true;
    confInp.minLength = 6;
    confInp.autocomplete = 'new-password';
    confGroup.append(confLbl, confInp);

    const errBox = document.createElement('div');
    errBox.className = 'auth-alert-error hidden';

    const saveBtn = document.createElement('button');
    saveBtn.type = 'submit';
    saveBtn.className = 'btn btn-primary';
    saveBtn.textContent = 'تغيير كلمة المرور';

    form.append(errBox, curGroup, newGroup, confGroup, saveBtn);
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      errBox.classList.add('hidden');
      if (newInp.value.trim() !== confInp.value.trim()) {
        errBox.textContent = 'كلمتا المرور الجديدتان غير متطابقتين.';
        errBox.classList.remove('hidden');
        return;
      }
      saveBtn.disabled = true;
      try {
        const res = await apiFetch('/api/auth/change-password', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            currentPassword: curInp.value,
            newPassword: newInp.value.trim()
          })
        });
        if (res.user) state.user = res.user;
        curInp.value = '';
        newInp.value = '';
        confInp.value = '';
        showToast('تم تغيير كلمة المرور وإنهاء الجلسات السابقة بنجاح');
      } catch (err) {
        errBox.textContent = err.message || 'تعذر تغيير كلمة المرور.';
        errBox.classList.remove('hidden');
      } finally {
        saveBtn.disabled = false;
      }
    });

    container.appendChild(form);
  }

  async function renderSessionsTab(container) {
    const loading = document.createElement('div');
    loading.className = 'account-hero-meta';
    loading.textContent = 'جاري تحميل الجلسات وسجل الدخول...';
    container.appendChild(loading);

    try {
      const [sessRes, logsRes] = await Promise.all([
        apiFetch('/api/auth/sessions'),
        apiFetch('/api/auth/my-logs')
      ]);
      container.replaceChildren();

      const sessHeadRow = document.createElement('div');
      sessHeadRow.style.display = 'flex';
      sessHeadRow.style.alignItems = 'center';
      sessHeadRow.style.justifyContent = 'space-between';
      sessHeadRow.style.gap = '8px';

      const sessTitle = document.createElement('div');
      sessTitle.className = 'account-section-heading';
      const sessions = Array.isArray(sessRes.sessions) ? sessRes.sessions : [];
      sessTitle.textContent = `الأجهزة والجلسات النشطة (${formatNumber(sessions.length)})`;

      const logoutAllBtn = document.createElement('button');
      logoutAllBtn.type = 'button';
      logoutAllBtn.className = 'btn btn-danger-ghost btn-sm';
      logoutAllBtn.textContent = 'خروج من جميع الأجهزة';
      logoutAllBtn.addEventListener('click', async () => {
        try {
          await apiFetch('/api/auth/logout-all', { method: 'POST' });
          state.user = null;
          renderUserAccountButton();
          closeModal('accountModal');
          showToast('تم إنهاء جميع الجلسات بنجاح');
          await refreshAfterAuthChange();
        } catch (err) {
          showToast(err.message || 'تعذر إنهاء الجلسات');
        }
      });

      sessHeadRow.append(sessTitle, logoutAllBtn);
      container.appendChild(sessHeadRow);

      const sessList = document.createElement('div');
      sessList.className = 'account-list';
      if (!sessions.length) {
        const empty = document.createElement('div');
        empty.className = 'account-hero-meta';
        empty.textContent = 'لا توجد جلسات نشطة.';
        sessList.appendChild(empty);
      } else {
        for (const s of sessions) {
          const row = document.createElement('div');
          row.className = 'account-list-row';

          const info = document.createElement('div');
          const t = document.createElement('div');
          t.className = 'account-list-title';
          t.textContent = s.isCurrent ? `جلستك الحالية • ${s.ipAddress || 'LAN'}` : `جهاز آخر • ${s.ipAddress || 'LAN'}`;
          const sub = document.createElement('div');
          sub.className = 'account-list-sub';
          sub.textContent = `${s.sessionId} • ${(s.lastActiveAt || '').replace('T', ' ').slice(0, 19)}`;
          info.append(t, sub);

          const revBtn = document.createElement('button');
          revBtn.type = 'button';
          revBtn.className = 'btn btn-danger-ghost btn-sm';
          revBtn.textContent = s.isCurrent ? 'تسجيل الخروج' : 'إنهاء';
          revBtn.addEventListener('click', async () => {
            try {
              const r = await apiFetch(`/api/auth/sessions/${encodeURIComponent(s.sessionId)}`, { method: 'DELETE' });
              if (r.wasCurrent) {
                state.user = null;
                renderUserAccountButton();
                closeModal('accountModal');
                showToast('تم إنهاء جلستك الحالية');
                await refreshAfterAuthChange();
              } else {
                showToast('تم إنهاء الجلسة بنجاح');
                renderAccountTabContent();
              }
            } catch (err) {
              showToast(err.message || 'تعذر إنهاء الجلسة');
            }
          });

          row.append(info, revBtn);
          sessList.appendChild(row);
        }
      }
      container.appendChild(sessList);

      const logsTitle = document.createElement('div');
      logsTitle.className = 'account-section-heading';
      const logs = Array.isArray(logsRes.logs) ? logsRes.logs : [];
      logsTitle.textContent = `آخر عمليات الدخول والخروج (${formatNumber(logs.length)})`;
      container.appendChild(logsTitle);

      const logsList = document.createElement('div');
      logsList.className = 'account-list';
      if (!logs.length) {
        const empty = document.createElement('div');
        empty.className = 'account-hero-meta';
        empty.textContent = 'لا توجد سجلات دخول بعد.';
        logsList.appendChild(empty);
      } else {
        for (const lg of logs.slice(0, 15)) {
          const row = document.createElement('div');
          row.className = 'account-list-row';
          const info = document.createElement('div');
          const t = document.createElement('div');
          t.className = 'account-list-title';
          t.textContent = lg.details || getArabicAuthEventLabel(lg.event_type);
          const sub = document.createElement('div');
          sub.className = 'account-list-sub';
          sub.textContent = `${lg.created_at || ''} • ${lg.ip_address || ''}`;
          info.append(t, sub);

          const badge = document.createElement('span');
          badge.className = 'account-badge';
          badge.textContent = getArabicAuthEventLabel(lg.event_type);
          row.append(info, badge);
          logsList.appendChild(row);
        }
      }
      container.appendChild(logsList);
    } catch (err) {
      container.replaceChildren();
      const eBox = document.createElement('div');
      eBox.className = 'auth-alert-error';
      eBox.textContent = err.message || 'تعذر تحميل الجلسات.';
      container.appendChild(eBox);
    }
  }

  function renderAccountTabContent() {
    if (!el.accountTabBody || !state.user) return;
    el.accountTabBody.replaceChildren();
    if (state.accountTab === 'profile') renderProfileTab(el.accountTabBody);
    else if (state.accountTab === 'prefs') renderPreferencesTab(el.accountTabBody);
    else if (state.accountTab === 'security') renderSecurityTab(el.accountTabBody);
    else renderSessionsTab(el.accountTabBody);
  }

  function openAccountModal(initialTab = 'profile') {
    if (!state.user) {
      openLoginModal();
      return;
    }
    state.accountTab = initialTab;
    renderAccountHero();
    renderAccountTabs();
    renderAccountTabContent();
    openModal('accountModal');
  }

  // ========================================================================
  // Event Binding
  // ========================================================================
  function handleSearchInput(rawVal, targetSuggestBox = null) {
    syncSearchInputs(rawVal);
    clearTimeout(state.suggestTimer);
    if (String(rawVal || '').trim()) {
      state.suggestTimer = setTimeout(() => {
        requestSearchSuggestions(rawVal, targetSuggestBox || el.globalSearchSuggestions);
      }, 140);
    } else {
      hideSearchSuggestions();
    }
    clearTimeout(state.searchTimer);
    state.searchTimer = setTimeout(() => {
      navigateToSearch(rawVal);
    }, 280);
  }

  async function handleRefreshLibrary() {
    if (!el.refreshLibraryBtn || el.refreshLibraryBtn.disabled) return;
    el.refreshLibraryBtn.disabled = true;
    el.refreshLibraryBtn.classList.add('is-spinning');
    try {
      let rescanMessage = '';
      // If an admin session cookie is active in this browser, trigger a live disk rescan
      const syncEndpoint = (state.route.mode === 'section' && state.route.sectionId)
        ? `/api/admin/sections/${state.route.sectionId}/sync`
        : '/api/admin/server/sync-all';
      try {
        const syncRes = await fetch(syncEndpoint, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { Accept: 'application/json', 'X-Requested-With': 'XMLHttpRequest' }
        });
        if (syncRes.ok) {
          const payload = await syncRes.json().catch(() => ({}));
          const s = payload.summary || {};
          rescanMessage = `تمت إعادة الفحص: ${formatNumber(s.moviesIndexed || 0)} فيلم • ${formatNumber(s.filesIndexed || 0)} ملف`;
        }
      } catch (_ignore) {
        // Non-admin subscriber or offline admin endpoint: continue with fresh library reload
      }

      const sectionsRes = await apiFetch('/api/library/sections').catch(() => null);
      if (sectionsRes && Array.isArray(sectionsRes.sections)) {
        state.sections = sectionsRes.sections;
      }
      invalidateRouteCache();
      await loadSearchFacets();
      await loadCurrentRoute(false, { forceRefresh: true });
      showToast(rescanMessage || 'تم تحديث عرض المكتبة من السيرفر');
    } finally {
      el.refreshLibraryBtn.disabled = false;
      el.refreshLibraryBtn.classList.remove('is-spinning');
    }
  }

  function bindEvents() {
    bindCardGridDelegation();

    el.brandHomeLink.addEventListener('click', (ev) => {
      ev.preventDefault();
      navigateToRoot();
    });

    el.themeToggleBtn.addEventListener('click', toggleTheme);

    if (el.userAccountBtn) {
      el.userAccountBtn.addEventListener('click', () => {
        if (state.user) openAccountModal('profile');
        else openLoginModal();
      });
    }
    if (el.loginForm) {
      el.loginForm.addEventListener('submit', handleLoginSubmit);
    }

    el.mobileMenuBtn.addEventListener('click', () => setDrawerOpen(true));
    el.closeDrawerBtn.addEventListener('click', () => setDrawerOpen(false));
    el.drawerBackdrop.addEventListener('click', () => setDrawerOpen(false));

    el.mobileSearchToggle.addEventListener('click', () => {
      const isHidden = el.mobileSearchBar.classList.contains('hidden');
      setMobileSearchOpen(isHidden);
    });

    el.globalSearchInput.addEventListener('input', (ev) => handleSearchInput(ev.target.value, el.globalSearchSuggestions));
    el.mobileSearchInput.addEventListener('input', (ev) => handleSearchInput(ev.target.value, el.mobileSearchSuggestions));
    el.globalSearchInput.addEventListener('keydown', (ev) => handleSuggestionKeydown(ev, el.globalSearchInput));
    el.mobileSearchInput.addEventListener('keydown', (ev) => handleSuggestionKeydown(ev, el.mobileSearchInput));

    document.addEventListener('click', (ev) => {
      if (!ev.target.closest('.topbar-search') && !ev.target.closest('.mobile-search-inner')) {
        hideSearchSuggestions();
      }
    });

    el.globalSearchClear.addEventListener('click', () => {
      hideSearchSuggestions();
      syncSearchInputs('');
      el.globalSearchInput.focus();
      applySearchFilters({ q: '' });
    });

    el.mobileSearchClear.addEventListener('click', () => {
      hideSearchSuggestions();
      syncSearchInputs('');
      el.mobileSearchInput.focus();
      applySearchFilters({ q: '' });
    });

    // Category, Year, Section & Type Filter Controls
    if (el.filterSectionSelect) {
      el.filterSectionSelect.addEventListener('change', () => {
        const val = el.filterSectionSelect.value;
        applySearchFilters({ sectionId: val ? Number(val) : null });
      });
    }
    if (el.filterCategorySelect) {
      el.filterCategorySelect.addEventListener('change', () => {
        applySearchFilters({ category: el.filterCategorySelect.value });
      });
    }
    if (el.filterYearSelect) {
      el.filterYearSelect.addEventListener('change', () => {
        applySearchFilters({ year: el.filterYearSelect.value });
      });
    }
    if (el.filterTypeSelect) {
      el.filterTypeSelect.addEventListener('change', () => {
        applySearchFilters({ type: el.filterTypeSelect.value });
      });
    }
    if (el.resetSearchFiltersBtn) {
      el.resetSearchFiltersBtn.addEventListener('click', () => navigateToRoot());
    }
    if (el.clearRecentBtn) {
      el.clearRecentBtn.addEventListener('click', () => clearAllRecentWatched());
    }

    if (el.sectionSearchInput) {
      el.sectionSearchInput.addEventListener('input', (ev) => {
        const val = ev.target.value;
        if (el.sectionSearchClear) el.sectionSearchClear.classList.toggle('hidden', !val);
        clearTimeout(state.sectionSearchTimer);
        state.sectionSearchTimer = setTimeout(() => {
          const targetSecId = state.route.mode === 'section'
            ? state.route.sectionId
            : state.activeLeafSectionId;
          if (targetSecId) {
            navigateToSectionSearch(targetSecId, val);
          }
        }, 220);
      });
    }

    if (el.sectionSearchClear) {
      el.sectionSearchClear.addEventListener('click', () => {
        if (el.sectionSearchInput) {
          el.sectionSearchInput.value = '';
          el.sectionSearchInput.focus();
        }
        el.sectionSearchClear.classList.add('hidden');
        const targetSecId = state.route.mode === 'section'
          ? state.route.sectionId
          : state.activeLeafSectionId;
        if (targetSecId) navigateToSection(targetSecId);
      });
    }

    el.backBtn.addEventListener('click', navigateBack);

    if (el.refreshLibraryBtn) {
      el.refreshLibraryBtn.addEventListener('click', handleRefreshLibrary);
    }

    // Top Nav & Sidebar quick nav links
    document.querySelectorAll('[data-nav]').forEach((btn) => {
      btn.addEventListener('click', () => {
        setDrawerOpen(false);
        const nav = btn.getAttribute('data-nav');
        if (nav === 'root') navigateToRoot();
        else if (['exclusive', 'featured', 'favorites', 'recent', 'most_viewed'].includes(nav)) {
          navigateToFilter(nav);
        }
      });
    });

    // Utility Actions (Live TV, Request, Message, Terms)
    document.querySelectorAll('[data-action]').forEach((btn) => {
      btn.addEventListener('click', () => {
        setDrawerOpen(false);
        const action = btn.getAttribute('data-action');
        if (action === 'open-live') openLiveTvModal();
        else if (action === 'open-request') openRequestModal();
        else if (action === 'open-message') openMessageModal();
        else if (action === 'open-terms') openTermsModal();
      });
    });

    // Collapsible Filters / Sort toggle buttons (Home & Mobile)
    [el.homeFiltersToggleBtn, el.filtersToggleBtn].forEach((btn) => {
      if (!btn) return;
      btn.addEventListener('click', () => {
        state.filtersPanelOpen = !state.filtersPanelOpen;
        syncFiltersBarCollapseState();
        if (state.filtersPanelOpen && el.searchFiltersBar) {
          try { el.searchFiltersBar.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); } catch (_e) { /* ignore */ }
        }
      });
    });

    // Sort controls
    document.querySelectorAll('.sort-btn[data-sort]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const nextSort = btn.getAttribute('data-sort') || 'default';
        if (nextSort === state.sort) return;
        state.sort = nextSort;
        syncUserPreference({ defaultSort: nextSort === 'date' ? 'newest' : (['default', 'views'].includes(nextSort) ? nextSort : 'default') });
        syncActiveNavHighlights();
        loadCurrentRoute(false);
      });
    });

    // Modal close buttons & backdrop click
    document.querySelectorAll('[data-close-modal]').forEach((btn) => {
      btn.addEventListener('click', () => closeModal(btn.getAttribute('data-close-modal')));
    });

    document.querySelectorAll('.modal-overlay').forEach((overlay) => {
      overlay.addEventListener('click', (ev) => {
        if (ev.target === overlay) closeModal(overlay.id);
      });
    });

    // Article font controls
    el.fontMinusBtn.addEventListener('click', () => {
      state.articleFontScale = Math.max(0.85, Number((state.articleFontScale - 0.1).toFixed(2)));
      applyArticleFontScale();
    });
    el.fontResetBtn.addEventListener('click', () => {
      state.articleFontScale = 1;
      applyArticleFontScale();
    });
    el.fontPlusBtn.addEventListener('click', () => {
      state.articleFontScale = Math.min(1.5, Number((state.articleFontScale + 0.1).toFixed(2)));
      applyArticleFontScale();
    });

    // Phase 10: Download manager tray controls
    if (el.downloadTrayToggle) {
      el.downloadTrayToggle.addEventListener('click', () => setDownloadTrayCollapsed(!downloadTrayCollapsed));
    }
    if (el.downloadTrayCollapseBtn) {
      el.downloadTrayCollapseBtn.addEventListener('click', () => setDownloadTrayCollapsed(!downloadTrayCollapsed));
    }
    if (el.downloadTrayClearBtn) {
      el.downloadTrayClearBtn.addEventListener('click', clearCompletedDownloads);
    }

    // Keyboard shortcuts: "/" focuses search, Escape closes modals/drawer
    document.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape') {
        const pseudoFs = document.querySelector('.alkamel-player.is-pseudo-fullscreen');
        if (pseudoFs) {
          pseudoFs.classList.remove('is-pseudo-fullscreen');
          document.documentElement.classList.remove('has-pseudo-fullscreen');
          return;
        }
        closeAllModals();
        setDrawerOpen(false);
        return;
      }
      if (
        ev.key === '/' &&
        document.activeElement &&
        !['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName)
      ) {
        ev.preventDefault();
        if (window.innerWidth >= 768) {
          el.globalSearchInput.focus();
        } else {
          setMobileSearchOpen(true);
        }
      }
    });

    function handleHistoryNavigation(ev) {
      if (navHistory.suppressNextPop) {
        navHistory.suppressNextPop = false;
        navHistory.depth = Math.max(0, navHistory.depth - 1);
        navHistory.lastHandledHash = window.location.hash || '#/';
        return;
      }

      const curHash = window.location.hash || '#/';
      const st = (ev && ev.state && ev.state.alkamel) ? ev.state : (history.state && history.state.alkamel ? history.state : null);

      // 1) Exit pseudo-fullscreen first if active
      const pseudoFs = document.querySelector('.alkamel-player.is-pseudo-fullscreen');
      if (pseudoFs) {
        pseudoFs.classList.remove('is-pseudo-fullscreen');
        document.documentElement.classList.remove('has-pseudo-fullscreen');
      }

      // 2) Close open overlay/modal/player/drawer first without reloading underlying content
      if (navHistory.overlayStack.length > 0) {
        const expectedOverlayId = st && st.kind === 'overlay' ? st.overlayId : null;
        while (navHistory.overlayStack.length > 0) {
          const top = navHistory.overlayStack[navHistory.overlayStack.length - 1];
          if (expectedOverlayId && top.id === expectedOverlayId) break;
          navHistory.overlayStack.pop();
          try { top.closeFn(true); } catch (_e) {}
        }
        navHistory.depth = st && typeof st.depth === 'number' ? Math.max(0, st.depth) : Math.max(0, navHistory.depth - 1);
        navHistory.lastHandledHash = curHash;

        const targetRouteAfterOverlay = (st && st.route) ? st.route : parseRouteFromHash(curHash);
        const curRouteHash = buildHashFromRoute(state.route);
        const nextRouteHash = buildHashFromRoute(targetRouteAfterOverlay);
        if (curRouteHash === nextRouteHash) {
          const savedY = st && typeof st.scrollY === 'number' ? st.scrollY : navHistory.scrollByHash.get(nextRouteHash);
          if (savedY !== undefined) restoreScrollPosition(savedY);
          return;
        }
      }

      // 3) Step back to previous route (Season -> Series -> Section -> Home) & restore scroll position
      const nextRoute = (st && st.route) ? st.route : parseRouteFromHash(curHash);
      const nextHash = buildHashFromRoute(nextRoute);
      const savedScrollY = (st && typeof st.scrollY === 'number')
        ? st.scrollY
        : (navHistory.scrollByHash.get(nextHash) || 0);

      navHistory.depth = st && typeof st.depth === 'number' ? Math.max(0, st.depth) : Math.max(0, navHistory.depth - 1);
      navHistory.lastHandledHash = curHash;
      state.route = nextRoute;
      syncSearchInputs(state.route.q || '');
      loadCurrentRoute(false, { restoreScrollY: savedScrollY });
    }

    window.addEventListener('popstate', handleHistoryNavigation);
    window.addEventListener('hashchange', () => {
      const curHash = window.location.hash || '#/';
      if (curHash === navHistory.lastHandledHash) return;
      handleHistoryNavigation(null);
    });
  }

  // ========================================================================
  // Phase 14: LAN Network Disconnect & Automatic Reconnection Monitor
  // ========================================================================
  function initNetworkRecoveryMonitor() {
    let banner = null;
    let probeTimer = null;
    let isDisconnected = false;

    function ensureBanner() {
      if (banner) return banner;
      banner = document.createElement('div');
      banner.id = 'alkamelNetBanner';
      banner.setAttribute('role', 'status');
      banner.setAttribute('aria-live', 'polite');
      banner.style.cssText =
        'position:fixed;bottom:16px;right:16px;z-index:9999;padding:10px 16px;border-radius:12px;' +
        'font-size:13px;font-weight:700;display:none;align-items:center;gap:10px;box-shadow:0 10px 30px rgba(0,0,0,0.45);';
      document.body.appendChild(banner);
      return banner;
    }

    function showBanner(msg, isOk) {
      const b = ensureBanner();
      b.textContent = msg;
      b.style.background = isOk ? '#065f46' : '#7f1d1d';
      b.style.color = '#ffffff';
      b.style.border = isOk ? '1px solid #34d399' : '1px solid #f87171';
      b.style.display = 'flex';
    }

    async function probeServerHealth() {
      try {
        const res = await fetch('/api/health', { cache: 'no-store' });
        if (res.ok && isDisconnected) {
          isDisconnected = false;
          if (probeTimer) {
            clearInterval(probeTimer);
            probeTimer = null;
          }
          showBanner('تمت استعادة الاتصال بسيرفر استراحة الكامل بنجاح ✓', true);
          loadCurrentRoute(false).catch(() => {});
          setTimeout(() => {
            if (banner && !isDisconnected) banner.style.display = 'none';
          }, 3500);
        }
      } catch (_e) {
        // Still offline — continue probing
      }
    }

    function handleOffline() {
      isDisconnected = true;
      showBanner('انقطع الاتصال بالشبكة المحلية — جاري انتظار عودة السيرفر...', false);
      if (!probeTimer) {
        probeTimer = setInterval(probeServerHealth, 4000);
      }
    }

    window.addEventListener('offline', handleOffline);
    window.addEventListener('online', () => {
      probeServerHealth();
    });
  }

  // ========================================================================
  // Bootstrap Application
  // ========================================================================
  async function bootstrap() {
    bindEvents();
    initNetworkRecoveryMonitor();
    initProgressivePagination();

    // Load live server config, auth state, root sections, favorites, facets, and playback progress in parallel
    state.progressMap = readLocalProgressMap();
    const [cfgResult, authResult, sectionsResult, progressResult, favResult, facetsResult] = await Promise.allSettled([
      apiFetch('/api/public/config'),
      loadAuthState(false),
      apiFetch('/api/library/sections'),
      apiFetch('/api/playback/progress'),
      apiFetch('/api/favorites'),
      apiFetch('/api/search/facets')
    ]);

    if (progressResult.status === 'fulfilled' && progressResult.value && progressResult.value.progressMap) {
      state.progressMap = { ...state.progressMap, ...progressResult.value.progressMap };
    }
    if (favResult.status === 'fulfilled' && Array.isArray(favResult.value?.favoriteIds)) {
      state.favoriteIds = new Set(favResult.value.favoriteIds.map((id) => Number(id)));
      updateFavoritesBadgeUi();
    }
    if (facetsResult.status === 'fulfilled' && facetsResult.value && !facetsResult.value.error) {
      state.facets = {
        sections: Array.isArray(facetsResult.value.sections) ? facetsResult.value.sections : [],
        categories: Array.isArray(facetsResult.value.categories) ? facetsResult.value.categories : [],
        years: Array.isArray(facetsResult.value.years) ? facetsResult.value.years : []
      };
    }

    if (cfgResult.status === 'fulfilled' && cfgResult.value) {
      const cfg = cfgResult.value;
      state.config = { ...state.config, ...cfg };

      const siteName = cfg.siteName || 'استراحة الكامل';
      const subtitle = cfg.siteSubtitle || 'المكتبة المحلية';
      const serverUrl = cfg.configuredUrl || cfg.primaryLanUrl || 'http://10.10.10.10:3000';

      document.title = siteName;
      el.brandTitle.textContent = siteName;
      el.brandSubtitle.textContent = subtitle;
      el.footerSiteName.textContent = siteName;
      el.drawerBrandTitle.textContent = siteName;
      el.drawerServerUrl.textContent = serverUrl;
      el.sidebarServerUrl.textContent = serverUrl;

      const showLive = cfg.showLiveButton !== false;
      [el.topLiveNavBtn, el.topLiveActionBtn, el.sidebarLiveBtn, el.drawerLiveBtn].forEach((btn) => {
        if (btn) btn.classList.toggle('hidden', !showLive);
      });
      if (el.topLiveBadge) {
        el.topLiveBadge.classList.toggle('hidden', !(showLive && Number(cfg.liveChannelsCount || 0) > 0));
      }

      if (Array.isArray(cfg.news) && cfg.news.length > 0 && cfg.news[0].title) {
        el.newsBarText.textContent = cfg.news[0].body
          ? `${cfg.news[0].title} — ${cfg.news[0].body}`
          : cfg.news[0].title;
        el.newsBar.classList.remove('hidden');
      }

      initTheme(cfg.defaultTheme);
    } else {
      initTheme('dark');
    }

    // Apply logged-in user's saved preferences on top of server defaults
    if (authResult.status === 'fulfilled' && state.user && state.user.preferences) {
      applyUserPreferences(state.user.preferences);
    }

    if (sectionsResult.status === 'fulfilled' && Array.isArray(sectionsResult.value?.sections)) {
      state.sections = sectionsResult.value.sections;
    }

    renderDynamicSections();

    state.route = parseRouteFromHash();
    syncSearchInputs(state.route.q || '');
    renderSearchFilterOptions();
    updateUrlHash(false);
    await loadCurrentRoute(false);
  }

  document.addEventListener('DOMContentLoaded', bootstrap);
})();
