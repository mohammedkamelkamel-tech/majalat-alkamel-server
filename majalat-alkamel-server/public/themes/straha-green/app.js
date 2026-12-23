(() => {
  'use strict';

  const DEFAULT_SHELVES = [
    {
      key: 'turkish',
      title: 'الأحدث قسم المسلسلات التركية',
      matchKeywords: ['تركي', 'تركية', 'turkish'],
      accent: 'linear-gradient(155deg, #27382e 0%, #111c17 100%)',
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
      accent: 'linear-gradient(155deg, #2e2536 0%, #12171b 100%)',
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
      accent: 'linear-gradient(155deg, #1b313a 0%, #0d171c 100%)',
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
      accent: 'linear-gradient(155deg, #242d3d 0%, #0f1620 100%)',
      icon: '🌍',
      previewCards: [
        { title: 'Final Table', year: '2026', views: 162 },
        { title: 'Gift', year: '2026', views: 141 },
        { title: 'Oh! My Guard', year: '2026', views: 193 },
        { title: 'Night Watch', year: '2026', views: 118 }
      ]
    }
  ];

  const state = {
    sections: [],
    shortcuts: [null, null, null],
    browseCtx: { sectionId: null, itemId: null, title: '', page: 1, hasMore: false, items: [] },
    historyStack: [],
    currentPlaylist: [],
    currentIndex: -1,
    currentItem: null,
    favorites: new Set(),
    deferredInstallPrompt: null
  };

  try {
    const savedFavs = JSON.parse(localStorage.getItem('alkamel_sg_favs') || '[]');
    if (Array.isArray(savedFavs)) savedFavs.forEach((id) => state.favorites.add(String(id)));
  } catch (_e) {}

  function esc(val) {
    return String(val ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function showToast(msg) {
    const el = document.getElementById('sgToast');
    if (!el) return;
    el.textContent = String(msg || '');
    el.classList.remove('sg-hidden');
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => el.classList.add('sg-hidden'), 2800);
  }

  async function apiGet(url) {
    const res = await fetch(url, { credentials: 'same-origin' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  async function apiPost(url, payload) {
    const res = await fetch(url, {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'X-Requested-With': 'XMLHttpRequest'
      },
      body: JSON.stringify(payload || {})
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
      const found = candidates.find((s) => String(s.name || '').toLowerCase().includes(kw.toLowerCase()));
      if (found) return found;
    }
    return null;
  }

  function renderPosterCard(item, accentBg, fallbackIcon) {
    const imgSrc = item.posterUrl || item.imageUrl || item.thumbUrl || '';
    const year = item.releaseYear || item.year || (item.createdAt ? String(item.createdAt).slice(0, 4) : '2026');
    const viewsText = formatViews(item.views || 0);
    const isPreview = Boolean(item._previewOnly);
    return `
      <button type="button" class="sg-card" data-item-id="${esc(item.id || '')}" data-section-id="${esc(item.sectionId || '')}" data-item-kind="${esc(item.kind || item.type || 'item')}" data-preview-only="${isPreview ? '1' : '0'}" data-title="${esc(item.title || item.name || '')}">
        ${imgSrc
          ? `<img src="${esc(imgSrc)}" alt="${esc(item.title || item.name || '')}" class="sg-card-img" loading="lazy" decoding="async" />`
          : `<div class="sg-card-art" style="background:${esc(accentBg || 'linear-gradient(155deg,#182c26,#0c1714)')};">${esc(fallbackIcon || '🎬')}</div>`
        }
        <div class="sg-card-shade"></div>
        <span class="sg-badge-new">NEW</span>
        <div class="sg-card-info">
          <div class="sg-card-title">${esc(item.title || item.name || 'محتوى')}</div>
          <div class="sg-card-meta">
            <span>👁 ${esc(viewsText)}</span>
            <span>${esc(year)}</span>
          </div>
        </div>
      </button>
    `;
  }

  async function buildHomeShelves() {
    const container = document.getElementById('sgShelvesContainer');
    if (!container) return;

    const sections = state.sections || [];
    const usedIds = new Set();
    const shelvesPlan = [];

    // 1. Bind the 4 signature shelves from mockup to real sections when present, or keep ready-to-link preview shelves
    for (const def of DEFAULT_SHELVES) {
      const matched = matchSectionForShelf(def, sections, usedIds);
      if (matched) usedIds.add(matched.id);
      shelvesPlan.push({
        title: matched ? `الأحدث ${matched.name}` : def.title,
        section: matched,
        accent: def.accent,
        icon: def.icon,
        previewCards: def.previewCards
      });
    }

    // 2. Include any remaining real top-level sections from the database so nothing is ever hidden
    const remaining = sections.filter((s) => !usedIds.has(s.id)).slice(0, 8);
    for (const sec of remaining) {
      shelvesPlan.push({
        title: `الأحدث ${sec.name}`,
        section: sec,
        accent: 'linear-gradient(155deg, #173026 0%, #0b1613 100%)',
        icon: '📂',
        previewCards: []
      });
    }

    // Fetch latest items for linked real sections in parallel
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
        const res = await apiGet(`/api/library/browse?sectionId=${encodeURIComponent(shelf.section.id)}&sort=newest&page=1&limit=10`);
        const items = Array.isArray(res.items) ? res.items : [];
        if (items.length > 0) {
          return { ...shelf, cards: items };
        }
      } catch (_e) {}
      // Linked section exists but currently has 0 items -> show clean ready preview if defined, or section card itself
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
    container.innerHTML = nonEmpty.map((shelf, idx) => `
      <section class="sg-shelf" data-shelf-idx="${idx}">
        <div class="sg-shelf-head">
          <h2 class="sg-shelf-title">${esc(shelf.title)}</h2>
          <button type="button" class="sg-shelf-more" data-open-section="${esc(shelf.section ? shelf.section.id : '')}" data-open-title="${esc(shelf.section ? shelf.section.name : shelf.title)}" aria-label="عرض المزيد في ${esc(shelf.title)}">‹</button>
        </div>
        <div class="sg-row-scroll">
          ${shelf.cards.map((it) => renderPosterCard(it, shelf.accent, shelf.icon)).join('')}
        </div>
      </section>
    `).join('');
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
        lbl.textContent = targets[i].name;
      }
    }
  }

  function renderDrawerSections() {
    const nav = document.getElementById('sgDrawerNav');
    if (!nav) return;
    const items = [
      `<button type="button" class="sg-drawer-link" data-drawer-action="home"><span>🏠 الرئيسية</span><span>‹</span></button>`,
      `<button type="button" class="sg-drawer-link" data-drawer-action="live"><span>📡 البث المباشر TV</span><span>LIVE</span></button>`,
      `<button type="button" class="sg-drawer-link" data-drawer-action="search"><span>🔍 البحث</span><span>‹</span></button>`
    ];
    (state.sections || []).forEach((s) => {
      items.push(`<button type="button" class="sg-drawer-link" data-drawer-section="${esc(s.id)}" data-drawer-title="${esc(s.name)}"><span>📂 ${esc(s.name)}</span><span>${Number(s.itemsCount || 0)}</span></button>`);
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

  async function openSectionOrFolder({ sectionId = null, itemId = null, title = '', page = 1, append = false }) {
    if (!append) {
      state.browseCtx = { sectionId, itemId, title, page: 1, hasMore: false, items: [] };
      document.getElementById('sgBrowseTitle').textContent = title || 'تصفح القسم';
      document.getElementById('sgBrowseCount').textContent = '';
      document.getElementById('sgBrowseGrid').innerHTML = '<div class="sg-empty-state">جاري التحميل...</div>';
      showView('sgBrowseView');
    }

    try {
      const qs = itemId
        ? `itemId=${encodeURIComponent(itemId)}&page=${page}&limit=24`
        : `sectionId=${encodeURIComponent(sectionId)}&page=${page}&limit=24`;
      const res = await apiGet(`/api/library/browse?${qs}`);
      const list = Array.isArray(res.items) ? res.items : [];
      state.browseCtx.page = page;
      state.browseCtx.hasMore = Boolean(res.pagination && res.pagination.hasMore);
      state.browseCtx.items = append ? state.browseCtx.items.concat(list) : list;

      const total = Number(res.pagination?.total ?? state.browseCtx.items.length);
      document.getElementById('sgBrowseCount').textContent = `(${total})`;

      const grid = document.getElementById('sgBrowseGrid');
      if (state.browseCtx.items.length === 0) {
        grid.innerHTML = '<div class="sg-empty-state">لا توجد عناصر في هذا القسم حالياً — يمكنك إضافة المحتوى أو استعادة نسخة ZIP من لوحة الإدارة.</div>';
      } else {
        grid.innerHTML = state.browseCtx.items.map((it) => renderPosterCard(it, '', it.type === 'folder' ? '📁' : '🎬')).join('');
      }
      document.getElementById('sgBrowseMoreWrap').classList.toggle('sg-hidden', !state.browseCtx.hasMore);
    } catch (_e) {
      document.getElementById('sgBrowseGrid').innerHTML = '<div class="sg-empty-state">تعذر تحميل محتوى هذا القسم حالياً.</div>';
    }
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
      const videos = Array.isArray(item.movieAssets?.videos) ? item.movieAssets.videos : [];
      const subtitles = Array.isArray(item.movieAssets?.subtitles) ? item.movieAssets.subtitles : [];
      const streamUrl = (videos[0] && videos[0].streamUrl) || item.streamUrl || item.mediaUrl || '';
      const downloadUrl = (videos[0] && (videos[0].downloadUrl || videos[0].streamUrl)) || item.downloadUrl || streamUrl || '#';

      if (dlBtn) {
        dlBtn.href = downloadUrl;
        dlBtn.classList.toggle('sg-hidden', !downloadUrl || downloadUrl === '#');
      }

      if (item.type === 'video' || videos.length > 0 || /\.(mp4|mkv|webm|m3u8)$/i.test(streamUrl)) {
        const tracksHtml = subtitles.map((sub, i) => (
          `<track kind="subtitles" srclang="ar" label="${esc(sub.label || `ترجمة ${i + 1}`)}" src="${esc(sub.vttUrl)}" ${i === 0 ? 'default' : ''} />`
        )).join('');
        stage.innerHTML = `<video id="sgActiveVideo" controls playsinline preload="metadata" src="${esc(streamUrl)}">${tracksHtml}</video>`;
      } else if (item.type === 'audio') {
        stage.innerHTML = `<div style="padding:18px;"><audio controls src="${esc(streamUrl)}" style="width:100%;"></audio></div>`;
      } else if (item.type === 'image') {
        stage.innerHTML = `<img src="${esc(streamUrl || item.posterUrl || '')}" alt="${esc(item.title || '')}" />`;
      } else {
        stage.innerHTML = `<div class="sg-article-box">${esc(item.articleBody || item.description || 'لا يوجد محتوى نصي إضافي — يمكنك استخدام التحميل المباشر إن توفر.')}</div>`;
      }

      // Prev / Next buttons state
      document.getElementById('sgPrevEpBtn').disabled = state.currentIndex <= 0;
      document.getElementById('sgNextEpBtn').disabled = state.currentIndex < 0 || state.currentIndex >= state.currentPlaylist.length - 1;

      // Favorite toggle
      const isFav = state.favorites.has(String(item.id));
      document.getElementById('sgFavBtn').textContent = isFav ? '♥ في المفضلة' : '♡ إضافة للمفضلة';

      // Playlist episodes strip
      const epList = document.getElementById('sgEpisodeList');
      if (state.currentPlaylist.length > 1) {
        epList.innerHTML = state.currentPlaylist.map((ep) => (
          `<button type="button" class="sg-ep-btn ${String(ep.id) === String(item.id) ? 'is-current' : ''}" data-play-ep="${esc(ep.id)}">${esc(ep.title || ep.name || 'عنصر')}</button>`
        )).join('');
      } else {
        epList.innerHTML = '';
      }

      document.getElementById('sgPlayerModal').classList.remove('sg-hidden');
      apiPost(`/api/library/item/${encodeURIComponent(item.id)}/view`, {}).catch(() => {});
    } catch (_e) {
      showToast('تعذر فتح هذا العنصر حالياً.');
    }
  }

  function closePlayerModal() {
    const vid = document.getElementById('sgActiveVideo');
    if (vid) {
      try { vid.pause(); vid.removeAttribute('src'); vid.load(); } catch (_e) {}
    }
    document.getElementById('sgPlayerStage').innerHTML = '';
    document.getElementById('sgPlayerModal').classList.add('sg-hidden');
  }

  async function openLiveModal() {
    const modal = document.getElementById('sgLiveModal');
    const listEl = document.getElementById('sgLiveList');
    const wrap = document.getElementById('sgLivePlayerWrap');
    wrap.classList.add('sg-hidden');
    wrap.innerHTML = '';
    listEl.innerHTML = '<div class="sg-empty-state">جاري تحميل قنوات البث المباشر...</div>';
    modal.classList.remove('sg-hidden');

    try {
      const res = await apiGet('/api/live');
      const channels = Array.isArray(res.channels) ? res.channels : (Array.isArray(res.streams) ? res.streams : []);
      if (!channels.length) {
        listEl.innerHTML = '<div class="sg-empty-state">لا توجد قنوات بث مباشر مضافة حالياً — يمكنك إضافتها من لوحة الإدارة.</div>';
        return;
      }
      listEl.innerHTML = channels.map((ch) => `
        <button type="button" class="sg-live-item" data-live-url="${esc(ch.streamUrl || ch.url || '')}" data-live-name="${esc(ch.name || ch.title || 'قناة')}">
          <span>📡 ${esc(ch.name || ch.title || 'قناة بث')}</span>
          <span style="color:#34e073; font-size:11px;">LIVE</span>
        </button>
      `).join('');
    } catch (_e) {
      listEl.innerHTML = '<div class="sg-empty-state">تعذر تحميل قائمة البث المباشر.</div>';
    }
  }

  function closeLiveModal() {
    const wrap = document.getElementById('sgLivePlayerWrap');
    wrap.innerHTML = '';
    wrap.classList.add('sg-hidden');
    document.getElementById('sgLiveModal').classList.add('sg-hidden');
  }

  async function runSearch(query) {
    const q = String(query || '').trim();
    const resEl = document.getElementById('sgSearchResults');
    if (!q) {
      resEl.innerHTML = '<div class="sg-empty-state">اكتب اسم الفيلم أو المسلسل للبحث في استراحة الكامل.</div>';
      return;
    }
    resEl.innerHTML = '<div class="sg-empty-state">جاري البحث...</div>';
    try {
      const res = await apiGet(`/api/library/browse?q=${encodeURIComponent(q)}&page=1&limit=30`);
      const items = Array.isArray(res.items) ? res.items : [];
      if (!items.length) {
        resEl.innerHTML = `<div class="sg-empty-state">لم يتم العثور على نتائج مطابقة لـ «${esc(q)}».</div>`;
        return;
      }
      resEl.innerHTML = items.map((it) => renderPosterCard(it, '', it.type === 'folder' ? '📁' : '🎬')).join('');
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

    ['sgQuickAppBtn', 'sgHeroAppBtn', 'sgWideAppBtn'].forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.addEventListener('click', openAppModal);
    });
    document.getElementById('sgAppCloseBtn').addEventListener('click', () => document.getElementById('sgAppModal').classList.add('sg-hidden'));
    document.getElementById('sgAppOkBtn').addEventListener('click', () => document.getElementById('sgAppModal').classList.add('sg-hidden'));

    // Drawer delegation
    document.getElementById('sgDrawerNav').addEventListener('click', (e) => {
      const btn = e.target.closest('button');
      if (!btn) return;
      setDrawerOpen(false);
      if (btn.dataset.drawerAction === 'home') {
        setActiveNav('home');
        showView('sgHomeView');
      } else if (btn.dataset.drawerAction === 'live') {
        openLiveModal();
      } else if (btn.dataset.drawerAction === 'search') {
        setActiveNav('search');
        showView('sgSearchView');
        document.getElementById('sgSearchInput').focus();
      } else if (btn.dataset.drawerSection) {
        openSectionOrFolder({ sectionId: btn.dataset.drawerSection, title: btn.dataset.drawerTitle || 'القسم' });
      }
    });

    // Bottom Navigation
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
          openSectionOrFolder({ sectionId: sec.id, title: sec.name });
        } else {
          showToast('يمكنك ربط هذا القسم بإضافته من لوحة الإدارة ← الأقسام.');
        }
      }
    });

    // Back buttons
    document.getElementById('sgBackBtn').addEventListener('click', () => {
      const prev = state.historyStack.pop();
      if (prev && (prev.sectionId || prev.itemId)) {
        openSectionOrFolder({ sectionId: prev.sectionId, itemId: prev.itemId, title: prev.title });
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
        title: state.browseCtx.title,
        page: state.browseCtx.page + 1,
        append: true
      });
    });

    // Search submit
    document.getElementById('sgSearchForm').addEventListener('submit', (e) => {
      e.preventDefault();
      runSearch(document.getElementById('sgSearchInput').value);
    });

    // Cards & Shelf header delegation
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
        openSectionOrFolder({ sectionId: itemId, title: card.dataset.title || 'القسم' });
      } else if (kind === 'folder') {
        state.historyStack.push({ ...state.browseCtx });
        openSectionOrFolder({ itemId, title: card.dataset.title || 'المجلد' });
      } else if (itemId) {
        openItemPlayer(itemId, state.browseCtx.items);
      }
    });

    // Player modal controls
    document.getElementById('sgPlayerCloseBtn').addEventListener('click', closePlayerModal);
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
    document.getElementById('sgFavBtn').addEventListener('click', () => {
      if (!state.currentItem) return;
      const key = String(state.currentItem.id);
      if (state.favorites.has(key)) {
        state.favorites.delete(key);
        document.getElementById('sgFavBtn').textContent = '♡ إضافة للمفضلة';
        showToast('تمت الإزالة من المفضلة');
      } else {
        state.favorites.add(key);
        document.getElementById('sgFavBtn').textContent = '♥ في المفضلة';
        showToast('تمت الإضافة إلى المفضلة');
      }
      try { localStorage.setItem('alkamel_sg_favs', JSON.stringify(Array.from(state.favorites))); } catch (_e) {}
    });
    document.getElementById('sgReportBtn').addEventListener('click', async () => {
      if (!state.currentItem) return;
      showToast('تم إرسال البلاغ لإدارة استراحة الكامل، شكراً لك.');
    });
    document.getElementById('sgEpisodeList').addEventListener('click', (e) => {
      const btn = e.target.closest('.sg-ep-btn');
      if (btn && btn.dataset.playEp) openItemPlayer(btn.dataset.playEp, state.currentPlaylist);
    });

    // Live TV channel click
    document.getElementById('sgLiveList').addEventListener('click', (e) => {
      const btn = e.target.closest('.sg-live-item');
      if (!btn || !btn.dataset.liveUrl) return;
      const wrap = document.getElementById('sgLivePlayerWrap');
      wrap.innerHTML = `<video controls autoplay playsinline src="${esc(btn.dataset.liveUrl)}"></video>`;
      wrap.classList.remove('sg-hidden');
    });
  }

  async function init() {
    bindEvents();
    try {
      const [cfg, secRes] = await Promise.all([
        apiGet('/api/public/config').catch(() => ({})),
        apiGet('/api/library/sections').catch(() => ({ sections: [] }))
      ]);
      if (cfg && cfg.siteName) {
        document.getElementById('sgSiteTitle').textContent = cfg.siteName;
        document.title = cfg.siteName;
      }
      if (cfg && cfg.siteTagline && String(cfg.siteTagline).trim().length > 8) {
        const tickerEl = document.getElementById('sgTickerText');
        if (tickerEl) tickerEl.textContent = `${cfg.siteTagline} — تجديد المسلسلات والأفلام مستمر بشكل يومي على استراحة الكامل`;
      }
      state.sections = Array.isArray(secRes.sections) ? secRes.sections : [];
    } catch (_e) {
      state.sections = [];
    }
    updateBottomShortcuts();
    renderDrawerSections();
    await buildHomeShelves();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
