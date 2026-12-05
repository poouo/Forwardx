import assert from "node:assert/strict";
import test from "node:test";
import { checkPanelApiResponse } from "./trpc";

test("reports the HTTP status of an HTML panel API response", () => {
  for (const status of [200, 502]) {
    const response = new Response("<!DOCTYPE html><title>Gateway</title>", {
      status,
      headers: { "Content-Type": "text/html; charset=utf-8" },
    });
    assert.throws(() => checkPanelApiResponse(response), new RegExp(`HTTP ${status}`));
  }
});

test("preserves JSON errors for tRPC to handle", async () => {
  const response = Response.json({ error: "Unauthorized" }, { status: 401 });
  assert.equal(checkPanelApiResponse(response), response);
  assert.deepEqual(await response.json(), { error: "Unauthorized" });
});
