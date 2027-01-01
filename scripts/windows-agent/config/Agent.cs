using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Security.Cryptography;
using System.ServiceProcess;
using System.Text;
using System.Text.RegularExpressions;
using System.Web.Script.Serialization;

namespace ForwardX.Config
{
    internal sealed class SetupError : Exception
    {
        public SetupError(string text) : base(text) { }
    }

    internal sealed class Settings
    {
        public string Digest = "", Panel = "", Proxy = "";
        public int Interval = 10;
        public bool Existing => Digest.Length != 0;
    }

    internal static class Agent
    {
        const string Name = "ForwardXAgent";
        static readonly string Root = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "ForwardX Agent");
        static readonly string Bundle = AppDomain.CurrentDomain.BaseDirectory;
        static readonly string Binary = Path.Combine(Bundle, "forwardx-agent.exe");
        static readonly string Installer = Path.Combine(Bundle, "install.ps1");
        static readonly string LogFile = Path.Combine(Root, "logs", "agent-go.log");
        static readonly TimeSpan ServiceWait = TimeSpan.FromSeconds(30);
        public static bool HasLog => File.Exists(LogFile);
        public static readonly Version BundleVersion = Version.Parse(Assembly.GetExecutingAssembly().GetName().Version.ToString(3));
        public static Version InstalledVersion()
        {
            var exe = Path.Combine(Root, "forwardx-agent.exe");
            if (!File.Exists(exe)) return null;
            var version = Run(exe, "--version", null, true).Trim().TrimStart('v');
            if (!Version.TryParse(version, out var installed)) throw new SetupError("无法识别已安装的 Agent 版本。");
            return installed;
        }

        static string Hash(Stream input)
        {
            using (var algo = SHA256.Create())
                return BitConverter.ToString(algo.ComputeHash(input)).Replace("-", "");
        }

        public static Settings Read()
        {
            var path = Path.Combine(Root, "config.json");
            if (!File.Exists(path)) return new Settings();
            var raw = File.ReadAllBytes(path);
            var map = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(Encoding.UTF8.GetString(raw).TrimStart('\uFEFF'));
            string Field(string key) => map.TryGetValue(key, out var value) ? Convert.ToString(value) : "";
            if (string.IsNullOrWhiteSpace(Field("panelUrl")) || string.IsNullOrWhiteSpace(Field("token")))
                throw new SetupError("现有配置缺少地址或令牌，请检查 config.json。");
            int.TryParse(Field("interval"), out var interval);
            return new Settings {
                Digest = Hash(new MemoryStream(raw)), Panel = Field("panelUrl"), Proxy = Field("proxyUrl"),
                Interval = interval >= 3 && interval <= 15 ? interval : 10
            };
        }

        public static ServiceControllerStatus? Status()
        {
            try { using (var service = new ServiceController(Name)) return service.Status; }
            catch (InvalidOperationException e) when (e.InnerException is System.ComponentModel.Win32Exception win && win.NativeErrorCode == 1060)
            { return null; }
        }

        public static string Control(bool start, bool restart)
        {
            using (var service = new ServiceController(Name))
            {
                if ((restart || !start) && service.Status != ServiceControllerStatus.Stopped)
                {
                    service.Stop();
                    service.WaitForStatus(ServiceControllerStatus.Stopped, ServiceWait);
                }
                if (start && service.Status == ServiceControllerStatus.Stopped)
                {
                    service.Start();
                    service.WaitForStatus(ServiceControllerStatus.Running, ServiceWait);
                }
            }
            return restart ? "服务已重启。" : start ? "服务已启动。" : "服务已停止。";
        }

        public static void OpenLog()
        {
            if (!HasLog) throw new SetupError("服务尚未生成日志。");
            Process.Start(new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "notepad.exe"), "\"" + LogFile + "\"") {
                UseShellExecute = false, WorkingDirectory = Root
            });
        }

        // stdin carries credentials. Never echo raw child output, request JSON or process errors into the UI.
        static string Run(string file, string args, object input, bool probe)
        {
            var info = new ProcessStartInfo(file, args) {
                UseShellExecute = false, WorkingDirectory = Bundle, CreateNoWindow = true,
                RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true
            };
            // Windows PowerShell 5.1 cannot use the modules inherited from pwsh 7.
            if (!probe) info.EnvironmentVariables["PSModulePath"] = Path.Combine(Path.GetDirectoryName(file), "Modules");
            using (var child = Process.Start(info))
            {
                var output = child.StandardOutput.ReadToEndAsync();
                var errors = child.StandardError.ReadToEndAsync();
                using (var stream = child.StandardInput.BaseStream)
                {
                    if (input != null)
                    {
                        var bytes = Encoding.UTF8.GetBytes(new JavaScriptSerializer().Serialize(input));
                        stream.Write(bytes, 0, bytes.Length);
                        Array.Clear(bytes, 0, bytes.Length);
                    }
                }
                if (probe && !child.WaitForExit(15000))
                {
                    child.Kill();
                    throw new SetupError("连接超时，请检查面板地址和代理。");
                }
                // The installer has its own service and network deadlines. Never
                // interrupt it halfway through a transactional replacement.
                child.WaitForExit();
                if (child.ExitCode != 0)
                {
                    string error = errors.Result;
                    if (error.Contains("CONFIG_CHANGED")) throw new SetupError("配置已被其他进程修改，请重新读取后再保存。");
                    if (error.Contains("SETUP_FAILED_")) Explain(error);
                    if (error.Contains("PSSecurityException") || error.Contains("UnauthorizedAccess"))
                        throw new SetupError("Windows 拒绝运行安装脚本，请检查脚本签名策略及目录权限。");
                    if (error.Contains("checksum")) throw new SetupError("程序校验失败，请重新解压完整安装包。");
                    throw new SetupError(probe ? "无法启动检测程序，请检查安装包架构。" : "操作失败，请检查服务状态、安装包完整性和日志。");
                }
                return output.Result;
            }
        }

        static void Explain(string error)
        {
            if (error.Contains("SETUP_FAILED_proxy")) throw new SetupError("代理格式无效。请填写协议、主机和端口，例如 socks5://127.0.0.1:1080。");
            if (error.Contains("SETUP_FAILED_key")) throw new SetupError("接入密钥被拒绝，请确认自动发现已开启且密钥有效。");
            if (error.Contains("SETUP_FAILED_url")) throw new SetupError("面板地址无效，请填写完整的 HTTPS 地址。");
            if (error.Contains("SETUP_FAILED_discover")) throw new SetupError("注册失败，请检查面板的自动发现设置和请求频率。");
            throw new SetupError("无法连接 ForwardX 面板，请检查地址、证书和代理设置。");
        }

        static Dictionary<string,string> CallAgent(object input)
        {
            using (var exe = File.OpenRead(Binary))
                if (!Hash(exe).Equals(File.ReadAllText(Path.Combine(Bundle, "agent.sha256")).Trim(), StringComparison.OrdinalIgnoreCase))
                    throw new SetupError("Agent 校验失败，请重新解压安装包。");
            var raw = Run(Binary, "--windows-setup", input, true);
            return new JavaScriptSerializer().Deserialize<Dictionary<string,string>>(raw);
        }

        public static string Probe(string panel, string proxy)
        {
            var result = CallAgent(new {action="probe", panelUrl=panel, proxyUrl=proxy});
            if (result["code"] != "ok") Explain("SETUP_FAILED_" + result["code"]);
            return "面板接口可达。检测未使用主机令牌。";
        }

        public static Tuple<Version,string> CheckUpdates(string savedProxy)
        {
            var result = CallAgent(new { action="updates", proxyUrl=savedProxy });
            if (result["code"] == "no-bundle") throw new SetupError("近期发布中没有可用的 Windows 安装包。");
            if (result["code"] != "ok" || !Regex.IsMatch(result["tag"], @"\Av?[0-9]+\.[0-9]+\.[0-9]+\z") ||
                !Version.TryParse(result["agentVersion"], out var version))
                throw new SetupError("无法获取 GitHub 发布信息，请稍后重试。");
            return Tuple.Create(version, result["tag"]);
        }

        internal static string ReleaseUrl(string tag)
        {
            const string url = "https://github.com/poouo/Forwardx/releases";
            return tag != null && Regex.IsMatch(tag, @"\Av?[0-9]+\.[0-9]+\.[0-9]+\z") ? url + "/tag/" + tag : url;
        }

        public static void OpenReleases(string tag) =>
            Process.Start(new ProcessStartInfo(ReleaseUrl(tag)) { UseShellExecute = true });

        public static string Install(object settings)
        {
            using (var expected = Assembly.GetExecutingAssembly().GetManifestResourceStream("install.ps1"))
            using (var actual = File.OpenRead(Installer))
                if (Hash(expected) != Hash(actual)) throw new SetupError("安装脚本与配置工具不匹配，请重新解压完整安装包。");
            string shell = Path.Combine(Environment.SystemDirectory, @"WindowsPowerShell\v1.0\powershell.exe");
            Run(shell, "-NoProfile -NonInteractive -File \"" + Installer + "\" " + (settings == null ? "-Upgrade" : "-FromConfigApp"), settings, false);
            return settings == null ? "程序已更新，原配置已保留。" : "配置已保存，服务已启动。请在面板确认主机上线。";
        }
    }
}
