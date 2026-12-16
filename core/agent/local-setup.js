// local.setup: status/doctor (read-only) and prepare/start/stop (confirmed).
//
// The manifest is repo configuration, not model input: commands are pinned
// there, validated here, and never assembled from a request. The tool can only
// name a tool id and an action.

import { access, readFile } from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { AgentError } from "./policies.js";

const MAX_TOOLS = 20;
const MAX_TOKENS = 12;
const MAX_TOKEN_LENGTH = 256;
const MAX_URLS = 4;
const MAX_LABEL = 64;
const INSTALL_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_CAPTURE_BYTES = 2048;

const TOOL_ID_PATTERN = /^[A-Za-z][A-Za-z0-9]{0,31}$/;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isLoopbackUrl(value) {
  try {
    const url = new URL(value);
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      !url.username &&
      !url.password &&
      LOOPBACK_HOSTS.has(url.hostname)
    );
  } catch {
    return false;
  }
}

function invalid(message) {
  return new AgentError(500, "SETUP_MANIFEST_INVALID", message);
}

function validateCommand(command) {
  if (!Array.isArray(command) || command.length === 0) {
    return false;
  }
  if (command.length > MAX_TOKENS) return false;
  return command.every((token) =>
    typeof token === "string" &&
    token.length > 0 &&
    token.length <= MAX_TOKEN_LENGTH &&
    !/[\u0000-\u001f]/.test(token),
  );
}

/** Strict manifest validation. Throws a 500 AgentError, never a partial load. */
export function validateSetupManifest(raw, { allowedToolIds } = {}) {
  if (!isRecord(raw) || raw.version !== 1 || !Array.isArray(raw.tools)) {
    throw invalid("Manifest must be { version: 1, tools: [] }.");
  }
  if (raw.tools.length === 0 || raw.tools.length > MAX_TOOLS) {
    throw invalid(`Manifest must list 1-${MAX_TOOLS} tools.`);
  }

  const allowlist = Array.isArray(allowedToolIds) && allowedToolIds.length > 0
    ? new Set(allowedToolIds)
    : null;
  const seen = new Set();

  const tools = raw.tools.map((tool) => {
    if (!isRecord(tool)) throw invalid("Each tool entry must be an object.");
    if (typeof tool.id !== "string" || !TOOL_ID_PATTERN.test(tool.id)) {
      throw invalid("Tool id must match ^[A-Za-z][A-Za-z0-9]{0,31}$.");
    }
    if (seen.has(tool.id)) throw invalid(`Duplicate tool id "${tool.id}".`);
    seen.add(tool.id);
    if (allowlist && !allowlist.has(tool.id)) {
      throw invalid(`Tool "${tool.id}" is not in allowedSetupToolIds.`);
    }

    if (tool.kind !== "owned" && tool.kind !== "external") {
      throw invalid(`Tool "${tool.id}" must be kind "owned" or "external".`);
    }
    for (const key of ["version", "licence"]) {
      if (typeof tool[key] !== "string" || tool[key].length > MAX_LABEL) {
        throw invalid(`Tool "${tool.id}" has an invalid ${key}.`);
      }
    }

    for (const key of ["root", "cwd"]) {
      if (
        typeof tool[key] !== "string" ||
        tool[key].length > MAX_TOKEN_LENGTH ||
        /[*?\u0000-\u001f]/.test(tool[key])
      ) {
        throw invalid(`Tool "${tool.id}" has an invalid ${key}.`);
      }
    }

    const install = Array.isArray(tool.installCommand) ? tool.installCommand : [];
    if (install.length > 0 && !validateCommand(install)) {
      throw invalid(`Tool "${tool.id}" has an invalid installCommand.`);
    }

    const starts = Array.isArray(tool.startCommands) ? tool.startCommands : [];
    if (starts.length > 4 || !starts.every(validateCommand)) {
      throw invalid(`Tool "${tool.id}" has invalid startCommands.`);
    }

    if (tool.kind === "external" && (install.length > 0 || starts.length > 0)) {
      throw invalid(`External tool "${tool.id}" must not carry commands.`);
    }

    const urls = Array.isArray(tool.healthUrls) ? tool.healthUrls : [];
    if (urls.length === 0 || urls.length > MAX_URLS || !urls.every((url) => typeof url === "string" && isLoopbackUrl(url))) {
      throw invalid(`Tool "${tool.id}" health URLs must be 1-${MAX_URLS} loopback http(s) URLs.`);
    }

    const timeout = tool.healthTimeoutMs;
    if (!Number.isInteger(timeout) || timeout < 1000 || timeout > 600000) {
      throw invalid(`Tool "${tool.id}" healthTimeoutMs must be 1000-600000.`);
    }

    const clients = Array.isArray(tool.allowedClients) ? tool.allowedClients : [];
    if (
      clients.length === 0 ||
      clients.some((client) => !["react", "wpf"].includes(client))
    ) {
      throw invalid(`Tool "${tool.id}" allowedClients must be react and/or wpf.`);
    }

    if (tool.networkInstall !== true && tool.networkInstall !== false) {
      throw invalid(`Tool "${tool.id}" networkInstall must be boolean.`);
    }

    return {
      id: tool.id,
      kind: tool.kind,
      version: tool.version,
      licence: tool.licence,
      root: tool.root,
      cwd: tool.cwd,
      installCommand: install,
      startCommands: starts,
      healthUrls: urls,
      networkInstall: tool.networkInstall,
      healthTimeoutMs: timeout,
      allowedClients: clients,
      manualInstall: typeof tool.manualInstall === "string" ? tool.manualInstall.slice(0, 300) : "",
    };
  });

  return { version: 1, tools };
}

async function pathExists(target) {
  if (!target) return false;
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

function resolveCwd(tool) {
  const raw = tool.cwd || ".";
  return path.isAbsolute(raw) ? raw : path.resolve(process.cwd(), raw);
}

function capture(stream, sink) {
  stream.on("data", (chunk) => {
    if (sink.length >= MAX_CAPTURE_BYTES) return;
    sink.push(chunk.toString("utf8").slice(0, MAX_CAPTURE_BYTES - sink.length));
  });
}

export function createSetupController({ config, fetchImpl = fetch }) {
  // Handles for processes this controller started. Stop never accepts a PID.
  const running = new Map();
  let manifestCache = null;

  async function manifest() {
    if (manifestCache) return manifestCache;
    const file = path.isAbsolute(config.toolSetupManifestPath ?? "")
      ? config.toolSetupManifestPath
      : path.resolve(process.cwd(), config.toolSetupManifestPath ?? "shared/config/tool-setup.json");

    let raw;
    try {
      raw = JSON.parse((await readFile(file, "utf8")).replace(/^\uFEFF/, ""));
    } catch (error) {
      throw new AgentError(500, "SETUP_MANIFEST_UNAVAILABLE", `Setup manifest could not be read (${error.code ?? "parse"}).`);
    }

    manifestCache = validateSetupManifest(raw, {
      allowedToolIds: config.allowedSetupToolIds,
    });
    return manifestCache;
  }

  async function tool(toolId) {
    const loaded = await manifest();
    const found = loaded.tools.find((entry) => entry.id === toolId);
    if (!found) {
      throw new AgentError(400, "SETUP_TOOL_UNKNOWN", `No setup recipe for "${toolId}".`);
    }
    return found;
  }

  async function checkHealth(entry) {
    const results = await Promise.all(entry.healthUrls.map(async (url) => {
      try {
        const response = await fetchImpl(url, {
          signal: AbortSignal.timeout(Math.min(entry.healthTimeoutMs, 5000)),
          redirect: "manual",
        });
        return { url, ok: response.ok };
      } catch {
        return { url, ok: false };
      }
    }));
    return {
      healthy: results.some((result) => result.ok),
      results,
    };
  }

  async function describe(entry) {
    const handle = running.get(entry.id);
    const owned = Boolean(handle && handle.exitCode === null);
    const present = entry.kind === "external" ? true : await pathExists(resolveCwd(entry));
    const health = await checkHealth(entry);

    const issues = [];
    if (entry.kind !== "external" && !present) issues.push("not-installed");
    if (!health.healthy) issues.push("unhealthy");
    // "not-owned" is informational only: the service is healthy, it just was not
    // started by this controller, so stop will refuse to touch it.

    return {
      id: entry.id,
      kind: entry.kind,
      version: entry.version,
      licence: entry.licence,
      installed: present,
      running: health.healthy,
      owned,
      health: {
        healthy: health.healthy,
        urls: health.results.map(({ url, ok }) => ({ url, ok })),
      },
      issues,
    };
  }

  async function status(toolId) {
    return describe(await tool(toolId));
  }

  async function doctor() {
    const loaded = await manifest();
    const tools = [];
    for (const entry of loaded.tools) {
      tools.push(await describe(entry));
    }
    const problems = tools.filter((entry) => entry.issues.length > 0).map((entry) => entry.id);
    return { ok: problems.length === 0, tools, problems };
  }

  async function prepare(toolId, { signal } = {}) {
    if (signal?.aborted) {
      throw new AgentError(499, "REQUEST_CANCELLED", "The request was cancelled.");
    }
    const entry = await tool(toolId);
    if (entry.kind === "external") {
      throw new AgentError(400, "SETUP_MANUAL_REQUIRED", entry.manualInstall || "This tool is managed outside Lumi.");
    }
    if (entry.installCommand.length === 0) {
      throw new AgentError(400, "SETUP_MANUAL_REQUIRED", entry.manualInstall || "This tool has no pinned install command.");
    }
    if (!entry.networkInstall) {
      throw new AgentError(400, "SETUP_NETWORK_NOT_ALLOWED", "This recipe does not permit a network install.");
    }

    const cwd = resolveCwd(entry);
    if (!(await pathExists(cwd))) {
      throw new AgentError(400, "SETUP_CWD_MISSING", "The recipe working directory does not exist.");
    }

    const [file, ...args] = entry.installCommand;
    const output = [];

    const exitCode = await new Promise((resolve, reject) => {
      const child = spawn(file, args, {
        cwd,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });

      const onAbort = () => {
        // The pinned installs run through cmd.exe, so the installer is a
        // grandchild; killing the direct child would orphan it.
        void killTree(child);
        reject(new AgentError(499, "REQUEST_CANCELLED", "The request was cancelled."));
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      const timer = setTimeout(() => {
        void killTree(child);
        reject(new AgentError(504, "SETUP_INSTALL_TIMEOUT", "The pinned install did not finish in time."));
      }, INSTALL_TIMEOUT_MS);

      capture(child.stdout, output);
      capture(child.stderr, output);

      child.on("error", () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        reject(new AgentError(502, "SETUP_INSTALL_FAILED", "The pinned install could not be started."));
      });
      child.on("exit", (code) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve(code ?? 1);
      });
    });

    if (exitCode !== 0) {
      throw new AgentError(502, "SETUP_INSTALL_FAILED", "The pinned install exited with a failure.");
    }

    return { toolId, action: "prepare", status: "installed", checked: await describe(entry) };
  }

  async function start(toolId, { signal } = {}) {
    if (signal?.aborted) {
      throw new AgentError(499, "REQUEST_CANCELLED", "The request was cancelled.");
    }
    const entry = await tool(toolId);
    if (entry.kind === "external") {
      throw new AgentError(400, "SETUP_MANUAL_REQUIRED", entry.manualInstall || "This tool is started outside Lumi.");
    }
    if (entry.startCommands.length === 0) {
      throw new AgentError(400, "SETUP_MANUAL_REQUIRED", entry.manualInstall || "This tool has no pinned start command.");
    }

    const existing = running.get(entry.id);
    if (existing && existing.exitCode === null) {
      return { toolId, action: "start", status: "already-owned", checked: await describe(entry) };
    }

    const before = await checkHealth(entry);
    if (before.healthy) {
      return { toolId, action: "start", status: "already-running", checked: await describe(entry) };
    }

    const cwd = resolveCwd(entry);
    if (!(await pathExists(cwd))) {
      throw new AgentError(400, "SETUP_CWD_MISSING", "The recipe working directory does not exist.");
    }

    const [file, ...args] = entry.startCommands[0];
    const child = spawn(file, args, {
      cwd,
      windowsHide: true,
      detached: false,
      stdio: "ignore",
    });
    running.set(entry.id, child);

    child.on("exit", () => {
      if (running.get(entry.id) === child) running.delete(entry.id);
    });
    child.on("error", () => {
      if (running.get(entry.id) === child) running.delete(entry.id);
    });

    const deadline = Date.now() + entry.healthTimeoutMs;
    while (Date.now() < deadline) {
      if (signal?.aborted) {
        await killTree(child);
        running.delete(entry.id);
        throw new AgentError(499, "REQUEST_CANCELLED", "The request was cancelled.");
      }
      if (child.exitCode !== null) {
        running.delete(entry.id);
        throw new AgentError(502, "SETUP_START_FAILED", "The service exited before it became healthy.");
      }
      const health = await checkHealth(entry);
      if (health.healthy) {
        return { toolId, action: "start", status: "started", checked: await describe(entry) };
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }

    await killTree(child);
    running.delete(entry.id);
    throw new AgentError(504, "SETUP_HEALTH_TIMEOUT", "The service did not become healthy in time and was stopped.");
  }

  async function killTree(child) {
    if (!child || child.exitCode !== null) return;
    await new Promise((resolve) => {
      const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      });
      killer.on("exit", resolve);
      killer.on("error", resolve);
      setTimeout(resolve, 5000);
    });
  }

  async function stop(toolId) {
    const entry = await tool(toolId);
    const child = running.get(entry.id);
    if (!child || child.exitCode !== null) {
      return { toolId, action: "stop", status: "not-owned", checked: await describe(entry) };
    }

    await killTree(child);
    running.delete(entry.id);

    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      const health = await checkHealth(entry);
      if (!health.healthy) break;
      await new Promise((resolve) => setTimeout(resolve, 300));
    }

    return { toolId, action: "stop", status: "stopped", checked: await describe(entry) };
  }

  return { manifest, tool, status, doctor, prepare, start, stop };
}
