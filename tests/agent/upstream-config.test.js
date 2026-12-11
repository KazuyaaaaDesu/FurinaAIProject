import test from "node:test";
import assert from "node:assert/strict";
import {
  validateAgentConfig,
  validateUpstreamUrl,
} from "../../core/agent/upstream-config.js";

function codeOf(run) {
  try {
    run();
    return null;
  } catch (error) {
    return error.code;
  }
}

test("loopback http and https URLs are accepted", () => {
  for (const url of [
    "http://127.0.0.1:11434",
    "https://localhost:4317",
    "http://[::1]:4319",
  ]) {
    assert.equal(validateUpstreamUrl("ollamaUrl", url), url);
  }
});

test("non-http schemes are refused", () => {
  for (const url of ["ftp://127.0.0.1", "file:///etc/passwd", "javascript:alert(1)"]) {
    assert.equal(
      codeOf(() => validateUpstreamUrl("ollamaUrl", url)),
      "CONFIG_URL_SCHEME_INVALID",
      url,
    );
  }
});

test("credentials embedded in the URL are refused", () => {
  assert.equal(
    codeOf(() => validateUpstreamUrl("storageUrl", "http://user:pass@127.0.0.1:4317")),
    "CONFIG_URL_CREDENTIALS_FORBIDDEN",
  );
});

test("off-loopback hosts are refused unless explicitly allowlisted", () => {
  assert.equal(
    codeOf(() => validateUpstreamUrl("ollamaUrl", "http://example.com")),
    "CONFIG_URL_HOST_NOT_ALLOWED",
  );
  assert.equal(
    validateUpstreamUrl("ollamaUrl", "https://models.example.com", ["models.example.com"]),
    "https://models.example.com",
  );
  // Allowlisting a host does not waive the scheme or credential checks.
  assert.equal(
    codeOf(() => validateUpstreamUrl("ollamaUrl", "ftp://models.example.com", ["models.example.com"])),
    "CONFIG_URL_SCHEME_INVALID",
  );
});

test("empty and malformed values are refused as invalid config", () => {
  for (const value of ["", "   ", "not a url", null, undefined]) {
    assert.equal(codeOf(() => validateUpstreamUrl("ollamaUrl", value)), "CONFIG_INVALID");
  }
});

test("validateAgentConfig checks both upstreams and rejects non-objects", () => {
  const config = {
    ollamaUrl: "http://127.0.0.1:11434",
    storageUrl: "http://127.0.0.1:4317",
  };

  assert.equal(validateAgentConfig(config), config);
  assert.equal(
    codeOf(() => validateAgentConfig({ ...config, ollamaUrl: "http://example.com" })),
    "CONFIG_URL_HOST_NOT_ALLOWED",
  );
  assert.equal(
    codeOf(() => validateAgentConfig({ ...config, storageUrl: "ftp://127.0.0.1" })),
    "CONFIG_URL_SCHEME_INVALID",
  );
  assert.equal(codeOf(() => validateAgentConfig(null)), "CONFIG_INVALID");
  assert.equal(codeOf(() => validateAgentConfig([])), "CONFIG_INVALID");
});
