import assert from 'node:assert/strict';
import test from 'node:test';
import { createProvider } from '../lib/provider.mjs';
import { createSiteClient } from '../lib/site-client.mjs';
import { readAccount, saveAccount, usageAccount } from '../lib/accounts.mjs';

const now = 1800000000000;
const jwt = `header.${Buffer.from(JSON.stringify({ exp: now / 1000 + 30 })).toString('base64url')}.signature`;
const pat = `nap_${'SyntheticBinding'.padEnd(43, 'x')}`;
const key = 'sk-synthetic-binding-model';
const origin = 'https://anyrouter.top';
const json = data => Response.json({ success: true, data });

async function setup({ patUid = 41, patRefused = false } = {}) {
  let time = now;
  const requests = [];
  const fetchImpl = async (url, init) => {
    const u = new URL(url), auth = init.headers.get('authorization');
    requests.push([u.pathname, auth]);
    assert.equal(u.origin, origin);
    assert.equal(init.headers.get('cookie'), null);
    if (u.pathname === '/v1/responses') {
      assert.equal(auth, `Bearer ${key}`);
      return json({ output: [] });
    }
    if (u.pathname === '/api/user/self') {
      assert.ok([`Bearer ${jwt}`, `Bearer ${pat}`].includes(auth));
      if (auth === `Bearer ${pat}` && patRefused && time > now) return Response.json({ success: false, code: 'ACCESS_TOKEN_EXPIRED' }, { status: 401 });
      return json({ id: auth === `Bearer ${pat}` ? patUid : 41, quota: 500000, used_quota: 0 });
    }
    assert.equal(u.pathname, '/api/log/self');
    assert.equal(auth, `Bearer ${pat}`);
    return json({ page: 1, page_size: 100, total: 0, items: [] });
  };
  const hooks = await createProvider({ client: { auth: { set: async () => assert.fail('read-only PAT must not replace credentials or cookie state') } } }, {}, {
    now: () => time, fetchImpl,
  });
  const site = createSiteClient({ now: () => time, fetchImpl });
  // The handoff paste entry is gone: build the owned session directly, then bind
  // the usage PAT exactly as finishLogin does (separate authenticated self).
  const base = { mode: 'session', site: 'top', siteURL: origin, apiBase: `${origin}/v1`, key, keyId: '', userId: '41', username: 'fixture', password: '', session: '', accessToken: '', headers: '', checkinEnabled: false, browserAccessToken: jwt, usagePat: pat, loginGeneration: 'synthetic-pat-binding' };
  let result;
  try {
    const profile = await site.profile(base);
    const state = { ...base, ...profile.account, key, keyId: '', usagePat: pat };
    const binding = site.openSession(usageAccount(state));
    try { await binding.self(); } finally { binding.close(); }
    const { type: _type, ...record } = saveAccount(state, {}, time);
    result = { type: 'success', ...record };
  } catch (error) {
    result = { type: 'failed', error: error.message };
  }
  return { hooks, requests, result, advance: ms => { time += ms; }, auth: async () => ({ ...result, type: 'oauth' }) };
}

test('bound PAT continues daily reads after the sign-in JWT expires without replacing it', async () => {
  const h = await setup();
  assert.equal(h.result.type, 'success');
  assert.deepEqual(h.requests, [['/api/user/self', `Bearer ${jwt}`], ['/api/user/self', `Bearer ${pat}`]]);
  const account = readAccount(await h.auth(), {}, now);
  assert.equal(account.browserAccessToken, jwt);
  assert.equal(account.usagePat, pat);
  h.advance(31000);
  const usage = await h.hooks.auth.usage(h.auth);
  assert.equal(usage.balance, '$1.00');
  assert.match(usage.windows.at(-1).display, /\$0\.00/);
  const before = h.requests.length;
  assert.equal((await h.hooks.auth.checkin(h.auth)).outcome, 'ineligible');
  assert.equal(h.requests.length, before, 'an expired JWT never becomes a PAT check-in');
  const loader = await h.hooks.auth.loader(h.auth);
  assert.equal((await loader.fetch(`${origin}/v1/responses`, { method: 'POST', body: '{}' })).status, 200);
  assert.deepEqual(h.requests.slice(2), [['/api/user/self', `Bearer ${pat}`], ['/api/log/self', `Bearer ${pat}`], ['/v1/responses', `Bearer ${key}`]]);
});

test('PAT binding refuses a different verified UID and never returns credentials', async () => {
  const h = await setup({ patUid: 42 });
  assert.equal(h.result.type, 'failed');
  assert.match(h.result.error, /用户 ID 不一致/);
  assert.equal(JSON.stringify(h.result).includes(pat), false);
  assert.equal(h.result.refresh, undefined);
});

test('a rejected bound PAT never silently falls back to a still-valid login JWT', async () => {
  const h = await setup({ patRefused: true });
  assert.equal(h.result.type, 'success');
  h.advance(1000);
  const quota = await h.hooks.auth.usage(h.auth);
  assert.match(quota.error, /PAT|个人访问令牌/);
  assert.equal(quota.signIn, 'kept');
  assert.deepEqual(h.requests.slice(2), [['/api/user/self', `Bearer ${pat}`]]);
});
