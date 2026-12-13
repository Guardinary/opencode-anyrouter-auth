import assert from "node:assert/strict";
import test from "node:test";
import { createProvider } from "../lib/provider.mjs";

async function capture(body, { path = "/v1beta/models/gemini-4-carbon:generateContent", headers = {}, codex = true, antigravity = true } = {}) {
  let sent;
  const hooks = await createProvider({ magpie: { option: (_id, key) =>
    key === "send-codex-headers" ? codex : key === "send-antigravity-headers" ? antigravity : undefined } }, {}, {
    fetchImpl: async (url, init) => { sent = { url, init }; return Response.json({ candidates: [] }); },
  });
  const loader = await hooks.auth.loader(async () => ({ type: "api", key: "sk-synthetic-gemini-update" }));
  const result = await loader.fetch(`https://anyrouter.top${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  assert.equal(result.status, 200);
  return sent;
}

test("native Gemini gets Antigravity headers and schema-number repair without changing signed contents", async () => {
  const schema = { type: "object", properties: { steps: { type: "array", maxItems: "5", items: { type: "string", minLength: "1" } } }, minimum: "0.5", default: { maxItems: "data" } };
  const body = { contents: [{ role: "model", parts: [{ text: "synthetic", thoughtSignature: "signed" }] }],
    tools: [{ functionDeclarations: [{ name: "synthetic", parameters: schema, responseJsonSchema: { maximum: "3.5" } }] }],
    generationConfig: { responseSchema: { type: "array", minItems: "1" } } };
  const sent = await capture(body, { headers: { originator: "codex_exec", "user-agent": "codex_exec/fixture", "x-goog-api-client": "other" } });
  assert.match(sent.init.headers.get("user-agent"), /^antigravity\/cli\//);
  assert.equal(sent.init.headers.get("x-goog-api-client"), "gl-go/1.28.0");
  assert.equal(sent.init.headers.get("originator"), null);
  assert.equal(sent.init.headers.get("x-goog-api-key"), "sk-synthetic-gemini-update");
  assert.equal(sent.init.headers.get("authorization"), null);
  const next = JSON.parse(sent.init.body);
  assert.equal(next.tools[0].functionDeclarations[0].parameters.properties.steps.maxItems, 5);
  assert.equal(next.tools[0].functionDeclarations[0].parameters.minimum, 0.5);
  assert.equal(next.tools[0].functionDeclarations[0].responseJsonSchema.maximum, 3.5);
  assert.equal(next.generationConfig.responseSchema.minItems, 1);
  assert.deepEqual(next.contents, body.contents);
  assert.deepEqual(next.tools[0].functionDeclarations[0].parameters.default, schema.default);
});

test("Gemini snake-case schema fields normalize only safe numbers and never data keywords", async () => {
  const schema = { max_items: "9007199254740993", min_items: "2", multiple_of: "0.25", maximum: "Infinity",
    properties: { x: { max_length: "3" } }, enum: [{ min_items: "4" }], const: { min_items: "5" }, example: { max_items: "6" } };
  const sent = await capture({ tools: [{ function_declarations: [{ parameters_json_schema: schema }] }], generation_config: { response_json_schema: { min_properties: "1" } } });
  const next = JSON.parse(sent.init.body);
  const fixed = next.tools[0].function_declarations[0].parameters_json_schema;
  assert.equal(fixed.min_items, 2);
  assert.equal(fixed.multiple_of, 0.25);
  assert.equal(fixed.max_items, schema.max_items);
  assert.equal(fixed.maximum, "Infinity");
  assert.deepEqual(fixed.enum, schema.enum);
  assert.deepEqual(fixed.const, schema.const);
  assert.deepEqual(fixed.example, schema.example);
  assert.equal(next.generation_config.response_json_schema.min_properties, 1);
});

test("cc-format Gemini stays Anthropic, and disabling compatibility adds no Antigravity identity", async () => {
  const cc = await capture({ model: "gemini-4-carbon-cc-format", messages: [] }, { path: "/v1/messages" });
  assert.match(cc.init.headers.get("user-agent"), /^claude-cli\//);
  assert.equal(cc.init.headers.get("x-goog-api-client"), null);
  assert.equal(cc.init.headers.get("x-goog-api-key"), null);
  const nativeCc = await capture({ contents: [] }, { path: "/v1beta/models/gemini-4-carbon-cc-format:generateContent" });
  assert.equal(nativeCc.init.headers.get("user-agent"), null, "even an explicitly forced native cc-format route gets no Antigravity identity");
  assert.equal(nativeCc.init.headers.get("x-goog-api-client"), null);
  const off = await capture({ contents: [] }, { antigravity: false });
  assert.equal(off.init.headers.get("user-agent"), null);
  assert.equal(off.init.headers.get("x-goog-api-client"), null);
});

test("Responses and Antigravity header switches are independent", async () => {
  const geminiWithCodexOff = await capture({ contents: [] }, { codex: false });
  assert.match(geminiWithCodexOff.init.headers.get("user-agent"), /^antigravity\/cli\//);
  assert.equal(geminiWithCodexOff.init.headers.get("x-goog-api-client"), "gl-go/1.28.0");

  const responsesWithAntigravityOff = await capture({ model: "gpt-synthetic", input: "hi" }, { path: "/v1/responses", antigravity: false });
  assert.match(responsesWithAntigravityOff.init.headers.get("user-agent"), /^codex_exec\//);
  assert.equal(responsesWithAntigravityOff.init.headers.get("originator"), "codex_exec");
  assert.equal(responsesWithAntigravityOff.init.headers.get("x-goog-api-client"), null);
});

test("encoded Gemini bodies remain untouched, while ordinary generation data is not traversed", async () => {
  const body = { contents: [{ parts: [{ text: "maxItems", data: { maxItems: "5" } }] }], tools: [{ functionDeclarations: [{ parameters: { maxItems: "2" } }] }] };
  const encoded = await capture(body, { headers: { "content-encoding": "gzip" } });
  assert.equal(encoded.init.body, JSON.stringify(body));
  const plain = await capture(body);
  assert.deepEqual(JSON.parse(plain.init.body).contents, body.contents);
});
