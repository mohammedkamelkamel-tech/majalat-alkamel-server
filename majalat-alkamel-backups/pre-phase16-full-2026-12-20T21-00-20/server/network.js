'use strict';

const os = require('os');

function formatServerUrl(host, port, suffix = '') {
  const cleanHost = String(host || '10.10.10.10').trim();
  const cleanPort = Number(port) || 8080;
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

function getLanAddresses(port = 8080, configuredHost = '10.10.10.10') {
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
        isConfiguredHost: entry.address === configuredHost,
        score: scoreLanInterface(name, entry.address, configuredHost)
      });
    }
  }
  list.sort((a, b) => b.score - a.score || a.address.localeCompare(b.address));
  return list.map(({ interface: iface, address, url, adminUrl, isConfiguredHost }) => ({
    interface: iface,
    address,
    url,
    adminUrl,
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

module.exports = {
  formatServerUrl,
  getLanAddresses,
  isAddressAssignedLocally,
  resolveBindHost
};
