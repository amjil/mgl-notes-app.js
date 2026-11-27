import { after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

function memoryStorage() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
    clear: () => m.clear(),
  };
}

globalThis.localStorage = memoryStorage();
globalThis.sessionStorage = memoryStorage();
globalThis.location = { origin: 'http://localhost:5180', pathname: '/' };

const auth = await import('../src/api/auth.js');
const session = await import('../src/session.js');

const realFetch = globalThis.fetch;
let calls;
let responder;

function json(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  calls = [];
  responder = () => json(200, { ok: true });
  globalThis.fetch = async (url, init) => {
    const call = {
      path: new URL(url).pathname,
      method: init.method,
      body: init.body ? JSON.parse(init.body) : undefined,
      auth: init.headers.Authorization,
    };
    calls.push(call);
    return responder(call);
  };
});

after(() => {
  globalThis.fetch = realFetch;
});

test('pkceChallenge matches the RFC 7636 test vector', async () => {
  const challenge = await auth.pkceChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk');
  assert.equal(challenge, 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
});

test('startOidcLogin posts challenge + redirect_uri and stores state/verifier', async () => {
  responder = () => json(200, { ok: true, authorize_url: 'http://id/authorize?x=1', state: 'S1', expires_in: 600 });
  const url = await auth.startOidcLogin();
  assert.equal(url, 'http://id/authorize?x=1');
  assert.equal(calls[0].path, '/api/auth/oidc/start');
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].auth, undefined);
  assert.equal(calls[0].body.redirect_uri, 'http://localhost:5180/#/login');

  const pending = JSON.parse(sessionStorage.getItem('mgl.oidc'));
  assert.equal(pending.state, 'S1');
  assert.equal(await auth.pkceChallenge(pending.verifier), calls[0].body.code_challenge);
});

test('finishOidcLogin exchanges, stores the session and clears the verifier', async () => {
  sessionStorage.setItem('mgl.oidc', JSON.stringify({ state: 'S2', verifier: 'V2' }));
  responder = () => json(200, { ok: true, token: 'tok', user: { id: 'u1', email: 'a@b.c' } });
  const user = await auth.finishOidcLogin({ state: 'S2', status: 'ok', result: 'ok' });
  assert.equal(user.id, 'u1');
  assert.deepEqual(calls[0].body, { state: 'S2', code_verifier: 'V2' });
  assert.equal(session.token(), 'tok');
  assert.equal(session.currentUser().id, 'u1');
  assert.equal(sessionStorage.getItem('mgl.oidc'), null);
});

test('finishOidcLogin rejects a state that was not started here', async () => {
  sessionStorage.setItem('mgl.oidc', JSON.stringify({ state: 'mine', verifier: 'V' }));
  await assert.rejects(
    auth.finishOidcLogin({ state: 'other', status: 'ok' }),
    (e) => e.code === 'invalid_state',
  );
  assert.equal(calls.length, 0);
  assert.equal(session.token(), null);
});

test('finishOidcLogin surfaces the browser-side error code without exchanging', async () => {
  sessionStorage.setItem('mgl.oidc', JSON.stringify({ state: 'S3', verifier: 'V' }));
  await assert.rejects(
    auth.finishOidcLogin({ state: 'S3', status: 'error', result: 'registration_closed' }),
    (e) => e.code === 'registration_closed',
  );
  assert.equal(calls.length, 0);
  assert.equal(sessionStorage.getItem('mgl.oidc'), null);
});

for (const [status, body, code] of [
  [401, { error: 'login failed', code: 'email_taken' }, 'email_taken'],
  [404, { error: 'unknown' }, 'invalid_state'],
  [410, { error: 'expired', code: 'expired' }, 'expired'],
]) {
  test(`finishOidcLogin maps exchange ${status} to ${code}`, async () => {
    sessionStorage.setItem('mgl.oidc', JSON.stringify({ state: 'S4', verifier: 'V' }));
    responder = () => json(status, body);
    await assert.rejects(
      auth.finishOidcLogin({ state: 'S4', status: 'ok', result: 'ok' }),
      (e) => e.code === code,
    );
    assert.equal(session.token(), null);
    assert.equal(sessionStorage.getItem('mgl.oidc'), null);
  });
}

test('finishOidcLogin keeps polling while the server answers 202 pending', async () => {
  sessionStorage.setItem('mgl.oidc', JSON.stringify({ state: 'S5', verifier: 'V' }));
  let n = 0;
  responder = () => {
    n += 1;
    return n < 2
      ? json(202, { ok: false, pending: true })
      : json(200, { ok: true, token: 't5', user: { id: 'u5' } });
  };
  const user = await auth.finishOidcLogin({ state: 'S5', status: 'ok', result: 'ok' });
  assert.equal(user.id, 'u5');
  assert.equal(n, 2);
});

test('oidcConfig reports disabled on 503 and enabled otherwise', async () => {
  responder = () => json(503, { error: 'mgl id login is disabled' });
  assert.equal(await auth.oidcConfig(), false);
  responder = () => json(200, { ok: true, enabled: true, provider: 'mgl_id' });
  assert.equal(await auth.oidcConfig(), true);
});

test('finishOidcLogin keeps pending verifier on transient network error', async () => {
  sessionStorage.setItem('mgl.oidc', JSON.stringify({ state: 'S6', verifier: 'V6' }));
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new TypeError('Failed to fetch'); };
  try {
    await assert.rejects(
      auth.finishOidcLogin({ state: 'S6', status: 'ok', result: 'ok' }),
      (e) => e.network === true,
    );
    assert.deepEqual(JSON.parse(sessionStorage.getItem('mgl.oidc')), { state: 'S6', verifier: 'V6' });
  } finally {
    globalThis.fetch = prevFetch;
  }
});
