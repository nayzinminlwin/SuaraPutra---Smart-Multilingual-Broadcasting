import { describe, expect, it, vi } from 'vitest';
import pino from 'pino';
import { EnvConfigSchema, getSafeConfig, parseEnv } from '../../src/config/env.js';
import { getGroupRouting, getSourceGroupJids } from '../../src/config/groups.js';
import { TARGET_LANGUAGES } from '../../src/config/languages.js';
import { PIPELINE_CHECKPOINTS, PipelineTracer } from '../../src/observability/telemetry.js';

const validEnvironment = {
  WHATSAPP_SOURCE_GROUP_JID: '111-222@g.us',
  WHATSAPP_MALAY_GROUP_JID: '111-223@g.us',
  WHATSAPP_ENGLISH_GROUP_JID: '111-224@g.us',
  WHATSAPP_MANDARIN_GROUP_JID: '111-225@g.us',
  WHATSAPP_TAMIL_GROUP_JID: '111-226@g.us',
  AI_API_KEY: 'test-key'
};

describe('Phase 0 initialization', () => {
  it('validates required environment and keeps secrets out of safe config', () => {
    const config = parseEnv(validEnvironment);
    expect(config.AI_MODEL).toBe('gemini-3.8-flash');
    expect(config.AI_RATE_LIMIT_RPM).toBe(10);
    expect(config.ANNOUNCEMENT_SCORE_THRESHOLD).toBe(4);
    expect(config.MAX_CONCURRENT_INGESTIONS).toBe(1);
    expect(config.MAX_MEDIA_BYTES).toBe(10485760);
    expect(config.DATA_RETENTION_DAYS).toBe(14);
    expect(config.MAX_INGESTION_QUEUE_SIZE).toBe(100);
    expect(config.CONTENT_DEDUP_WINDOW_SECONDS).toBe(60);
    expect(getSafeConfig(config)).not.toHaveProperty('AI_API_KEY');
    expect(EnvConfigSchema.safeParse({ ...validEnvironment, WHATSAPP_SOURCE_GROUP_JID: 'not-a-group' }).success).toBe(false);
    expect(EnvConfigSchema.safeParse({ ...validEnvironment, MAX_CONCURRENT_INGESTIONS: 2 }).success).toBe(false);
    expect(EnvConfigSchema.safeParse({ ...validEnvironment, MAX_INGESTION_QUEUE_SIZE: 0 }).success).toBe(false);
    expect(EnvConfigSchema.safeParse({ ...validEnvironment, CONTENT_DEDUP_WINDOW_SECONDS: -1 }).success).toBe(false);
  });

  it('maps all four canonical languages to static configured groups', () => {
    const routing = getGroupRouting(parseEnv(validEnvironment));
    expect(Object.keys(routing)).toEqual(['ms', 'en', 'zh-CN', 'ta']);
    expect(TARGET_LANGUAGES.map((language) => language.code)).toEqual(['ms', 'en', 'zh-CN', 'ta']);
  });

  it('keeps the legacy source JID active while adding configured source groups', () => {
    const config = parseEnv({
      ...validEnvironment,
      WHATSAPP_SOURCE_GROUP_JIDS: '333-444@g.us,111-222@g.us'
    });
    expect(getSourceGroupJids(config)).toEqual(['111-222@g.us', '333-444@g.us']);
    expect(EnvConfigSchema.safeParse({
      ...validEnvironment,
      WHATSAPP_SOURCE_GROUP_JIDS: 'not-a-group'
    }).success).toBe(false);
  });

  it('records microsecond checkpoints and computes the E2E wall duration', () => {
    const logger = pino({ level: 'silent' });
    const output = vi.spyOn(logger, 'info').mockImplementation(() => undefined);
    const warning = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const trace = vi.spyOn(logger, 'debug').mockImplementation(() => undefined);
    const tracer = new PipelineTracer({
      traceId: 'test-trace',
      messageId: 'message-1',
      waSourceSentTimestampMs: 1000,
      logger
    });
    for (const [index, checkpointName] of PIPELINE_CHECKPOINTS.entries()) {
      tracer.startCheckpoint(checkpointName);
      tracer.endCheckpoint(checkpointName, index === 0
        ? { traceId: 'spoofed-trace', checkpoint: 'spoofed-checkpoint', durationUs: -1 }
        : undefined);
    }
    tracer.logRetryOrWarning('CP05_AI_PROCESS', 1, 3, 'HTTP_503_UNAVAILABLE', 1000);
    const checkpoint = tracer.checkpoints[0];
    const summary = tracer.finalizeJourney(1250);
    expect(checkpoint.durationUs).toBeGreaterThanOrEqual(0);
    expect(summary.totalE2eWallMs).toBe(250);
    expect(tracer.checkpoints.map(({ name }) => name)).toEqual([...PIPELINE_CHECKPOINTS]);
    expect(output).toHaveBeenCalledWith(
      expect.objectContaining({ traceId: 'test-trace', totalE2eWallMs: 250 }),
      'Pipeline journey completed'
    );
    expect(warning).toHaveBeenCalledWith(expect.objectContaining({
      traceId: 'test-trace',
      checkpoint: 'CP05_AI_PROCESS',
      errorCode: 'HTTP_503_UNAVAILABLE'
    }), 'Pipeline operation scheduled for retry');
    expect(trace).toHaveBeenCalled();
    expect(trace).toHaveBeenCalledWith(
      expect.objectContaining({
        traceId: 'test-trace',
        checkpoint: PIPELINE_CHECKPOINTS[0],
        durationUs: expect.any(Number)
      }),
      'Pipeline checkpoint completed'
    );
    output.mockRestore();
    warning.mockRestore();
    trace.mockRestore();
  });
});
