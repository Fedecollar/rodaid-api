import { Router } from 'express'
import { authenticated, onlyInspector, onlyAdmin } from '../middleware/auth'

// Auth
import { register, login, refresh, logout, logoutAll, me, mxmAuthorize, mxmCallback } from '../controllers/auth.controller'
// CIT
import { iniciarCITHandler, validarCITHandler, finalizarCITHandler, getCITHandler, verificarSerialHandler, misCITsHandler, denunciarRoboHandler } from '../controllers/cit.controller'
// Marketplace
import { listar, detalle, publicar, editarPublicacion, pausar, comprar, confirmar, misPublicaciones } from '../controllers/marketplace.controller'
// Bicicletas (Garaje Digital)
import { getBicicletas, registrarBicicleta, getBicicleta, actualizarBicicleta } from '../controllers/bicicletas.controller'
import { denunciar, alertasPorSerial, recuperar, verMisDenuncias } from '../controllers/seguridad.controller'
import {
  loginRateLimit, registerRateLimit, refreshRateLimit,
  userRateLimit, inspectorCITRateLimit, verificadorRateLimit,
  denunciaRateLimit, adminRateLimit, getRateLimitStatus,
} from '../middleware/rateLimiter'

const r: Router = Router()

// ── Auth ──────────────────────────────────────────────────
r.post('/auth/register',     registerRateLimit as any, register)
r.post('/auth/login',        loginRateLimit as any, login)
r.post('/auth/refresh',      refreshRateLimit as any, refresh)
r.post('/auth/logout',       logout)
r.post('/auth/logout-all',   ...authenticated, userRateLimit as any, logoutAll)
r.get ('/auth/me',           ...authenticated, userRateLimit as any, me)
r.get ('/auth/mxm',          mxmAuthorize)
r.get ('/auth/mxm/callback', mxmCallback)

// ── CIT ───────────────────────────────────────────────────
r.get ('/cit/verificar/:serial',             verificadorRateLimit as any, verificarSerialHandler)   // público
r.get ('/cit/mis-cits',     ...authenticated, userRateLimit as any, misCITsHandler)
r.post('/cit/iniciar',      ...onlyInspector, inspectorCITRateLimit as any, iniciarCITHandler)
r.post('/cit/:id/validar',  ...onlyAdmin,     validarCITHandler)
r.post('/cit/:id/finalizar',...onlyAdmin,     finalizarCITHandler)
r.post('/cit/:id/denunciar',...authenticated, denunciarRoboHandler)
r.get ('/cit/:id',          ...authenticated, userRateLimit as any, getCITHandler)

// ── Marketplace ───────────────────────────────────────────
r.get ('/marketplace',                          listar)                // público
r.get ('/marketplace/mis-publicaciones', ...authenticated, misPublicaciones)
r.get ('/marketplace/:id',                      detalle)               // público
r.post('/marketplace',          ...authenticated, userRateLimit as any, publicar)
r.patch('/marketplace/:id',     ...authenticated, editarPublicacion)
r.patch('/marketplace/:id/pausar', ...authenticated, pausar)
r.post('/marketplace/:id/comprar', ...authenticated, userRateLimit as any, comprar)
r.post('/transacciones/:id/confirmar', ...authenticated, confirmar)

// ── Garaje Digital / Bicicletas ───────────────────────────
r.get ('/usuario/bicicletas',        ...authenticated, getBicicletas)
r.post('/usuario/bicicletas',        ...authenticated, registrarBicicleta)
r.get ('/usuario/bicicletas/:id',    ...authenticated, getBicicleta)
r.patch('/usuario/bicicletas/:id',   ...authenticated, actualizarBicicleta)

// ── Seguridad ─────────────────────────────────────────────
r.post('/seguridad/denunciar',                  ...authenticated, denunciaRateLimit as any, denunciar)
r.get ('/seguridad/alertas/:serial',                              verificadorRateLimit as any, alertasPorSerial)  // público
r.post('/seguridad/denuncias/:id/recuperar',    ...authenticated, recuperar)
r.get ('/seguridad/mis-denuncias',              ...authenticated, verMisDenuncias)

// ── Admin: rate limit management ─────────────────────────
r.get('/admin/rate-limits/:identifier', ...onlyAdmin, adminRateLimit as any, async (req, res) => {
  const status = await getRateLimitStatus(req.params.identifier)
  res.json({ ok: true, data: { identifier: req.params.identifier, limits: status } })
})

// ── Health + Queue stats ──────────────────────────────────
r.get('/health', async (_req, res) => {
  const { queueStats } = await import('../services/queue.service')
  const queues = await queueStats().catch(() => ({ status: 'error' }))
  res.json({ ok: true, service: 'rodaid-api', version: '0.1.0', timestamp: new Date().toISOString(), queues })
})

// ── Admin: queue management ───────────────────────────────
r.get ('/admin/queue/stats',       ...onlyAdmin, adminRateLimit as any, async (_req, res) => {
  const { queueStats } = await import('../services/queue.service')
  res.json({ ok: true, data: await queueStats() })
})
r.post('/admin/queue/limpiar/:cola', ...onlyAdmin, async (req, res) => {
  const { limpiarFallidos } = await import('../services/queue.service')
  const n = await limpiarFallidos(req.params.cola as 'validar' | 'finalizar' | 'notif')
  res.json({ ok: true, data: { eliminados: n, cola: req.params.cola } })
})

export default r
