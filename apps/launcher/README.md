# Lumi launcher

`Lumi.exe` is the one-click entry point: it sets up Lumi on first run, starts
only the services that are missing, then opens the desktop app and stays in the
tray.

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
- The OmniVoice and Discord Python virtual environments
