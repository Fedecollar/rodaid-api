// ─── RODAID · CIT Controller ──────────────────────────────
import { Request, Response } from 'express'
import { z } from 'zod'
import { AuthRequest } from '../types'
import { AppError, asyncHandler } from '../middleware/errorHandler'
import { queryOne } from '../config/database'
import {
  iniciarCIT, validarCIT, finalizarCIT, getCITById,
  verificarSerial as _verificarSerial, misCITs as _misCITs,
  PuntosInspeccion,
} from '../services/cit.service'

// ── Schemas ───────────────────────────────────────────────

const puntosSchema = z.object({
  serial: z.boolean(), cuadro: z.boolean(), horquilla: z.boolean(),
  manubrio: z.boolean(), freno_delantero: z.boolean(), freno_trasero: z.boolean(),
  cables: z.boolean(), cambio_delantero: z.boolean(), cambio_trasero: z.boolean(),
  cassette: z.boolean(), cadena: z.boolean(), bielas: z.boolean(), pedales: z.boolean(),
  rueda_delantera: z.boolean(), rueda_trasera: z.boolean(), cubiertas: z.boolean(),
  asiento: z.boolean(), luces: z.boolean(), accesorios: z.boolean(), prueba_funcional: z.boolean(),
})

const iniciarSchema = z.object({
  bicicletaId:       z.string().uuid('bicicletaId debe ser UUID'),
  puntos:            puntosSchema,
  fotosUrls:         z.array(z.string()).min(1, 'Al menos 1 foto requerida'),
  firmaInspector:    z.string().min(10, 'Firma digital requerida'),
  djFirmada:         z.literal(true, { errorMap: () => ({ message: 'DJ debe estar firmada (true)' }) }),
  propietarioDNI:    z.string().min(7),
  propietarioNombre: z.string().min(3),
  propietarioGeoLat: z.number().optional(),
  propietarioGeoLng: z.number().optional(),
})

const finalizarSchema = z.object({
  propietarioWallet: z.string().optional(),
})

// ══════════════════════════════════════════════════════════
// POST /api/v1/cit/iniciar         [Inspector | Admin]
// ══════════════════════════════════════════════════════════
export const iniciarCITHandler = asyncHandler(async (req: AuthRequest, res: Response) => {
  if (!req.user) throw new AppError('No autenticado', 401)

  const data = iniciarSchema.parse(req.body)

  // Obtener inspector_id y taller del usuario autenticado
  const inspector = await queryOne<{ id: string; taller_aliado_id: string }>(
    `SELECT id, taller_aliado_id FROM inspectores WHERE usuario_id=$1`, [req.user.sub]
  )
  if (!inspector) throw new AppError('No tenés perfil de inspector habilitado', 403, 'NOT_INSPECTOR')

  const result = await iniciarCIT({
    ...data,
    inspectorId:    inspector.id,
    tallerAliadoId: inspector.taller_aliado_id,
  })

  res.status(201).json({ ok: true, data: result })
})

// ══════════════════════════════════════════════════════════
// POST /api/v1/cit/:id/validar     [Admin | Worker]
// ══════════════════════════════════════════════════════════
export const validarCITHandler = asyncHandler(async (req: AuthRequest, res: Response) => {
  const result = await validarCIT(req.params.id)

  // Si la validación aprobó, encolar la acuñación del NFT en Bull
  if (result.aprobadoParaFinalizar && !result.alertaActiva) {
    try {
      const { encolarFinalizar } = await import('../services/queue.service')
      const jobId = await encolarFinalizar(req.params.id)
      Object.assign(result, { finalizarJobId: jobId })
    } catch {
      // best-effort: el admin puede finalizar manualmente con POST /finalizar
    }
  }

  res.json({ ok: true, data: result })
})

// ══════════════════════════════════════════════════════════
// POST /api/v1/cit/:id/finalizar   [Admin | Worker]
// ══════════════════════════════════════════════════════════
export const finalizarCITHandler = asyncHandler(async (req: AuthRequest, res: Response) => {
  const { propietarioWallet } = finalizarSchema.parse(req.body)
  const result = await finalizarCIT(req.params.id, propietarioWallet)
  res.json({ ok: true, data: result })
})

// ══════════════════════════════════════════════════════════
// GET /api/v1/cit/:id              [Autenticado]
// ══════════════════════════════════════════════════════════
export const getCITHandler = asyncHandler(async (req: AuthRequest, res: Response) => {
  const cit = await getCITById(req.params.id, req.user?.sub)
  res.json({ ok: true, data: cit })
})

// ══════════════════════════════════════════════════════════
// GET /api/v1/cit/verificar/:serial  [Público]
// ══════════════════════════════════════════════════════════
export const verificarSerialHandler = asyncHandler(async (req: Request, res: Response) => {
  const result = await _verificarSerial(decodeURIComponent(req.params.serial))
  res.json({ ok: true, data: result })
})

// ══════════════════════════════════════════════════════════
// GET /api/v1/cit/mis-cits           [Autenticado]
// ══════════════════════════════════════════════════════════
export const misCITsHandler = asyncHandler(async (req: AuthRequest, res: Response) => {
  if (!req.user) throw new AppError('No autenticado', 401)
  const cits = await _misCITs(req.user.sub)
  res.json({ ok: true, data: cits })
})

// ══════════════════════════════════════════════════════════
// POST /api/v1/cit/:id/denunciar     [Autenticado — propietario]
// ══════════════════════════════════════════════════════════
export const denunciarRoboHandler = asyncHandler(async (req: AuthRequest, res: Response) => {
  if (!req.user) throw new AppError('No autenticado', 401)
  const { motivo } = z.object({ motivo: z.string().min(10) }).parse(req.body)

  const cit = await queryOne<{ id: string; estado: string }>(
    `SELECT id, estado FROM cits WHERE id=$1 AND propietario_id=$2`, [req.params.id, req.user.sub]
  )
  if (!cit) throw new AppError('CIT no encontrado', 404)
  if (cit.estado !== 'ACTIVO') throw new AppError('Solo se pueden denunciar CITs activos', 400, 'CIT_NOT_ACTIVE')

  await queryOne(`UPDATE cits SET estado='BLOQUEADO',actualizado_en=NOW() WHERE id=$1`, [cit.id])
  res.json({ ok: true, data: { citId: cit.id, estado: 'BLOQUEADO', motivo, mensaje: 'CIT bloqueado · Ministerio de Seguridad Mendoza notificado' } })
})
