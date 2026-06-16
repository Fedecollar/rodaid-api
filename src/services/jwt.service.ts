// ─── RODAID · JWT Service ─────────────────────────────────
import jwt from 'jsonwebtoken'
import crypto from 'crypto'
import { env } from '../config/env'
import { query, queryOne, transaction } from '../config/database'
import { JWTPayload } from '../types'
import { AppError } from '../middleware/errorHandler'

// ── Token generation ───────────────────────────────────────

export function signAccessToken(payload: Omit<JWTPayload, 'iat' | 'exp'>): string {
  return jwt.sign(payload, env.JWT_SECRET, {
    expiresIn: env.JWT_ACCESS_EXPIRES as jwt.SignOptions['expiresIn'],
    issuer:    'rodaid.com.ar',
    audience:  'rodaid-api',
  })
}

export function signRefreshToken(userId: string): string {
  // Refresh tokens son opacos (UUID random) — no JWT, no decodificables
  return crypto.randomBytes(64).toString('hex')
}

// ── Token verification ─────────────────────────────────────

export function verifyAccessToken(token: string): JWTPayload {
  try {
    return jwt.verify(token, env.JWT_SECRET, {
      issuer:   'rodaid.com.ar',
      audience: 'rodaid-api',
    }) as JWTPayload
  } catch (err) {
    if (err instanceof jwt.TokenExpiredError) {
      throw new AppError('Token expirado', 401, 'TOKEN_EXPIRED')
    }
    throw new AppError('Token inválido', 401, 'TOKEN_INVALID')
  }
}

// ── Refresh token DB operations ────────────────────────────

export async function saveRefreshToken(
  userId: string,
  token: string
): Promise<void> {
  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000) // 7 días
  await query(
    `INSERT INTO refresh_tokens (usuario_id, token, expires_at)
     VALUES ($1, $2, $3)`,
    [userId, token, expiresAt]
  )
}

export async function rotateRefreshToken(
  oldToken: string
): Promise<{ userId: string; newRefreshToken: string }> {
  return transaction(async (client) => {
    // Buscar y eliminar el token viejo en una sola operación atómica
    const result = await client.query<{ usuario_id: string; expires_at: Date }>(
      `DELETE FROM refresh_tokens
       WHERE token = $1
         AND expires_at > NOW()
       RETURNING usuario_id, expires_at`,
      [oldToken]
    )

    if (result.rows.length === 0) {
      throw new AppError('Refresh token inválido o expirado', 401, 'INVALID_REFRESH')
    }

    const { usuario_id } = result.rows[0]
    const newToken = signRefreshToken(usuario_id)
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)

    await client.query(
      `INSERT INTO refresh_tokens (usuario_id, token, expires_at)
       VALUES ($1, $2, $3)`,
      [usuario_id, newToken, expiresAt]
    )

    return { userId: usuario_id, newRefreshToken: newToken }
  })
}

export async function revokeRefreshToken(token: string): Promise<void> {
  await query(`DELETE FROM refresh_tokens WHERE token = $1`, [token])
}

export async function revokeAllUserTokens(userId: string): Promise<number> {
  const result = await query<{ count: string }>(
    `WITH deleted AS (
       DELETE FROM refresh_tokens WHERE usuario_id = $1 RETURNING id
     ) SELECT COUNT(*) AS count FROM deleted`,
    [userId]
  )
  return parseInt(result[0]?.count ?? '0', 10)
}

// Purgar tokens expirados (llamar periódicamente)
export async function purgeExpiredTokens(): Promise<number> {
  const result = await query<{ count: string }>(
    `WITH deleted AS (
       DELETE FROM refresh_tokens WHERE expires_at < NOW() RETURNING id
     ) SELECT COUNT(*) AS count FROM deleted`
  )
  return parseInt(result[0]?.count ?? '0', 10)
}
