// ─── RODAID · Auth Controller ─────────────────────────────
import { Request, Response } from 'express'
import bcrypt from 'bcryptjs'
import { z } from 'zod'
import { query, queryOne } from '../config/database'
import { AppError, asyncHandler } from '../middleware/errorHandler'
import { logger } from '../middleware/logger'
import {
  signAccessToken, signRefreshToken,
  saveRefreshToken, rotateRefreshToken, revokeRefreshToken,
  revokeAllUserTokens,
} from '../services/jwt.service'
import { mxmService, getMxMAuthUrl } from '../services/mxm.service'
import { AuthRequest } from '../types'
import crypto from 'crypto'

const registerSchema = z.object({
  email:    z.string().email('Email inválido'),
  password: z.string().min(8, 'Mínimo 8 caracteres'),
  nombre:   z.string().min(2).max(100),
  apellido: z.string().min(2).max(100),
  telefono: z.string().optional(),
})

const loginSchema = z.object({
  email:    z.string().email(),
  password: z.string().min(1),
})

interface UsuarioRow {
  id: string; email: string; password_hash: string | null
  nombre: string; apellido: string; rol: string; activo: boolean
}

function expiresInSeconds(): number {
  const s = process.env.JWT_ACCESS_EXPIRES ?? '15m'
  const n = parseInt(s)
  if (s.endsWith('m')) return n * 60
  if (s.endsWith('h')) return n * 3600
  if (s.endsWith('d')) return n * 86400
  return 900
}

async function buildTokens(userId: string, email: string, rol: string) {
  const accessToken  = signAccessToken({ sub: userId, email, rol: rol as 'CICLISTA' | 'INSPECTOR' | 'ALIADO' | 'ADMIN' })
  const refreshToken = signRefreshToken(userId)
  await saveRefreshToken(userId, refreshToken)
  return { accessToken, refreshToken, expiresIn: expiresInSeconds() }
}

// POST /api/v1/auth/register
export const register = asyncHandler(async (req: Request, res: Response) => {
  const data = registerSchema.parse(req.body)
  const existe = await queryOne<{ id: string }>(`SELECT id FROM usuarios WHERE email = $1`, [data.email.toLowerCase()])
  if (existe) throw new AppError('El email ya está registrado', 409, 'EMAIL_TAKEN')

  const passwordHash = await bcrypt.hash(data.password, 12)
  const plan = await queryOne<{ id: string }>(`SELECT id FROM planes WHERE nombre = 'libre'`)

  const rows = await query<{ id: string; email: string; nombre: string; apellido: string; rol: string }>(
    `INSERT INTO usuarios (email, password_hash, nombre, apellido, telefono, rol, plan_id)
     VALUES ($1, $2, $3, $4, $5, 'CICLISTA', $6)
     RETURNING id, email, nombre, apellido, rol`,
    [data.email.toLowerCase(), passwordHash, data.nombre, data.apellido, data.telefono ?? null, plan?.id ?? null]
  )
  const usuario = rows[0]
  const tokens = await buildTokens(usuario.id, usuario.email, usuario.rol)
  logger.info({ userId: usuario.id }, 'Usuario registrado')
  res.status(201).json({ ok: true, data: { usuario, ...tokens } })
})

// POST /api/v1/auth/login
export const login = asyncHandler(async (req: Request, res: Response) => {
  const data = loginSchema.parse(req.body)
  const usuario = await queryOne<UsuarioRow>(
    `SELECT id, email, password_hash, nombre, apellido, rol, activo FROM usuarios WHERE email = $1`,
    [data.email.toLowerCase()]
  )
  if (!usuario?.password_hash) throw new AppError('Credenciales inválidas', 401, 'INVALID_CREDENTIALS')
  if (!usuario.activo)         throw new AppError('Cuenta desactivada', 403, 'ACCOUNT_DISABLED')

  const ok = await bcrypt.compare(data.password, usuario.password_hash)
  if (!ok) throw new AppError('Credenciales inválidas', 401, 'INVALID_CREDENTIALS')

  const tokens = await buildTokens(usuario.id, usuario.email, usuario.rol)
  logger.info({ userId: usuario.id }, 'Login exitoso')
  res.json({ ok: true, data: { usuario: { id: usuario.id, email: usuario.email, nombre: usuario.nombre, apellido: usuario.apellido, rol: usuario.rol }, ...tokens } })
})

// POST /api/v1/auth/refresh
export const refresh = asyncHandler(async (req: Request, res: Response) => {
  const { refreshToken } = z.object({ refreshToken: z.string().min(10) }).parse(req.body)
  const { userId, newRefreshToken } = await rotateRefreshToken(refreshToken)

  const usuario = await queryOne<{ email: string; rol: string }>(
    `SELECT email, rol FROM usuarios WHERE id = $1 AND activo = TRUE`, [userId]
  )
  if (!usuario) throw new AppError('Usuario no encontrado', 404)

  const accessToken = signAccessToken({ sub: userId, email: usuario.email, rol: usuario.rol as 'CICLISTA' | 'INSPECTOR' | 'ALIADO' | 'ADMIN' })
  res.json({ ok: true, data: { accessToken, refreshToken: newRefreshToken, expiresIn: expiresInSeconds() } })
})

// POST /api/v1/auth/logout
export const logout = asyncHandler(async (req: Request, res: Response) => {
  const { refreshToken } = z.object({ refreshToken: z.string().optional() }).parse(req.body)
  if (refreshToken) await revokeRefreshToken(refreshToken)
  res.json({ ok: true, data: { message: 'Sesión cerrada correctamente' } })
})

// POST /api/v1/auth/logout-all
export const logoutAll = asyncHandler(async (req: AuthRequest, res: Response) => {
  if (!req.user) throw new AppError('No autenticado', 401)
  const count = await revokeAllUserTokens(req.user.sub)
  res.json({ ok: true, data: { message: `${count} sesión/es cerrada/s` } })
})

// GET /api/v1/auth/me
export const me = asyncHandler(async (req: AuthRequest, res: Response) => {
  if (!req.user) throw new AppError('No autenticado', 401)

  const usuario = await queryOne<{
    id: string; email: string; nombre: string; apellido: string; rol: string
    dni: string | null; cuil: string | null; mxm_verificado: boolean; mxm_nivel: number; plan_nombre: string | null; creado_en: Date
  }>(
    `SELECT u.id, u.email, u.nombre, u.apellido, u.rol, u.dni, u.cuil,
            u.mxm_verificado, u.mxm_nivel, p.nombre AS plan_nombre, u.creado_en
     FROM usuarios u LEFT JOIN planes p ON p.id = u.plan_id
     WHERE u.id = $1 AND u.activo = TRUE`,
    [req.user.sub]
  )
  if (!usuario) throw new AppError('Usuario no encontrado', 404)

  const stats = await queryOne<{ bicicletas: string; cits_activos: string }>(
    `SELECT
       (SELECT COUNT(*) FROM bicicletas WHERE propietario_id = $1)::text AS bicicletas,
       (SELECT COUNT(*) FROM cits WHERE propietario_id = $1 AND estado = 'ACTIVO')::text AS cits_activos`,
    [req.user.sub]
  )

  res.json({ ok: true, data: { ...usuario, stats: { bicicletas: parseInt(stats?.bicicletas ?? '0'), citsActivos: parseInt(stats?.cits_activos ?? '0') } } })
})

// GET /api/v1/auth/mxm
export const mxmAuthorize = asyncHandler(async (_req: Request, res: Response) => {
  const state = crypto.randomUUID()
  res.json({ ok: true, data: { authUrl: getMxMAuthUrl(state), state } })
})

// GET /api/v1/auth/mxm/callback
export const mxmCallback = asyncHandler(async (req: Request, res: Response) => {
  const { code } = z.object({ code: z.string() }).parse(req.query)
  const mxmTokens = await mxmService.exchangeCode(code)
  const identidad = await mxmService.getIdentidad(mxmTokens.access_token)

  let usuario = await queryOne<{ id: string; email: string; rol: string; nombre: string }>(
    `SELECT id, email, rol, nombre FROM usuarios WHERE dni = $1 AND activo = TRUE`, [identidad.dni]
  )
  if (!usuario) {
    const emailMxM = `${identidad.cuil.replace(/-/g,'')}@mxm.mendoza.gob.ar`
    const rows = await query<{ id: string; email: string; rol: string; nombre: string }>(
      `INSERT INTO usuarios (email, nombre, apellido, dni, cuil, rol, mxm_verificado, mxm_nivel, plan_id)
       VALUES ($1,$2,$3,$4,$5,'CICLISTA',TRUE,$6,(SELECT id FROM planes WHERE nombre='libre'))
       RETURNING id, email, rol, nombre`,
      [emailMxM, identidad.nombre, identidad.apellido, identidad.dni, identidad.cuil, identidad.nivel]
    )
    usuario = rows[0]
  }

  const tokens = await buildTokens(usuario.id, usuario.email, usuario.rol)
  res.json({ ok: true, data: { usuario: { id: usuario.id, nombre: usuario.nombre }, ...tokens } })
})
