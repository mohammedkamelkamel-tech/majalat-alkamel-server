(() => {
  'use strict';

  const DEFAULT_SHELVES = [
    {
      key: 'turkish',
      title: 'الأحدث قسم المسلسلات التركية',
      matchKeywords: ['تركي', 'تركية', 'turkish'],
      icon: '🎬',
      previewCards: [
        { title: 'نصف الأم', year: '2026', views: 124 },
        { title: 'المدينة البعيدة', year: '2026', views: 198 },
        { title: 'محمد الفاتح سلطان', year: '2026', views: 265 },
        { title: 'عاصفة الشرق', year: '2026', views: 94 }
      ]
    },
    {
      key: 'arabic',
      title: 'الأحدث المسلسلات العربية',
      matchKeywords: ['عربي', 'عربية', 'رمضان', 'مسلسلات', 'arabic'],
      icon: '📺',
      previewCards: [
        { title: 'سكرة الحب', year: '2026', views: 176 },
        { title: 'بيت بابا', year: '2026', views: 212 },
        { title: 'حب أسود', year: '2026', views: 151 },
        { title: 'دروب الأمل', year: '2026', views: 88 }
      ]
    },
    {
      key: 'movies',
      title: 'الأحدث (قسم الأفلام)',
      matchKeywords: ['أفلام', 'افلام', 'فيلم', 'movie', 'cinema'],
      icon: '🎞️',
      previewCards: [
        { title: 'Permafrost', year: '2026', views: 310 },
        { title: 'After the Silence', year: '2026', views: 224 },
        { title: 'فيلم حدوتة', year: '2026', views: 185 },
        { title: 'ليلة العبور', year: '2026', views: 132 }
      ]
    },
    {
      key: 'foreign',
      title: 'الأحدث المسلسلات الأجنبية',
      matchKeywords: ['أجنبي', 'اجنبي', 'أجنبية', 'اجنبية', 'foreign', 'series'],
      icon: '🌍',
      previewCards: [
        { title: 'Final Table', year: '2026', views: 162 },
        { title: 'Gift', year: '2026', views: 141 },
        { title: 'Oh! My Guard', year: '2026', views: 193 },
        { title: 'Night Watch', year: '2026', views: 118 }
      ]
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
    browseCtx: { sectionId: null, itemId: null, filter: '', title: '', page: 1, hasMore: false, items: [] },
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
    deferredInstallPrompt: null
  };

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
    const imgs = root.querySelectorAll('img.sg-card-img');
    for (let i = 0; i < imgs.length; i += 1) {
      imgs[i].onerror = function onImgErr() {
        this.onerror = null;
        this.src = FALLBACK_POSTER_SVG;
      };
    }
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

  function showView(viewId) {
    ['sgHomeView', 'sgBrowseView', 'sgSearchView'].forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.classList.toggle('sg-hidden', id !== viewId);
    });
    window.scrollTo({ top: 0, behavior: 'auto' });
  }

  function matchSectionForShelf(shelf, sections, usedIds) {
    const candidates = sections.filter((s) => !usedIds.has(s.id));
    for (const kw of shelf.matchKeywords) {
      const found = candidates.find((s) => getSectionTitle(s).toLowerCase().includes(kw.toLowerCase()));
      if (found) return found;
    }
    return null;
  }

  function renderPosterCard(item, fallbackIcon) {
    const imgSrc = item.posterUrl || item.mobileImageUrl || item.imageUrl || item.thumbUrl || '';
    const title = item.title || item.name || 'محتوى';
    const year = item.releaseYear || item.year || (item.createdAt ? String(item.createdAt).slice(0, 4) : '2026');
    const viewsText = formatViews(item.totalViews ?? item.views ?? 0);
    const isPreview = Boolean(item._previewOnly);
    const kind = item.kind === 'section' ? 'section' : (item.type || 'item');
    return `
      <button type="button" class="sg-card" data-item-id="${esc(item.id || '')}" data-section-id="${esc(item.sectionId || '')}" data-item-kind="${esc(kind)}" data-preview-only="${isPreview ? '1' : '0'}" data-title="${esc(title)}">
        ${imgSrc
          ? `<img src="${esc(imgSrc)}" alt="${esc(title)}" class="sg-card-img" loading="lazy" decoding="async" />`
          : `<div class="sg-card-art">${esc(fallbackIcon || (kind === 'section' || kind === 'folder' ? '📁' : '🎬'))}</div>`
        }
        <div class="sg-card-shade"></div>
        ${item.isNew !== false ? '<span class="sg-badge-new">NEW</span>' : ''}
        <div class="sg-card-info">
          <div class="sg-card-title">${esc(title)}</div>
          <div class="sg-card-meta">
            <span>👁 ${esc(viewsText)}</span>
            <span>${esc(year)}</span>
          </div>
        </div>
      </button>
    `;
  }

  function renderMostViewed(rawList) {
    const wrap = document.getElementById('sgMostViewedWrap');
    const grid = document.getElementById('sgMostViewedGrid');
    if (!wrap || !grid) return;
    // Strictly max 4 cards: sections or series folders only (zero individual movies/episodes)
    const filtered = (Array.isArray(rawList) ? rawList : [])
      .filter((c) => c && (c.kind === 'section' || c.type === 'folder'))
      .slice(0, 4);

    if (!filtered.length) {
      wrap.classList.add('sg-hidden');
      clearContainerMedia(grid);
      return;
    }
    clearContainerMedia(grid);
    grid.innerHTML = filtered.map((c) => renderPosterCard(c, c.kind === 'section' ? '📂' : '📺')).join('');
    bindFallbackImages(grid);
    wrap.classList.remove('sg-hidden');
  }

  async function buildHomeShelves() {
    const container = document.getElementById('sgShelvesContainer');
    if (!container) return;

    const sections = state.sections || [];
    const usedIds = new Set();
    const shelvesPlan = [];

    for (const def of DEFAULT_SHELVES) {
      const matched = matchSectionForShelf(def, sections, usedIds);
      if (matched) usedIds.add(matched.id);
      const secTitle = matched ? getSectionTitle(matched) : '';
      shelvesPlan.push({
        title: secTitle ? `الأحدث ${secTitle}` : def.title,
        section: matched,
        icon: def.icon,
        previewCards: def.previewCards
      });
    }

    const remaining = sections.filter((s) => !usedIds.has(s.id)).slice(0, 8);
    for (const sec of remaining) {
      shelvesPlan.push({
        title: `الأحدث ${getSectionTitle(sec)}`,
        section: sec,
        icon: '📂',
        previewCards: []
      });
    }

    const resolved = await Promise.all(shelvesPlan.map(async (shelf) => {
      if (!shelf.section) {
        return {
          ...shelf,
          cards: shelf.previewCards.map((c, idx) => ({
            ...c,
            id: `preview_${shelf.title}_${idx}`,
            _previewOnly: true
          }))
        };
      }
      try {
        const res = await apiGet(`/api/library/browse?sectionId=${encodeURIComponent(shelf.section.id)}&sort=newest&page=1&limit=10`, { useCache: true });
        const items = Array.isArray(res.items) ? res.items : [];
        if (items.length > 0) {
          return { ...shelf, cards: items };
        }
      } catch (_e) {}
      if (shelf.previewCards.length) {
        return {
          ...shelf,
          cards: shelf.previewCards.map((c, idx) => ({
            ...c,
            id: `preview_${shelf.section.id}_${idx}`,
            sectionId: shelf.section.id,
            _previewOnly: true
          }))
        };
      }
      return { ...shelf, cards: [] };
    }));

    const nonEmpty = resolved.filter((s) => s.cards.length > 0);
    clearContainerMedia(container);
    container.innerHTML = nonEmpty.map((shelf, idx) => {
      const secTitle = shelf.section ? getSectionTitle(shelf.section) : shelf.title;
      return `
        <section class="sg-shelf" data-shelf-idx="${idx}">
          <div class="sg-shelf-head">
            <h2 class="sg-shelf-title">${esc(shelf.title)}</h2>
            <button type="button" class="sg-shelf-more" data-open-section="${esc(shelf.section ? shelf.section.id : '')}" data-open-title="${esc(secTitle)}" aria-label="عرض المزيد في ${esc(shelf.title)}">‹</button>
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
    const sections = state.sections || [];
    const used = new Set();
    const targets = [
      matchSectionForShelf(DEFAULT_SHELVES[0], sections, used),
      matchSectionForShelf(DEFAULT_SHELVES[1], sections, used),
      matchSectionForShelf(DEFAULT_SHELVES[2], sections, used)
    ];
    targets.forEach((s) => { if (s) used.add(s.id); });
    const fallbackPool = sections.filter((s) => !used.has(s.id));
    for (let i = 0; i < 3; i += 1) {
      if (!targets[i] && fallbackPool.length) targets[i] = fallbackPool.shift();
      state.shortcuts[i] = targets[i] || null;
      const lbl = document.getElementById(`sgNavShortLabel${i}`);
      if (lbl && targets[i]) {
        lbl.textContent = getSectionTitle(targets[i]);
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

  function setDrawerOpen(open) {
    const drawer = document.getElementById('sgDrawer');
    const backdrop = document.getElementById('sgDrawerBackdrop');
    if (!drawer || !backdrop) return;
    drawer.classList.toggle('is-open', open);
    drawer.setAttribute('aria-hidden', open ? 'false' : 'true');
    backdrop.classList.toggle('sg-hidden', !open);
  }

  async function openSectionOrFolder({ sectionId = null, itemId = null, filter = '', title = '', page = 1, append = false }) {
    if (state.browseAbort) {
      try { state.browseAbort.abort(); } catch (_e) {}
    }
    state.browseAbort = new AbortController();
    const grid = document.getElementById('sgBrowseGrid');

    if (!append) {
      state.browseCtx = { sectionId, itemId, filter, title, page: 1, hasMore: false, items: [] };
      document.getElementById('sgBrowseTitle').textContent = title || 'تصفح القسم';
      document.getElementById('sgBrowseCount').textContent = '';
      clearContainerMedia(grid);
      grid.innerHTML = '<div class="sg-empty-state">جاري التحميل...</div>';
      showView('sgBrowseView');
      if (sectionId && !itemId && !filter) {
        apiMutate(`/api/library/section/${encodeURIComponent(sectionId)}/view`, 'POST', {}).catch(() => {});
      }
    }

    try {
      let qs = `page=${page}&limit=24`;
      if (filter) qs += `&filter=${encodeURIComponent(filter)}`;
      else if (itemId) qs += `&itemId=${encodeURIComponent(itemId)}`;
      else if (sectionId) qs += `&sectionId=${encodeURIComponent(sectionId)}`;

      const res = await apiGet(`/api/library/browse?${qs}`, {
        signal: state.browseAbort.signal,
        useCache: !filter && page === 1
      });
      const list = Array.isArray(res.items) ? res.items : [];
      state.browseCtx.page = page;
      state.browseCtx.hasMore = Boolean(res.pagination && res.pagination.hasMore);
      state.browseCtx.items = append ? state.browseCtx.items.concat(list) : list;

      const total = Number(res.pagination?.total ?? state.browseCtx.items.length);
      document.getElementById('sgBrowseCount').textContent = `(${total})`;

      clearContainerMedia(grid);
      if (state.browseCtx.items.length === 0) {
        grid.innerHTML = '<div class="sg-empty-state">لا توجد عناصر متاحة هنا حالياً.</div>';
      } else {
        grid.innerHTML = state.browseCtx.items.map((it) => renderPosterCard(it, it.type === 'folder' || it.kind === 'section' ? '📁' : '🎬')).join('');
        bindFallbackImages(grid);
      }
      document.getElementById('sgBrowseMoreWrap').classList.toggle('sg-hidden', !state.browseCtx.hasMore);
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      clearContainerMedia(grid);
      grid.innerHTML = '<div class="sg-empty-state">تعذر تحميل محتوى هذا القسم حالياً.</div>';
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
      const fsBtn = document.getElementById('sgFsBtn');
      const videos = Array.isArray(item.movieAssets?.videos) ? item.movieAssets.videos : [];
      const subtitles = Array.isArray(item.movieAssets?.subtitles) ? item.movieAssets.subtitles : [];
      const streamUrl = (videos[0] && videos[0].streamUrl) || item.streamUrl || item.mediaUrl || '';
      const downloadUrl = (videos[0] && (videos[0].downloadUrl || videos[0].streamUrl)) || item.downloadUrl || '';

      if (dlBtn) {
        dlBtn.href = downloadUrl || '#';
        dlBtn.classList.toggle('sg-hidden', !downloadUrl || item.downloadAllowed === false);
      }

      const isVideo = item.type === 'video' || item.type === 'movie' || videos.length > 0 || /\.(mp4|mkv|webm|m3u8)$/i.test(streamUrl);
      if (fsBtn) fsBtn.classList.toggle('sg-hidden', !isVideo);

      if (isVideo && streamUrl) {
        const tracksHtml = subtitles.map((sub, i) => (
          `<track kind="subtitles" srclang="ar" label="${esc(sub.label || `ترجمة ${i + 1}`)}" src="${esc(sub.vttUrl)}" ${i === 0 ? 'default' : ''} />`
        )).join('');
        stage.innerHTML = `<video id="sgActiveVideo" controls playsinline preload="metadata" src="${esc(streamUrl)}">${tracksHtml}</video>`;

        const vid = document.getElementById('sgActiveVideo');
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
        stage.innerHTML = `<div style="padding:18px;"><audio id="sgActiveAudio" controls src="${esc(streamUrl)}" style="width:100%;"></audio></div>`;
      } else if (item.type === 'image') {
        stage.innerHTML = `<img src="${esc(item.fullImageUrl || streamUrl || item.posterUrl || '')}" alt="${esc(item.title || '')}" decoding="async" />`;
      } else if (item.type === 'article') {
        const art = await apiGet(`/api/library/article/${encodeURIComponent(item.id)}`).catch(() => ({}));
        stage.innerHTML = `<div class="sg-article-box">${esc(art.body || item.articleBody || item.description || '')}</div>`;
      } else {
        stage.innerHTML = `<div class="sg-article-box">${esc(item.description || 'يمكنك تحميل هذا الملف مباشرة عبر زر التحميل أدناه.')}</div>`;
      }

      document.getElementById('sgPrevEpBtn').disabled = state.currentIndex <= 0;
      document.getElementById('sgNextEpBtn').disabled = state.currentIndex < 0 || state.currentIndex >= state.currentPlaylist.length - 1;

      const isFav = state.favorites.has(String(item.id)) || Boolean(item.isFavorite);
      if (isFav) state.favorites.add(String(item.id));
      document.getElementById('sgFavBtn').textContent = isFav ? '♥ في المفضلة' : '♡ إضافة للمفضلة';

      const epList = document.getElementById('sgEpisodeList');
      if (state.currentPlaylist.length > 1) {
        epList.innerHTML = state.currentPlaylist.map((ep) => (
          `<button type="button" class="sg-ep-btn ${String(ep.id) === String(item.id) ? 'is-current' : ''}" data-play-ep="${esc(ep.id)}">${esc(ep.title || ep.name || 'عنصر')}</button>`
        )).join('');
      } else {
        epList.innerHTML = '';
      }

      document.getElementById('sgPlayerModal').classList.remove('sg-hidden');
      apiMutate(`/api/library/item/${encodeURIComponent(item.id)}/view`, 'POST', {}).catch(() => {});
    } catch (_e) {
      showToast('تعذر فتح هذا العنصر حالياً.');
    }
  }

  function closePlayerModal() {
    exitAllFullscreen();
    if (state.playerCleanup) {
      state.playerCleanup();
      state.playerCleanup = null;
    }
    const stage = document.getElementById('sgPlayerStage');
    clearContainerMedia(stage);
    document.getElementById('sgEpisodeList').textContent = '';
    document.getElementById('sgPlayerModal').classList.add('sg-hidden');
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
    modal.classList.remove('sg-hidden');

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

  function closeLiveModal() {
    exitAllFullscreen();
    const wrap = document.getElementById('sgLivePlayerWrap');
    const vid = wrap.querySelector('video');
    if (vid) {
      try { vid.pause(); vid.removeAttribute('src'); vid.load(); } catch (_e) {}
    }
    clearContainerMedia(wrap);
    document.getElementById('sgLivePlayerShell').classList.add('sg-hidden');
    document.getElementById('sgLiveFsBtn').classList.add('sg-hidden');
    document.getElementById('sgLiveModal').classList.add('sg-hidden');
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
    document.getElementById('sgNotifModal').classList.remove('sg-hidden');
  }

  async function runSearch(query) {
    const q = String(query || '').trim();
    const resEl = document.getElementById('sgSearchResults');
    clearContainerMedia(resEl);
    if (!q) {
      resEl.innerHTML = '<div class="sg-empty-state">اكتب اسم الفيلم أو المسلسل للبحث في استراحة الكامل.</div>';
      return;
    }
    resEl.innerHTML = '<div class="sg-empty-state">جاري البحث...</div>';
    try {
      const res = await apiGet(`/api/library/browse?q=${encodeURIComponent(q)}&page=1&limit=30`);
      const items = Array.isArray(res.items) ? res.items : [];
      clearContainerMedia(resEl);
      if (!items.length) {
        resEl.innerHTML = `<div class="sg-empty-state">لم يتم العثور على نتائج مطابقة لـ «${esc(q)}».</div>`;
        return;
      }
      resEl.innerHTML = items.map((it) => renderPosterCard(it, it.type === 'folder' ? '📁' : '🎬')).join('');
      bindFallbackImages(resEl);
    } catch (_e) {
      resEl.innerHTML = '<div class="sg-empty-state">تعذر تنفيذ البحث حالياً.</div>';
    }
  }

  function openAppModal() {
    if (state.deferredInstallPrompt) {
      state.deferredInstallPrompt.prompt();
      state.deferredInstallPrompt = null;
      return;
    }
    document.getElementById('sgAppModal').classList.remove('sg-hidden');
  }

  function bindEvents() {
    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      state.deferredInstallPrompt = e;
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') exitAllFullscreen();
    });

    document.getElementById('sgBrandLink').addEventListener('click', (e) => {
      e.preventDefault();
      state.historyStack = [];
      setActiveNav('home');
      showView('sgHomeView');
    });

    document.getElementById('sgMenuBtn').addEventListener('click', () => setDrawerOpen(true));
    document.getElementById('sgDrawerCloseBtn').addEventListener('click', () => setDrawerOpen(false));
    document.getElementById('sgDrawerBackdrop').addEventListener('click', () => setDrawerOpen(false));

    document.getElementById('sgTopLiveBtn').addEventListener('click', openLiveModal);
    document.getElementById('sgQuickLiveBtn').addEventListener('click', openLiveModal);
    document.getElementById('sgLiveCloseBtn').addEventListener('click', closeLiveModal);

    document.getElementById('sgNotifBtn').addEventListener('click', async () => {
      await loadNotifications();
      openNotifModal();
    });
    document.getElementById('sgNotifCloseBtn').addEventListener('click', () => document.getElementById('sgNotifModal').classList.add('sg-hidden'));
    document.getElementById('sgNotifReadAllBtn').addEventListener('click', async () => {
      await apiMutate('/api/notifications/read-all', 'POST', {}).catch(() => {});
      updateNotifBadge(0);
      showToast('تم تحديد جميع الإشعارات كمقروءة');
    });

    document.getElementById('sgMostViewedAllBtn').addEventListener('click', () => {
      state.historyStack = [];
      openSectionOrFolder({ filter: 'most_viewed', title: 'الأكثر مشاهدة' });
    });

    ['sgQuickAppBtn', 'sgHeroAppBtn', 'sgWideAppBtn'].forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.addEventListener('click', openAppModal);
    });
    document.getElementById('sgAppCloseBtn').addEventListener('click', () => document.getElementById('sgAppModal').classList.add('sg-hidden'));
    document.getElementById('sgAppOkBtn').addEventListener('click', () => document.getElementById('sgAppModal').classList.add('sg-hidden'));

    document.getElementById('sgDrawerNav').addEventListener('click', (e) => {
      const btn = e.target.closest('button');
      if (!btn) return;
      setDrawerOpen(false);
      if (btn.dataset.drawerAction === 'home') {
        setActiveNav('home');
        showView('sgHomeView');
      } else if (btn.dataset.drawerAction === 'live') {
        openLiveModal();
      } else if (btn.dataset.drawerAction === 'favorites') {
        state.historyStack = [];
        openSectionOrFolder({ filter: 'favorites', title: 'المفضلة' });
      } else if (btn.dataset.drawerAction === 'most_viewed') {
        state.historyStack = [];
        openSectionOrFolder({ filter: 'most_viewed', title: 'الأكثر مشاهدة' });
      } else if (btn.dataset.drawerAction === 'search') {
        setActiveNav('search');
        showView('sgSearchView');
        document.getElementById('sgSearchInput').focus();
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
        state.historyStack = [];
        showView('sgHomeView');
      } else if (key === 'search') {
        showView('sgSearchView');
        document.getElementById('sgSearchInput').focus();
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

    document.getElementById('sgBackBtn').addEventListener('click', () => {
      const prev = state.historyStack.pop();
      if (prev && (prev.sectionId || prev.itemId || prev.filter)) {
        openSectionOrFolder({ sectionId: prev.sectionId, itemId: prev.itemId, filter: prev.filter, title: prev.title });
      } else {
        setActiveNav('home');
        showView('sgHomeView');
      }
    });

    document.getElementById('sgSearchBackBtn').addEventListener('click', () => {
      setActiveNav('home');
      showView('sgHomeView');
    });

    document.getElementById('sgBrowseMoreBtn').addEventListener('click', () => {
      if (!state.browseCtx.hasMore) return;
      openSectionOrFolder({
        sectionId: state.browseCtx.sectionId,
        itemId: state.browseCtx.itemId,
        filter: state.browseCtx.filter,
        title: state.browseCtx.title,
        page: state.browseCtx.page + 1,
        append: true
      });
    });

    document.getElementById('sgSearchForm').addEventListener('submit', (e) => {
      e.preventDefault();
      runSearch(document.getElementById('sgSearchInput').value);
    });

    document.getElementById('sgMain').addEventListener('click', (e) => {
      const moreBtn = e.target.closest('.sg-shelf-more');
      if (moreBtn) {
        const secId = moreBtn.dataset.openSection;
        const secTitle = moreBtn.dataset.openTitle;
        if (secId) {
          state.historyStack = [];
          openSectionOrFolder({ sectionId: secId, title: secTitle });
        } else {
          showToast('يمكنك ربط هذا الصف بإضافة القسم من لوحة الإدارة.');
        }
        return;
      }

      const card = e.target.closest('.sg-card');
      if (!card) return;
      if (card.dataset.previewOnly === '1') {
        const secId = card.dataset.sectionId;
        if (secId) {
          openSectionOrFolder({ sectionId: secId, title: card.dataset.title || 'القسم' });
        } else {
          showToast('بطاقة معاينة جاهزة — سيتم ربطها تلقائياً عند إضافة القسم أو استعادة النسخة.');
        }
        return;
      }
      const itemId = card.dataset.itemId;
      const kind = card.dataset.itemKind;
      if (kind === 'section') {
        state.historyStack = [];
        openSectionOrFolder({ sectionId: itemId, title: card.dataset.title || 'القسم' });
      } else if (kind === 'folder') {
        state.historyStack.push({ ...state.browseCtx });
        openSectionOrFolder({ itemId, title: card.dataset.title || 'المجلد' });
      } else if (itemId) {
        openItemPlayer(itemId, state.browseCtx.items);
      }
    });

    document.getElementById('sgPlayerCloseBtn').addEventListener('click', closePlayerModal);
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
        document.getElementById('sgFavBtn').textContent = nowFav ? '♥ في المفضلة' : '♡ إضافة للمفضلة';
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
      const [cfg, secRes, rootBrowse, favRes, progRes] = await Promise.all([
        apiGet('/api/public/config').catch(() => ({})),
        apiGet('/api/library/sections').catch(() => ({ sections: [] })),
        apiGet('/api/library/browse?page=1&limit=12', { useCache: true }).catch(() => ({})),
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

      renderMostViewed(rootBrowse.mostViewed);
    } catch (_e) {
      state.sections = [];
    }

    updateBottomShortcuts();
    renderDrawerSections();
    await buildHomeShelves();
    loadNotifications();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
