import crypto from 'node:crypto';
import pool from '../../shared/db.js';
import { generateToken, hashToken } from '../../shared/security.js';

export const MCP_DEFAULT_SCOPE = 'mcp:vacations';
export const AUTH_CODE_TTL_MS = 60 * 1000; // 60 segundos (OAuth 2.1 recomienda <= 60s y un solo uso)
export const ACCESS_TOKEN_TTL_SECONDS = 60 * 60; // 1 hora
export const REFRESH_TOKEN_TTL_SECONDS = 60 * 60 * 24 * 30; // 30 días
export const CLIENT_IDLE_TTL_MS = 1000 * 60 * 60 * 24 * 90; // 90 días

const CLEANUP_INTERVAL_MS = 5 * 60 * 1000; // 5 minutos

const FORBIDDEN_REDIRECT_SCHEMES = new Set([
  'javascript:',
  'data:',
  'vbscript:',
  'file:',
  'blob:',
  'about:',
]);

const PKCE_VERIFIER_REGEX = /^[A-Za-z0-9\-._~]{43,128}$/;
const PKCE_CHALLENGE_REGEX = /^[A-Za-z0-9\-_]{43,128}$/;

function toTimestampMs(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return value;
  const ms = new Date(value).getTime();
  return Number.isNaN(ms) ? null : ms;
}

function mapClientRow(row) {
  if (!row) return null;
  return {
    clientId: row.client_id,
    clientSecretHash: row.client_secret_hash || null,
    clientName: row.client_name,
    redirectUris: Array.isArray(row.redirect_uris) ? row.redirect_uris : [],
    grantTypes: Array.isArray(row.grant_types) ? row.grant_types : ['authorization_code', 'refresh_token'],
    responseTypes: Array.isArray(row.response_types) ? row.response_types : ['code'],
    tokenEndpointAuthMethod: row.token_endpoint_auth_method,
    scope: row.scope,
    createdAt: toTimestampMs(row.created_at),
    lastUsedAt: toTimestampMs(row.last_used_at),
  };
}

function mapSessionRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    clientId: row.client_id,
    userId: Number(row.usuario_id),
    apiKey: String(row.api_key || '').trim().toLowerCase(),
    scope: row.scope,
    resource: row.resource || '',
    accessTokenHash: row.access_token_hash || null,
    accessExpiresAt: toTimestampMs(row.access_expires_at),
    refreshTokenHash: row.refresh_token_hash,
    refreshExpiresAt: toTimestampMs(row.refresh_expires_at),
    authCodeHash: row.auth_code_hash || null,
    createdAt: toTimestampMs(row.created_at),
    updatedAt: toTimestampMs(row.updated_at),
  };
}

/**
 * Limpia en PostgreSQL códigos de autorización expirados/consumidos,
 * sesiones OAuth caducadas y clientes inactivos.
 */
export async function cleanupExpiredOAuthEntries() {
  await pool.query(
    `DELETE FROM mcp_oauth_authorization_codes
     WHERE expires_at <= NOW()
        OR (consumed_at IS NOT NULL AND consumed_at <= NOW() - ($1 * INTERVAL '1 millisecond'))`,
    [AUTH_CODE_TTL_MS],
  );

  await pool.query(
    `DELETE FROM mcp_oauth_sessions
     WHERE refresh_expires_at <= NOW()`,
  );

  await pool.query(
    `UPDATE mcp_oauth_sessions
     SET access_token_hash = NULL
     WHERE access_token_hash IS NOT NULL
       AND access_expires_at <= NOW()`,
  );

  await pool.query(
    `DELETE FROM mcp_oauth_clients
     WHERE last_used_at <= NOW() - ($1 * INTERVAL '1 millisecond')`,
    [CLIENT_IDLE_TTL_MS],
  );
}

const cleanupTimer = setInterval(() => {
  cleanupExpiredOAuthEntries().catch(() => {
    // Evitar caídas si la BD no está accesible temporalmente o aún no se ejecutó el DDL
  });
}, CLEANUP_INTERVAL_MS);
if (typeof cleanupTimer.unref === 'function') {
  cleanupTimer.unref();
}

export function normalizeResourceUri(uri) {
  if (typeof uri !== 'string') return '';
  const trimmed = uri.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    parsed.hash = '';
    const pathname = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.protocol}//${parsed.host.toLowerCase()}${pathname}${parsed.search}`;
  } catch {
    return '';
  }
}

export function isValidRedirectUri(rawUri) {
  if (typeof rawUri !== 'string' || !rawUri.trim() || rawUri.length > 2048) {
    return false;
  }
  if (rawUri.includes('#')) {
    return false;
  }
  try {
    const parsed = new URL(rawUri);
    const protocol = parsed.protocol.toLowerCase();
    if (FORBIDDEN_REDIRECT_SCHEMES.has(protocol)) {
      return false;
    }
    if (protocol === 'https:') {
      return Boolean(parsed.hostname);
    }
    if (protocol === 'http:') {
      const host = parsed.hostname.toLowerCase();
      return host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
    }
    // Esquemas nativos de aplicaciones de escritorio/IDE (ej. cursor://, vscode://, claude://)
    return /^[a-z][a-z0-9+.-]*:$/.test(protocol);
  } catch {
    return false;
  }
}

export function isValidPkceChallenge(challenge, method = 'S256') {
  return method === 'S256' && typeof challenge === 'string' && PKCE_CHALLENGE_REGEX.test(challenge);
}

export function verifyPkceS256(codeVerifier, expectedChallenge) {
  if (typeof codeVerifier !== 'string' || !PKCE_VERIFIER_REGEX.test(codeVerifier)) {
    return false;
  }
  if (typeof expectedChallenge !== 'string' || !PKCE_CHALLENGE_REGEX.test(expectedChallenge)) {
    return false;
  }
  const computed = crypto.createHash('sha256').update(codeVerifier, 'ascii').digest('base64url');
  const computedBuf = Buffer.from(computed, 'utf8');
  const expectedBuf = Buffer.from(expectedChallenge, 'utf8');
  return computedBuf.length === expectedBuf.length && crypto.timingSafeEqual(computedBuf, expectedBuf);
}

function verifyClientSecret(client, suppliedSecret) {
  if (!client.clientSecretHash) {
    return true;
  }
  if (typeof suppliedSecret !== 'string' || !suppliedSecret) {
    return false;
  }
  const suppliedHash = Buffer.from(hashToken(suppliedSecret), 'utf8');
  const expectedHash = Buffer.from(client.clientSecretHash, 'utf8');
  return suppliedHash.length === expectedHash.length && crypto.timingSafeEqual(suppliedHash, expectedHash);
}

function normalizeScope(rawScope) {
  if (typeof rawScope !== 'string' || !rawScope.trim()) {
    return MCP_DEFAULT_SCOPE;
  }
  const tokens = rawScope
    .split(/\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (!tokens.includes(MCP_DEFAULT_SCOPE)) {
    tokens.unshift(MCP_DEFAULT_SCOPE);
  }
  return [...new Set(tokens)].join(' ');
}

/**
 * Registra un cliente OAuth 2.1 en PostgreSQL (RFC 7591 Dynamic Client Registration).
 */
export async function registerOAuthClient(metadata = {}) {
  const rawRedirectUris = Array.isArray(metadata.redirect_uris) ? metadata.redirect_uris : [];
  if (rawRedirectUris.length === 0 || rawRedirectUris.length > 20) {
    return {
      ok: false,
      error: 'invalid_redirect_uri',
      errorDescription: 'redirect_uris must be a non-empty array of valid URIs.',
    };
  }

  const redirectUris = [];
  for (const uri of rawRedirectUris) {
    if (!isValidRedirectUri(uri)) {
      return {
        ok: false,
        error: 'invalid_redirect_uri',
        errorDescription: `Invalid or disallowed redirect_uri: ${String(uri)}`,
      };
    }
    redirectUris.push(uri.trim());
  }

  const requestedAuthMethod = String(metadata.token_endpoint_auth_method || 'none').trim();
  const supportedAuthMethods = new Set(['none', 'client_secret_post', 'client_secret_basic']);
  if (!supportedAuthMethods.has(requestedAuthMethod)) {
    return {
      ok: false,
      error: 'invalid_client_metadata',
      errorDescription: `Unsupported token_endpoint_auth_method: ${requestedAuthMethod}`,
    };
  }

  const issuedAt = Math.floor(Date.now() / 1000);
  const clientId = `mcp_cli_${generateToken()}`;
  const rawSecret = requestedAuthMethod === 'none' ? undefined : `mcp_sec_${generateToken()}`;
  const clientSecretHash = rawSecret ? hashToken(rawSecret) : null;
  const clientName =
    typeof metadata.client_name === 'string' && metadata.client_name.trim()
      ? metadata.client_name.trim().slice(0, 120)
      : 'Agente MCP';
  const uniqueRedirectUris = [...new Set(redirectUris)];
  const grantTypes = ['authorization_code', 'refresh_token'];
  const responseTypes = ['code'];
  const scope = normalizeScope(metadata.scope);

  await pool.query(
    `INSERT INTO mcp_oauth_clients (
       client_id,
       client_secret_hash,
       client_name,
       redirect_uris,
       grant_types,
       response_types,
       token_endpoint_auth_method,
       scope
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      clientId,
      clientSecretHash,
      clientName,
      uniqueRedirectUris,
      grantTypes,
      responseTypes,
      requestedAuthMethod,
      scope,
    ],
  );

  return {
    ok: true,
    client: {
      client_id: clientId,
      ...(rawSecret ? { client_secret: rawSecret, client_secret_expires_at: 0 } : {}),
      client_id_issued_at: issuedAt,
      client_name: clientName,
      redirect_uris: uniqueRedirectUris,
      grant_types: grantTypes,
      response_types: responseTypes,
      token_endpoint_auth_method: requestedAuthMethod,
      scope,
    },
  };
}

/**
 * Obtiene un cliente registrado en PostgreSQL (o admite Client ID Metadata Document URL pública sin secreto).
 */
export async function findOAuthClient(clientId, redirectUri = '') {
  if (typeof clientId !== 'string' || !clientId.trim()) {
    return null;
  }
  const cleanId = clientId.trim();

  if (cleanId.length <= 128) {
    const { rows } = await pool.query(
      `UPDATE mcp_oauth_clients
       SET last_used_at = NOW()
       WHERE client_id = $1
       RETURNING client_id, client_secret_hash, client_name, redirect_uris,
                 grant_types, response_types, token_endpoint_auth_method,
                 scope, created_at, last_used_at`,
      [cleanId],
    );
    if (rows[0]) {
      return mapClientRow(rows[0]);
    }
  }

  // Soporte compatible con CIMD (MCP 2025-11-25): el agente se identifica con una URL https://
  if (cleanId.startsWith('https://') && cleanId.length <= 500) {
    try {
      const parsedClientUrl = new URL(cleanId);
      if (parsedClientUrl.protocol === 'https:' && parsedClientUrl.hostname && isValidRedirectUri(redirectUri)) {
        return {
          clientId: cleanId,
          clientSecretHash: null,
          clientName: parsedClientUrl.hostname,
          redirectUris: [redirectUri.trim()],
          grantTypes: ['authorization_code', 'refresh_token'],
          responseTypes: ['code'],
          tokenEndpointAuthMethod: 'none',
          scope: MCP_DEFAULT_SCOPE,
          isCimdClient: true,
        };
      }
    } catch {
      return null;
    }
  }

  return null;
}

/**
 * Crea un authorization_code de un solo uso (60s) en PostgreSQL vinculado a la API Key validada del usuario.
 */
export async function createAuthorizationCode({
  clientId,
  redirectUri,
  codeChallenge,
  codeChallengeMethod = 'S256',
  resource,
  scope,
  apiKey,
  userId,
}) {
  const code = `mcp_code_${generateToken()}`;
  const codeHash = hashToken(code);
  const expiresAt = new Date(Date.now() + AUTH_CODE_TTL_MS);

  await pool.query(
    `INSERT INTO mcp_oauth_authorization_codes (
       code_hash,
       client_id,
       redirect_uri,
       code_challenge,
       code_challenge_method,
       resource,
       scope,
       api_key,
       usuario_id,
       expires_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      codeHash,
      clientId,
      redirectUri,
      codeChallenge,
      codeChallengeMethod,
      normalizeResourceUri(resource),
      normalizeScope(scope),
      String(apiKey).trim().toLowerCase(),
      Number(userId),
      expiresAt,
    ],
  );

  return code;
}

/**
 * Consume un authorization_code de forma atómica verificando PKCE S256, redirect_uri, cliente y resource.
 */
export async function consumeAuthorizationCode({
  code,
  clientId,
  clientSecret,
  redirectUri,
  codeVerifier,
  resource,
}) {
  if (typeof code !== 'string' || !code.trim()) {
    return { ok: false, error: 'invalid_request', errorDescription: 'Missing authorization code.' };
  }

  const codeHash = hashToken(code.trim());
  const dbClient = await pool.connect();
  let record;

  try {
    await dbClient.query('BEGIN');
    const { rows } = await dbClient.query(
      `SELECT code_hash, client_id, redirect_uri, code_challenge, code_challenge_method,
              resource, scope, api_key, usuario_id, created_at, expires_at, consumed_at
       FROM mcp_oauth_authorization_codes
       WHERE code_hash = $1
       FOR UPDATE`,
      [codeHash],
    );

    if (!rows[0]) {
      await dbClient.query('ROLLBACK');
      return { ok: false, error: 'invalid_grant', errorDescription: 'Invalid or unknown authorization code.' };
    }

    record = rows[0];

    if (record.consumed_at !== null) {
      // OAuth 2.1 §4.1.2: si un código ya consumido se reutiliza, revocar los tokens derivados de él.
      await dbClient.query(
        `DELETE FROM mcp_oauth_sessions WHERE auth_code_hash = $1`,
        [codeHash],
      );
      await dbClient.query(
        `DELETE FROM mcp_oauth_authorization_codes WHERE code_hash = $1`,
        [codeHash],
      );
      await dbClient.query('COMMIT');
      return { ok: false, error: 'invalid_grant', errorDescription: 'Authorization code has already been used.' };
    }

    if (toTimestampMs(record.expires_at) <= Date.now()) {
      await dbClient.query(
        `DELETE FROM mcp_oauth_authorization_codes WHERE code_hash = $1`,
        [codeHash],
      );
      await dbClient.query('COMMIT');
      return { ok: false, error: 'invalid_grant', errorDescription: 'Authorization code has expired.' };
    }

    await dbClient.query(
      `UPDATE mcp_oauth_authorization_codes
       SET consumed_at = NOW()
       WHERE code_hash = $1`,
      [codeHash],
    );
    await dbClient.query('COMMIT');
  } catch (error) {
    await dbClient.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    dbClient.release();
  }

  if (record.client_id !== clientId) {
    return { ok: false, error: 'invalid_grant', errorDescription: 'Client mismatch for authorization code.' };
  }

  const client = await findOAuthClient(clientId, record.redirect_uri);
  if (!client || !verifyClientSecret(client, clientSecret)) {
    return { ok: false, statusCode: 401, error: 'invalid_client', errorDescription: 'Client authentication failed.' };
  }

  if (!redirectUri || record.redirect_uri !== redirectUri) {
    return { ok: false, error: 'invalid_grant', errorDescription: 'redirect_uri does not match authorization request.' };
  }

  if (!verifyPkceS256(codeVerifier, record.code_challenge)) {
    return { ok: false, error: 'invalid_grant', errorDescription: 'PKCE code_verifier validation failed.' };
  }

  const normalizedRequestedResource = normalizeResourceUri(resource);
  if (record.resource && normalizedRequestedResource && record.resource !== normalizedRequestedResource) {
    return { ok: false, error: 'invalid_target', errorDescription: 'Resource indicator mismatch.' };
  }

  return {
    ok: true,
    grant: {
      codeHash,
      clientId: record.client_id,
      apiKey: String(record.api_key).trim().toLowerCase(),
      userId: Number(record.usuario_id),
      scope: record.scope,
      resource: normalizedRequestedResource || record.resource,
    },
  };
}

/**
 * Crea una sesión OAuth 2.1 persistida en PostgreSQL para el agente, respaldada por la API Key del usuario.
 */
export async function createVirtualSession({
  clientId,
  userId,
  apiKey,
  scope,
  resource,
  authCodeHash = null,
}) {
  const now = Date.now();
  const sessionId = crypto.randomUUID();
  const accessToken = `mcp_at_${generateToken()}`;
  const refreshToken = `mcp_rt_${generateToken()}`;
  const accessTokenHash = hashToken(accessToken);
  const refreshTokenHash = hashToken(refreshToken);
  const resolvedScope = normalizeScope(scope);
  const normalizedResource = normalizeResourceUri(resource);
  const accessExpiresAt = new Date(now + ACCESS_TOKEN_TTL_SECONDS * 1000);
  const refreshExpiresAt = new Date(now + REFRESH_TOKEN_TTL_SECONDS * 1000);

  const { rows } = await pool.query(
    `INSERT INTO mcp_oauth_sessions (
       id,
       client_id,
       usuario_id,
       api_key,
       scope,
       resource,
       access_token_hash,
       access_expires_at,
       refresh_token_hash,
       refresh_expires_at,
       auth_code_hash
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     RETURNING id, client_id, usuario_id, api_key, scope, resource,
               access_token_hash, access_expires_at, refresh_token_hash,
               refresh_expires_at, auth_code_hash, created_at, updated_at`,
    [
      sessionId,
      clientId,
      Number(userId),
      String(apiKey).trim().toLowerCase(),
      resolvedScope,
      normalizedResource,
      accessTokenHash,
      accessExpiresAt,
      refreshTokenHash,
      refreshExpiresAt,
      authCodeHash,
    ],
  );

  return {
    session: mapSessionRow(rows[0]),
    accessToken,
    refreshToken,
    tokenType: 'Bearer',
    expiresIn: ACCESS_TOKEN_TTL_SECONDS,
    scope: resolvedScope,
  };
}

/**
 * Resuelve un Bearer access_token en PostgreSQL y devuelve la sesión (incluyendo su apiKey).
 */
export async function findSessionByAccessToken(rawAccessToken) {
  if (typeof rawAccessToken !== 'string' || !rawAccessToken.trim()) {
    return { ok: false, reason: 'missing' };
  }

  const now = Date.now();
  const tokenHash = hashToken(rawAccessToken.trim());

  const { rows } = await pool.query(
    `SELECT id, client_id, usuario_id, api_key, scope, resource,
            access_token_hash, access_expires_at, refresh_token_hash,
            refresh_expires_at, auth_code_hash, created_at, updated_at
     FROM mcp_oauth_sessions
     WHERE access_token_hash = $1
     LIMIT 1`,
    [tokenHash],
  );

  if (!rows[0]) {
    return { ok: false, reason: 'invalid' };
  }

  const session = mapSessionRow(rows[0]);

  if (session.refreshExpiresAt <= now) {
    await deleteVirtualSession(session.id);
    return { ok: false, reason: 'expired' };
  }

  if (session.accessExpiresAt <= now) {
    await pool.query(
      `UPDATE mcp_oauth_sessions
       SET access_token_hash = NULL, updated_at = NOW()
       WHERE id = $1 AND access_token_hash = $2`,
      [session.id, tokenHash],
    );
    return { ok: false, reason: 'expired' };
  }

  await pool.query(
    `UPDATE mcp_oauth_sessions SET updated_at = NOW() WHERE id = $1`,
    [session.id],
  );
  session.updatedAt = now;

  return { ok: true, session };
}

/**
 * Valida un refresh_token en PostgreSQL antes de rotarlo (para comprobar primero si la API Key sigue activa).
 */
export async function findSessionByRefreshToken({
  refreshToken,
  clientId,
  clientSecret,
  resource,
  scope,
}) {
  if (typeof refreshToken !== 'string' || !refreshToken.trim()) {
    return { ok: false, error: 'invalid_request', errorDescription: 'Missing refresh_token.' };
  }

  const now = Date.now();
  const tokenHash = hashToken(refreshToken.trim());

  const { rows } = await pool.query(
    `SELECT id, client_id, usuario_id, api_key, scope, resource,
            access_token_hash, access_expires_at, refresh_token_hash,
            refresh_expires_at, auth_code_hash, created_at, updated_at
     FROM mcp_oauth_sessions
     WHERE refresh_token_hash = $1
     LIMIT 1`,
    [tokenHash],
  );

  if (!rows[0]) {
    return { ok: false, error: 'invalid_grant', errorDescription: 'Invalid or expired refresh_token.' };
  }

  const session = mapSessionRow(rows[0]);
  if (session.refreshExpiresAt <= now) {
    await deleteVirtualSession(session.id);
    return { ok: false, error: 'invalid_grant', errorDescription: 'Refresh token has expired.' };
  }

  if (clientId && session.clientId !== clientId) {
    return { ok: false, error: 'invalid_grant', errorDescription: 'Client mismatch for refresh_token.' };
  }

  const client = await findOAuthClient(session.clientId);
  if (client && !client.isCimdClient && !verifyClientSecret(client, clientSecret)) {
    return { ok: false, statusCode: 401, error: 'invalid_client', errorDescription: 'Client authentication failed.' };
  }

  const normalizedResource = normalizeResourceUri(resource);
  if (normalizedResource && session.resource && normalizedResource !== session.resource) {
    return { ok: false, error: 'invalid_target', errorDescription: 'Resource indicator mismatch.' };
  }

  if (typeof scope === 'string' && scope.trim()) {
    const grantedSet = new Set(session.scope.split(/\s+/));
    const requestedScopes = scope.trim().split(/\s+/).filter(Boolean);
    if (requestedScopes.some((s) => !grantedSet.has(s))) {
      return { ok: false, error: 'invalid_scope', errorDescription: 'Requested scope exceeds granted scope.' };
    }
  }

  return { ok: true, session };
}

/**
 * Rota access_token y refresh_token sobre una sesión OAuth existente en PostgreSQL (OAuth 2.1 rotation).
 */
export async function rotateVirtualSessionTokens(sessionId, { scope } = {}) {
  const now = Date.now();
  const newAccessToken = `mcp_at_${generateToken()}`;
  const newRefreshToken = `mcp_rt_${generateToken()}`;
  const newAccessHash = hashToken(newAccessToken);
  const newRefreshHash = hashToken(newRefreshToken);
  const newAccessExpiresAt = new Date(now + ACCESS_TOKEN_TTL_SECONDS * 1000);
  const newRefreshExpiresAt = new Date(now + REFRESH_TOKEN_TTL_SECONDS * 1000);

  const { rows } = await pool.query(
    `UPDATE mcp_oauth_sessions
     SET access_token_hash = $2,
         access_expires_at = $3,
         refresh_token_hash = $4,
         refresh_expires_at = $5,
         updated_at = NOW()
     WHERE id = $1
       AND refresh_expires_at > NOW()
     RETURNING id, client_id, usuario_id, api_key, scope, resource,
               access_token_hash, access_expires_at, refresh_token_hash,
               refresh_expires_at, auth_code_hash, created_at, updated_at`,
    [sessionId, newAccessHash, newAccessExpiresAt, newRefreshHash, newRefreshExpiresAt],
  );

  if (!rows[0]) {
    return null;
  }

  const session = mapSessionRow(rows[0]);
  const effectiveScope =
    typeof scope === 'string' && scope.trim()
      ? scope.trim().split(/\s+/).filter(Boolean).join(' ')
      : session.scope;

  return {
    session,
    accessToken: newAccessToken,
    refreshToken: newRefreshToken,
    tokenType: 'Bearer',
    expiresIn: ACCESS_TOKEN_TTL_SECONDS,
    scope: effectiveScope,
  };
}

export async function deleteVirtualSession(sessionId) {
  const { rowCount } = await pool.query(
    `DELETE FROM mcp_oauth_sessions WHERE id = $1`,
    [sessionId],
  );
  return rowCount > 0;
}

export async function revokeOAuthToken(rawToken) {
  if (typeof rawToken !== 'string' || !rawToken.trim()) {
    return false;
  }
  const tokenHash = hashToken(rawToken.trim());
  const { rowCount } = await pool.query(
    `DELETE FROM mcp_oauth_sessions
     WHERE refresh_token_hash = $1 OR access_token_hash = $1`,
    [tokenHash],
  );
  return rowCount > 0;
}

export async function revokeVirtualSessionsByApiKey(apiKey) {
  if (typeof apiKey !== 'string' || !apiKey.trim()) return 0;
  const normalized = apiKey.trim().toLowerCase();
  const { rowCount } = await pool.query(
    `DELETE FROM mcp_oauth_sessions WHERE api_key = $1`,
    [normalized],
  );
  return rowCount;
}

export async function revokeVirtualSessionsByUserId(userId) {
  const numericUserId = Number(userId);
  if (!Number.isInteger(numericUserId) || numericUserId <= 0) return 0;
  await pool.query(
    `DELETE FROM mcp_oauth_authorization_codes WHERE usuario_id = $1`,
    [numericUserId],
  );
  const { rowCount } = await pool.query(
    `DELETE FROM mcp_oauth_sessions WHERE usuario_id = $1`,
    [numericUserId],
  );
  return rowCount;
}
