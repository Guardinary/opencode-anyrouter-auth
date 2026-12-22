// URL classification only. Stream parsing/diagnostics live in response.mjs;
// obsolete retry/error-envelope helpers are deliberately not exported here.
export function protocolOfURL(value) {
  const path = new URL(value instanceof Request ? value.url : String(value)).pathname;
  if (/^\/v1\/responses(?:\/compact)?\/?$/.test(path)) return "responses";
  if (/^\/v1\/chat\/completions\/?$/.test(path)) return "chat";
  if (/^\/v1\/messages\/?$/.test(path)) return "anthropic";
  if (/^\/v1(?:beta)?\/models\/[^/]+:(?:streamGenerateContent|generateContent|countTokens)\/?$/.test(path)) return "gemini";
  return null;
}
