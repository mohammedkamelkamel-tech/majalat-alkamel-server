'use strict';

/**
 * استراحة الكامل — المرحلة الثالثة عشرة: لوحة التحكم التنفيذية والتقارير الاحترافية
 * • جميع المؤشرات والرسوم البيانية (SVG بدون إنترنت) مستندة 100% إلى بيانات فعلية من السيرفر وقاعدة البيانات
 * • تقارير تفاعلية حسب اليوم والأسبوع والشهر + تصدير CSV / JSON / HTML للطباعة
 * • سجل الأخطاء + سجل العمليات الإدارية + حالة السيرفر + مساحة التخزين + حالة مكتبة الأفلام
 * • إدارة النسخ الاحتياطي السريعة + إعادة فحص مكتبة الأفلام + الإعدادات العامة السريعة
 * • عرض آمن بالكامل عبر createElement / textContent (بدون innerHTML لأي بيانات ديناميكية)
 */
(function () {
  // Safe global permission fallback helpers (loaded before inline admin.html script)
  if (typeof window.isAdminUser !== 'function') {
    window.isAdminUser = function isAdminUserFallback(userObj) {
      const u = userObj || window.__alkamelAdminUser || null;
      if (!u || typeof u !== 'object') return false;
      const role = String(u.role || '').trim().toLowerCase();
      return role === 'admin' || role === 'superadmin' || role === 'root' || u.isAdmin === true || u.isRoot === true;
    };
  }
  if (typeof window.hasPerm !== 'function') {
    window.hasPerm = function hasPermFallback(perm) {
      try {
        const u = window.__alkamelAdminUser || null;
        if (!u || typeof u !== 'object') return false;
        if (window.isAdminUser(u)) return true;
        if (!perm) return false;
        const target = String(perm).trim().toLowerCase();
        if (!target) return false;
        const rawPerms = Array.isArray(u.permissions)
          ? u.permissions
          : (typeof u.permissions === 'string' ? u.permissions.split(',') : []);
        const normalized = rawPerms.map((p) => String(p || '').trim().toLowerCase()).filter(Boolean);
        return normalized.includes('*') || normalized.includes('all') || normalized.includes(target);
      } catch (_e) {
        return false;
      }
    };
  }
  if (typeof window.hasAnyPerm !== 'function') {
    window.hasAnyPerm = function hasAnyPermFallback(perms) {
      if (!Array.isArray(perms) || perms.length === 0) return window.isAdminUser();
      return perms.some((p) => window.hasPerm(p));
    };
  }
  if (typeof window.canAccess !== 'function') {
    window.canAccess = window.hasPerm;
  }

  const ROLE_LABELS = {
    admin: 'مدير',
    moderator: 'مشرف',
    editor: 'محرر',
    contributor: 'مساهم',
    user: 'عضو'
  };

  const TYPE_LABELS = {
    movie: 'أفلام',
    video: 'فيديو',
    download: 'ملفات وبرامج',
    image: 'صور',
    audio: 'صوتيات',
    article: 'مقالات',
    link: 'روابط'
  };

  const state = {
    period: 'week', // 'day' | 'week' | 'month'
    analyticsTab: 'period', // 'period' | 'errors' | 'operations' | 'devices'
    errorSource: 'all',
    opsSource: 'all'
  };

  const CACHE_TTL_MS = 15000;
  const statsCache = new Map();
  let activeDashboardAbort = null;
  let activeAnalyticsAbort = null;

  function getCachedStats(key) {
    const hit = statsCache.get(key);
    if (hit && hit.expiresAt > Date.now()) return hit.data;
    return null;
  }

  function setCachedStats(key, data) {
    if (statsCache.size >= 24) {
      const oldest = statsCache.keys().next().value;
      if (oldest !== undefined) statsCache.delete(oldest);
    }
    statsCache.set(key, { data, expiresAt: Date.now() + CACHE_TTL_MS });
  }

  function clearStatsCache() {
    statsCache.clear();
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function formatNumber(n) {
    return Number(n || 0).toLocaleString('en-US');
  }

  function formatUptimeArabic(sec) {
    const s = Math.max(0, Number(sec || 0));
    const d = Math.floor(s / 86400);
    const h = Math.floor((s % 86400) / 3600);
    const m = Math.floor((s % 3600) / 60);
    if (d > 0) return `${d} يوم ${h} ساعة`;
    if (h > 0) return `${h} ساعة ${m} دقيقة`;
    return `${m} دقيقة ${s % 60} ث`;
  }

  function formatShortDate(strOrMs) {
    if (!strOrMs) return '—';
    const ms = typeof strOrMs === 'number' ? strOrMs : Date.parse(String(strOrMs).includes('T') ? strOrMs : `${String(strOrMs).replace(' ', 'T')}Z`);
    if (!Number.isFinite(ms) || ms <= 0) return String(strOrMs).slice(0, 16);
    return new Date(ms).toLocaleString('ar-EG', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  }

  function triggerReportDownload(period, format) {
    const url = `/api/admin/reports/export?period=${encodeURIComponent(period)}&format=${encodeURIComponent(format)}`;
    const a = document.createElement('a');
    a.href = url;
    a.download = '';
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  // --------------------------------------------------------------------------
  // Pure Offline SVG Bar Chart Builder (Zero External Dependencies)
  // --------------------------------------------------------------------------
  function buildSvgBarChart(series, metrics) {
    const wrap = el('div', 'p13-chart-wrap');
    if (!Array.isArray(series) || series.length === 0) {
      wrap.appendChild(el('div', 'empty-state', 'لا توجد بيانات زمنية في هذه الفترة بعد.'));
      return wrap;
    }

    const svgNS = 'http://www.w3.org/2000/svg';
    const width = 760;
    const height = 220;
    const padLeft = 36;
    const padRight = 16;
    const padTop = 16;
    const padBottom = 34;
    const chartW = width - padLeft - padRight;
    const chartH = height - padTop - padBottom;

    let maxVal = 1;
    for (const row of series) {
      for (const m of metrics) {
        const v = Number(row[m.key] || 0);
        if (v > maxVal) maxVal = v;
      }
    }

    const svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
    svg.setAttribute('class', 'p13-svg-chart');
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', 'رسم بياني لإحصائيات الفترة المختارة');

    // Horizontal grid lines (4 levels)
    for (let i = 0; i <= 4; i += 1) {
      const y = padTop + (chartH * i) / 4;
      const line = document.createElementNS(svgNS, 'line');
      line.setAttribute('x1', String(padLeft));
      line.setAttribute('x2', String(width - padRight));
      line.setAttribute('y1', String(y));
      line.setAttribute('y2', String(y));
      line.setAttribute('stroke', 'rgba(148,163,184,0.18)');
      line.setAttribute('stroke-width', '1');
      svg.appendChild(line);

      const tickVal = Math.round(maxVal * (1 - i / 4));
      const lbl = document.createElementNS(svgNS, 'text');
      lbl.setAttribute('x', String(padLeft - 6));
      lbl.setAttribute('y', String(y + 4));
      lbl.setAttribute('text-anchor', 'end');
      lbl.setAttribute('fill', '#94a3b8');
      lbl.setAttribute('font-size', '10');
      lbl.textContent = String(tickVal);
      svg.appendChild(lbl);
    }

    const groupW = chartW / series.length;
    const barGap = 2;
    const innerPad = Math.max(2, groupW * 0.16);
    const usableW = Math.max(4, groupW - innerPad * 2);
    const barW = Math.max(3, Math.min(20, (usableW - barGap * (metrics.length - 1)) / metrics.length));
    const labelStep = series.length > 16 ? 4 : series.length > 10 ? 2 : 1;

    series.forEach((row, idx) => {
      const gx = padLeft + idx * groupW + innerPad;
      metrics.forEach((m, mi) => {
        const val = Number(row[m.key] || 0);
        const barH = Math.max(val > 0 ? 3 : 0, (val / maxVal) * chartH);
        const bx = gx + mi * (barW + barGap);
        const by = padTop + chartH - barH;
        const rect = document.createElementNS(svgNS, 'rect');
        rect.setAttribute('x', bx.toFixed(1));
        rect.setAttribute('y', by.toFixed(1));
        rect.setAttribute('width', barW.toFixed(1));
        rect.setAttribute('height', barH.toFixed(1));
        rect.setAttribute('rx', '3');
        rect.setAttribute('fill', m.color);
        const titleNode = document.createElementNS(svgNS, 'title');
        titleNode.textContent = `${row.label} — ${m.label}: ${val}`;
        rect.appendChild(titleNode);
        svg.appendChild(rect);
      });

      if (idx % labelStep === 0 || idx === series.length - 1) {
        const xl = document.createElementNS(svgNS, 'text');
        xl.setAttribute('x', (padLeft + idx * groupW + groupW / 2).toFixed(1));
        xl.setAttribute('y', String(height - 10));
        xl.setAttribute('text-anchor', 'middle');
        xl.setAttribute('fill', '#94a3b8');
        xl.setAttribute('font-size', '10');
        xl.textContent = String(row.label);
        svg.appendChild(xl);
      }
    });

    wrap.appendChild(svg);

    const legend = el('div', 'p13-chart-legend');
    for (const m of metrics) {
      const item = el('span', 'p13-legend-item');
      const dot = el('span', 'p13-legend-dot');
      dot.style.background = m.color;
      item.append(dot, document.createTextNode(m.label));
      legend.appendChild(item);
    }
    wrap.appendChild(legend);
    return wrap;
  }

  function buildPeriodToolbar(currentPeriod, onPeriodChange, onRefresh) {
    const bar = el('div', 'p13-toolbar');

    const periodGroup = el('div', 'p13-period-group');
    const periods = [
      { id: 'day', label: 'اليوم (24 س)' },
      { id: 'week', label: 'الأسبوع (7 أيام)' },
      { id: 'month', label: 'الشهر (30 يوماً)' }
    ];
    for (const p of periods) {
      const btn = el('button', `p13-seg-btn${currentPeriod === p.id ? ' active' : ''}`, p.label);
      btn.type = 'button';
      btn.addEventListener('click', () => {
        state.period = p.id;
        onPeriodChange(p.id);
      });
      periodGroup.appendChild(btn);
    }

    const actionsGroup = el('div', 'p13-export-group');
    const csvBtn = el('button', 'btn btn-sm btn-ghost', '⬇ تصدير CSV');
    csvBtn.type = 'button';
    csvBtn.addEventListener('click', () => triggerReportDownload(currentPeriod, 'csv'));

    const jsonBtn = el('button', 'btn btn-sm btn-ghost', '⬇ تصدير JSON');
    jsonBtn.type = 'button';
    jsonBtn.addEventListener('click', () => triggerReportDownload(currentPeriod, 'json'));

    const htmlBtn = el('button', 'btn btn-sm btn-ghost', '🖨 تقرير HTML');
    htmlBtn.type = 'button';
    htmlBtn.addEventListener('click', () => triggerReportDownload(currentPeriod, 'html'));

    actionsGroup.append(csvBtn, jsonBtn, htmlBtn);
    if (typeof onRefresh === 'function') {
      const refBtn = el('button', 'btn btn-sm btn-sky', '↻ تحديث');
      refBtn.type = 'button';
      refBtn.addEventListener('click', onRefresh);
      actionsGroup.appendChild(refBtn);
    }

    bar.append(periodGroup, actionsGroup);
    return bar;
  }

  function buildKpiCard(label, value, sub, accentColor) {
    const card = el('div', 'kpi-card p13-kpi-card');
    if (accentColor) card.style.borderTop = `3px solid ${accentColor}`;
    card.append(
      el('div', 'kpi-label', label),
      el('div', 'kpi-val', String(value)),
      el('div', 'kpi-sub', sub)
    );
    return card;
  }

  function buildPanelHeader(titleText, rightNode) {
    const head = el('div', 'panel-title');
    head.appendChild(el('span', '', titleText));
    if (rightNode) head.appendChild(rightNode);
    return head;
  }

  // --------------------------------------------------------------------------
  // 1. Main Executive Control Dashboard (All 15 Requirements, 100% Real Data)
  // --------------------------------------------------------------------------
  async function renderExecutiveDashboard(container, ctx, { forceRefresh = false } = {}) {
    const { api, toast, navigate, triggerGlobalSync, renderSidebar, setDashboardData } = ctx;
    if (activeDashboardAbort) {
      try { activeDashboardAbort.abort(); } catch (_e) {}
      activeDashboardAbort = null;
    }
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    activeDashboardAbort = controller;

    const overviewKey = `overview:${state.period}`;
    const cachedOverview = !forceRefresh ? getCachedStats(overviewKey) : null;
    const cachedLegacy = !forceRefresh ? getCachedStats('dashboard') : null;

    let overview;
    let legacyDash;
    try {
      [overview, legacyDash] = await Promise.all([
        cachedOverview
          ? Promise.resolve(cachedOverview)
          : api(`/api/admin/reports/overview?period=${encodeURIComponent(state.period)}`, { signal: controller?.signal }).then((d) => {
              setCachedStats(overviewKey, d);
              return d;
            }),
        cachedLegacy
          ? Promise.resolve(cachedLegacy)
          : api('/api/admin/dashboard', { signal: controller?.signal }).then((d) => {
              setCachedStats('dashboard', d);
              return d;
            }).catch(() => null)
      ]);
    } catch (err) {
      if ((controller && controller.signal.aborted) || (err && err.name === 'AbortError')) return;
      throw err;
    } finally {
      if (activeDashboardAbort === controller) activeDashboardAbort = null;
    }
    if (controller && controller.signal.aborted) return;

    if (legacyDash && typeof setDashboardData === 'function') {
      setDashboardData(legacyDash);
      if (typeof renderSidebar === 'function') renderSidebar();
    }

    const k = overview.kpis || {};
    const srv = overview.server || {};
    const lib = overview.library || {};
    const storage = overview.storage || {};
    const moviesLib = overview.moviesLibrary || {};
    const report = overview.report || {};
    const perf = legacyDash?.performance || null;

    container.textContent = '';

    // Page Header + Quick Actions
    const pageHead = el('div', 'page-head');
    const titleBox = el('div');
    titleBox.append(
      el('div', 'page-title', 'لوحة التحكم والتقارير — استراحة الكامل'),
      el('div', 'page-desc', 'مراقبة فورية لبيانات السيرفر، المستخدمين، الأجهزة المتصلة، مكتبة الأفلام، التخزين، والتقارير القابلة للتصدير')
    );

    const headBtns = el('div', 'p13-head-actions');
    const rescanBtn = el('button', 'btn btn-sky', '↻ إعادة فحص مكتبة الأفلام');
    rescanBtn.type = 'button';
    rescanBtn.addEventListener('click', () => {
      clearStatsCache();
      triggerGlobalSync();
    });

    const backupNowBtn = el('button', 'btn btn-green', '💾 نسخة احتياطية فورية (ZIP)');
    backupNowBtn.type = 'button';
    backupNowBtn.addEventListener('click', async () => {
      try {
        backupNowBtn.disabled = true;
        await api('/api/admin/database/backups/zip', { method: 'POST', body: JSON.stringify({ label: 'dashboard' }) });
        clearStatsCache();
        toast('تم إنشاء نسخة احتياطية جديدة (ZIP) بنجاح');
        renderExecutiveDashboard(container, ctx, { forceRefresh: true });
      } catch (err) {
        toast(err.message || 'تعذر إنشاء النسخة الاحتياطية (ZIP)', true);
        backupNowBtn.disabled = false;
      }
    });

    const analyticsBtn = el('button', 'btn btn-primary', '📊 التقارير والسجلات الكاملة');
    analyticsBtn.type = 'button';
    analyticsBtn.addEventListener('click', () => navigate('analytics'));

    headBtns.append(rescanBtn, backupNowBtn, analyticsBtn);
    pageHead.append(titleBox, headBtns);
    container.appendChild(pageHead);

    // Period & Export Toolbar (Day / Week / Month + CSV / JSON / HTML)
    container.appendChild(
      buildPeriodToolbar(
        state.period,
        () => renderExecutiveDashboard(container, ctx, { forceRefresh: false }),
        () => {
          clearStatsCache();
          renderExecutiveDashboard(container, ctx, { forceRefresh: true });
        }
      )
    );

    // 8+ Real Executive KPI Cards covering Req 1, 2, 3, 4, 7, 8, 9, 10, 13 + Live Performance Telemetry
    const kpiGrid = el('div', 'kpi-grid p13-kpi-grid');
    if (perf) {
      const activeTotal = Number(perf.activeTasks?.total || 0);
      kpiGrid.append(
        buildKpiCard(
          'أداء السيرفر والمهام النشطة',
          `${perf.avgResponseTimeMs ?? 0} ms`,
          `P95: ${perf.p95ResponseTimeMs ?? 0}ms • مهام نشطة: ${activeTotal} • RAM: ${perf.memoryRssMb ?? 0} MB`,
          '#8b5cf6'
        )
      );
    }
    kpiGrid.append(
      buildKpiCard(
        'عدد المستخدمين',
        formatNumber(k.usersCount),
        `${k.activeUsersCount || 0} نشط • ${k.onlineUsersCount || 0} متصل الآن`,
        '#38bdf8'
      ),
      buildKpiCard(
        'الأجهزة المتصلة الآن',
        formatNumber(k.connectedDevicesCount),
        `${overview.devices?.wsOnlineCount || 0} WebSocket • ${overview.devices?.activeSessionsCount || 0} جلسة نشطة`,
        '#22c55e'
      ),
      buildKpiCard(
        'الأفلام والملفات',
        `${formatNumber(k.moviesCount)} / ${formatNumber(k.filesCount)}`,
        `${formatNumber(k.totalItemsCount)} عنصر في ${formatNumber(k.sectionsCount)} قسم`,
        '#a855f7'
      ),
      buildKpiCard(
        'إجمالي المشاهدات',
        formatNumber(k.totalViews),
        `في الفترة: ${formatNumber(k.periodViews)} مشاهدة • ${srv.activeStreams || 0} بث حي`,
        '#f59e0b'
      ),
      buildKpiCard(
        'مساحة التخزين المستخدمة',
        storage.totalManagedFormatted || '0 B',
        storage.disk?.available ? `القرص: ${storage.disk.usedPercent}% مستخدم (${storage.disk.freeFormatted} متاح)` : `المكتبة: ${storage.indexedLibraryFormatted || '0 B'}`,
        '#06b6d4'
      ),
      buildKpiCard(
        'حالة السيرفر',
        srv.statusLabel || 'متصل',
        `التشغيل: ${formatUptimeArabic(srv.uptimeSeconds)} • الذاكرة: ${srv.memoryRssMB || 0} MB`,
        '#10b981'
      ),
      buildKpiCard(
        'حالة مكتبة الأفلام',
        moviesLib.healthLabel || 'جاهزة',
        `${moviesLib.onlinePathsCount || 0}/${moviesLib.totalPaths || 0} مسار متصل • ${moviesLib.scanErrorsCount || 0} خطأ فحص`,
        moviesLib.healthStatus === 'healthy' ? '#10b981' : '#f59e0b'
      ),
      buildKpiCard(
        'سجل الأخطاء والنسخ',
        `${formatNumber(k.errorsCount)} خطأ`,
        `${formatNumber(k.backupsCount)} نسخة احتياطية محفوظة`,
        k.errorsCount > 0 ? '#ef4444' : '#64748b'
      )
    );
    container.appendChild(kpiGrid);

    // Row 2: Live Period Chart (Req 12) + Storage Breakdown (Req 8)
    const chartsRow = el('div', 'grid-2 p13-row');

    const chartPanel = el('div', 'panel');
    chartPanel.appendChild(
      buildPanelHeader(
        `تحليل النشاط — ${report.periodLabel || ''}`,
        el('span', 'pill pill-sky', `${formatNumber(report.totals?.views || 0)} مشاهدة • ${formatNumber(report.totals?.downloads || 0)} تنزيل`)
      )
    );
    chartPanel.appendChild(
      buildSvgBarChart(report.series || [], [
        { key: 'views', label: 'المشاهدات', color: '#38bdf8' },
        { key: 'downloads', label: 'التنزيلات', color: '#10b981' },
        { key: 'adminOps', label: 'عمليات إدارية', color: '#f59e0b' },
        { key: 'logins', label: 'تسجيلات الدخول', color: '#a855f7' }
      ])
    );

    const periodMiniGrid = el('div', 'p13-mini-stats');
    const miniEntries = [
      ['المشاهدات بالفترة', formatNumber(report.totals?.views || 0)],
      ['التنزيلات بالفترة', formatNumber(report.totals?.downloads || 0)],
      ['محتوى مضاف', formatNumber(report.totals?.newItems || 0)],
      ['العمليات الإدارية', formatNumber(report.totals?.adminOps || 0)],
      ['رسائل الدردشة', formatNumber(report.totals?.chatMessages || 0)],
      ['إشعارات مرسلة', formatNumber(report.totals?.notificationsSent || 0)]
    ];
    for (const [lbl, val] of miniEntries) {
      const cell = el('div', 'p13-mini-stat');
      cell.append(el('span', 'p13-mini-lbl', lbl), el('strong', 'p13-mini-val', val));
      periodMiniGrid.appendChild(cell);
    }
    chartPanel.appendChild(periodMiniGrid);

    const storagePanel = el('div', 'panel');
    storagePanel.appendChild(
      buildPanelHeader(
        'مساحة التخزين المستخدمة',
        el('span', 'pill pill-green', storage.totalManagedFormatted || '0 B')
      )
    );
    const storageList = el('div', 'p13-bars-list');
    const totalRef = Math.max(1, Number(storage.totalManagedBytes || 1));
    const storageRows = [
      { label: 'مكتبة الأفلام والملفات المفهرسة', bytes: storage.indexedLibraryBytes, text: storage.indexedLibraryFormatted, color: '#38bdf8' },
      { label: 'قاعدة البيانات (SQLite)', bytes: storage.databaseBytes, text: storage.databaseFormatted, color: '#22c55e' },
      { label: 'الصور والمرفقات (uploads)', bytes: storage.uploadsBytes, text: `${storage.uploadsFormatted} (${storage.uploadsFiles || 0} ملف)`, color: '#a855f7' },
      { label: 'النسخ الاحتياطية (backups)', bytes: storage.backupsBytes, text: `${storage.backupsFormatted} (${storage.backupsFiles || 0} نسخة)`, color: '#f59e0b' },
      { label: 'ملفات السجلات (logs)', bytes: storage.logsBytes, text: `${storage.logsFormatted} (${storage.logsFiles || 0} ملف)`, color: '#94a3b8' }
    ];
    for (const sr of storageRows) {
      const pct = Math.min(100, Math.round((Number(sr.bytes || 0) / totalRef) * 100));
      const row = el('div', 'p13-bar-row');
      const top = el('div', 'p13-bar-head');
      top.append(el('span', '', sr.label), el('strong', '', sr.text || '0 B'));
      const track = el('div', 'p13-bar-track');
      const fill = el('div', 'p13-bar-fill');
      fill.style.width = `${Math.max(sr.bytes > 0 ? 4 : 0, pct)}%`;
      fill.style.background = sr.color;
      track.appendChild(fill);
      row.append(top, track);
      storageList.appendChild(row);
    }
    if (storage.disk?.available) {
      const diskBox = el('div', 'p13-disk-box');
      const diskHead = el('div', 'p13-bar-head');
      diskHead.append(
        el('span', '', 'مساحة قرص السيرفر الفعلية'),
        el('strong', '', `${storage.disk.usedFormatted} / ${storage.disk.totalFormatted} (${storage.disk.usedPercent}%)`)
      );
      const track = el('div', 'p13-bar-track');
      const fill = el('div', 'p13-bar-fill');
      fill.style.width = `${Math.min(100, storage.disk.usedPercent)}%`;
      fill.style.background = storage.disk.usedPercent > 85 ? '#ef4444' : '#06b6d4';
      track.appendChild(fill);
      diskBox.append(diskHead, track, el('div', 'p13-disk-free', `المساحة الحرة المتاحة: ${storage.disk.freeFormatted}`));
      storageList.appendChild(diskBox);
    }
    storagePanel.appendChild(storageList);

    chartsRow.append(chartPanel, storagePanel);
    container.appendChild(chartsRow);

    // Row 3: Top Viewed Movies (Req 5) + Recent Active Users & Connected Devices (Req 2, 6)
    const engageRow = el('div', 'grid-2 p13-row');

    const topMoviesPanel = el('div', 'panel');
    topMoviesPanel.appendChild(
      buildPanelHeader('أكثر الأفلام مشاهدة', el('span', 'pill pill-amber', `${(overview.topMovies || []).length} عنصر`))
    );
    const moviesList = el('div', 'p13-rank-list');
    const topMovies = overview.topMovies || [];
    if (!topMovies.length) {
      moviesList.appendChild(el('div', 'empty-state', 'لا توجد مشاهدات أفلام مسجلة بعد.'));
    } else {
      const maxViews = Math.max(1, ...topMovies.map((m) => Number(m.views || 0)));
      topMovies.slice(0, 8).forEach((m, i) => {
        const item = el('div', 'p13-rank-item');
        const head = el('div', 'p13-rank-head');
        const left = el('div', 'p13-rank-title-wrap');
        left.append(
          el('span', 'p13-rank-num', String(i + 1)),
          el('strong', 'p13-rank-title', m.title),
          el('span', 'p13-chip', m.sectionName)
        );
        head.append(left, el('strong', 'p13-rank-val', `${formatNumber(m.views)} مشاهدة`));
        const track = el('div', 'p13-bar-track');
        const fill = el('div', 'p13-bar-fill');
        fill.style.width = `${Math.max(m.views > 0 ? 5 : 0, Math.round((m.views / maxViews) * 100))}%`;
        fill.style.background = 'linear-gradient(90deg, #0ea5e9, #38bdf8)';
        track.appendChild(fill);
        item.append(head, track);
        moviesList.appendChild(item);
      });
    }
    topMoviesPanel.appendChild(moviesList);

    const activeUsersPanel = el('div', 'panel');
    const usersHeadBtn = el('button', 'btn btn-sm btn-ghost', 'إدارة المستخدمين');
    usersHeadBtn.type = 'button';
    usersHeadBtn.addEventListener('click', () => navigate('users'));
    activeUsersPanel.appendChild(buildPanelHeader('آخر المستخدمين النشطين والأجهزة المتصلة', usersHeadBtn));

    const usersList = el('div', 'p13-users-list');
    const recentUsers = overview.users?.recentActiveUsers || [];
    if (!recentUsers.length) {
      usersList.appendChild(el('div', 'empty-state', 'لا يوجد مستخدمون مسجلون بعد.'));
    } else {
      for (const u of recentUsers.slice(0, 6)) {
        const row = el('div', 'p13-user-row');
        const left = el('div', 'p13-user-main');
        const dot = el('span', `p13-status-dot${u.isOnline ? ' is-on' : ''}`);
        const textWrap = el('div');
        textWrap.append(
          el('div', 'p13-user-name', `${u.displayName} (@${u.username})`),
          el('div', 'p13-user-sub', `${ROLE_LABELS[u.role] || u.role} • آخر نشاط: ${formatShortDate(u.lastActivityMs || u.lastLoginAt)}`)
        );
        left.append(dot, textWrap);
        const badge = el('span', `pill ${u.isOnline ? 'pill-green' : 'pill-sky'}`, u.isOnline ? 'متصل الآن' : `${u.activeSessions || 0} جلسة`);
        row.append(left, badge);
        usersList.appendChild(row);
      }
    }

    const devicesSubHead = el('div', 'p13-subhead', `الأجهزة المتصلة حالياً (${overview.devices?.connectedDevicesCount || 0})`);
    const devicesList = el('div', 'p13-devices-chips');
    for (const d of (overview.devices?.devices || []).slice(0, 6)) {
      const chip = el('div', 'p13-device-chip');
      chip.textContent = `${d.deviceLabel} • ${d.ip}${d.username ? ` (${d.username})` : ''}`;
      devicesList.appendChild(chip);
    }
    activeUsersPanel.append(usersList, devicesSubHead, devicesList);

    engageRow.append(topMoviesPanel, activeUsersPanel);
    container.appendChild(engageRow);

    // Row 4: Server Status (Req 7) + Movies Library Status & Rescan (Req 9, 14)
    const healthRow = el('div', 'grid-2 p13-row');

    const serverPanel = el('div', 'panel');
    serverPanel.appendChild(
      buildPanelHeader('حالة السيرفر المحلي', el('span', 'pill pill-green', `${srv.configuredHost}:${srv.port}`))
    );
    const srvGrid = el('div', 'p13-kv-grid');
    const srvPairs = [
      ['الرابط المحلي الرئيسي', srv.primaryLanUrl || '—'],
      ['النظام والمعالج', `${srv.platform || '—'} (${srv.cpuCount || 1} أنوية)`],
      ['إصدار Node.js', srv.nodeVersion || '—'],
      ['مدة التشغيل', formatUptimeArabic(srv.uptimeSeconds)],
      ['ذاكرة العملية (RSS)', `${srv.memoryRssMB || 0} MB (Heap: ${srv.memoryHeapUsedMB || 0} MB)`],
      ['ذاكرة الجهاز الكلية', `${srv.systemFreeMemGB || 0} GB متاحة من ${srv.systemTotalMemGB || 0} GB (${srv.systemMemUsedPercent || 0}%)`],
      ['البث النشط الآن', `${srv.activeStreams || 0} بث`],
      ['الطلبات / الأخطاء', `${formatNumber(srv.totalRequests)} طلب • ${formatNumber(srv.totalErrors)} خطأ • ${formatNumber(srv.blockedRequests)} محظور`]
    ];
    for (const [kLabel, vVal] of srvPairs) {
      const kv = el('div', 'p13-kv-item');
      kv.append(el('span', 'p13-kv-k', kLabel), el('strong', 'p13-kv-v', vVal));
      srvGrid.appendChild(kv);
    }
    serverPanel.appendChild(srvGrid);

    const libHealthPanel = el('div', 'panel');
    const libRescanSmall = el('button', 'btn btn-sm btn-sky', '↻ إعادة الفحص');
    libRescanSmall.type = 'button';
    libRescanSmall.addEventListener('click', () => triggerGlobalSync());
    libHealthPanel.appendChild(buildPanelHeader('حالة مكتبة الأفلام والمسارات', libRescanSmall));

    const libSummary = el('div', 'p13-lib-summary');
    libSummary.append(
      el('span', `pill ${moviesLib.healthStatus === 'healthy' ? 'pill-green' : 'pill-amber'}`, moviesLib.healthLabel || 'جاهزة'),
      el('span', 'p13-chip', `${moviesLib.totalMovies || 0} فيلم`),
      el('span', 'p13-chip', `بدون غلاف: ${moviesLib.missingPostersTotal || 0}`),
      el('span', 'p13-chip', `فحص تلقائي كل ${moviesLib.autoScanIntervalMinutes || 15} د`)
    );
    libHealthPanel.appendChild(libSummary);

    const pathsWrap = el('div', 'p13-paths-list');
    const paths = moviesLib.paths || [];
    if (!paths.length) {
      pathsWrap.appendChild(el('div', 'p13-muted-note', `المسار الرئيسي الافتراضي: ${moviesLib.moviesRootPath || 'H:\\افلام'}`));
    } else {
      for (const p of paths.slice(0, 6)) {
        const pr = el('div', 'p13-path-row');
        const info = el('div');
        info.append(
          el('div', 'p13-path-name', p.label),
          el('div', 'p13-path-disk ltr', p.diskPath)
        );
        const st = el('span', `pill ${p.exists ? 'pill-green' : 'pill-red'}`, p.exists ? 'متصل' : 'غير متاح');
        pr.append(info, st);
        pathsWrap.appendChild(pr);
      }
    }
    libHealthPanel.appendChild(pathsWrap);

    healthRow.append(serverPanel, libHealthPanel);
    container.appendChild(healthRow);

    // Row 5: Error Logs (Req 10) + Admin Operations Audit (Req 11)
    const logsRow = el('div', 'grid-2 p13-row');

    const errPanel = el('div', 'panel');
    const errMoreBtn = el('button', 'btn btn-sm btn-ghost', 'عرض السجل الكامل');
    errMoreBtn.type = 'button';
    errMoreBtn.addEventListener('click', () => {
      state.analyticsTab = 'errors';
      navigate('analytics');
    });
    errPanel.appendChild(buildPanelHeader('سجل الأخطاء والتنبيهات', errMoreBtn));
    const errList = el('div', 'p13-log-list');
    const errEntries = overview.errors?.entries || [];
    if (!errEntries.length) {
      errList.appendChild(el('div', 'p13-ok-note', 'لا توجد أخطاء مسجلة — السيرفر والمكتبة يعملان بسلاسة.'));
    } else {
      for (const e of errEntries.slice(0, 6)) {
        const row = el('div', 'p13-log-row is-err');
        row.append(
          el('div', 'p13-log-title', `[${e.source === 'scan' ? 'فحص المكتبة' : e.level}] ${e.message}`),
          el('div', 'p13-log-meta', `${e.target || e.details || ''} • ${formatShortDate(e.createdAtMs || e.createdAt)}`)
        );
        errList.appendChild(row);
      }
    }
    errPanel.appendChild(errList);

    const opsPanel = el('div', 'panel');
    const opsMoreBtn = el('button', 'btn btn-sm btn-ghost', 'عرض الكل');
    opsMoreBtn.type = 'button';
    opsMoreBtn.addEventListener('click', () => {
      state.analyticsTab = 'operations';
      navigate('analytics');
    });
    opsPanel.appendChild(buildPanelHeader('سجل العمليات الإدارية', opsMoreBtn));
    const opsList = el('div', 'p13-log-list');
    const opEntries = overview.operations?.entries || [];
    if (!opEntries.length) {
      opsList.appendChild(el('div', 'empty-state', 'لا توجد عمليات مسجلة بعد.'));
    } else {
      for (const op of opEntries.slice(0, 6)) {
        const row = el('div', 'p13-log-row');
        row.append(
          el('div', 'p13-log-title', `${op.action} — ${op.actor}`),
          el('div', 'p13-log-meta', `${op.details || ''} • ${formatShortDate(op.createdAtMs || op.createdAt)}`)
        );
        opsList.appendChild(row);
      }
    }
    opsPanel.appendChild(opsList);

    logsRow.append(errPanel, opsPanel);
    container.appendChild(logsRow);

    // Row 6: Backup Management Quick Card (Req 13) + General Settings Quick Card (Req 15)
    const controlsRow = el('div', 'grid-2 p13-row');

    const backupPanel = el('div', 'panel');
    const fullDbBtn = el('button', 'btn btn-sm btn-ghost', 'إدارة كاملة واستعادة');
    fullDbBtn.type = 'button';
    fullDbBtn.addEventListener('click', () => navigate('database'));
    backupPanel.appendChild(buildPanelHeader('إدارة النسخ الاحتياطي', fullDbBtn));

    const backupList = el('div', 'p13-log-list');
    const backups = overview.backups || [];
    if (!backups.length) {
      backupList.appendChild(el('div', 'p13-muted-note', 'لا توجد نسخ احتياطية محفوظة بعد — اضغط "نسخة احتياطية فورية" بالأعلى لإنشاء أول نسخة.'));
    } else {
      for (const b of backups.slice(0, 5)) {
        const row = el('div', 'p13-backup-row');
        const info = el('div');
        info.append(
          el('div', 'p13-path-name ltr', b.name),
          el('div', 'p13-log-meta', `${b.sizeFormatted || ''} • ${formatShortDate(b.modifiedAt)}`)
        );
        const dl = el('a', 'btn btn-sm btn-ghost', 'تنزيل');
        dl.href = `/api/admin/database/backups/${encodeURIComponent(b.name)}/download`;
        dl.download = b.name;
        row.append(info, dl);
        backupList.appendChild(row);
      }
    }
    backupPanel.appendChild(backupList);

    const settingsPanel = el('div', 'panel');
    const fullSetBtn = el('button', 'btn btn-sm btn-ghost', 'كافة الإعدادات');
    fullSetBtn.type = 'button';
    fullSetBtn.addEventListener('click', () => navigate('settings'));
    settingsPanel.appendChild(buildPanelHeader('الإعدادات العامة السريعة', fullSetBtn));

    const gs = overview.generalSettings || {};
    const form = el('form', 'p13-quick-form');

    const nameField = buildTextField('اسم الاستراحة', 'p13SiteName', gs.site_name || 'استراحة الكامل');
    const subField = buildTextField('الوصف الفرعي', 'p13SiteSub', gs.site_subtitle || '');
    const scanField = buildNumberField('فاصل الفحص التلقائي (دقائق)', 'p13AutoScanMin', gs.auto_scan_interval_minutes || 15, 1, 1440);
    const checksRow = el('div', 'p13-checks-row');
    const chkNotif = buildCheckField('الإشعارات الداخلية', 'p13NotifOn', gs.notifications_enabled !== '0');
    const chkPopups = buildCheckField('الإعلانات المنبثقة', 'p13PopupsOn', gs.popups_enabled !== '0');
    const chkChat = buildCheckField('الدردشة المحلية', 'p13ChatOn', gs.chat_enabled !== '0');
    checksRow.append(chkNotif.wrap, chkPopups.wrap, chkChat.wrap);

    const saveQuickBtn = el('button', 'btn btn-primary', 'حفظ الإعدادات العامة');
    saveQuickBtn.type = 'submit';

    form.append(nameField.wrap, subField.wrap, scanField.wrap, checksRow, saveQuickBtn);
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await api('/api/admin/settings', {
          method: 'PUT',
          body: JSON.stringify({
            settings: {
              site_name: nameField.input.value.trim() || 'استراحة الكامل',
              site_subtitle: subField.input.value.trim(),
              auto_scan_interval_minutes: String(Math.max(1, Number(scanField.input.value || 15))),
              notifications_enabled: chkNotif.input.checked ? '1' : '0',
              popups_enabled: chkPopups.input.checked ? '1' : '0',
              chat_enabled: chkChat.input.checked ? '1' : '0'
            }
          })
        });
        toast('تم حفظ الإعدادات العامة بنجاح');
      } catch (err) {
        toast(err.message || 'تعذر حفظ الإعدادات العامة', true);
      }
    });
    settingsPanel.appendChild(form);

    controlsRow.append(backupPanel, settingsPanel);
    container.appendChild(controlsRow);
  }

  function buildTextField(labelText, id, value) {
    const wrap = el('div', 'field');
    const lbl = el('label', '', labelText);
    lbl.htmlFor = id;
    const input = el('input', 'input');
    input.id = id;
    input.type = 'text';
    input.value = String(value || '');
    wrap.append(lbl, input);
    return { wrap, input };
  }

  function buildNumberField(labelText, id, value, min, max) {
    const wrap = el('div', 'field');
    const lbl = el('label', '', labelText);
    lbl.htmlFor = id;
    const input = el('input', 'input');
    input.id = id;
    input.type = 'number';
    input.min = String(min);
    input.max = String(max);
    input.value = String(value || min);
    wrap.append(lbl, input);
    return { wrap, input };
  }

  function buildCheckField(labelText, id, checked) {
    const wrap = el('label', 'p13-check-chip');
    const input = document.createElement('input');
    input.id = id;
    input.type = 'checkbox';
    input.checked = Boolean(checked);
    wrap.append(input, el('span', '', labelText));
    return { wrap, input };
  }

  // --------------------------------------------------------------------------
  // 2. Dedicated Deep-Dive Analytics, Logs & Exports View (analytics)
  // --------------------------------------------------------------------------
  async function renderAnalyticsReportsView(container, ctx, { forceRefresh = false } = {}) {
    const { api } = ctx;
    if (activeAnalyticsAbort) {
      try { activeAnalyticsAbort.abort(); } catch (_e) {}
      activeAnalyticsAbort = null;
    }
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    activeAnalyticsAbort = controller;
    const reqOpts = controller ? { signal: controller.signal } : {};

    container.textContent = '';

    const pageHead = el('div', 'page-head');
    const titleBox = el('div');
    titleBox.append(
      el('div', 'page-title', 'التقارير التفصيلية وسجلات النظام'),
      el('div', 'page-desc', 'تقارير يومية وأسبوعية وشهرية مستندة إلى بيانات فعلية مع سجل الأخطاء والعمليات الإدارية وتصدير فوري')
    );
    pageHead.appendChild(titleBox);
    container.appendChild(pageHead);

    // Sub-tabs bar
    const tabsBar = el('div', 'subtabs-bar');
    const tabs = [
      { id: 'period', label: '📊 تقارير يومي / أسبوعي / شهري' },
      { id: 'errors', label: '⚠ سجل الأخطاء الكامل' },
      { id: 'operations', label: '🛡 سجل العمليات الإدارية' },
      { id: 'devices', label: '💻 الأجهزة المتصلة والمستخدمون' }
    ];
    for (const t of tabs) {
      const b = el('button', `subtab-btn${state.analyticsTab === t.id ? ' active' : ''}`, t.label);
      b.type = 'button';
      b.addEventListener('click', () => {
        state.analyticsTab = t.id;
        renderAnalyticsReportsView(container, ctx);
      });
      tabsBar.appendChild(b);
    }
    container.appendChild(tabsBar);

    const bodyWrap = el('div');
    container.appendChild(bodyWrap);

    try {
    if (state.analyticsTab === 'period') {
      const cacheKey = `overview:${state.period}`;
      let data = !forceRefresh ? getCachedStats(cacheKey) : null;
      if (!data) {
        data = await api(`/api/admin/reports/overview?period=${encodeURIComponent(state.period)}`, reqOpts);
        setCachedStats(cacheKey, data);
      }
      if (controller && controller.signal.aborted) return;
      const rep = data.report || {};

      bodyWrap.appendChild(
        buildPeriodToolbar(
          state.period,
          () => renderAnalyticsReportsView(container, ctx, { forceRefresh: false }),
          () => {
            clearStatsCache();
            renderAnalyticsReportsView(container, ctx, { forceRefresh: true });
          }
        )
      );

      const chartPanel = el('div', 'panel p13-row');
      chartPanel.appendChild(buildPanelHeader(`الرسوم البيانية — ${rep.periodLabel || ''}`));
      chartPanel.appendChild(
        buildSvgBarChart(rep.series || [], [
          { key: 'views', label: 'المشاهدات', color: '#38bdf8' },
          { key: 'downloads', label: 'التنزيلات', color: '#10b981' },
          { key: 'adminOps', label: 'عمليات إدارية', color: '#f59e0b' },
          { key: 'newItems', label: 'محتوى جديد', color: '#ec4899' }
        ])
      );
      bodyWrap.appendChild(chartPanel);

      const tablePanel = el('div', 'panel p13-row');
      tablePanel.appendChild(buildPanelHeader('الجدول الزمني التفصيلي للفترة'));
      const tblWrap = el('div', 'table-wrap');
      const table = document.createElement('table');
      table.className = 'p13-table';
      const thead = document.createElement('thead');
      const headRow = document.createElement('tr');
      for (const h of ['الفترة', 'المشاهدات', 'التنزيلات', 'عمليات إدارية', 'تسجيلات الدخول', 'محتوى جديد', 'الدردشة']) {
        headRow.appendChild(el('th', '', h));
      }
      thead.appendChild(headRow);
      const tbody = document.createElement('tbody');
      for (const row of (rep.series || []).slice().reverse()) {
        const tr = document.createElement('tr');
        tr.append(
          el('td', '', row.label),
          el('td', '', formatNumber(row.views)),
          el('td', '', formatNumber(row.downloads)),
          el('td', '', formatNumber(row.adminOps)),
          el('td', '', formatNumber(row.logins)),
          el('td', '', formatNumber(row.newItems)),
          el('td', '', formatNumber(row.chatMessages))
        );
        tbody.appendChild(tr);
      }
      table.append(thead, tbody);
      tblWrap.appendChild(table);
      tablePanel.appendChild(tblWrap);
      bodyWrap.appendChild(tablePanel);
      return;
    }

    if (state.analyticsTab === 'errors') {
      const errData = await api(`/api/admin/reports/errors?source=${encodeURIComponent(state.errorSource)}&limit=120`);
      const filterBar = el('div', 'p13-toolbar');
      const grp = el('div', 'p13-period-group');
      for (const [id, lbl] of [['all', 'كل الأخطاء'], ['server', 'أخطاء السيرفر'], ['scan', 'أخطاء فحص المكتبة']]) {
        const b = el('button', `p13-seg-btn${state.errorSource === id ? ' active' : ''}`, lbl);
        b.type = 'button';
        b.addEventListener('click', () => {
          state.errorSource = id;
          renderAnalyticsReportsView(container, ctx);
        });
        grp.appendChild(b);
      }
      filterBar.append(
        grp,
        el('span', 'pill pill-amber', `السيرفر: ${errData.totalServerErrors || 0} • الفحص: ${errData.totalScanErrors || 0} • الحظر الأمني: ${errData.blockedSecurityRequests || 0}`)
      );
      bodyWrap.appendChild(filterBar);

      const panel = el('div', 'panel');
      const list = el('div', 'p13-log-list');
      if (!errData.entries || !errData.entries.length) {
        list.appendChild(el('div', 'p13-ok-note', 'لا توجد أخطاء في هذا القسم.'));
      } else {
        for (const e of errData.entries) {
          const r = el('div', 'p13-log-row is-err');
          r.append(
            el('div', 'p13-log-title', `[${e.source === 'scan' ? 'المكتبة' : e.level}] ${e.message}`),
            el('div', 'p13-log-meta', `${e.target || ''}${e.details ? ` — ${e.details}` : ''} • ${formatShortDate(e.createdAtMs || e.createdAt)}`)
          );
          list.appendChild(r);
        }
      }
      panel.appendChild(list);
      bodyWrap.appendChild(panel);
      return;
    }

    if (state.analyticsTab === 'operations') {
      const opsData = await api(`/api/admin/reports/operations?source=${encodeURIComponent(state.opsSource)}&limit=150`);
      const filterBar = el('div', 'p13-toolbar');
      const grp = el('div', 'p13-period-group');
      for (const [id, lbl] of [['all', 'جميع العمليات'], ['admin', 'عمليات الإدارة'], ['auth', 'الدخول والخروج'], ['moderation', 'إشراف الدردشة']]) {
        const b = el('button', `p13-seg-btn${state.opsSource === id ? ' active' : ''}`, lbl);
        b.type = 'button';
        b.addEventListener('click', () => {
          state.opsSource = id;
          renderAnalyticsReportsView(container, ctx);
        });
        grp.appendChild(b);
      }
      filterBar.append(grp, el('span', 'pill pill-sky', `${opsData.totalCount || 0} عملية`));
      bodyWrap.appendChild(filterBar);

      const panel = el('div', 'panel');
      const list = el('div', 'p13-log-list');
      if (!opsData.entries || !opsData.entries.length) {
        list.appendChild(el('div', 'empty-state', 'لا توجد عمليات مسجلة.'));
      } else {
        for (const op of opsData.entries) {
          const r = el('div', 'p13-log-row');
          r.append(
            el('div', 'p13-log-title', `${op.action} — ${op.actor}`),
            el('div', 'p13-log-meta', `${op.details || ''} • ${formatShortDate(op.createdAtMs || op.createdAt)}`)
          );
          list.appendChild(r);
        }
      }
      panel.appendChild(list);
      bodyWrap.appendChild(panel);
      return;
    }

    // Connected devices & active users tab
    const data = await api('/api/admin/reports/overview?period=day');
    const grid = el('div', 'grid-2');

    const devPanel = el('div', 'panel');
    devPanel.appendChild(buildPanelHeader(`الأجهزة المتصلة بالشبكة (${data.devices?.connectedDevicesCount || 0})`));
    const devList = el('div', 'p13-log-list');
    const devs = data.devices?.devices || [];
    if (!devs.length) {
      devList.appendChild(el('div', 'empty-state', 'لا توجد أجهزة متصلة حالياً.'));
    } else {
      for (const d of devs) {
        const row = el('div', 'p13-log-row');
        row.append(
          el('div', 'p13-log-title', `${d.deviceLabel}${d.username ? ` — ${d.username}` : ''}`),
          el('div', 'p13-log-meta', `IP: ${d.ip} • المصدر: ${d.source} • آخر ظهور: ${formatShortDate(d.lastSeenMs)}`)
        );
        devList.appendChild(row);
      }
    }
    devPanel.appendChild(devList);

    const usrPanel = el('div', 'panel');
    usrPanel.appendChild(buildPanelHeader(`المستخدمون النشطون (${data.users?.totalUsers || 0})`));
    const usrList = el('div', 'p13-users-list');
    for (const u of data.users?.recentActiveUsers || []) {
      const row = el('div', 'p13-user-row');
      const left = el('div', 'p13-user-main');
      left.append(
        el('span', `p13-status-dot${u.isOnline ? ' is-on' : ''}`),
        el('div', '', `${u.displayName} (@${u.username}) — ${ROLE_LABELS[u.role] || u.role}`)
      );
      row.append(left, el('span', 'p13-log-meta', formatShortDate(u.lastActivityMs || u.lastLoginAt)));
      usrList.appendChild(row);
    }
    usrPanel.appendChild(usrList);

    grid.append(devPanel, usrPanel);
    bodyWrap.appendChild(grid);
    } catch (err) {
      if ((controller && controller.signal.aborted) || (err && err.name === 'AbortError')) return;
      throw err;
    } finally {
      if (activeAnalyticsAbort === controller) activeAnalyticsAbort = null;
    }
  }

  window.AlkamelAdminReports = {
    renderExecutiveDashboard,
    renderAnalyticsReportsView,
    clearStatsCache,
    TYPE_LABELS
  };
})();
