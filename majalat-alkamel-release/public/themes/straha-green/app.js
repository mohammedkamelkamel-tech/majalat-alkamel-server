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
    const imgs = root.querySelectorAll('img.sg-card-img, img.sg-wasaiti-tile');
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

  function showView(viewId) {
    ['sgHomeView', 'sgBrowseView', 'sgSearchView'].forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.classList.toggle('sg-hidden', id !== viewId);
    });
    window.scrollTo({ top: 0, behavior: 'auto' });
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
      : (item.releaseYear || item.year || (item.createdAt ? String(item.createdAt).slice(0, 4) : ''));
    const viewsText = formatViews(item.totalViews ?? item.views ?? 0);
    return `
      <button type="button" class="sg-card" data-item-id="${esc(item.id || '')}" data-section-id="${esc(item.sectionId || (isSection ? item.id : ''))}" data-item-kind="${esc(kind)}" data-title="${esc(title)}">
        ${imgSrc
          ? `<img src="${esc(imgSrc)}" alt="${esc(title)}" class="sg-card-img" loading="lazy" decoding="async" />`
          : `<div class="sg-card-art">${esc(fallbackIcon || (isSection || kind === 'folder' ? '📂' : '🎬'))}</div>`
        }
        <div class="sg-card-shade"></div>
        ${!isSection && item.isNew ? '<span class="sg-badge-new">NEW</span>' : ''}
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

    const resolved = await Promise.all(orderedSections.map(async ({ section, icon }) => {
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
        grid.innerHTML = '<div class="sg-empty-state">لا توجد عناصر في هذا القسم حالياً</div>';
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
        openSectionOrFolder({ filter: 'most_viewed', title: 'الأكثر مشاهدة' });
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
        setActiveNav('search');
        showView('sgSearchView');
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
    const heroCard2Btn = document.getElementById('sgHeroCard2Btn');
    if (heroCard2Btn) {
      heroCard2Btn.addEventListener('click', () => {
        state.historyStack = [];
        openSectionOrFolder({ filter: 'most_viewed', title: 'الأكثر مشاهدة' });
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
      renderMostViewed(rootBrowse.mostViewed);
    } catch (_e) {
      state.sections = [];
      renderMainSections();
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
