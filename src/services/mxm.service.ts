// ─── RODAID · Servicio MendozaxMi (MxM) ──────────────────
import { env, isDev } from '../config/env'
import { logger } from '../middleware/logger'
import { MxMTokenResponse, MxMIdentidad, MxMPagoRequest } from '../types'
import { AppError } from '../middleware/errorHandler'

class MxMServiceStub {
  async exchangeCode(_code: string): Promise<MxMTokenResponse> {
    logger.warn('⚠️  MxM STUB — OAuth simulado (configurar credenciales MxM para producción)')
    return { access_token: 'stub_token', refresh_token: 'stub_refresh', expires_in: 3600, token_type: 'Bearer' }
  }
  async getIdentidad(_token: string): Promise<MxMIdentidad> {
    return { cuil: '20-30123456-7', dni: '30123456', nombre: 'Usuario', apellido: 'Demo', nivel: 2 }
  }
  async iniciarPago(_token: string, _payload: MxMPagoRequest): Promise<string> {
    return 'pago_stub_' + Date.now()
  }
  async crearExpediente(_token: string, _citId: string): Promise<string> {
    return 'exp_stub_' + Date.now()
  }
  async enviarNotificacion(_token: string, _titulo: string, _cuerpo: string): Promise<void> {
    logger.debug({ _titulo }, 'MxM STUB: notificación simulada')
  }
}

class MxMServiceReal {
  // Intercambia código OAuth por tokens
  async exchangeCode(code: string): Promise<MxMTokenResponse> {
    const res = await fetch(env.MXM_TOKEN_URL!, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type:    'authorization_code',
        code,
        redirect_uri:  env.MXM_REDIRECT_URI!,
        client_id:     env.MXM_CLIENT_ID!,
        client_secret: env.MXM_CLIENT_SECRET!,
      }),
    })
    if (!res.ok) throw new AppError('Error al obtener token MxM', 502, 'MXM_TOKEN_ERROR')
    return (await res.json()) as MxMTokenResponse
  }

  async getIdentidad(accessToken: string): Promise<MxMIdentidad> {
    const res = await fetch(`${env.MXM_AUTH_URL}/userinfo`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    })
    if (!res.ok) throw new AppError('Error al obtener identidad MxM', 502, 'MXM_IDENTIDAD_ERROR')
    return (await res.json()) as MxMIdentidad
  }

  // Inicia pago de tasa CIT via gateway oficial del Gobierno
  async iniciarPago(accessToken: string, payload: MxMPagoRequest): Promise<string> {
    const res = await fetch(env.MXM_PAGOS_URL!, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
      body: JSON.stringify(payload),
    })
    if (!res.ok) throw new AppError('Error al iniciar pago MxM', 502, 'MXM_PAGO_ERROR')
    const data = await res.json()
    return (data as { pagoId: string }).pagoId
  }

  // Crea expediente en sistema de trámites provincial
  async crearExpediente(accessToken: string, citId: string): Promise<string> {
    const res = await fetch(env.MXM_TRAMITES_URL!, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
      body: JSON.stringify({ tipo: 'CIT_BICICLETA', citId, ley: '9556' }),
    })
    if (!res.ok) throw new AppError('Error al crear expediente MxM', 502, 'MXM_TRAMITE_ERROR')
    const data = await res.json()
    return (data as { expedienteId: string }).expedienteId
  }

  // Envía notificación oficial por canal gubernamental (Art. 18 Ley 9556)
  async enviarNotificacion(accessToken: string, titulo: string, cuerpo: string): Promise<void> {
    const res = await fetch(env.MXM_NOTIF_URL!, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
      body: JSON.stringify({ titulo, cuerpo, canal: 'push_email', validezLegal: true }),
    })
    if (!res.ok) logger.warn({ titulo }, 'MxM: fallo al enviar notificación oficial')
  }
}

// URL de autorización OAuth para redirigir al usuario
export function getMxMAuthUrl(state: string): string {
  if (isDev || !env.MXM_AUTH_URL) return `/dev/mxm-callback?state=${state}&code=dev_code`
  const params = new URLSearchParams({
    response_type: 'code',
    client_id:     env.MXM_CLIENT_ID!,
    redirect_uri:  env.MXM_REDIRECT_URI!,
    scope:         'openid profile identidad nivel2',
    state,
  })
  return `${env.MXM_AUTH_URL}?${params}`
}

const hasMxMConfig = env.MXM_CLIENT_ID && env.MXM_CLIENT_SECRET
export const mxmService: MxMServiceReal | MxMServiceStub =
  hasMxMConfig ? new MxMServiceReal() : new MxMServiceStub()
