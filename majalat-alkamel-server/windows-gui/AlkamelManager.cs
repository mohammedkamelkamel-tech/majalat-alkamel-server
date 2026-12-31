using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.IO.Compression;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Reflection;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;

namespace AlkamelStrahaSingleExe
{
    internal sealed class NicOption
    {
        public string Ip { get; set; }
        public string BindAddress { get; set; }
        public string Label { get; set; }
        public string InterfaceName { get; set; }
        public bool IsPhysical { get; set; }
        public bool IsEthernet { get; set; }
        public bool IsWifi { get; set; }
        public bool IsAllInterfaces { get; set; }
        public int PriorityScore { get; set; }
        public override string ToString() { return Label; }
    }

    internal sealed class EmbeddedEngineLaunchInfo
    {
        public string ExecutablePath { get; set; }
        public string ScriptPath { get; set; }
        public string RuntimeCacheDir { get; set; }
        public bool IsNodeScript { get; set; }
        public string ModeLabel { get; set; }

        public string BuildArguments(int port, string[] extraArgs)
        {
            List<string> parts = new List<string>();
            if (IsNodeScript && !string.IsNullOrEmpty(ScriptPath))
            {
                parts.Add("\"" + ScriptPath + "\"");
            }

            bool hasPortArg = false;
            if (extraArgs != null)
            {
                for (int i = 0; i < extraArgs.Length; i++)
                {
                    string a = extraArgs[i] ?? "";
                    if (a.Equals("--setup-firewall", StringComparison.OrdinalIgnoreCase))
                    {
                        continue;
                    }
                    if (a.Equals("--engine-path", StringComparison.OrdinalIgnoreCase))
                    {
                        i++;
                        continue;
                    }
                    if (a.Equals("--port", StringComparison.OrdinalIgnoreCase) ||
                        a.Equals("-p", StringComparison.OrdinalIgnoreCase) ||
                        a.StartsWith("--port=", StringComparison.OrdinalIgnoreCase))
                    {
                        hasPortArg = true;
                    }
                    parts.Add(a.Contains(" ") ? "\"" + a + "\"" : a);
                }
            }

            if (port > 0 && !hasPortArg)
            {
                parts.Add("--port");
                parts.Add(port.ToString());
            }

            return string.Join(" ", parts.ToArray());
        }
    }

    internal static class EmbeddedServerRuntime
    {
        private const string PkgResourceName = "alkamel-engine.exe.gz";
        private const string PortableZipResourceName = "alkamel-portable-bundle.zip";
        private const string HashResourceName = "alkamel-engine.sha256";
        private const string StampFileName = ".ready.sha256";
        private const string StableEngineFolderName = "engine";
        private const string StablePortableFolderName = "portable";
        private const string EngineExecutableName = "alkamel-engine.exe";

        public static string GetCacheRootDirectory()
        {
            string[] roots =
            {
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                Path.GetTempPath()
            };

            foreach (string root in roots)
            {
                if (string.IsNullOrEmpty(root)) continue;
                try
                {
                    string candidate = Path.Combine(Path.Combine(root, "AlkamelStraha"), "runtime");
                    if (!Directory.Exists(candidate)) Directory.CreateDirectory(candidate);
                    string probe = Path.Combine(candidate, ".write-probe-" + Process.GetCurrentProcess().Id);
                    File.WriteAllText(probe, "ok");
                    try { File.Delete(probe); } catch { }
                    return candidate;
                }
                catch { }
            }

            string fallback = Path.Combine(Path.GetTempPath(), "AlkamelStrahaRuntime");
            if (!Directory.Exists(fallback)) Directory.CreateDirectory(fallback);
            return fallback;
        }

        public static string GetStableEngineExecutablePath()
        {
            string cacheRoot = GetCacheRootDirectory();
            Assembly asm = Assembly.GetExecutingAssembly();
            bool hasPkg = asm.GetManifestResourceInfo(PkgResourceName) != null;
            bool hasPortable = asm.GetManifestResourceInfo(PortableZipResourceName) != null;
            if (!hasPkg && hasPortable)
            {
                return Path.Combine(Path.Combine(Path.Combine(cacheRoot, StablePortableFolderName), "runtime"), "node.exe");
            }
            return Path.Combine(Path.Combine(cacheRoot, StableEngineFolderName), EngineExecutableName);
        }

        public static string GetAppDataDirectory()
        {
            try
            {
                string local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
                if (!string.IsNullOrEmpty(local))
                {
                    string dir = Path.Combine(local, "AlkamelStraha");
                    if (!Directory.Exists(dir)) Directory.CreateDirectory(dir);
                    return dir;
                }
            }
            catch { }

            string tmp = Path.Combine(Path.GetTempPath(), "AlkamelStraha");
            try
            {
                if (!Directory.Exists(tmp)) Directory.CreateDirectory(tmp);
            }
            catch { }
            return tmp;
        }

        private static string ReadEmbeddedHash(Assembly asm)
        {
            try
            {
                using (Stream s = asm.GetManifestResourceStream(HashResourceName))
                {
                    if (s != null)
                    {
                        using (StreamReader sr = new StreamReader(s, Encoding.UTF8))
                        {
                            string raw = (sr.ReadToEnd() ?? "").Trim().ToLowerInvariant();
                            string clean = Regex.Replace(raw, "[^a-f0-9]", "");
                            if (clean.Length >= 12) return clean;
                        }
                    }
                }
            }
            catch { }

            try
            {
                string exePath = Application.ExecutablePath;
                if (!string.IsNullOrEmpty(exePath) && File.Exists(exePath))
                {
                    FileInfo fi = new FileInfo(exePath);
                    return "v" + fi.Length.ToString("x") + "_" + fi.LastWriteTimeUtc.Ticks.ToString("x");
                }
            }
            catch { }

            return "default_runtime";
        }

        public static bool HasEmbeddedServer()
        {
            Assembly asm = Assembly.GetExecutingAssembly();
            return asm.GetManifestResourceInfo(PkgResourceName) != null ||
                   asm.GetManifestResourceInfo(PortableZipResourceName) != null;
        }

        private static void TryStopStaleEngineAtPath(string targetExePath)
        {
            if (string.IsNullOrEmpty(targetExePath)) return;
            try
            {
                string normalizedTarget = Path.GetFullPath(targetExePath);
                string procName = Path.GetFileNameWithoutExtension(targetExePath);
                Process[] procs = Process.GetProcessesByName(procName);
                for (int i = 0; i < procs.Length; i++)
                {
                    Process p = procs[i];
                    try
                    {
                        string pPath = null;
                        try { pPath = p.MainModule != null ? p.MainModule.FileName : null; } catch { }
                        if (!string.IsNullOrEmpty(pPath) &&
                            Path.GetFullPath(pPath).Equals(normalizedTarget, StringComparison.OrdinalIgnoreCase))
                        {
                            p.Kill();
                            p.WaitForExit(2500);
                        }
                    }
                    catch { }
                    finally
                    {
                        try { p.Dispose(); } catch { }
                    }
                }
            }
            catch { }
        }

        private static void CleanupOldCacheFolders(string cacheRoot, string activeFolderName)
        {
            try
            {
                if (!Directory.Exists(cacheRoot)) return;
                foreach (string dir in Directory.GetDirectories(cacheRoot))
                {
                    string name = Path.GetFileName(dir) ?? "";
                    if (name.Equals(activeFolderName, StringComparison.OrdinalIgnoreCase)) continue;
                    if (name.Equals(StableEngineFolderName, StringComparison.OrdinalIgnoreCase)) continue;
                    if (name.Equals(StablePortableFolderName, StringComparison.OrdinalIgnoreCase)) continue;
                    try { Directory.Delete(dir, true); } catch { }
                }
            }
            catch { }
        }

        public static EmbeddedEngineLaunchInfo EnsureEngineReady(out string errorMsg)
        {
            errorMsg = null;
            Assembly asm = Assembly.GetExecutingAssembly();
            bool hasPkg = asm.GetManifestResourceInfo(PkgResourceName) != null;
            bool hasPortable = asm.GetManifestResourceInfo(PortableZipResourceName) != null;

            if (!hasPkg && !hasPortable)
            {
                errorMsg = "النسخة الحالية من Alkamel-Straha.exe لا تحتوي على محرك السيرفر المدمج. يرجى إعادة البناء عبر npm run build:exe:ci أو GitHub Actions.";
                return null;
            }

            string fullHash = ReadEmbeddedHash(asm);
            string cacheRoot = GetCacheRootDirectory();
            // Fixed stable extraction folder so Windows Defender Firewall rules stay valid across restarts and updates
            string runtimeDir = Path.Combine(cacheRoot, hasPkg ? StableEngineFolderName : StablePortableFolderName);
            string stampPath = Path.Combine(runtimeDir, StampFileName);

            Mutex mutex = null;
            bool lockTaken = false;
            try
            {
                mutex = new Mutex(false, "Local\\AlkamelStrahaRuntime_Engine");
                try
                {
                    lockTaken = mutex.WaitOne(TimeSpan.FromSeconds(45));
                }
                catch (AbandonedMutexException)
                {
                    lockTaken = true;
                }

                if (hasPkg)
                {
                    string engineExe = Path.Combine(runtimeDir, EngineExecutableName);
                    if (File.Exists(engineExe) && File.Exists(stampPath))
                    {
                        try
                        {
                            string existingStamp = (File.ReadAllText(stampPath, Encoding.UTF8) ?? "").Trim();
                            if (existingStamp.Equals(fullHash, StringComparison.OrdinalIgnoreCase) &&
                                new FileInfo(engineExe).Length > 1024 * 1024)
                            {
                                CleanupOldCacheFolders(cacheRoot, StableEngineFolderName);
                                return new EmbeddedEngineLaunchInfo
                                {
                                    ExecutablePath = engineExe,
                                    RuntimeCacheDir = runtimeDir,
                                    IsNodeScript = false,
                                    ModeLabel = "محرك مدمج بالكامل (Single EXE)"
                                };
                            }
                        }
                        catch { }
                    }

                    if (!Directory.Exists(runtimeDir)) Directory.CreateDirectory(runtimeDir);
                    string tmpExe = engineExe + ".tmp." + Process.GetCurrentProcess().Id;
                    try
                    {
                        using (Stream resStream = asm.GetManifestResourceStream(PkgResourceName))
                        using (GZipStream gz = new GZipStream(resStream, CompressionMode.Decompress))
                        using (FileStream fsOut = new FileStream(tmpExe, FileMode.Create, FileAccess.Write, FileShare.None))
                        {
                            gz.CopyTo(fsOut);
                        }

                        if (File.Exists(engineExe))
                        {
                            try
                            {
                                File.Delete(engineExe);
                            }
                            catch
                            {
                                TryStopStaleEngineAtPath(engineExe);
                                for (int attempt = 0; attempt < 3 && File.Exists(engineExe); attempt++)
                                {
                                    Thread.Sleep(250);
                                    try { File.Delete(engineExe); } catch { }
                                }
                            }
                        }

                        if (!File.Exists(engineExe))
                        {
                            File.Move(tmpExe, engineExe);
                            File.WriteAllText(stampPath, fullHash, new UTF8Encoding(false));
                        }
                        else
                        {
                            try { File.Delete(tmpExe); } catch { }
                        }

                        CleanupOldCacheFolders(cacheRoot, StableEngineFolderName);
                    }
                    catch (Exception ex)
                    {
                        try { if (File.Exists(tmpExe)) File.Delete(tmpExe); } catch { }
                        errorMsg = "تعذر تجهيز المحرك المدمج داخل Alkamel-Straha.exe:\n" + ex.Message;
                        return null;
                    }

                    return new EmbeddedEngineLaunchInfo
                    {
                        ExecutablePath = engineExe,
                        RuntimeCacheDir = runtimeDir,
                        IsNodeScript = false,
                        ModeLabel = "محرك مدمج بالكامل (Single EXE)"
                    };
                }
                else
                {
                    string nodeExe = Path.Combine(Path.Combine(runtimeDir, "runtime"), "node.exe");
                    string serverJs = Path.Combine(runtimeDir, "server.js");

                    if (File.Exists(nodeExe) && File.Exists(serverJs) && File.Exists(stampPath))
                    {
                        try
                        {
                            string existingStamp = (File.ReadAllText(stampPath, Encoding.UTF8) ?? "").Trim();
                            if (existingStamp.Equals(fullHash, StringComparison.OrdinalIgnoreCase))
                            {
                                CleanupOldCacheFolders(cacheRoot, StablePortableFolderName);
                                return new EmbeddedEngineLaunchInfo
                                {
                                    ExecutablePath = nodeExe,
                                    ScriptPath = serverJs,
                                    RuntimeCacheDir = runtimeDir,
                                    IsNodeScript = true,
                                    ModeLabel = "محرك Node.js مدمج بالكامل (Single EXE)"
                                };
                            }
                        }
                        catch { }
                    }

                    string stagingDir = runtimeDir + ".staging." + Process.GetCurrentProcess().Id;
                    string tempZip = Path.Combine(cacheRoot, "bundle-" + Process.GetCurrentProcess().Id + ".zip");
                    try
                    {
                        if (Directory.Exists(stagingDir)) Directory.Delete(stagingDir, true);
                        Directory.CreateDirectory(stagingDir);

                        using (Stream resStream = asm.GetManifestResourceStream(PortableZipResourceName))
                        using (FileStream fsZip = new FileStream(tempZip, FileMode.Create, FileAccess.Write, FileShare.None))
                        {
                            resStream.CopyTo(fsZip);
                        }

                        ZipFile.ExtractToDirectory(tempZip, stagingDir);
                        try { File.Delete(tempZip); } catch { }

                        if (Directory.Exists(runtimeDir))
                        {
                            try
                            {
                                Directory.Delete(runtimeDir, true);
                            }
                            catch
                            {
                                TryStopStaleEngineAtPath(nodeExe);
                                Thread.Sleep(300);
                                try { Directory.Delete(runtimeDir, true); } catch { }
                            }
                        }
                        if (!Directory.Exists(runtimeDir))
                        {
                            Directory.Move(stagingDir, runtimeDir);
                        }
                        else
                        {
                            runtimeDir = stagingDir;
                            stampPath = Path.Combine(runtimeDir, StampFileName);
                            nodeExe = Path.Combine(Path.Combine(runtimeDir, "runtime"), "node.exe");
                            serverJs = Path.Combine(runtimeDir, "server.js");
                        }

                        File.WriteAllText(stampPath, fullHash, new UTF8Encoding(false));
                        CleanupOldCacheFolders(cacheRoot, Path.GetFileName(runtimeDir));
                    }
                    catch (Exception ex)
                    {
                        try { if (File.Exists(tempZip)) File.Delete(tempZip); } catch { }
                        try { if (Directory.Exists(stagingDir)) Directory.Delete(stagingDir, true); } catch { }
                        errorMsg = "تعذر فك حزمة الخادم المدمجة داخل Alkamel-Straha.exe:\n" + ex.Message;
                        return null;
                    }

                    if (!File.Exists(nodeExe) || !File.Exists(serverJs))
                    {
                        errorMsg = "فشل التحقق من ملفات الخادم المدمجة بعد التجهيز.";
                        return null;
                    }

                    return new EmbeddedEngineLaunchInfo
                    {
                        ExecutablePath = nodeExe,
                        ScriptPath = serverJs,
                        RuntimeCacheDir = runtimeDir,
                        IsNodeScript = true,
                        ModeLabel = "محرك Node.js مدمج بالكامل (Single EXE)"
                    };
                }
            }
            finally
            {
                if (lockTaken && mutex != null)
                {
                    try { mutex.ReleaseMutex(); } catch { }
                }
                if (mutex != null)
                {
                    try { mutex.Dispose(); } catch { }
                }
            }
        }
    }

    internal static class NetworkInterfaceHelper
    {
        private static readonly string[] VirtualOrVpnKeywords =
        {
            "virtual", "vmware", "vbox", "virtualbox", "hyper-v", "vethernet",
            "wsl", "vpn", "tap-", "tap ", "wintun", "wireguard", "openvpn",
            "zerotier", "tailscale", "hamachi", "radmin", "bluetooth", "npcap",
            "loopback", "pseudo", "teredo", "isatap", "6to4", "docker", "podman",
            "wi-fi direct", "wifi direct", "hotspot", "softether", "nordlynx",
            "proton", "cloudflare", "warp", "anyconnect", "fortinet", "pulse secure",
            "check point", "globalprotect", "wan miniport", "ras async", "km-test"
        };

        public static bool IsValidLanIpv4(string ip)
        {
            if (string.IsNullOrEmpty(ip)) return false;
            string clean = ip.Trim();
            if (clean == "0.0.0.0" || clean == "127.0.0.1" || clean.StartsWith("169.254.")) return false;

            IPAddress parsed;
            if (!IPAddress.TryParse(clean, out parsed)) return false;
            if (parsed.AddressFamily != AddressFamily.InterNetwork) return false;

            byte[] b = parsed.GetAddressBytes();
            if (b.Length != 4) return false;
            if (b[0] == 0) return false;
            if (b[0] == 127) return false;
            if (b[0] == 169 && b[1] == 254) return false;
            if (b[0] >= 224) return false;
            return true;
        }

        public static bool IsVirtualOrVpnInterface(NetworkInterface ni)
        {
            if (ni == null) return true;
            if (ni.NetworkInterfaceType == NetworkInterfaceType.Loopback ||
                ni.NetworkInterfaceType == NetworkInterfaceType.Tunnel ||
                ni.NetworkInterfaceType == NetworkInterfaceType.Ppp)
            {
                return true;
            }

            string combined = ((ni.Name ?? "") + " " + (ni.Description ?? "")).ToLowerInvariant();
            for (int i = 0; i < VirtualOrVpnKeywords.Length; i++)
            {
                if (combined.IndexOf(VirtualOrVpnKeywords[i], StringComparison.OrdinalIgnoreCase) >= 0)
                {
                    return true;
                }
            }
            return false;
        }

        private static bool IsEthernetType(NetworkInterfaceType t)
        {
            return t == NetworkInterfaceType.Ethernet ||
                   t == NetworkInterfaceType.GigabitEthernet ||
                   t == NetworkInterfaceType.FastEthernetT ||
                   t == NetworkInterfaceType.FastEthernetFx ||
                   t == NetworkInterfaceType.Ethernet3Megabit;
        }

        private static bool IsPrivateLanIpv4(string ip)
        {
            IPAddress parsed;
            if (!IPAddress.TryParse(ip, out parsed) || parsed.AddressFamily != AddressFamily.InterNetwork) return false;
            byte[] b = parsed.GetAddressBytes();
            if (b[0] == 10) return true;
            if (b[0] == 192 && b[1] == 168) return true;
            if (b[0] == 172 && b[1] >= 16 && b[1] <= 31) return true;
            return false;
        }

        private static bool HasValidIpv4Gateway(IPInterfaceProperties props)
        {
            if (props == null || props.GatewayAddresses == null) return false;
            try
            {
                foreach (GatewayIPAddressInformation gw in props.GatewayAddresses)
                {
                    if (gw != null && gw.Address != null &&
                        gw.Address.AddressFamily == AddressFamily.InterNetwork &&
                        IsValidLanIpv4(gw.Address.ToString()))
                    {
                        return true;
                    }
                }
            }
            catch { }
            return false;
        }

        public static string FormatMac(string raw)
        {
            if (string.IsNullOrEmpty(raw) || raw.Length < 12) return "";
            StringBuilder sb = new StringBuilder();
            for (int i = 0; i < 12; i += 2)
            {
                if (i > 0) sb.Append(':');
                sb.Append(raw.Substring(i, 2).ToLowerInvariant());
            }
            return sb.ToString();
        }

        public static List<NicOption> DiscoverActiveNicOptions(string preferredSavedIp)
        {
            List<NicOption> physicalList = new List<NicOption>();
            List<NicOption> virtualList = new List<NicOption>();
            HashSet<string> seenIps = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

            try
            {
                foreach (NetworkInterface ni in NetworkInterface.GetAllNetworkInterfaces())
                {
                    if (ni.OperationalStatus != OperationalStatus.Up) continue;
                    if (ni.NetworkInterfaceType == NetworkInterfaceType.Loopback) continue;

                    bool isVirtual = IsVirtualOrVpnInterface(ni);
                    bool isEthernet = !isVirtual && IsEthernetType(ni.NetworkInterfaceType);
                    bool isWifi = !isVirtual && ni.NetworkInterfaceType == NetworkInterfaceType.Wireless80211;
                    string macRaw = ni.GetPhysicalAddress() != null ? ni.GetPhysicalAddress().ToString() : "";
                    string macFormatted = FormatMac(macRaw);

                    IPInterfaceProperties props = null;
                    try { props = ni.GetIPProperties(); } catch { continue; }
                    if (props == null) continue;
                    bool hasGateway = HasValidIpv4Gateway(props);

                    foreach (UnicastIPAddressInformation ua in props.UnicastAddresses)
                    {
                        if (ua == null || ua.Address == null) continue;
                        if (ua.Address.AddressFamily != AddressFamily.InterNetwork) continue;
                        string ip = ua.Address.ToString();
                        if (!IsValidLanIpv4(ip)) continue;
                        if (!seenIps.Add(ip)) continue;

                        int score = 0;
                        if (!isVirtual)
                        {
                            if (isEthernet) score += 500;
                            else if (isWifi) score += 420;
                            else score += 300;
                        }
                        else
                        {
                            score -= 300;
                        }
                        if (hasGateway) score += 100;
                        if (IsPrivateLanIpv4(ip)) score += 60;
                        if (ip.StartsWith("10.10.10.")) score += 20;

                        string typeTag = isEthernet ? "Ethernet" : (isWifi ? "Wi-Fi" : (isVirtual ? "Virtual/VPN" : "LAN"));
                        string label = string.IsNullOrEmpty(macFormatted)
                            ? ip + "  [" + typeTag + "]  (" + ni.Name + ")"
                            : ip + "  [" + typeTag + "]  (" + ni.Name + " - " + macFormatted + ")";

                        NicOption opt = new NicOption
                        {
                            Ip = ip,
                            BindAddress = ip,
                            Label = label,
                            InterfaceName = ni.Name,
                            IsPhysical = !isVirtual,
                            IsEthernet = isEthernet,
                            IsWifi = isWifi,
                            IsAllInterfaces = false,
                            PriorityScore = score
                        };

                        if (!isVirtual) physicalList.Add(opt);
                        else virtualList.Add(opt);
                    }
                }
            }
            catch { }

            Comparison<NicOption> cmp = delegate(NicOption a, NicOption b)
            {
                int diff = b.PriorityScore.CompareTo(a.PriorityScore);
                if (diff != 0) return diff;
                return string.Compare(a.Ip, b.Ip, StringComparison.OrdinalIgnoreCase);
            };
            physicalList.Sort(cmp);
            virtualList.Sort(cmp);

            List<NicOption> result = new List<NicOption>();
            if (physicalList.Count > 0)
            {
                result.AddRange(physicalList);
                // If user explicitly saved an active virtual/VPN IP earlier, preserve it as selectable
                if (IsValidLanIpv4(preferredSavedIp))
                {
                    for (int i = 0; i < virtualList.Count; i++)
                    {
                        if (virtualList[i].Ip.Equals(preferredSavedIp, StringComparison.OrdinalIgnoreCase))
                        {
                            result.Add(virtualList[i]);
                            break;
                        }
                    }
                }
            }
            else
            {
                result.AddRange(virtualList);
            }
            return result;
        }

        public static void ResolveStartupSelection(
            List<NicOption> activeNics,
            string savedHost,
            string savedBind,
            out string resolvedHost,
            out string resolvedBind,
            out int selectedIndex)
        {
            selectedIndex = 0;

            if (activeNics != null && activeNics.Count > 0)
            {
                // 1. Prefer saved IP if it is valid and currently active on an online NIC
                if (IsValidLanIpv4(savedHost))
                {
                    for (int i = 0; i < activeNics.Count; i++)
                    {
                        if (activeNics[i].Ip.Equals(savedHost.Trim(), StringComparison.OrdinalIgnoreCase))
                        {
                            resolvedHost = activeNics[i].Ip;
                            resolvedBind = activeNics[i].Ip;
                            selectedIndex = i;
                            return;
                        }
                    }
                }

                // 2. Otherwise auto-select the highest-priority active physical Ethernet/Wi-Fi IPv4 (never 0.0.0.0)
                resolvedHost = activeNics[0].Ip;
                resolvedBind = activeNics[0].Ip;
                selectedIndex = 0;
                return;
            }

            // Fallback only if NO active IPv4 NIC exists at all on the machine
            if (IsValidLanIpv4(savedHost))
            {
                resolvedHost = savedHost.Trim();
            }
            else
            {
                resolvedHost = "127.0.0.1";
            }
            resolvedBind = "127.0.0.1";
            selectedIndex = 0;
        }
    }

    internal static class WindowsFirewallHelper
    {
        public const string RuleManagerName = "Alkamel Straha Manager";
        public const string RuleEngineName = "Alkamel Straha Engine";
        public const string RulePortName = "Alkamel Straha Port";
        private const int ErrorCancelledUac = 1223;

        public static bool IsRunningAsAdministrator()
        {
            try
            {
                using (WindowsIdentity identity = WindowsIdentity.GetCurrent())
                {
                    if (identity == null) return false;
                    WindowsPrincipal principal = new WindowsPrincipal(identity);
                    return principal.IsInRole(WindowsBuiltInRole.Administrator);
                }
            }
            catch
            {
                return false;
            }
        }

        private static string SanitizeNetshValue(string value)
        {
            if (string.IsNullOrEmpty(value)) return "";
            return value.Replace("\"", "").Replace("\r", "").Replace("\n", "").Trim();
        }

        private static int RunNetsh(string arguments, out string output)
        {
            output = "";
            try
            {
                string netshPath = Path.Combine(Environment.SystemDirectory, "netsh.exe");
                if (!File.Exists(netshPath)) netshPath = "netsh.exe";

                ProcessStartInfo psi = new ProcessStartInfo
                {
                    FileName = netshPath,
                    Arguments = arguments,
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true
                };
                using (Process p = Process.Start(psi))
                {
                    if (p == null) return -1;
                    string stdout = p.StandardOutput.ReadToEnd();
                    string stderr = p.StandardError.ReadToEnd();
                    p.WaitForExit(8000);
                    output = (stdout ?? "") + "\n" + (stderr ?? "");
                    return p.ExitCode;
                }
            }
            catch (Exception ex)
            {
                output = ex.Message;
                return -1;
            }
        }

        private static bool RuleExistsWithMatch(string ruleName, string expectedText)
        {
            string outText;
            int code = RunNetsh("advfirewall firewall show rule name=\"" + SanitizeNetshValue(ruleName) + "\" verbose", out outText);
            if (code != 0) return false;
            if (string.IsNullOrEmpty(expectedText)) return true;
            return outText.IndexOf(expectedText, StringComparison.OrdinalIgnoreCase) >= 0;
        }

        public static bool AreRulesConfigured(string managerExePath, string engineExePath, int port)
        {
            string safeManager = SanitizeNetshValue(managerExePath);
            string safeEngine = SanitizeNetshValue(engineExePath);
            if (!string.IsNullOrEmpty(safeManager) && !RuleExistsWithMatch(RuleManagerName, safeManager))
            {
                return false;
            }
            if (!string.IsNullOrEmpty(safeEngine) && !RuleExistsWithMatch(RuleEngineName, safeEngine))
            {
                return false;
            }
            if (!RuleExistsWithMatch(RulePortName, port.ToString()))
            {
                return false;
            }
            return true;
        }

        public static bool ApplyPermanentRules(string managerExePath, string engineExePath, int port, out string errorMsg)
        {
            errorMsg = null;
            if (!(port == 80 || (port >= 1024 && port <= 65535)))
            {
                errorMsg = "رقم المنفذ غير صالح لإعداد جدار الحماية.";
                return false;
            }

            string safeManager = SanitizeNetshValue(managerExePath);
            string safeEngine = SanitizeNetshValue(engineExePath);
            string outText;

            if (!string.IsNullOrEmpty(safeManager))
            {
                RunNetsh("advfirewall firewall delete rule name=\"" + RuleManagerName + "\"", out outText);
                int c1 = RunNetsh(
                    "advfirewall firewall add rule name=\"" + RuleManagerName + "\" dir=in action=allow program=\"" + safeManager + "\" enable=yes profile=any description=\"Allow Alkamel Straha Server Manager\"",
                    out outText
                );
                if (c1 != 0)
                {
                    errorMsg = "تعذر إضافة قاعدة جدار الحماية للبرنامج الرئيسي Alkamel-Straha.exe.";
                    return false;
                }
            }

            if (!string.IsNullOrEmpty(safeEngine))
            {
                RunNetsh("advfirewall firewall delete rule name=\"" + RuleEngineName + "\"", out outText);
                int c2 = RunNetsh(
                    "advfirewall firewall add rule name=\"" + RuleEngineName + "\" dir=in action=allow program=\"" + safeEngine + "\" enable=yes profile=any description=\"Allow Alkamel Straha Embedded Server Engine\"",
                    out outText
                );
                if (c2 != 0)
                {
                    errorMsg = "تعذر إضافة قاعدة جدار الحماية للمحرك المدمج alkamel-engine.exe.";
                    return false;
                }
            }

            RunNetsh("advfirewall firewall delete rule name=\"" + RulePortName + "\"", out outText);
            int c3 = RunNetsh(
                "advfirewall firewall add rule name=\"" + RulePortName + "\" dir=in action=allow protocol=TCP localport=" + port + " enable=yes profile=any description=\"Allow Alkamel Straha Server TCP Port " + port + "\"",
                out outText
            );
            if (c3 != 0)
            {
                errorMsg = "تعذر إضافة قاعدة المنفذ TCP " + port + " في جدار الحماية.";
                return false;
            }

            return true;
        }

        public static bool EnsureRulesSilentlyIfElevated(string managerExePath, string engineExePath, int port)
        {
            try
            {
                if (AreRulesConfigured(managerExePath, engineExePath, port)) return true;
                if (!IsRunningAsAdministrator()) return false;
                string err;
                return ApplyPermanentRules(managerExePath, engineExePath, port, out err);
            }
            catch
            {
                return false;
            }
        }

        public static bool RequestElevatedSetup(string engineExePath, int port, out bool userCancelled, out string message)
        {
            userCancelled = false;
            message = "";

            if (IsRunningAsAdministrator())
            {
                string err;
                if (ApplyPermanentRules(Application.ExecutablePath, engineExePath, port, out err))
                {
                    message = "تم تفعيل قواعد جدار حماية Windows بنجاح لبرنامج Alkamel-Straha.exe والمحرك المدمج والمنفذ " + port + " ولن تتكرر تحذيرات الجدار الناري.";
                    return true;
                }
                message = err ?? "تعذر إضافة قواعد جدار الحماية.";
                return false;
            }

            try
            {
                string safeEngine = SanitizeNetshValue(engineExePath);
                string args = "--setup-firewall --port " + port;
                if (!string.IsNullOrEmpty(safeEngine))
                {
                    args = args + " --engine-path \"" + safeEngine + "\"";
                }

                ProcessStartInfo psi = new ProcessStartInfo
                {
                    FileName = Application.ExecutablePath,
                    Arguments = args,
                    UseShellExecute = true,
                    Verb = "runas"
                };
                using (Process proc = Process.Start(psi))
                {
                    if (proc == null)
                    {
                        message = "تعذر تشغيل أداة إعداد جدار الحماية.";
                        return false;
                    }
                    proc.WaitForExit(30000);
                    if (proc.ExitCode == 0)
                    {
                        message = "تم تفعيل قواعد جدار حماية Windows بنجاح لبرنامج Alkamel-Straha.exe والمحرك المدمج والمنفذ " + port + " ولن تتكرر تحذيرات الجدار الناري.";
                        return true;
                    }
                    message = "لم تكتمل إضافة قواعد جدار الحماية. يمكنك تشغيل configure-firewall.bat كمسؤول.";
                    return false;
                }
            }
            catch (Win32Exception wex)
            {
                if (wex.NativeErrorCode == ErrorCancelledUac)
                {
                    userCancelled = true;
                    message = "تم إلغاء طلب صلاحية المسؤول (UAC). سيستمر السيرفر بالعمل بشكل طبيعي، ويمكنك تفعيل استثناء جدار الحماية لاحقاً من زر «جدار الحماية» أو عبر configure-firewall.bat.";
                    return false;
                }
                message = "تعذر طلب صلاحية المسؤول لإعداد جدار الحماية: " + wex.Message;
                return false;
            }
            catch (Exception ex)
            {
                message = "تعذر إعداد جدار الحماية: " + ex.Message;
                return false;
            }
        }
    }

    internal static class ManagerSettingsStore
    {
        private const string ConfigFileName = "server.config.json";

        private static string EscapeJsonString(string value)
        {
            if (string.IsNullOrEmpty(value)) return "";
            StringBuilder sb = new StringBuilder(value.Length + 16);
            for (int i = 0; i < value.Length; i++)
            {
                char ch = value[i];
                if (ch == '\\') sb.Append("\\\\");
                else if (ch == '"') sb.Append("\\\"");
                else if (ch == '\r') sb.Append("\\r");
                else if (ch == '\n') sb.Append("\\n");
                else if (ch == '\t') sb.Append("\\t");
                else sb.Append(ch);
            }
            return sb.ToString();
        }

        public static void Load(string baseDir, ref string host, ref string bindAddress, ref int port)
        {
            string[] candidates =
            {
                Path.Combine(baseDir, ConfigFileName),
                Path.Combine(Path.Combine(baseDir, "config"), ConfigFileName)
            };

            foreach (string cfg in candidates)
            {
                if (!File.Exists(cfg)) continue;
                try
                {
                    string raw = File.ReadAllText(cfg, Encoding.UTF8);
                    Match mHost = Regex.Match(raw, "\"host\"\\s*:\\s*\"([^\"]+)\"");
                    if (mHost.Success && !string.IsNullOrEmpty(mHost.Groups[1].Value.Trim()))
                    {
                        host = mHost.Groups[1].Value.Trim();
                    }

                    Match mBind = Regex.Match(raw, "\"bindAddress\"\\s*:\\s*\"([^\"]+)\"");
                    if (mBind.Success && !string.IsNullOrEmpty(mBind.Groups[1].Value.Trim()))
                    {
                        bindAddress = mBind.Groups[1].Value.Trim();
                    }

                    Match mPort = Regex.Match(raw, "\"port\"\\s*:\\s*(\\d{1,5})");
                    int p;
                    if (mPort.Success && int.TryParse(mPort.Groups[1].Value, out p) && (p == 80 || (p >= 1024 && p <= 65535)))
                    {
                        port = p;
                    }
                    break;
                }
                catch { }
            }

            string envPath = Path.Combine(baseDir, ".env");
            if (File.Exists(envPath))
            {
                try
                {
                    foreach (string line in File.ReadAllLines(envPath, Encoding.UTF8))
                    {
                        Match mh = Regex.Match(line, "^\\s*SERVER_HOST\\s*=\\s*(.+)$");
                        if (mh.Success) host = mh.Groups[1].Value.Trim().Trim('"', '\'');

                        Match mb = Regex.Match(line, "^\\s*BIND_HOST\\s*=\\s*(.+)$");
                        if (mb.Success) bindAddress = mb.Groups[1].Value.Trim().Trim('"', '\'');

                        Match mp = Regex.Match(line, "^\\s*PORT\\s*=\\s*(\\d{1,5})\\s*$");
                        int ep;
                        if (mp.Success && int.TryParse(mp.Groups[1].Value, out ep) && (ep == 80 || (ep >= 1024 && ep <= 65535)))
                        {
                            port = ep;
                        }
                    }
                }
                catch { }
            }
        }

        public static void Save(string baseDir, string host, string bindAddress, int port)
        {
            string primaryCfg = Path.Combine(baseDir, ConfigFileName);
            string nestedCfg = Path.Combine(Path.Combine(baseDir, "config"), ConfigFileName);
            bool updatedExisting = false;

            string[] existingTargets = { primaryCfg, nestedCfg };
            foreach (string cfg in existingTargets)
            {
                if (!File.Exists(cfg)) continue;
                try
                {
                    string raw = File.ReadAllText(cfg, Encoding.UTF8);
                    raw = Regex.Replace(raw, "(\"host\"\\s*:\\s*\")[^\"]*(\")", "${1}" + host + "${2}");
                    raw = Regex.Replace(raw, "(\"bindAddress\"\\s*:\\s*\")[^\"]*(\")", "${1}" + bindAddress + "${2}");
                    raw = Regex.Replace(raw, "(\"port\"\\s*:\\s*)\\d{1,5}", "${1}" + port);
                    File.WriteAllText(cfg, raw, new UTF8Encoding(false));
                    updatedExisting = true;
                }
                catch { }
            }

            if (!updatedExisting)
            {
                try
                {
                    StringBuilder sb = new StringBuilder();
                    sb.AppendLine("{");
                    sb.AppendLine("  \"app\": {");
                    sb.AppendLine("    \"name\": \"استراحة الكامل\"");
                    sb.AppendLine("  },");
                    sb.AppendLine("  \"server\": {");
                    sb.AppendLine("    \"host\": \"" + EscapeJsonString(host) + "\",");
                    sb.AppendLine("    \"bindAddress\": \"" + EscapeJsonString(bindAddress) + "\",");
                    sb.AppendLine("    \"port\": " + port + ",");
                    sb.AppendLine("    \"suggestedPorts\": [3000, 8080, 8090, 9090],");
                    sb.AppendLine("    \"allowPort80\": true,");
                    sb.AppendLine("    \"autoFallbackBind\": true");
                    sb.AppendLine("  }");
                    sb.AppendLine("}");
                    File.WriteAllText(primaryCfg, sb.ToString(), new UTF8Encoding(false));
                }
                catch { }
            }

            string envPath = Path.Combine(baseDir, ".env");
            if (File.Exists(envPath))
            {
                try
                {
                    string raw = File.ReadAllText(envPath, Encoding.UTF8);
                    if (Regex.IsMatch(raw, "^\\s*PORT\\s*=", RegexOptions.Multiline))
                    {
                        raw = Regex.Replace(raw, "^\\s*PORT\\s*=.*$", "PORT=" + port, RegexOptions.Multiline);
                    }
                    else
                    {
                        raw = raw.TrimEnd() + Environment.NewLine + "PORT=" + port + Environment.NewLine;
                    }
                    if (Regex.IsMatch(raw, "^\\s*SERVER_HOST\\s*=", RegexOptions.Multiline))
                    {
                        raw = Regex.Replace(raw, "^\\s*SERVER_HOST\\s*=.*$", "SERVER_HOST=" + host, RegexOptions.Multiline);
                    }
                    if (Regex.IsMatch(raw, "^\\s*BIND_HOST\\s*=", RegexOptions.Multiline))
                    {
                        raw = Regex.Replace(raw, "^\\s*BIND_HOST\\s*=.*$", "BIND_HOST=" + bindAddress, RegexOptions.Multiline);
                    }
                    File.WriteAllText(envPath, raw, new UTF8Encoding(false));
                }
                catch { }
            }
        }
    }

    internal sealed class RoundedPanel : Panel
    {
        public int CornerRadius { get; set; }
        public Color FillColor { get; set; }
        public Color BorderColor { get; set; }

        public RoundedPanel()
        {
            CornerRadius = 10;
            FillColor = Color.FromArgb(37, 42, 52);
            BorderColor = Color.FromArgb(55, 62, 74);
            DoubleBuffered = true;
            SetStyle(ControlStyles.AllPaintingInWmPaint | ControlStyles.UserPaint | ControlStyles.OptimizedDoubleBuffer, true);
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
            Rectangle rect = new Rectangle(0, 0, Width - 1, Height - 1);
            using (GraphicsPath path = CreateRoundRect(rect, CornerRadius))
            using (SolidBrush fill = new SolidBrush(FillColor))
            using (Pen pen = new Pen(BorderColor, 1f))
            {
                e.Graphics.FillPath(fill, path);
                if (BorderColor.A > 0)
                {
                    e.Graphics.DrawPath(pen, path);
                }
            }
            base.OnPaint(e);
        }

        public static GraphicsPath CreateRoundRect(Rectangle r, int radius)
        {
            int d = Math.Max(2, radius * 2);
            GraphicsPath gp = new GraphicsPath();
            gp.AddArc(r.X, r.Y, d, d, 180, 90);
            gp.AddArc(r.Right - d, r.Y, d, d, 270, 90);
            gp.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
            gp.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
            gp.CloseFigure();
            return gp;
        }
    }

    internal sealed class SplitActionButton : Control
    {
        private bool _hover;
        private bool _pressed;

        public Color BaseColor { get; set; }
        public Color IconStripColor { get; set; }
        public string IconGlyph { get; set; }
        public string SubBadgeText { get; set; }

        public SplitActionButton()
        {
            BaseColor = Color.FromArgb(201, 42, 42);
            IconStripColor = Color.FromArgb(174, 34, 34);
            IconGlyph = "\u25B6";
            SubBadgeText = "";
            ForeColor = Color.White;
            Font = new Font("Segoe UI", 10.5f, FontStyle.Bold);
            Cursor = Cursors.Hand;
            Size = new Size(162, 42);
            DoubleBuffered = true;
            SetStyle(ControlStyles.AllPaintingInWmPaint | ControlStyles.UserPaint | ControlStyles.OptimizedDoubleBuffer | ControlStyles.ResizeRedraw, true);
        }

        protected override void OnEnabledChanged(EventArgs e)
        {
            _hover = false;
            _pressed = false;
            Cursor = Enabled ? Cursors.Hand : Cursors.Default;
            Invalidate();
            base.OnEnabledChanged(e);
        }

        protected override void OnMouseEnter(EventArgs e) { if (Enabled) { _hover = true; Invalidate(); } base.OnMouseEnter(e); }
        protected override void OnMouseLeave(EventArgs e) { _hover = false; _pressed = false; Invalidate(); base.OnMouseLeave(e); }
        protected override void OnMouseDown(MouseEventArgs e) { if (Enabled) { _pressed = true; Invalidate(); } base.OnMouseDown(e); }
        protected override void OnMouseUp(MouseEventArgs e) { _pressed = false; Invalidate(); base.OnMouseUp(e); }

        private static Color Shift(Color c, int delta)
        {
            int r = Math.Max(0, Math.Min(255, c.R + delta));
            int g = Math.Max(0, Math.Min(255, c.G + delta));
            int b = Math.Max(0, Math.Min(255, c.B + delta));
            return Color.FromArgb(c.A, r, g, b);
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            Graphics g = e.Graphics;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            int delta = !Enabled ? 0 : (_pressed ? -14 : (_hover ? 14 : 0));
            Color bodyCol = Enabled ? Shift(BaseColor, delta) : Color.FromArgb(55, 65, 81);
            Color stripCol = Enabled ? Shift(IconStripColor, delta) : Color.FromArgb(42, 50, 64);
            Color textCol = Enabled ? ForeColor : Color.FromArgb(180, 192, 208);

            Rectangle fullRect = new Rectangle(0, 0, Width - 1, Height - 1);
            int stripW = 42;

            using (GraphicsPath path = RoundedPanel.CreateRoundRect(fullRect, 6))
            {
                g.SetClip(path);
                using (SolidBrush bBody = new SolidBrush(bodyCol))
                using (SolidBrush bStrip = new SolidBrush(stripCol))
                using (Pen divPen = new Pen(Color.FromArgb(45, 0, 0, 0), 1f))
                {
                    g.FillRectangle(bBody, 0, 0, Width, Height);
                    g.FillRectangle(bStrip, Width - stripW, 0, stripW, Height);
                    g.DrawLine(divPen, Width - stripW, 0, Width - stripW, Height);
                }
                g.ResetClip();
            }

            if (!string.IsNullOrEmpty(SubBadgeText))
            {
                Rectangle titleRect = new Rectangle(6, 2, Width - stripW - 12, 22);
                Rectangle badgeRect = new Rectangle(6, 22, Width - stripW - 12, 18);
                using (Font compactTitle = new Font("Segoe UI", 9.5f, FontStyle.Bold))
                using (Font badgeFont = new Font("Segoe UI", 7.8f, FontStyle.Bold))
                {
                    TextRenderer.DrawText(
                        g,
                        Text,
                        compactTitle,
                        titleRect,
                        textCol,
                        TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.RightToLeft | TextFormatFlags.EndEllipsis
                    );
                    TextRenderer.DrawText(
                        g,
                        SubBadgeText,
                        badgeFont,
                        badgeRect,
                        Color.FromArgb(254, 243, 199),
                        TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.RightToLeft | TextFormatFlags.EndEllipsis
                    );
                }
            }
            else
            {
                Rectangle textRect = new Rectangle(6, 0, Width - stripW - 12, Height);
                TextRenderer.DrawText(
                    g,
                    Text,
                    Font,
                    textRect,
                    textCol,
                    TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.RightToLeft | TextFormatFlags.EndEllipsis
                );
            }

            Rectangle iconRect = new Rectangle(Width - stripW, 0, stripW, Height);
            using (Font iconFont = new Font("Segoe UI Symbol", 12f, FontStyle.Bold))
            {
                TextRenderer.DrawText(
                    g,
                    IconGlyph,
                    iconFont,
                    iconRect,
                    textCol,
                    TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter
                );
            }
        }
    }

    internal sealed class ManagerForm : Form
    {
        private readonly string _baseDir;
        private EmbeddedEngineLaunchInfo _engineInfo;
        private Process _serverProcess;
        private int _activePort = 3000;
        private string _activeHost = "";
        private string _activeBind = "";
        private bool _isRunning;
        private bool _isStarting;
        private bool _isReady;
        private bool _intentionalStop;
        private bool _isPreparingEngine;
        private bool _suppressNicEvents;
        private int _startEpoch;
        private int _probeInFlight;
        private int _consecutiveHealthFailures;
        private DateTime _startAttemptUtc = DateTime.UtcNow;

        private readonly Label _statusBadge;
        private readonly Label _engineInfoLabel;
        private readonly ComboBox _portCombo;
        private readonly Button _applyPortBtn;
        private readonly Label _portWarnLabel;
        private readonly ComboBox _nicCombo;
        private readonly Button _firewallBtn;
        private readonly Label _nicHintLabel;
        private readonly SplitActionButton _btnToggleServer;
        private readonly SplitActionButton _btnOpenMagazine;
        private readonly SplitActionButton _btnOpenAdmin;
        private readonly Label _urlFooterLabel;
        private readonly System.Windows.Forms.Timer _healthTimer;
        private readonly System.Windows.Forms.Timer _readinessTimer;
        private readonly ToolTip _toolTip;
        private Bitmap _brandLogoBitmap;
        private Icon _managerIcon;

        public ManagerForm(string baseDir, int? cliPort)
        {
            _baseDir = baseDir;

            Text = "استراحة الكامل — مدير السيرفر";
            Size = new Size(600, 504);
            FormBorderStyle = FormBorderStyle.FixedSingle;
            MaximizeBox = false;
            StartPosition = FormStartPosition.CenterScreen;
            BackColor = Color.FromArgb(31, 35, 42);
            ForeColor = Color.FromArgb(238, 242, 247);
            Font = new Font("Segoe UI", 10f, FontStyle.Regular);

            _managerIcon = LoadManagerWindowIcon();
            if (_managerIcon != null)
            {
                Icon = _managerIcon;
            }

            ManagerSettingsStore.Load(_baseDir, ref _activeHost, ref _activeBind, ref _activePort);
            if (cliPort.HasValue && IsValidUserPort(cliPort.Value))
            {
                _activePort = cliPort.Value;
            }

            // 1. Top Centered Logo Card (Unified استراحة الكامل Branding with embedded straha-logo.png)
            _brandLogoBitmap = LoadBrandLogoBitmap();
            RoundedPanel logoCard = new RoundedPanel
            {
                Size = new Size(306, 74),
                Location = new Point((ClientSize.Width - 306) / 2, 14),
                CornerRadius = 12,
                FillColor = Color.FromArgb(24, 30, 42),
                BorderColor = Color.FromArgb(64, 78, 102)
            };
            if (_brandLogoBitmap != null)
            {
                PictureBox logoPic = new PictureBox
                {
                    Image = _brandLogoBitmap,
                    SizeMode = PictureBoxSizeMode.Zoom,
                    Size = new Size(58, 58),
                    Location = new Point(236, 8),
                    BackColor = Color.Transparent
                };
                Label logoTitle = new Label
                {
                    Text = "استراحة الكامل",
                    Font = new Font("Segoe UI", 16f, FontStyle.Bold),
                    ForeColor = Color.White,
                    AutoSize = false,
                    Size = new Size(216, 34),
                    Location = new Point(12, 10),
                    TextAlign = ContentAlignment.MiddleRight,
                    BackColor = Color.Transparent
                };
                Label logoSub = new Label
                {
                    Text = "البرنامج الموحد المدمج — مدير السيرفر",
                    Font = new Font("Segoe UI", 8.6f, FontStyle.Regular),
                    ForeColor = Color.FromArgb(148, 163, 184),
                    AutoSize = false,
                    Size = new Size(216, 20),
                    Location = new Point(12, 44),
                    TextAlign = ContentAlignment.MiddleRight,
                    BackColor = Color.Transparent
                };
                logoCard.Controls.Add(logoPic);
                logoCard.Controls.Add(logoTitle);
                logoCard.Controls.Add(logoSub);
            }
            else
            {
                Label logoTitle = new Label
                {
                    Text = "استراحة الكامل",
                    Font = new Font("Segoe UI", 18f, FontStyle.Bold),
                    ForeColor = Color.White,
                    TextAlign = ContentAlignment.MiddleCenter,
                    Dock = DockStyle.Fill,
                    BackColor = Color.Transparent
                };
                logoCard.Controls.Add(logoTitle);
            }
            Controls.Add(logoCard);

            // 2. Status Row (RTL Right-Aligned: الحالة : [Green/Red Badge])
            Label statusTitle = new Label
            {
                Text = "الحالة :",
                Font = new Font("Segoe UI", 11f, FontStyle.Bold),
                ForeColor = Color.FromArgb(203, 213, 225),
                AutoSize = false,
                Size = new Size(68, 32),
                Location = new Point(ClientSize.Width - 96, 100),
                TextAlign = ContentAlignment.MiddleRight
            };
            Controls.Add(statusTitle);

            _statusBadge = new Label
            {
                Text = "جاري تجهيز وتشغيل استراحة الكامل...",
                Font = new Font("Segoe UI", 10.5f, FontStyle.Bold),
                ForeColor = Color.White,
                BackColor = Color.FromArgb(217, 119, 6),
                AutoSize = false,
                Size = new Size(ClientSize.Width - 134, 32),
                Location = new Point(28, 100),
                TextAlign = ContentAlignment.MiddleCenter
            };
            Controls.Add(_statusBadge);

            _engineInfoLabel = new Label
            {
                Text = "المحرك المدمج جاهز داخل Alkamel-Straha.exe — لا يتطلب أي ملفات خارجية",
                Font = new Font("Segoe UI", 8.6f, FontStyle.Regular),
                ForeColor = Color.FromArgb(148, 163, 184),
                AutoSize = false,
                Size = new Size(ClientSize.Width - 56, 20),
                Location = new Point(28, 136),
                TextAlign = ContentAlignment.MiddleRight
            };
            Controls.Add(_engineInfoLabel);

            // 3. Listening Port Section (منفذ التنصت)
            Label portLabel = new Label
            {
                Text = "منفذ التنصت",
                Font = new Font("Segoe UI", 10.5f, FontStyle.Bold),
                ForeColor = Color.FromArgb(203, 213, 225),
                AutoSize = false,
                Size = new Size(260, 24),
                Location = new Point(ClientSize.Width - 288, 164),
                TextAlign = ContentAlignment.MiddleRight
            };
            Controls.Add(portLabel);

            RoundedPanel portBox = new RoundedPanel
            {
                Location = new Point(132, 192),
                Size = new Size(ClientSize.Width - 160, 40),
                CornerRadius = 6,
                FillColor = Color.FromArgb(16, 19, 25),
                BorderColor = Color.FromArgb(46, 53, 66)
            };
            _portCombo = new ComboBox
            {
                DropDownStyle = ComboBoxStyle.DropDown,
                FlatStyle = FlatStyle.Flat,
                BackColor = Color.FromArgb(16, 19, 25),
                ForeColor = Color.White,
                Font = new Font("Segoe UI", 12f, FontStyle.Bold),
                Location = new Point(10, 6),
                Width = portBox.Width - 20
            };
            _portCombo.Items.AddRange(new object[] { "3000", "8080", "8090", "9090", "80" });
            _portCombo.Text = _activePort.ToString();
            _portCombo.TextChanged += (s, e) => ValidatePortLive();
            _portCombo.SelectedIndexChanged += (s, e) => ValidatePortLive();
            portBox.Controls.Add(_portCombo);
            Controls.Add(portBox);

            _applyPortBtn = new Button
            {
                Text = "تطبيق",
                Font = new Font("Segoe UI", 10f, FontStyle.Bold),
                ForeColor = Color.White,
                BackColor = Color.FromArgb(99, 102, 241),
                FlatStyle = FlatStyle.Flat,
                Size = new Size(96, 40),
                Location = new Point(28, 192),
                Cursor = Cursors.Hand
            };
            _applyPortBtn.FlatAppearance.BorderSize = 0;
            _applyPortBtn.Click += (s, e) => ApplyNetworkSettingsAndRestart();
            Controls.Add(_applyPortBtn);

            Label portHint = new Label
            {
                Text = "تأكد من أن هذا المنفذ غير مستخدم عبر برنامج آخر (الافتراضي: 3000 — بدائل: 8080 / 8090 / 9090 أو 1024-65535، و80 عند الطلب)",
                Font = new Font("Segoe UI", 8.8f, FontStyle.Regular),
                ForeColor = Color.FromArgb(148, 163, 184),
                AutoSize = false,
                Size = new Size(ClientSize.Width - 56, 20),
                Location = new Point(28, 236),
                TextAlign = ContentAlignment.MiddleRight
            };
            Controls.Add(portHint);

            _portWarnLabel = new Label
            {
                Text = "",
                Font = new Font("Segoe UI", 9f, FontStyle.Bold),
                ForeColor = Color.FromArgb(252, 165, 165),
                AutoSize = false,
                Size = new Size(ClientSize.Width - 56, 20),
                Location = new Point(28, 256),
                TextAlign = ContentAlignment.MiddleRight,
                Visible = false
            };
            Controls.Add(_portWarnLabel);

            // 4. Network Interface Card Selector (كرت الشبكة) + Firewall Setup Button
            Label nicLabel = new Label
            {
                Text = "كرت الشبكة  Network Interface Card",
                Font = new Font("Segoe UI", 10.5f, FontStyle.Bold),
                ForeColor = Color.FromArgb(203, 213, 225),
                AutoSize = false,
                Size = new Size(340, 24),
                Location = new Point(ClientSize.Width - 368, 284),
                TextAlign = ContentAlignment.MiddleRight
            };
            Controls.Add(nicLabel);

            _firewallBtn = new Button
            {
                Text = "جدار الحماية",
                Font = new Font("Segoe UI", 9.2f, FontStyle.Bold),
                ForeColor = Color.White,
                BackColor = Color.FromArgb(51, 65, 85),
                FlatStyle = FlatStyle.Flat,
                Size = new Size(96, 40),
                Location = new Point(28, 312),
                Cursor = Cursors.Hand
            };
            _firewallBtn.FlatAppearance.BorderSize = 0;
            _firewallBtn.Click += (s, e) => HandleFirewallButtonClick();
            Controls.Add(_firewallBtn);

            RoundedPanel nicBox = new RoundedPanel
            {
                Location = new Point(132, 312),
                Size = new Size(ClientSize.Width - 160, 40),
                CornerRadius = 6,
                FillColor = Color.FromArgb(16, 19, 25),
                BorderColor = Color.FromArgb(46, 53, 66)
            };
            _nicCombo = new ComboBox
            {
                DropDownStyle = ComboBoxStyle.DropDownList,
                FlatStyle = FlatStyle.Flat,
                BackColor = Color.FromArgb(16, 19, 25),
                ForeColor = Color.White,
                Font = new Font("Consolas", 10f, FontStyle.Regular),
                Location = new Point(10, 8),
                Width = nicBox.Width - 20
            };
            PopulateNetworkInterfaces();
            _nicCombo.SelectedIndexChanged += (s, e) =>
            {
                if (_suppressNicEvents) return;
                NicOption chosen = _nicCombo.SelectedItem as NicOption;
                if (chosen != null)
                {
                    bool changed = !string.Equals(_activeHost, chosen.Ip, StringComparison.OrdinalIgnoreCase) ||
                                   !string.Equals(_activeBind, chosen.BindAddress, StringComparison.OrdinalIgnoreCase);
                    _activeHost = chosen.Ip;
                    _activeBind = chosen.BindAddress;
                    ManagerSettingsStore.Save(_baseDir, _activeHost, _activeBind, _activePort);
                    UpdateFooterUrl();
                    if (changed && _isRunning && !_isPreparingEngine)
                    {
                        ApplyNetworkSettingsAndRestart();
                    }
                }
            };
            nicBox.Controls.Add(_nicCombo);
            Controls.Add(nicBox);

            _nicHintLabel = new Label
            {
                Text = "يتم اختيار كرت الشبكة الفعلي النشط تلقائياً (يمكنك تغييره يدوياً وحفظه)",
                Font = new Font("Segoe UI", 8.8f, FontStyle.Regular),
                ForeColor = Color.FromArgb(148, 163, 184),
                AutoSize = false,
                Size = new Size(ClientSize.Width - 56, 20),
                Location = new Point(28, 356),
                TextAlign = ContentAlignment.MiddleRight
            };
            Controls.Add(_nicHintLabel);

            // 5. Three Split-Icon Bottom Buttons
            int btnY = 390;
            int btnW = 166;
            int btnGap = 15;
            int startX = (ClientSize.Width - (btnW * 3 + btnGap * 2)) / 2;

            // Left: لوحة التحكم
            _btnOpenAdmin = new SplitActionButton
            {
                Text = "لوحة التحكم",
                IconGlyph = "\u2699",
                BaseColor = Color.FromArgb(62, 68, 78),
                IconStripColor = Color.FromArgb(50, 55, 64),
                Size = new Size(btnW, 42),
                Location = new Point(startX, btnY)
            };
            _btnOpenAdmin.Click += (s, e) => OpenUrlInBrowser("/admin");
            Controls.Add(_btnOpenAdmin);

            // Center: واجهة الاستراحة (Red when running / Amber Maintenance when stopped)
            _btnOpenMagazine = new SplitActionButton
            {
                Text = "واجهة الاستراحة",
                IconGlyph = "\u25A3",
                BaseColor = Color.FromArgb(199, 44, 44),
                IconStripColor = Color.FromArgb(172, 34, 34),
                Size = new Size(btnW, 42),
                Location = new Point(startX + btnW + btnGap, btnY)
            };
            _btnOpenMagazine.Click += (s, e) => OpenMagazineOrMaintenance();
            Controls.Add(_btnOpenMagazine);

            // Right: إيقاف السيرفر / تشغيل السيرفر (Coral Red / Green)
            _btnToggleServer = new SplitActionButton
            {
                Text = "إيقاف السيرفر",
                IconGlyph = "\u23FB",
                BaseColor = Color.FromArgb(217, 83, 79),
                IconStripColor = Color.FromArgb(192, 66, 62),
                Size = new Size(btnW, 42),
                Location = new Point(startX + (btnW + btnGap) * 2, btnY)
            };
            _btnToggleServer.Click += (s, e) =>
            {
                if (_isPreparingEngine) return;
                if (_isRunning) StopServerProcess();
                else ApplyNetworkSettingsAndRestart();
            };
            Controls.Add(_btnToggleServer);

            _toolTip = new ToolTip();
            _toolTip.SetToolTip(_btnOpenAdmin, "فتح لوحة التحكم (تشغّل السيرفر المدمج تلقائياً عند الحاجة)");
            _toolTip.SetToolTip(_btnOpenMagazine, "فتح واجهة استراحة الكامل (أو صفحة الصيانة عند توقف السيرفر)");
            _toolTip.SetToolTip(_btnToggleServer, "تشغيل أو إيقاف خادم استراحة الكامل المدمج");
            _toolTip.SetToolTip(_firewallBtn, "إضافة قواعد دائمة في جدار حماية Windows لبرنامج Alkamel-Straha.exe والمحرك المدمج والمنفذ لمنع تكرار التحذيرات");

            // 6. Active URL Strip at Bottom
            _urlFooterLabel = new Label
            {
                Text = "",
                Font = new Font("Consolas", 8.8f, FontStyle.Regular),
                ForeColor = Color.FromArgb(125, 211, 252),
                AutoSize = false,
                Size = new Size(ClientSize.Width - 56, 20),
                Location = new Point(28, 440),
                TextAlign = ContentAlignment.MiddleCenter
            };
            Controls.Add(_urlFooterLabel);

            _healthTimer = new System.Windows.Forms.Timer { Interval = 3000 };
            _healthTimer.Tick += (s, e) => CheckServerProcessHealth();

            _readinessTimer = new System.Windows.Forms.Timer { Interval = 1000 };
            _readinessTimer.Tick += (s, e) => OnReadinessTimerTick();

            Shown += (s, e) =>
            {
                SetUiStarting(0);
                StartServerProcess();
            };
            FormClosing += (s, e) =>
            {
                _readinessTimer.Stop();
                _healthTimer.Stop();
                StopServerProcess();
                if (_brandLogoBitmap != null)
                {
                    try { _brandLogoBitmap.Dispose(); } catch { }
                    _brandLogoBitmap = null;
                }
                if (_managerIcon != null)
                {
                    try { _managerIcon.Dispose(); } catch { }
                    _managerIcon = null;
                }
            };
        }

        private Icon LoadManagerWindowIcon()
        {
            try
            {
                Assembly asm = Assembly.GetExecutingAssembly();
                using (Stream rs = asm.GetManifestResourceStream("straha.ico"))
                {
                    if (rs != null) return new Icon(rs);
                }
            }
            catch { }

            try
            {
                Icon assoc = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
                if (assoc != null) return assoc;
            }
            catch { }

            return null;
        }

        private byte[] LoadBrandLogoBytes()
        {
            try
            {
                Assembly asm = Assembly.GetExecutingAssembly();
                using (Stream rs = asm.GetManifestResourceStream("straha-logo.png"))
                {
                    if (rs != null)
                    {
                        using (MemoryStream ms = new MemoryStream())
                        {
                            rs.CopyTo(ms);
                            return ms.ToArray();
                        }
                    }
                }
            }
            catch { }

            string[] fallbackPaths =
            {
                Path.Combine(Path.Combine(_baseDir, "assets"), "straha-logo.png"),
                Path.Combine(Path.Combine(Path.Combine(_baseDir, "public"), "assets"), "straha-logo.png")
            };
            foreach (string p in fallbackPaths)
            {
                try
                {
                    if (File.Exists(p)) return File.ReadAllBytes(p);
                }
                catch { }
            }
            return null;
        }

        private Bitmap LoadBrandLogoBitmap()
        {
            byte[] bytes = LoadBrandLogoBytes();
            if (bytes == null || bytes.Length == 0) return null;
            try
            {
                using (MemoryStream ms = new MemoryStream(bytes))
                using (Image img = Image.FromStream(ms))
                {
                    return new Bitmap(img);
                }
            }
            catch
            {
                return null;
            }
        }

        private string BuildEmbeddedLogoDataUri()
        {
            byte[] embedded = LoadBrandLogoBytes();
            if (embedded != null && embedded.Length > 0)
            {
                return "data:image/png;base64," + Convert.ToBase64String(embedded);
            }
            return "/assets/straha-logo.png";
        }

        private static bool IsValidUserPort(int port)
        {
            return port == 80 || (port >= 1024 && port <= 65535);
        }

        private void PopulateNetworkInterfaces()
        {
            _suppressNicEvents = true;
            try
            {
                _nicCombo.Items.Clear();
                List<NicOption> activeNics = NetworkInterfaceHelper.DiscoverActiveNicOptions(_activeHost);

                string resolvedHost;
                string resolvedBind;
                int selectedIndex;
                NetworkInterfaceHelper.ResolveStartupSelection(
                    activeNics,
                    _activeHost,
                    _activeBind,
                    out resolvedHost,
                    out resolvedBind,
                    out selectedIndex
                );

                _activeHost = resolvedHost;
                _activeBind = resolvedBind;

                List<NicOption> items = new List<NicOption>();
                items.AddRange(activeNics);

                if (items.Count == 0)
                {
                    items.Add(new NicOption
                    {
                        Ip = _activeHost,
                        BindAddress = _activeBind,
                        Label = _activeHost + "  (الجهاز المحلي - لا يوجد كرت شبكة نشط)",
                        IsPhysical = false,
                        IsAllInterfaces = false
                    });
                    selectedIndex = 0;
                }

                // Keep 0.0.0.0 strictly as an optional manual choice at the bottom (never auto-selected on startup)
                items.Add(new NicOption
                {
                    Ip = NetworkInterfaceHelper.IsValidLanIpv4(_activeHost) ? _activeHost : "127.0.0.1",
                    BindAddress = "0.0.0.0",
                    Label = "0.0.0.0 - جميع كروت الشبكة (خيار يدوي)",
                    IsPhysical = false,
                    IsAllInterfaces = true
                });

                for (int i = 0; i < items.Count; i++)
                {
                    _nicCombo.Items.Add(items[i]);
                }

                if (_nicCombo.Items.Count > 0)
                {
                    if (selectedIndex < 0 || selectedIndex >= _nicCombo.Items.Count) selectedIndex = 0;
                    _nicCombo.SelectedIndex = selectedIndex;
                    NicOption chosen = _nicCombo.SelectedItem as NicOption;
                    if (chosen != null)
                    {
                        _activeHost = chosen.Ip;
                        _activeBind = chosen.BindAddress;
                    }
                }
            }
            finally
            {
                _suppressNicEvents = false;
            }
        }

        private void EnsureFirewallSilentlyAndRefreshUi()
        {
            try
            {
                string enginePath = (_engineInfo != null && !string.IsNullOrEmpty(_engineInfo.ExecutablePath))
                    ? _engineInfo.ExecutablePath
                    : EmbeddedServerRuntime.GetStableEngineExecutablePath();

                bool ok = WindowsFirewallHelper.EnsureRulesSilentlyIfElevated(
                    Application.ExecutablePath,
                    enginePath,
                    _activePort
                );
                UpdateFirewallButtonAppearance(ok);
            }
            catch { }
        }

        private void UpdateFirewallButtonAppearance(bool rulesReady)
        {
            if (_firewallBtn == null || _firewallBtn.IsDisposed) return;
            if (rulesReady)
            {
                _firewallBtn.Text = "الجدار \u2713";
                _firewallBtn.BackColor = Color.FromArgb(21, 128, 61);
                if (_toolTip != null)
                {
                    _toolTip.SetToolTip(_firewallBtn, "قواعد جدار حماية Windows مفعلة للبرنامج والمحرك المدمج على المنفذ " + _activePort + " (اضغط لإعادة التحقق/التحديث)");
                }
            }
            else
            {
                _firewallBtn.Text = "جدار الحماية";
                _firewallBtn.BackColor = Color.FromArgb(51, 65, 85);
                if (_toolTip != null)
                {
                    _toolTip.SetToolTip(_firewallBtn, "اضغط لإضافة قواعد دائمة في جدار حماية Windows لبرنامج Alkamel-Straha.exe والمحرك المدمج والمنفذ لمنع تكرار التحذيرات");
                }
            }
        }

        private void HandleFirewallButtonClick()
        {
            int targetPort = GetEffectivePort();
            string enginePath = (_engineInfo != null && !string.IsNullOrEmpty(_engineInfo.ExecutablePath))
                ? _engineInfo.ExecutablePath
                : EmbeddedServerRuntime.GetStableEngineExecutablePath();

            bool cancelled;
            string msg;
            bool ok = WindowsFirewallHelper.RequestElevatedSetup(enginePath, targetPort, out cancelled, out msg);
            UpdateFirewallButtonAppearance(ok || WindowsFirewallHelper.AreRulesConfigured(Application.ExecutablePath, enginePath, targetPort));

            MessageBoxIcon icon = ok
                ? MessageBoxIcon.Information
                : (cancelled ? MessageBoxIcon.Information : MessageBoxIcon.Warning);
            MessageBox.Show(msg, "جدار حماية Windows — استراحة الكامل", MessageBoxButtons.OK, icon);
        }

        private bool TryParseSelectedPort(out int port, out string errorMsg)
        {
            port = 3000;
            errorMsg = null;
            string raw = (_portCombo.Text ?? "").Trim();
            if (!Regex.IsMatch(raw, "^\\d{1,5}$") || !int.TryParse(raw, out port) || !IsValidUserPort(port))
            {
                errorMsg = "أدخل منفذاً صالحاً بين 1024 و 65535 (أو 80 عند الطلب فقط).";
                return false;
            }
            return true;
        }

        private bool IsPortFreeOnSystem(int port, out string reason)
        {
            reason = null;
            if (_isRunning && port == _activePort) return true;

            IPAddress bindAddr = IPAddress.Any;
            IPAddress parsed;
            if (!string.IsNullOrEmpty(_activeBind) &&
                _activeBind != "0.0.0.0" &&
                IPAddress.TryParse(_activeBind, out parsed) &&
                parsed.AddressFamily == AddressFamily.InterNetwork)
            {
                bindAddr = parsed;
            }

            TcpListener listener = null;
            try
            {
                listener = new TcpListener(bindAddr, port);
                listener.Start();
                return true;
            }
            catch (SocketException ex)
            {
                if (ex.SocketErrorCode == SocketError.AddressNotAvailable && !bindAddr.Equals(IPAddress.Any))
                {
                    try { if (listener != null) listener.Stop(); } catch { }
                    listener = null;
                    try
                    {
                        listener = new TcpListener(IPAddress.Any, port);
                        listener.Start();
                        return true;
                    }
                    catch (SocketException ex2)
                    {
                        ex = ex2;
                    }
                }
                if (ex.SocketErrorCode == SocketError.AddressAlreadyInUse)
                {
                    reason = "تنبيه تعارض: المنفذ " + port + " مشغول ببرنامج آخر — اختر منفذاً آخر مثل 3000 أو 8080 أو 8090 أو 9090.";
                }
                else if (ex.SocketErrorCode == SocketError.AccessDenied)
                {
                    reason = "تنبيه: المنفذ " + port + " يتطلب تشغيل البرنامج كمسؤول (Run as Administrator).";
                }
                else
                {
                    reason = "تعذر استخدام المنفذ " + port + ": " + ex.Message;
                }
                return false;
            }
            catch (Exception ex)
            {
                reason = "تعذر فحص المنفذ " + port + ": " + ex.Message;
                return false;
            }
            finally
            {
                if (listener != null)
                {
                    try { listener.Stop(); } catch { }
                }
            }
        }

        private void ValidatePortLive()
        {
            int port;
            string err;
            if (!TryParseSelectedPort(out port, out err))
            {
                _portWarnLabel.Text = err;
                _portWarnLabel.Visible = true;
                return;
            }

            string reason;
            if (!IsPortFreeOnSystem(port, out reason))
            {
                _portWarnLabel.Text = reason;
                _portWarnLabel.Visible = true;
            }
            else
            {
                _portWarnLabel.Text = "";
                _portWarnLabel.Visible = false;
            }
        }

        private void ApplyNetworkSettingsAndRestart()
        {
            int nextPort;
            string parseErr;
            if (!TryParseSelectedPort(out nextPort, out parseErr))
            {
                _portWarnLabel.Text = parseErr;
                _portWarnLabel.Visible = true;
                MessageBox.Show(parseErr, "منفذ غير صالح", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }

            bool wasRunningSamePort = _isRunning && nextPort == _activePort;
            if (!wasRunningSamePort)
            {
                string busyReason;
                if (!IsPortFreeOnSystem(nextPort, out busyReason))
                {
                    _portWarnLabel.Text = busyReason;
                    _portWarnLabel.Visible = true;
                    MessageBox.Show(busyReason, "تعارض في المنفذ", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                    return;
                }
            }

            NicOption nic = _nicCombo.SelectedItem as NicOption;
            if (nic != null)
            {
                _activeHost = nic.Ip;
                _activeBind = nic.BindAddress;
            }
            _activePort = nextPort;
            _portWarnLabel.Visible = false;

            ManagerSettingsStore.Save(_baseDir, _activeHost, _activeBind, _activePort);
            StopServerProcess();
            StartServerProcess();
            EnsureFirewallSilentlyAndRefreshUi();
        }

        private void CleanupStaleEngineProcesses(string expectedEnginePath)
        {
            bool killedAny = false;
            int currentPid = Process.GetCurrentProcess().Id;
            int ownChildPid = (_serverProcess != null && !_serverProcess.HasExited) ? _serverProcess.Id : -1;

            // 1. Check previous PID file (data/alkamel-server.pid) for a stale engine process left after a crash
            try
            {
                string pidFile = Path.Combine(Path.Combine(_baseDir, "data"), "alkamel-server.pid");
                if (File.Exists(pidFile))
                {
                    string rawPid = File.ReadAllText(pidFile, Encoding.UTF8);
                    Match m = Regex.Match(rawPid, "\"pid\"\\s*:\\s*(\\d+)");
                    int stalePid;
                    if (m.Success && int.TryParse(m.Groups[1].Value, out stalePid) && stalePid > 0 && stalePid != currentPid && stalePid != ownChildPid)
                    {
                        try
                        {
                            Process staleProc = Process.GetProcessById(stalePid);
                            string pName = (staleProc.ProcessName ?? "").ToLowerInvariant();
                            if (!staleProc.HasExited && (pName == "alkamel-engine" || pName == "node"))
                            {
                                staleProc.Kill();
                                staleProc.WaitForExit(1500);
                                killedAny = true;
                            }
                            staleProc.Dispose();
                        }
                        catch { }
                    }
                }
            }
            catch { }

            // 2. Clean up any orphaned alkamel-engine.exe from our own runtime cache directory
            try
            {
                string stableExe = !string.IsNullOrEmpty(expectedEnginePath)
                    ? expectedEnginePath
                    : EmbeddedServerRuntime.GetStableEngineExecutablePath();
                Process[] engineProcs = Process.GetProcessesByName("alkamel-engine");
                for (int i = 0; i < engineProcs.Length; i++)
                {
                    Process proc = engineProcs[i];
                    try
                    {
                        if (proc.Id == currentPid || proc.Id == ownChildPid || proc.HasExited) continue;
                        string procPath = "";
                        try { procPath = proc.MainModule != null ? proc.MainModule.FileName : ""; } catch { }
                        if (string.IsNullOrEmpty(procPath) ||
                            string.Equals(procPath, stableExe, StringComparison.OrdinalIgnoreCase))
                        {
                            proc.Kill();
                            proc.WaitForExit(1500);
                            killedAny = true;
                        }
                    }
                    catch { }
                    finally
                    {
                        try { proc.Dispose(); } catch { }
                    }
                }
            }
            catch { }

            if (killedAny)
            {
                try { Thread.Sleep(350); } catch { }
            }
        }

        private static bool ProbeServerEndpointReady(string host, string bind, int port)
        {
            List<string> candidates = new List<string>();
            if (!string.IsNullOrEmpty(host) && !string.Equals(host, "0.0.0.0", StringComparison.OrdinalIgnoreCase))
            {
                candidates.Add(host.Trim());
            }
            bool allowLoopbackFallback =
                string.IsNullOrEmpty(bind) ||
                string.Equals(bind, "0.0.0.0", StringComparison.OrdinalIgnoreCase) ||
                string.Equals(bind, "127.0.0.1", StringComparison.OrdinalIgnoreCase) ||
                string.Equals(host, "127.0.0.1", StringComparison.OrdinalIgnoreCase) ||
                string.Equals(host, "localhost", StringComparison.OrdinalIgnoreCase);
            if (allowLoopbackFallback && !candidates.Contains("127.0.0.1"))
            {
                candidates.Add("127.0.0.1");
            }
            if (candidates.Count == 0)
            {
                candidates.Add("127.0.0.1");
            }

            for (int i = 0; i < candidates.Count; i++)
            {
                string probeHost = candidates[i];
                // Step 1: Fast TCP connect check so refused ports fail immediately without waiting
                bool tcpOk = false;
                try
                {
                    using (TcpClient tcp = new TcpClient())
                    {
                        IAsyncResult ar = tcp.BeginConnect(probeHost, port, null, null);
                        if (ar.AsyncWaitHandle.WaitOne(850, false))
                        {
                            tcp.EndConnect(ar);
                            tcpOk = tcp.Connected;
                        }
                    }
                }
                catch
                {
                    tcpOk = false;
                }
                if (!tcpOk) continue;

                // Step 2: Real HTTP GET /api/health check confirming Express & SQLite are answering 200 OK
                try
                {
                    string url = "http://" + probeHost + ":" + port + "/api/health?_mgr=" + DateTime.UtcNow.Ticks;
                    HttpWebRequest req = (HttpWebRequest)WebRequest.Create(url);
                    req.Method = "GET";
                    req.Timeout = 1600;
                    req.ReadWriteTimeout = 1600;
                    req.Proxy = null;
                    req.KeepAlive = false;
                    req.CachePolicy = new System.Net.Cache.RequestCachePolicy(System.Net.Cache.RequestCacheLevel.NoCacheNoStore);
                    using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                    {
                        if (resp.StatusCode == HttpStatusCode.OK)
                        {
                            using (Stream rs = resp.GetResponseStream())
                            {
                                if (rs != null)
                                {
                                    using (StreamReader sr = new StreamReader(rs, Encoding.UTF8))
                                    {
                                        string body = sr.ReadToEnd() ?? "";
                                        if (body.IndexOf("\"ok\":true", StringComparison.OrdinalIgnoreCase) >= 0 ||
                                            body.IndexOf("\"status\":\"running\"", StringComparison.OrdinalIgnoreCase) >= 0)
                                        {
                                            return true;
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                catch
                {
                    // Continue to next candidate host if available
                }
            }
            return false;
        }

        private void TriggerReadinessProbeAsync()
        {
            if (!_isRunning || _isReady || _serverProcess == null || _serverProcess.HasExited) return;
            if (Interlocked.CompareExchange(ref _probeInFlight, 1, 0) != 0) return;

            int epoch = _startEpoch;
            string host = _activeHost;
            string bind = _activeBind;
            int port = _activePort;

            ThreadPool.QueueUserWorkItem(delegate
            {
                bool ready = false;
                try
                {
                    ready = ProbeServerEndpointReady(host, bind, port);
                }
                catch
                {
                    ready = false;
                }
                finally
                {
                    Interlocked.Exchange(ref _probeInFlight, 0);
                }

                if (!ready || IsDisposed) return;
                try
                {
                    BeginInvoke((Action)(() =>
                    {
                        if (IsDisposed || epoch != _startEpoch || !_isRunning || _serverProcess == null || _serverProcess.HasExited)
                        {
                            return;
                        }
                        _readinessTimer.Stop();
                        _isStarting = false;
                        _isReady = true;
                        _consecutiveHealthFailures = 0;
                        SetUiRunning();
                        _healthTimer.Start();
                    }));
                }
                catch { }
            });
        }

        private void OnReadinessTimerTick()
        {
            if (!_isRunning || _serverProcess == null || _serverProcess.HasExited)
            {
                _readinessTimer.Stop();
                _isRunning = false;
                _isStarting = false;
                _isReady = false;
                SetUiStopped("توقف المحرك أثناء التشغيل — راجع السجلات");
                return;
            }
            if (_isReady)
            {
                _readinessTimer.Stop();
                return;
            }
            int elapsedSec = Math.Max(0, (int)(DateTime.UtcNow - _startAttemptUtc).TotalSeconds);
            SetUiStarting(elapsedSec);
            TriggerReadinessProbeAsync();
        }

        private void StartServerProcess()
        {
            if (_isRunning || _isPreparingEngine) return;

            _isPreparingEngine = true;
            _isStarting = true;
            _isReady = false;
            _startAttemptUtc = DateTime.UtcNow;
            _startEpoch++;
            _consecutiveHealthFailures = 0;
            SetUiStarting(0);
            Application.DoEvents();

            try
            {
                if (_engineInfo == null || !File.Exists(_engineInfo.ExecutablePath))
                {
                    string prepErr;
                    _engineInfo = EmbeddedServerRuntime.EnsureEngineReady(out prepErr);
                    if (_engineInfo == null)
                    {
                        _isStarting = false;
                        SetUiStopped("تعذر تجهيز المحرك المدمج");
                        MessageBox.Show(
                            prepErr ?? "تعذر تجهيز محرك استراحة الكامل المدمج.",
                            "خطأ في التشغيل",
                            MessageBoxButtons.OK,
                            MessageBoxIcon.Error
                        );
                        return;
                    }
                }

                // Release any orphaned alkamel-engine.exe from an earlier unexpected termination before checking port availability
                CleanupStaleEngineProcesses(_engineInfo.ExecutablePath);

                string busyReason;
                if (!IsPortFreeOnSystem(_activePort, out busyReason))
                {
                    _isStarting = false;
                    _portWarnLabel.Text = busyReason;
                    _portWarnLabel.Visible = true;
                    SetUiStopped("تعارض في المنفذ " + _activePort);
                    return;
                }

                _engineInfoLabel.Text = _engineInfo.ModeLabel + " — البيانات في: " + _baseDir;

                // Ensure firewall rules exist asynchronously when elevated so netsh never delays port bind
                string fwEnginePath = _engineInfo.ExecutablePath;
                int fwPort = _activePort;
                ThreadPool.QueueUserWorkItem(delegate
                {
                    try
                    {
                        bool fwOk = WindowsFirewallHelper.EnsureRulesSilentlyIfElevated(Application.ExecutablePath, fwEnginePath, fwPort);
                        if (!IsDisposed)
                        {
                            BeginInvoke((Action)(() => UpdateFirewallButtonAppearance(fwOk)));
                        }
                    }
                    catch { }
                });

                _intentionalStop = false;
                ProcessStartInfo psi = new ProcessStartInfo
                {
                    FileName = _engineInfo.ExecutablePath,
                    Arguments = _engineInfo.BuildArguments(_activePort, null),
                    WorkingDirectory = _baseDir,
                    UseShellExecute = false,
                    CreateNoWindow = true
                };
                psi.EnvironmentVariables["ALKAMEL_DATA_DIR"] = _baseDir;
                psi.EnvironmentVariables["ALKAMEL_SINGLE_EXE"] = "1";
                psi.EnvironmentVariables["PORT"] = _activePort.ToString();
                psi.EnvironmentVariables["SERVER_HOST"] = _activeHost;
                psi.EnvironmentVariables["BIND_HOST"] = _activeBind;

                int spawnEpoch = _startEpoch;
                _serverProcess = new Process { StartInfo = psi, EnableRaisingEvents = true };
                _serverProcess.Exited += (s, e) =>
                {
                    if (!_intentionalStop && !IsDisposed)
                    {
                        try
                        {
                            BeginInvoke((Action)(() =>
                            {
                                if (spawnEpoch != _startEpoch) return;
                                _isRunning = false;
                                _isStarting = false;
                                _isReady = false;
                                _readinessTimer.Stop();
                                _healthTimer.Stop();
                                SetUiStopped("السيرفر متوقف حالياً");
                            }));
                        }
                        catch { }
                    }
                };
                _serverProcess.Start();
                _isRunning = true;
                _isStarting = true;
                _isReady = false;
                _startAttemptUtc = DateTime.UtcNow;
                SetUiStarting(0);
                _readinessTimer.Start();
                TriggerReadinessProbeAsync();
            }
            catch (Exception ex)
            {
                _isRunning = false;
                _isStarting = false;
                _isReady = false;
                _readinessTimer.Stop();
                SetUiStopped("تعذر تشغيل السيرفر");
                MessageBox.Show(
                    "فشل تشغيل سيرفر استراحة الكامل المدمج:\n" + ex.Message,
                    "خطأ في التشغيل",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error
                );
            }
            finally
            {
                _isPreparingEngine = false;
            }
        }

        private void StopServerProcess()
        {
            _intentionalStop = true;
            _startEpoch++;
            _readinessTimer.Stop();
            _healthTimer.Stop();
            if (_serverProcess != null)
            {
                try
                {
                    if (!_serverProcess.HasExited)
                    {
                        _serverProcess.Kill();
                        _serverProcess.WaitForExit(3000);
                    }
                }
                catch { }
                try { _serverProcess.Dispose(); } catch { }
                _serverProcess = null;
            }
            _isRunning = false;
            _isStarting = false;
            _isReady = false;
            _consecutiveHealthFailures = 0;
            SetUiStopped("السيرفر متوقف حالياً");
        }

        private void CheckServerProcessHealth()
        {
            if (_serverProcess == null || _serverProcess.HasExited)
            {
                _isRunning = false;
                _isStarting = false;
                _isReady = false;
                _readinessTimer.Stop();
                _healthTimer.Stop();
                SetUiStopped("السيرفر متوقف حالياً");
                return;
            }

            if (!_isReady) return;
            if (Interlocked.CompareExchange(ref _probeInFlight, 1, 0) != 0) return;

            int epoch = _startEpoch;
            string host = _activeHost;
            string bind = _activeBind;
            int port = _activePort;

            ThreadPool.QueueUserWorkItem(delegate
            {
                bool alive = false;
                try
                {
                    alive = ProbeServerEndpointReady(host, bind, port);
                }
                catch
                {
                    alive = false;
                }
                finally
                {
                    Interlocked.Exchange(ref _probeInFlight, 0);
                }

                if (IsDisposed) return;
                try
                {
                    BeginInvoke((Action)(() =>
                    {
                        if (IsDisposed || epoch != _startEpoch || !_isRunning || _serverProcess == null || _serverProcess.HasExited) return;
                        if (alive)
                        {
                            if (_consecutiveHealthFailures >= 3 || !_isReady)
                            {
                                _isReady = true;
                                SetUiRunning();
                            }
                            _consecutiveHealthFailures = 0;
                        }
                        else
                        {
                            _consecutiveHealthFailures++;
                            if (_consecutiveHealthFailures >= 3)
                            {
                                _statusBadge.Text = "المنفذ " + _activePort + " لا يستجيب حالياً — جاري إعادة التحقق...";
                                _statusBadge.BackColor = Color.FromArgb(217, 119, 6);
                            }
                        }
                    }));
                }
                catch { }
            });
        }

        private void SetUiStarting(int elapsedSeconds)
        {
            _statusBadge.Text = "جاري تشغيل المحرك والتحقق من المنفذ " + _activePort + "... (" + elapsedSeconds + " ث)";
            _statusBadge.BackColor = Color.FromArgb(217, 119, 6);

            _btnOpenAdmin.Enabled = false;
            _btnOpenAdmin.SubBadgeText = "جاري الإقلاع...";
            _btnOpenAdmin.Invalidate();
            _toolTip.SetToolTip(_btnOpenAdmin, "يتم تفعيل الزر تلقائياً فور جاهزية المنفذ " + _activePort + " واستجابة الخادم");

            _btnOpenMagazine.Enabled = false;
            _btnOpenMagazine.Text = "واجهة الاستراحة";
            _btnOpenMagazine.SubBadgeText = "جاري الإقلاع...";
            _btnOpenMagazine.IconGlyph = "\u23F3";
            _btnOpenMagazine.BaseColor = Color.FromArgb(71, 85, 105);
            _btnOpenMagazine.IconStripColor = Color.FromArgb(51, 65, 85);
            _btnOpenMagazine.Invalidate();
            _toolTip.SetToolTip(_btnOpenMagazine, "يتم تفعيل الزر تلقائياً فور جاهزية المنفذ " + _activePort + " واستجابة الخادم");

            _btnToggleServer.Text = "إيقاف السيرفر";
            _btnToggleServer.IconGlyph = "\u23FB";
            _btnToggleServer.BaseColor = Color.FromArgb(217, 83, 79);
            _btnToggleServer.IconStripColor = Color.FromArgb(192, 66, 62);
            _btnToggleServer.Invalidate();
            UpdateFooterUrl();
        }

        private void SetUiRunning()
        {
            _statusBadge.Text = "استراحة الكامل مفعلة وتعمل جيداً";
            _statusBadge.BackColor = Color.FromArgb(72, 199, 116);

            _btnOpenAdmin.Enabled = true;
            _btnOpenAdmin.SubBadgeText = "";
            _btnOpenAdmin.Invalidate();
            _toolTip.SetToolTip(_btnOpenAdmin, "فتح لوحة التحكم مباشرة على " + BuildAccessUrl("/admin"));

            _btnOpenMagazine.Enabled = true;
            _btnOpenMagazine.Text = "واجهة الاستراحة";
            _btnOpenMagazine.SubBadgeText = "";
            _btnOpenMagazine.IconGlyph = "\u25A3";
            _btnOpenMagazine.BaseColor = Color.FromArgb(199, 44, 44);
            _btnOpenMagazine.IconStripColor = Color.FromArgb(172, 34, 34);
            _btnOpenMagazine.Invalidate();
            _toolTip.SetToolTip(_btnOpenMagazine, "فتح واجهة استراحة الكامل مباشرة في المتصفح");

            _btnToggleServer.Text = "إيقاف السيرفر";
            _btnToggleServer.IconGlyph = "\u23FB";
            _btnToggleServer.BaseColor = Color.FromArgb(217, 83, 79);
            _btnToggleServer.IconStripColor = Color.FromArgb(192, 66, 62);
            _btnToggleServer.Invalidate();
            UpdateFooterUrl();
        }

        private void SetUiStopped(string statusText)
        {
            _statusBadge.Text = statusText;
            _statusBadge.BackColor = Color.FromArgb(201, 42, 42);

            _btnOpenAdmin.Enabled = true;
            _btnOpenAdmin.SubBadgeText = "";
            _btnOpenAdmin.Invalidate();
            _toolTip.SetToolTip(_btnOpenAdmin, "تشغيل السيرفر المدمج وفتح لوحة التحكم تلقائياً فور الجاهزية");

            _btnOpenMagazine.Enabled = true;
            _btnOpenMagazine.Text = "واجهة الاستراحة";
            _btnOpenMagazine.SubBadgeText = "وضع الصيانة";
            _btnOpenMagazine.IconGlyph = "\u26A0";
            _btnOpenMagazine.BaseColor = Color.FromArgb(146, 64, 14);
            _btnOpenMagazine.IconStripColor = Color.FromArgb(120, 53, 15);
            _btnOpenMagazine.Invalidate();
            _toolTip.SetToolTip(_btnOpenMagazine, "وضع الصيانة — السيرفر متوقف حالياً، سيتم فتح صفحة الصيانة المحلية بدلاً من الرابط المتوقف");

            _btnToggleServer.Text = "تشغيل السيرفر";
            _btnToggleServer.IconGlyph = "\u25B6";
            _btnToggleServer.BaseColor = Color.FromArgb(34, 197, 94);
            _btnToggleServer.IconStripColor = Color.FromArgb(22, 163, 74);
            _btnToggleServer.Invalidate();
            UpdateFooterUrl();
        }

        private int GetEffectivePort()
        {
            int parsed;
            string err;
            if (_portCombo != null && TryParseSelectedPort(out parsed, out err))
            {
                return parsed;
            }
            return IsValidUserPort(_activePort) ? _activePort : 3000;
        }

        private string BuildAccessUrlForPort(string hostValue, int port, string suffix)
        {
            string host = string.IsNullOrEmpty(hostValue) || hostValue == "0.0.0.0" ? "localhost" : hostValue;
            string portPart = port == 80 ? "" : (":" + port);
            return "http://" + host + portPart + suffix;
        }

        private string BuildAccessUrl(string suffix)
        {
            return BuildAccessUrlForPort(_activeHost, _activePort, suffix);
        }

        private void UpdateFooterUrl()
        {
            if (_isReady && _isRunning)
            {
                _urlFooterLabel.ForeColor = Color.FromArgb(125, 211, 252);
                _urlFooterLabel.Text = BuildAccessUrl("") + "   |   " + BuildAccessUrl("/admin");
            }
            else if (_isStarting || _isPreparingEngine)
            {
                int elapsedSec = Math.Max(0, (int)(DateTime.UtcNow - _startAttemptUtc).TotalSeconds);
                _urlFooterLabel.ForeColor = Color.FromArgb(253, 224, 71);
                _urlFooterLabel.Text = "جاري انتظار جاهزية المنفذ " + _activePort + " (" + elapsedSec + " ث) — ستُفتح الروابط فور استجابة السيرفر";
            }
            else
            {
                _urlFooterLabel.ForeColor = Color.FromArgb(252, 211, 77);
                _urlFooterLabel.Text = "وضع الصيانة — السيرفر متوقف حالياً (اضغط تشغيل السيرفر بالأخضر أو لوحة التحكم)";
            }
        }

        private void OpenMagazineOrMaintenance()
        {
            if (_isReady && _isRunning)
            {
                OpenUrlInBrowser("");
                return;
            }
            if (_isStarting || _isPreparingEngine)
            {
                OpenLocalWaitingOrMaintenancePage("starting", "");
                return;
            }
            OpenLocalWaitingOrMaintenancePage("maintenance", "");
        }

        private static string EscapeJsSingleQuoted(string value)
        {
            if (string.IsNullOrEmpty(value)) return "";
            return value
                .Replace("\\", "\\\\")
                .Replace("'", "\\'")
                .Replace("\r", "")
                .Replace("\n", "");
        }

        private static string ReadEmbeddedMaintenanceTemplate()
        {
            try
            {
                Assembly asm = Assembly.GetExecutingAssembly();
                using (Stream rs = asm.GetManifestResourceStream("maintenance.html"))
                {
                    if (rs != null)
                    {
                        using (StreamReader sr = new StreamReader(rs, Encoding.UTF8))
                        {
                            return sr.ReadToEnd();
                        }
                    }
                }
            }
            catch { }
            return null;
        }

        private static string BuildEmbeddedMaintenanceHtml(string targetUrl, string fallbackUrl, int port, string logoSrc, string mode, string targetPath)
        {
            string safeTarget = EscapeJsSingleQuoted(targetUrl);
            string safeFallback = EscapeJsSingleQuoted(fallbackUrl);
            string safeLogo = EscapeJsSingleQuoted(string.IsNullOrEmpty(logoSrc) ? "/assets/straha-logo.png" : logoSrc);
            string safeMode = string.Equals(mode, "starting", StringComparison.OrdinalIgnoreCase) ? "starting" : "maintenance";
            string safePath = EscapeJsSingleQuoted(string.IsNullOrEmpty(targetPath) ? "" : targetPath);
            int retryMs = safeMode == "starting" ? 1200 : 1800;
            StringBuilder sb = new StringBuilder();
            sb.AppendLine("<!DOCTYPE html>");
            sb.AppendLine("<html lang=\"ar\" dir=\"rtl\">");
            sb.AppendLine("<head>");
            sb.AppendLine("  <meta charset=\"UTF-8\">");
            sb.AppendLine("  <meta name=\"viewport\" content=\"width=device-width, initial-scale=1.0\">");
            sb.AppendLine("  <title>استراحة الكامل — " + (safeMode == "starting" ? "جاري تشغيل السيرفر" : "وضع الصيانة") + "</title>");
            sb.AppendLine("  <style>");
            sb.AppendLine("    *{box-sizing:border-box;margin:0;padding:0}");
            sb.AppendLine("    body{min-height:100vh;display:flex;align-items:center;justify-content:center;padding:20px;font-family:'Segoe UI',Tahoma,Arial,sans-serif;background:radial-gradient(circle at top,#3b1d6e 0%,#140b29 60%,#090514 100%);color:#f8fafc}");
            sb.AppendLine("    .card{width:100%;max-width:560px;background:rgba(24,14,48,.95);border:1px solid rgba(167,139,250,.28);border-radius:20px;padding:34px 28px;text-align:center;box-shadow:0 24px 60px rgba(0,0,0,.55)}");
            sb.AppendLine("    .logo-wrap{width:96px;height:96px;margin:0 auto 16px;border-radius:20px;overflow:hidden;border:1px solid rgba(167,139,250,.35);box-shadow:0 12px 30px rgba(0,0,0,.45)}");
            sb.AppendLine("    .logo-wrap img{width:100%;height:100%;object-fit:cover;display:block}");
            sb.AppendLine("    .badge{display:inline-flex;align-items:center;gap:8px;padding:7px 14px;border-radius:999px;background:rgba(245,158,11,.15);border:1px solid rgba(245,158,11,.45);color:#fcd34d;font-size:13px;font-weight:700;margin-bottom:14px}");
            sb.AppendLine("    .dot{width:9px;height:9px;border-radius:50%;background:#f59e0b}");
            sb.AppendLine("    .brand{font-size:14px;font-weight:700;color:#c084fc;margin-bottom:8px}");
            sb.AppendLine("    h1{font-size:23px;line-height:1.5;font-weight:800;margin-bottom:12px}");
            sb.AppendLine("    p{color:#cbd5e1;font-size:14.5px;line-height:1.8;margin-bottom:20px}");
            sb.AppendLine("    .info{background:rgba(15,9,32,.88);border:1px solid rgba(167,139,250,.25);border-radius:12px;padding:12px 14px;margin-bottom:22px;font-family:Consolas,monospace;font-size:13px;color:#ddd6fe;direction:ltr;word-break:break-all}");
            sb.AppendLine("    button{border:none;border-radius:12px;padding:13px 28px;min-height:48px;background:linear-gradient(135deg,#7c3aed,#5b21b6);color:#fff;font-family:inherit;font-size:15px;font-weight:700;cursor:pointer;box-shadow:0 10px 24px rgba(124,58,237,.38)}");
            sb.AppendLine("    button:disabled{opacity:.65;cursor:wait}");
            sb.AppendLine("    .status{margin-top:16px;min-height:22px;font-size:13.5px;color:#e2e8f0}");
            sb.AppendLine("    .status.ok{color:#4ade80;font-weight:700}");
            sb.AppendLine("    .status.wait{color:#fcd34d}");
            sb.AppendLine("  </style>");
            sb.AppendLine("</head>");
            sb.AppendLine("<body>");
            sb.AppendLine("  <main class=\"card\">");
            sb.AppendLine("    <div class=\"logo-wrap\"><img id=\"brandLogoImg\" src=\"\" alt=\"شعار استراحة الكامل\"></div>");
            sb.AppendLine("    <div class=\"badge\"><span class=\"dot\"></span><span id=\"badgeLabel\">" + (safeMode == "starting" ? "جاري تشغيل المحرك..." : "وضع الصيانة") + "</span></div>");
            sb.AppendLine("    <div class=\"brand\">استراحة الكامل</div>");
            sb.AppendLine("    <h1 id=\"headingText\">" + (safeMode == "starting" ? "جاري تشغيل سيرفر استراحة الكامل الآن..." : "الاستراحة في وضع الصيانة وسيتم فتحها قريباً") + "</h1>");
            sb.AppendLine("    <p id=\"descText\">" + (safeMode == "starting" ? "يتم التحقق تلقائياً من جاهزية المنفذ كل ثانية وسيتم فتح الصفحة فور استجابة المحرك." : "الخادم متوقف حالياً لأعمال الصيانة أو التحديث. سيتم إعادة توجيهك تلقائياً فور تشغيل السيرفر على المنفذ المختار.") + "</p>");
            sb.AppendLine("    <div class=\"info\" id=\"targetInfo\"></div>");
            sb.AppendLine("    <button type=\"button\" id=\"retryBtn\">إعادة التحقق</button>");
            sb.AppendLine("    <div class=\"status wait\" id=\"statusText\">جاري التحقق التلقائي من المنفذ...</div>");
            sb.AppendLine("  </main>");
            sb.AppendLine("  <script>");
            sb.AppendLine("    /*__ALKAMEL_CONFIG_START__*/");
            sb.AppendLine("    window.ALKAMEL_MAINTENANCE_CONFIG = { targetUrl: '" + safeTarget + "', fallbackUrl: '" + safeFallback + "', targetPath: '" + safePath + "', mode: '" + safeMode + "', retryIntervalMs: " + retryMs + ", port: " + port + ", logoSrc: '" + safeLogo + "' };");
            sb.AppendLine("    /*__ALKAMEL_CONFIG_END__*/");
            sb.AppendLine("    (function(){");
            sb.AppendLine("      var cfg = window.ALKAMEL_MAINTENANCE_CONFIG || {};");
            sb.AppendLine("      var logoEl = document.getElementById('brandLogoImg');");
            sb.AppendLine("      if(logoEl && cfg.logoSrc){ logoEl.src = cfg.logoSrc; }");
            sb.AppendLine("      var target = String(cfg.targetUrl || 'http://127.0.0.1:3000').replace(/\\/+$/, '');");
            sb.AppendLine("      var fallback = String(cfg.fallbackUrl || 'http://127.0.0.1:3000').replace(/\\/+$/, '');");
            sb.AppendLine("      var targetPath = String(cfg.targetPath || '');");
            sb.AppendLine("      if(targetPath && targetPath.charAt(0) !== '/') targetPath = '/' + targetPath;");
            sb.AppendLine("      var port = cfg.port || 3000;");
            sb.AppendLine("      var retryMs = Math.max(1000, Math.min(2500, Number(cfg.retryIntervalMs) || 1200));");
            sb.AppendLine("      var startedAt = Date.now();");
            sb.AppendLine("      var info = document.getElementById('targetInfo');");
            sb.AppendLine("      var btn = document.getElementById('retryBtn');");
            sb.AppendLine("      var status = document.getElementById('statusText');");
            sb.AppendLine("      var checking = false;");
            sb.AppendLine("      var redirected = false;");
            sb.AppendLine("      info.textContent = target + targetPath + '  (Port: ' + port + ')';");
            sb.AppendLine("      function probe(base){");
            sb.AppendLine("        return new Promise(function(resolve){");
            sb.AppendLine("          var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;");
            sb.AppendLine("          var t = setTimeout(function(){ if(ctrl){try{ctrl.abort();}catch(e){}} resolve(false); }, 1100);");
            sb.AppendLine("          fetch(base + '/api/health?_t=' + Date.now(), { mode:'no-cors', cache:'no-store', signal: ctrl ? ctrl.signal : undefined })");
            sb.AppendLine("            .then(function(){ clearTimeout(t); resolve(true); })");
            sb.AppendLine("            .catch(function(){ clearTimeout(t); resolve(false); });");
            sb.AppendLine("        });");
            sb.AppendLine("      }");
            sb.AppendLine("      function checkNow(manual){");
            sb.AppendLine("        if(checking || redirected) return;");
            sb.AppendLine("        checking = true; btn.disabled = true;");
            sb.AppendLine("        var sec = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));");
            sb.AppendLine("        status.className = 'status wait';");
            sb.AppendLine("        status.textContent = 'جاري التحقق من جاهزية المنفذ ' + port + '... (' + sec + ' ث)';");
            sb.AppendLine("        probe(target).then(function(ok){");
            sb.AppendLine("          if(ok) return target;");
            sb.AppendLine("          if(fallback && fallback !== target){ return probe(fallback).then(function(ok2){ return ok2 ? fallback : null; }); }");
            sb.AppendLine("          return null;");
            sb.AppendLine("        }).then(function(live){");
            sb.AppendLine("          if(live){");
            sb.AppendLine("            redirected = true;");
            sb.AppendLine("            status.className = 'status ok';");
            sb.AppendLine("            status.textContent = 'السيرفر جاهز الآن! جاري الفتح التلقائي...';");
            sb.AppendLine("            setTimeout(function(){ window.location.href = live + (targetPath || '/'); }, 220);");
            sb.AppendLine("            return;");
            sb.AppendLine("          }");
            sb.AppendLine("          var sec2 = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));");
            sb.AppendLine("          status.className = 'status wait';");
            sb.AppendLine("          status.textContent = (cfg.mode === 'starting' ? 'جاري تشغيل المحرك على المنفذ ' : 'السيرفر متوقف على المنفذ ') + port + ' (' + sec2 + ' ث) — إعادة المحاولة تلقائياً...';");
            sb.AppendLine("        }).finally(function(){ checking = false; if(!redirected) btn.disabled = false; });");
            sb.AppendLine("      }");
            sb.AppendLine("      btn.addEventListener('click', function(){ checkNow(true); });");
            sb.AppendLine("      setInterval(function(){ checkNow(false); }, retryMs);");
            sb.AppendLine("      setTimeout(function(){ checkNow(false); }, 250);");
            sb.AppendLine("    })();");
            sb.AppendLine("  </script>");
            sb.AppendLine("</body>");
            sb.AppendLine("</html>");
            return sb.ToString();
        }

        private void OpenLocalWaitingOrMaintenancePage(string mode, string targetPath)
        {
            int port = GetEffectivePort();
            string targetUrl = BuildAccessUrlForPort(_activeHost, port, "");
            string fallbackUrl = BuildAccessUrlForPort("127.0.0.1", port, "");
            string logoSrc = BuildEmbeddedLogoDataUri();
            string safeMode = string.Equals(mode, "starting", StringComparison.OrdinalIgnoreCase) ? "starting" : "maintenance";
            string safePath = string.IsNullOrEmpty(targetPath) ? "" : targetPath;
            int retryMs = safeMode == "starting" ? 1200 : 1800;

            string configBlock =
                "/*__ALKAMEL_CONFIG_START__*/\r\n" +
                "    window.ALKAMEL_MAINTENANCE_CONFIG = { targetUrl: '" + EscapeJsSingleQuoted(targetUrl) + "', fallbackUrl: '" + EscapeJsSingleQuoted(fallbackUrl) + "', targetPath: '" + EscapeJsSingleQuoted(safePath) + "', mode: '" + safeMode + "', retryIntervalMs: " + retryMs + ", port: " + port + ", logoSrc: '" + EscapeJsSingleQuoted(logoSrc) + "' };\r\n" +
                "    /*__ALKAMEL_CONFIG_END__*/";

            string htmlContent = null;
            string embeddedTemplate = ReadEmbeddedMaintenanceTemplate();
            if (!string.IsNullOrEmpty(embeddedTemplate))
            {
                try
                {
                    string pattern = "/\\*__ALKAMEL_CONFIG_START__\\*/[\\s\\S]*?/\\*__ALKAMEL_CONFIG_END__\\*/";
                    if (Regex.IsMatch(embeddedTemplate, pattern))
                    {
                        htmlContent = Regex.Replace(embeddedTemplate, pattern, configBlock.Replace("$", "$$"));
                    }
                    else if (embeddedTemplate.IndexOf("</head>", StringComparison.OrdinalIgnoreCase) >= 0)
                    {
                        string injectedScript = "<script>\r\n    " + configBlock + "\r\n  </script>\r\n</head>";
                        htmlContent = Regex.Replace(embeddedTemplate, "</head>", injectedScript.Replace("$", "$$"), RegexOptions.IgnoreCase);
                    }
                }
                catch
                {
                    htmlContent = null;
                }
            }

            if (string.IsNullOrEmpty(htmlContent))
            {
                htmlContent = BuildEmbeddedMaintenanceHtml(targetUrl, fallbackUrl, port, logoSrc, safeMode, safePath);
            }

            string fileName = safeMode == "starting" ? "starting.html" : "maintenance.html";
            string launchPath = null;
            string[] writeTargets =
            {
                Path.Combine(EmbeddedServerRuntime.GetAppDataDirectory(), fileName),
                Path.Combine(Path.GetTempPath(), "alkamel-straha-" + fileName)
            };

            foreach (string outPath in writeTargets)
            {
                try
                {
                    File.WriteAllText(outPath, htmlContent, new UTF8Encoding(false));
                    launchPath = outPath;
                    break;
                }
                catch { }
            }

            if (string.IsNullOrEmpty(launchPath) || !File.Exists(launchPath))
            {
                MessageBox.Show(
                    safeMode == "starting"
                        ? "جاري تشغيل سيرفر استراحة الكامل... يرجى الانتظار لحظات حتى تصبح الشارة خضراء."
                        : "الاستراحة في وضع الصيانة وسيتم فتحها قريباً. اضغط «تشغيل السيرفر» لإعادة تشغيلها.",
                    "استراحة الكامل",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Information
                );
                return;
            }

            try
            {
                Process.Start(new ProcessStartInfo { FileName = launchPath, UseShellExecute = true });
            }
            catch (Exception ex)
            {
                MessageBox.Show(
                    "تعذر فتح صفحة الانتظار/الصيانة المحلية:\n" + ex.Message,
                    "تنبيه",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Warning
                );
            }
        }

        private void OpenLocalMaintenancePage()
        {
            OpenLocalWaitingOrMaintenancePage("maintenance", "");
        }

        private void OpenUrlInBrowser(string suffix)
        {
            if (!_isRunning && !_isStarting)
            {
                StartServerProcess();
            }
            // Never open the raw http://10.10.10.10:3000/admin URL before real TCP/HTTP readiness (avoids ERR_CONNECTION_REFUSED)
            if (!_isReady)
            {
                OpenLocalWaitingOrMaintenancePage("starting", suffix);
                return;
            }
            string url = BuildAccessUrl(suffix);
            try
            {
                Process.Start(new ProcessStartInfo { FileName = url, UseShellExecute = true });
            }
            catch (Exception ex)
            {
                MessageBox.Show("تعذر فتح الرابط: " + url + "\n" + ex.Message, "تنبيه", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
        }
    }

    internal static class Program
    {
        private static int RunFirewallSetupMode(string baseDir, int? cliPort, string explicitEnginePath)
        {
            string host = "";
            string bind = "";
            int port = 3000;
            ManagerSettingsStore.Load(baseDir, ref host, ref bind, ref port);
            if (cliPort.HasValue && (cliPort.Value == 80 || (cliPort.Value >= 1024 && cliPort.Value <= 65535)))
            {
                port = cliPort.Value;
            }

            string enginePath = explicitEnginePath;
            if (string.IsNullOrEmpty(enginePath))
            {
                enginePath = EmbeddedServerRuntime.GetStableEngineExecutablePath();
            }

            string fwErr;
            bool ok = WindowsFirewallHelper.ApplyPermanentRules(Application.ExecutablePath, enginePath, port, out fwErr);
            if (!ok && !string.IsNullOrEmpty(fwErr))
            {
                try { Console.Error.WriteLine(fwErr); } catch { }
            }
            return ok ? 0 : 1;
        }

        private static readonly object HeadlessLogLock = new object();

        private static bool TryParseValidPort(string raw, out int port)
        {
            port = 0;
            if (string.IsNullOrEmpty(raw)) return false;
            int p;
            if (!int.TryParse(raw.Trim(), out p)) return false;
            if (p == 80 || (p >= 1024 && p <= 65535))
            {
                port = p;
                return true;
            }
            return false;
        }

        private static void WriteHeadlessLog(string logFilePath, string message, bool isError)
        {
            if (message == null) return;
            lock (HeadlessLogLock)
            {
                try
                {
                    if (isError)
                    {
                        Console.Error.WriteLine(message);
                        Console.Error.Flush();
                    }
                    else
                    {
                        Console.Out.WriteLine(message);
                        Console.Out.Flush();
                    }
                }
                catch { }

                if (!string.IsNullOrEmpty(logFilePath))
                {
                    try
                    {
                        string dir = Path.GetDirectoryName(logFilePath);
                        if (!string.IsNullOrEmpty(dir) && !Directory.Exists(dir))
                        {
                            Directory.CreateDirectory(dir);
                        }
                        string prefix = isError ? "[ERR] " : "[OUT] ";
                        File.AppendAllText(logFilePath, DateTime.UtcNow.ToString("o") + " " + prefix + message + Environment.NewLine, new UTF8Encoding(false));
                    }
                    catch { }
                }
            }
        }

        private static string EnsureWritableDataDirectory(string preferredDir, out bool fellBack)
        {
            fellBack = false;
            try
            {
                if (!string.IsNullOrEmpty(preferredDir))
                {
                    if (!Directory.Exists(preferredDir)) Directory.CreateDirectory(preferredDir);
                    string probe = Path.Combine(preferredDir, ".alkamel-write-probe-" + Process.GetCurrentProcess().Id);
                    File.WriteAllText(probe, "ok");
                    try { File.Delete(probe); } catch { }
                    return preferredDir;
                }
            }
            catch { }

            fellBack = true;
            return EmbeddedServerRuntime.GetAppDataDirectory();
        }

        private static int RunHeadless(string baseDir, string[] args, int? cliPort, string cliBind)
        {
            string logFilePath = null;

            AppDomain.CurrentDomain.UnhandledException += delegate(object sender, UnhandledExceptionEventArgs ue)
            {
                string detail = ue != null && ue.ExceptionObject != null ? ue.ExceptionObject.ToString() : "Unknown fatal exception";
                WriteHeadlessLog(logFilePath, "[HEADLESS FATAL] Unhandled exception: " + detail, true);
            };

            try
            {
                bool fellBackDataDir;
                string dataDir = EnsureWritableDataDirectory(baseDir, out fellBackDataDir);
                logFilePath = Path.Combine(Path.Combine(dataDir, "logs"), "headless-startup.log");

                if (fellBackDataDir)
                {
                    WriteHeadlessLog(logFilePath, "[HEADLESS WARN] Base directory is not writable; using fallback data directory: " + dataDir, true);
                }

                WriteHeadlessLog(logFilePath, "[HEADLESS] Preparing embedded server engine...", false);
                string err;
                EmbeddedEngineLaunchInfo engine = EmbeddedServerRuntime.EnsureEngineReady(out err);
                if (engine == null)
                {
                    WriteHeadlessLog(logFilePath, "[HEADLESS ERROR] " + (err ?? "Embedded server engine missing."), true);
                    return 1;
                }

                string host = "";
                string bind = "";
                int port = 3000;
                ManagerSettingsStore.Load(dataDir, ref host, ref bind, ref port);

                int envPort;
                if (cliPort.HasValue && (cliPort.Value == 80 || (cliPort.Value >= 1024 && cliPort.Value <= 65535)))
                {
                    port = cliPort.Value;
                }
                else if (TryParseValidPort(Environment.GetEnvironmentVariable("PORT"), out envPort))
                {
                    port = envPort;
                }

                List<NicOption> activeNics = NetworkInterfaceHelper.DiscoverActiveNicOptions(host);
                string resolvedHost;
                string resolvedBind;
                int chosenIdx;
                NetworkInterfaceHelper.ResolveStartupSelection(
                    activeNics,
                    host,
                    bind,
                    out resolvedHost,
                    out resolvedBind,
                    out chosenIdx
                );
                host = resolvedHost;

                // In headless mode, bind to 0.0.0.0 by default so http://127.0.0.1:<port>/api/health
                // AND LAN interface URLs respond immediately (unless caller explicitly requested a bind host).
                string explicitBind = !string.IsNullOrEmpty(cliBind) ? cliBind.Trim() : "";
                if (string.IsNullOrEmpty(explicitBind))
                {
                    string envBind = Environment.GetEnvironmentVariable("BIND_HOST");
                    if (string.IsNullOrEmpty(envBind)) envBind = Environment.GetEnvironmentVariable("HOST");
                    if (!string.IsNullOrEmpty(envBind)) explicitBind = envBind.Trim();
                }
                bind = !string.IsNullOrEmpty(explicitBind) ? explicitBind : "0.0.0.0";

                // Apply firewall rules asynchronously so netsh never delays HTTP server startup in headless/CI mode
                string fwManagerPath = Application.ExecutablePath;
                string fwEnginePath = engine.ExecutablePath;
                int fwPort = port;
                ThreadPool.QueueUserWorkItem(delegate
                {
                    WindowsFirewallHelper.EnsureRulesSilentlyIfElevated(fwManagerPath, fwEnginePath, fwPort);
                });

                string launchArgs = engine.BuildArguments(port, args);
                WriteHeadlessLog(
                    logFilePath,
                    "[HEADLESS] Launching engine=" + engine.ExecutablePath + " bind=" + bind + " host=" + host + " port=" + port + " dataDir=" + dataDir,
                    false
                );

                ProcessStartInfo psi = new ProcessStartInfo
                {
                    FileName = engine.ExecutablePath,
                    Arguments = launchArgs,
                    WorkingDirectory = dataDir,
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    StandardOutputEncoding = Encoding.UTF8,
                    StandardErrorEncoding = Encoding.UTF8
                };
                psi.EnvironmentVariables["ALKAMEL_DATA_DIR"] = dataDir;
                psi.EnvironmentVariables["ALKAMEL_SINGLE_EXE"] = "1";
                psi.EnvironmentVariables["ALKAMEL_HEADLESS"] = "1";
                psi.EnvironmentVariables["PORT"] = port.ToString();
                psi.EnvironmentVariables["SERVER_HOST"] = host;
                psi.EnvironmentVariables["BIND_HOST"] = bind;

                Process child = null;
                AppDomain.CurrentDomain.ProcessExit += delegate
                {
                    try
                    {
                        if (child != null && !child.HasExited) child.Kill();
                    }
                    catch { }
                };

                using (child = new Process())
                {
                    child.StartInfo = psi;
                    child.OutputDataReceived += delegate(object sender, DataReceivedEventArgs e)
                    {
                        if (e != null && e.Data != null) WriteHeadlessLog(logFilePath, e.Data, false);
                    };
                    child.ErrorDataReceived += delegate(object sender, DataReceivedEventArgs e)
                    {
                        if (e != null && e.Data != null) WriteHeadlessLog(logFilePath, e.Data, true);
                    };

                    if (!child.Start())
                    {
                        WriteHeadlessLog(logFilePath, "[HEADLESS ERROR] Process.Start returned false for embedded engine.", true);
                        return 1;
                    }

                    child.BeginOutputReadLine();
                    child.BeginErrorReadLine();
                    child.WaitForExit();
                    int code = child.ExitCode;
                    if (code != 0)
                    {
                        WriteHeadlessLog(logFilePath, "[HEADLESS ERROR] Embedded server engine exited with code " + code, true);
                    }
                    return code;
                }
            }
            catch (Exception ex)
            {
                WriteHeadlessLog(logFilePath, "[HEADLESS FATAL] " + ex.ToString(), true);
                return 1;
            }
        }

        [STAThread]
        private static int Main(string[] args)
        {
            string baseDir = AppDomain.CurrentDomain.BaseDirectory;
            bool headless = false;
            bool setupFirewall = false;
            string explicitEnginePath = null;
            string cliBind = null;
            int? cliPort = null;

            for (int i = 0; i < args.Length; i++)
            {
                string a = (args[i] ?? "").Trim();
                if (a.Equals("--headless", StringComparison.OrdinalIgnoreCase) ||
                    a.Equals("--background", StringComparison.OrdinalIgnoreCase) ||
                    a.Equals("--cli", StringComparison.OrdinalIgnoreCase))
                {
                    headless = true;
                }
                else if (a.Equals("--setup-firewall", StringComparison.OrdinalIgnoreCase))
                {
                    setupFirewall = true;
                }
                else if (a.Equals("--engine-path", StringComparison.OrdinalIgnoreCase) && i + 1 < args.Length)
                {
                    explicitEnginePath = (args[++i] ?? "").Trim().Trim('"');
                }
                else if ((a == "--port" || a == "-p") && i + 1 < args.Length)
                {
                    int p;
                    if (int.TryParse(args[++i], out p)) cliPort = p;
                }
                else if (a.StartsWith("--port=", StringComparison.OrdinalIgnoreCase))
                {
                    int p;
                    if (int.TryParse(a.Substring(7), out p)) cliPort = p;
                }
                else if ((a.Equals("--bind", StringComparison.OrdinalIgnoreCase) || a.Equals("--host", StringComparison.OrdinalIgnoreCase)) && i + 1 < args.Length)
                {
                    cliBind = (args[++i] ?? "").Trim().Trim('"');
                }
                else if (a.StartsWith("--bind=", StringComparison.OrdinalIgnoreCase))
                {
                    cliBind = a.Substring(7).Trim().Trim('"');
                }
                else if (a.StartsWith("--host=", StringComparison.OrdinalIgnoreCase))
                {
                    cliBind = a.Substring(7).Trim().Trim('"');
                }
            }

            if (setupFirewall)
            {
                return RunFirewallSetupMode(baseDir, cliPort, explicitEnginePath);
            }

            if (headless)
            {
                return RunHeadless(baseDir, args, cliPort, cliBind);
            }

            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.Run(new ManagerForm(baseDir, cliPort));
            return 0;
        }
    }
}
