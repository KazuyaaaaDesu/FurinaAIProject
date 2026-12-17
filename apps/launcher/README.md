# Lumi launcher

`Lumi.exe` is the one-click entry point: it sets up Lumi on first run, starts
only the services that are missing, then opens the desktop app and stays in the
tray.

## What it starts, in order

The order is the order of `tools` in `shared/config/tool-setup.json`; stop runs
in reverse.

1. Ollama (`11434`, `/api/tags`) — an external tool. It is started with
   `ollama serve` and `OLLAMA_HOST=127.0.0.1:11434` only when `ollama` is already
   installed; it is never installed by the launcher.
2. Storage (`4317`, `/api/health`).
3. Agent API (`4319`, `/health`).
4. OmniVoice (`8765`, `/health`) — needs its virtual environment and CUDA.
5. arcanaTeX (`3001/api/health`, `3000`).
6. Discord bot — owned recipe, started with
   `node apps/discord-bot/src/bot.js`. There is no HTTP health check: readiness
   is the stdout line `[Lumi] Online as …`. The bot is skipped unless
   `discord-bot/.env` exists; the launcher checks presence only and never reads
   it.
7. The WPF desktop app, last.

Only processes this launcher started are stopped, in reverse order.

## Readiness (`healthMode`)

- `http` (default): `healthUrls` are polled until one answers.
- `stdout`: no URLs; `readyPattern` (one regex) is matched against each line of
  the child's stdout. The child's output is never logged.

## Before you double-click

The launcher and the desktop app are .NET 10 applications. If the .NET 10
**Desktop Runtime** is not installed system-wide, Windows shows an
"install .NET" dialog and the launcher will not start. That dialog is Windows,
not Lumi, and nothing is installed unless you accept it.

Install it once:

    winget install Microsoft.DotNet.DesktopRuntime.10

If you keep the SDK in a custom folder instead, point the apphost at it:

    set DOTNET_ROOT=%USERPROFILE%\.dotnet

## What the first run does

- Shows a consent screen listing every service it may install or start.
- Runs `scripts/setup-lumi.ps1 -Apply` with pinned, pre-declared steps.
- Writes a setup receipt with versions and check results — no secrets.
- Records completion in `%LOCALAPPDATA%\Lumi\setup-state.json`.

## What it never does

- No silent installs and no provider keys or account configuration.
- Stops only processes it started itself; anything you started stays yours.
- Writes logs to `%LOCALAPPDATA%\Lumi\logs\launcher.log` with no prompts or
  tokens.

## Detected and reported, not installed

- Ollama and the `llama3.1:latest` / `qwen2.5vl:3b` models
- The CUDA driver OmniVoice needs
- The OmniVoice and Discord Python virtual environments — their required
  modules are listed under `pythonEnvironments` in the manifest. No Python
  package is installed until exact versions, their source and their licence are
  recorded there (`pinsResearched: true` with `pins`, `pinSource`, `pinLicence`).

## Checking and testing

`Lumi.exe --check` writes `%LOCALAPPDATA%\Lumi\check.json` and prints a summary
covering every recipe (including the Discord bot and Ollama) plus both Python
environments and credential presence (present/missing only).

`Lumi.exe --self-test` runs the stub checks for manifest order, stdout
readiness, env passthrough and stop-only-owned without touching real services;
it exits 0 on PASS. `npm test` runs it too when the launcher has been built.

