'use strict';

(() => {
  const THEME_KEY = 'alkamel_magazine_theme';
  let autoRefresh = true;
  let timerId = null;

  const el = {
    metaThemeColor: document.getElementById('metaThemeColor'),
    themeToggleBtn: document.getElementById('themeToggleBtn'),
    themeIconSun: document.getElementById('themeIconSun'),
    themeIconMoon: document.getElementById('themeIconMoon'),
    statusBadge: document.getElementById('statusBadge'),
    statusBadgeText: document.getElementById('statusBadgeText'),
    statusUpdatedAt: document.getElementById('statusUpdatedAt'),
    refreshBtn: document.getElementById('refreshBtn'),
    autoRefreshBtn: document.getElementById('autoRefreshBtn'),
    kpiServerUrl: document.getElementById('kpiServerUrl'),
    kpiBindInfo: document.getElementById('kpiBindInfo'),
    kpiUptime: document.getElementById('kpiUptime'),
    kpiRuntimeMode: document.getElementById('kpiRuntimeMode'),
    kpiConnections: document.getElementById('kpiConnections'),
    kpiStreams: document.getElementById('kpiStreams'),
    kpiDbStatus: document.getElementById('kpiDbStatus'),
    kpiRequests: document.getElementById('kpiRequests'),
    networkDetails: document.getElementById('networkDetails'),
    capabilitiesDetails: document.getElementById('capabilitiesDetails'),
    systemDetails: document.getElementById('systemDetails'),
    logsDetails: document.getElementById('logsDetails'),
    logsFilesList: document.getElementById('logsFilesList')
  };

  function applyTheme(theme, persist = false) {
    const normalized = theme === 'light' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', normalized);
    if (el.metaThemeColor) {
      el.metaThemeColor.setAttribute('content', normalized === 'light' ? '#f4f7fb' : '#080d18');
    }
    el.themeIconSun.classList.toggle('hidden', normalized === 'light');
    el.themeIconMoon.classList.toggle('hidden', normalized !== 'light');
    if (persist) {
      try { localStorage.setItem(THEME_KEY, normalized); } catch (_e) { /* ignore */ }
    }
  }

  function formatDuration(totalSec) {
    const s = Math.max(0, Number(totalSec || 0));
    const days = Math.floor(s / 86400);
    const hrs = Math.floor((s % 86400) / 3600);
    const mins = Math.floor((s % 3600) / 60);
    const secs = s % 60;
    const parts = [];
    if (days > 0) parts.push(`${days} يوم`);
    if (hrs > 0) parts.push(`${hrs} س`);
    if (mins > 0) parts.push(`${mins} د`);
    parts.push(`${secs} ث`);
    return parts.join(' ');
  }

  function formatBytes(bytes) {
    const n = Number(bytes || 0);
    if (n <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB'];
    let idx = 0;
    let v = n;
    while (v >= 1024 && idx < units.length - 1) {
      v /= 1024;
      idx += 1;
    }
    return `${v >= 100 || idx === 0 ? Math.round(v) : v.toFixed(1)} ${units[idx]}`;
  }

  function appendKvRow(container, keyText, valText, opts = {}) {
    const row = document.createElement('div');
    row.className = 'kv-row';
    const k = document.createElement('span');
    k.className = 'kv-key';
    k.textContent = keyText;

    const v = document.createElement('span');
    v.className = opts.badge ? 'check-badge' : `kv-val${opts.mono ? ' mono' : ''}`;
    v.textContent = valText;

    row.append(k, v);
    container.appendChild(row);
  }

  async function refreshStatus() {
    try {
      const res = await fetch('/api/status', { headers: { Accept: 'application/json' }, cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();

      el.statusBadge.classList.remove('is-offline');
      el.statusBadgeText.textContent = 'السيرفر متصل ويعمل بكفاءة';
      el.statusUpdatedAt.textContent = `آخر تحديث: ${new Date().toLocaleTimeString('ar-EG')}`;

      el.kpiServerUrl.textContent = data.network?.configuredUrl || 'http://10.10.10.10:3000';
      el.kpiBindInfo.textContent = `الاستماع: ${data.network?.bindHost}:${data.network?.port}`;
      el.kpiUptime.textContent = formatDuration(data.system?.uptimeSeconds);
      el.kpiRuntimeMode.textContent = `${data.app?.runtimeMode || 'Node.js'} • ${data.system?.nodeVersion || ''}`;

      const activeConn = Number(data.concurrency?.activeConnections || 0);
      const uniqueDevs = Number(data.concurrency?.recentUniqueDevices || 0);
      el.kpiConnections.textContent = `${activeConn} اتصال (${uniqueDevs} جهاز)`;
      el.kpiStreams.textContent = `بثوث نشطة: ${data.concurrency?.activeStreams || 0} • الحد الأقصى: ${data.concurrency?.maxConnections || 200}`;

      el.kpiDbStatus.textContent = data.storage?.databaseReady
        ? `جاهزة (${data.storage?.databaseSizeFormatted || '0 B'})`
        : 'غير متاحة';
      el.kpiRequests.textContent = `الطلبات: ${data.logs?.totalRequests || 0} • الأخطاء: ${data.logs?.totalErrors || 0}`;

      // Network Panel
      el.networkDetails.replaceChildren();
      appendKvRow(el.networkDetails, 'العنوان الرئيسي', data.network?.configuredHost || '10.10.10.10', { mono: true });
      appendKvRow(el.networkDetails, 'المنفذ (TCP)', String(data.network?.port || 3000), { mono: true });
      appendKvRow(el.networkDetails, 'عنوان الاستماع الفعلي', data.network?.bindHost || '—', { mono: true });
      appendKvRow(el.networkDetails, 'سياسة المنافذ', 'منفذ واحد فقط (بدون خدمات إضافية)', { badge: true });
      if (Array.isArray(data.network?.lanAddresses) && data.network.lanAddresses.length > 0) {
        data.network.lanAddresses.slice(0, 3).forEach((lan) => {
          appendKvRow(el.networkDetails, `واجهة ${lan.interface}`, lan.url, { mono: true });
        });
      }

      // Capabilities & Security Panel
      el.capabilitiesDetails.replaceChildren();
      appendKvRow(el.capabilitiesDetails, 'JSON عربي بترميز UTF-8', data.capabilities?.utf8ArabicJson ? 'مفعّل' : 'معطّل', { badge: true });
      appendKvRow(el.capabilitiesDetails, 'دعم HTTP Range للفيديو', data.capabilities?.httpRangeRequests ? 'مفعّل (206)' : 'معطّل', { badge: true });
      appendKvRow(el.capabilitiesDetails, 'حماية المسارات (Path Traversal)', data.capabilities?.pathTraversalProtection ? 'محمي' : 'غير محمي', { badge: true });
      appendKvRow(el.capabilitiesDetails, 'منع ملفات نظام Windows', data.capabilities?.windowsSystemPathProtection ? 'محمي' : 'غير محمي', { badge: true });
      appendKvRow(el.capabilitiesDetails, 'الوسائط المدعومة', 'صور • فيديو • صوت • مستندات • مقالات');

      // System & Library Panel
      el.systemDetails.replaceChildren();
      const c = data.storage?.libraryCounts || {};
      const perf = data.performance || {};
      const activeTasks = perf.activeTasks || {};
      appendKvRow(el.systemDetails, 'اسم الجهاز / النظام', `${data.system?.hostname || '—'} (${data.system?.platform || ''}/${data.system?.arch || ''})`);
      appendKvRow(el.systemDetails, 'متوسط زمن استجابة API', `${perf.avgResponseTimeMs ?? 0} ms (P95: ${perf.p95ResponseTimeMs ?? 0} ms)`);
      appendKvRow(el.systemDetails, 'المهام الخلفية النشطة', `${activeTasks.total ?? 0} مهمة نشطة (فحص: ${activeTasks.diskScan ?? 0} • صور: ${activeTasks.posterFetch ?? 0} • استعادة: ${activeTasks.restore ?? 0})`);
      appendKvRow(el.systemDetails, 'ذاكرة السيرفر (RSS / Heap)', `${data.system?.memoryRssMb || 0} MB / ${data.system?.memoryHeapUsedMb || 0} MB`);
      appendKvRow(el.systemDetails, 'الذاكرة المتاحة بالنظام', `${data.system?.freeSystemMemoryGb || 0} / ${data.system?.totalSystemMemoryGb || 0} GB`);
      appendKvRow(el.systemDetails, 'الأقسام والمجلدات', `${c.sections || 0} قسم • ${c.folders || 0} مجلد`);
      appendKvRow(el.systemDetails, 'الملفات المفهرسة', `${c.videos || 0} فيديو • ${c.audios || 0} صوت • ${c.articles || 0} مقالة • ${c.downloads || 0} مستند/ملف`);

      // Logs Panel
      el.logsDetails.replaceChildren();
      appendKvRow(el.logsDetails, 'عدد ملفات السجل', String(data.logs?.fileCount || 0));
      appendKvRow(el.logsDetails, 'حجم السجلات', formatBytes(data.logs?.totalBytes || 0));
      appendKvRow(el.logsDetails, 'محاولات الوصول الممنوعة', String(data.logs?.blockedRequests || 0));
      appendKvRow(el.logsDetails, 'الأخطاء المسجلة', String(data.logs?.totalErrors || 0));

      el.logsFilesList.replaceChildren();
      const files = Array.isArray(data.logs?.latestFiles) ? data.logs.latestFiles : [];
      files.forEach((f) => {
        const item = document.createElement('div');
        item.className = 'log-file-item';
        const name = document.createElement('span');
        name.className = 'log-file-name';
        name.textContent = f.name;
        const sz = document.createElement('span');
        sz.textContent = formatBytes(f.sizeBytes);
        item.append(name, sz);
        el.logsFilesList.appendChild(item);
      });
    } catch (_err) {
      el.statusBadge.classList.add('is-offline');
      el.statusBadgeText.textContent = 'تعذر الاتصال بالسيرفر المحلي';
    }
  }

  function scheduleRefresh() {
    clearInterval(timerId);
    if (autoRefresh) {
      timerId = setInterval(() => {
        if (!document.hidden) refreshStatus();
      }, 8000);
    }
  }

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && autoRefresh) refreshStatus();
  });

  document.addEventListener('DOMContentLoaded', () => {
    let savedTheme = 'dark';
    try { savedTheme = localStorage.getItem(THEME_KEY) || 'dark'; } catch (_e) { /* ignore */ }
    applyTheme(savedTheme, false);

    el.themeToggleBtn.addEventListener('click', () => {
      const cur = document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
      applyTheme(cur === 'light' ? 'dark' : 'light', true);
    });

    el.refreshBtn.addEventListener('click', refreshStatus);
    el.autoRefreshBtn.addEventListener('click', () => {
      autoRefresh = !autoRefresh;
      el.autoRefreshBtn.setAttribute('aria-pressed', String(autoRefresh));
      el.autoRefreshBtn.textContent = autoRefresh ? 'تحديث تلقائي: مفعّل (8ث)' : 'تحديث تلقائي: متوقف';
      scheduleRefresh();
    });

    refreshStatus();
    scheduleRefresh();
  });
})();
