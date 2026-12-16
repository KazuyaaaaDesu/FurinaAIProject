// Lumi launcher: one-click first-run setup, then start only the services that
// are missing, open the desktop app, and keep a tray icon.
//
// Safety rules:
//  - setup runs the pinned script with -Apply -Yes; the user consented first
//  - only child processes this launcher started are ever stopped
//  - no prompts, tokens or file contents are written to the log

using System.Diagnostics;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.Win32;
using WinForms = System.Windows.Forms;

namespace Lumi.Launcher;

internal static class Program
{
    private static readonly string StateDirectory = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
        "Lumi");
    private static readonly string LogFile = Path.Combine(StateDirectory, "logs", "launcher.log");
    private static readonly string StateFile = Path.Combine(StateDirectory, "setup-state.json");
    private static readonly string CheckFile = Path.Combine(StateDirectory, "check.json");

    private static readonly List<Process> Owned = new();

    [STAThread]
    private static int Main(string[] args)
    {
        WinForms.Application.EnableVisualStyles();
        WinForms.Application.SetCompatibleTextRenderingDefault(false);
        Directory.CreateDirectory(Path.GetDirectoryName(LogFile)!);

        try
        {
            return Run(args).GetAwaiter().GetResult();
        }
        catch (Exception error)
        {
            Log(error.ToString());
            WinForms.MessageBox.Show(
                error.Message,
                "Lumi",
                WinForms.MessageBoxButtons.OK,
                WinForms.MessageBoxIcon.Error);
            return 1;
        }
    }

    private static async Task<int> Run(string[] args)
    {
        var repo = FindRepository();
        if (repo is null)
        {
            Log("repository not found");
            WinForms.MessageBox.Show(
                "Could not find the Lumi repository (package.json and shared/config/tool-setup.json).",
                "Lumi",
                WinForms.MessageBoxButtons.OK,
                WinForms.MessageBoxIcon.Error);
            return 1;
        }

        var manifest = LoadManifest(repo);
        var headless = args.Contains("--check");

        if (headless)
        {
            return await CheckOnly(repo, manifest);
        }

        var forceSetup = args.Contains("--setup");
        if (forceSetup || !SetupIsComplete(repo, manifest))
        {
            if (!ShowConsent(manifest))
            {
                return 0;
            }
            if (!await RunSetup(repo))
            {
                return 1;
            }
            WriteSetupState(repo);
        }

        var desktop = await EnsureDesktopAsync(repo);
        await StartMissingServicesAsync(repo, manifest);
        StartDesktop(desktop);

        RunTray(repo, manifest, desktop);
        return 0;
    }

    // ---------------------------------------------------------------- repository

    private static string? FindRepository()
    {
        var directory = new DirectoryInfo(AppContext.BaseDirectory);
        for (var depth = 0; depth < 8 && directory is not null; depth += 1)
        {
            if (File.Exists(Path.Combine(directory.FullName, "package.json")) &&
                File.Exists(Path.Combine(directory.FullName, "shared", "config", "tool-setup.json")))
            {
                return directory.FullName;
            }
            directory = directory.Parent;
        }
        return null;
    }

    private sealed record ToolSpec(
        string Id,
        string Kind,
        string Cwd,
        IReadOnlyList<string> StartCommand,
        IReadOnlyList<string> HealthUrls,
        int HealthTimeoutMs);

    private static IReadOnlyList<ToolSpec> LoadManifest(string repo)
    {
        var file = Path.Combine(repo, "shared", "config", "tool-setup.json");
        using var document = JsonDocument.Parse(File.ReadAllText(file));
        var tools = new List<ToolSpec>();

        foreach (var entry in document.RootElement.GetProperty("tools").EnumerateArray())
        {
            var start = new List<string>();
            if (entry.TryGetProperty("startCommands", out var starts) &&
                starts.ValueKind == JsonValueKind.Array &&
                starts.GetArrayLength() > 0)
            {
                foreach (var token in starts[0].EnumerateArray())
                {
                    start.Add(token.GetString() ?? string.Empty);
                }
            }

            var urls = new List<string>();
            foreach (var url in entry.GetProperty("healthUrls").EnumerateArray())
            {
                urls.Add(url.GetString() ?? string.Empty);
            }

            tools.Add(new ToolSpec(
                entry.GetProperty("id").GetString() ?? string.Empty,
                entry.GetProperty("kind").GetString() ?? "owned",
                entry.GetProperty("cwd").GetString() ?? ".",
                start,
                urls,
                entry.TryGetProperty("healthTimeoutMs", out var timeout) ? timeout.GetInt32() : 20000));
        }

        return tools;
    }

    // ---------------------------------------------------------------- setup

    private static bool SetupIsComplete(string repo, IReadOnlyList<ToolSpec> manifest)
    {
        try
        {
            if (!File.Exists(StateFile)) return false;
            using var document = JsonDocument.Parse(File.ReadAllText(StateFile));
            var root = document.RootElement;
            return root.GetProperty("version").GetInt32() == 1 &&
                   root.GetProperty("repo").GetString() == repo &&
                   root.GetProperty("manifestTools").GetInt32() == manifest.Count;
        }
        catch
        {
            return false;
        }
    }

    private static void WriteSetupState(string repo)
    {
        var state = new JsonObject
        {
            ["version"] = 1,
            ["repo"] = repo,
            ["manifestTools"] = LoadManifest(repo).Count,
            ["completedAt"] = DateTimeOffset.UtcNow.ToString("O"),
        };
        File.WriteAllText(StateFile, state.ToJsonString(new JsonSerializerOptions { WriteIndented = true }));
    }

    private static bool ShowConsent(IReadOnlyList<ToolSpec> manifest)
    {
        var owned = string.Join(", ", manifest.Where(tool => tool.Kind == "owned").Select(tool => tool.Id));
        var text =
            "Lumi will set up its local services now. Nothing is sent anywhere except package downloads you already use.\n\n" +
            $"Services it may install or start: {owned}.\n\n" +
            "System prerequisites (the .NET 10 SDK, Ollama, GPU drivers) are only detected and explained; they are never installed silently.\n" +
            "No credentials are read. A setup receipt with versions and check results is written to G:\\agents\\Documents.";

        return WinForms.MessageBox.Show(
            text,
            "Set up Lumi",
            WinForms.MessageBoxButtons.YesNo,
            WinForms.MessageBoxIcon.Information) == WinForms.DialogResult.Yes;
    }

    private static async Task<bool> RunSetup(string repo)
    {
        var script = Path.Combine(repo, "scripts", "setup-lumi.ps1");
        if (!File.Exists(script))
        {
            Log("setup script missing");
            WinForms.MessageBox.Show("The setup script is missing from the repository.", "Lumi",
                WinForms.MessageBoxButtons.OK, WinForms.MessageBoxIcon.Error);
            return false;
        }

        var output = new StringBuilder();
        using var form = new ProgressForm();
        form.Show();

        var exitCode = await Task.Run(() =>
        {
            using var process = new Process
            {
                StartInfo = new ProcessStartInfo
                {
                    FileName = "powershell.exe",
                    Arguments = $"-NoProfile -ExecutionPolicy Bypass -File \"{script}\" -Apply -Yes -Json",
                    WorkingDirectory = repo,
                    UseShellExecute = false,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    CreateNoWindow = true,
                },
            };

            process.OutputDataReceived += (_, e) => { if (e.Data is not null) output.AppendLine(e.Data); };
            process.ErrorDataReceived += (_, e) => { if (e.Data is not null) output.AppendLine(e.Data); };
            process.Start();
            process.BeginOutputReadLine();
            process.BeginErrorReadLine();
            process.WaitForExit();
            return process.ExitCode;
        });

        form.Close();

        var text = output.ToString();
        Log($"setup exit={exitCode}");
        // Success needs both the process to succeed and the report to say ok;
        // a failed install exits non-zero even when the pre-apply checks passed.
        var ok = false;
        try
        {
            var start = text.IndexOf('{');
            var end = text.LastIndexOf('}');
            if (start >= 0 && end > start)
            {
                var report = JsonNode.Parse(text[start..(end + 1)]);
                var reported = report?["ok"]?.GetValue<bool>() ?? false;
                ok = exitCode == 0 && reported;
                if (!ok)
                {
                    File.WriteAllText(Path.Combine(StateDirectory, "setup-output.json"), text);
                }
            }
            else
            {
                File.WriteAllText(Path.Combine(StateDirectory, "setup-output.json"), text);
            }
        }
        catch (Exception error)
        {
            Log($"setup output unreadable: {error.Message}");
            File.WriteAllText(Path.Combine(StateDirectory, "setup-output.json"), text);
        }

        if (!ok)
        {
            WinForms.MessageBox.Show(
                "Setup did not complete. See %LOCALAPPDATA%\\Lumi\\setup-output.json and the setup receipt for what is missing.",
                "Lumi",
                WinForms.MessageBoxButtons.OK,
                WinForms.MessageBoxIcon.Warning);
        }

        return ok;
    }

    // ---------------------------------------------------------------- services

    private static async Task<int> CheckOnly(string repo, IReadOnlyList<ToolSpec> manifest)
    {
        var results = new List<object>();
        var healthy = 0;

        foreach (var tool in manifest)
        {
            var urls = new List<object>();
            var ok = false;
            foreach (var url in tool.HealthUrls)
            {
                var up = await IsHealthyAsync(url, 3000);
                ok |= up;
                urls.Add(new { url, ok = up });
            }
            if (ok) healthy += 1;
            results.Add(new { id = tool.Id, kind = tool.Kind, healthy = ok, urls });
        }

        var report = new JsonObject
        {
            ["repo"] = repo,
            ["checkedAt"] = DateTimeOffset.UtcNow.ToString("O"),
            ["tools"] = JsonNode.Parse(JsonSerializer.Serialize(results)),
            ["healthy"] = healthy,
            ["total"] = manifest.Count,
        };
        File.WriteAllText(CheckFile, report.ToJsonString(new JsonSerializerOptions { WriteIndented = true }));

        var core = manifest.Where(tool => tool.Id is "storage" or "agentApi").ToList();
        var coreHealthy = 0;
        foreach (var tool in core)
        {
            foreach (var url in tool.HealthUrls)
            {
                if (await IsHealthyAsync(url, 3000)) { coreHealthy += 1; break; }
            }
        }

        Console.WriteLine($"{coreHealthy}/{core.Count} core services healthy; report at {CheckFile}");
        return coreHealthy == core.Count ? 0 : 1;
    }

    private static async Task StartMissingServicesAsync(string repo, IReadOnlyList<ToolSpec> manifest)
    {
        foreach (var tool in manifest)
        {
            if (tool.Kind != "owned" || tool.StartCommand.Count == 0) continue;

            var healthy = false;
            foreach (var url in tool.HealthUrls)
            {
                if (await IsHealthyAsync(url, 2000)) { healthy = true; break; }
            }
            if (healthy) continue;

            var workingDirectory = Path.IsPathRooted(tool.Cwd)
                ? tool.Cwd
                : Path.Combine(repo, tool.Cwd);
            if (!Directory.Exists(workingDirectory))
            {
                Log($"{tool.Id}: working directory missing");
                continue;
            }

            try
            {
                var startInfo = new ProcessStartInfo
                {
                    FileName = tool.StartCommand[0],
                    WorkingDirectory = workingDirectory,
                    UseShellExecute = false,
                    CreateNoWindow = true,
                };
                foreach (var argument in tool.StartCommand.Skip(1))
                {
                    startInfo.ArgumentList.Add(argument);
                }

                var process = Process.Start(startInfo);
                if (process is null)
                {
                    Log($"{tool.Id}: could not start");
                    continue;
                }
                Owned.Add(process);
                Log($"{tool.Id}: started pid={process.Id}");

                var deadline = DateTime.UtcNow.AddMilliseconds(tool.HealthTimeoutMs);
                while (DateTime.UtcNow < deadline)
                {
                    if (process.HasExited)
                    {
                        Log($"{tool.Id}: exited early code={process.ExitCode}");
                        break;
                    }
                    var up = false;
                    foreach (var url in tool.HealthUrls)
                    {
                        if (await IsHealthyAsync(url, 1500)) { up = true; break; }
                    }
                    if (up) break;
                    await Task.Delay(500);
                }
            }
            catch (Exception error)
            {
                Log($"{tool.Id}: start failed {error.Message}");
            }
        }
    }

    private static void StopOwned()
    {
        foreach (var process in Owned.ToList())
        {
            try
            {
                if (!process.HasExited)
                {
                    using var killer = Process.Start(new ProcessStartInfo
                    {
                        FileName = "taskkill",
                        Arguments = $"/PID {process.Id} /T /F",
                        UseShellExecute = false,
                        CreateNoWindow = true,
                    });
                    killer?.WaitForExit(5000);
                }
            }
            catch (Exception error)
            {
                Log($"stop failed: {error.Message}");
            }
            finally
            {
                Owned.Remove(process);
            }
        }
    }

    private static async Task<bool> IsHealthyAsync(string url, int timeoutMs)
    {
        try
        {
            using var client = new HttpClient { Timeout = TimeSpan.FromMilliseconds(timeoutMs) };
            using var response = await client.GetAsync(url);
            return response.IsSuccessStatusCode;
        }
        catch
        {
            return false;
        }
    }

    // ---------------------------------------------------------------- desktop

    private static async Task<string> EnsureDesktopAsync(string repo)
    {
        var project = Path.Combine(repo, "apps", "desktop-wpf", "Fufuu.Wpf.csproj");
        var candidates = new[]
        {
            Path.Combine(repo, "apps", "desktop-wpf", "bin", "Debug", "net10.0-windows", "Fufuu.Wpf.exe"),
            Path.Combine(repo, "apps", "desktop-wpf", "bin", "Release", "net10.0-windows", "Fufuu.Wpf.exe"),
        };
        foreach (var candidate in candidates)
        {
            if (File.Exists(candidate)) return candidate;
        }

        Log("desktop exe missing; building");
        var dotnet = ResolveDotnet();
        if (dotnet is null)
        {
            WinForms.MessageBox.Show(
                "The .NET 10 SDK was not found, so the desktop app cannot be built. Install it, then run Lumi again.",
                "Lumi",
                WinForms.MessageBoxButtons.OK,
                WinForms.MessageBoxIcon.Warning);
            return string.Empty;
        }

        var exitCode = await Task.Run(() =>
        {
            using var process = Process.Start(new ProcessStartInfo
            {
                FileName = dotnet,
                Arguments = $"build \"{project}\" -c Debug",
                WorkingDirectory = repo,
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
            });
            if (process is null) return 1;
            process.StandardOutput.ReadToEnd();
            process.StandardError.ReadToEnd();
            process.WaitForExit();
            return process.ExitCode;
        });

        Log($"dotnet build exit={exitCode}");
        foreach (var candidate in candidates)
        {
            if (File.Exists(candidate)) return candidate;
        }
        return string.Empty;
    }

    private static string? ResolveDotnet()
    {
        var candidates = new[]
        {
            "dotnet.exe",
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".dotnet", "dotnet.exe"),
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Microsoft", "dotnet", "dotnet.exe"),
        };
        foreach (var candidate in candidates)
        {
            if (candidate == "dotnet.exe")
            {
                try
                {
                    using var probe = Process.Start(new ProcessStartInfo
                    {
                        FileName = "dotnet",
                        Arguments = "--list-sdks",
                        UseShellExecute = false,
                        CreateNoWindow = true,
                        RedirectStandardOutput = true,
                    });
                    if (probe is null) continue;
                    var output = probe.StandardOutput.ReadToEnd();
                    probe.WaitForExit();
                    if (probe.ExitCode == 0 && output.Contains("10.")) return "dotnet";
                }
                catch
                {
                    // not on PATH
                }
                continue;
            }
            if (File.Exists(candidate)) return candidate;
        }
        return null;
    }

    private static void StartDesktop(string path)
    {
        if (string.IsNullOrEmpty(path)) return;
        try
        {
            Process.Start(new ProcessStartInfo
            {
                FileName = path,
                WorkingDirectory = Path.GetDirectoryName(path)!,
                UseShellExecute = true,
            });
            Log("desktop started");
        }
        catch (Exception error)
        {
            Log($"desktop start failed: {error.Message}");
        }
    }

    // ---------------------------------------------------------------- tray

    private static void RunTray(string repo, IReadOnlyList<ToolSpec> manifest, string desktop)
    {
        using var icon = new WinForms.NotifyIcon
        {
            Icon = System.Drawing.SystemIcons.Application,
            Text = "Lumi",
            Visible = true,
        };

        var menu = new WinForms.ContextMenuStrip();
        menu.Items.Add("Open Lumi", null, (_, _) => StartDesktop(desktop));
        menu.Items.Add("Status", null, async (_, _) =>
        {
            var lines = new List<string>();
            foreach (var tool in manifest)
            {
                var up = false;
                foreach (var url in tool.HealthUrls)
                {
                    if (await IsHealthyAsync(url, 1500)) { up = true; break; }
                }
                lines.Add($"{tool.Id}: {(up ? "healthy" : "stopped")}");
            }
            WinForms.MessageBox.Show(string.Join(Environment.NewLine, lines), "Lumi status");
        });
        menu.Items.Add("Stop services", null, (_, _) => StopOwned());
        menu.Items.Add("Exit", null, (_, _) => WinForms.Application.ExitThread());

        icon.ContextMenuStrip = menu;
        icon.DoubleClick += (_, _) => StartDesktop(desktop);

        WinForms.Application.Run();
        StopOwned();
        icon.Visible = false;
    }

    // ---------------------------------------------------------------- logging

    private static void Log(string message)
    {
        try
        {
            Directory.CreateDirectory(StateDirectory);
            Directory.CreateDirectory(Path.GetDirectoryName(LogFile)!);
            File.AppendAllText(
                LogFile,
                $"{DateTimeOffset.Now:yyyy-MM-dd HH:mm:ss} {message}{Environment.NewLine}");
        }
        catch
        {
            // logging must never take the launcher down
        }
    }

    private sealed class ProgressForm : WinForms.Form
    {
        public ProgressForm()
        {
            Text = "Setting up Lumi";
            Width = 420;
            Height = 140;
            StartPosition = WinForms.FormStartPosition.CenterScreen;
            FormBorderStyle = WinForms.FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            MinimizeBox = false;
            ControlBox = false;

            var label = new WinForms.Label
            {
                Text = "Setting up local services. This can take a few minutes on first run.",
                Left = 16,
                Top = 18,
                Width = 380,
                Height = 40,
            };
            var bar = new WinForms.ProgressBar
            {
                Left = 16,
                Top = 70,
                Width = 380,
                Height = 20,
                Style = WinForms.ProgressBarStyle.Marquee,
                MarqueeAnimationSpeed = 40,
            };
            Controls.Add(label);
            Controls.Add(bar);
        }
    }
}
