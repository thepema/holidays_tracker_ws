import crypto from 'node:crypto';
import pool from '../../shared/db.js';
import { AppError, appError } from '../../shared/errors.js';
import { checkRateLimit } from '../../shared/rateLimiter.js';
import { generateToken, hashToken } from '../../shared/security.js';
import {
  notifyAdminSessionRequest,
  sendLoginEmail,
  sendSessionResetVerificationEmail,
  sendVacationReminderEmail,
} from '../../shared/email.service.js';
import { revokeVirtualSessionsByUserId } from '../mcp/mcp-oauth.store.js';

const RESET_CODE_TTL_MS = 10 * 60 * 1000;
const RESET_CODE_RESEND_COOLDOWN_MS = 60 * 1000;
const RESET_CODE_MAX_PER_HOUR = 5;
const MAX_RESET_CODE_ATTEMPTS = 5;
const pendingResetCodes = new Map();

function createRateLimitError(message, retryAfterSeconds) {
  return appError('RATE_LIMIT_EXCEEDED', { message, retryAfterSeconds });
}

export async function issueInvitation(user, { throwOnInProcess = false } = {}) {
  const { rows: currentSession } = await pool.query(
    `SELECT estado FROM sesiones WHERE usuario_id = $1`,
    [user.id],
  );

  if (currentSession[0]?.estado === 'proceso') {
    if (throwOnInProcess) {
      throw appError('INVITATION_ALREADY_IN_PROCESS');
    }
    return { alreadyInProcess: true, sent: false };
  }

  const code = generateToken();
  const requestTokenHash = hashToken(code);

  try {
    await pool.query(
      `INSERT INTO sesiones (usuario_id, token_hash, request_token_hash, recovery_token_hash, estado)
       VALUES ($1, NULL, $2, NULL, 'proceso')
       ON CONFLICT (usuario_id) DO UPDATE SET
         token_hash = NULL,
         request_token_hash = EXCLUDED.request_token_hash,
         recovery_token_hash = NULL,
         estado = 'proceso',
         updated_at = NOW()`,
      [user.id, requestTokenHash],
    );
    await revokeVirtualSessionsByUserId(user.id).catch(() => {});
  } catch (error) {
    console.log('Error al crear o actualizar la sesión:', error);
    if (throwOnInProcess && !(error instanceof AppError)) {
      throw appError('INVITATION_SEND_FAILED', { cause: error });
    }
    throw error;
  }

  try {
    await sendLoginEmail(user, requestTokenHash);
  } catch (error) {
    await pool.query(
      `UPDATE sesiones SET estado = 'solicitado', request_token_hash = NULL, updated_at = NOW()
       WHERE usuario_id = $1 AND request_token_hash = $2`,
      [user.id, requestTokenHash],
    );
    if (throwOnInProcess && !(error instanceof AppError)) {
      throw appError('INVITATION_SEND_FAILED', { cause: error });
    }
    throw error;
  }

  return { code, sent: true };
}

export async function inviteUsersWithoutActiveSession(users) {
  const results = { sent: 0, failed: 0, skipped: 0 };
  for (const user of users) {
    try {
      const res = await issueInvitation(user);
      if (res?.alreadyInProcess) {
        results.skipped += 1;
      } else {
        results.sent += 1;
      }
    } catch {
      results.failed += 1;
    }
  }
  return results;
}

export async function sendVacationReminderToAuthenticatedUsers(users) {
  const results = { sent: 0, failed: 0 };
  for (const user of users) {
    try {
      await sendVacationReminderEmail(user);
      results.sent += 1;
    } catch {
      results.failed += 1;
    }
  }
  return results;
}

function mapSessionUser(row) {
  if (!row) return null;
  const rawOfficeId = row.oficinaId ?? row.oficina_id;
  const parsedOfficeId =
    rawOfficeId !== null && rawOfficeId !== undefined && Number(rawOfficeId) > 0
      ? Number(rawOfficeId)
      : null;
  const rawOfficeName = row.oficinaNombre ?? row.oficina_nombre;
  return {
    ...row,
    id: Number(row.id),
    ...(row.usuario_id !== undefined ? { usuario_id: Number(row.usuario_id) } : {}),
    codigo: String(row.codigo ?? '').trim(),
    oficinaId: Number.isInteger(parsedOfficeId) ? parsedOfficeId : null,
    oficinaNombre: rawOfficeName ? String(rawOfficeName).trim() : null,
  };
}

export async function activateSession(code) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const found = await client.query(
      `SELECT u.id, s.usuario_id, u.codigo, u.nombre, u.apellidos, u.email, u.cargo, u.tipo_vacaciones,
              u.oficina_id AS "oficinaId", o.nombre AS "oficinaNombre"
       FROM sesiones s
       JOIN usuarios u ON u.id = s.usuario_id
       LEFT JOIN oficinas o ON o.id = u.oficina_id
       WHERE (s.request_token_hash = $1 OR s.request_token_hash = $2)
         AND s.estado = 'proceso' FOR UPDATE OF s`,
      [code, hashToken(code)],
    );
    if (!found.rows[0]) {
      await client.query('ROLLBACK');
      return null;
    }

    const user = mapSessionUser(found.rows[0]);
    const sessionToken = generateToken();
    const recoveryCode = generateToken();

    await client.query(
      `UPDATE sesiones SET
         token_hash = $1,
         request_token_hash = NULL,
         recovery_token_hash = $2,
         estado = 'autorizado',
         updated_at = NOW()
       WHERE usuario_id = $3`,
      [hashToken(sessionToken), hashToken(recoveryCode), user.usuario_id],
    );
    await client.query('COMMIT');

    return { token: sessionToken, user, recoveryCode };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export async function recoverSession(recoveryCode, email = '') {
  const cleanCode = String(recoveryCode || '').trim();
  const cleanEmail = String(email || '').trim();
  if (!cleanCode) return null;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const query = cleanEmail
      ? `SELECT u.id, s.usuario_id, u.codigo, u.nombre, u.apellidos, u.email, u.cargo, u.tipo_vacaciones,
                u.oficina_id AS "oficinaId", o.nombre AS "oficinaNombre"
         FROM sesiones s
         JOIN usuarios u ON u.id = s.usuario_id
         LEFT JOIN oficinas o ON o.id = u.oficina_id
         WHERE LOWER(u.email) = LOWER($3)
           AND (s.recovery_token_hash = $1 OR s.recovery_token_hash = $2)
           AND s.estado = 'autorizado' FOR UPDATE OF s`
      : `SELECT u.id, s.usuario_id, u.codigo, u.nombre, u.apellidos, u.email, u.cargo, u.tipo_vacaciones,
                u.oficina_id AS "oficinaId", o.nombre AS "oficinaNombre"
         FROM sesiones s
         JOIN usuarios u ON u.id = s.usuario_id
         LEFT JOIN oficinas o ON o.id = u.oficina_id
         WHERE (s.recovery_token_hash = $1 OR s.recovery_token_hash = $2)
           AND s.estado = 'autorizado' FOR UPDATE OF s`;
    const params = cleanEmail
      ? [hashToken(cleanCode), cleanCode, cleanEmail]
      : [hashToken(cleanCode), cleanCode];

    const found = await client.query(query, params);
    if (!found.rows[0]) {
      await client.query('ROLLBACK');
      return null;
    }

    const user = mapSessionUser(found.rows[0]);
    const token = generateToken();
    await client.query(
      `UPDATE sesiones SET
         token_hash = $1,
         estado = 'autorizado',
         updated_at = NOW()
       WHERE usuario_id = $2`,
      [hashToken(token), user.usuario_id],
    );
    await client.query('COMMIT');
    await revokeVirtualSessionsByUserId(user.usuario_id).catch(() => {});

    return { token, user, recoveryCode: cleanCode };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export async function initiateSessionResetVerification(user) {
  const userId = Number(user.id);
  const now = Date.now();
  const existing = pendingResetCodes.get(userId);

  if (existing && existing.lastSentAt && now - existing.lastSentAt < RESET_CODE_RESEND_COOLDOWN_MS) {
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((RESET_CODE_RESEND_COOLDOWN_MS - (now - existing.lastSentAt)) / 1000),
    );
    throw createRateLimitError(
      `Debes esperar ${retryAfterSeconds}s antes de solicitar un nuevo código de verificación.`,
      retryAfterSeconds,
    );
  }

  const hourlyLimit = checkRateLimit({
    bucket: 'session:reset-code-user',
    key: String(userId),
    maxRequests: RESET_CODE_MAX_PER_HOUR,
    windowMs: 60 * 60 * 1000,
  });
  if (!hourlyLimit.allowed) {
    throw createRateLimitError(
      `Has alcanzado el máximo de solicitudes por hora. Podrás intentarlo de nuevo en ${hourlyLimit.retryAfterSeconds}s.`,
      hourlyLimit.retryAfterSeconds,
    );
  }

  const numericCode = String(crypto.randomInt(100000, 1000000));
  pendingResetCodes.set(userId, {
    codeHash: hashToken(numericCode),
    expiresAt: now + RESET_CODE_TTL_MS,
    lastSentAt: now,
    attempts: 0,
  });

  try {
    await sendSessionResetVerificationEmail(user, numericCode);
  } catch (error) {
    pendingResetCodes.delete(userId);
    throw error;
  }

  return {
    verificationSent: true,
    expiresInSeconds: Math.floor(RESET_CODE_TTL_MS / 1000),
    cooldownSeconds: Math.floor(RESET_CODE_RESEND_COOLDOWN_MS / 1000),
  };
}

export async function confirmSessionResetWithCode(user, rawCode) {
  const userId = Number(user.id);
  const code = String(rawCode || '').trim();
  if (!/^\d{6}$/.test(code)) {
    throw appError('RESET_CODE_INVALID_FORMAT');
  }

  const entry = pendingResetCodes.get(userId);
  if (!entry || Date.now() > entry.expiresAt) {
    pendingResetCodes.delete(userId);
    throw appError('RESET_CODE_EXPIRED_OR_MISSING');
  }

  entry.attempts += 1;
  if (hashToken(code) !== entry.codeHash) {
    if (entry.attempts >= MAX_RESET_CODE_ATTEMPTS) {
      pendingResetCodes.delete(userId);
      throw appError('RESET_CODE_TOO_MANY_ATTEMPTS');
    }
    throw appError('RESET_CODE_INCORRECT', {
      remainingAttempts: MAX_RESET_CODE_ATTEMPTS - entry.attempts,
    });
  }

  pendingResetCodes.delete(userId);
  await markSessionAsRequested(user);
  return { confirmed: true, solicitado: true };
}

export async function markSessionAsRequested(user, { initiatedByAdmin = false } = {}) {
  await pool.query(
    `INSERT INTO sesiones (usuario_id, token_hash, request_token_hash, recovery_token_hash, estado)
     VALUES ($1, NULL, NULL, NULL, 'solicitado')
     ON CONFLICT (usuario_id) DO UPDATE SET
       token_hash = NULL,
       request_token_hash = NULL,
       recovery_token_hash = NULL,
       estado = 'solicitado',
       updated_at = NOW()`,
    [user.id],
  );
  await revokeVirtualSessionsByUserId(user.id).catch(() => {});
  try {
    await notifyAdminSessionRequest(user, { initiatedByAdmin });
  } catch {
    // Si el envío de correo no está configurado, se mantiene la solicitud registrada en BD.
  }
  return { requested: true, usuarioId: user.id };
}

export async function authenticateSession(token) {
  const { rows } = await pool.query(
    `UPDATE sesiones SET updated_at = NOW()
     WHERE (token_hash = $1 OR token_hash = $2) AND estado = 'autorizado'
     RETURNING usuario_id`,
    [hashToken(token), token],
  );
  if (!rows[0]) return null;
  const userResult = await pool.query(
    `SELECT u.id, u.codigo, u.nombre, u.apellidos, u.email, u.cargo, u.tipo_vacaciones,
            u.oficina_id AS "oficinaId", o.nombre AS "oficinaNombre"
     FROM usuarios u
     LEFT JOIN oficinas o ON o.id = u.oficina_id
     WHERE u.id = $1`,
    [rows[0].usuario_id],
  );
  return mapSessionUser(userResult.rows[0]);
}

export async function revokeSession(userId) {
  await pool.query(
    `INSERT INTO sesiones (usuario_id, token_hash, request_token_hash, recovery_token_hash, estado)
     VALUES ($1, '', '', NULL, 'solicitado')
     ON CONFLICT (usuario_id) DO UPDATE SET
       token_hash = '',
       request_token_hash = NULL,
       recovery_token_hash = NULL,
       estado = 'solicitado',
       updated_at = NOW()`,
    [userId],
  );
  await revokeVirtualSessionsByUserId(userId).catch(() => {});
}

/**
 * Obtiene el `token_hash` de la sesión activa de un usuario no administrador
 * para usarlo como API key en el servicio MCP.
 */
export async function getSessionApiToken(userId) {
  const { rows } = await pool.query(
    `SELECT TRIM(s.token_hash) AS "tokenHash"
     FROM sesiones s
     INNER JOIN usuarios u ON u.id = s.usuario_id
     WHERE s.usuario_id = $1
       AND s.estado = 'autorizado'
       AND s.token_hash IS NOT NULL
       AND LENGTH(TRIM(s.token_hash)) = 64
       AND LOWER(TRIM(u.cargo)) NOT IN ('administrador', 'administradora', 'admin')
     LIMIT 1`,
    [userId],
  );
  const hash = rows[0]?.tokenHash ? String(rows[0].tokenHash).trim() : '';
  return /^[a-f0-9]{64}$/i.test(hash) ? hash : null;
}

/**
 * Autentica a un usuario no administrador mediante su API key (`token_hash` de sesión).
 */
export async function authenticateMcpApiKey(apiKey) {
  const cleanKey = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (!/^[a-f0-9]{64}$/i.test(cleanKey)) {
    return null;
  }

  const { rows } = await pool.query(
    `UPDATE sesiones s
     SET updated_at = NOW()
     FROM usuarios u
     WHERE s.usuario_id = u.id
       AND LOWER(TRIM(s.token_hash)) = LOWER($1)
       AND s.estado = 'autorizado'
       AND LOWER(TRIM(u.cargo)) NOT IN ('administrador', 'administradora', 'admin')
     RETURNING s.usuario_id`,
    [cleanKey],
  );
  if (!rows[0]) {
    return null;
  }

  const userResult = await pool.query(
    `SELECT u.id, u.codigo, u.nombre, u.apellidos, u.email, u.cargo, u.tipo_vacaciones,
            u.oficina_id AS "oficinaId", o.nombre AS "oficinaNombre"
     FROM usuarios u
     LEFT JOIN oficinas o ON o.id = u.oficina_id
     WHERE u.id = $1`,
    [rows[0].usuario_id],
  );
  return mapSessionUser(userResult.rows[0]);
}
