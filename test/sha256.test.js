import { test } from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { sha256 } from '../src/api/sha256.js';

const hex = (bytes) => Buffer.from(bytes).toString('hex');

test('sha256 matches known vectors', () => {
  assert.equal(
    hex(sha256(new TextEncoder().encode(''))),
    'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  );
  assert.equal(
    hex(sha256(new TextEncoder().encode('abc'))),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  );
});

test('sha256 matches crypto.subtle for PKCE-sized and multi-block inputs', async () => {
  for (const len of [0, 1, 43, 55, 56, 63, 64, 65, 119, 120, 128, 1000]) {
    const input = new Uint8Array(len).map((_, i) => (i * 31 + 7) & 0xff);
    const expected = new Uint8Array(await webcrypto.subtle.digest('SHA-256', input));
    assert.equal(hex(sha256(input)), hex(expected), `length ${len}`);
  }
});

test('sha256 matches RFC 7636 PKCE challenge', () => {
  const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
  const digest = sha256(new TextEncoder().encode(verifier));
  const b64url = Buffer.from(digest).toString('base64url');
  assert.equal(b64url, 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
});
