using System;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Reflection;
using System.Security.Cryptography;
using System.Threading;
using System.Windows.Forms;

[assembly: AssemblyTitle("PaperStudio")]
[assembly: AssemblyDescription("PaperStudio desktop launcher")]

internal static class PaperStudioLauncher
{
    [STAThread]
    private static int Main()
    {
        try
        {
            string home = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "PaperStudio");
            string data = Path.GetFullPath(Environment.GetEnvironmentVariable("PAPERSTUDIO_DATA_DIR") ?? Path.Combine(home, "data"));
            string cache = Path.GetFullPath(Environment.GetEnvironmentVariable("PAPERSTUDIO_APP_CACHE") ?? Path.Combine(home, "app"));
            string lockKey = Fingerprint(System.Text.Encoding.UTF8.GetBytes(data.ToUpperInvariant()));
            using (var instance = new Mutex(false, "Local\\PaperStudio." + lockKey))
            {
                if (!WaitForPreviousWindow(instance))
                {
                    MessageBox.Show("PaperStudio 已打开。请从任务栏切换到应用窗口。", "PaperStudio", MessageBoxButtons.OK, MessageBoxIcon.Information);
                    return 0;
                }
                string node = FindNode();
                string program = InstallPayload(cache);
                var start = new ProcessStartInfo(node, "src\\server.mjs --managed-desktop")
                {
                    WorkingDirectory = program,
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    StandardErrorEncoding = System.Text.Encoding.UTF8
                };
                start.EnvironmentVariables["PAPERSTUDIO_DATA_DIR"] = data;
                string companion = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "antigravity", "agy.exe");
                if (String.IsNullOrWhiteSpace(start.EnvironmentVariables["PAPERSTUDIO_ANTIGRAVITY_EXE"]) && File.Exists(companion))
                {
                    start.EnvironmentVariables["PAPERSTUDIO_ANTIGRAVITY_EXE"] = companion;
                }
                using (Process server = Process.Start(start))
                {
                    server.BeginOutputReadLine();
                    var error = server.StandardError.ReadToEndAsync();
                    server.WaitForExit();
                    if (server.ExitCode != 0)
                    {
                        string message = error.Result.Trim();
                        if (message.Length > 700) message = message.Substring(0, 700);
                        throw new InvalidOperationException(message.Length == 0 ? "本地服务退出，请检查 Node.js 24 和浏览器环境。" : message);
                    }
                }
                instance.ReleaseMutex();
            }
            return 0;
        }
        catch (Exception failure)
        {
            MessageBox.Show(failure.Message, "PaperStudio 启动失败", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }
    }

    private static bool WaitForPreviousWindow(Mutex instance)
    {
        try { return instance.WaitOne(2500); }
        catch (AbandonedMutexException) { return true; }
    }

    private static string FindNode()
    {
        string bundled = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "runtime", "node.exe");
        if (File.Exists(bundled)) return bundled;
        string programFiles = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "nodejs");
        string search = (Environment.GetEnvironmentVariable("PATH") ?? "") + ";" + programFiles;
        foreach (string directory in search.Split(';').Select(entry => entry.Trim().Trim('"')))
        {
            if (!Path.IsPathRooted(directory)) continue;
            string candidate = Path.Combine(directory, "node.exe");
            if (File.Exists(candidate)) return candidate;
        }
        throw new InvalidOperationException("找不到 Node.js，请安装 Node.js 24 或更新版本并将其加入 PATH。");
    }

    private static string InstallPayload(string cache)
    {
        Directory.CreateDirectory(cache);
        using (Stream payload = Assembly.GetExecutingAssembly().GetManifestResourceStream("PaperStudio.zip"))
        {
            if (payload == null) throw new InvalidDataException("可执行文件缺少 PaperStudio 应用资源。");
            string version;
            using (var sha = SHA256.Create()) version = Hex(sha.ComputeHash(payload));
            string program = Path.Combine(cache, version);
            if (Directory.Exists(program)) return program;
            string staging = Path.Combine(cache, "unpack-" + Guid.NewGuid().ToString("N"));
            payload.Position = 0;
            using (var zip = new ZipArchive(payload, ZipArchiveMode.Read))
            {
                zip.ExtractToDirectory(staging);
            }
            try
            {
                Directory.Move(staging, program);
            }
            catch (IOException)
            {
                if (!Directory.Exists(program)) throw;
            }
            return program;
        }
    }

    private static string Fingerprint(byte[] data)
    {
        using (var sha = SHA256.Create()) return Hex(sha.ComputeHash(data));
    }

    private static string Hex(byte[] bytes)
    {
        return BitConverter.ToString(bytes).Replace("-", "").ToLowerInvariant();
    }
}
