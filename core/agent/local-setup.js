// local.setup: status/doctor (read-only) and prepare/start/stop (confirmed).
//
// The manifest is repo configuration, not model input: commands are pinned
// there, validated here, and never assembled from a request. The tool can only
// name a tool id and an action.

import { access, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { AgentError } from "./policies.js";

const MAX_TOOLS = 20;
const MAX_TOKENS = 12;
const MAX_TOKEN_LENGTH = 256;
const MAX_URLS = 4;
const MAX_LABEL = 64;
const MAX_ENV_ENTRIES = 8;
const MAX_READY_PATTERN = 200;
const MAX_PYTHON_ENVIRONMENTS = 4;
const MAX_MODULES = 12;
const MAX_PINS = 40;
const INSTALL_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_CAPTURE_BYTES = 2048;

const TOOL_ID_PATTERN = /^[A-Za-z][A-Za-z0-9]{0,31}$/;
const ENV_NAME_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;
const MODULE_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;
const PIN_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*==[A-Za-z0-9][A-Za-z0-9.+_-]*$/;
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

// Relative, wildcard-free paths only: a recipe must not point outside the
// repository or at a glob that could match anything.
function isSafeRelativePath(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_TOKEN_LENGTH) {
    return false;
  }
  if (/[*?\u0000-\u001f]/.test(value)) return false;
  if (path.isAbsolute(value) || /^[A-Za-z]:/.test(value)) return false;
  return !value.split(/[\\/]/).includes("..");
}

function isValidReadyPattern(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_READY_PATTERN) {
    return false;
  }
  if (/[\u0000-\u001f]/.test(value)) return false;
  try {
    new RegExp(value);
    return true;
  } catch {
    return false;
  }
}

function validateEnv(env) {
  if (env === undefined) return {};
  if (!isRecord(env)) return null;
  const entries = Object.entries(env);
  if (entries.length > MAX_ENV_ENTRIES) return null;
  const validated = {};
  for (const [name, value] of entries) {
    if (!ENV_NAME_PATTERN.test(name)) return null;
    if (typeof value !== "string" || value.length > MAX_TOKEN_LENGTH) return null;
    if (/[\u0000-\u001f*?]/.test(value)) return null;
    validated[name] = value;
  }
  return validated;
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

    const startWhenInstalled = tool.startWhenInstalled === true;
    if (tool.startWhenInstalled !== undefined && typeof tool.startWhenInstalled !== "boolean") {
      throw invalid(`Tool "${tool.id}" startWhenInstalled must be boolean.`);
    }
    if (startWhenInstalled && tool.kind !== "external") {
      throw invalid(`Tool "${tool.id}" may only use startWhenInstalled when it is external.`);
    }
    if (tool.kind === "external" && install.length > 0) {
      throw invalid(`External tool "${tool.id}" must not carry an install command.`);
    }
    if (tool.kind === "external" && starts.length > 0 && !startWhenInstalled) {
      throw invalid(`External tool "${tool.id}" may only carry startCommands with startWhenInstalled.`);
    }

    const healthMode = tool.healthMode === undefined ? "http" : tool.healthMode;
    if (healthMode !== "http" && healthMode !== "stdout") {
      throw invalid(`Tool "${tool.id}" healthMode must be "http" or "stdout".`);
    }

    const urls = Array.isArray(tool.healthUrls) ? tool.healthUrls : [];
    if (healthMode === "http") {
      if (urls.length === 0 || urls.length > MAX_URLS || !urls.every((url) => typeof url === "string" && isLoopbackUrl(url))) {
        throw invalid(`Tool "${tool.id}" health URLs must be 1-${MAX_URLS} loopback http(s) URLs.`);
      }
    } else if (urls.length > 0) {
      throw invalid(`Tool "${tool.id}" with stdout readiness must not declare health URLs.`);
    }

    if (healthMode === "stdout" && !isValidReadyPattern(tool.readyPattern)) {
      throw invalid(`Tool "${tool.id}" needs a valid readyPattern (one regex line, max ${MAX_READY_PATTERN} characters).`);
    }
    if (healthMode === "http" && tool.readyPattern !== undefined) {
      throw invalid(`Tool "${tool.id}" must not declare readyPattern without stdout readiness.`);
    }

    const env = validateEnv(tool.env);
    if (env === null) {
      throw invalid(`Tool "${tool.id}" env must map upper-case names to plain values.`);
    }

    if (tool.credentialPresence !== undefined && !isSafeRelativePath(tool.credentialPresence)) {
      throw invalid(`Tool "${tool.id}" credentialPresence must be a relative path inside the repository.`);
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
      startWhenInstalled,
      healthMode,
      readyPattern: healthMode === "stdout" ? tool.readyPattern : "",
      healthUrls: urls,
      env,
      credentialPresence: typeof tool.credentialPresence === "string" ? tool.credentialPresence : "",
      networkInstall: tool.networkInstall,
      healthTimeoutMs: timeout,
      allowedClients: clients,
      manualInstall: typeof tool.manualInstall === "string" ? tool.manualInstall.slice(0, 300) : "",
    };
  });

  const environments = raw.pythonEnvironments === undefined ? [] : raw.pythonEnvironments;
  if (!Array.isArray(environments) || environments.length > MAX_PYTHON_ENVIRONMENTS) {
    throw invalid(`pythonEnvironments must be an array of at most ${MAX_PYTHON_ENVIRONMENTS} entries.`);
  }
  const validatedEnvironments = environments.map((entry) => {
    if (!isRecord(entry)) throw invalid("Each python environment must be an object.");
    if (typeof entry.id !== "string" || !TOOL_ID_PATTERN.test(entry.id)) {
      throw invalid("Python environment id must match ^[A-Za-z][A-Za-z0-9]{0,31}$.");
    }
    for (const key of ["interpreter", "serverScript"]) {
      if (!isSafeRelativePath(entry[key])) {
        throw invalid(`Python environment "${entry.id}" has an invalid ${key}.`);
      }
    }
    const modules = Array.isArray(entry.modules) ? entry.modules : [];
    if (modules.length === 0 || modules.length > MAX_MODULES || !modules.every((name) => typeof name === "string" && MODULE_PATTERN.test(name))) {
      throw invalid(`Python environment "${entry.id}" modules must be 1-${MAX_MODULES} import names.`);
    }
    if (entry.pinsResearched !== true && entry.pinsResearched !== false) {
      throw invalid(`Python environment "${entry.id}" pinsResearched must be boolean.`);
    }
    const pins = Array.isArray(entry.pins) ? entry.pins : [];
    if (pins.length > MAX_PINS || !pins.every((pin) => typeof pin === "string" && PIN_PATTERN.test(pin))) {
      throw invalid(`Python environment "${entry.id}" pins must be exact name==version strings.`);
    }
    if (entry.pinsResearched) {
      if (pins.length === 0) {
        throw invalid(`Python environment "${entry.id}" cannot claim researched pins without listing them.`);
      }
      for (const key of ["pinSource", "pinLicence"]) {
        if (typeof entry[key] !== "string" || entry[key].length === 0 || entry[key].length > 300) {
          throw invalid(`Python environment "${entry.id}" must record ${key} before installs are allowed.`);
        }
      }
    }
    return {
      id: entry.id,
      interpreter: entry.interpreter,
      serverScript: entry.serverScript,
      modules,
      pinsResearched: entry.pinsResearched,
      pins,
      pinSource: entry.pinsResearched ? entry.pinSource : "",
      pinLicence: entry.pinsResearched ? entry.pinLicence : "",
    };
  });

  return { version: 1, tools, pythonEnvironments: validatedEnvironments };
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

// Only a bare command name is looked up, and only for an external tool that the
// manifest marks startWhenInstalled: Lumi never installs it.
function findExecutable(file) {
  if (typeof file !== "string" || file.length === 0 || /[\\/]/.test(file)) return null;
  const extensions = (process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM")
    .split(";")
    .filter(Boolean);
  const directories = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  for (const directory of directories) {
    for (const extension of extensions) {
      for (const suffix of new Set([extension.toLowerCase(), extension.toUpperCase()])) {
        const candidate = path.join(directory, file + suffix);
        if (existsSync(candidate)) return candidate;
      }
    }
    const exact = path.join(directory, file);
    if (existsSync(exact)) return exact;
  }
  return null;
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

  function ownedHandle(entry) {
    const handle = running.get(entry.id);
    return handle && handle.exitCode === null ? handle : null;
  }

  // Presence only. The credential file is never opened, parsed or echoed.
  async function credentialPresent(entry) {
    if (!entry.credentialPresence) return null;
    return pathExists(path.resolve(process.cwd(), entry.credentialPresence));
  }

  async function healthFor(entry) {
    if (entry.healthMode === "stdout") {
      // There is no probe for a stdout-ready service: readiness is knowable only
      // for a process this controller started.
      const owned = Boolean(ownedHandle(entry));
      return { mode: "stdout", healthy: owned, verified: owned, results: [] };
    }
    const http = await checkHealth(entry);
    return { mode: "http", healthy: http.healthy, verified: true, results: http.results };
  }

  async function describe(entry) {
    const owned = Boolean(ownedHandle(entry));
    const present = entry.kind === "external" ? true : await pathExists(resolveCwd(entry));
    const health = await healthFor(entry);
    const credentials = await credentialPresent(entry);

    const issues = [];
    if (entry.kind !== "external" && !present) issues.push("not-installed");
    if (credentials === false) issues.push("not-configured");
    // A stdout-ready service cannot be probed from here; "ready: null" means
    // unknown, so it is not reported as unhealthy.
    if (health.mode === "http" && !health.healthy) issues.push("unhealthy");
    // "not-owned" is informational only: the service is healthy, it just was not
    // started by this controller, so stop will refuse to touch it.

    return {
      id: entry.id,
      kind: entry.kind,
      version: entry.version,
      licence: entry.licence,
      installed: present,
      running: health.healthy,
      ready: health.mode === "stdout" ? (owned ? true : null) : health.healthy,
      owned,
      health: {
        mode: health.mode,
        healthy: health.healthy,
        verified: health.verified,
        urls: health.results.map(({ url, ok }) => ({ url, ok })),
      },
      credentials: credentials === null
        ? null
        : { present: credentials, path: entry.credentialPresence },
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
    if (entry.kind === "external" && !entry.startWhenInstalled) {
      throw new AgentError(400, "SETUP_MANUAL_REQUIRED", entry.manualInstall || "This tool is started outside Lumi.");
    }
    if (entry.startCommands.length === 0) {
      throw new AgentError(400, "SETUP_MANUAL_REQUIRED", entry.manualInstall || "This tool has no pinned start command.");
    }
    // External tools are never installed here; they may only be started when
    // their executable is already on PATH.
    if (entry.startWhenInstalled && !findExecutable(entry.startCommands[0][0])) {
      throw new AgentError(400, "SETUP_MANUAL_REQUIRED", entry.manualInstall || "This tool is not installed.");
    }

    const credentials = await credentialPresent(entry);
    if (credentials === false) {
      throw new AgentError(400, "SETUP_CREDENTIALS_MISSING", "The credential file this recipe needs is not present; Lumi never reads its contents.");
    }

    const existing = running.get(entry.id);
    if (existing && existing.exitCode === null) {
      return { toolId, action: "start", status: "already-owned", checked: await describe(entry) };
    }

    const before = await healthFor(entry);
    if (before.healthy) {
      return { toolId, action: "start", status: "already-running", checked: await describe(entry) };
    }

    const cwd = resolveCwd(entry);
    if (!(await pathExists(cwd))) {
      throw new AgentError(400, "SETUP_CWD_MISSING", "The recipe working directory does not exist.");
    }

    const stdoutMode = entry.healthMode === "stdout";
    const readyPattern = stdoutMode ? new RegExp(entry.readyPattern) : null;
    let ready = false;
    let buffer = "";

    const [file, ...args] = entry.startCommands[0];
    const child = spawn(file, args, {
      cwd,
      windowsHide: true,
      detached: false,
      env: { ...process.env, ...entry.env },
      stdio: stdoutMode ? ["ignore", "pipe", "pipe"] : "ignore",
    });
    running.set(entry.id, child);

    if (stdoutMode) {
      const onData = (chunk) => {
        if (ready) return;
        buffer += chunk.toString("utf8");
        if (buffer.length > MAX_CAPTURE_BYTES * 8) buffer = buffer.slice(-MAX_CAPTURE_BYTES * 4);
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? "";
        if (lines.some((line) => readyPattern.test(line))) ready = true;
      };
      child.stdout.on("data", onData);
      // Drain stderr but never keep or log it: bot output may carry user data.
      child.stderr.on("data", () => {});
    }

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
      const health = stdoutMode ? { healthy: ready } : await healthFor(entry);
      if (health.healthy) {
        return { toolId, action: "start", status: "started", checked: await describe(entry) };
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }

    await killTree(child);
    running.delete(entry.id);
    throw new AgentError(
      504,
      "SETUP_HEALTH_TIMEOUT",
      stdoutMode
        ? "The service never printed its ready line and was stopped."
        : "The service did not become healthy in time and was stopped.",
    );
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
      const health = await healthFor(entry);
      if (!health.healthy) break;
      await new Promise((resolve) => setTimeout(resolve, 300));
    }

    return { toolId, action: "stop", status: "stopped", checked: await describe(entry) };
  }

  return { manifest, tool, status, doctor, prepare, start, stop };
}
