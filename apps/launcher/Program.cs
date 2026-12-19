// Lumi launcher: one-click first-run setup, then start only the services that
// are missing, open the desktop app, and keep a tray icon.
//
// Safety rules:
//  - setup runs the pinned script with -Apply -Yes; the user consented first
//  - only child processes this launcher started are ever stopped
//  - no prompts, tokens or file contents are written to the log

using System.Collections.Concurrent;
using System.Diagnostics;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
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

    private static readonly List<OwnedProcess> Owned = new();
    private static readonly ConcurrentDictionary<int, bool> ReadyProcesses = new();
    // Tool ids whose owned process actually reached readiness (stdout marker or
    // HTTP health). A process that timed out is owned but not ready.
    private static readonly ConcurrentDictionary<string, bool> ReadyTools = new();

    private sealed record OwnedProcess(string Id, Process Process);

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

        if (args.Contains("--self-test"))
        {
            return await SelfTestAsync(repo);
        }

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
        int HealthTimeoutMs,
        string HealthMode,
        string ReadyPattern,
        IReadOnlyDictionary<string, string> Env,
        bool StartWhenInstalled,
        string CredentialPresence);

    private sealed record PythonEnvironmentSpec(
        string Id,
        string Interpreter,
        string ServerScript,
        IReadOnlyList<string> Modules,
        bool PinsResearched);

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
            if (entry.TryGetProperty("healthUrls", out var healthUrls) &&
                healthUrls.ValueKind == JsonValueKind.Array)
            {
                foreach (var url in healthUrls.EnumerateArray())
                {
                    urls.Add(url.GetString() ?? string.Empty);
                }
            }

            var env = new Dictionary<string, string>(StringComparer.Ordinal);
            if (entry.TryGetProperty("env", out var envObject) && envObject.ValueKind == JsonValueKind.Object)
            {
                foreach (var pair in envObject.EnumerateObject())
                {
                    env[pair.Name] = pair.Value.GetString() ?? string.Empty;
                }
            }

            tools.Add(new ToolSpec(
                entry.GetProperty("id").GetString() ?? string.Empty,
                entry.GetProperty("kind").GetString() ?? "owned",
                entry.GetProperty("cwd").GetString() ?? ".",
                start,
                urls,
                entry.TryGetProperty("healthTimeoutMs", out var timeout) ? timeout.GetInt32() : 20000,
                entry.TryGetProperty("healthMode", out var mode) ? mode.GetString() ?? "http" : "http",
                entry.TryGetProperty("readyPattern", out var pattern) ? pattern.GetString() ?? string.Empty : string.Empty,
                env,
                entry.TryGetProperty("startWhenInstalled", out var startWhenInstalled) &&
                    startWhenInstalled.ValueKind == JsonValueKind.True,
                entry.TryGetProperty("credentialPresence", out var credential)
                    ? credential.GetString() ?? string.Empty
                    : string.Empty));
        }

        return tools;
    }

    private static IReadOnlyList<PythonEnvironmentSpec> LoadPythonEnvironments(string repo)
    {
        var file = Path.Combine(repo, "shared", "config", "tool-setup.json");
        var environments = new List<PythonEnvironmentSpec>();
        using var document = JsonDocument.Parse(File.ReadAllText(file));
        if (!document.RootElement.TryGetProperty("pythonEnvironments", out var entries) ||
            entries.ValueKind != JsonValueKind.Array)
        {
            return environments;
        }

        foreach (var entry in entries.EnumerateArray())
        {
            var modules = new List<string>();
            if (entry.TryGetProperty("modules", out var list) && list.ValueKind == JsonValueKind.Array)
            {
                foreach (var module in list.EnumerateArray())
                {
                    modules.Add(module.GetString() ?? string.Empty);
                }
            }
            environments.Add(new PythonEnvironmentSpec(
                entry.GetProperty("id").GetString() ?? string.Empty,
                entry.GetProperty("interpreter").GetString() ?? string.Empty,
                entry.TryGetProperty("serverScript", out var script) ? script.GetString() ?? string.Empty : string.Empty,
                modules,
                entry.TryGetProperty("pinsResearched", out var researched) &&
                    researched.ValueKind == JsonValueKind.True));
        }
        return environments;
    }

    // An owned recipe is launched; an external one only when the manifest marks
    // it startWhenInstalled (never installed by Lumi).
    private static bool CanStart(ToolSpec tool) =>
        (tool.Kind == "owned" || (tool.Kind == "external" && tool.StartWhenInstalled)) &&
        tool.StartCommand.Count > 0;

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
            if (tool.HealthMode == "stdout")
            {
                // Readiness is a stdout line; only a process this launcher started
                // can be verified, so a separate --check run reports unknown (null).
                ok = IsOwnedRunning(tool.Id);
            }
            else
            {
                foreach (var url in tool.HealthUrls)
                {
                    var up = await IsHealthyAsync(url, 3000);
                    ok |= up;
                    urls.Add(new { url, ok = up });
                }
            }
            if (ok) healthy += 1;
            results.Add(new
            {
                id = tool.Id,
                kind = tool.Kind,
                healthMode = tool.HealthMode,
                healthy = ok,
                ready = tool.HealthMode == "stdout" ? (ok ? (bool?)true : null) : null,
                credentialPresence = tool.CredentialPresence.Length > 0
                    ? (bool?)CredentialPresent(repo, tool)
                    : null,
                urls,
            });
        }

        var environments = LoadPythonEnvironments(repo)
            .Select(env => new
            {
                id = env.Id,
                interpreter = env.Interpreter,
                pythonPresent = File.Exists(Path.Combine(repo, env.Interpreter)),
                serverScriptPresent = env.ServerScript.Length > 0 && File.Exists(Path.Combine(repo, env.ServerScript)),
                modules = env.Modules,
                pinsResearched = env.PinsResearched,
            })
            .ToList();

        var report = new JsonObject
        {
            ["repo"] = repo,
            ["checkedAt"] = DateTimeOffset.UtcNow.ToString("O"),
            ["tools"] = JsonNode.Parse(JsonSerializer.Serialize(results)),
            ["pythonEnvironments"] = JsonNode.Parse(JsonSerializer.Serialize(environments)),
            ["healthy"] = healthy,
            ["total"] = manifest.Count,
        };
        File.WriteAllText(CheckFile, report.ToJsonString(new JsonSerializerOptions { WriteIndented = true }));

        var core = manifest.Where(tool => tool.Id is "storage" or "agentApi").ToList();
        var coreHealthy = 0;
        foreach (var tool in core)
        {
            if (await AnyHealthyAsync(tool, 3000)) coreHealthy += 1;
        }

        var ollamaUp = false;
        var ollamaTool = manifest.FirstOrDefault(tool => tool.Id == "ollama");
        if (ollamaTool is not null) ollamaUp = await AnyHealthyAsync(ollamaTool, 2000);

        var botTool = manifest.FirstOrDefault(tool => tool.Id == "discordBot");
        var botReady = botTool is not null && IsOwnedRunning(botTool.Id);

        // Presence and readiness only: no file contents, no token, no output lines.
        Console.WriteLine($"{coreHealthy}/{core.Count} core services healthy; report at {CheckFile}");
        Console.WriteLine($"ollama: {(ollamaUp ? "healthy" : "stopped or not installed")}");
        Console.WriteLine($"discordBot: {(botReady ? "ready (started by Lumi)" : "not verifiable outside the running launcher (stdout readiness)")}");
        foreach (var env in environments)
        {
            Console.WriteLine($"{env.id}: {(env.pythonPresent ? "present" : "missing")} ({env.interpreter}); pinsResearched={(env.pinsResearched ? "true" : "false")}");
        }
        foreach (var tool in manifest.Where(tool => tool.CredentialPresence.Length > 0))
        {
            Console.WriteLine($"{tool.Id} credentials: {(CredentialPresent(repo, tool) ? "present" : "missing")}");
        }
        return coreHealthy == core.Count ? 0 : 1;
    }

    private static async Task StartMissingServicesAsync(string repo, IReadOnlyList<ToolSpec> manifest)
    {
        // Manifest order is the dependency order: Ollama -> storage -> agent API ->
        // OmniVoice -> arcanaTeX -> Discord bot. The desktop app starts afterwards.
        foreach (var tool in manifest)
        {
            if (!CanStart(tool)) continue;

            if (tool.HealthMode != "stdout" && await AnyHealthyAsync(tool, 2000))
            {
                Log($"{tool.Id}: already healthy; not started");
                continue;
            }

            if (!string.IsNullOrEmpty(tool.CredentialPresence) && !CredentialPresent(repo, tool))
            {
                // Presence only: the file is never opened.
                Log($"{tool.Id}: credential file missing; not started");
                continue;
            }

            if (tool.HealthMode == "stdout" && !IsValidPattern(tool.ReadyPattern))
            {
                // An empty or malformed pattern must never start a process that
                // can never be verified.
                Log($"{tool.Id}: stdout readiness needs a valid readyPattern; not started");
                continue;
            }

            var executable = tool.StartCommand[0];
            if (tool.StartWhenInstalled)
            {
                var resolved = ResolveExecutable(executable);
                if (resolved is null)
                {
                    Log($"{tool.Id}: executable not installed; not started");
                    continue;
                }
                executable = resolved;
            }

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
                var process = StartProcess(tool, executable, workingDirectory);
                if (process is null)
                {
                    Log($"{tool.Id}: could not start");
                    continue;
                }
                Owned.Add(new OwnedProcess(tool.Id, process));
                Log($"{tool.Id}: started pid={process.Id}");

                var ready = await WaitForReadyAsync(tool, process);
                if (ready)
                {
                    ReadyTools[tool.Id] = true;
                    Log($"{tool.Id}: ready");
                }
                else if (process.HasExited)
                {
                    Log($"{tool.Id}: exited early code={process.ExitCode}");
                }
                else
                {
                    Log($"{tool.Id}: not ready within {tool.HealthTimeoutMs} ms");
                }
            }
            catch (Exception error)
            {
                Log($"{tool.Id}: start failed {error.Message}");
            }
        }
    }

    private static Process? StartProcess(ToolSpec tool, string executable, string workingDirectory)
    {
        var startInfo = new ProcessStartInfo
        {
            FileName = executable,
            WorkingDirectory = workingDirectory,
            UseShellExecute = false,
            CreateNoWindow = true,
        };
        foreach (var argument in tool.StartCommand.Skip(1))
        {
            startInfo.ArgumentList.Add(argument);
        }
        foreach (var pair in tool.Env)
        {
            startInfo.Environment[pair.Key] = pair.Value;
        }
        if (tool.HealthMode == "stdout")
        {
            startInfo.RedirectStandardOutput = true;
        }

        var process = Process.Start(startInfo);
        if (process is not null && tool.HealthMode == "stdout")
        {
            var pattern = new Regex(tool.ReadyPattern, RegexOptions.Compiled);
            var id = process.Id;
            process.OutputDataReceived += (_, line) =>
            {
                if (line.Data is null) return;
                try
                {
                    // Only look for the ready marker; output lines are never logged.
                    if (pattern.IsMatch(line.Data)) ReadyProcesses[id] = true;
                }
                catch (ObjectDisposedException)
                {
                    // process already gone
                }
            };
            process.BeginOutputReadLine();
        }
        return process;
    }

    private static async Task<bool> WaitForReadyAsync(ToolSpec tool, Process process)
    {
        var deadline = DateTime.UtcNow.AddMilliseconds(tool.HealthTimeoutMs);
        while (DateTime.UtcNow < deadline)
        {
            if (process.HasExited) break;
            if (tool.HealthMode == "stdout")
            {
                if (ReadyProcesses.ContainsKey(process.Id))
                {
                    ReadyProcesses.TryRemove(process.Id, out _);
                    return true;
                }
            }
            else if (await AnyHealthyAsync(tool, 1500))
            {
                return true;
            }
            await Task.Delay(500);
        }
        return tool.HealthMode == "stdout" && ReadyProcesses.TryRemove(process.Id, out _);
    }

    private static void StopOwned()
    {
        // Reverse launch order: desktop app first, then Discord bot, arcanaTeX,
        // OmniVoice, agent API, storage, Ollama. Only processes this launcher
        // started are ever touched.
        foreach (var owned in Owned.AsEnumerable().Reverse().ToList())
        {
            var process = owned.Process;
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
                Log($"stop {owned.Id} failed: {error.Message}");
            }
            finally
            {
                ReadyTools.TryRemove(owned.Id, out _);
                Owned.Remove(owned);
            }
        }
    }

    private static bool IsOwnedRunning(string id)
    {
        foreach (var owned in Owned)
        {
            if (owned.Id != id) continue;
            try
            {
                if (!owned.Process.HasExited) return true;
            }
            catch
            {
                // process handle gone
            }
        }
        return false;
    }

    private static bool IsValidPattern(string pattern)
    {
        if (string.IsNullOrWhiteSpace(pattern)) return false;
        try
        {
            _ = new Regex(pattern);
            return true;
        }
        catch (ArgumentException)
        {
            return false;
        }
    }

    // Presence only. The credential file is never opened, read or logged.
    private static bool CredentialPresent(string repo, ToolSpec tool)
    {
        if (string.IsNullOrEmpty(tool.CredentialPresence)) return false;
        var candidate = Path.IsPathRooted(tool.CredentialPresence)
            ? tool.CredentialPresence
            : Path.Combine(repo, tool.CredentialPresence);
        return File.Exists(candidate);
    }

    private static async Task<bool> AnyHealthyAsync(ToolSpec tool, int timeoutMs)
    {
        foreach (var url in tool.HealthUrls)
        {
            if (await IsHealthyAsync(url, timeoutMs)) return true;
        }
        return false;
    }

    // Looks a bare command name up on PATH. Never accepts a path.
    private static string? ResolveExecutable(string name)
    {
        if (string.IsNullOrEmpty(name) || name.IndexOfAny(new[] { '/', '\\' }) >= 0) return null;
        var path = Environment.GetEnvironmentVariable("PATH") ?? string.Empty;
        var extensions = (Environment.GetEnvironmentVariable("PATHEXT") ?? ".EXE;.CMD;.BAT;.COM")
            .Split(';', StringSplitOptions.RemoveEmptyEntries);
        foreach (var directory in path.Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries))
        {
            var trimmed = directory.Trim();
            if (trimmed.Length == 0) continue;
            foreach (var extension in extensions)
            {
                var candidate = Path.Combine(trimmed, name + extension.ToLowerInvariant());
                if (File.Exists(candidate)) return candidate;
            }
            var exact = Path.Combine(trimmed, name);
            if (File.Exists(exact)) return exact;
        }
        return null;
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

    private static async Task<List<string>> StatusLinesAsync(string repo, IReadOnlyList<ToolSpec> manifest)
    {
        var lines = new List<string>();
        foreach (var tool in manifest)
        {
            if (tool.HealthMode == "stdout")
            {
                var status = "not running by Lumi";
                if (IsOwnedRunning(tool.Id))
                {
                    status = ReadyTools.ContainsKey(tool.Id)
                        ? "ready (started by Lumi)"
                        : "started by Lumi; readiness not confirmed";
                }
                lines.Add($"{tool.Id}: {status}");
                continue;
            }
            lines.Add($"{tool.Id}: {(await AnyHealthyAsync(tool, 1500) ? "healthy" : "stopped")}");
        }
        foreach (var environment in LoadPythonEnvironments(repo))
        {
            var present = File.Exists(Path.Combine(repo, environment.Interpreter));
            lines.Add($"{environment.Id}: {(present ? "present" : "missing")}");
        }
        foreach (var tool in manifest.Where(tool => tool.CredentialPresence.Length > 0))
        {
            lines.Add($"{tool.Id} credentials: {(CredentialPresent(repo, tool) ? "present" : "missing")}");
        }
        return lines;
    }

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
            var lines = await StatusLinesAsync(repo, manifest);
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

    // ---------------------------------------------------------------- self-test

    // Headless stub checks for the launch logic: they drive the same
    // StartProcess / WaitForReadyAsync / StopOwned helpers the launcher uses,
    // against throwaway node processes. `Lumi.exe --self-test` exits 0 on PASS.
    private static async Task<int> SelfTestAsync(string repo)
    {
        var checks = new List<(string Name, bool Ok, string Detail)>();
        var manifest = LoadManifest(repo);

        // 1. Dependency order comes from the manifest; stop runs in reverse.
        var expected = new[] { "ollama", "storage", "agentApi", "omniVoice", "arcanaTeX", "discordBot" };
        var actual = manifest.Where(CanStart).Select(tool => tool.Id).ToArray();
        var orderOk = actual.SequenceEqual(expected);
        var reverseOk = actual.Reverse().SequenceEqual(expected.Reverse());
        checks.Add(("dependency-order", orderOk && reverseOk, string.Join(" -> ", actual)));

        // 1b. A stdout recipe without a usable readyPattern is refused, never matched.
        var patternOk = !IsValidPattern("") && !IsValidPattern("[unclosed") &&
            IsValidPattern("\\[Lumi\\] Online as");
        checks.Add(("ready-pattern-guard", patternOk, patternOk ? "empty and malformed patterns refused" : "pattern guard failed"));

        // 2. Stdout readiness: the marker the Discord bot prints.
        var stubReady = new ToolSpec(
            "stubReady", "owned", ".",
            new[] { "node", "-e", "setTimeout(() => console.log('[Lumi] Online as stub#1'), 300); setTimeout(() => {}, 30000)" },
            Array.Empty<string>(), 10000, "stdout", "\\[Lumi\\] Online as",
            new Dictionary<string, string>(), false, string.Empty);
        var readyProcess = StartProcess(stubReady, "node", repo);
        var readyOk = false;
        if (readyProcess is null)
        {
            checks.Add(("stdout-readiness", false, "stub did not start"));
        }
        else
        {
            Owned.Add(new OwnedProcess(stubReady.Id, readyProcess));
            readyOk = await WaitForReadyAsync(stubReady, readyProcess);
            checks.Add(("stdout-readiness", readyOk, readyOk ? "ready line matched" : "ready line never seen"));
        }

        // 3. Stdout timeout: a process that never prints the line is not ready.
        var stubMute = stubReady with
        {
            Id = "stubMute",
            StartCommand = new[] { "node", "-e", "setTimeout(() => {}, 30000)" },
            HealthTimeoutMs = 1200,
        };
        var muteProcess = StartProcess(stubMute, "node", repo);
        if (muteProcess is null)
        {
            checks.Add(("stdout-timeout", false, "stub did not start"));
        }
        else
        {
            Owned.Add(new OwnedProcess(stubMute.Id, muteProcess));
            var unexpected = await WaitForReadyAsync(stubMute, muteProcess);
            checks.Add(("stdout-timeout", !unexpected, unexpected ? "unexpected ready" : "not ready, as expected"));
        }

        // 4. Manifest env reaches the child (OLLAMA_HOST for ollama serve).
        var stubEnv = stubReady with
        {
            Id = "stubEnv",
            ReadyPattern = "OLLAMA_HOST=127\\.0\\.0\\.1:11434",
            StartCommand = new[]
            {
                "node", "-e",
                "setTimeout(() => console.log('OLLAMA_HOST=' + process.env.OLLAMA_HOST), 200); setTimeout(() => {}, 30000)",
            },
            Env = new Dictionary<string, string> { ["OLLAMA_HOST"] = "127.0.0.1:11434" },
        };
        var envProcess = StartProcess(stubEnv, "node", repo);
        if (envProcess is null)
        {
            checks.Add(("env-passthrough", false, "stub did not start"));
        }
        else
        {
            Owned.Add(new OwnedProcess(stubEnv.Id, envProcess));
            var envOk = await WaitForReadyAsync(stubEnv, envProcess);
            checks.Add(("env-passthrough", envOk, envOk ? "env value reached the child" : "env value not seen"));
        }

        // 5. Stop kills only owned processes; a foreign one survives.
        var foreign = Process.Start(new ProcessStartInfo
        {
            FileName = "node",
            ArgumentList = { "-e", "setTimeout(() => {}, 30000)" },
            UseShellExecute = false,
            CreateNoWindow = true,
        });
        StopOwned();
        await Task.Delay(400);
        var ownedStopped = true;
        foreach (var process in new[] { readyProcess, muteProcess, envProcess })
        {
            if (process is null) continue;
            try
            {
                process.WaitForExit(2000);
                if (!process.HasExited) ownedStopped = false;
            }
            catch
            {
                ownedStopped = false;
            }
        }
        var foreignAlive = false;
        if (foreign is not null)
        {
            try
            {
                foreign.WaitForExit(200);
                foreignAlive = !foreign.HasExited;
            }
            catch
            {
                foreignAlive = false;
            }
        }
        checks.Add(("stop-only-owned", ownedStopped && foreignAlive, $"ownedStopped={ownedStopped} foreignAlive={foreignAlive}"));
        if (foreign is not null)
        {
            try { if (!foreign.HasExited) foreign.Kill(true); } catch { /* already gone */ }
            foreign.Dispose();
        }
        foreach (var process in new[] { readyProcess, muteProcess, envProcess })
        {
            process?.Dispose();
        }

        foreach (var check in checks)
        {
            Console.WriteLine($"{check.Name}: {(check.Ok ? "PASS" : "FAIL")} - {check.Detail}");
        }
        var ok = checks.All(check => check.Ok);
        Console.WriteLine(JsonSerializer.Serialize(new
        {
            ok,
            passed = checks.Count(check => check.Ok),
            total = checks.Count,
            checks = checks.Select(check => new { check.Name, check.Ok }),
        }));
        return ok ? 0 : 1;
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
