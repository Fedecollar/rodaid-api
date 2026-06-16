// ─── RODAID · Tipos globales ──────────────────────────────

import { Request } from 'express'

// ── JWT Payload ───────────────────────────────────────────

export interface JWTPayload {
  sub: string        // usuario.id
  email: string
  rol: 'CICLISTA' | 'INSPECTOR' | 'ALIADO' | 'ADMIN'
  tallerAliadoId?: string
  iat?: number
  exp?: number
}

export interface AuthRequest extends Request {
  user?: JWTPayload
}

// ── CIT ───────────────────────────────────────────────────

export interface PuntosInspeccion {
  serial: boolean
  cuadro: boolean
  horquilla: boolean
  manubrio: boolean
  freno_delantero: boolean
  freno_trasero: boolean
  cables: boolean
  cambio_delantero: boolean
  cambio_trasero: boolean
  cassette: boolean
  cadena: boolean
  bielas: boolean
  pedales: boolean
  rueda_delantera: boolean
  rueda_trasera: boolean
  cubiertas: boolean
  asiento: boolean
  luces: boolean
  accesorios: boolean
  prueba_funcional: boolean
}

export interface CITPayload {
  numeroSerie: string
  marca: string
  modelo: string
  anio: number
  tipo: string
  propietarioDNI: string
  propietarioNombre: string
  inspectorId: string
  tallerAliadoId: string
  puntos: PuntosInspeccion
  fotosUrls: string[]
  timestamp: string  // ISO 8601
  ley: '9556'
}

export interface CITResponse {
  citId: string
  numeroCIT: string
  hashSHA256: string
  estado: 'PENDIENTE' | 'ACTIVO' | 'RECHAZADO'
  venceEn: string
  mxmExpedienteId?: string
}

// ── BFA ───────────────────────────────────────────────────

export interface BFAMintResult {
  txHash: string
  tokenId: number
  blockNumber: number
  gasUsed: string
}

// ── MxM ──────────────────────────────────────────────────

export interface MxMTokenResponse {
  access_token: string
  refresh_token: string
  expires_in: number
  token_type: 'Bearer'
}

export interface MxMIdentidad {
  cuil: string
  dni: string
  nombre: string
  apellido: string
  nivel: 1 | 2  // 1=básico, 2=verificado con DNI
}

export interface MxMPagoRequest {
  concepto: 'TASA_CIT'
  montoARS: number
  citId: string
  descripcion: string
  usuarioCuil: string
}

// ── Marketplace ───────────────────────────────────────────

export interface PublicacionCreate {
  bicicletaId: string
  titulo: string
  descripcion?: string
  precioARS: number
}

// ── API Response wrapper ──────────────────────────────────

export interface ApiResponse<T = unknown> {
  ok: boolean
  data?: T
  error?: {
    code: string
    message: string
    details?: unknown
  }
  meta?: {
    page?: number
    limit?: number
    total?: number
  }
}

// ── Notificaciones ────────────────────────────────────────

export interface NotificacionPayload {
  usuarioId: string
  tipo: string
  titulo: string
  cuerpo: string
  datos?: Record<string, unknown>
}
