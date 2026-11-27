import 'dotenv/config';
import { z } from 'zod';

const WhatsAppGroupJidSchema = z
  .string()
  .regex(/^[0-9-]+@g\.us$/, 'Must be a valid WhatsApp group JID ending in @g.us');

const WhatsAppSourceGroupJidsSchema = z.string().optional().superRefine((value, context) => {
  if (!value) return;
  for (const jid of value.split(',').map(item => item.trim()).filter(Boolean)) {
    if (!/^[0-9-]+@g\.us$/.test(jid)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Invalid source group JID: ${jid}`
      });
    }
  }
});

export const EnvConfigSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error', 'fatal']).default('info'),
  DATABASE_URL: z.string().default('./data/automation.sqlite'),
  MEDIA_STORAGE_DIR: z.string().default('./data/media'),
  WHATSAPP_ADAPTER_MODE: z.enum(['mock', 'baileys']).default('mock'),
  WHATSAPP_AUTH_DIR: z.string().default('./private/whatsapp-auth'),
  WHATSAPP_SOURCE_GROUP_JID: WhatsAppGroupJidSchema,
  WHATSAPP_SOURCE_GROUP_JIDS: WhatsAppSourceGroupJidsSchema,
  WHATSAPP_MALAY_GROUP_JID: WhatsAppGroupJidSchema,
  WHATSAPP_ENGLISH_GROUP_JID: WhatsAppGroupJidSchema,
  WHATSAPP_MANDARIN_GROUP_JID: WhatsAppGroupJidSchema,
  WHATSAPP_TAMIL_GROUP_JID: WhatsAppGroupJidSchema,
  AI_PROVIDER: z.enum(['gemini', 'mock']).default('gemini'),
  AI_MODEL: z.string().default('gemini-3.8-flash'),
  AI_API_KEY: z.string().min(1, 'AI_API_KEY is required when AI_PROVIDER=gemini'),
  AI_RATE_LIMIT_RPM: z.coerce.number().int().min(1).max(600).default(10),
  ANNOUNCEMENT_SCORE_THRESHOLD: z.coerce.number().min(1.0).max(10.0).default(4.0),
  CONTEXT_MAX_MESSAGES: z.coerce.number().int().min(0).max(15).default(5),
  CONTEXT_WINDOW_SECONDS: z.coerce.number().int().min(10).max(3600).default(300),
  // Keep ingestion serial until ordering, deduplication, and recovery are safe under parallel processing.
  // Raise this only after those concurrency guarantees have dedicated regression coverage.
  MAX_CONCURRENT_INGESTIONS: z.coerce.number().int().min(1).max(1).default(1),
  // Accepted tradeoff: defaults allow about 1 GiB of media buffers in the waiting queue
  // (100 items x 10 MiB each); this excludes the in-flight item and adapter-side downloads.
  MAX_INGESTION_QUEUE_SIZE: z.coerce.number().int().min(1).max(10000).default(100),
  CONTENT_DEDUP_WINDOW_SECONDS: z.coerce.number().int().min(0).max(3600).default(60),
  MAX_MEDIA_BYTES: z.coerce.number().int().min(1048576).default(10485760),
  DELIVERY_POLL_INTERVAL_MS: z.coerce.number().int().min(200).default(1000),
  DELIVERY_PACING_MS: z.coerce.number().int().min(500).default(1500),
  DELIVERY_SEND_TIMEOUT_MS: z.coerce.number().int().min(5000).default(30000),
  DATA_RETENTION_DAYS: z.coerce.number().int().min(1).default(14),
  BROADCAST_KILL_SWITCH: z.enum(['true', 'false']).transform(value => value === 'true').default('false'),
  WEB_ADMIN_ENABLED: z.enum(['true', 'false']).default('false'),
  WEB_ADMIN_PORT: z.coerce.number().int().min(1024).max(65535).default(3000)
});

export type EnvConfig = z.infer<typeof EnvConfigSchema>;

export function parseEnv(input: Record<string, unknown> = process.env): EnvConfig {
  const result = EnvConfigSchema.safeParse(input);
  if (!result.success) {
    throw new Error(`Invalid environment configuration: ${result.error.message}`);
  }
  return result.data;
}

export function getSafeConfig(config: EnvConfig): Record<string, unknown> {
  const { AI_API_KEY: _apiKey, ...safeConfig } = config;
  return safeConfig;
}
