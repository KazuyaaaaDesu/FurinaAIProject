import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createToolRegistry } from "../../core/agent/tool-registry.js";
import { validateSetupManifest } from "../../core/agent/local-setup.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const baseConfig = JSON.parse(
  await readFile(path.join(ROOT, "shared/config/agent.json"), "utf8"),
);

const CLOSED_URL = "http://127.0.0.1:1/health";

function makeTool(overrides = {}) {
  return {
    id: "probe",
    kind: "owned",
    version: "repo",
    licence: "private",
    root: ".",
    cwd: ".",
    installCommand: [],
    startCommands: [],
    healthUrls: [CLOSED_URL],
    networkInstall: false,
    healthTimeoutMs: 1500,
    allowedClients: ["react", "wpf"],
    ...overrides,
  };
}

async function withManifest(t, manifest, run) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "lumi-setup-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, "tool-setup.json");
  await writeFile(file, JSON.stringify(manifest, null, 2), "utf8");

  const config = structuredClone(baseConfig);
  config.toolSetupManifestPath = file;
  config.allowedSetupToolIds = (manifest.tools ?? []).map((tool) => tool.id);

  return run(config, file);
}

function registryFor(config, fetchImpl) {
  return createToolRegistry(config, fetchImpl ?? (async () => { throw new Error("no fetch"); }));
}

test("the manifest rejects unsafe or unknown recipes", async (t) => {
  const cases = [
    { name: "unknown id", manifest: { version: 1, tools: [makeTool({ id: "probe" })] }, overrides: { allowedSetupToolIds: ["other"] } },
    { name: "bad command", manifest: { version: 1, tools: [makeTool({ installCommand: ["node", "a\nb"], networkInstall: true })] } },
    { name: "non-loopback url", manifest: { version: 1, tools: [makeTool({ healthUrls: ["http://example.com/health"] })] } },
    { name: "external with commands", manifest: { version: 1, tools: [makeTool({ kind: "external", startCommands: [["node", "-e", "0"]] })] } },
    { name: "duplicate ids", manifest: { version: 1, tools: [makeTool(), makeTool()] } },
    { name: "bad clients", manifest: { version: 1, tools: [makeTool({ allowedClients: ["discord"] })] } },
  ];

  for (const entry of cases) {
    const directory = await mkdtemp(path.join(os.tmpdir(), "lumi-setup-bad-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const file = path.join(directory, "tool-setup.json");
    await writeFile(file, JSON.stringify(entry.manifest), "utf8");

    const config = structuredClone(baseConfig);
    config.toolSetupManifestPath = file;
    config.allowedSetupToolIds = entry.overrides?.allowedSetupToolIds ?? ["probe"];

    await assert.rejects(
      registryFor(config).invoke("local.setup", {
        clientId: "react",
        arguments: { action: "doctor" },
        confirmed: true,
        allowedIds: config.clientPolicies.react.allowedToolIds,
      }),
      (error) => error.status === 500 && error.code === "SETUP_MANIFEST_INVALID",
      entry.name,
    );
  }
});

test("validateSetupManifest accepts the shipped manifest", async () => {
  const shipped = JSON.parse(
    await readFile(path.join(ROOT, "shared/config/tool-setup.json"), "utf8"),
  );
  const validated = validateSetupManifest(shipped, {
    allowedToolIds: baseConfig.allowedSetupToolIds,
  });
  assert.deepEqual(validated.tools.map((tool) => tool.id), [
    "ollama", "storage", "agentApi", "omniVoice", "arcanaTeX", "discordBot",
  ]);
  // Every health URL is loopback and every command is pinned.
  for (const tool of validated.tools) {
    assert.ok(tool.healthUrls.every((url) => url.startsWith("http://127.0.0.1:")));
  }
  // The two speech environments are declared but their pins are not researched
  // yet, so no install may run.
  assert.deepEqual(validated.pythonEnvironments.map((entry) => entry.id), [
    "omniVoiceVenv", "discordVenv",
  ]);
  assert.ok(validated.pythonEnvironments.every((entry) => entry.pinsResearched === false));
  const bot = validated.tools.find((tool) => tool.id === "discordBot");
  assert.equal(bot.healthMode, "stdout");
  assert.equal(bot.readyPattern, "\\[Lumi\\] Online as");
  assert.equal(bot.credentialPresence, "discord-bot/.env");
  const ollama = validated.tools.find((tool) => tool.id === "ollama");
  assert.equal(ollama.kind, "external");
  assert.equal(ollama.startWhenInstalled, true);
  assert.deepEqual(ollama.env, { OLLAMA_HOST: "127.0.0.1:11434" });
});

test("readiness, env and startWhenInstalled are validated, not trusted", async () => {
  const base = { version: 1, tools: [] };
  const ok = validateSetupManifest({
    ...base,
    tools: [
      makeTool({
        id: "bot",
        healthMode: "stdout",
        readyPattern: "\\[Lumi\\] Online as",
        healthUrls: [],
        credentialPresence: "discord-bot/.env",
      }),
      makeTool({
        id: "external",
        kind: "external",
        startCommands: [["ollama", "serve"]],
        startWhenInstalled: true,
        env: { OLLAMA_HOST: "127.0.0.1:11434" },
      }),
    ],
  }, { allowedToolIds: ["bot", "external"] });
  assert.equal(ok.tools[0].healthMode, "stdout");
  assert.equal(ok.tools[1].startWhenInstalled, true);

  const bad = [
    { name: "unknown health mode", tool: makeTool({ healthMode: "socket" }) },
    { name: "stdout without a pattern", tool: makeTool({ healthMode: "stdout", healthUrls: [] }) },
    { name: "stdout with an invalid regex", tool: makeTool({ healthMode: "stdout", readyPattern: "[unclosed", healthUrls: [] }) },
    { name: "stdout with an http url", tool: makeTool({ healthMode: "stdout", readyPattern: "ready", healthUrls: [CLOSED_URL] }) },
    { name: "pattern without stdout", tool: makeTool({ readyPattern: "ready" }) },
    { name: "wildcard credential path", tool: makeTool({ credentialPresence: "discord-bot/*.env" }) },
    { name: "absolute credential path", tool: makeTool({ credentialPresence: "C:/secret/token" }) },
    { name: "parent credential path", tool: makeTool({ credentialPresence: "../token" }) },
    { name: "bad env name", tool: makeTool({ env: { "ollama_host": "127.0.0.1:11434" } }) },
    { name: "wildcard env value", tool: makeTool({ env: { OLLAMA_HOST: "*:11434" } }) },
    { name: "owned startWhenInstalled", tool: makeTool({ startCommands: [["node", "x.js"]], startWhenInstalled: true }) },
    { name: "external start without the flag", tool: makeTool({ kind: "external", startCommands: [["ollama", "serve"]] }) },
  ];
  for (const entry of bad) {
    assert.throws(
      () => validateSetupManifest({ version: 1, tools: [entry.tool] }, { allowedToolIds: [entry.tool.id] }),
      (error) => error.code === "SETUP_MANIFEST_INVALID",
      entry.name,
    );
  }

  assert.throws(
    () => validateSetupManifest({
      version: 1,
      tools: [makeTool()],
      pythonEnvironments: [{ id: "venv", interpreter: "../python.exe", serverScript: "a.py", modules: ["torch"], pinsResearched: false }],
    }),
    (error) => error.code === "SETUP_MANIFEST_INVALID",
  );
  assert.throws(
    () => validateSetupManifest({
      version: 1,
      tools: [makeTool()],
      pythonEnvironments: [{ id: "venv", interpreter: "v/python.exe", serverScript: "a.py", modules: ["torch"], pinsResearched: true, pins: ["torch==2.0.0"] }],
    }),
    (error) => error.code === "SETUP_MANIFEST_INVALID",
    "researched pins need a recorded source and licence",
  );
});


test("setup tools are react/wpf only, and only writes need confirmation", async (t) => {
  await withManifest(t, { version: 1, tools: [makeTool()] }, async (config) => {
    const registry = registryFor(config);

    const discord = registry.discover("discord", ["local.setup", "local.setup.control"]);
    assert.deepEqual(discord, [], "discord must never discover setup tools");

    const react = registry.discover("react", config.clientPolicies.react.allowedToolIds)
      .map((tool) => tool.id);
    assert.ok(react.includes("local.setup"));
    assert.ok(react.includes("local.setup.control"));

    // Read action works unconfirmed.
    const doctor = await registry.invoke("local.setup", {
      clientId: "react",
      arguments: { action: "doctor" },
      confirmed: false,
      allowedIds: config.clientPolicies.react.allowedToolIds,
    });
    assert.equal(doctor.action, "doctor");

    // Write action is refused without confirmation.
    await assert.rejects(
      registry.invoke("local.setup.control", {
        clientId: "react",
        arguments: { action: "stop", toolId: "probe" },
        confirmed: false,
        allowedIds: config.clientPolicies.react.allowedToolIds,
      }),
      (error) => error.status === 403 && error.code === "TOOL_CONFIRMATION_REQUIRED",
    );
  });
});

test("status reports health and whether Lumi owns the process", async (t) => {
  await withManifest(t, { version: 1, tools: [makeTool()] }, async (config) => {
    const healthy = registryFor(config, async (url) => {
      if (url === CLOSED_URL) return new Response("ok", { status: 200 });
      throw new Error(`unexpected ${url}`);
    });

    const status = await healthy.invoke("local.setup", {
      clientId: "react",
      arguments: { action: "status", toolId: "probe" },
      confirmed: false,
      allowedIds: config.clientPolicies.react.allowedToolIds,
    });
    assert.equal(status.tool.running, true);
    assert.equal(status.tool.owned, false);
    assert.deepEqual(status.tool.issues, []);

    const down = registryFor(config, async () => new Response("no", { status: 503 }));
    const offline = await down.invoke("local.setup", {
      clientId: "wpf",
      arguments: { action: "status", toolId: "probe" },
      confirmed: false,
      allowedIds: config.clientPolicies.wpf.allowedToolIds,
    });
    assert.equal(offline.tool.running, false);
    assert.ok(offline.tool.issues.includes("unhealthy"));
  });
});

test("doctor aggregates every problem", async (t) => {
  const manifest = {
    version: 1,
    tools: [
      makeTool({ id: "up" }),
      makeTool({ id: "down", healthUrls: ["http://127.0.0.1:2/health"] }),
    ],
  };
  await withManifest(t, manifest, async (config) => {
    const registry = registryFor(config, async (url) => {
      if (url === CLOSED_URL) return new Response("ok", { status: 200 });
      return new Response("no", { status: 503 });
    });

    const report = await registry.invoke("local.setup", {
      clientId: "react",
      arguments: { action: "doctor" },
      confirmed: false,
      allowedIds: config.clientPolicies.react.allowedToolIds,
    });

    assert.equal(report.ok, false);
    assert.deepEqual(report.problems, ["down"]);
    assert.equal(report.tools.length, 2);
  });
});

test("prepare runs the pinned command, refuses manual tools and reports failure", async (t) => {
  const manifest = {
    version: 1,
    tools: [
      makeTool({ id: "ok", installCommand: ["node", "-e", "process.exit(0)"], networkInstall: true }),
      makeTool({ id: "bad", installCommand: ["node", "-e", "process.exit(3)"], networkInstall: true }),
      makeTool({ id: "manual", installCommand: [] }),
      makeTool({ id: "external", kind: "external", installCommand: [] }),
    ],
  };

  await withManifest(t, manifest, async (config) => {
    const registry = registryFor(config, async () => new Response("no", { status: 503 }));
    const allowedIds = config.clientPolicies.react.allowedToolIds;

    const ok = await registry.invoke("local.setup.control", {
      clientId: "react",
      arguments: { action: "prepare", toolId: "ok" },
      confirmed: true,
      allowedIds,
    });
    assert.equal(ok.status, "installed");

    await assert.rejects(
      registry.invoke("local.setup.control", {
        clientId: "react",
        arguments: { action: "prepare", toolId: "bad" },
        confirmed: true,
        allowedIds,
      }),
      (error) => error.status === 502 && error.code === "SETUP_INSTALL_FAILED",
    );

    for (const toolId of ["manual", "external"]) {
      await assert.rejects(
        registry.invoke("local.setup.control", {
          clientId: "react",
          arguments: { action: "prepare", toolId },
          confirmed: true,
          allowedIds,
        }),
        (error) => error.status === 400 && error.code === "SETUP_MANUAL_REQUIRED",
        toolId,
      );
    }
  });
});

test("start times out on an unhealthy stub, kills it, and stop refuses foreign processes", async (t) => {
  const manifest = {
    version: 1,
    tools: [
      makeTool({
        id: "stub",
        startCommands: [["node", "-e", "setTimeout(() => {}, 60000)"]],
        healthTimeoutMs: 1200,
      }),
    ],
  };

  await withManifest(t, manifest, async (config) => {
    const registry = registryFor(config, async () => new Response("no", { status: 503 }));
    const allowedIds = config.clientPolicies.react.allowedToolIds;

    await assert.rejects(
      registry.invoke("local.setup.control", {
        clientId: "react",
        arguments: { action: "start", toolId: "stub" },
        confirmed: true,
        allowedIds,
      }),
      (error) => error.status === 504 && error.code === "SETUP_HEALTH_TIMEOUT",
    );

    // The failed start was cleaned up, so there is nothing for stop to own.
    const stop = await registry.invoke("local.setup.control", {
      clientId: "react",
      arguments: { action: "stop", toolId: "stub" },
      confirmed: true,
      allowedIds,
    });
    assert.equal(stop.status, "not-owned");
  });
});

test("start reports already-running when the health check passes", async (t) => {
  const manifest = {
    version: 1,
    tools: [makeTool({ id: "up", startCommands: [["node", "-e", "0"]] })],
  };

  await withManifest(t, manifest, async (config) => {
    const registry = registryFor(config, async (url) => {
      if (url === CLOSED_URL) return new Response("ok", { status: 200 });
      throw new Error(`unexpected ${url}`);
    });

    const started = await registry.invoke("local.setup.control", {
      clientId: "wpf",
      arguments: { action: "start", toolId: "up" },
      confirmed: true,
      allowedIds: config.clientPolicies.wpf.allowedToolIds,
    });
    assert.equal(started.status, "already-running");
  });
});

test("stdout readiness starts a stub bot, and stop only touches what it started", async (t) => {
  const manifest = {
    version: 1,
    tools: [
      makeTool({
        id: "bot",
        startCommands: [["node", "-e", "console.log('[Lumi] Online as stub#1'); setTimeout(() => {}, 60000)"]],
        healthMode: "stdout",
        readyPattern: "\\[Lumi\\] Online as",
        healthUrls: [],
        healthTimeoutMs: 8000,
      }),
      makeTool({
        id: "mute",
        startCommands: [["node", "-e", "setTimeout(() => {}, 60000)"]],
        healthMode: "stdout",
        readyPattern: "\\[Lumi\\] Online as",
        healthUrls: [],
        healthTimeoutMs: 1200,
      }),
    ],
  };

  await withManifest(t, manifest, async (config) => {
    const registry = registryFor(config);
    const allowedIds = config.clientPolicies.react.allowedToolIds;

    const started = await registry.invoke("local.setup.control", {
      clientId: "react",
      arguments: { action: "start", toolId: "bot" },
      confirmed: true,
      allowedIds,
    });
    assert.equal(started.status, "started");
    assert.equal(started.checked.ready, true);
    assert.equal(started.checked.owned, true);

    const stopped = await registry.invoke("local.setup.control", {
      clientId: "react",
      arguments: { action: "stop", toolId: "bot" },
      confirmed: true,
      allowedIds,
    });
    assert.equal(stopped.status, "stopped");

    // A tool this controller never started is never stopped.
    const foreign = await registry.invoke("local.setup.control", {
      clientId: "react",
      arguments: { action: "stop", toolId: "mute" },
      confirmed: true,
      allowedIds,
    });
    assert.equal(foreign.status, "not-owned");

    // A process that never prints the ready line is killed and reported.
    await assert.rejects(
      registry.invoke("local.setup.control", {
        clientId: "react",
        arguments: { action: "start", toolId: "mute" },
        confirmed: true,
        allowedIds,
      }),
      (error) => error.status === 504 && error.code === "SETUP_HEALTH_TIMEOUT",
    );
  });
});

test("a missing credential file blocks the start and is never read", async (t) => {
  const manifest = {
    version: 1,
    tools: [makeTool({
      id: "needsCreds",
      startCommands: [["node", "-e", "console.log('ready')"]],
      healthMode: "stdout",
      readyPattern: "ready",
      healthUrls: [],
      credentialPresence: `tests/.missing-credentials-${Date.now()}`,
    })],
  };

  await withManifest(t, manifest, async (config) => {
    const registry = registryFor(config);
    const allowedIds = config.clientPolicies.react.allowedToolIds;

    await assert.rejects(
      registry.invoke("local.setup.control", {
        clientId: "react",
        arguments: { action: "start", toolId: "needsCreds" },
        confirmed: true,
        allowedIds,
      }),
      (error) => error.status === 400 && error.code === "SETUP_CREDENTIALS_MISSING",
    );

    const status = await registry.invoke("local.setup", {
      clientId: "react",
      arguments: { action: "status", toolId: "needsCreds" },
      confirmed: false,
      allowedIds,
    });
    assert.deepEqual(status.tool.credentials, { present: false, path: manifest.tools[0].credentialPresence });
    assert.ok(status.tool.issues.includes("not-configured"));
  });
});

test("cancelling prepare kills the whole command tree, not just cmd.exe", { skip: process.platform !== "win32" }, async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "lumi-setup-orphan-"));
  t.after(() => rm(directory, { recursive: true, force: true }));

  const script = path.join(directory, "sleep.js");
  const pidFile = path.join(directory, "pid.txt");
  await writeFile(
    script,
    `require('fs').writeFileSync(${JSON.stringify(pidFile.replace(/\\/g, "\\\\"))}, String(process.pid)); setTimeout(() => {}, 60000);`,
    "utf8",
  );

  const manifest = {
    version: 1,
    tools: [makeTool({
      id: "orphan",
      installCommand: ["cmd.exe", "/c", "node", script],
      networkInstall: true,
    })],
  };

  await withManifest(t, manifest, async (config) => {
    const registry = registryFor(config);
    const allowedIds = config.clientPolicies.react.allowedToolIds;
    const controller = new AbortController();

    const pending = registry.invoke("local.setup.control", {
      clientId: "react",
      arguments: { action: "prepare", toolId: "orphan" },
      confirmed: true,
      allowedIds,
      signal: controller.signal,
    });

    // Wait until the grandchild is actually running.
    let grandchildPid = null;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      try {
        const text = await readFile(pidFile, "utf8");
        grandchildPid = Number(text.trim());
        break;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0, "grandchild never started");

    controller.abort();

    await assert.rejects(
      pending,
      (error) => error.status === 499 && error.code === "REQUEST_CANCELLED",
    );

    // The grandchild must die with the tree, not outlive the cancelled request.
    let alive = true;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      try {
        process.kill(grandchildPid, 0);
      } catch {
        alive = false;
        break;
      }
    }
    assert.equal(alive, false, `grandchild ${grandchildPid} survived the cancellation`);
  });
});

test("setup arguments are strict", async (t) => {
  await withManifest(t, { version: 1, tools: [makeTool()] }, async (config) => {
    const registry = registryFor(config);
    const allowedIds = config.clientPolicies.react.allowedToolIds;

    await assert.rejects(
      registry.invoke("local.setup", {
        clientId: "react",
        arguments: { action: "doctor", command: "rm -rf /" },
        confirmed: false,
        allowedIds,
      }),
      (error) => error.status === 400,
    );

    await assert.rejects(
      registry.invoke("local.setup", {
        clientId: "react",
        arguments: { action: "explode" },
        confirmed: false,
        allowedIds,
      }),
      (error) => error.status === 400,
    );

    await assert.rejects(
      registry.invoke("local.setup.control", {
        clientId: "react",
        arguments: { action: "prepare", toolId: "unknown" },
        confirmed: true,
        allowedIds,
      }),
      (error) => error.status === 400 && error.code === "SETUP_TOOL_UNKNOWN",
    );
  });
});
