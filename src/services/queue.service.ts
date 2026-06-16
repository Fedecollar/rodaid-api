// ─── RODAID · Queue Service · Bull + Redis ────────────────
// Colas de trabajo con Bull (Redis-backed) para:
//   1. Validación diferida 72 hs CIT × Ministerio de Seguridad
//   2. Acuñación NFT en BFA post-validación
//   3. Notificaciones push/email
//   4. Expiración automática diaria de CITs vencidos

import Bull, { Job, Queue, JobOptions } from 'bull'
import { env } from '../config/env'
import { logger } from '../middleware/logger'

// ── Configuración Redis ────────────────────────────────────

const REDIS_OPTS = {
  redis: {
    host:        (env.REDIS_URL || 'redis://127.0.0.1:6379').replace(/^redis:\/\//, '').split(':')[0] || '127.0.0.1',
    port:        parseInt((env.REDIS_URL || 'redis://127.0.0.1:6379').split(':').pop() || '6379'),
    maxRetriesPerRequest: 3,
    enableReadyCheck:     false,
  },
  defaultJobOptions: {
    attempts:    3,
    backoff:     { type: 'exponential', delay: 5_000 },
    removeOnComplete: { count: 500 },   // conservar últimos 500 completados
    removeOnFail:     { count: 200 },   // conservar últimos 200 fallidos
  } as JobOptions,
}

// ── Tipos de payload ───────────────────────────────────────

export interface ValidarCITPayload { citId: string }
export interface FinalizarCITPayload { citId: string; propietarioWallet?: string }
export interface NotifPayload {
  usuarioId: string; tipo: string
  titulo: string; cuerpo: string; datos?: Record<string, unknown>
}
export interface DenunciaLockPayload { citId: string; tokenId: number; denunciaId: string }

// ── Instancias de colas ────────────────────────────────────

let qValidar:   Queue<ValidarCITPayload>   | null = null
let qFinalizar: Queue<FinalizarCITPayload> | null = null
let qNotif:     Queue<NotifPayload>        | null = null
let qExpire:    Queue<Record<string, never>>| null = null
let initialized = false

// ══════════════════════════════════════════════════════════
// INICIALIZACIÓN
// ══════════════════════════════════════════════════════════

export async function initQueue(): Promise<void> {
  if (initialized) return

  // Crear colas
  qValidar   = new Bull<ValidarCITPayload>  ('rodaid:cit:validar',   REDIS_OPTS)
  qFinalizar = new Bull<FinalizarCITPayload>('rodaid:cit:finalizar', REDIS_OPTS)
  qNotif     = new Bull<NotifPayload>       ('rodaid:notif',         REDIS_OPTS)
  qExpire    = new Bull                     ('rodaid:cit:expirar',   REDIS_OPTS)

  // ── Worker: validar-cit ────────────────────────────────
  // Concurrencia 2: dos validaciones simultáneas como máximo
  qValidar.process(2, async (job: Job<ValidarCITPayload>) => {
    const { citId } = job.data
    logger.info({ citId, jobId: job.id, attempt: job.attemptsMade + 1 }, '▶ Worker validar-cit')

    // Importar lazy para evitar circular deps
    const { validarCIT } = await import('./cit.service')
    const resultado = await validarCIT(citId)

    logger.info({ citId, estado: resultado.estado, alertaActiva: resultado.alertaActiva }, '◀ validar-cit completado')

    if (!resultado.alertaActiva && resultado.aprobadoParaFinalizar) {
      await encolarFinalizar(citId)
    }

    return resultado
  })

  // ── Worker: finalizar-cit ─────────────────────────────
  // Concurrencia 1: serializado para evitar doble mint en BFA
  qFinalizar.process(1, async (job: Job<FinalizarCITPayload>) => {
    const { citId, propietarioWallet } = job.data
    logger.info({ citId, jobId: job.id }, '▶ Worker finalizar-cit · acuñando NFT en BFA')

    const { finalizarCIT } = await import('./cit.service')
    const resultado = await finalizarCIT(citId, propietarioWallet)

    logger.info({ citId, tokenId: resultado.nftTokenId, txHash: resultado.bfaTxHash }, '◀ finalizar-cit · NFT acuñado')
    return resultado
  })

  // ── Worker: notif ──────────────────────────────────────
  // Concurrencia 5: notificaciones en paralelo
  qNotif.process(5, async (job: Job<NotifPayload>) => {
    const { usuarioId, tipo, titulo } = job.data
    logger.debug({ usuarioId, tipo, titulo: titulo.slice(0, 40) }, '▶ Worker notif')

    // FCM/email se implementan aquí cuando estén disponibles las credenciales
    // Por ahora: solo el registro en DB ya fue hecho en el servicio que encoló el job
    logger.debug({ usuarioId, tipo }, '◀ notif procesada')
    return { ok: true }
  })

  // ── Worker: expirar-cits ──────────────────────────────
  qExpire.process(1, async (job: Job) => {
    logger.info({ jobId: job.id }, '▶ Worker expirar-cits · revisando CITs vencidos')
    const { query } = await import('../config/database')
    const result = await query<{ count: string }>(
      `WITH expired AS (
         UPDATE cits SET estado = 'EXPIRADO', actualizado_en = NOW()
         WHERE estado = 'ACTIVO' AND fecha_vencimiento < NOW()
         RETURNING id
       ) SELECT COUNT(*)::text AS count FROM expired`
    )
    const n = parseInt(result[0]?.count ?? '0')
    logger.info({ expiredCount: n }, `◀ expirar-cits · ${n} CIT(s) expirado(s)`)
    return { expiredCount: n }
  })

  // ── Cron diario: expirar CITs a las 03:00 Mendoza ────
  // Eliminar trabajos repetitivos previos para evitar duplicados
  await qExpire.removeRepeatable({ cron: '0 3 * * *', tz: 'America/Argentina/Mendoza' }).catch(() => {})
  await qExpire.add({}, {
    repeat: { cron: '0 3 * * *', tz: 'America/Argentina/Mendoza' },
    jobId:  'cit-expiry-daily',
  })

  // ── Listeners de eventos ──────────────────────────────
  for (const [nombre, q] of [['validar', qValidar], ['finalizar', qFinalizar], ['notif', qNotif], ['expirar', qExpire]] as const) {
    q.on('failed', (job, err) => {
      logger.error({ queue: nombre, jobId: job?.id, attempt: job?.attemptsMade, err: err.message },
        `Queue ${nombre}: job fallido`)
    })
    q.on('stalled', (job) => {
      logger.warn({ queue: nombre, jobId: job?.id }, `Queue ${nombre}: job estancado`)
    })
    q.on('error', (err) => {
      logger.error({ queue: nombre, err: err.message }, `Queue ${nombre}: error de conexión`)
    })
  }

  initialized = true
  logger.info({
    redis: `${REDIS_OPTS.redis.host}:${REDIS_OPTS.redis.port}`,
    queues: ['rodaid:cit:validar', 'rodaid:cit:finalizar', 'rodaid:notif', 'rodaid:cit:expirar'],
  }, '✓ Bull/Redis iniciado · 4 colas · workers registrados')
}

// ══════════════════════════════════════════════════════════
// HELPERS PARA ENCOLAR TRABAJOS
// ══════════════════════════════════════════════════════════

// Encola la validación con delay exacto hasta que vencen las 72 hs
export async function encolarValidacion(citId: string, venceEn: Date): Promise<string | undefined> {
  if (!qValidar) throw new Error('Queue no inicializada — llamar initQueue() primero')

  const delayMs = Math.max(0, venceEn.getTime() - Date.now())
  const job     = await qValidar.add(
    { citId },
    {
      delay:       delayMs,
      jobId:       `validar:${citId}`,   // idempotente — no crea duplicados
      priority:    5,
      attempts:    3,
      backoff:     { type: 'exponential', delay: 60_000 },   // 1 min entre reintentos
    }
  )

  const horasDelay = (delayMs / 3_600_000).toFixed(1)
  logger.info({ citId, jobId: job.id, delayMs, venceEn: venceEn.toISOString(), horasDelay },
    `✓ CIT encolado para validación en ${horasDelay} hs`)

  return String(job.id)
}

// Encola la acuñación del NFT (post-validación OK)
export async function encolarFinalizar(citId: string, propietarioWallet?: string): Promise<string | undefined> {
  if (!qFinalizar) throw new Error('Queue no inicializada')

  const job = await qFinalizar.add(
    { citId, propietarioWallet },
    {
      jobId:    `finalizar:${citId}`,   // idempotente
      priority: 10,                      // alta prioridad
      attempts: 5,
      backoff:  { type: 'exponential', delay: 30_000 },
    }
  )

  logger.info({ citId, jobId: job.id }, '✓ Acuñación NFT encolada · rodaid:cit:finalizar')
  return String(job.id)
}

// Encola una notificación push/email
export async function encolarNotificacion(payload: NotifPayload): Promise<void> {
  if (!qNotif) { logger.warn('Queue notif no disponible'); return }
  await qNotif.add(payload, { attempts: 3, backoff: { type: 'fixed', delay: 10_000 } })
}

// ══════════════════════════════════════════════════════════
// STATS y SALUD
// ══════════════════════════════════════════════════════════

export async function queueStats() {
  if (!initialized) return { status: 'no_iniciada' }

  const stats = await Promise.all(
    [
      { name: 'validar',   q: qValidar   },
      { name: 'finalizar', q: qFinalizar },
      { name: 'notif',     q: qNotif     },
      { name: 'expirar',   q: qExpire    },
    ].map(async ({ name, q }) => {
      if (!q) return { name, status: 'null' }
      const [waiting, active, completed, failed, delayed] = await Promise.all([
        q.getWaitingCount(), q.getActiveCount(),
        q.getCompletedCount(), q.getFailedCount(), q.getDelayedCount(),
      ])
      return { name, waiting, active, completed, failed, delayed }
    })
  )

  return { status: 'operativa', redis: `${REDIS_OPTS.redis.host}:${REDIS_OPTS.redis.port}`, queues: stats }
}

// Limpiar trabajos fallidos manualmente
export async function limpiarFallidos(nombreCola: 'validar' | 'finalizar' | 'notif'): Promise<number> {
  const map = { validar: qValidar, finalizar: qFinalizar, notif: qNotif }
  const q = map[nombreCola]
  if (!q) return 0
  const failed = await q.getFailed()
  await Promise.all(failed.map(j => j.remove()))
  return failed.length
}

export async function stopQueue(): Promise<void> {
  await Promise.all([
    qValidar?.close(), qFinalizar?.close(),
    qNotif?.close(),   qExpire?.close(),
  ])
  initialized = false
  logger.info('✓ Bull/Redis colas cerradas correctamente')
}
