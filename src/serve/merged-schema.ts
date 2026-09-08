import { z } from 'zod'
import { FleetPayloadSchema } from './payload.ts'

/**
 * serve.json 會殘留，原埠上的其他服務也可能回 200；必須驗證整份 merged。
 * 外層不加 catch 預設值；內層沿用跨機器 FleetPayload 的相容策略。
 */
export const MergedPayloadSchema = z.object({
  generatedAt: z.number(),
  machines: z.array(z.object({
    name: z.string().min(1),
    self: z.boolean(),
    state: z.enum(['ok', 'error', 'unreachable']),
    ageMs: z.number(),
    lastOkAt: z.number().nullable(),
    error: z.string().nullable(),
    payload: FleetPayloadSchema.nullable(),
  })),
  peersError: z.string().nullable(),
})
