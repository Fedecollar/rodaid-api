// ─── RODAID · CIT Service ─────────────────────────────────
import crypto from 'crypto'
import { query, queryOne, transaction } from '../config/database'
import { logger } from '../middleware/logger'
import { AppError } from '../middleware/errorHandler'
import { bfaService } from './bfa.service'

export interface PuntosInspeccion {
  serial: boolean; cuadro: boolean; horquilla: boolean
  manubrio: boolean; freno_delantero: boolean; freno_trasero: boolean
  cables: boolean; cambio_delantero: boolean; cambio_trasero: boolean
  cassette: boolean; cadena: boolean; bielas: boolean; pedales: boolean
  rueda_delantera: boolean; rueda_trasera: boolean; cubiertas: boolean
  asiento: boolean; luces: boolean; accesorios: boolean; prueba_funcional: boolean
}

export interface IniciarCITInput {
  bicicletaId: string; inspectorId: string; tallerAliadoId: string
  puntos: PuntosInspeccion; fotosUrls: string[]; firmaInspector: string; djFirmada: true
  propietarioDNI: string; propietarioNombre: string
  propietarioGeoLat?: number; propietarioGeoLng?: number
}

const PUNTOS_MINIMOS = 15

function contarPuntos(p: PuntosInspeccion): number {
  return Object.values(p).filter(Boolean).length
}

function hashCITPayload(data: Record<string, unknown>): string {
  const canonical = JSON.stringify(data, Object.keys(data).sort())
  return '0x' + crypto.createHash('sha256').update(canonical, 'utf8').digest('hex')
}

function generarNumeroCIT(): string {
  const year = new Date().getFullYear()
  const seq  = Math.floor(Math.random() * 99999).toString().padStart(5, '0')
  return `RCIT-${year}-${seq}`
}

// ── INICIAR ────────────────────────────────────────────────
export async function iniciarCIT(input: IniciarCITInput) {
  const bici = await queryOne<{ id: string; numero_serie: string; marca: string; modelo: string; anio: number; tipo: string; propietario_id: string }>(
    `SELECT id, numero_serie, marca, modelo, anio, tipo, propietario_id FROM bicicletas WHERE id=$1`,
    [input.bicicletaId]
  )
  if (!bici) throw new AppError('Bicicleta no encontrada', 404, 'BICICLETA_NOT_FOUND')

  const citActivo = await queryOne<{ id: string }>(
    `SELECT id FROM cits WHERE bicicleta_id=$1 AND estado IN ('ACTIVO','PENDIENTE')`,
    [input.bicicletaId]
  )
  if (citActivo) throw new AppError('Esta bicicleta ya tiene un CIT activo o en validación', 409, 'CIT_DUPLICATE')

  const puntosAprobados = contarPuntos(input.puntos)
  if (puntosAprobados < PUNTOS_MINIMOS)
    throw new AppError(`Mínimo ${PUNTOS_MINIMOS}/20 puntos requeridos · Ley 9556 (obtenidos: ${puntosAprobados})`, 422, 'PUNTOS_INSUFICIENTES', { obtenidos: puntosAprobados, requeridos: PUNTOS_MINIMOS })

  if (!input.djFirmada) throw new AppError('DJ requerida', 422, 'DJ_REQUERIDA')

  const timestamp  = new Date().toISOString()
  const numeroCIT  = generarNumeroCIT()
  const hashSHA256 = hashCITPayload({
    numeroSerie: bici.numero_serie, marca: bici.marca, modelo: bici.modelo,
    anio: bici.anio, tipo: bici.tipo, propietarioDNI: input.propietarioDNI,
    propietarioNombre: input.propietarioNombre, inspectorId: input.inspectorId,
    tallerAliadoId: input.tallerAliadoId, puntos: input.puntos, timestamp,
  })

  const venceEn = new Date(Date.now() + 72 * 60 * 60 * 1000)

  const citId = await transaction(async (client) => {
    const r = await client.query<{ id: string }>(
      `INSERT INTO cits (numero_cit,bicicleta_id,propietario_id,inspector_id,taller_aliado_id,
         estado,puntos,punto_detalle,hash_sha256,firma_inspector,fotos,dj_firmada,dj_firmada_en)
       VALUES ($1,$2,$3,$4,$5,'PENDIENTE',$6,$7,$8,$9,$10,TRUE,NOW()) RETURNING id`,
      [numeroCIT, input.bicicletaId, bici.propietario_id, input.inspectorId, input.tallerAliadoId,
       puntosAprobados, JSON.stringify(input.puntos), hashSHA256, input.firmaInspector, input.fotosUrls]
    )
    const id = r.rows[0].id
    await client.query(
      `INSERT INTO validacion_queue (cit_id,serial_bicicleta,propietario_dni,propietario_nombre,propietario_datos,vence_en)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [id, bici.numero_serie, input.propietarioDNI, input.propietarioNombre,
       JSON.stringify({ foto: input.fotosUrls[0] ?? null, lat: input.propietarioGeoLat ?? null, lng: input.propietarioGeoLng ?? null }),
       venceEn]
    )
    return id
  })

  // Encolar validación automática en BullMQ (se ejecuta exactamente al vencer las 72 hs)
  try {
    const { encolarValidacion } = await import('./queue.service')
    await encolarValidacion(citId, venceEn)
  } catch (err) {
    logger.warn({ citId, err: (err as Error).message }, 'BullMQ no disponible · validación vía POST /cit/:id/validar')
  }

  logger.info({ citId, numeroCIT, hashSHA256, puntos: puntosAprobados }, 'CIT iniciado · PENDIENTE')
  return { citId, numeroCIT, hashSHA256, estado: 'PENDIENTE', puntos: puntosAprobados, venceEn: venceEn.toISOString(), mensaje: 'Validación iniciada · 72 hs hábiles · Ministerio de Seguridad Mendoza' }
}

// ── VALIDAR ────────────────────────────────────────────────
export async function validarCIT(citId: string) {
  const row = await queryOne<{ id: string; numero_cit: string; propietario_id: string; serial_bicicleta: string; propietario_dni: string; procesada_en: Date | null }>(
    `SELECT c.id, c.numero_cit, c.propietario_id, vq.serial_bicicleta, vq.propietario_dni, vq.procesada_en
     FROM cits c JOIN validacion_queue vq ON vq.cit_id=c.id
     WHERE c.id=$1 AND c.estado='PENDIENTE'`,
    [citId]
  )
  if (!row) throw new AppError('CIT no encontrado o no está PENDIENTE', 404, 'CIT_NOT_PENDING')
  if (row.procesada_en) throw new AppError('Esta validación ya fue procesada', 409, 'ALREADY_PROCESSED')

  // STUB cruce Ministerio Seguridad — en producción: fetch(MINSEG_API_URL)
  const alertaActiva = row.serial_bicicleta.startsWith('ROBADO-')
  logger.info({ citId, serial: row.serial_bicicleta, alertaActiva }, 'Cruce Ministerio Seg. Mendoza [STUB]')

  if (alertaActiva) {
    await transaction(async (client) => {
      await client.query(`UPDATE cits SET estado='RECHAZADO',actualizado_en=NOW() WHERE id=$1`, [citId])
      await client.query(
        `UPDATE validacion_queue SET procesada_en=NOW(),resultado='rechazado',alerta_min_seg=TRUE,detalle_alerta=$2 WHERE cit_id=$1`,
        [citId, JSON.stringify({ tipo: 'DENUNCIA_ROBO_ACTIVA', ts: new Date().toISOString() })]
      )
      await client.query(
        `INSERT INTO notificaciones (usuario_id,tipo,titulo,cuerpo,datos)
         VALUES ($1,'CIT_RECHAZADO','CIT rechazado · Alerta de seguridad',
           'Tu CIT fue rechazado porque el rodado figura en la base de denuncias del Ministerio de Seguridad. Tus datos fueron remitidos a las autoridades.',$2)`,
        [row.propietario_id, JSON.stringify({ citId, numeroCIT: row.numero_cit })]
      )
    })
    return { citId, estado: 'RECHAZADO', alertaActiva: true, tipoAlerta: 'DENUNCIA_ROBO_ACTIVA' }
  }

  await query(`UPDATE validacion_queue SET procesada_en=NOW(),resultado='aprobado' WHERE cit_id=$1`, [citId])
  return { citId, estado: 'PENDIENTE', alertaActiva: false, aprobadoParaFinalizar: true, mensaje: 'Sin alertas · listo para finalizar' }
}

// ── FINALIZAR ──────────────────────────────────────────────
export async function finalizarCIT(citId: string, propietarioWallet?: string) {
  const cit = await queryOne<{ id: string; numero_cit: string; hash_sha256: string; propietario_id: string; estado: string }>(
    `SELECT c.id, c.numero_cit, c.hash_sha256, c.propietario_id, c.estado FROM cits c WHERE c.id=$1`,
    [citId]
  )
  if (!cit) throw new AppError('CIT no encontrado', 404, 'CIT_NOT_FOUND')
  if (cit.estado !== 'PENDIENTE') throw new AppError(`CIT no está PENDIENTE (estado actual: ${cit.estado})`, 409, 'CIT_WRONG_STATE')

  const vq = await queryOne<{ resultado: string | null }>(`SELECT resultado FROM validacion_queue WHERE cit_id=$1`, [citId])
  if (vq?.resultado === 'rechazado') throw new AppError('CIT fue rechazado por el Ministerio de Seguridad', 409, 'CIT_REJECTED')

  const bfaResult = await bfaService.mint(propietarioWallet ?? '0x0000000000000000000000000000000000000001', cit.hash_sha256, cit.numero_cit)

  const ahora   = new Date()
  const vence   = new Date(ahora); vence.setFullYear(vence.getFullYear() + 1)

  await transaction(async (client) => {
    await client.query(
      `UPDATE cits SET estado='ACTIVO',bfa_tx_hash=$2,nft_token_id=$3,fecha_emision=$4,fecha_vencimiento=$5,actualizado_en=NOW() WHERE id=$1`,
      [citId, bfaResult.txHash, bfaResult.tokenId, ahora, vence]
    )
    await client.query(
      `UPDATE validacion_queue SET procesada_en=COALESCE(procesada_en,NOW()),resultado=COALESCE(resultado,'aprobado') WHERE cit_id=$1`,
      [citId]
    )
    await client.query(
      `INSERT INTO notificaciones (usuario_id,tipo,titulo,cuerpo,datos) VALUES ($1,'CIT_APROBADO','CIT activado · NFT acuñado en BFA','Tu Certificado de Identidad Técnica fue activado. El NFT fue acuñado en la Blockchain Federal Argentina.',$2)`,
      [cit.propietario_id, JSON.stringify({ citId, numeroCIT: cit.numero_cit, tokenId: bfaResult.tokenId, txHash: bfaResult.txHash, vence: vence.toISOString() })]
    )
  })

  logger.info({ citId, numeroCIT: cit.numero_cit, tokenId: bfaResult.tokenId, txHash: bfaResult.txHash }, 'CIT finalizado · ACTIVO · NFT acuñado')
  return { citId, numeroCIT: cit.numero_cit, estado: 'ACTIVO', hashSHA256: cit.hash_sha256, bfaTxHash: bfaResult.txHash, nftTokenId: bfaResult.tokenId, fechaEmision: ahora.toISOString(), fechaVencimiento: vence.toISOString() }
}

// ── GET /:id ───────────────────────────────────────────────
export async function getCITById(citId: string, solicitanteId?: string) {
  const cit = await queryOne<Record<string, unknown>>(
    `SELECT c.id,c.numero_cit,c.estado,c.puntos,c.punto_detalle,c.hash_sha256,c.bfa_tx_hash,
       c.nft_token_id,c.firma_inspector,c.dj_firmada,c.dj_firmada_en,c.fecha_emision,
       c.fecha_vencimiento,c.km_auditados,c.mxm_expediente,c.fotos,c.notas,c.creado_en,
       b.numero_serie,b.marca,b.modelo,b.anio,b.tipo AS tipo_bicicleta,b.color,
       u.nombre  AS propietario_nombre, u.apellido AS propietario_apellido,
       u.email   AS propietario_email,
       ui.nombre AS inspector_nombre,  ui.apellido AS inspector_apellido,
       ta.nombre AS taller_nombre, ta.localidad AS taller_localidad, ta.lat, ta.lng
     FROM cits c
     JOIN bicicletas       b  ON b.id =c.bicicleta_id
     JOIN usuarios         u  ON u.id =c.propietario_id
     JOIN inspectores      i  ON i.id =c.inspector_id
     JOIN usuarios         ui ON ui.id=i.usuario_id
     JOIN talleres_aliados ta ON ta.id=c.taller_aliado_id
     WHERE c.id=$1`,
    [citId]
  )
  if (!cit) throw new AppError('CIT no encontrado', 404, 'CIT_NOT_FOUND')

  // Ocultar firma_inspector a usuarios que no son el propietario
  if (solicitanteId) {
    const owner = await queryOne<{ propietario_id: string }>(`SELECT propietario_id FROM cits WHERE id=$1`, [citId])
    if (owner?.propietario_id !== solicitanteId) {
      const { firma_inspector: _, ...pub } = cit; return { ...pub, _acceso: 'publico' }
    }
  }
  return cit
}

// ── VERIFICAR SERIAL ───────────────────────────────────────
export async function verificarSerial(numeroSerie: string) {
  const bici = await queryOne<{ id: string; marca: string; modelo: string; anio: number; tipo: string }>(
    `SELECT id,marca,modelo,anio,tipo FROM bicicletas WHERE numero_serie=$1`, [numeroSerie]
  )
  if (!bici) return { encontrado: false, serial: numeroSerie }

  const cit = await queryOne<Record<string, unknown>>(
    `SELECT c.numero_cit,c.estado,c.puntos,c.hash_sha256,c.nft_token_id,
            c.fecha_emision,c.fecha_vencimiento,c.km_auditados,c.bfa_tx_hash, ta.nombre AS taller
     FROM cits c JOIN talleres_aliados ta ON ta.id=c.taller_aliado_id
     WHERE c.bicicleta_id=$1 AND c.estado IN ('ACTIVO','PENDIENTE','BLOQUEADO')
     ORDER BY c.creado_en DESC LIMIT 1`,
    [bici.id]
  )
  return { encontrado: true, serial: numeroSerie, ...bici, cit }
}

// ── MIS CITs ───────────────────────────────────────────────
export async function misCITs(propietarioId: string) {
  return query<Record<string, unknown>>(
    `SELECT c.id,c.numero_cit,c.estado,c.puntos,c.hash_sha256,c.nft_token_id,c.bfa_tx_hash,
            c.fecha_emision,c.fecha_vencimiento,c.km_auditados,
            b.marca,b.modelo,b.anio,b.tipo,b.numero_serie,ta.nombre AS taller,ta.localidad
     FROM cits c JOIN bicicletas b ON b.id=c.bicicleta_id JOIN talleres_aliados ta ON ta.id=c.taller_aliado_id
     WHERE c.propietario_id=$1 ORDER BY c.creado_en DESC`,
    [propietarioId]
  )
}
