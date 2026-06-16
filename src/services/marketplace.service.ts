// ─── RODAID · Marketplace Service ────────────────────────
import { query, queryOne, transaction } from '../config/database'
import { logger } from '../middleware/logger'
import { AppError } from '../middleware/errorHandler'

// ══════════════════════════════════════════════════════════
// LISTAR — GET /marketplace
// ══════════════════════════════════════════════════════════

export interface FiltrosMarketplace {
  tipo?:   string
  minPrecio?: number
  maxPrecio?: number
  localidad?: string
  page?:   number
  limit?:  number
}

export async function listarPublicaciones(filtros: FiltrosMarketplace = {}) {
  const { tipo, minPrecio, maxPrecio, localidad, page = 1, limit = 12 } = filtros
  const offset = (page - 1) * limit

  // Construir WHERE dinámico
  const conds: string[] = ["p.estado = 'ACTIVA'"]
  const params: unknown[] = []
  let i = 1

  if (tipo)       { conds.push(`b.tipo = $${i++}`);                  params.push(tipo.toUpperCase()) }
  if (minPrecio)  { conds.push(`p.precio_ars >= $${i++}`);           params.push(minPrecio) }
  if (maxPrecio)  { conds.push(`p.precio_ars <= $${i++}`);           params.push(maxPrecio) }
  if (localidad)  { conds.push(`ta.localidad ILIKE $${i++}`);        params.push(`%${localidad}%`) }

  const where = conds.join(' AND ')

  const [total] = await query<{ count: string }>(
    `SELECT COUNT(*)::text AS count
     FROM publicaciones p
     JOIN bicicletas b ON b.id = p.bicicleta_id
     LEFT JOIN cits c ON c.bicicleta_id = b.id AND c.estado = 'ACTIVO'
     LEFT JOIN talleres_aliados ta ON ta.id = c.taller_aliado_id
     WHERE ${where}`,
    params
  )

  const items = await query<Record<string, unknown>>(
    `SELECT
       p.id, p.titulo, p.descripcion, p.precio_ars, p.vistas_count, p.creado_en,
       b.numero_serie, b.marca, b.modelo, b.anio, b.tipo AS tipo_bicicleta, b.color, b.fotos,
       c.numero_cit, c.estado AS cit_estado, c.puntos AS cit_puntos,
       c.hash_sha256, c.nft_token_id, c.km_auditados,
       u.nombre AS vendedor_nombre, u.id AS vendedor_id,
       ta.nombre AS taller, ta.localidad
     FROM publicaciones p
     JOIN bicicletas b ON b.id = p.bicicleta_id
     JOIN usuarios   u ON u.id = p.vendedor_id
     LEFT JOIN cits c ON c.bicicleta_id = b.id AND c.estado = 'ACTIVO'
     LEFT JOIN talleres_aliados ta ON ta.id = c.taller_aliado_id
     WHERE ${where}
     ORDER BY p.creado_en DESC
     LIMIT $${i++} OFFSET $${i++}`,
    [...params, limit, offset]
  )

  // Incrementar vistas en batch (fire-and-forget)
  if (items.length > 0) {
    const ids = items.map(r => r.id)
    query(`UPDATE publicaciones SET vistas_count = vistas_count + 1 WHERE id = ANY($1::uuid[])`, [ids])
      .catch(() => {}) // best-effort
  }

  return {
    items,
    pagination: {
      page, limit,
      total:      parseInt(total?.count ?? '0'),
      totalPages: Math.ceil(parseInt(total?.count ?? '0') / limit),
    },
  }
}

// ══════════════════════════════════════════════════════════
// PUBLICAR — POST /marketplace
// ══════════════════════════════════════════════════════════

export async function publicarBicicleta(input: {
  vendedorId: string; bicicletaId: string
  titulo: string; descripcion?: string; precioARS: number
}) {
  // La bicicleta debe tener CIT activo para publicarse
  const citActivo = await queryOne<{ id: string; km_auditados: number }>(
    `SELECT c.id, c.km_auditados
     FROM cits c WHERE c.bicicleta_id=$1 AND c.propietario_id=$2 AND c.estado='ACTIVO'`,
    [input.bicicletaId, input.vendedorId]
  )
  if (!citActivo) {
    throw new AppError(
      'La bicicleta debe tener un CIT activo para publicarse en el Marketplace',
      422, 'CIT_REQUERIDO'
    )
  }

  // Solo puede haber una publicación activa o en escrow por bicicleta
  const pubActiva = await queryOne<{ id: string }>(
    `SELECT id FROM publicaciones WHERE bicicleta_id=$1 AND estado IN ('ACTIVA','PAUSADA')`,
    [input.bicicletaId]
  )
  if (pubActiva) {
    throw new AppError('Esta bicicleta ya tiene una publicación activa o en proceso de venta', 409, 'PUBLICACION_DUPLICADA')
  }

  const rows = await query<{ id: string; titulo: string; precio_ars: string; creado_en: Date }>(
    `INSERT INTO publicaciones (vendedor_id, bicicleta_id, titulo, descripcion, precio_ars)
     VALUES ($1,$2,$3,$4,$5)
     RETURNING id, titulo, precio_ars, creado_en`,
    [input.vendedorId, input.bicicletaId, input.titulo, input.descripcion ?? null, input.precioARS]
  )

  logger.info({ publicacionId: rows[0].id, vendedorId: input.vendedorId }, 'Bicicleta publicada en Marketplace')
  return rows[0]
}

// ══════════════════════════════════════════════════════════
// DETALLE — GET /marketplace/:id
// ══════════════════════════════════════════════════════════

export async function getPublicacion(publicacionId: string) {
  const pub = await queryOne<Record<string, unknown>>(
    `SELECT
       p.id, p.titulo, p.descripcion, p.precio_ars, p.estado, p.vistas_count, p.creado_en,
       b.id AS bicicleta_id, b.numero_serie, b.marca, b.modelo, b.anio, b.tipo, b.color, b.fotos,
       c.numero_cit, c.estado AS cit_estado, c.puntos AS cit_puntos, c.hash_sha256,
       c.nft_token_id, c.km_auditados, c.fecha_emision, c.fecha_vencimiento,
       c.bfa_tx_hash,
       u.id AS vendedor_id, u.nombre AS vendedor_nombre, u.apellido AS vendedor_apellido,
       ta.nombre AS taller, ta.localidad, ta.lat, ta.lng
     FROM publicaciones p
     JOIN bicicletas b ON b.id = p.bicicleta_id
     JOIN usuarios   u ON u.id = p.vendedor_id
     LEFT JOIN cits c ON c.bicicleta_id = b.id AND c.estado = 'ACTIVO'
     LEFT JOIN talleres_aliados ta ON ta.id = c.taller_aliado_id
     WHERE p.id = $1`,
    [publicacionId]
  )

  if (!pub) throw new AppError('Publicación no encontrada', 404, 'PUB_NOT_FOUND')

  await query(`UPDATE publicaciones SET vistas_count=vistas_count+1 WHERE id=$1`, [publicacionId])
    .catch(() => {})

  return pub
}

// ══════════════════════════════════════════════════════════
// INICIAR COMPRA — POST /marketplace/:id/comprar
// RODAID PAY · Escrow
// ══════════════════════════════════════════════════════════

export async function iniciarCompra(input: {
  publicacionId: string; compradorId: string
}) {
  const pub = await queryOne<{
    id: string; vendedor_id: string; bicicleta_id: string; precio_ars: string; estado: string
  }>(
    `SELECT id, vendedor_id, bicicleta_id, precio_ars, estado FROM publicaciones WHERE id=$1`,
    [input.publicacionId]
  )

  if (!pub) throw new AppError('Publicación no encontrada', 404)
  if (pub.vendedor_id === input.compradorId) throw new AppError('No podés comprar tu propia publicación', 400, 'SELF_PURCHASE')

  // Verificar escrow existente ANTES de chequear estado (da error más informativo)
  const txActiva = await queryOne<{ id: string }>(
    `SELECT id FROM transacciones WHERE publicacion_id=$1 AND estado_pago='EN_ESCROW'`,
    [input.publicacionId]
  )
  if (txActiva) throw new AppError('Ya existe una transacción activa para esta publicación', 409, 'TX_ALREADY_EXISTS')

  if (pub.estado !== 'ACTIVA') throw new AppError('Esta publicación ya no está disponible', 409, 'PUB_NOT_ACTIVE')

  const montoARS   = parseFloat(pub.precio_ars)
  const comisionARS = Math.round(montoARS * 0.025 * 100) / 100  // 2.5% RODAID

  // Crear transacción en estado PENDIENTE (escrow no liberado aún)
  const txRows = await transaction(async (client) => {
    const tx = await client.query<{ id: string }>(
      `INSERT INTO transacciones (publicacion_id, comprador_id, vendedor_id, monto_ars, comision_ars)
       VALUES ($1,$2,$3,$4,$5) RETURNING id`,
      [input.publicacionId, input.compradorId, pub.vendedor_id, montoARS, comisionARS]
    )
    // Reservar la publicación para que nadie más la compre simultáneamente
    await client.query(
      `UPDATE publicaciones SET estado='PAUSADA' WHERE id=$1`, [input.publicacionId]
    )
    return tx.rows
  })

  const transaccionId = txRows[0].id

  // STUB MercadoPago: en producción → crear preferencia MP y devolver init_point
  const mpPreferenceId = `MP-STUB-${transaccionId.slice(0,8)}`
  await query(
    `UPDATE transacciones SET mp_preference_id=$2, estado_pago='EN_ESCROW' WHERE id=$1`,
    [transaccionId, mpPreferenceId]
  )

  logger.info({ transaccionId, compradorId: input.compradorId, montoARS }, 'Compra iniciada · escrow RODAID PAY')

  return {
    transaccionId,
    montoARS,
    comisionARS,
    estadoPago:      'EN_ESCROW',
    // En producción: init_point de MercadoPago
    pagoUrl:         `https://www.mercadopago.com.ar/checkout/v1/redirect?pref_id=${mpPreferenceId}`,
    mpPreferenceId,
    instrucciones:   'Completá el pago en MercadoPago. Una vez confirmado, el vendedor recibirá los fondos menos la comisión RODAID (2.5%).',
  }
}

// ══════════════════════════════════════════════════════════
// CONFIRMAR ENTREGA — POST /marketplace/transacciones/:id/confirmar
// Libera el escrow y transfiere el NFT
// ══════════════════════════════════════════════════════════

export async function confirmarEntrega(input: {
  transaccionId: string; compradorId: string
}) {
  const tx = await queryOne<{
    id: string; publicacion_id: string; comprador_id: string; vendedor_id: string
    monto_ars: string; comision_ars: string; estado_pago: string
    bicicleta_id: string; nft_token_id: number | null
  }>(
    `SELECT t.*, p.bicicleta_id, c.nft_token_id
     FROM transacciones t
     JOIN publicaciones p ON p.id = t.publicacion_id
     LEFT JOIN cits c ON c.bicicleta_id = p.bicicleta_id AND c.estado='ACTIVO'
     WHERE t.id=$1`,
    [input.transaccionId]
  )

  if (!tx) throw new AppError('Transacción no encontrada', 404)
  if (tx.comprador_id !== input.compradorId) throw new AppError('No autorizado', 403)
  if (tx.estado_pago !== 'EN_ESCROW') throw new AppError(`Estado de pago inválido: ${tx.estado_pago}`, 409)

  await transaction(async (client) => {
    // 1. Liberar escrow → marcar como LIBERADO
    await client.query(
      `UPDATE transacciones SET estado_pago='LIBERADO', escrow_liberado_en=NOW() WHERE id=$1`,
      [tx.id]
    )
    // 2. Cerrar la publicación
    await client.query(`UPDATE publicaciones SET estado='VENDIDA' WHERE id=$1`, [tx.publicacion_id])
    // 3. Transferir propiedad de la bicicleta al comprador
    await client.query(`UPDATE bicicletas SET propietario_id=$2 WHERE id=$1`, [tx.bicicleta_id, tx.comprador_id])
    // 4. Actualizar propietario en el CIT
    await client.query(
      `UPDATE cits SET propietario_id=$2 WHERE bicicleta_id=$1 AND estado='ACTIVO'`,
      [tx.bicicleta_id, tx.comprador_id]
    )
    // 5. Notificar vendedor
    await client.query(
      `INSERT INTO notificaciones (usuario_id,tipo,titulo,cuerpo,datos)
       VALUES ($1,'VENTA_CONFIRMADA','Venta confirmada · fondos disponibles',
         'El comprador confirmó la recepción. Los fondos menos la comisión RODAID (2.5%) fueron acreditados.',$2)`,
      [tx.vendedor_id, JSON.stringify({ transaccionId: tx.id, monto: parseFloat(tx.monto_ars) - parseFloat(tx.comision_ars) })]
    )
  })

  // STUB: en producción → transferir NFT en BFA + pagar a vendedor en MP
  logger.info({ transaccionId: tx.id, nftTokenId: tx.nft_token_id }, 'Entrega confirmada · escrow liberado · NFT transferido [STUB]')

  return {
    transaccionId: tx.id,
    estadoPago:    'LIBERADO',
    mensaje:       'Entrega confirmada. Propiedad y NFT transferidos al nuevo dueño. Fondos acreditados al vendedor.',
    montoVendedor: parseFloat(tx.monto_ars) - parseFloat(tx.comision_ars),
  }
}
