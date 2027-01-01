using System;
using System.Reflection;
using System.ServiceProcess;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Markup;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using System.Windows.Shapes;
using System.Windows.Threading;

namespace ForwardX.Config
{
    internal sealed class Program
    {
        [STAThread]
        static void Main()
        {
            using (var mutex = new Mutex(true, @"Local\ForwardX.Agent.Config", out var first))
            {
                if (!first) { MessageBox.Show("配置窗口已打开。", "ForwardX Agent"); return; }
                try
                {
                    var app = new Application();
                    var screen = new Program();
                    screen.window.Loaded += async (_, __) => {
                        await screen.Load();
                        screen.timer.Start();
                        screen.updateTimer.Start();
                        await screen.CheckUpdates(false);
                    };
                    app.Run(screen.window);
                }
                catch { MessageBox.Show("无法打开配置工具，请确认系统支持 .NET Framework 4.7.2 及以上版本。", "ForwardX Agent"); }
            }
        }

        readonly Window window;
        readonly DispatcherTimer timer = new DispatcherTimer { Interval = TimeSpan.FromSeconds(3) };
        readonly DispatcherTimer updateTimer = new DispatcherTimer { Interval = TimeSpan.FromHours(6) };
        readonly TextBox panel, interval;
        readonly PasswordBox secret, proxy;
        readonly RadioButton recover, normal;
        readonly CheckBox useProxy;
        Settings saved = new Settings();
        bool busy, readError, dirty, installed, running;
        bool checking;
        Version localVersion;
        Tuple<Version,string> release;

        T Find<T>(string name) where T:class => (T)window.FindName(name);
        Button Btn(string name) => Find<Button>(name);
        TextBlock Text(string name) => Find<TextBlock>(name);
        static Brush Color(string hex) => (Brush)new BrushConverter().ConvertFromString(hex);
        static Visibility Show(bool value) => value ? Visibility.Visible : Visibility.Collapsed;
        bool KeepProxy => useProxy.IsChecked == true && proxy.Password.Length == 0 && saved.Proxy.Length > 0;

        internal Program()
        {
            var assembly = Assembly.GetExecutingAssembly();
            using (var xaml = assembly.GetManifestResourceStream("Window.xaml"))
                window = (Window)XamlReader.Load(xaml);
            using (var png = assembly.GetManifestResourceStream("Logo.png"))
            {
                var logo = new BitmapImage();
                logo.BeginInit();
                logo.StreamSource = png;
                logo.CacheOption = BitmapCacheOption.OnLoad;
                logo.EndInit();
                logo.Freeze();
                Find<Image>("Logo").Source = logo;
                window.Icon = logo;
            }
            window.Height = Math.Min(window.Height, SystemParameters.WorkArea.Height - 12);
            window.Width = Math.Min(window.Width, SystemParameters.WorkArea.Width - 12);
            ShowVersion();
            panel = Find<TextBox>("Panel");
            interval = Find<TextBox>("Interval");
            secret = Find<PasswordBox>("Secret");
            proxy = Find<PasswordBox>("Proxy");
            normal = Find<RadioButton>("DefaultMode");
            recover = Find<RadioButton>("Recover");
            useProxy = Find<CheckBox>("UseProxy");
            normal.Checked += (_, __) => ChangeMode();
            recover.Checked += (_, __) => ChangeMode();
            panel.TextChanged += (_, __) => Changed();
            interval.TextChanged += (_, __) => Changed();
            secret.PasswordChanged += (_, __) => Changed();
            proxy.PasswordChanged += (_, __) => Changed();
            useProxy.Checked += (_, __) => Changed();
            useProxy.Unchecked += (_, __) => { proxy.Clear(); Changed(); };
            Btn("Reload").Click += async (_, __) => { if (Discard()) await Load(); };
            Btn("CheckUpdates").Click += async (_, __) => await CheckUpdates(true);
            Btn("Download").Click += (_, __) => {
                try { Agent.OpenReleases(HasNewRelease ? release.Item2 : null); }
                catch { Message("无法打开 GitHub 发布页，请检查默认浏览器。", true); }
            };
            Btn("Logs").Click += (_, __) => {
                try { Agent.OpenLog(); } catch { Message("无法打开日志，请检查服务日志文件。", true); }
            };
            Btn("Toggle").Click += async (_, __) => {
                var start = !running;
                if (start || Confirm("停止服务会中断本机转发。确定停止？"))
                    await Run(() => Agent.Control(start, false), false);
            };
            Btn("Restart").Click += async (_, __) => {
                if (Confirm("重启会暂时中断本机转发。确定重新启动？"))
                    await Run(() => Agent.Control(true, true), false);
            };
            Btn("Upgrade").Click += async (_, __) => {
                if (Confirm("使用当前解压包更新至 v" + Agent.BundleVersion + " 并重启服务？转发会暂时中断，磁盘配置将保留，未保存的输入会丢失。"))
                    await Run(() => Agent.Install(null), true);
            };
            Btn("Probe").Click += async (_, __) => await Submit(true);
            Btn("Apply").Click += async (_, __) => await Submit(false);
            window.Closing += (_, e) => e.Cancel = busy || !Discard();
            timer.Tick += (_, __) => { if (!busy) Refresh(); };
            updateTimer.Tick += async (_, __) => await CheckUpdates(false);
        }

        Version CurrentVersion => localVersion ?? Agent.BundleVersion;
        bool HasNewRelease => release != null && release.Item1 > CurrentVersion;

        void ShowVersion()
        {
            Text("Machine").Text = Environment.MachineName + (localVersion == null ? "   ·   安装包 v" : "   ·   本机 v") + CurrentVersion;
            Text("Machine").ToolTip = "当前解压包 v" + Agent.BundleVersion;
            Btn("Download").Content = HasNewRelease ? "下载 v" + release.Item1 + " ↗" : "下载页 ↗";
            Btn("Download").ToolTip = "在浏览器中打开 GitHub 发布页，下载与本机架构匹配的 Windows ZIP 包";
            Btn("Download").Visibility = Show(HasNewRelease);
            Btn("Upgrade").ToolTip = "用当前解压包更新至 v" + Agent.BundleVersion + "，保留本机配置";
            Btn("Upgrade").Visibility = Show(installed && saved.Existing && localVersion != null && Agent.BundleVersion > localVersion);
        }

        async Task CheckUpdates(bool manual)
        {
            if (checking || busy) return;
            checking = true;
            var check = Btn("CheckUpdates");
            check.IsEnabled = false;
            check.Content = "检查中…";
            var config = saved;
            try
            {
                var result = await Task.Run(() => Agent.CheckUpdates(config.Proxy));
                if (config != saved) return;
                release = result;
                ShowVersion();
                var message = HasNewRelease
                    ? "发现新版 Agent v" + result.Item1 + "，点击上方下载按钮查看发布页。" : "已是最新可用的 Windows Agent 版本。";
                check.ToolTip = message;
                if (manual && !busy && !readError) Message(message, success:true);
            }
            catch (Exception e)
            {
                if (config != saved) return;
                var message = e is SetupError ? e.Message : "无法检查更新，请检查网络和解压包。";
                check.ToolTip = message;
                if (manual && !busy && !readError)
                {
                    Message(message, true);
                    Btn("Download").Visibility = Visibility.Visible;
                }
            }
            finally
            {
                checking = false;
                check.Content = "检查更新";
                check.IsEnabled = !busy;
            }
        }

        bool Confirm(string prompt) => MessageBox.Show(window, prompt, "ForwardX Agent", MessageBoxButton.YesNo,
            MessageBoxImage.Question, MessageBoxResult.No) == MessageBoxResult.Yes;
        bool Discard() => !dirty || Confirm("放弃当前未保存的更改？");

        void Message(string value, bool error=false, bool success=false)
        {
            Text("Message").Text = value;
            Text("Message").Foreground = Color(error ? "#B23A30" : success ? "#087566" : "#556B87");
        }

        void ChangeMode()
        {
            secret.Clear();
            Changed();
        }

        void Changed()
        {
            dirty = true;
            bool useToken = recover.IsChecked == true;
            bool keep = saved.Existing && !useToken;
            normal.Content = saved.Existing ? "保留当前身份" : "自动发现";
            recover.Content = saved.Existing ? "更换专属令牌" : "使用专属令牌";
            Find<StackPanel>("SecretRow").Visibility = Show(!keep);
            Find<Border>("KeepIdentity").Visibility = Show(keep);
            Text("SecretLabel").Text = useToken ? "Agent 专属令牌" : "接入密钥";
            Text("SecretHint").Text = useToken ? "粘贴面板「令牌管理」中该主机的 Agent 令牌" : "粘贴面板「主机管理 → 添加主机」中的 64 位接入密钥";
            Text("SecretHint").Visibility = Show(secret.Password.Length == 0);
            Text("PanelHint").Visibility = Show(panel.Text.Length == 0);
            proxy.IsEnabled = useProxy.IsChecked == true;
            Text("ProxyHint").Text = !proxy.IsEnabled ? "直连面板" : KeepProxy ? "已保存代理，留空保留原地址" : "如 socks5://127.0.0.1:1080";
            Text("ProxyHint").Visibility = Show(proxy.Password.Length == 0);
            if (!busy && !readError) Message("当前更改尚未保存。");
        }

        async Task Load()
        {
            try
            {
                saved = Agent.Read();
                readError = false;
                panel.Text = saved.Panel;
                interval.Text = saved.Interval.ToString();
                normal.IsChecked = true;
                secret.Clear(); proxy.Clear();
                useProxy.IsChecked = saved.Proxy.Length > 0;
                Changed();
                dirty = false;
                Message(saved.Existing ? "已读取本机配置。" : "填写连接信息即可安装本机服务。");
            }
            catch
            {
                readError = true;
                Message("读取配置失败。请检查权限和 config.json，已禁止覆盖。", true);
            }
            Refresh();
            var config = saved;
            try
            {
                var version = installed ? await Task.Run(Agent.InstalledVersion) : null;
                if (config != saved) return;
                localVersion = version;
            }
            catch
            {
                if (config != saved) return;
                localVersion = null;
                if (!readError && !dirty) Message("无法读取本机版本，检查更新将以解压包为准。", true);
            }
            ShowVersion();
            if (!readError && !dirty && Btn("Upgrade").Visibility == Visibility.Visible)
                Message("当前解压包可将本机 Agent 更新至 v" + Agent.BundleVersion + "。");
        }

        void Refresh()
        {
            try
            {
                var state = Agent.Status();
                installed = state.HasValue;
                running = state == ServiceControllerStatus.Running;
                bool stopped = state == ServiceControllerStatus.Stopped;
                Find<Border>("Badge").Background = Color(running ? "#DDF7EE" : stopped ? "#FFF3DC" : "#EFF3F9");
                Find<Ellipse>("Light").Fill = Color(running ? "#10A576" : stopped ? "#E49A12" : "#899BB3");
                Text("Status").Foreground = Color(running ? "#0A7153" : stopped ? "#915918" : "#536782");
                Text("Status").Text = !installed ? "服务未安装" : running ? "服务运行中" : stopped ? "服务已停止" : "服务切换中";
                Text("ServiceHint").Text = installed ? "ForwardXAgent  ·  本机服务" : "安装后随系统自动启动";
                Btn("Toggle").Content = running ? "停止" : "启动";
                Btn("Toggle").IsEnabled = stopped || running;
                Btn("Restart").IsEnabled = running;
                Btn("Logs").IsEnabled = Agent.HasLog;
                Btn("Apply").Content = !installed ? "安装并启动" : running ? "保存并重启" : "保存并启动";
                Btn("Apply").IsEnabled = Btn("Upgrade").IsEnabled = !busy && !readError && (!installed || stopped || running);
            }
            catch
            {
                Text("Status").Text = "服务状态未知";
                Btn("Apply").IsEnabled = Btn("Upgrade").IsEnabled = Find<StackPanel>("Editor").IsEnabled = false;
                Message("读取服务状态失败，请以管理员身份重新打开。", true);
            }
        }

        async Task Submit(bool test)
        {
            string address = panel.Text.Trim().TrimEnd('/');
            if (!Uri.TryCreate(address, UriKind.Absolute, out var uri) || uri.UserInfo.Length != 0 ||
                uri.Query.Length != 0 || uri.Fragment.Length != 0 || address.Contains("\\") ||
                !(uri.Scheme == "https" || uri.Scheme == "http" && uri.IsLoopback))
            { Message("请填写 HTTPS 面板地址，不要包含账号、查询参数或片段。", true); panel.Focus(); return; }
            string proxyUrl = useProxy.IsChecked == true ? proxy.Password.Trim() : "";
            if (proxy.IsEnabled && !KeepProxy && proxyUrl.Length == 0)
            { Message("请输入管理代理地址，或取消勾选以直连。", true); proxy.Focus(); return; }
            bool keepProxy = KeepProxy;
            if (test)
            {
                await Run(() => Agent.Probe(address, keepProxy ? saved.Proxy : proxyUrl), false);
                return;
            }
            if (!int.TryParse(interval.Text, out int seconds) || seconds < 3 || seconds > 15)
            { Message("同步间隔需为 3 到 15 秒之间的整数。", true); interval.Focus(); return; }
            string mode = recover.IsChecked == true ? "recover" : saved.Existing ? "edit" : "discover";
            string credential = secret.Password.Trim();
            if (mode == "discover" && !Regex.IsMatch(credential, "^[a-fA-F0-9]{64}$"))
            { Message("接入密钥应为 64 位十六进制字符。", true); secret.Focus(); return; }
            if (mode == "recover" && !Regex.IsMatch(credential, "^[a-zA-Z0-9_-]{16,256}$"))
            { Message("专属令牌格式无效，请重新从面板复制。", true); secret.Focus(); return; }
            string prompt = null;
            if (mode == "edit" && address != saved.Panel.TrimEnd('/'))
                prompt = "将使用现有令牌接入以下面板，请确认该地址可信。\n\n" + address;
            else if (mode == "recover") prompt = "将使用新令牌接管对应主机，请先确认原 Agent 已停止。是否继续？";
            else if (running) prompt = "保存后将重启服务，当前转发连接会暂时中断。是否继续？";
            if (prompt != null && !Confirm(prompt)) return;
            var request = new { mode, panelUrl=address, interval=seconds, proxyUrl, keepProxy,
                expectedConfig=saved.Digest, secret=mode == "discover" ? credential.ToLowerInvariant() : credential };
            await Run(() => Agent.Install(request), true);
        }

        async Task Run(Func<string> operation, bool reload)
        {
            if (busy) return;
            busy = true;
            Btn("CheckUpdates").IsEnabled = false;
            Find<StackPanel>("Editor").IsEnabled = Btn("Apply").IsEnabled = Btn("Upgrade").IsEnabled = false;
            Message("正在处理，请稍候…");
            try
            {
                string result = await Task.Run(operation);
                if (reload) await Load();
                if (!readError) Message(result, success:true);
            }
            catch (SetupError error) { Message(error.Message, true); }
            catch (Exception) { Message("操作失败，请检查安装包、服务状态和本机权限。", true); }
            finally
            {
                busy = false;
                Btn("CheckUpdates").IsEnabled = !checking;
                Find<StackPanel>("Editor").IsEnabled = true;
                Refresh();
            }
        }
    }
}
