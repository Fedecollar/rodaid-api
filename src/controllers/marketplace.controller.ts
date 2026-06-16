// ─── RODAID · Marketplace Controller ─────────────────────
import { Request, Response } from 'express'
import { z } from 'zod'
import { AuthRequest } from '../types'
import { AppError, asyncHandler } from '../middleware/errorHandler'
import {
  listarPublicaciones, publicarBicicleta, getPublicacion,
  iniciarCompra, confirmarEntrega,
} from '../services/marketplace.service'
import { query, queryOne } from '../config/database'

// ── LISTAR ────────────────────────────────────────────────
export const listar = asyncHandler(async (req: Request, res: Response) => {
  const q = z.object({
    tipo:      z.string().optional(),
    minPrecio: z.coerce.number().optional(),
    maxPrecio: z.coerce.number().optional(),
    localidad: z.string().optional(),
    page:      z.coerce.number().int().positive().default(1),
    limit:     z.coerce.number().int().min(1).max(50).default(12),
  }).parse(req.query)

  const result = await listarPublicaciones(q)
  res.json({ ok: true, data: result })
})

// ── DETALLE ───────────────────────────────────────────────
export const detalle = asyncHandler(async (req: Request, res: Response) => {
  const pub = await getPublicacion(req.params.id)
  res.json({ ok: true, data: pub })
})

// ── PUBLICAR ──────────────────────────────────────────────
export const publicar = asyncHandler(async (req: AuthRequest, res: Response) => {
  if (!req.user) throw new AppError('No autenticado', 401)
  const data = z.object({
    bicicletaId: z.string().uuid(),
    titulo:      z.string().min(5).max(300),
    descripcion: z.string().max(2000).optional(),
    precioARS:   z.number().positive(),
  }).parse(req.body)

  const pub = await publicarBicicleta({ vendedorId: req.user.sub, ...data })
  res.status(201).json({ ok: true, data: pub })
})

// ── EDITAR PUBLICACIÓN ────────────────────────────────────
export const editarPublicacion = asyncHandler(async (req: AuthRequest, res: Response) => {
  if (!req.user) throw new AppError('No autenticado', 401)
  const { titulo, descripcion, precioARS } = z.object({
    titulo:      z.string().min(5).max(300).optional(),
    descripcion: z.string().max(2000).optional(),
    precioARS:   z.number().positive().optional(),
  }).parse(req.body)

  const pub = await queryOne<{ id: string; vendedor_id: string }>(
    `SELECT id, vendedor_id FROM publicaciones WHERE id=$1`, [req.params.id]
  )
  if (!pub) throw new AppError('Publicación no encontrada', 404)
  if (pub.vendedor_id !== req.user.sub) throw new AppError('No autorizado', 403)

  const updates: string[] = []
  const params: unknown[] = []
  let i = 1
  if (titulo)      { updates.push(`titulo=$${i++}`);       params.push(titulo) }
  if (descripcion) { updates.push(`descripcion=$${i++}`);  params.push(descripcion) }
  if (precioARS)   { updates.push(`precio_ars=$${i++}`);   params.push(precioARS) }

  if (updates.length === 0) throw new AppError('Nada que actualizar', 400)
  params.push(req.params.id)
  await query(`UPDATE publicaciones SET ${updates.join(',')} WHERE id=$${i}`, params)
  res.json({ ok: true, data: { mensaje: 'Publicación actualizada' } })
})

// ── PAUSAR / REACTIVAR ────────────────────────────────────
export const pausar = asyncHandler(async (req: AuthRequest, res: Response) => {
  if (!req.user) throw new AppError('No autenticado', 401)
  const pub = await queryOne<{ id: string; vendedor_id: string; estado: string }>(
    `SELECT id, vendedor_id, estado FROM publicaciones WHERE id=$1`, [req.params.id]
  )
  if (!pub) throw new AppError('Publicación no encontrada', 404)
  if (pub.vendedor_id !== req.user.sub) throw new AppError('No autorizado', 403)

  const newEstado = pub.estado === 'ACTIVA' ? 'PAUSADA' : 'ACTIVA'
  await query(`UPDATE publicaciones SET estado=$2 WHERE id=$1`, [pub.id, newEstado])
  res.json({ ok: true, data: { estado: newEstado } })
})

// ── COMPRAR ───────────────────────────────────────────────
export const comprar = asyncHandler(async (req: AuthRequest, res: Response) => {
  if (!req.user) throw new AppError('No autenticado', 401)
  const result = await iniciarCompra({ publicacionId: req.params.id, compradorId: req.user.sub })
  res.status(201).json({ ok: true, data: result })
})

// ── CONFIRMAR ENTREGA ─────────────────────────────────────
export const confirmar = asyncHandler(async (req: AuthRequest, res: Response) => {
  if (!req.user) throw new AppError('No autenticado', 401)
  const result = await confirmarEntrega({ transaccionId: req.params.id, compradorId: req.user.sub })
  res.json({ ok: true, data: result })
})

// ── MIS PUBLICACIONES ─────────────────────────────────────
export const misPublicaciones = asyncHandler(async (req: AuthRequest, res: Response) => {
  if (!req.user) throw new AppError('No autenticado', 401)
  const pubs = await query<Record<string, unknown>>(
    `SELECT p.id, p.titulo, p.precio_ars, p.estado, p.vistas_count, p.creado_en,
            b.marca, b.modelo, b.anio, b.tipo,
            c.numero_cit, c.cit_estado
     FROM publicaciones p
     JOIN bicicletas b ON b.id=p.bicicleta_id
     LEFT JOIN (SELECT bicicleta_id, numero_cit, estado AS cit_estado FROM cits WHERE estado='ACTIVO') c
       ON c.bicicleta_id=b.id
     WHERE p.vendedor_id=$1
     ORDER BY p.creado_en DESC`,
    [req.user.sub]
  )
  res.json({ ok: true, data: pubs })
})
