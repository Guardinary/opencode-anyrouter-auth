import assert from 'node:assert/strict';
import test from 'node:test';
import { createProvider } from '../lib/provider.mjs';
import { createSiteClient } from '../lib/site-client.mjs';

const origin = 'https://anyrouter.top';
const pat = `nap_${'SyntheticImport'.padEnd(43, 'x')}`;
const rawKey = 'synthetic-import-model-key';
const row = (id = 7, extra = {}) => ({ id, user_id: 41, status: 1, expired_time: -1, unlimited_quota: true, key: 'abcd****xyz', ...extra });
const reply = data => Response.json({ success: true, data });
const list = (items, total = items.length) => reply({ page: 1, page_size: 100, total, items });
const denied = () => Response.json({ success: false, code: 'ACCESS_TOKEN_SCOPE_DENIED', message: pat }, { status: 403 });
async function connect(steps, extra = {}) {
  const requests = [];
  const hooks = await createProvider({}, {}, { fetchImpl: async (url, init) => {
    const u = new URL(url);
    requests.push(`${init.method} ${u.pathname}${u.search}`);
    assert.equal(u.origin, origin);
    assert.equal(init.redirect, 'manual');
    assert.equal(init.headers.get('authorization'), `Bearer ${pat}`);
    assert.equal(init.headers.get('cookie'), null);
    assert.equal(init.headers.get('new-api-user'), null);
    if (init.method === 'POST') assert.equal(init.body, '{}');
    const response = steps.shift();
    assert.ok(response, 'unexpected request');
    return response;
  } });
  const flow = await hooks.auth.methods[3].authorize({ accessToken: pat, importModelKey: 'yes', ...extra });
  return { result: typeof flow.callback === 'function' ? await flow.callback() : flow, requests };
}
const discover = 'GET /api/token/?p=1&page_size=100';

test('explicit PAT import reads one selected full Key and keeps it separate from the PAT', async () => {
  const { result, requests } = await connect([reply({ id: 41 }), list([row(), row(8, { status: 2 })]), reply({ key: rawKey })]);
  assert.equal(result.type, 'success', result.error);
  assert.equal(result.access, `sk-${rawKey}`);
  const saved = JSON.parse(result.refresh);
  assert.equal(saved.keyId, '7');
  assert.equal(saved.browserAccessToken, pat);
  assert.equal(saved.key, undefined);
  assert.deepEqual(requests, ['GET /api/user/self', discover, 'POST /api/token/7/key']);
});

test('an explicitly selected existing Key ID is verified before the one reveal', async () => {
  const { result, requests } = await connect([reply({ id: 41 }), reply(row(8)), reply({ key: rawKey })], { importModelKey: 'by-id', keyId: '8' });
  assert.equal(result.type, 'success', result.error);
  assert.equal(JSON.parse(result.refresh).keyId, '8');
  assert.deepEqual(requests, ['GET /api/user/self', 'GET /api/token/8', 'POST /api/token/8/key']);
});

test('advanced PAT import requires an explicit positive Key ID before any request', async () => {
  const { result, requests } = await connect([], { importModelKey: 'by-id' });
  assert.equal(result.type, 'failed');
  assert.match(result.error, /必须填写.*Key ID/);
  assert.deepEqual(requests, []);
});

for (const [name, response, error] of [
  ['many', () => list([row(), row(8)]), /7.*8/],
  ['foreign', () => list([row(7, { user_id: 42 })]), /身份/],
  ['truncated', () => list([row()], 101), /不完整/],
  ['unscoped', denied, /api_key:read/],
]) test(`PAT import ${name} never sends a reveal`, async () => {
  const { result, requests } = await connect([reply({ id: 41 }), response()]);
  assert.equal(result.type, 'failed');
  assert.match(result.error, error);
  assert.doesNotMatch(result.error, /abcd|SyntheticImport/);
  assert.deepEqual(requests, ['GET /api/user/self', discover]);
});

test('denied reveal reports the exact scope and neither retries nor saves a Key', async () => {
  const { result, requests } = await connect([reply({ id: 41 }), list([row()]), denied()]);
  assert.equal(result.type, 'failed');
  assert.match(result.error, /api_key:reveal/);
  assert.equal(result.error.includes(pat), false);
  assert.deepEqual(requests, ['GET /api/user/self', discover, 'POST /api/token/7/key']);
});

test('PAT-only default and normal site operations cannot reveal a Key', async () => {
  const { result, requests } = await connect([reply({ id: 41 })], { importModelKey: undefined });
  assert.equal(result.access, 'anyrouter');
  assert.deepEqual(requests, ['GET /api/user/self']);
  const op = createSiteClient({ fetchImpl: async () => assert.fail('secret route must not run') }).openSession({ siteURL: origin, browserAccessToken: pat });
  try {
    await assert.rejects(op.request('/api/token/7/key', { body: {} }), /只支持|不支持/);
    await assert.rejects(op.importPatKey('7'), /未授权/);
  } finally { op.close(); }
});
