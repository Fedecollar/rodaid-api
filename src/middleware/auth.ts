// ─── RODAID · Middleware de Autenticación ─────────────────
import { Response, NextFunction } from 'express'
import { AuthRequest, JWTPayload } from '../types'
import { verifyAccessToken } from '../services/jwt.service'
import { AppError } from './errorHandler'

// Verifica JWT y adjunta payload a req.user
export function auth(req: AuthRequest, res: Response, next: NextFunction) {
  const header = req.headers.authorization
  if (!header?.startsWith('Bearer ')) {
    return res.status(401).json({ ok: false, error: { code: 'NO_TOKEN', message: 'Token requerido' } })
  }
  try {
    req.user = verifyAccessToken(header.split(' ')[1])
    next()
  } catch (err) {
    if (err instanceof AppError) {
      return res.status(err.statusCode).json({ ok: false, error: { code: err.code, message: err.message } })
    }
    return res.status(401).json({ ok: false, error: { code: 'TOKEN_INVALID', message: 'Token inválido' } })
  }
}

// Factory para requerir roles específicos
export function requireRole(...roles: JWTPayload['rol'][]) {
  return (req: AuthRequest, res: Response, next: NextFunction) => {
    if (!req.user) return res.status(401).json({ ok: false, error: { code: 'UNAUTHENTICATED', message: 'No autenticado' } })
    if (!roles.includes(req.user.rol)) {
      return res.status(403).json({ ok: false, error: { code: 'FORBIDDEN', message: `Rol requerido: ${roles.join(' | ')}` } })
    }
    next()
  }
}

export const onlyInspector = [auth, requireRole('INSPECTOR', 'ADMIN')]
export const onlyAdmin      = [auth, requireRole('ADMIN')]
export const authenticated  = [auth]
