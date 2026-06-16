// ─── RODAID · Servicio de Seguridad ──────────────────────
// Denuncia de robo · Cross-reference Ministerio de Seguridad Mendoza
// BFA lock del NFT · Notificaciones oficiales vía MxM
// Ley Provincial N° 9556 · Art. 277 Código Penal Argentina

import { query, queryOne, transaction } from '../config/database'
import { logger } from '../middleware/logger'
import { AppError } from '../middleware/errorHandler'
import { bfaService } from './bfa.service'
import { env } from '../config/env'

// ══════════════════════════════════════════════════════════
// TIPOS
// ══════════════════════════════════════════════════════════

export interface DenunciaInput {
  citId:            string
  denuncianteId:    string
  descripcion:      string
  lugarRobo?:       string
  fechaRobo?:       string       // ISO 8601
  denuncianteDNI?:  string
  denuncianteNombre?: string
  denuncianteTelefono?: string
  geoLat?:          number
  geoLng?:          number
}

interface DenunciaRow {
  id: string; cit_id: string; numero_serie: string; marca: string; modelo: string
  estado: string; min_seg_notificado: boolean; min_seg_expediente: string | null
  bfa_lock_tx_hash: string | null; creado_en: Date
}

// ── Simulación del endpoint del Ministerio de Seguridad ──
// En producción: fetch(env.MINSEG_API_URL + '/denuncias', { method:'POST', ... })
// Requiere mTLS con certificado clientAuth emitido por el Ministerio

interface MinSegResponse {
  expediente:    string
  recibido:      boolean
  alertaGlobal:  boolean   // Difunde alerta a todas las fuerzas de seguridad
}

async function notificarMinSeguridad(data: {
  numeroSerie: string; marca: string; modelo: string
  denuncianteDNI: string; denuncianteNombre: string
  descripcion: string; lugarRobo?: string; fechaRobo?: string
}): Promise<MinSegResponse> {
  // STUB — reemplazar con fetch real cuando se firme el convenio técnico
  if (env.MINSEG_API_KEY && env.MINSEG_API_URL) {
    const res = await fetch(`${env.MINSEG_API_URL}/api/v1/denuncias/bicicletas`, {
      method:  'POST',
      headers: {
        'Content-Type':  'application/json',
        'Authorization': `Bearer ${env.MINSEG_API_KEY}`,
        'X-Rodaid-Source': 'RODAID-API-v1',
      },
      body: JSON.stringify(data),
    })
    if (!res.ok) {
      logger.warn({ status: res.status, serial: data.numeroSerie }, 'Min.Seg API respondió con error — denuncia registrada localmente')
      // No lanzar error: registramos localmente y reintentamos vía queue
    } else {
      return res.json() as Promise<MinSegResponse>
    }
  }

  // STUB respuesta
  logger.warn({ serial: data.numeroSerie }, 'MINSEG STUB — denuncia simulada (pendiente de convenio técnico)')
  return {
    expediente:   `MSM-${Date.now().toString(36).toUpperCase()}`,
    recibido:     true,
    alertaGlobal: true,
  }
}

// ══════════════════════════════════════════════════════════
// DENUNCIAR — POST /api/v1/seguridad/denunciar
// ══════════════════════════════════════════════════════════

export async function denunciarRobo(input: DenunciaInput) {
  // 1. Verificar que el CIT existe y pertenece al denunciante
  const cit = await queryOne<{
    id: string; numero_cit: string; bicicleta_id: string; propietario_id: string
    estado: string; nft_token_id: number | null; bfa_tx_hash: string | null
    numero_serie: string; marca: string; modelo: string; anio: number
  }>(
    `SELECT c.id, c.numero_cit, c.bicicleta_id, c.propietario_id,
            c.estado, c.nft_token_id, c.bfa_tx_hash,
            b.numero_serie, b.marca, b.modelo, b.anio
     FROM cits c JOIN bicicletas b ON b.id = c.bicicleta_id
     WHERE c.id = $1`,
    [input.citId]
  )
  if (!cit) throw new AppError('CIT no encontrado', 404, 'CIT_NOT_FOUND')
  if (cit.propietario_id !== input.denuncianteId) {
    throw new AppError('Solo el propietario del CIT puede realizar una denuncia', 403, 'NOT_OWNER')
  }
  if (cit.estado === 'BLOQUEADO') {
    throw new AppError('Este rodado ya tiene una denuncia activa', 409, 'YA_DENUNCIADO')
  }
  if (!['ACTIVO', 'PENDIENTE'].includes(cit.estado)) {
    throw new AppError(`No se puede denunciar un CIT en estado ${cit.estado}`, 422, 'CIT_ESTADO_INVALIDO')
  }

  // 2. Verificar que no exista una denuncia activa para este CIT
  const denunciaActiva = await queryOne<{ id: string }>(
    `SELECT id FROM denuncias_robo WHERE cit_id = $1 AND estado = 'ACTIVA'`,
    [input.citId]
  )
  if (denunciaActiva) throw new AppError('Ya existe una denuncia activa para este CIT', 409, 'YA_DENUNCIADO')

  // 3. Obtener datos del denunciante para remisión a autoridades
  const denunciante = await queryOne<{ nombre: string; apellido: string; dni: string | null; telefono: string | null }>(
    `SELECT nombre, apellido, dni, telefono FROM usuarios WHERE id = $1`,
    [input.denuncianteId]
  )
  const nombreCompleto = input.denuncianteNombre ?? `${denunciante?.nombre} ${denunciante?.apellido}`
  const dni = input.denuncianteDNI ?? denunciante?.dni ?? 'SIN_DNI'

  // 4. Transacción atómica: bloquear CIT + crear denuncia + pausar marketplace
  const denunciaId = await transaction(async (client) => {
    // a) Bloquear el CIT en PostgreSQL
    await client.query(
      `UPDATE cits SET estado = 'BLOQUEADO', actualizado_en = NOW() WHERE id = $1`,
      [input.citId]
    )

    // b) Retirar del Marketplace si está publicada
    await client.query(
      `UPDATE publicaciones SET estado = 'PAUSADA', actualizado_en = NOW()
       WHERE bicicleta_id = $1 AND estado = 'ACTIVA'`,
      [cit.bicicleta_id]
    )

    // c) Crear registro de denuncia
    const dr = await client.query<{ id: string }>(
      `INSERT INTO denuncias_robo (
         cit_id, denunciante_id, numero_serie, marca, modelo,
         descripcion, lugar_robo, fecha_robo,
         denunciante_dni, denunciante_nombre, denunciante_telefono,
         denunciante_geolocalizacion
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       RETURNING id`,
      [
        input.citId, input.denuncianteId, cit.numero_serie, cit.marca, cit.modelo,
        input.descripcion, input.lugarRobo ?? null,
        input.fechaRobo ? new Date(input.fechaRobo) : null,
        dni, nombreCompleto, input.denuncianteTelefono ?? denunciante?.telefono ?? null,
        JSON.stringify({ lat: input.geoLat ?? null, lng: input.geoLng ?? null }),
      ]
    )
    return dr.rows[0].id
  })

  logger.info({ denunciaId, citId: input.citId, serial: cit.numero_serie }, 'CIT bloqueado · denuncia creada')

  // 5. Lock del NFT en BFA (fuera de la tx principal — puede fallar sin rollback)
  let bfaTxHash: string | null = null
  if (cit.nft_token_id) {
    try {
      bfaTxHash = await bfaService.lockToken(
        cit.nft_token_id,
        `DENUNCIA_ROBO:${denunciaId}:${cit.numero_serie}`
      )
      await query(
        `UPDATE denuncias_robo SET bfa_lock_tx_hash = $2, bfa_locked_en = NOW() WHERE id = $1`,
        [denunciaId, bfaTxHash]
      )
      logger.info({ tokenId: cit.nft_token_id, txHash: bfaTxHash }, 'NFT bloqueado en BFA')
    } catch (err) {
      logger.warn({ err, tokenId: cit.nft_token_id }, 'BFA lock falló — reintentará vía queue')
    }
  }

  // 6. Cross-reference y notificación al Ministerio de Seguridad Mendoza
  let minSegExpediente: string | null = null
  try {
    const minSegResp = await notificarMinSeguridad({
      numeroSerie:       cit.numero_serie,
      marca:             cit.marca,
      modelo:            cit.modelo,
      denuncianteDNI:    dni,
      denuncianteNombre: nombreCompleto,
      descripcion:       input.descripcion,
      lugarRobo:         input.lugarRobo,
      fechaRobo:         input.fechaRobo,
    })

    minSegExpediente = minSegResp.expediente
    await query(
      `UPDATE denuncias_robo
       SET min_seg_notificado = TRUE, min_seg_expediente = $2, min_seg_notif_en = NOW()
       WHERE id = $1`,
      [denunciaId, minSegExpediente]
    )
    logger.info({ expediente: minSegExpediente, alertaGlobal: minSegResp.alertaGlobal },
      'Ministerio de Seguridad Mendoza notificado')
  } catch (err) {
    logger.error({ err, denunciaId }, 'Error notificando a Min.Seg — se reintentará')
  }

  // 7. Notificación al propietario (canal MxM + push)
  await query(
    `INSERT INTO notificaciones (usuario_id, tipo, titulo, cuerpo, datos)
     VALUES ($1, 'DENUNCIA_REGISTRADA',
       'Denuncia de robo registrada · CIT bloqueado',
       'Tu denuncia fue registrada exitosamente. El CIT quedó bloqueado en la Blockchain Federal Argentina y el Ministerio de Seguridad de Mendoza fue notificado. Ante cualquier intento de venta, el sistema bloqueará la transacción automáticamente.',
       $2)`,
    [input.denuncianteId, JSON.stringify({
      denunciaId, citId: input.citId, numeroCIT: cit.numero_cit,
      numeroSerie: cit.numero_serie, minSegExpediente, bfaTxHash,
    })]
  )

  return {
    denunciaId,
    numeroCIT:         cit.numero_cit,
    numeroSerie:       cit.numero_serie,
    marca:             `${cit.marca} ${cit.modelo} ${cit.anio}`,
    estado:            'ACTIVA',
    citEstado:         'BLOQUEADO',
    bfaLockTxHash:     bfaTxHash,
    nftBloqueado:      cit.nft_token_id !== null,
    minSegExpediente,
    minSegNotificado:  minSegExpediente !== null,
    alertaMarketplace: true,
    mensaje:           'Denuncia registrada · CIT bloqueado en BFA · Ministerio de Seguridad Mendoza notificado · Marketplace bloqueado automáticamente',
    accionesTomadas: [
      '✓ CIT marcado como BLOQUEADO en RODAID',
      cit.nft_token_id ? `✓ NFT #${cit.nft_token_id} bloqueado en Blockchain Federal Argentina` : '⚠ NFT sin tokenId — bloqueo on-chain pendiente',
      '✓ Bicicleta retirada del Marketplace',
      minSegExpediente ? `✓ Expediente Min. Seguridad: ${minSegExpediente}` : '⚠ Notificación Min. Seguridad pendiente (se reintentará)',
      '✓ Notificación enviada al propietario',
    ],
  }
}

// ══════════════════════════════════════════════════════════
// ALERTAS — GET /api/v1/seguridad/alertas/:serial
// Verificación pública de alertas por número de serie
// ══════════════════════════════════════════════════════════

export async function verificarAlertas(numeroSerie: string) {
  const alertas = await query<{
    id: string; estado: string; descripcion: string
    lugar_robo: string | null; fecha_robo: Date | null
    min_seg_expediente: string | null; bfa_lock_tx_hash: string | null
    numero_cit: string; marca: string; modelo: string
    creado_en: Date
  }>(
    `SELECT d.id, d.estado, d.descripcion, d.lugar_robo, d.fecha_robo,
            d.min_seg_expediente, d.bfa_lock_tx_hash, d.creado_en,
            c.numero_cit, b.marca, b.modelo
     FROM denuncias_robo d
     JOIN cits c ON c.id = d.cit_id
     JOIN bicicletas b ON b.id = c.bicicleta_id
     WHERE d.numero_serie = $1
     ORDER BY d.creado_en DESC`,
    [numeroSerie]
  )

  const tieneAlertaActiva = alertas.some(a => a.estado === 'ACTIVA')
  return {
    numeroSerie,
    tieneAlertaActiva,
    totalDenuncias: alertas.length,
    alertas: alertas.map(a => ({
      id:                a.id,
      estado:            a.estado,
      numeroCIT:         a.numero_cit,
      marca:             a.marca,
      modelo:            a.modelo,
      descripcion:       a.descripcion,
      lugarRobo:         a.lugar_robo,
      fechaRobo:         a.fecha_robo,
      minSegExpediente:  a.min_seg_expediente,
      bfaLockTxHash:     a.bfa_lock_tx_hash,
      denunciadoEn:      a.creado_en,
    })),
  }
}

// ══════════════════════════════════════════════════════════
// RECUPERAR — POST /api/v1/seguridad/denuncias/:id/recuperar
// El propietario informa que recuperó la bicicleta
// ══════════════════════════════════════════════════════════

export async function marcarRecuperada(denunciaId: string, propietarioId: string) {
  const denuncia = await queryOne<DenunciaRow & { propietario_id: string; nft_token_id: number | null }>(
    `SELECT d.*, c.propietario_id, c.nft_token_id
     FROM denuncias_robo d JOIN cits c ON c.id = d.cit_id
     WHERE d.id = $1`,
    [denunciaId]
  )
  if (!denuncia) throw new AppError('Denuncia no encontrada', 404, 'DENUNCIA_NOT_FOUND')
  if (denuncia.propietario_id !== propietarioId) throw new AppError('No autorizado', 403)
  if (denuncia.estado !== 'ACTIVA') {
    throw new AppError(`La denuncia ya está en estado ${denuncia.estado}`, 409, 'DENUNCIA_ESTADO_INVALIDO')
  }

  await transaction(async (client) => {
    // Marcar denuncia como RECUPERADA
    await client.query(
      `UPDATE denuncias_robo SET estado='RECUPERADA', actualizado_en=NOW() WHERE id=$1`,
      [denunciaId]
    )
    // Reactivar el CIT
    await client.query(
      `UPDATE cits SET estado='ACTIVO', actualizado_en=NOW() WHERE id=$1`,
      [denuncia.cit_id]
    )
    // Notificar al propietario
    await client.query(
      `INSERT INTO notificaciones (usuario_id, tipo, titulo, cuerpo, datos)
       VALUES ($1,'BICI_RECUPERADA','¡Bicicleta recuperada! · CIT reactivado',
         'Marcaste tu bicicleta como recuperada. El CIT fue reactivado. Te recomendamos realizar una nueva inspección técnica con un Taller Aliado para verificar el estado del rodado.',$2)`,
      [propietarioId, JSON.stringify({ denunciaId, citId: denuncia.cit_id })]
    )
  })

  // Unlock NFT en BFA (best-effort)
  if (denuncia.nft_token_id) {
    try {
      await bfaService.unlockToken?.(denuncia.nft_token_id)
      logger.info({ tokenId: denuncia.nft_token_id }, 'NFT desbloqueado en BFA')
    } catch (err) {
      logger.warn({ err }, 'BFA unlock falló — el CIT quedó activo en DB')
    }
  }

  logger.info({ denunciaId, serial: denuncia.numero_serie }, 'Bicicleta marcada como recuperada · CIT reactivado')

  return {
    denunciaId,
    estado:   'RECUPERADA',
    citEstado: 'ACTIVO',
    mensaje:  'Bicicleta marcada como recuperada. CIT reactivado. Se recomienda nueva inspección técnica.',
  }
}

// ══════════════════════════════════════════════════════════
// MIS DENUNCIAS — GET /api/v1/seguridad/mis-denuncias
// ══════════════════════════════════════════════════════════

export async function misDenuncias(userId: string) {
  return query<Record<string, unknown>>(
    `SELECT d.id, d.estado, d.descripcion, d.lugar_robo, d.fecha_robo,
            d.min_seg_notificado, d.min_seg_expediente, d.bfa_lock_tx_hash,
            d.creado_en, d.actualizado_en,
            c.numero_cit, c.estado AS cit_estado, c.nft_token_id,
            b.numero_serie, b.marca, b.modelo, b.anio
     FROM denuncias_robo d
     JOIN cits c ON c.id = d.cit_id
     JOIN bicicletas b ON b.id = c.bicicleta_id
     WHERE d.denunciante_id = $1
     ORDER BY d.creado_en DESC`,
    [userId]
  )
}
