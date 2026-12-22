using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Text;
using System.Text.RegularExpressions;
using System.Windows.Forms;

namespace AlkamelMagazineManager
{
    internal sealed class NicOption
    {
        public string Ip { get; set; }
        public string BindAddress { get; set; }
        public string Label { get; set; }
        public override string ToString() { return Label; }
    }

    internal sealed class ResolvedServerEngine
    {
        public string EngineFileName { get; set; }
        public string ServerTargetPath { get; set; }
        public string WorkingDirectory { get; set; }
        public bool IsJsScript { get; set; }
        public bool IsManualOverride { get; set; }

        public string BuildArguments(int port, string[] extraArgs)
        {
            List<string> parts = new List<string>();
            if (IsJsScript)
            {
                parts.Add("\"" + ServerTargetPath + "\"");
            }

            bool hasPortArg = false;
            if (extraArgs != null)
            {
                for (int i = 0; i < extraArgs.Length; i++)
                {
                    string a = extraArgs[i] ?? "";
                    if (a.Equals("--headless", StringComparison.OrdinalIgnoreCase) ||
                        a.Equals("--background", StringComparison.OrdinalIgnoreCase) ||
                        a.Equals("--cli", StringComparison.OrdinalIgnoreCase))
                    {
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

        public string GetDisplayLabel(string baseDir)
        {
            if (string.IsNullOrEmpty(ServerTargetPath)) return "غير محدد";
            try
            {
                string fullBase = Path.GetFullPath(baseDir).TrimEnd('\\', '/') + Path.DirectorySeparatorChar;
                string fullTarget = Path.GetFullPath(ServerTargetPath);
                if (fullTarget.StartsWith(fullBase, StringComparison.OrdinalIgnoreCase))
                {
                    return fullTarget.Substring(fullBase.Length);
                }
                return fullTarget;
            }
            catch
            {
                return ServerTargetPath;
            }
        }
    }

    internal static class ServerEngineResolver
    {
        private const string ConfigFileName = "alkamel-manager.config.json";
        private const string LegacySavedPathFileName = "alkamel-manager-server.path";
        // Standalone pkg Node binaries are >= 15 MB; small C# GUI wrappers are < 1 MB
        private const long MinStandalonePkgExeBytes = 10L * 1024L * 1024L;

        public static string GetCurrentExecutablePath()
        {
            try
            {
                string exe = Application.ExecutablePath;
                if (!string.IsNullOrEmpty(exe)) return Path.GetFullPath(exe);
            }
            catch { }

            try
            {
                using (Process current = Process.GetCurrentProcess())
                {
                    if (current.MainModule != null && !string.IsNullOrEmpty(current.MainModule.FileName))
                    {
                        return Path.GetFullPath(current.MainModule.FileName);
                    }
                }
            }
            catch { }

            return "";
        }

        private static bool IsSameFilePath(string a, string b)
        {
            if (string.IsNullOrEmpty(a) || string.IsNullOrEmpty(b)) return false;
            try
            {
                return string.Equals(
                    Path.GetFullPath(a).TrimEnd('\\', '/'),
                    Path.GetFullPath(b).TrimEnd('\\', '/'),
                    StringComparison.OrdinalIgnoreCase
                );
            }
            catch
            {
                return string.Equals(a, b, StringComparison.OrdinalIgnoreCase);
            }
        }

        private static bool IsStandaloneServerExe(string filePath, string selfExePath)
        {
            if (string.IsNullOrEmpty(filePath) || !File.Exists(filePath)) return false;
            if (IsSameFilePath(filePath, selfExePath)) return false;

            string fileName = Path.GetFileName(filePath) ?? "";
            if (fileName.Equals("Alkamel-Magazine.exe", StringComparison.OrdinalIgnoreCase))
            {
                // Only treat another Alkamel-Magazine.exe as a server engine if it is a real standalone pkg binary
                try
                {
                    FileInfo fi = new FileInfo(filePath);
                    if (fi.Length < MinStandalonePkgExeBytes) return false;
                }
                catch
                {
                    return false;
                }
            }
            return true;
        }

        public static string GetLocalConfigPath(string baseDir)
        {
            return Path.Combine(baseDir, ConfigFileName);
        }

        public static string GetFallbackAppDataConfigPath()
        {
            try
            {
                string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
                if (!string.IsNullOrEmpty(localAppData))
                {
                    return Path.Combine(Path.Combine(localAppData, "AlkamelManager"), ConfigFileName);
                }
            }
            catch { }
            return null;
        }

        public static bool IsRunningFromTempZipExtract(string baseDir)
        {
            try
            {
                string norm = Path.GetFullPath(baseDir).ToLowerInvariant();
                string tempRoot = Path.GetFullPath(Path.GetTempPath()).ToLowerInvariant().TrimEnd('\\', '/');
                return norm.StartsWith(tempRoot) && (norm.Contains(".zip") || norm.Contains("temp1_") || norm.Contains("rar$"));
            }
            catch
            {
                return false;
            }
        }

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

        private static string UnescapeJsonString(string raw)
        {
            if (string.IsNullOrEmpty(raw)) return "";
            StringBuilder sb = new StringBuilder(raw.Length);
            for (int i = 0; i < raw.Length; i++)
            {
                char ch = raw[i];
                if (ch == '\\' && i + 1 < raw.Length)
                {
                    char next = raw[++i];
                    if (next == '\\') sb.Append('\\');
                    else if (next == '"') sb.Append('"');
                    else if (next == '/') sb.Append('/');
                    else if (next == 'r') sb.Append('\r');
                    else if (next == 'n') sb.Append('\n');
                    else if (next == 't') sb.Append('\t');
                    else sb.Append(next);
                }
                else
                {
                    sb.Append(ch);
                }
            }
            return sb.ToString();
        }

        private static string ExtractJsonStringField(string json, string key)
        {
            if (string.IsNullOrEmpty(json) || string.IsNullOrEmpty(key)) return null;
            Match m = Regex.Match(json, "\"" + Regex.Escape(key) + "\"\\s*:\\s*\"((?:\\\\.|[^\"\\\\])*)\"");
            if (!m.Success) return null;
            return UnescapeJsonString(m.Groups[1].Value);
        }

        public static string LoadSavedManualPath(string baseDir)
        {
            List<string> configCandidates = new List<string>();
            configCandidates.Add(GetLocalConfigPath(baseDir));
            string appDataCfg = GetFallbackAppDataConfigPath();
            if (!string.IsNullOrEmpty(appDataCfg)) configCandidates.Add(appDataCfg);

            foreach (string cfgPath in configCandidates)
            {
                try
                {
                    if (!File.Exists(cfgPath)) continue;
                    string raw = File.ReadAllText(cfgPath, Encoding.UTF8);
                    string saved = (ExtractJsonStringField(raw, "serverPath") ?? "").Trim().Trim('"');
                    if (!string.IsNullOrEmpty(saved) && File.Exists(saved))
                    {
                        return Path.GetFullPath(saved);
                    }
                }
                catch { }
            }

            // Backwards-compatible migration from legacy plain text file
            try
            {
                string legacyPathFile = Path.Combine(baseDir, LegacySavedPathFileName);
                if (File.Exists(legacyPathFile))
                {
                    string saved = (File.ReadAllText(legacyPathFile, Encoding.UTF8) ?? "").Trim().Trim('"');
                    if (!string.IsNullOrEmpty(saved) && File.Exists(saved))
                    {
                        return Path.GetFullPath(saved);
                    }
                }
            }
            catch { }

            return null;
        }

        public static void SaveManagerSettings(string baseDir, string serverFilePath, string host, string bindAddress, int port)
        {
            string normalizedServer = "";
            if (!string.IsNullOrEmpty(serverFilePath))
            {
                try { normalizedServer = Path.GetFullPath(serverFilePath); }
                catch { normalizedServer = serverFilePath; }
            }

            StringBuilder json = new StringBuilder();
            json.AppendLine("{");
            json.AppendLine("  \"serverPath\": \"" + EscapeJsonString(normalizedServer) + "\",");
            json.AppendLine("  \"port\": " + port + ",");
            json.AppendLine("  \"host\": \"" + EscapeJsonString(host ?? "") + "\",");
            json.AppendLine("  \"bindAddress\": \"" + EscapeJsonString(bindAddress ?? "0.0.0.0") + "\",");
            json.AppendLine("  \"updatedAt\": \"" + DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + "\"");
            json.AppendLine("}");
            string payload = json.ToString();

            bool savedLocally = false;
            try
            {
                File.WriteAllText(GetLocalConfigPath(baseDir), payload, new UTF8Encoding(false));
                savedLocally = true;
            }
            catch { }

            // Also keep a fallback copy in LocalAppData if local dir is read-only or temp
            string appDataCfg = GetFallbackAppDataConfigPath();
            if (!string.IsNullOrEmpty(appDataCfg) && (!savedLocally || IsRunningFromTempZipExtract(baseDir)))
            {
                try
                {
                    string dir = Path.GetDirectoryName(appDataCfg);
                    if (!string.IsNullOrEmpty(dir) && !Directory.Exists(dir)) Directory.CreateDirectory(dir);
                    File.WriteAllText(appDataCfg, payload, new UTF8Encoding(false));
                }
                catch { }
            }
        }

        public static void SaveManualPath(string baseDir, string serverFilePath, string host, string bindAddress, int port)
        {
            SaveManagerSettings(baseDir, serverFilePath, host, bindAddress, port);
        }

        public static List<string> GetSearchDirectories(string baseDir)
        {
            List<string> dirs = new List<string>();
            HashSet<string> seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

            Action<string> addDir = delegate(string candidate)
            {
                if (string.IsNullOrEmpty(candidate)) return;
                try
                {
                    string full = Path.GetFullPath(candidate).TrimEnd('\\', '/');
                    if (Directory.Exists(full) && seen.Add(full))
                    {
                        dirs.Add(full);
                    }
                }
                catch { }
            };

            // 1. Current executable directory
            addDir(baseDir);

            // 2. Subdirectories inside current directory: server/, dist/, resources/, portable-payload/
            addDir(Path.Combine(baseDir, "server"));
            addDir(Path.Combine(baseDir, "dist"));
            addDir(Path.Combine(baseDir, "resources"));
            addDir(Path.Combine(baseDir, "portable-payload"));
            addDir(Path.Combine(baseDir, "app"));

            // 3. Parent directory and its server/, dist/, resources/ subdirectories
            try
            {
                DirectoryInfo parent = Directory.GetParent(Path.GetFullPath(baseDir).TrimEnd('\\', '/'));
                if (parent != null && parent.Exists)
                {
                    addDir(parent.FullName);
                    addDir(Path.Combine(parent.FullName, "server"));
                    addDir(Path.Combine(parent.FullName, "dist"));
                    addDir(Path.Combine(parent.FullName, "resources"));
                    addDir(Path.Combine(parent.FullName, "portable-payload"));
                    addDir(Path.Combine(parent.FullName, "majalat-alkamel-server"));
                    addDir(Path.Combine(parent.FullName, "majalat-alkamel-release"));
                }
            }
            catch { }

            // 4. Process current working directory (in case launched via shortcut with custom WorkingDirectory)
            try
            {
                string cwd = Environment.CurrentDirectory;
                addDir(cwd);
                addDir(Path.Combine(cwd, "server"));
                addDir(Path.Combine(cwd, "dist"));
                addDir(Path.Combine(cwd, "resources"));
            }
            catch { }

            return dirs;
        }

        private static string ResolveNodeExecutable(string scriptDir, string baseDir)
        {
            List<string> nodeCandidates = new List<string>();
            if (!string.IsNullOrEmpty(scriptDir))
            {
                nodeCandidates.Add(Path.Combine(scriptDir, "runtime", "node.exe"));
                nodeCandidates.Add(Path.Combine(scriptDir, "node.exe"));
                try
                {
                    DirectoryInfo p = Directory.GetParent(scriptDir);
                    if (p != null)
                    {
                        nodeCandidates.Add(Path.Combine(p.FullName, "runtime", "node.exe"));
                        nodeCandidates.Add(Path.Combine(p.FullName, "node.exe"));
                    }
                }
                catch { }
            }
            if (!string.IsNullOrEmpty(baseDir))
            {
                nodeCandidates.Add(Path.Combine(baseDir, "runtime", "node.exe"));
                nodeCandidates.Add(Path.Combine(baseDir, "resources", "runtime", "node.exe"));
                nodeCandidates.Add(Path.Combine(baseDir, "server", "runtime", "node.exe"));
                nodeCandidates.Add(Path.Combine(baseDir, "node.exe"));
                try
                {
                    DirectoryInfo bp = Directory.GetParent(Path.GetFullPath(baseDir).TrimEnd('\\', '/'));
                    if (bp != null)
                    {
                        nodeCandidates.Add(Path.Combine(bp.FullName, "runtime", "node.exe"));
                    }
                }
                catch { }
            }

            foreach (string candidate in nodeCandidates)
            {
                if (!string.IsNullOrEmpty(candidate) && File.Exists(candidate))
                {
                    return Path.GetFullPath(candidate);
                }
            }

            // Check standard Windows Node.js installation paths as fallback
            string programFiles = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
            if (!string.IsNullOrEmpty(programFiles))
            {
                string stdNode = Path.Combine(programFiles, "nodejs", "node.exe");
                if (File.Exists(stdNode)) return stdNode;
            }

            return "node.exe";
        }

        public static ResolvedServerEngine ResolveExplicitFile(string filePath, string baseDir, string selfExePath, out string errorMsg)
        {
            errorMsg = null;
            if (string.IsNullOrEmpty(filePath) || !File.Exists(filePath))
            {
                errorMsg = "الملف المحدد غير موجود.";
                return null;
            }

            string fullPath = Path.GetFullPath(filePath);
            if (IsSameFilePath(fullPath, selfExePath))
            {
                errorMsg = "لا يمكن اختيار ملف مدير الواجهة نفسه كملف سيرفر. اختر Alkamel-Server.exe أو server.js.";
                return null;
            }

            string ext = (Path.GetExtension(fullPath) ?? "").ToLowerInvariant();
            string workDir = Path.GetDirectoryName(fullPath) ?? baseDir;

            if (ext == ".js" || ext == ".cjs" || ext == ".mjs")
            {
                return new ResolvedServerEngine
                {
                    EngineFileName = ResolveNodeExecutable(workDir, baseDir),
                    ServerTargetPath = fullPath,
                    WorkingDirectory = workDir,
                    IsJsScript = true,
                    IsManualOverride = true
                };
            }

            if (ext == ".exe")
            {
                string name = Path.GetFileName(fullPath) ?? "";
                if (name.Equals("Alkamel-Magazine.exe", StringComparison.OrdinalIgnoreCase) && !IsStandaloneServerExe(fullPath, selfExePath))
                {
                    errorMsg = "الملف Alkamel-Magazine.exe المختار هو واجهة المدير وليس محرك السيرفر. اختر Alkamel-Server.exe أو server.js.";
                    return null;
                }
                return new ResolvedServerEngine
                {
                    EngineFileName = fullPath,
                    ServerTargetPath = fullPath,
                    WorkingDirectory = workDir,
                    IsJsScript = false,
                    IsManualOverride = true
                };
            }

            errorMsg = "يرجى اختيار ملف صالح: Alkamel-Server.exe أو Alkamel-Magazine.exe (النسخة المدمجة) أو server.js.";
            return null;
        }

        public static ResolvedServerEngine Resolve(string baseDir, string manualOverridePath)
        {
            string selfExePath = GetCurrentExecutablePath();

            // 1. Check explicit manual override first (in-memory or persisted)
            string overrideCandidate = !string.IsNullOrEmpty(manualOverridePath)
                ? manualOverridePath
                : LoadSavedManualPath(baseDir);

            if (!string.IsNullOrEmpty(overrideCandidate) && File.Exists(overrideCandidate))
            {
                string ignoreErr;
                ResolvedServerEngine manualEngine = ResolveExplicitFile(overrideCandidate, baseDir, selfExePath, out ignoreErr);
                if (manualEngine != null) return manualEngine;
            }

            List<string> searchDirs = GetSearchDirectories(baseDir);

            // 2. First pass: look for Alkamel-Server.exe across all candidate directories
            foreach (string dir in searchDirs)
            {
                string serverExe = Path.Combine(dir, "Alkamel-Server.exe");
                if (IsStandaloneServerExe(serverExe, selfExePath))
                {
                    return new ResolvedServerEngine
                    {
                        EngineFileName = Path.GetFullPath(serverExe),
                        ServerTargetPath = Path.GetFullPath(serverExe),
                        WorkingDirectory = dir,
                        IsJsScript = false,
                        IsManualOverride = false
                    };
                }
            }

            // 3. Second pass: look for server.js paired with bundled runtime/node.exe or system node.exe
            foreach (string dir in searchDirs)
            {
                string serverJs = Path.Combine(dir, "server.js");
                if (File.Exists(serverJs))
                {
                    string fullJs = Path.GetFullPath(serverJs);
                    return new ResolvedServerEngine
                    {
                        EngineFileName = ResolveNodeExecutable(dir, baseDir),
                        ServerTargetPath = fullJs,
                        WorkingDirectory = dir,
                        IsJsScript = true,
                        IsManualOverride = false
                    };
                }
            }

            // 4. Third pass: look for standalone bundled Alkamel-Magazine.exe in another folder (never self!)
            foreach (string dir in searchDirs)
            {
                string standaloneExe = Path.Combine(dir, "Alkamel-Magazine.exe");
                if (IsStandaloneServerExe(standaloneExe, selfExePath))
                {
                    return new ResolvedServerEngine
                    {
                        EngineFileName = Path.GetFullPath(standaloneExe),
                        ServerTargetPath = Path.GetFullPath(standaloneExe),
                        WorkingDirectory = dir,
                        IsJsScript = false,
                        IsManualOverride = false
                    };
                }
            }

            return null;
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

        public SplitActionButton()
        {
            BaseColor = Color.FromArgb(201, 42, 42);
            IconStripColor = Color.FromArgb(174, 34, 34);
            IconGlyph = "\u25B6";
            ForeColor = Color.White;
            Font = new Font("Segoe UI", 10.5f, FontStyle.Bold);
            Cursor = Cursors.Hand;
            Size = new Size(162, 42);
            DoubleBuffered = true;
            SetStyle(ControlStyles.AllPaintingInWmPaint | ControlStyles.UserPaint | ControlStyles.OptimizedDoubleBuffer | ControlStyles.ResizeRedraw, true);
        }

        protected override void OnMouseEnter(EventArgs e) { _hover = true; Invalidate(); base.OnMouseEnter(e); }
        protected override void OnMouseLeave(EventArgs e) { _hover = false; _pressed = false; Invalidate(); base.OnMouseLeave(e); }
        protected override void OnMouseDown(MouseEventArgs e) { _pressed = true; Invalidate(); base.OnMouseDown(e); }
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
            int delta = _pressed ? -14 : (_hover ? 14 : 0);
            Color bodyCol = Shift(BaseColor, delta);
            Color stripCol = Shift(IconStripColor, delta);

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

            Rectangle textRect = new Rectangle(6, 0, Width - stripW - 12, Height);
            TextRenderer.DrawText(
                g,
                Text,
                Font,
                textRect,
                ForeColor,
                TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.RightToLeft | TextFormatFlags.EndEllipsis
            );

            Rectangle iconRect = new Rectangle(Width - stripW, 0, stripW, Height);
            using (Font iconFont = new Font("Segoe UI Symbol", 12f, FontStyle.Bold))
            {
                TextRenderer.DrawText(
                    g,
                    IconGlyph,
                    iconFont,
                    iconRect,
                    Color.White,
                    TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter
                );
            }
        }
    }

    internal sealed class ManagerForm : Form
    {
        private readonly string _baseDir;
        private string _manualServerPath;
        private ResolvedServerEngine _resolvedEngine;
        private Process _serverProcess;
        private int _activePort = 3000;
        private string _activeHost = "10.10.10.10";
        private string _activeBind = "0.0.0.0";
        private bool _isRunning;
        private bool _intentionalStop;

        private readonly Label _statusBadge;
        private readonly Button _btnBrowseServer;
        private readonly Label _enginePathLabel;
        private readonly ComboBox _portCombo;
        private readonly Button _applyPortBtn;
        private readonly Label _portWarnLabel;
        private readonly ComboBox _nicCombo;
        private readonly SplitActionButton _btnToggleServer;
        private readonly SplitActionButton _btnOpenMagazine;
        private readonly SplitActionButton _btnOpenAdmin;
        private readonly Label _urlFooterLabel;
        private readonly Timer _healthTimer;

        public ManagerForm(string baseDir, int? cliPort)
        {
            _baseDir = baseDir;
            _resolvedEngine = ServerEngineResolver.Resolve(_baseDir, null);
            if (_resolvedEngine != null && _resolvedEngine.IsManualOverride)
            {
                _manualServerPath = _resolvedEngine.ServerTargetPath;
            }

            Text = "استراحة الكامل — مدير السيرفر (Alkamel Manager)";
            Size = new Size(600, 514);
            FormBorderStyle = FormBorderStyle.FixedSingle;
            MaximizeBox = false;
            StartPosition = FormStartPosition.CenterScreen;
            BackColor = Color.FromArgb(31, 35, 42);
            ForeColor = Color.FromArgb(238, 242, 247);
            Font = new Font("Segoe UI", 10f, FontStyle.Regular);

            LoadSavedNetworkConfig();
            if (cliPort.HasValue && IsValidUserPort(cliPort.Value))
            {
                _activePort = cliPort.Value;
            }

            // 1. Top Centered Logo Card (Independent Alkamel Branding)
            RoundedPanel logoCard = new RoundedPanel
            {
                Size = new Size(216, 68),
                Location = new Point((ClientSize.Width - 216) / 2, 18),
                CornerRadius = 10,
                FillColor = Color.FromArgb(39, 44, 54),
                BorderColor = Color.FromArgb(58, 66, 82)
            };
            Label logoTitle = new Label
            {
                Text = "استراحة الكامل",
                Font = new Font("Segoe UI", 18f, FontStyle.Bold),
                ForeColor = Color.White,
                TextAlign = ContentAlignment.MiddleCenter,
                Dock = DockStyle.Fill,
                BackColor = Color.Transparent
            };
            Panel accentDot = new Panel
            {
                Size = new Size(10, 10),
                Location = new Point(16, 29),
                BackColor = Color.FromArgb(99, 102, 241)
            };
            logoCard.Controls.Add(accentDot);
            logoCard.Controls.Add(logoTitle);
            Controls.Add(logoCard);

            // 2. Status Row (RTL Right-Aligned: الحالة : [Green/Red Badge] + Manual Browse Button on Left)
            Label statusTitle = new Label
            {
                Text = "الحالة :",
                Font = new Font("Segoe UI", 11f, FontStyle.Bold),
                ForeColor = Color.FromArgb(203, 213, 225),
                AutoSize = false,
                Size = new Size(68, 30),
                Location = new Point(ClientSize.Width - 96, 100),
                TextAlign = ContentAlignment.MiddleRight
            };
            Controls.Add(statusTitle);

            _statusBadge = new Label
            {
                Text = "جاري تشغيل استراحة الكامل...",
                Font = new Font("Segoe UI", 10.5f, FontStyle.Bold),
                ForeColor = Color.White,
                BackColor = Color.FromArgb(217, 119, 6),
                AutoSize = false,
                Size = new Size(242, 30),
                Location = new Point(ClientSize.Width - 344, 100),
                TextAlign = ContentAlignment.MiddleCenter
            };
            Controls.Add(_statusBadge);

            _btnBrowseServer = new Button
            {
                Text = "تصفح ملف السيرفر...",
                Font = new Font("Segoe UI", 9f, FontStyle.Bold),
                ForeColor = Color.FromArgb(226, 232, 240),
                BackColor = Color.FromArgb(51, 60, 74),
                FlatStyle = FlatStyle.Flat,
                Size = new Size(166, 30),
                Location = new Point(28, 100),
                Cursor = Cursors.Hand
            };
            _btnBrowseServer.FlatAppearance.BorderColor = Color.FromArgb(74, 85, 104);
            _btnBrowseServer.FlatAppearance.BorderSize = 1;
            _btnBrowseServer.Click += (s, e) => BrowseAndSelectServerFile(true);
            Controls.Add(_btnBrowseServer);

            _enginePathLabel = new Label
            {
                Text = "",
                Font = new Font("Consolas", 8.5f, FontStyle.Regular),
                ForeColor = Color.FromArgb(148, 163, 184),
                AutoSize = false,
                Size = new Size(ClientSize.Width - 56, 20),
                Location = new Point(28, 134),
                TextAlign = ContentAlignment.MiddleRight
            };
            Controls.Add(_enginePathLabel);
            UpdateEnginePathLabel();

            // 3. Listening Port Section (منفذ التنصت)
            Label portLabel = new Label
            {
                Text = "منفذ التنصت",
                Font = new Font("Segoe UI", 10.5f, FontStyle.Bold),
                ForeColor = Color.FromArgb(203, 213, 225),
                AutoSize = false,
                Size = new Size(260, 24),
                Location = new Point(ClientSize.Width - 288, 166),
                TextAlign = ContentAlignment.MiddleRight
            };
            Controls.Add(portLabel);

            RoundedPanel portBox = new RoundedPanel
            {
                Location = new Point(118, 194),
                Size = new Size(ClientSize.Width - 146, 40),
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
                Size = new Size(82, 40),
                Location = new Point(28, 194),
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
                Location = new Point(28, 238),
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
                Location = new Point(28, 258),
                TextAlign = ContentAlignment.MiddleRight,
                Visible = false
            };
            Controls.Add(_portWarnLabel);

            // 4. Network Interface Card Selector (كرت الشبكة)
            Label nicLabel = new Label
            {
                Text = "كرت الشبكة  Network Interface Card",
                Font = new Font("Segoe UI", 10.5f, FontStyle.Bold),
                ForeColor = Color.FromArgb(203, 213, 225),
                AutoSize = false,
                Size = new Size(340, 24),
                Location = new Point(ClientSize.Width - 368, 288),
                TextAlign = ContentAlignment.MiddleRight
            };
            Controls.Add(nicLabel);

            RoundedPanel nicBox = new RoundedPanel
            {
                Location = new Point(28, 316),
                Size = new Size(ClientSize.Width - 56, 40),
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
                Font = new Font("Consolas", 10.5f, FontStyle.Regular),
                Location = new Point(10, 8),
                Width = nicBox.Width - 20
            };
            PopulateNetworkInterfaces();
            _nicCombo.SelectedIndexChanged += (s, e) =>
            {
                NicOption chosen = _nicCombo.SelectedItem as NicOption;
                if (chosen != null)
                {
                    _activeHost = chosen.Ip;
                    _activeBind = chosen.BindAddress;
                    UpdateFooterUrl();
                }
            };
            nicBox.Controls.Add(_nicCombo);
            Controls.Add(nicBox);

            Label nicHint = new Label
            {
                Text = "اختر كرت الشبكة الذي تريد من النظام الاستجابة له",
                Font = new Font("Segoe UI", 8.8f, FontStyle.Regular),
                ForeColor = Color.FromArgb(148, 163, 184),
                AutoSize = false,
                Size = new Size(ClientSize.Width - 56, 20),
                Location = new Point(28, 360),
                TextAlign = ContentAlignment.MiddleRight
            };
            Controls.Add(nicHint);

            // 5. Three Split-Icon Bottom Buttons (Matching Reference Screenshot Layout)
            int btnY = 396;
            int btnW = 166;
            int btnGap = 15;
            int startX = (ClientSize.Width - (btnW * 3 + btnGap * 2)) / 2;

            // Left: لوحة التحكم (Dark Slate)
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

            // Center: واجهة الاستراحة (Crimson Red)
            _btnOpenMagazine = new SplitActionButton
            {
                Text = "واجهة الاستراحة",
                IconGlyph = "\u25A3",
                BaseColor = Color.FromArgb(199, 44, 44),
                IconStripColor = Color.FromArgb(172, 34, 34),
                Size = new Size(btnW, 42),
                Location = new Point(startX + btnW + btnGap, btnY)
            };
            _btnOpenMagazine.Click += (s, e) => OpenUrlInBrowser("");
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
                if (_isRunning) StopServerProcess();
                else ApplyNetworkSettingsAndRestart();
            };
            Controls.Add(_btnToggleServer);

            // 6. Active URL Strip at Bottom
            _urlFooterLabel = new Label
            {
                Text = "",
                Font = new Font("Consolas", 8.8f, FontStyle.Regular),
                ForeColor = Color.FromArgb(125, 211, 252),
                AutoSize = false,
                Size = new Size(ClientSize.Width - 56, 20),
                Location = new Point(28, 448),
                TextAlign = ContentAlignment.MiddleCenter
            };
            Controls.Add(_urlFooterLabel);

            _healthTimer = new Timer { Interval = 2500 };
            _healthTimer.Tick += (s, e) => CheckServerProcessHealth();

            Shown += (s, e) =>
            {
                UpdateFooterUrl();
                StartServerProcess();
            };
            FormClosing += (s, e) =>
            {
                _healthTimer.Stop();
                StopServerProcess();
            };
        }

        private static bool IsValidUserPort(int port)
        {
            return port == 80 || (port >= 1024 && port <= 65535);
        }

        private List<string> GetConfigBaseDirectories()
        {
            List<string> dirs = new List<string>();
            HashSet<string> seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            Action<string> add = delegate(string d)
            {
                if (string.IsNullOrEmpty(d)) return;
                try
                {
                    string full = Path.GetFullPath(d).TrimEnd('\\', '/');
                    if (Directory.Exists(full) && seen.Add(full)) dirs.Add(full);
                }
                catch { }
            };

            add(_baseDir);
            if (_resolvedEngine != null && !string.IsNullOrEmpty(_resolvedEngine.WorkingDirectory))
            {
                add(_resolvedEngine.WorkingDirectory);
            }
            return dirs;
        }

        private void LoadSavedNetworkConfig()
        {
            List<string> cfgDirs = GetConfigBaseDirectories();
            foreach (string dir in cfgDirs)
            {
                string[] cfgPaths =
                {
                    Path.Combine(dir, "server.config.json"),
                    Path.Combine(dir, "config", "server.config.json")
                };

                bool loadedCfg = false;
                foreach (string cfg in cfgPaths)
                {
                    if (!File.Exists(cfg)) continue;
                    try
                    {
                        string raw = File.ReadAllText(cfg, Encoding.UTF8);
                        Match mHost = Regex.Match(raw, "\"host\"\\s*:\\s*\"([^\"]+)\"");
                        if (mHost.Success) _activeHost = mHost.Groups[1].Value.Trim();

                        Match mBind = Regex.Match(raw, "\"bindAddress\"\\s*:\\s*\"([^\"]+)\"");
                        if (mBind.Success) _activeBind = mBind.Groups[1].Value.Trim();

                        Match mPort = Regex.Match(raw, "\"port\"\\s*:\\s*(\\d{1,5})");
                        int p;
                        if (mPort.Success && int.TryParse(mPort.Groups[1].Value, out p) && IsValidUserPort(p))
                        {
                            _activePort = p;
                        }
                        loadedCfg = true;
                        break;
                    }
                    catch { }
                }
                if (loadedCfg) break;
            }

            foreach (string dir in cfgDirs)
            {
                string envPath = Path.Combine(dir, ".env");
                if (!File.Exists(envPath)) continue;
                try
                {
                    foreach (string line in File.ReadAllLines(envPath, Encoding.UTF8))
                    {
                        Match mh = Regex.Match(line, "^\\s*SERVER_HOST\\s*=\\s*(.+)$");
                        if (mh.Success) _activeHost = mh.Groups[1].Value.Trim().Trim('"', '\'');

                        Match mp = Regex.Match(line, "^\\s*PORT\\s*=\\s*(\\d{1,5})\\s*$");
                        int ep;
                        if (mp.Success && int.TryParse(mp.Groups[1].Value, out ep) && IsValidUserPort(ep))
                        {
                            _activePort = ep;
                        }
                    }
                    break;
                }
                catch { }
            }

            // Also apply local manager config (alkamel-manager.config.json) if saved beside the executable
            string[] mgrConfigs =
            {
                ServerEngineResolver.GetLocalConfigPath(_baseDir),
                ServerEngineResolver.GetFallbackAppDataConfigPath()
            };
            foreach (string mcfg in mgrConfigs)
            {
                if (string.IsNullOrEmpty(mcfg) || !File.Exists(mcfg)) continue;
                try
                {
                    string raw = File.ReadAllText(mcfg, Encoding.UTF8);
                    Match mHost = Regex.Match(raw, "\"host\"\\s*:\\s*\"([^\"]+)\"");
                    if (mHost.Success && !string.IsNullOrEmpty(mHost.Groups[1].Value.Trim()))
                    {
                        _activeHost = mHost.Groups[1].Value.Trim();
                    }
                    Match mBind = Regex.Match(raw, "\"bindAddress\"\\s*:\\s*\"([^\"]+)\"");
                    if (mBind.Success && !string.IsNullOrEmpty(mBind.Groups[1].Value.Trim()))
                    {
                        _activeBind = mBind.Groups[1].Value.Trim();
                    }
                    Match mPort = Regex.Match(raw, "\"port\"\\s*:\\s*(\\d{1,5})");
                    int mpVal;
                    if (mPort.Success && int.TryParse(mPort.Groups[1].Value, out mpVal) && IsValidUserPort(mpVal))
                    {
                        _activePort = mpVal;
                    }
                    break;
                }
                catch { }
            }
        }

        private void SaveNetworkConfig(string host, string bindAddress, int port)
        {
            List<string> cfgDirs = GetConfigBaseDirectories();
            foreach (string dir in cfgDirs)
            {
                string[] cfgPaths =
                {
                    Path.Combine(dir, "config", "server.config.json"),
                    Path.Combine(dir, "server.config.json")
                };

                foreach (string cfg in cfgPaths)
                {
                    if (!File.Exists(cfg)) continue;
                    try
                    {
                        string raw = File.ReadAllText(cfg, Encoding.UTF8);
                        raw = Regex.Replace(raw, "(\"host\"\\s*:\\s*\")[^\"]*(\")", "${1}" + host + "${2}");
                        raw = Regex.Replace(raw, "(\"bindAddress\"\\s*:\\s*\")[^\"]*(\")", "${1}" + bindAddress + "${2}");
                        raw = Regex.Replace(raw, "(\"port\"\\s*:\\s*)\\d{1,5}", "${1}" + port);
                        File.WriteAllText(cfg, raw, new UTF8Encoding(false));
                    }
                    catch { }
                }

                string envPath = Path.Combine(dir, ".env");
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
                        File.WriteAllText(envPath, raw, new UTF8Encoding(false));
                    }
                    catch { }
                }
            }
        }

        private void UpdateEnginePathLabel()
        {
            if (_enginePathLabel == null) return;
            if (_resolvedEngine != null)
            {
                _enginePathLabel.Text = "ملف السيرفر: " + _resolvedEngine.GetDisplayLabel(_baseDir);
                _enginePathLabel.ForeColor = Color.FromArgb(148, 163, 184);
            }
            else
            {
                _enginePathLabel.Text = "ملف السيرفر: غير موجود تلقائياً — اضغط «تصفح ملف السيرفر...» لتحديده يدوياً";
                _enginePathLabel.ForeColor = Color.FromArgb(252, 165, 165);
            }
        }

        private bool BrowseAndSelectServerFile(bool autoStartAfterPick)
        {
            using (OpenFileDialog dlg = new OpenFileDialog())
            {
                dlg.Title = "اختر ملف سيرفر استراحة الكامل (Alkamel-Server.exe أو server.js)";
                dlg.Filter = "ملفات السيرفر (Alkamel-Server.exe;Alkamel-Magazine.exe;server.js)|Alkamel-Server.exe;Alkamel-Magazine.exe;server.js|ملفات تنفيذية (*.exe)|*.exe|ملفات JavaScript (*.js)|*.js|كل الملفات (*.*)|*.*";
                dlg.CheckFileExists = true;
                dlg.Multiselect = false;
                if (!string.IsNullOrEmpty(_baseDir) && Directory.Exists(_baseDir))
                {
                    dlg.InitialDirectory = _baseDir;
                }

                if (dlg.ShowDialog(this) != DialogResult.OK)
                {
                    return false;
                }

                string err;
                string selfExe = ServerEngineResolver.GetCurrentExecutablePath();
                ResolvedServerEngine picked = ServerEngineResolver.ResolveExplicitFile(dlg.FileName, _baseDir, selfExe, out err);
                if (picked == null)
                {
                    MessageBox.Show(
                        err ?? "الملف المختار غير صالح لتشغيل السيرفر.",
                        "ملف غير صالح",
                        MessageBoxButtons.OK,
                        MessageBoxIcon.Warning
                    );
                    return false;
                }

                _manualServerPath = picked.ServerTargetPath;
                _resolvedEngine = picked;
                ServerEngineResolver.SaveManualPath(_baseDir, _manualServerPath, _activeHost, _activeBind, _activePort);
                UpdateEnginePathLabel();

                if (autoStartAfterPick)
                {
                    if (_isRunning) StopServerProcess();
                    SaveNetworkConfig(_activeHost, _activeBind, _activePort);
                    StartServerProcess();
                }
                return true;
            }
        }

        private void PopulateNetworkInterfaces()
        {
            _nicCombo.Items.Clear();
            List<NicOption> items = new List<NicOption>();
            HashSet<string> seenIps = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

            try
            {
                foreach (NetworkInterface ni in NetworkInterface.GetAllNetworkInterfaces())
                {
                    if (ni.OperationalStatus != OperationalStatus.Up) continue;
                    if (ni.NetworkInterfaceType == NetworkInterfaceType.Loopback) continue;

                    string macRaw = ni.GetPhysicalAddress() != null ? ni.GetPhysicalAddress().ToString() : "";
                    string macFormatted = FormatMac(macRaw);

                    IPInterfaceProperties props = ni.GetIPProperties();
                    foreach (UnicastIPAddressInformation ua in props.UnicastAddresses)
                    {
                        if (ua.Address.AddressFamily != AddressFamily.InterNetwork) continue;
                        string ip = ua.Address.ToString();
                        if (ip.StartsWith("169.254.") || ip == "127.0.0.1") continue;
                        if (!seenIps.Add(ip)) continue;

                        string label = string.IsNullOrEmpty(macFormatted)
                            ? ip + "  (" + ni.Name + ")"
                            : macFormatted + " - " + ip + "  (" + ni.Name + ")";
                        items.Add(new NicOption { Ip = ip, BindAddress = ip, Label = label });
                    }
                }
            }
            catch { }

            if (!string.IsNullOrEmpty(_activeHost) && _activeHost != "0.0.0.0" && !seenIps.Contains(_activeHost))
            {
                items.Insert(0, new NicOption
                {
                    Ip = _activeHost,
                    BindAddress = "0.0.0.0",
                    Label = _activeHost + "  (العنوان المحفوظ - استماع تلقائي)"
                });
            }

            items.Add(new NicOption
            {
                Ip = string.IsNullOrEmpty(_activeHost) ? "127.0.0.1" : _activeHost,
                BindAddress = "0.0.0.0",
                Label = "0.0.0.0 - جميع كروت الشبكة (All Interfaces)"
            });

            int selectedIndex = 0;
            for (int i = 0; i < items.Count; i++)
            {
                _nicCombo.Items.Add(items[i]);
                if (items[i].Ip == _activeHost)
                {
                    selectedIndex = i;
                }
            }
            if (_nicCombo.Items.Count > 0) _nicCombo.SelectedIndex = selectedIndex;
        }

        private static string FormatMac(string raw)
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

            TcpListener listener = null;
            try
            {
                listener = new TcpListener(IPAddress.Any, port);
                listener.Start();
                return true;
            }
            catch (SocketException ex)
            {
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

            SaveNetworkConfig(_activeHost, _activeBind, _activePort);
            if (!string.IsNullOrEmpty(_manualServerPath))
            {
                ServerEngineResolver.SaveManagerSettings(_baseDir, _manualServerPath, _activeHost, _activeBind, _activePort);
            }
            StopServerProcess();
            StartServerProcess();
        }

        private void StartServerProcess()
        {
            if (_isRunning) return;

            string busyReason;
            if (!IsPortFreeOnSystem(_activePort, out busyReason))
            {
                _portWarnLabel.Text = busyReason;
                _portWarnLabel.Visible = true;
                SetUiStopped("تعارض في المنفذ " + _activePort);
                return;
            }

            _resolvedEngine = ServerEngineResolver.Resolve(_baseDir, _manualServerPath);
            UpdateEnginePathLabel();

            if (_resolvedEngine == null)
            {
                SetUiStopped("ملف السيرفر مفقود");
                string zipHint = ServerEngineResolver.IsRunningFromTempZipExtract(_baseDir)
                    ? "\nتنبيه: يبدو أنك فتحت البرنامج من داخل ملف ZIP مضغوط مباشرة. يرجى فك ضغط الحزمة بالكامل أولاً في مجلد واحد.\n"
                    : "";
                DialogResult choice = MessageBox.Show(
                    "لم يتم العثور على Alkamel-Server.exe أو server.js أو Alkamel-Magazine.exe (النسخة المدمجة).\n" +
                    "تم البحث تلقائياً في: المجلد الحالي، المجلد الأب، والمجلدات server/ و dist/ و resources/." +
                    zipHint + "\n" +
                    "هل تريد اختيار ملف السيرفر يدوياً الآن؟ (سيتم حفظ المسار تلقائياً للتشغيلات القادمة)",
                    "ملف السيرفر مفقود",
                    MessageBoxButtons.YesNo,
                    MessageBoxIcon.Warning
                );
                if (choice == DialogResult.Yes)
                {
                    BrowseAndSelectServerFile(true);
                }
                return;
            }

            try
            {
                _intentionalStop = false;
                string workDir = !string.IsNullOrEmpty(_resolvedEngine.WorkingDirectory) && Directory.Exists(_resolvedEngine.WorkingDirectory)
                    ? _resolvedEngine.WorkingDirectory
                    : _baseDir;

                ProcessStartInfo psi = new ProcessStartInfo
                {
                    FileName = _resolvedEngine.EngineFileName,
                    Arguments = _resolvedEngine.BuildArguments(_activePort, null),
                    WorkingDirectory = workDir,
                    UseShellExecute = false,
                    CreateNoWindow = true
                };
                psi.EnvironmentVariables["PORT"] = _activePort.ToString();
                psi.EnvironmentVariables["SERVER_HOST"] = _activeHost;
                psi.EnvironmentVariables["BIND_HOST"] = _activeBind;

                _serverProcess = new Process { StartInfo = psi, EnableRaisingEvents = true };
                _serverProcess.Exited += (s, e) =>
                {
                    if (!_intentionalStop && !IsDisposed)
                    {
                        try
                        {
                            BeginInvoke((Action)(() => SetUiStopped("السيرفر متوقف")));
                        }
                        catch { }
                    }
                };
                _serverProcess.Start();
                _isRunning = true;
                SetUiRunning();
                _healthTimer.Start();
            }
            catch (Exception ex)
            {
                SetUiStopped("تعذر تشغيل السيرفر");
                MessageBox.Show(
                    "فشل تشغيل سيرفر استراحة الكامل (" + _resolvedEngine.GetDisplayLabel(_baseDir) + "):\n" + ex.Message,
                    "خطأ في التشغيل",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error
                );
            }
        }

        private void StopServerProcess()
        {
            _intentionalStop = true;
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
            SetUiStopped("السيرفر متوقف حالياً");
        }

        private void CheckServerProcessHealth()
        {
            if (_serverProcess == null || _serverProcess.HasExited)
            {
                _isRunning = false;
                _healthTimer.Stop();
                SetUiStopped("السيرفر متوقف حالياً");
            }
        }

        private void SetUiRunning()
        {
            _statusBadge.Text = "استراحة الكامل مفعلة وتعمل جيداً";
            _statusBadge.BackColor = Color.FromArgb(72, 199, 116);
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
            _btnToggleServer.Text = "تشغيل السيرفر";
            _btnToggleServer.IconGlyph = "\u25B6";
            _btnToggleServer.BaseColor = Color.FromArgb(34, 197, 94);
            _btnToggleServer.IconStripColor = Color.FromArgb(22, 163, 74);
            _btnToggleServer.Invalidate();
            UpdateFooterUrl();
        }

        private string BuildAccessUrl(string suffix)
        {
            string host = string.IsNullOrEmpty(_activeHost) || _activeHost == "0.0.0.0" ? "localhost" : _activeHost;
            string portPart = _activePort == 80 ? "" : (":" + _activePort);
            return "http://" + host + portPart + suffix;
        }

        private void UpdateFooterUrl()
        {
            _urlFooterLabel.Text = BuildAccessUrl("") + "   |   " + BuildAccessUrl("/admin");
        }

        private void OpenUrlInBrowser(string suffix)
        {
            if (!_isRunning)
            {
                StartServerProcess();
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
        private static int RunHeadless(string baseDir, string[] args, int? cliPort)
        {
            ResolvedServerEngine engine = ServerEngineResolver.Resolve(baseDir, null);
            if (engine == null)
            {
                return 1;
            }

            string workDir = !string.IsNullOrEmpty(engine.WorkingDirectory) && Directory.Exists(engine.WorkingDirectory)
                ? engine.WorkingDirectory
                : baseDir;

            ProcessStartInfo psi = new ProcessStartInfo
            {
                FileName = engine.EngineFileName,
                Arguments = engine.BuildArguments(cliPort.HasValue ? cliPort.Value : 0, args),
                WorkingDirectory = workDir,
                UseShellExecute = false,
                CreateNoWindow = true
            };
            using (Process p = Process.Start(psi))
            {
                if (p == null) return 1;
                p.WaitForExit();
                return p.ExitCode;
            }
        }

        [STAThread]
        private static int Main(string[] args)
        {
            string baseDir = AppDomain.CurrentDomain.BaseDirectory;
            bool headless = false;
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
            }

            if (headless)
            {
                return RunHeadless(baseDir, args, cliPort);
            }

            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.Run(new ManagerForm(baseDir, cliPort));
            return 0;
        }
    }
}
