'use strict';

const os = require('os');
const net = require('net');

function isUsableDisplayHost(host) {
  const h = String(host || '').trim();
  if (!h) return false;
  if (h === '0.0.0.0' || h === '::' || h === '[::]' || h.startsWith('169.254.')) return false;
  return true;
}

function formatServerUrl(host, port, suffix = '') {
  const rawHost = String(host || '').trim();
  const cleanHost = isUsableDisplayHost(rawHost) ? rawHost : '10.10.10.10';
  const cleanPort = Number(port) || 3000;
  const portPart = cleanPort === 80 ? '' : `:${cleanPort}`;
  return `http://${cleanHost}${portPart}${suffix}`;
}

function scoreLanInterface(ifaceName, address, configuredHost = '10.10.10.10') {
  const name = String(ifaceName || '').toLowerCase();
  if (address === configuredHost) return 1000;
  if (address.startsWith('169.254.')) return -1000;
  let score = 0;
  if (address.startsWith('10.10.10.')) score += 200;
  else if (address.startsWith('192.168.')) score += 100;
  else if (address.startsWith('10.')) score += 85;
  else if (/^172\.(1[6-9]|2\d|3[01])\./.test(address)) score += 60;
  else score += 10;
  if (/(wi-?fi|wlan|ethernet|lan|en0|eth0|wlp)/i.test(name)) score += 45;
  if (/(vethernet|wsl|hyper-v|vmware|virtualbox|vbox|docker|tailscale|zerotier|hamachi|loopback|tun|tap|bluetooth|npcap)/i.test(name)) {
    score -= 120;
  }
  return score;
}

function getLanAddresses(port = 3000, configuredHost = '10.10.10.10') {
  const interfaces = os.networkInterfaces();
  const list = [];
  for (const [name, entries] of Object.entries(interfaces)) {
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      const isIPv4 = entry.family === 'IPv4' || entry.family === 4;
      if (!isIPv4 || entry.internal || !entry.address || entry.address.startsWith('169.254.')) continue;
      list.push({
        interface: name,
        address: entry.address,
        url: formatServerUrl(entry.address, port),
        adminUrl: formatServerUrl(entry.address, port, '/admin'),
        sectionsUrl: formatServerUrl(entry.address, port, '/admin/sections'),
        statusUrl: formatServerUrl(entry.address, port, '/status'),
        isConfiguredHost: entry.address === configuredHost,
        score: scoreLanInterface(name, entry.address, configuredHost)
      });
    }
  }
  list.sort((a, b) => b.score - a.score || a.address.localeCompare(b.address));
  return list.map(({ interface: iface, address, url, adminUrl, sectionsUrl, statusUrl, isConfiguredHost }) => ({
    interface: iface,
    address,
    url,
    adminUrl,
    sectionsUrl,
    statusUrl,
    isConfiguredHost
  }));
}

function isAddressAssignedLocally(targetIp) {
  if (!targetIp || targetIp === '0.0.0.0' || targetIp === '::' || targetIp === '127.0.0.1' || targetIp === 'localhost') {
    return true;
  }
  const interfaces = os.networkInterfaces();
  for (const entries of Object.values(interfaces)) {
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (entry.address === targetIp) return true;
    }
  }
  return false;
}

/**
 * Resolves the safe bind address for Express listen().
 * If bindAddress is a specific IP (e.g. 10.10.10.10) that exists on a local NIC, binds to it directly.
 * If not assigned yet on the host OS and autoFallbackBind is enabled, binds to 0.0.0.0 safely.
 */
function resolveBindHost(bindAddress = '0.0.0.0', autoFallbackBind = true) {
  const requested = String(bindAddress || '0.0.0.0').trim();
  if (isAddressAssignedLocally(requested)) {
    return { bindHost: requested, fellBack: false, requested };
  }
  if (autoFallbackBind) {
    return { bindHost: '0.0.0.0', fellBack: true, requested };
  }
  return { bindHost: requested, fellBack: false, requested };
}

function pickPrimaryLanIp(configuredHost = '10.10.10.10', lanAddresses = null, port = 3000) {
  const cleanConfigured = String(configuredHost || '').trim();
  const lanList = Array.isArray(lanAddresses) ? lanAddresses : getLanAddresses(port, cleanConfigured || '10.10.10.10');
  if (isUsableDisplayHost(cleanConfigured) && cleanConfigured !== '127.0.0.1' && cleanConfigured !== 'localhost') {
    const exact = lanList.find((item) => item && item.address === cleanConfigured);
    if (exact) return exact.address;
  }
  const firstActiveLan = lanList.find((item) => item && isUsableDisplayHost(item.address) && item.address !== '127.0.0.1');
  if (firstActiveLan) return firstActiveLan.address;
  if (isUsableDisplayHost(cleanConfigured)) return cleanConfigured;
  return '127.0.0.1';
}

function buildServerAccessUrls(host, port, lanAddresses = null) {
  const cleanPort = Number(port) || 3000;
  const rawHost = String(host || '').trim();
  const lanList = Array.isArray(lanAddresses) ? lanAddresses : getLanAddresses(cleanPort, isUsableDisplayHost(rawHost) ? rawHost : '10.10.10.10');
  const cleanHost = isUsableDisplayHost(rawHost) ? rawHost : pickPrimaryLanIp('', lanList, cleanPort);
  return {
    host: cleanHost,
    port: cleanPort,
    mainUrl: formatServerUrl(cleanHost, cleanPort),
    adminUrl: formatServerUrl(cleanHost, cleanPort, '/admin'),
    sectionsUrl: formatServerUrl(cleanHost, cleanPort, '/admin/sections'),
    statusUrl: formatServerUrl(cleanHost, cleanPort, '/status'),
    localhostUrl: formatServerUrl('localhost', cleanPort),
    localhostAdminUrl: formatServerUrl('localhost', cleanPort, '/admin'),
    localhostSectionsUrl: formatServerUrl('localhost', cleanPort, '/admin/sections'),
    lanUrls: lanList
  };
}

function checkPortAvailability(port, bindAddress = '0.0.0.0', activePort = null) {
  const targetPort = Number(port);
  const resolvedBind = resolveBindHost(bindAddress, true).bindHost;

  if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) {
    return Promise.resolve({
      available: false,
      inUseBySelf: false,
      port: targetPort,
      bindHost: resolvedBind,
      reason: 'INVALID_PORT',
      message: 'رقم المنفذ غير صالح.'
    });
  }

  if (activePort !== null && activePort !== undefined && Number(activePort) === targetPort) {
    return Promise.resolve({
      available: true,
      inUseBySelf: true,
      port: targetPort,
      bindHost: resolvedBind,
      reason: 'ACTIVE_SELF',
      message: `المنفذ ${targetPort} هو المنفذ النشط حالياً لسيرفر استراحة الكامل.`
    });
  }

  return new Promise((resolve) => {
    const tester = net.createServer();
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      try { tester.close(); } catch (_e) {}
      finish({
        available: false,
        inUseBySelf: false,
        port: targetPort,
        bindHost: resolvedBind,
        reason: 'TIMEOUT',
        message: `انتهت مهلة فحص توفر المنفذ ${targetPort}.`
      });
    }, 3000);

    tester.unref();

    tester.once('error', (err) => {
      const code = err && err.code ? err.code : 'UNKNOWN';
      let message = `تعذر استخدام المنفذ ${targetPort} (${code}).`;
      if (code === 'EADDRINUSE') {
        message = `المنفذ ${targetPort} مشغول حالياً ببرنامج أو خدمة أخرى على الجهاز. اختر منفذاً آخر.`;
      } else if (code === 'EACCES') {
        message = `المنفذ ${targetPort} يتطلب صلاحيات المسؤول (Administrator) على نظام التشغيل.`;
      }
      finish({
        available: false,
        inUseBySelf: false,
        port: targetPort,
        bindHost: resolvedBind,
        reason: code,
        message
      });
    });

    tester.once('listening', () => {
      tester.close(() => {
        finish({
          available: true,
          inUseBySelf: false,
          port: targetPort,
          bindHost: resolvedBind,
          reason: 'AVAILABLE',
          message: `المنفذ ${targetPort} متاح وجاهز للتشغيل.`
        });
      });
    });

    try {
      tester.listen({ port: targetPort, host: resolvedBind, exclusive: true });
    } catch (err) {
      finish({
        available: false,
        inUseBySelf: false,
        port: targetPort,
        bindHost: resolvedBind,
        reason: err.code || 'LISTEN_ERROR',
        message: `تعذر فحص المنفذ ${targetPort}: ${err.message}`
      });
    }
  });
}

module.exports = {
  isUsableDisplayHost,
  formatServerUrl,
  getLanAddresses,
  pickPrimaryLanIp,
  isAddressAssignedLocally,
  resolveBindHost,
  buildServerAccessUrls,
  checkPortAvailability
};
