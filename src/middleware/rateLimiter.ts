// ─── RODAID · Rate Limiting & Throttling ─────────────────
// Sliding window (RateLimiterRedis) — distribuido, sobrevive reinicios
// Fallback transparente a memoria si Redis no está disponible
// Límites por: IP global · IP por endpoint · usuario autenticado · inspector

import {
  RateLimiterRedis, RateLimiterMemory,
  RateLimiterAbstract, RateLimiterRes,
} from 'rate-limiter-flexible'
import Redis from 'ioredis'
import { Request, Response, NextFunction } from 'express'
import { AuthRequest } from '../types'
import { env } from '../config/env'
import { logger } from './logger'

// ══════════════════════════════════════════════════════════
// CLIENTE REDIS COMPARTIDO
// ══════════════════════════════════════════════════════════

let redisClient: Redis | null = null

async function getRedisClient(): Promise<Redis | null> {
  if (redisClient?.status === 'ready') return redisClient

  try {
    const url = env.REDIS_URL || 'redis://127.0.0.1:6379'
    redisClient = new Redis(url, {
      enableReadyCheck:     true,
      maxRetriesPerRequest: 3,
      lazyConnect:          true,
    })
    redisClient.on('error', (err: Error) =>
      logger.warn({ err: err.message }, 'RateLimiter Redis error — usando fallback en memoria')
    )
    await redisClient.connect()
    logger.info('✓ RateLimiter conectado a Redis')
    return redisClient
  } catch {
    logger.warn('RateLimiter: Redis no disponible — usando fallback en memoria')
    return null
  }
}

// ══════════════════════════════════════════════════════════
// FACTORY — crea limiter Redis con fallback a Memory
// ══════════════════════════════════════════════════════════

interface LimiterConfig {
  keyPrefix:  string
  points:     number   // número de requests permitidos
  duration:   number   // ventana en segundos
  blockDuration?: number  // segundos de bloqueo al superar el límite
}

function createLimiter(config: LimiterConfig, client: Redis | null): RateLimiterAbstract {
  const base = {
    keyPrefix:     config.keyPrefix,
    points:        config.points,
    duration:      config.duration,
    blockDuration: config.blockDuration ?? 0,
  }

  if (client?.status === 'ready') {
    return new RateLimiterRedis({ ...base, storeClient: client as any })
  }
  return new RateLimiterMemory(base)
}

// ══════════════════════════════════════════════════════════
// LIMITERS — uno por contexto de uso
// ══════════════════════════════════════════════════════════

let limiters: {
  // Límites globales (sin auth)
  globalIP:      RateLimiterAbstract   // 200 req / 15 min por IP
  // Endpoints de autenticación (ataque de fuerza bruta)
  authLogin:     RateLimiterAbstract   // 5 intentos / 15 min por IP
  authRegister:  RateLimiterAbstract   // 3 registros / hora por IP
  authRefresh:   RateLimiterAbstract   // 10 refreshes / min por IP
  // Usuarios autenticados
  userAPI:       RateLimiterAbstract   // 300 req / min por userId
  // Inspectores — emisión de CITs
  inspectorCIT:  RateLimiterAbstract   // 30 CITs / hora por inspectorId
  // Verificador público — puede recibir mucho tráfico
  verificador:   RateLimiterAbstract   // 100 req / min por IP
  // Denuncia — evitar spam
  denuncia:      RateLimiterAbstract   // 5 denuncias / hora por userId
  // Admin — throttle generoso pero registrado
  admin:         RateLimiterAbstract   // 200 req / min por userId
} | null = null

export async function initRateLimiters(): Promise<void> {
  const client = await getRedisClient()

  limiters = {
    globalIP: createLimiter(
      { keyPrefix: 'rl:global', points: 200, duration: 900 },     // 200/15min
      client
    ),
    authLogin: createLimiter(
      { keyPrefix: 'rl:auth:login', points: 5, duration: 900 },  // 5/15min, bloquea 15min
      client
    ),
    authRegister: createLimiter(
      { keyPrefix: 'rl:auth:register', points: 3, duration: 3600 },  // 3/hora
      client
    ),
    authRefresh: createLimiter(
      { keyPrefix: 'rl:auth:refresh', points: 10, duration: 60 },    // 10/min
      client
    ),
    userAPI: createLimiter(
      { keyPrefix: 'rl:user', points: 300, duration: 60 },           // 300/min por userId
      client
    ),
    inspectorCIT: createLimiter(
      { keyPrefix: 'rl:inspector:cit', points: 30, duration: 3600 }, // 30 CITs/hora
      client
    ),
    verificador: createLimiter(
      { keyPrefix: 'rl:verificador', points: 100, duration: 60 },    // 100/min — endpoint público
      client
    ),
    denuncia: createLimiter(
      { keyPrefix: 'rl:denuncia', points: 5, duration: 3600 },       // 5 denuncias/hora
      client
    ),
    admin: createLimiter(
      { keyPrefix: 'rl:admin', points: 200, duration: 60 },          // 200/min
      client
    ),
  }

  logger.info({
    backend: client?.status === 'ready' ? 'Redis (sliding window)' : 'Memory (fallback)',
    limiters: Object.keys(limiters).length,
  }, '✓ Rate limiters inicializados')
}

// ══════════════════════════════════════════════════════════
// HELPER — ejecuta el limiter y responde 429 si excede
// ══════════════════════════════════════════════════════════

function getClientIP(req: Request): string {
  // Trust X-Forwarded-For en producción (Railway/Render/ALB)
  const forwarded = req.headers['x-forwarded-for']
  if (forwarded) {
    const ip = Array.isArray(forwarded) ? forwarded[0] : forwarded.split(',')[0].trim()
    return ip
  }
  return req.ip ?? req.socket.remoteAddress ?? 'unknown'
}

async function consume(
  limiter:  RateLimiterAbstract,
  key:      string,
  req:      Request,
  res:      Response,
  next:     NextFunction,
  errorMsg: string,
  code:     string,
): Promise<void> {
  try {
    const result = await limiter.consume(key)

    // Headers estándar de rate limiting (RFC 6585 / draft-ietf-httpapi-ratelimit-headers)
    res.setHeader('X-RateLimit-Limit',     limiter.points)
    res.setHeader('X-RateLimit-Remaining', result.remainingPoints)
    res.setHeader('X-RateLimit-Reset',     new Date(Date.now() + result.msBeforeNext).toISOString())

    next()
  } catch (err) {
    if (err instanceof RateLimiterRes) {
      const retryAfterSec = Math.ceil(err.msBeforeNext / 1000)

      res.setHeader('X-RateLimit-Limit',     limiter.points)
      res.setHeader('X-RateLimit-Remaining', 0)
      res.setHeader('X-RateLimit-Reset',     new Date(Date.now() + err.msBeforeNext).toISOString())
      res.setHeader('Retry-After',           retryAfterSec)

      logger.warn({
        key,
        code,
        ip:         getClientIP(req),
        path:       req.path,
        method:     req.method,
        retryAfter: retryAfterSec,
      }, `Rate limit excedido · ${code}`)

      res.status(429).json({
        ok:    false,
        error: {
          code,
          message:    errorMsg,
          retryAfter: retryAfterSec,
        },
      })
    } else {
      // Error interno del limiter — no bloquear al usuario
      logger.error({ err }, 'Rate limiter error interno — request permitido')
      next()
    }
  }
}

// ══════════════════════════════════════════════════════════
// MIDDLEWARES EXPORTADOS — uno por tipo de endpoint
// ══════════════════════════════════════════════════════════

// ── Global: todas las rutas ────────────────────────────────
export function globalRateLimit(req: Request, res: Response, next: NextFunction): void {
  if (!limiters) { next(); return }
  const ip = getClientIP(req)
  consume(limiters.globalIP, ip, req, res, next,
    'Demasiadas solicitudes desde esta IP. Reintentá en 15 minutos.',
    'RATE_LIMIT_IP'
  )
}

// ── Auth: POST /auth/login ─────────────────────────────────
export function loginRateLimit(req: Request, res: Response, next: NextFunction): void {
  if (!limiters) { next(); return }
  // Clave por IP — combate fuerza bruta contra emails conocidos
  const ip = getClientIP(req)
  consume(limiters.authLogin, `${ip}`, req, res, next,
    'Demasiados intentos de inicio de sesión. Cuenta bloqueada temporalmente 15 minutos.',
    'LOGIN_RATE_LIMIT'
  )
}

// ── Auth: POST /auth/register ──────────────────────────────
export function registerRateLimit(req: Request, res: Response, next: NextFunction): void {
  if (!limiters) { next(); return }
  const ip = getClientIP(req)
  consume(limiters.authRegister, ip, req, res, next,
    'Límite de registros desde esta IP alcanzado. Reintentá en 1 hora.',
    'REGISTER_RATE_LIMIT'
  )
}

// ── Auth: POST /auth/refresh ───────────────────────────────
export function refreshRateLimit(req: Request, res: Response, next: NextFunction): void {
  if (!limiters) { next(); return }
  const ip = getClientIP(req)
  consume(limiters.authRefresh, ip, req, res, next,
    'Demasiadas renovaciones de token. Reintentá en 1 minuto.',
    'REFRESH_RATE_LIMIT'
  )
}

// ── Usuario autenticado — límite por userId ────────────────
export function userRateLimit(req: AuthRequest, res: Response, next: NextFunction): void {
  if (!limiters) { next(); return }
  // Si no hay userId, caer al límite global por IP
  const key = req.user?.sub ?? getClientIP(req)
  consume(limiters.userAPI, key, req, res, next,
    'Demasiadas solicitudes. Tu cuenta está limitada temporalmente.',
    'USER_RATE_LIMIT'
  )
}

// ── Inspector: POST /cit/iniciar ───────────────────────────
export function inspectorCITRateLimit(req: AuthRequest, res: Response, next: NextFunction): void {
  if (!limiters) { next(); return }
  const key = req.user?.sub ?? getClientIP(req)
  consume(limiters.inspectorCIT, key, req, res, next,
    'Límite de CITs por hora alcanzado. El protocolo permite máximo 30 certificaciones por hora.',
    'INSPECTOR_CIT_RATE_LIMIT'
  )
}

// ── Verificador público — alta tolerancia ──────────────────
export function verificadorRateLimit(req: Request, res: Response, next: NextFunction): void {
  if (!limiters) { next(); return }
  const ip = getClientIP(req)
  consume(limiters.verificador, ip, req, res, next,
    'Demasiadas verificaciones desde esta IP. Reintentá en 1 minuto.',
    'VERIFICADOR_RATE_LIMIT'
  )
}

// ── Denuncia — evitar spam ─────────────────────────────────
export function denunciaRateLimit(req: AuthRequest, res: Response, next: NextFunction): void {
  if (!limiters) { next(); return }
  const key = req.user?.sub ?? getClientIP(req)
  consume(limiters.denuncia, key, req, res, next,
    'Límite de denuncias por hora alcanzado. Si es urgente, contactá al 911.',
    'DENUNCIA_RATE_LIMIT'
  )
}

// ── Admin ──────────────────────────────────────────────────
export function adminRateLimit(req: AuthRequest, res: Response, next: NextFunction): void {
  if (!limiters) { next(); return }
  const key = req.user?.sub ?? getClientIP(req)
  consume(limiters.admin, key, req, res, next,
    'Límite de solicitudes admin alcanzado.',
    'ADMIN_RATE_LIMIT'
  )
}

// ══════════════════════════════════════════════════════════
// CONSULTA DE ESTADO — para el endpoint /admin/rate-limits
// ══════════════════════════════════════════════════════════

export async function getRateLimitStatus(identifier: string): Promise<Record<string, unknown>> {
  if (!limiters) return { status: 'no_inicializado' }

  const results: Record<string, unknown> = {}
  const entries = Object.entries(limiters) as [string, RateLimiterAbstract][]

  for (const [name, limiter] of entries) {
    try {
      const res = await Promise.race([
        (limiter as any).get(identifier),
        new Promise<null>((_, rej) => setTimeout(() => rej(new Error('timeout')), 2000)),
      ])
      results[name] = res
        ? {
            consumedPoints:   (res as any).consumedPoints,
            remainingPoints:  limiter.points - (res as any).consumedPoints,
            limit:            limiter.points,
            msBeforeReset:    (res as any).msBeforeNext,
          }
        : { consumedPoints: 0, remainingPoints: limiter.points, limit: limiter.points }
    } catch {
      results[name] = { consumedPoints: 0, remainingPoints: limiter.points, limit: limiter.points }
    }
  }

  return results
}

// ── Limpiar limiters (para tests) ─────────────────────────
export async function resetRateLimit(key: string, limitName?: string): Promise<void> {
  if (!limiters) return
  const targets = limitName
    ? [limiters[limitName as keyof typeof limiters]]
    : Object.values(limiters)
  // Fire-and-forget con timeout individual para no bloquear
  await Promise.allSettled(
    (targets as RateLimiterAbstract[]).map(l =>
      Promise.race([
        (l as any).delete(key).catch(() => {}),
        new Promise<void>(r => setTimeout(r, 500)),
      ])
    )
  )
}

export async function closeRateLimiters(): Promise<void> {
  if (redisClient && redisClient.status !== 'end') {
    await redisClient.quit()
    redisClient = null
  }
}
