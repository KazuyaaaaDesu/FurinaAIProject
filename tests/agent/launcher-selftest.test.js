import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const LAUNCHER = path.join(
  ROOT,
  "apps",
  "launcher",
  "bin",
  "Debug",
  "net10.0-windows",
  "Lumi.exe",
);
const CHECK_REPORT = path.join(
  process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local"),
  "Lumi",
  "check.json",
);
const SKIP = process.platform !== "win32" || !existsSync(LAUNCHER);

function launcherEnv() {
  const env = { ...process.env };
  const localDotnet = path.join(os.homedir(), ".dotnet");
  if (!env.DOTNET_ROOT && existsSync(path.join(localDotnet, "shared"))) {
    env.DOTNET_ROOT = localDotnet;
  }
  return env;
}

function runLauncher(argument) {
  return spawnSync(LAUNCHER, [argument], {
    cwd: ROOT,
    env: launcherEnv(),
    encoding: "utf8",
    timeout: 60000,
  });
}

test("launcher --self-test passes its stub checks", { skip: SKIP }, () => {
  const result = runLauncher("--self-test");
  const lines = (result.stdout ?? "").trim().split(/\r?\n/);
  const summary = JSON.parse(lines.at(-1) ?? "null");
  assert.ok(summary, `no JSON summary; status=${result.status} stderr=${result.stderr}`);
  assert.equal(result.status, 0, result.stdout);
  assert.equal(summary.ok, true);
  for (const name of [
    "dependency-order",
    "ready-pattern-guard",
    "stdout-readiness",
    "stdout-timeout",
    "env-passthrough",
    "stop-only-owned",
  ]) {
    assert.ok(
      summary.checks.some((check) => check.Name === name && check.Ok),
      `missing PASS for ${name}`,
    );
  }
});

test("launcher --check reports the Discord bot, Ollama and both Python environments", { skip: SKIP }, () => {
  const result = runLauncher("--check");
  assert.ok(result.status === 0 || result.status === 1, `unexpected status ${result.status}`);
  const report = JSON.parse(readFileSync(CHECK_REPORT, "utf8"));

  const ids = report.tools.map((tool) => tool.id);
  assert.deepEqual(ids, [
    "ollama", "storage", "agentApi", "omniVoice", "arcanaTeX", "discordBot",
  ]);

  const bot = report.tools.find((tool) => tool.id === "discordBot");
  assert.equal(bot.healthMode, "stdout");
  assert.equal(typeof bot.credentialPresence, "boolean");

  const ollama = report.tools.find((tool) => tool.id === "ollama");
  assert.equal(ollama.healthMode, "http");
  assert.equal(ollama.urls.length, 1);

  assert.deepEqual(
    report.pythonEnvironments.map((entry) => entry.id),
    ["omniVoiceVenv", "discordVenv"],
  );
  for (const entry of report.pythonEnvironments) {
    assert.equal(typeof entry.pythonPresent, "boolean");
    assert.equal(entry.pinsResearched, false);
    assert.ok(entry.modules.length > 0);
  }
});
