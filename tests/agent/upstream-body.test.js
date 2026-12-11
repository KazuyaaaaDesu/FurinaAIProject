import test from "node:test";
import assert from "node:assert/strict";
import {
  MAX_UPSTREAM_JSON_BYTES,
  readBodyCapped,
  readJsonCapped,
} from "../../core/agent/upstream-body.js";

const encoder = new TextEncoder();

function fixedResponse(chunks, onCancel) {
  return new Response(new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
    cancel(reason) {
      onCancel?.(reason);
    },
  }));
}

// Pull-based so the consumer really stops mid-stream, like a live socket.
function endlessResponse(chunkSize, onCancel) {
  return new Response(new ReadableStream({
    pull(controller) {
      controller.enqueue(new Uint8Array(chunkSize));
    },
    cancel(reason) {
      onCancel?.(reason);
    },
  }, { highWaterMark: 0 }));
}

test("bodies under the cap are read in full, including split multi-byte characters", async () => {
  const payload = '{"emoji":"é","ok":true}';
  const bytes = encoder.encode(payload);
  // Split a multi-byte character across two chunks.
  const splitAt = bytes.indexOf(0xc3) + 1;

  const text = await readBodyCapped(
    fixedResponse([bytes.slice(0, splitAt), bytes.slice(splitAt)]),
  );

  assert.equal(text, payload);
  assert.deepEqual(
    await readJsonCapped(fixedResponse([encoder.encode('{"a":1}')])),
    { a: 1 },
  );
});

test("an oversized body is refused and the stream is cancelled", async () => {
  let cancelled = false;
  const response = endlessResponse(64 * 1024, () => {
    cancelled = true;
  });

  await assert.rejects(
    readBodyCapped(response, MAX_UPSTREAM_JSON_BYTES),
    (error) => error.code === "UPSTREAM_BODY_TOO_LARGE" && error.status === 502,
  );

  assert.equal(cancelled, true);
});

test("a body exactly at the cap is still accepted", async () => {
  const limit = 1024;
  const text = "x".repeat(limit);

  assert.equal(await readBodyCapped(fixedResponse([encoder.encode(text)]), limit), text);
});

test("invalid JSON and a missing body are reported as typed errors", async () => {
  await assert.rejects(
    readJsonCapped(fixedResponse([encoder.encode("not json")])),
    (error) => error.code === "UPSTREAM_BODY_INVALID",
  );

  await assert.rejects(
    readBodyCapped({ body: null }),
    (error) => error.code === "UPSTREAM_BODY_MISSING",
  );
});
