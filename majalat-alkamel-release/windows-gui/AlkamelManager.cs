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
        private Process _serverProcess;
        private int _activePort = 8080;
        private string _activeHost = "10.10.10.10";
        private string _activeBind = "0.0.0.0";
        private bool _isRunning;
        private bool _intentionalStop;

        private readonly Label _statusBadge;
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

            Text = "استراحة الكامل — مدير السيرفر (Alkamel Manager)";
            Size = new Size(600, 488);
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

            // 2. Status Row (RTL Right-Aligned: الحالة : [Green/Red Badge])
            Label statusTitle = new Label
            {
                Text = "الحالة :",
                Font = new Font("Segoe UI", 11f, FontStyle.Bold),
                ForeColor = Color.FromArgb(203, 213, 225),
                AutoSize = false,
                Size = new Size(68, 30),
                Location = new Point(ClientSize.Width - 96, 102),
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
                Location = new Point(ClientSize.Width - 344, 102),
                TextAlign = ContentAlignment.MiddleCenter
            };
            Controls.Add(_statusBadge);

            // 3. Listening Port Section (منفذ التنصت)
            Label portLabel = new Label
            {
                Text = "منفذ التنصت",
                Font = new Font("Segoe UI", 10.5f, FontStyle.Bold),
                ForeColor = Color.FromArgb(203, 213, 225),
                AutoSize = false,
                Size = new Size(260, 24),
                Location = new Point(ClientSize.Width - 288, 148),
                TextAlign = ContentAlignment.MiddleRight
            };
            Controls.Add(portLabel);

            RoundedPanel portBox = new RoundedPanel
            {
                Location = new Point(118, 176),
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
            _portCombo.Items.AddRange(new object[] { "8080", "8090", "9090", "3000", "80" });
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
                Location = new Point(28, 176),
                Cursor = Cursors.Hand
            };
            _applyPortBtn.FlatAppearance.BorderSize = 0;
            _applyPortBtn.Click += (s, e) => ApplyNetworkSettingsAndRestart();
            Controls.Add(_applyPortBtn);

            Label portHint = new Label
            {
                Text = "تأكد من أن هذا المنفذ غير مستخدم عبر برنامج آخر (المقترح: 8080 / 8090 / 9090 / 3000 أو 1024-65535، و80 عند الطلب)",
                Font = new Font("Segoe UI", 8.8f, FontStyle.Regular),
                ForeColor = Color.FromArgb(148, 163, 184),
                AutoSize = false,
                Size = new Size(ClientSize.Width - 56, 20),
                Location = new Point(28, 220),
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
                Location = new Point(28, 240),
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
                Location = new Point(ClientSize.Width - 368, 270),
                TextAlign = ContentAlignment.MiddleRight
            };
            Controls.Add(nicLabel);

            RoundedPanel nicBox = new RoundedPanel
            {
                Location = new Point(28, 298),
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
                Location = new Point(28, 342),
                TextAlign = ContentAlignment.MiddleRight
            };
            Controls.Add(nicHint);

            // 5. Three Split-Icon Bottom Buttons (Matching Reference Screenshot Layout)
            int btnY = 376;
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
                Location = new Point(28, 426),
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

        private void LoadSavedNetworkConfig()
        {
            string[] cfgPaths =
            {
                Path.Combine(_baseDir, "server.config.json"),
                Path.Combine(_baseDir, "config", "server.config.json")
            };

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
                    break;
                }
                catch { }
            }

            string envPath = Path.Combine(_baseDir, ".env");
            if (File.Exists(envPath))
            {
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
                }
                catch { }
            }
        }

        private void SaveNetworkConfig(string host, string bindAddress, int port)
        {
            string[] cfgPaths =
            {
                Path.Combine(_baseDir, "config", "server.config.json"),
                Path.Combine(_baseDir, "server.config.json")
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

            string envPath = Path.Combine(_baseDir, ".env");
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
            port = 8080;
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
                    reason = "تنبيه تعارض: المنفذ " + port + " مشغول ببرنامج آخر — اختر منفذاً آخر مثل 8080 أو 8090 أو 9090.";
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
            StopServerProcess();
            StartServerProcess();
        }

        private bool ResolveServerEngine(out string fileName, out string arguments)
        {
            string pkgServerExe = Path.Combine(_baseDir, "Alkamel-Server.exe");
            if (File.Exists(pkgServerExe))
            {
                fileName = pkgServerExe;
                arguments = "--port " + _activePort;
                return true;
            }

            string serverJs = Path.Combine(_baseDir, "server.js");
            string portableNode = Path.Combine(_baseDir, "runtime", "node.exe");
            if (File.Exists(portableNode) && File.Exists(serverJs))
            {
                fileName = portableNode;
                arguments = "\"" + serverJs + "\" --port " + _activePort;
                return true;
            }

            if (File.Exists(serverJs))
            {
                fileName = "node.exe";
                arguments = "\"" + serverJs + "\" --port " + _activePort;
                return true;
            }

            fileName = null;
            arguments = null;
            return false;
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

            string engineFile;
            string engineArgs;
            if (!ResolveServerEngine(out engineFile, out engineArgs))
            {
                SetUiStopped("ملف السيرفر مفقود");
                MessageBox.Show(
                    "لم يتم العثور على Alkamel-Server.exe أو server.js بجانب البرنامج.",
                    "خطأ في التشغيل",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error
                );
                return;
            }

            try
            {
                _intentionalStop = false;
                ProcessStartInfo psi = new ProcessStartInfo
                {
                    FileName = engineFile,
                    Arguments = engineArgs,
                    WorkingDirectory = _baseDir,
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
                MessageBox.Show("فشل تشغيل سيرفر استراحة الكامل:\n" + ex.Message, "خطأ", MessageBoxButtons.OK, MessageBoxIcon.Error);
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
        private static int RunHeadless(string baseDir, string[] args)
        {
            string pkgServer = Path.Combine(baseDir, "Alkamel-Server.exe");
            string portableNode = Path.Combine(baseDir, "runtime", "node.exe");
            string serverJs = Path.Combine(baseDir, "server.js");

            string fileName;
            List<string> fwd = new List<string>();
            if (File.Exists(pkgServer))
            {
                fileName = pkgServer;
            }
            else if (File.Exists(portableNode) && File.Exists(serverJs))
            {
                fileName = portableNode;
                fwd.Add("\"" + serverJs + "\"");
            }
            else if (File.Exists(serverJs))
            {
                fileName = "node.exe";
                fwd.Add("\"" + serverJs + "\"");
            }
            else
            {
                return 1;
            }

            foreach (string a in args)
            {
                if (a.Equals("--headless", StringComparison.OrdinalIgnoreCase) ||
                    a.Equals("--background", StringComparison.OrdinalIgnoreCase) ||
                    a.Equals("--cli", StringComparison.OrdinalIgnoreCase))
                {
                    continue;
                }
                fwd.Add(a.Contains(" ") ? "\"" + a + "\"" : a);
            }

            ProcessStartInfo psi = new ProcessStartInfo
            {
                FileName = fileName,
                Arguments = string.Join(" ", fwd.ToArray()),
                WorkingDirectory = baseDir,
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
                return RunHeadless(baseDir, args);
            }

            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.Run(new ManagerForm(baseDir, cliPort));
            return 0;
        }
    }
}
