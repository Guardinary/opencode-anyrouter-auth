import assert from "node:assert/strict";
import test from "node:test";
import { prepareGeminiRequest, prepareRequest } from "../lib/request.mjs";
import { buildCatalog } from "../lib/catalog.mjs";
import { explainResponse } from "../lib/response.mjs";
import { trustedURL } from "../lib/safety.mjs";

const url = "https://anyrouter.top/v1beta/models/gemini-4-carbon:generateContent";
const initOf = body => ({ method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json", "content-digest": "obsolete" } });
test("Gemini schema repair preserves original Request, integrity fields when unchanged, and the four MiB bound", async () => {
  const init = initOf({ tools: [{ functionDeclarations: [{ parameters: { maxItems: "2" } }] }] });
  const request = new Request(url, init);
  const fixed = await prepareGeminiRequest(request);
  assert.equal(JSON.parse(fixed.body).tools[0].functionDeclarations[0].parameters.maxItems, 2);
  assert.equal(fixed.headers.get("content-digest"), null);
  assert.equal(await request.text(), init.body);
  const large = initOf({ padding: "x".repeat(4 * 1024 * 1024), generationConfig: { responseSchema: { maxItems: "2" } } });
  assert.equal(await prepareGeminiRequest(url, large), large);
  const unchanged = initOf({ generationConfig: { responseSchema: { maxItems: 2 } } });
  assert.equal(await prepareGeminiRequest(url, unchanged), unchanged);
});
test("deep or oversized schema traversal never publishes partial repairs", async () => {
  let schema = { maxItems: "2" };
  for (let i = 0; i < 34; i++) schema = { maxItems: "3", properties: { nested: schema } };
  const init = initOf({ generationConfig: { responseSchema: schema } });
  assert.equal(await prepareGeminiRequest(url, init), init);
});
test("cc-format discovery cannot inherit native Gemini identity from endpoint hints", () => {
  const models = buildCatalog([{ id: "gemini-4-carbon-cc-format", supported_endpoint_types: ["gemini"] }]);
  assert.equal(models["gemini-4-carbon-cc-format"].api.npm, "@ai-sdk/anthropic");
});
test("required cleanup preserves dynamic/composed schemas and strict nested tool declarations", async () => {
  for (const extra of [{ additionalProperties: true }, { allOf: [{ properties: { inherited: {} } }] }, { $ref: "#/$defs/external" }, { patternProperties: { ".*": {} } }]) {
    const body = { tools: [{ type: "function", name: "x", parameters: { properties: {}, required: ["inherited"], ...extra } }] };
    const init = initOf(body);
    assert.equal(await prepareRequest("https://anyrouter.top/v1/responses", init), init);
  }
  const init = initOf({ tools: [{ type: "function", function: { strict: true, parameters: { properties: {}, required: ["opaque"] } } }] });
  assert.equal(await prepareRequest("https://anyrouter.top/v1/responses", init), init);
  assert.throws(() => trustedURL("https://anyrouter.top/v1/responses/input_tokens", { model: true }), /未知接口/);
});
test("ambiguous JSON 401 wrappers and mixed authentication reasons stay byte identical", async () => {
  for (const payload of [[{ error: { message: "unauthorized client detected" } }, { error: { message: "another error" } }],
    { error: { message: "invalid api key; unauthorized client detected" } },
    { error: { message: "permission denied; unauthorized client detected" } }]) {
    const raw = JSON.stringify(payload), original = new Response(raw, { status: 401 });
    const result = await explainResponse(original);
    assert.equal(result, original);
    assert.equal(await result.text(), raw);
  }
});
