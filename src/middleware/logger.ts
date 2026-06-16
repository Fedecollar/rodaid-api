// ─── RODAID · Logger (Pino) ───────────────────────────────
import pino from 'pino'
import { isDev } from '../config/env'

export const logger = pino({
  level: isDev ? 'debug' : 'info',
  transport: isDev
    ? { target: 'pino-pretty', options: { colorize: true, translateTime: 'HH:MM:ss', ignore: 'pid,hostname' } }
    : undefined,
  redact: ['req.headers.authorization', 'body.password', 'body.passwordHash'],
  base: { service: 'rodaid-api' },
})

// Middleware de logging para Express
import { Request, Response, NextFunction } from 'express'

export function requestLogger(req: Request, res: Response, next: NextFunction) {
  const start = Date.now()
  res.on('finish', () => {
    const ms = Date.now() - start
    const level = res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info'
    logger[level]({ method: req.method, url: req.url, status: res.statusCode, ms })
  })
  next()
}
