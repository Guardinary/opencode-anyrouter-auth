import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { isRecord, positiveId, usableModelKey } from "./safety.mjs";

async function readRelays(signal) {
  const path = join(homedir(), ".config", "anyrouter", "relays.json");
  return JSON.parse(await readFile(path, { encoding: "utf8", signal }));
}

// Both paths have passed trustedURL. Match the complete generation operation,
// not a suffix (e.g. /v1/models/responses is a model detail). The native
// Gemini adapter normalizes v1 to v1beta and removes a trailing slash.
function generationPath(path) {
  if (/^\/v1\/(?:responses|chat\/completions|messages)\/?$/.test(path)) return path;
  if (/^\/v1(?:beta)?\/models\/[^/]+:(?:generateContent|streamGenerateContent)\/?$/.test(path)) {
    return path.replace(/^\/v1\//, "/v1beta/").replace(/\/$/, "");
  }
}

const common = ["accept", "content-type", "content-encoding", "user-agent", "x-session-id"];
const protocolHeaders = {
  chat: ["openai-beta"],
  responses: ["openai-beta", "originator", "x-openai-internal-codex-responses-lite",
    "x-codex-beta-features", "session-id", "thread-id"],
  anthropic: ["x-claude-code-session-id", "anthropic-version", "anthropic-beta",
    "anthropic-dangerous-direct-browser-access", "x-app"],
  gemini: ["x-goog-api-client"],
};

export async function relayRequest(original, target, init, account, protocol, read = readRelays) {
  const request = target instanceof Request ? target : undefined;
  if (account.mode !== "access-token" ||
      (init.method ?? request?.method ?? "GET").toUpperCase() !== "POST") return;
  const path = generationPath(new URL(original).pathname);
  if (!path) return;
  const url = new URL(request ? request.url : target);
  if (!protocol || generationPath(url.pathname) !== path) throw new Error("Unexpected relay operation");

  const rules = await read(init.signal);
  if (!isRecord(rules) || Object.keys(rules).some(id => !id || positiveId(id) !== id)) {
    throw new Error("Expected a map of site UIDs");
  }
  if (!Object.hasOwn(rules, account.userId)) return;
  const rule = rules[account.userId];
  if (!isRecord(rule) || !Object.hasOwn(rule, "origin") || !Object.hasOwn(rule, "key") ||
      Object.keys(rule).length !== 2) throw new Error("Expected only origin and key");
  const { origin, key } = rule;
  const destination = new URL(origin);
  if (destination.protocol !== "https:" || destination.origin !== origin ||
      !usableModelKey(key) || key.trim() !== key || key === account.key) {
    throw new Error("Invalid relay origin or dedicated key");
  }
  destination.pathname = url.pathname;
  for (const [name, value] of url.searchParams) {
    if ((protocol === "gemini" && name === "alt" && value === "sse") ||
        (protocol === "anthropic" && name === "beta" && value === "true")) {
      destination.searchParams.set(name, value);
    } else throw new Error("Unsupported relay query");
  }

  // Never forward the Request object, its credentials or arbitrary init options.
  const headers = new Headers();
  for (const name of [...common, ...protocolHeaders[protocol]]) {
    if (init.headers.has(name)) headers.set(name, init.headers.get(name));
  }
  if (protocol === "gemini") headers.set("x-goog-api-key", key);
  else headers.set("authorization", "Bearer " + key);
  const body = init.body ?? request?.body;
  return { target: destination.href, key, init: {
    method: "POST", headers, body, signal: init.signal, credentials: "omit",
    ...(body instanceof ReadableStream ? { duplex: "half" } : {})
  }};
}
