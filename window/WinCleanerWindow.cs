// WinCleaner's desktop window: a native Windows window that shows the WinCleaner screens with
// WebView2, the web engine built into Windows 10 and 11. There is no address bar, no tabs and no
// browser menus. server.js starts it with the local URL and ends the server when it closes.
//
// Built by lib/window-build.js with the C# compiler that comes with Windows (.NET Framework 4.x),
// so this file keeps to C# 5.
//
//   WinCleanerWindow.exe --url=http://127.0.0.1:<port>/ --profile=<folder> --server-pid=<pid>
//
// Exit codes: 0 closed, 3 WebView2 Runtime missing, 4 WebView2 could not start.

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
using Microsoft.Win32;

namespace WinCleaner
{
    internal sealed class Options
    {
        public string Url;
        public string Profile;
        public int ServerPid;
        public bool DevTools;

        public static Options Parse(string[] args)
        {
            Options o = new Options();
            foreach (string a in args)
            {
                if (a.StartsWith("--url=", StringComparison.Ordinal)) o.Url = a.Substring(6);
                else if (a.StartsWith("--profile=", StringComparison.Ordinal)) o.Profile = a.Substring(10);
                else if (a.StartsWith("--server-pid=", StringComparison.Ordinal)) int.TryParse(a.Substring(13), out o.ServerPid);
                else if (a == "--devtools") o.DevTools = true;
            }
            return o;
        }
    }

    internal static class Native
    {
        public const string AppId = "Brotin27.WinCleaner";

        [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
        public static extern int SetCurrentProcessExplicitAppUserModelID(string appId);

        [DllImport("dwmapi.dll")]
        public static extern int DwmSetWindowAttribute(IntPtr hwnd, int attribute, ref int value, int size);

        // DWMWA_USE_IMMERSIVE_DARK_MODE: Windows 10 20H1 and later use 20, earlier builds 19.
        public static void SetDarkTitleBar(IntPtr hwnd, bool dark)
        {
            int on = dark ? 1 : 0;
            if (DwmSetWindowAttribute(hwnd, 20, ref on, 4) != 0) DwmSetWindowAttribute(hwnd, 19, ref on, 4);
        }

        /** Windows' "Choose your app mode" setting. */
        public static bool AppsUseDarkTheme()
        {
            try
            {
                using (RegistryKey k = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize"))
                {
                    object v = k == null ? null : k.GetValue("AppsUseLightTheme");
                    return v is int && (int)v == 0;
                }
            }
            catch
            {
                return false;
            }
        }
    }

    internal static class Program
    {
        public const string WebView2Download = "https://go.microsoft.com/fwlink/p/?LinkId=2124703";

        [STAThread]
        private static int Main(string[] args)
        {
            Options o = Options.Parse(args);
            string dir = AppDomain.CurrentDomain.BaseDirectory;

            // Started on its own, for example from a taskbar pin: open WinCleaner the normal way.
            if (string.IsNullOrEmpty(o.Url))
            {
                string app = Path.GetFullPath(Path.Combine(dir, "..", "WinCleaner.exe"));
                if (File.Exists(app)) Process.Start(new ProcessStartInfo(app) { UseShellExecute = true });
                return 0;
            }
            if (string.IsNullOrEmpty(o.Profile)) o.Profile = Path.Combine(dir, "..", ".webview2-profile");

            Native.SetCurrentProcessExplicitAppUserModelID(Native.AppId);
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            string runtime = null;
            try
            {
                runtime = CoreWebView2Environment.GetAvailableBrowserVersionString();
            }
            catch (WebView2RuntimeNotFoundException)
            {
            }
            catch (Exception)
            {
            }
            if (string.IsNullOrEmpty(runtime))
            {
                DialogResult r = MessageBox.Show(
                    "WinCleaner needs the Microsoft Edge WebView2 Runtime, which is not installed on this PC.\n\n" +
                    "Choose OK to download it from Microsoft. Install it, then open WinCleaner again.",
                    "WinCleaner", MessageBoxButtons.OKCancel, MessageBoxIcon.Warning);
                if (r == DialogResult.OK) OpenExternal(WebView2Download);
                return 3;
            }

            MainForm form = new MainForm(o);
            Application.Run(form);
            return form.ExitCode;
        }

        public static void OpenExternal(string url)
        {
            try
            {
                Process.Start(new ProcessStartInfo(url) { UseShellExecute = true });
            }
            catch
            {
                // Nothing is registered for the link; there is nothing more to do.
            }
        }
    }

    internal sealed class MainForm : Form
    {
        private const int BaseWidth = 1020;
        private const int BaseHeight = 740;

        private readonly Options options;
        private readonly WebView2 web;
        private readonly Uri appUri;
        private readonly string boundsFile;
        private bool dark;
        public int ExitCode;

        public MainForm(Options options)
        {
            this.options = options;
            appUri = new Uri(options.Url);
            boundsFile = Path.Combine(options.Profile, "window-bounds.txt");
            dark = Native.AppsUseDarkTheme();

            Text = "WinCleaner";
            Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
            AutoScaleMode = AutoScaleMode.Dpi;
            BackColor = PageColor(dark);
            StartPosition = FormStartPosition.Manual;
            PlaceWindow();

            web = new WebView2();
            web.Dock = DockStyle.Fill;
            web.DefaultBackgroundColor = BackColor;
            Controls.Add(web);

            SystemEvents.UserPreferenceChanged += OnUserPreferenceChanged;
            Load += OnLoad;
            FormClosing += OnFormClosing;
        }

        // The page background of WinCleaner's light and dark themes (ui/css/app.css --bg-grouped),
        // shown until the first screen has loaded.
        private static Color PageColor(bool isDark)
        {
            return isDark ? Color.FromArgb(0, 0, 0) : Color.FromArgb(0xF2, 0xF2, 0xF7);
        }

        private int Px(int logical)
        {
            return (int)Math.Round(logical * DeviceDpi / 96.0);
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            Native.SetDarkTitleBar(Handle, dark);
        }

        private void OnUserPreferenceChanged(object sender, UserPreferenceChangedEventArgs e)
        {
            if (e.Category != UserPreferenceCategory.General && e.Category != UserPreferenceCategory.VisualStyle) return;
            bool now = Native.AppsUseDarkTheme();
            if (now == dark || !IsHandleCreated) return;
            dark = now;
            BeginInvoke(new Action(delegate
            {
                Native.SetDarkTitleBar(Handle, dark);
                BackColor = PageColor(dark);
                // Redraws the title bar in the new colors.
                Width += 1;
                Width -= 1;
            }));
        }

        private async void OnLoad(object sender, EventArgs e)
        {
            WatchServer();
            try
            {
                CoreWebView2EnvironmentOptions envOptions = new CoreWebView2EnvironmentOptions("--autoplay-policy=no-user-gesture-required");
                CoreWebView2Environment env = await CoreWebView2Environment.CreateAsync(null, options.Profile, envOptions);
                await web.EnsureCoreWebView2Async(env);
            }
            catch (Exception ex)
            {
                MessageBox.Show(this, "WinCleaner's window could not start.\n\n" + ex.Message, "WinCleaner", MessageBoxButtons.OK, MessageBoxIcon.Error);
                ExitCode = 4;
                Close();
                return;
            }

            CoreWebView2 core = web.CoreWebView2;
            CoreWebView2Settings s = core.Settings;
            s.AreDevToolsEnabled = options.DevTools;
            // Reload, Find, Print, Save and the other browser shortcuts; the page keeps its own.
            s.AreBrowserAcceleratorKeysEnabled = options.DevTools;
            s.IsStatusBarEnabled = false;
            s.IsZoomControlEnabled = false;
            s.IsPinchZoomEnabled = false;
            s.IsSwipeNavigationEnabled = false;
            s.IsGeneralAutofillEnabled = false;
            s.IsPasswordAutosaveEnabled = false;

            core.ContextMenuRequested += OnContextMenuRequested;
            core.NewWindowRequested += OnNewWindowRequested;
            core.NavigationStarting += OnNavigationStarting;
            core.WindowCloseRequested += delegate { Close(); };
            core.ProcessFailed += OnProcessFailed;
            core.Navigate(options.Url);
        }

        // Text fields and selected text keep Cut, Copy, Paste and Select all; there is no menu
        // anywhere else, so Back, Reload, Save as and Inspect never appear.
        private static readonly HashSet<string> TextCommands = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "undo", "redo", "cut", "copy", "paste", "pasteAndMatchStyle", "selectAll", "emoji"
        };

        private void OnContextMenuRequested(object sender, CoreWebView2ContextMenuRequestedEventArgs e)
        {
            CoreWebView2ContextMenuTarget target = e.ContextMenuTarget;
            if (!target.IsEditable && !target.HasSelection)
            {
                e.Handled = true;
                return;
            }
            IList<CoreWebView2ContextMenuItem> items = e.MenuItems;
            for (int i = items.Count - 1; i >= 0; i--)
            {
                CoreWebView2ContextMenuItem item = items[i];
                bool keep = item.Kind == CoreWebView2ContextMenuItemKind.Separator || TextCommands.Contains(item.Name);
                if (!keep) items.RemoveAt(i);
            }
            // Drops separators left at the ends or next to each other.
            for (int i = items.Count - 1; i >= 0; i--)
            {
                bool sep = items[i].Kind == CoreWebView2ContextMenuItemKind.Separator;
                bool edge = i == 0 || i == items.Count - 1;
                if (sep && (edge || items[i - 1].Kind == CoreWebView2ContextMenuItemKind.Separator)) items.RemoveAt(i);
            }
            if (items.Count == 0) e.Handled = true;
        }

        private bool IsAppUrl(string url)
        {
            Uri u;
            return Uri.TryCreate(url, UriKind.Absolute, out u) &&
                   u.Scheme == appUri.Scheme && u.Host == appUri.Host && u.Port == appUri.Port;
        }

        // Links to other sites open in the default browser, never inside WinCleaner.
        private void OnNewWindowRequested(object sender, CoreWebView2NewWindowRequestedEventArgs e)
        {
            e.Handled = true;
            if (!IsAppUrl(e.Uri)) Program.OpenExternal(e.Uri);
        }

        private void OnNavigationStarting(object sender, CoreWebView2NavigationStartingEventArgs e)
        {
            if (IsAppUrl(e.Uri)) return;
            e.Cancel = true;
            if (e.Uri.StartsWith("https://", StringComparison.OrdinalIgnoreCase)) Program.OpenExternal(e.Uri);
        }

        private void OnProcessFailed(object sender, CoreWebView2ProcessFailedEventArgs e)
        {
            if (e.ProcessFailedKind == CoreWebView2ProcessFailedKind.BrowserProcessExited)
            {
                ExitCode = 4;
                Close();
            }
            else if (e.ProcessFailedKind == CoreWebView2ProcessFailedKind.RenderProcessExited ||
                     e.ProcessFailedKind == CoreWebView2ProcessFailedKind.RenderProcessUnresponsive)
            {
                web.CoreWebView2.Reload();
            }
        }

        /** Closes the window when the WinCleaner server has gone, instead of showing a dead page. */
        private void WatchServer()
        {
            if (options.ServerPid <= 0) return;
            Thread t = new Thread(delegate ()
            {
                try
                {
                    using (Process p = Process.GetProcessById(options.ServerPid)) p.WaitForExit();
                }
                catch
                {
                    // Already gone.
                }
                try
                {
                    BeginInvoke(new Action(Close));
                }
                catch
                {
                    // The window is closing already.
                }
            });
            t.IsBackground = true;
            t.Start();
        }

        // ------------------------------------------------------------ window size and position

        private void PlaceWindow()
        {
            Rectangle fallback = CenteredBounds();
            Bounds = fallback;
            MinimumSize = new Size(Px(760), Px(540));
            try
            {
                if (!File.Exists(boundsFile)) return;
                string[] v = File.ReadAllText(boundsFile).Trim().Split(',');
                if (v.Length < 5) return;
                Rectangle r = new Rectangle(
                    int.Parse(v[0], CultureInfo.InvariantCulture), int.Parse(v[1], CultureInfo.InvariantCulture),
                    int.Parse(v[2], CultureInfo.InvariantCulture), int.Parse(v[3], CultureInfo.InvariantCulture));
                // Only a place that is still on a screen, for example after a monitor was unplugged.
                bool visible = false;
                foreach (Screen sc in Screen.AllScreens)
                {
                    Rectangle overlap = Rectangle.Intersect(sc.WorkingArea, r);
                    if (overlap.Width >= 200 && overlap.Height >= 120) visible = true;
                }
                if (!visible || r.Width < MinimumSize.Width || r.Height < MinimumSize.Height) return;
                Bounds = r;
                if (v[4] == "max") WindowState = FormWindowState.Maximized;
            }
            catch
            {
                Bounds = fallback;
            }
        }

        private Rectangle CenteredBounds()
        {
            Rectangle area = Screen.FromPoint(Cursor.Position).WorkingArea;
            int w = Math.Min(Px(BaseWidth), area.Width);
            int h = Math.Min(Px(BaseHeight), area.Height);
            return new Rectangle(area.Left + (area.Width - w) / 2, area.Top + (area.Height - h) / 2, w, h);
        }

        private void OnFormClosing(object sender, FormClosingEventArgs e)
        {
            SystemEvents.UserPreferenceChanged -= OnUserPreferenceChanged;
            try
            {
                // RestoreBounds is the normal size of a maximized or minimized window.
                Rectangle r = WindowState == FormWindowState.Normal ? Bounds : RestoreBounds;
                string state = WindowState == FormWindowState.Maximized ? "max" : "normal";
                Directory.CreateDirectory(options.Profile);
                File.WriteAllText(boundsFile, string.Format(CultureInfo.InvariantCulture, "{0},{1},{2},{3},{4}", r.X, r.Y, r.Width, r.Height, state));
            }
            catch
            {
                // The size is remembered on a best-effort basis.
            }
        }
    }
}
