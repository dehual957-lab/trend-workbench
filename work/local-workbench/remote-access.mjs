/**
 * 远程访问门禁（Cloudflare Tunnel + Cloudflare Access 纵深防御）。
 *
 * 默认关闭：不配置 WORKBENCH_PUBLIC_HOST 时，服务保持 100% 本机回环行为。
 * 开启远程域名时强制要求同时配置 CF_ACCESS_TEAM_DOMAIN 与 CF_ACCESS_AUD，
 * 拒绝任何未携带合法 Cloudflare Access RS256 JWT 的远程请求（Fail-Closed）。
 */
import crypto from 'node:crypto';

const PUBLIC_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const DEFAULT_JWKS_TTL_MS = 10 * 60 * 1000;
const DEFAULT_REFRESH_COOLDOWN_MS = 30 * 1000;
const DEFAULT_CLOCK_SKEW_SEC = 60;

function normalizePublicHost(raw) {
  const value = String(raw ?? '').trim().toLowerCase();
  if (!value) return null;
  if (
    value.includes('://') ||
    value.includes('/') ||
    value.includes(':') ||
    value.includes('*') ||
    /\s/.test(value) ||
    value === 'localhost' ||
    value === '127.0.0.1' ||
    !PUBLIC_HOST_RE.test(value)
  ) {
    throw new Error(`Invalid WORKBENCH_PUBLIC_HOST: ${raw}`);
  }
  return value;
}

function normalizeTeamDomain(raw) {
  const trimmed = String(raw ?? '').trim().replace(/\/+$/, '');
  if (!trimmed) return null;
  const candidate = trimmed.includes('://') ? trimmed : `https://${trimmed}`;
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error(`Invalid CF_ACCESS_TEAM_DOMAIN: ${raw}`);
  }
  if (parsed.protocol !== 'https:' || (parsed.pathname && parsed.pathname !== '/') || parsed.search || parsed.hash) {
    throw new Error(`Invalid CF_ACCESS_TEAM_DOMAIN (must be https://<team>.cloudflareaccess.com): ${raw}`);
  }
  return parsed.origin.toLowerCase();
}

function parseCsvSet(raw, { lowercase = false } = {}) {
  const set = new Set();
  for (const part of String(raw ?? '').split(',')) {
    const item = part.trim();
    if (!item) continue;
    set.add(lowercase ? item.toLowerCase() : item);
  }
  return set;
}

function decodeBase64UrlJson(segment) {
  try {
    const text = Buffer.from(segment, 'base64url').toString('utf8');
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function extractCfAccessJwt(headers = {}) {
  const direct = headers['cf-access-jwt-assertion'];
  if (typeof direct === 'string' && direct.trim()) return direct.trim();
  const cookieHeader = headers.cookie;
  if (typeof cookieHeader !== 'string' || !cookieHeader) return null;
  for (const pair of cookieHeader.split(';')) {
    const index = pair.indexOf('=');
    if (index <= 0) continue;
    const name = pair.slice(0, index).trim();
    if (name === 'CF_Authorization') {
      const value = pair.slice(index + 1).trim();
      if (value) return value;
    }
  }
  return null;
}

async function defaultFetchJwks(certsUrl) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8_000);
  try {
    const response = await fetch(certsUrl, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`CF Access certs HTTP ${response.status}`);
    }
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

function parseJwks(payload) {
  const keys = new Map();
  if (!payload || !Array.isArray(payload.keys)) return keys;
  for (const jwk of payload.keys) {
    if (!jwk || typeof jwk !== 'object' || jwk.kty !== 'RSA' || typeof jwk.kid !== 'string' || !jwk.kid) continue;
    try {
      const keyObj = crypto.createPublicKey({ key: jwk, format: 'jwk' });
      keys.set(jwk.kid, keyObj);
    } catch {
      // 跳过格式异常的单条 JWK，不影响其他有效公钥
    }
  }
  return keys;
}

export function createRemoteAccessGuard(options = {}) {
  const env = options.env ?? process.env;
  const argv = options.argv ?? [];
  const publicHostFlagIndex = argv.indexOf('--public-host');
  const rawPublicHost =
    options.publicHost ??
    (publicHostFlagIndex >= 0 ? argv[publicHostFlagIndex + 1] : null) ??
    env.WORKBENCH_PUBLIC_HOST ??
    '';

  const publicHost = normalizePublicHost(rawPublicHost);
  if (!publicHost) {
    return {
      enabled: false,
      publicHost: null,
      publicOrigin: null,
      authorize: async (req, port) => authorizeLocalOnly(req, port),
    };
  }

  const teamDomain = normalizeTeamDomain(
    options.teamDomain ?? env.WORKBENCH_CF_ACCESS_TEAM_DOMAIN ?? env.CF_ACCESS_TEAM_DOMAIN ?? '',
  );
  const audTags = parseCsvSet(options.aud ?? env.WORKBENCH_CF_ACCESS_AUD ?? env.CF_ACCESS_AUD ?? '');
  const allowedEmails = parseCsvSet(
    options.allowedEmails ?? env.WORKBENCH_CF_ACCESS_ALLOWED_EMAILS ?? env.CF_ACCESS_ALLOWED_EMAILS ?? '',
    { lowercase: true },
  );

  if (!teamDomain || audTags.size === 0) {
    throw new Error(
      'WORKBENCH_PUBLIC_HOST is set without CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_AUD; refusing to start unprotected public host.',
    );
  }

  const publicOrigin = `https://${publicHost}`;
  const certsUrl = `${teamDomain}/cdn-cgi/access/certs`;
  const fetchJwks = options.fetchJwks ?? defaultFetchJwks;
  const now = options.now ?? (() => Date.now());
  const jwksTtlMs = options.jwksTtlMs ?? DEFAULT_JWKS_TTL_MS;
  const refreshCooldownMs = options.refreshCooldownMs ?? DEFAULT_REFRESH_COOLDOWN_MS;
  const clockSkewSec = options.clockSkewSec ?? DEFAULT_CLOCK_SKEW_SEC;

  let cachedKeys = new Map();
  let cachedAtMs = 0;
  let lastForceRefreshMs = 0;
  let inFlightRefresh = null;

  async function refreshJwks() {
    if (inFlightRefresh) return inFlightRefresh;
    inFlightRefresh = (async () => {
      const data = await fetchJwks(certsUrl);
      const parsed = parseJwks(data);
      if (parsed.size === 0) {
        throw new Error('CF Access JWKS returned no usable RSA keys');
      }
      cachedKeys = parsed;
      cachedAtMs = now();
      return cachedKeys;
    })().finally(() => {
      inFlightRefresh = null;
    });
    return inFlightRefresh;
  }

  async function getKey(kid) {
    const currentMs = now();
    const expired = cachedKeys.size === 0 || currentMs - cachedAtMs >= jwksTtlMs;
    if (expired) {
      await refreshJwks();
    }
    let key = cachedKeys.get(kid);
    if (!key && currentMs - lastForceRefreshMs >= refreshCooldownMs) {
      lastForceRefreshMs = currentMs;
      await refreshJwks();
      key = cachedKeys.get(kid);
    }
    return key ?? null;
  }

  async function verifyCfJwt(token) {
    const parts = token.split('.');
    if (parts.length !== 3 || parts.some((part) => !part)) {
      return { ok: false, status: 401, code: 'CF_ACCESS_INVALID_JWT', error: 'Invalid Cloudflare Access token' };
    }
    const [headerB64, payloadB64, sigB64] = parts;
    const header = decodeBase64UrlJson(headerB64);
    const payload = decodeBase64UrlJson(payloadB64);
    if (!header || !payload || header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid) {
      return { ok: false, status: 401, code: 'CF_ACCESS_INVALID_JWT', error: 'Unsupported or malformed Access token' };
    }

    const iss = typeof payload.iss === 'string' ? payload.iss.replace(/\/+$/, '').toLowerCase() : '';
    if (iss !== teamDomain) {
      return { ok: false, status: 401, code: 'CF_ACCESS_INVALID_ISS', error: 'Access token issuer mismatch' };
    }

    const audList = Array.isArray(payload.aud)
      ? payload.aud
      : typeof payload.aud === 'string'
        ? [payload.aud]
        : [];
    if (!audList.some((aud) => typeof aud === 'string' && audTags.has(aud))) {
      return { ok: false, status: 401, code: 'CF_ACCESS_INVALID_AUD', error: 'Access token audience mismatch' };
    }

    const nowSec = Math.floor(now() / 1000);
    if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp) || nowSec >= payload.exp + clockSkewSec) {
      return { ok: false, status: 401, code: 'CF_ACCESS_EXPIRED', error: 'Access token expired' };
    }
    if (payload.nbf !== undefined) {
      if (typeof payload.nbf !== 'number' || !Number.isFinite(payload.nbf) || nowSec + clockSkewSec < payload.nbf) {
        return { ok: false, status: 401, code: 'CF_ACCESS_NOT_YET_VALID', error: 'Access token not yet valid' };
      }
    }

    let publicKey;
    try {
      publicKey = await getKey(header.kid);
    } catch {
      return { ok: false, status: 503, code: 'CF_ACCESS_CERTS_UNAVAILABLE', error: 'Unable to fetch Cloudflare Access keys' };
    }
    if (!publicKey) {
      return { ok: false, status: 401, code: 'CF_ACCESS_UNKNOWN_KID', error: 'Unknown Cloudflare Access signing key' };
    }

    let signature;
    try {
      signature = Buffer.from(sigB64, 'base64url');
    } catch {
      return { ok: false, status: 401, code: 'CF_ACCESS_INVALID_SIG', error: 'Invalid Access token signature encoding' };
    }
    const verified = crypto.verify('RSA-SHA256', Buffer.from(`${headerB64}.${payloadB64}`), publicKey, signature);
    if (!verified) {
      return { ok: false, status: 401, code: 'CF_ACCESS_INVALID_SIG', error: 'Invalid Cloudflare Access signature' };
    }

    const email = typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : null;
    if (allowedEmails.size > 0 && (!email || !allowedEmails.has(email))) {
      return { ok: false, status: 403, code: 'CF_ACCESS_EMAIL_FORBIDDEN', error: 'Authenticated email not allowed' };
    }

    return {
      ok: true,
      mode: 'cf-access',
      verified: true,
      host: publicHost,
      baseOrigin: publicOrigin,
      email,
      sub: typeof payload.sub === 'string' ? payload.sub : null,
    };
  }

  async function authorize(req, port) {
    const localResult = authorizeLocalOnly(req, port);
    if (localResult.ok) return localResult;
    if (localResult.code === 'LOCAL_ORIGIN_ONLY') return localResult;

    const hostHeader = String(req.headers.host ?? '').trim().toLowerCase();
    if (hostHeader !== publicHost && hostHeader !== `${publicHost}:443`) {
      return { ok: false, status: 403, code: 'LOCAL_HOST_ONLY', error: 'Local host only' };
    }

    const originHeader = req.headers.origin;
    if (originHeader && originHeader !== publicOrigin) {
      return { ok: false, status: 403, code: 'REMOTE_ORIGIN_NOT_ALLOWED', error: 'Remote origin not allowed' };
    }

    const token = extractCfAccessJwt(req.headers);
    if (!token) {
      return { ok: false, status: 401, code: 'CF_ACCESS_REQUIRED', error: 'Cloudflare Access authentication required' };
    }

    return verifyCfJwt(token);
  }

  return {
    enabled: true,
    publicHost,
    publicOrigin,
    teamDomain,
    audCount: audTags.size,
    allowedEmailsCount: allowedEmails.size,
    authorize,
  };
}

function authorizeLocalOnly(req, port) {
  const hostHeader = String(req.headers.host ?? '');
  const localHosts = [`127.0.0.1:${port}`, `localhost:${port}`];
  if (!localHosts.includes(hostHeader)) {
    return { ok: false, status: 403, code: 'LOCAL_HOST_ONLY', error: 'Local host only' };
  }
  const localOrigins = [`http://127.0.0.1:${port}`, `http://localhost:${port}`];
  if (req.headers.origin && !localOrigins.includes(req.headers.origin)) {
    return { ok: false, status: 403, code: 'LOCAL_ORIGIN_ONLY', error: 'Local origin only' };
  }
  return {
    ok: true,
    mode: 'local',
    verified: true,
    host: hostHeader,
    baseOrigin: `http://127.0.0.1:${port}`,
    email: null,
  };
}
