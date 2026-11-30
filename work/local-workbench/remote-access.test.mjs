import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createEngineProxy } from './engine-proxy.mjs';
import { createRemoteAccessGuard } from './remote-access.mjs';

function makeRsaKey(kid) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' };
  return { kid, publicKey, privateKey, jwk };
}

function signJwt(payload, privateKey, { kid, alg = 'RS256' }) {
  const headerB64 = Buffer.from(JSON.stringify({ alg, kid, typ: 'JWT' })).toString('base64url');
  const payloadB64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = crypto.sign('RSA-SHA256', Buffer.from(`${headerB64}.${payloadB64}`), privateKey).toString('base64url');
  return `${headerB64}.${payloadB64}.${signature}`;
}

test('remote access guard: disabled by default and keeps loopback-only behavior', async () => {
  const guard = createRemoteAccessGuard({ env: {} });
  assert.equal(guard.enabled, false);

  const okLocal = await guard.authorize({ headers: { host: '127.0.0.1:43131' } }, 43131);
  assert.equal(okLocal.ok, true);
  assert.equal(okLocal.mode, 'local');

  const badOrigin = await guard.authorize(
    { headers: { host: '127.0.0.1:43131', origin: 'https://evil.example' } },
    43131,
  );
  assert.equal(badOrigin.ok, false);
  assert.equal(badOrigin.status, 403);

  const badHost = await guard.authorize({ headers: { host: 'wb.example.com' } }, 43131);
  assert.equal(badHost.ok, false);
  assert.equal(badHost.status, 403);
});

test('remote access guard: fail-closed when public host lacks CF Access config', () => {
  assert.throws(
    () => createRemoteAccessGuard({ env: { WORKBENCH_PUBLIC_HOST: 'wb.example.com' } }),
    /refusing to start unprotected public host/,
  );
  assert.throws(
    () =>
      createRemoteAccessGuard({
        env: {
          WORKBENCH_PUBLIC_HOST: 'wb.example.com',
          CF_ACCESS_TEAM_DOMAIN: 'https://team.cloudflareaccess.com',
        },
      }),
    /refusing to start unprotected public host/,
  );
  assert.throws(
    () =>
      createRemoteAccessGuard({
        env: {
          WORKBENCH_PUBLIC_HOST: 'http://wb.example.com',
          CF_ACCESS_TEAM_DOMAIN: 'https://team.cloudflareaccess.com',
          CF_ACCESS_AUD: 'aud-1',
        },
      }),
    /Invalid WORKBENCH_PUBLIC_HOST/,
  );
});

test('remote access guard: verifies RS256 JWT, email allowlist, origin, rotation, and rejects bad tokens', async () => {
  const key1 = makeRsaKey('kid-1');
  const key2 = makeRsaKey('kid-2');
  const attackerKey = makeRsaKey('kid-1');
  let activeJwks = { keys: [key1.jwk] };
  let fetchCount = 0;
  let currentMs = 1_800_000_000_000;

  const guard = createRemoteAccessGuard({
    env: {
      WORKBENCH_PUBLIC_HOST: 'wb.example.com',
      CF_ACCESS_TEAM_DOMAIN: 'https://myteam.cloudflareaccess.com',
      CF_ACCESS_AUD: 'aud-abc-123',
      CF_ACCESS_ALLOWED_EMAILS: 'owner@example.com',
    },
    now: () => currentMs,
    fetchJwks: async () => {
      fetchCount++;
      return activeJwks;
    },
  });
  assert.equal(guard.enabled, true);

  const nowSec = Math.floor(currentMs / 1000);
  const validToken = signJwt(
    {
      iss: 'https://myteam.cloudflareaccess.com',
      aud: ['aud-abc-123'],
      exp: nowSec + 3600,
      nbf: nowSec - 10,
      email: 'Owner@Example.com',
      sub: 'user-1',
    },
    key1.privateKey,
    { kid: 'kid-1' },
  );

  // 1) Localhost fallback still works without JWT
  const localRes = await guard.authorize({ headers: { host: '127.0.0.1:43131' } }, 43131);
  assert.equal(localRes.ok, true);
  assert.equal(localRes.mode, 'local');

  // 2) Valid CF Access header + matching HTTPS Origin passes
  const okHeader = await guard.authorize(
    {
      headers: {
        host: 'wb.example.com',
        origin: 'https://wb.example.com',
        'cf-access-jwt-assertion': validToken,
      },
    },
    43131,
  );
  assert.equal(okHeader.ok, true);
  assert.equal(okHeader.mode, 'cf-access');
  assert.equal(okHeader.verified, true);
  assert.equal(okHeader.email, 'owner@example.com');
  assert.equal(fetchCount, 1);

  // 3) Cookie fallback passes (and uses cached JWKS)
  const okCookie = await guard.authorize(
    {
      headers: {
        host: 'wb.example.com',
        cookie: `foo=bar; CF_Authorization=${validToken}`,
      },
    },
    43131,
  );
  assert.equal(okCookie.ok, true);
  assert.equal(fetchCount, 1);

  // 4) Missing JWT -> 401
  const missing = await guard.authorize({ headers: { host: 'wb.example.com' } }, 43131);
  assert.equal(missing.ok, false);
  assert.equal(missing.status, 401);
  assert.equal(missing.code, 'CF_ACCESS_REQUIRED');

  // 5) Bad Origin -> 403
  const badOrigin = await guard.authorize(
    {
      headers: {
        host: 'wb.example.com',
        origin: 'http://wb.example.com',
        'cf-access-jwt-assertion': validToken,
      },
    },
    43131,
  );
  assert.equal(badOrigin.ok, false);
  assert.equal(badOrigin.status, 403);
  assert.equal(badOrigin.code, 'REMOTE_ORIGIN_NOT_ALLOWED');

  // 6) Forged signature -> 401
  const forged = signJwt(
    {
      iss: 'https://myteam.cloudflareaccess.com',
      aud: ['aud-abc-123'],
      exp: nowSec + 3600,
      email: 'owner@example.com',
    },
    attackerKey.privateKey,
    { kid: 'kid-1' },
  );
  const forgedRes = await guard.authorize(
    { headers: { host: 'wb.example.com', 'cf-access-jwt-assertion': forged } },
    43131,
  );
  assert.equal(forgedRes.ok, false);
  assert.equal(forgedRes.status, 401);
  assert.equal(forgedRes.code, 'CF_ACCESS_INVALID_SIG');

  // 7) Wrong email (even with valid signature) -> 403
  const wrongEmail = signJwt(
    {
      iss: 'https://myteam.cloudflareaccess.com',
      aud: ['aud-abc-123'],
      exp: nowSec + 3600,
      email: 'stranger@example.com',
    },
    key1.privateKey,
    { kid: 'kid-1' },
  );
  const wrongEmailRes = await guard.authorize(
    { headers: { host: 'wb.example.com', 'cf-access-jwt-assertion': wrongEmail } },
    43131,
  );
  assert.equal(wrongEmailRes.ok, false);
  assert.equal(wrongEmailRes.status, 403);
  assert.equal(wrongEmailRes.code, 'CF_ACCESS_EMAIL_FORBIDDEN');

  // 8) Wrong AUD -> 401
  const wrongAud = signJwt(
    {
      iss: 'https://myteam.cloudflareaccess.com',
      aud: ['aud-other'],
      exp: nowSec + 3600,
      email: 'owner@example.com',
    },
    key1.privateKey,
    { kid: 'kid-1' },
  );
  const wrongAudRes = await guard.authorize(
    { headers: { host: 'wb.example.com', 'cf-access-jwt-assertion': wrongAud } },
    43131,
  );
  assert.equal(wrongAudRes.ok, false);
  assert.equal(wrongAudRes.status, 401);
  assert.equal(wrongAudRes.code, 'CF_ACCESS_INVALID_AUD');

  // 9) Expired JWT -> 401
  const expired = signJwt(
    {
      iss: 'https://myteam.cloudflareaccess.com',
      aud: ['aud-abc-123'],
      exp: nowSec - 120,
      email: 'owner@example.com',
    },
    key1.privateKey,
    { kid: 'kid-1' },
  );
  const expiredRes = await guard.authorize(
    { headers: { host: 'wb.example.com', 'cf-access-jwt-assertion': expired } },
    43131,
  );
  assert.equal(expiredRes.ok, false);
  assert.equal(expiredRes.status, 401);
  assert.equal(expiredRes.code, 'CF_ACCESS_EXPIRED');

  // 10) Key rotation: unknown kid triggers JWKS refresh and succeeds
  activeJwks = { keys: [key1.jwk, key2.jwk] };
  currentMs += 31_000;
  const rotatedToken = signJwt(
    {
      iss: 'https://myteam.cloudflareaccess.com',
      aud: ['aud-abc-123'],
      exp: Math.floor(currentMs / 1000) + 3600,
      email: 'owner@example.com',
    },
    key2.privateKey,
    { kid: 'kid-2' },
  );
  const rotatedRes = await guard.authorize(
    { headers: { host: 'wb.example.com', 'cf-access-jwt-assertion': rotatedToken } },
    43131,
  );
  assert.equal(rotatedRes.ok, true);
  assert.equal(fetchCount, 2);
});

test('engine proxy: allows verified CF Access remote host and blocks unverified public host', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-cf-proxy-'));
  const engine = await new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/api/v1/snapshot') return res.end(JSON.stringify({ source: 'live', positions: [] }));
      if (req.url === '/api/v1/control/pause') return res.end(JSON.stringify({ controlAuditId: 9, status: 'SUCCEEDED' }));
      res.statusCode = 404;
      res.end('{}');
    });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port }));
  });

  const proxy = createEngineProxy({
    env: {
      TRADE_ENGINE_API_URL: `http://127.0.0.1:${engine.port}`,
      TRADE_ENGINE_API_TOKEN: 'test-token',
      TRADE_ENGINE_DB_PATH: path.join(tmp, 'missing.sqlite'),
      TRADE_ENGINE_CONFIG: path.join(tmp, 'missing.json'),
    },
    repoRoot: tmp,
  });

  function runProxy(method, pathname, headers, body, authContext) {
    return new Promise((resolve) => {
      const req = new (class extends http.IncomingMessage {})();
      req.method = method;
      req.url = pathname;
      req.headers = headers;
      const chunks = [];
      let statusCode = 200;
      const res = {
        writableEnded: false,
        writeHead(code) {
          statusCode = code;
        },
        end(data) {
          if (data) chunks.push(Buffer.from(data));
          res.writableEnded = true;
          resolve({ statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
        },
      };
      void proxy.handle(req, res, new URL(`https://wb.example.com${pathname}`), authContext);
      if (body !== undefined) {
        req.emit('data', Buffer.from(body));
      }
      req.emit('end');
    });
  }

  try {
    // Unverified remote host MUST be rejected
    const blocked = await runProxy('GET', '/api/engine/snapshot', { host: 'wb.example.com' }, undefined, null);
    assert.equal(blocked.statusCode, 403);
    assert.equal(blocked.body.error.code, 'LOCAL_HOST_ONLY');

    // Verified CF Access context succeeds for reads and control writes
    const cfAuth = { ok: true, mode: 'cf-access', verified: true, host: 'wb.example.com', email: 'owner@example.com' };
    const snap = await runProxy('GET', '/api/engine/snapshot', { host: 'wb.example.com' }, undefined, cfAuth);
    assert.equal(snap.statusCode, 200);
    assert.equal(snap.body.source, 'live');

    const nonceRes = await runProxy(
      'GET',
      '/api/engine/control-nonce',
      { host: 'wb.example.com', 'sec-fetch-site': 'same-origin' },
      undefined,
      cfAuth,
    );
    assert.equal(nonceRes.statusCode, 200);
    const { nonce } = nonceRes.body;

    const paused = await runProxy(
      'POST',
      '/api/engine/control/pause',
      {
        host: 'wb.example.com',
        'content-type': 'application/json',
        'x-control-token': nonce,
        'x-idempotency-key': 'cf-remote-pause-1',
      },
      JSON.stringify({ reason: 'REMOTE_TEST' }),
      cfAuth,
    );
    assert.equal(paused.statusCode, 200);
    assert.equal(paused.body.controlAuditId, 9);
  } finally {
    engine.srv.closeAllConnections?.();
    await new Promise((resolve) => engine.srv.close(() => resolve()));
  }
});
