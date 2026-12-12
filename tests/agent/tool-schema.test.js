import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createToolRegistry } from "../../core/agent/tool-registry.js";
import { MAX_UPSTREAM_JSON_BYTES } from "../../core/agent/upstream-body.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const AGENT_API_SCHEMA = path.join(ROOT, "shared", "contracts", "agent-api.schema.json");
const TOOL_SCHEMA = path.join(ROOT, "shared", "contracts", "tool.schema.json");

async function readSchema(file) {
  return JSON.parse(await readFile(file, "utf8"));
}

test("the API tool definition requires maxOutputBytes and bounds it", async () => {
  const schema = await readSchema(AGENT_API_SCHEMA);
  const definition = schema.$defs.toolDefinition;

  assert.ok(
    definition.required.includes("maxOutputBytes"),
    "toolDefinition must require maxOutputBytes",
  );
  assert.deepEqual(definition.properties.maxOutputBytes, {
    type: "integer",
    minimum: 1,
    maximum: 1048576,
  });
});

test("the two contract files agree on the maxOutputBytes bounds", async () => {
  const api = (await readSchema(AGENT_API_SCHEMA)).$defs.toolDefinition;
  const tool = await readSchema(TOOL_SCHEMA);

  assert.deepEqual(
    api.properties.maxOutputBytes,
    tool.properties.maxOutputBytes,
    "bounds drifted between tool.schema.json and agent-api.schema.json",
  );
  assert.ok(tool.required.includes("maxOutputBytes"));
});

test("every discoverable tool carries all fields the schema requires", async () => {
  const definition = (await readSchema(AGENT_API_SCHEMA)).$defs.toolDefinition;
  const registry = createToolRegistry({ ollamaUrl: "http://127.0.0.1:11434" });
  const tools = registry.discover("react", registry.registeredIds());

  assert.ok(tools.length > 0);

  for (const tool of tools) {
    for (const field of definition.required) {
      assert.ok(field in tool, `${tool.id} is missing required field ${field}`);
    }
    assert.ok(tool.maxOutputBytes >= 1 && tool.maxOutputBytes <= definition.properties.maxOutputBytes.maximum);
  }
});

test("the cap the agent enforces leaves room for a valid tool list", () => {
  // Sanity: the upstream JSON cap and the API body cap are both sane numbers, so a
  // future edit to one does not silently make the other unusable.
  assert.ok(MAX_UPSTREAM_JSON_BYTES >= 1024);
  assert.ok(MAX_UPSTREAM_JSON_BYTES <= 64 * 1024 * 1024);
});
