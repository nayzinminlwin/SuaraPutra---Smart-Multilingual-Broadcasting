import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('bootstrap logger', () => {
  it('uses a valid level before LOG_LEVEL configuration is validated', async () => {
    vi.stubEnv('LOG_LEVEL', 'invalid-level');
    vi.resetModules();

    const { bootstrapLogger } = await import('../../src/observability/logger.js');

    expect(bootstrapLogger.level).toBe('info');
  });
});
