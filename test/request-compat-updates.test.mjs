import assert from "node:assert/strict";
import test from "node:test";
import { prepareRequest } from "../lib/request.mjs";
import { createProvider } from "../lib/provider.mjs";

const message = { type: "message", id: "msg-old", role: "user", content: [{ type: "input_text", text: "hello" }] };
const prepare = (body, path = "/responses") => prepareRequest(`https://anyrouter.top/v1${path}`, { method: "POST", body: JSON.stringify(body) });

test("complete custom tool history and additional tool definitions replay inline without changing associations", async () => {
  const input = [message,
    { type: "custom_tool_call", id: "tool-old", call_id: "call-1", name: "shell", input: "ls" },
    { type: "custom_tool_call_output", id: "result-old", call_id: "call-1", output: "synthetic result" },
    { type: "additional_tools", id: "tools-old", tools: [{ type: "function", name: "synthetic", parameters: {} }] },
  ];
  const result = JSON.parse((await prepare({ input })).body);
  assert.ok(result.input.every(item => !Object.hasOwn(item, "id")));
  assert.deepEqual(result.input.slice(1), input.slice(1).map(({ id, ...rest }) => rest));
  assert.equal(result.store, false);
  assert.equal(input[1].id, "tool-old");
});

test("plain server references block inline replay and unknown custom fields are preserved", async () => {
  const input = [{ id: "server-ref" }, message];
  const result = JSON.parse((await prepare({ input })).body);
  assert.deepEqual(result.input, input);
  assert.equal(Object.hasOwn(result, "store"), false);
  for (const item of [
    { type: "custom_tool_call", id: "opaque", call_id: "1", name: "shell", input: "ls", encrypted: "signed" },
    { type: "custom_tool_call_output", id: "opaque", call_id: "1", output: "data", signature: "signed" },
    { type: "additional_tools", id: "opaque", tools: [null] },
  ]) assert.deepEqual(JSON.parse((await prepare({ input: [item] })).body).input, [item]);
});

test("compact rewrites complete history without store injection and keeps its exact destination", async () => {
  let sent;
  const hooks = await createProvider({}, {}, { fetchImpl: async (url, init) => { sent = { url, init }; return Response.json({ output: [] }); } });
  const loader = await hooks.auth.loader(async () => ({ type: "api", key: "sk-synthetic-compact" }));
  const result = await loader.fetch("https://anyrouter.top/v1/responses/compact", { method: "POST", body: JSON.stringify({ model: "gpt-synthetic", input: [message] }) });
  assert.equal(result.status, 200);
  assert.equal(String(sent.url), "https://anyrouter.top/v1/responses/compact");
  assert.equal(Object.hasOwn(JSON.parse(sent.init.body), "store"), false);
  assert.equal(Object.hasOwn(JSON.parse(sent.init.body).input[0], "id"), false);
  assert.equal(sent.init.headers.get("originator"), "codex_exec");
});

test("non-strict tool required cleanup touches declared schema paths only", async () => {
  const schema = { type: "object", properties: { a: { type: "string" }, nested: { type: "object", properties: { b: {} }, required: ["missing"] } }, required: ["a", "missing"], default: { required: ["data"] } };
  const body = { input: "hi", tools: [{ type: "function", name: "synthetic", parameters: schema }, { type: "function", name: "strict", strict: true, parameters: schema }] };
  const next = JSON.parse((await prepare(body)).body);
  assert.deepEqual(next.tools[0].parameters.required, ["a"]);
  assert.equal(Object.hasOwn(next.tools[0].parameters.properties.nested, "required"), false);
  assert.deepEqual(next.tools[0].parameters.default, schema.default);
  assert.deepEqual(next.tools[1], body.tools[1]);
  assert.equal(Object.hasOwn(next, "store"), false);
  const dynamic = { tools: [{ type: "function", parameters: { properties: {}, additionalProperties: true, required: ["dynamic"] } }] };
  assert.deepEqual(JSON.parse((await prepare(dynamic)).body), dynamic);
});
