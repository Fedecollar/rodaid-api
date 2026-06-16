// ─── RODAID · Configuración de entorno ───────────────────
import 'dotenv/config'
import { z } from 'zod'

const envSchema = z.object({
  NODE_ENV:               z.enum(['development', 'production', 'test']).default('development'),
  PORT:                   z.coerce.number().default(3001),
  API_VERSION:            z.string().default('v1'),
  DATABASE_URL:           z.string().min(1),
  REDIS_URL:              z.string().default('redis://127.0.0.1:6379'),
  JWT_SECRET:             z.string().min(32),
  JWT_ACCESS_EXPIRES:     z.string().default('15m'),
  JWT_REFRESH_EXPIRES:    z.string().default('7d'),
  ALLOWED_ORIGINS:        z.string().default('http://localhost:5173'),

  // BFA — opcional en dev
  BFA_RPC_URL:            z.string().optional(),
  BFA_CHAIN_ID:           z.coerce.number().optional(),
  BFA_WALLET_PRIVATE_KEY: z.string().optional(),
  BFA_CONTRACT_ADDRESS:   z.string().optional(),

  // MxM — opcional en dev
  MXM_CLIENT_ID:          z.string().optional(),
  MXM_CLIENT_SECRET:      z.string().optional(),
  MXM_AUTH_URL:           z.string().url().optional(),
  MXM_TOKEN_URL:          z.string().url().optional(),
  MXM_REDIRECT_URI:       z.string().url().optional(),
  MXM_PAGOS_URL:          z.string().url().optional(),
  MXM_NOTIF_URL:          z.string().url().optional(),
  MXM_TRAMITES_URL:       z.string().url().optional(),

  // Storage S3
  STORAGE_BUCKET:         z.string().optional(),
  STORAGE_ACCESS_KEY:     z.string().optional(),
  STORAGE_SECRET_KEY:     z.string().optional(),

  // Servicios externos
  RESEND_API_KEY:         z.string().optional(),
  EMAIL_FROM:             z.string().email().optional(),
  MP_ACCESS_TOKEN:        z.string().optional(),
  MP_WEBHOOK_SECRET:      z.string().optional(),
  MINSEG_API_URL:         z.string().url().optional(),
  MINSEG_API_KEY:         z.string().optional(),
  ANTHROPIC_API_KEY:      z.string().optional(),
  FCM_PROJECT_ID:         z.string().optional(),
  FCM_PRIVATE_KEY:        z.string().optional(),
  FCM_CLIENT_EMAIL:       z.string().email().optional(),
})

const parsed = envSchema.safeParse(process.env)

if (!parsed.success) {
  console.error('❌  Variables de entorno inválidas:')
  console.error(parsed.error.flatten().fieldErrors)
  process.exit(1)
}

export const env = parsed.data
export const isDev  = env.NODE_ENV === 'development'
export const isProd = env.NODE_ENV === 'production'
