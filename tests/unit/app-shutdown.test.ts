import { describe, expect, it, vi } from 'vitest';
import pino from 'pino';
import { createShutdownController } from '../../src/app.js';

describe('application process shutdown controller', () => {
  it('shares one shutdown across signals, flushes logs, and exits successfully', async () => {
    const logger = pino({ level: 'silent' });
    const flush = vi.spyOn(logger, 'flush');
    const exit = vi.fn();
    const stop = vi.fn().mockResolvedValue(undefined);
    const timer = setTimeout(() => undefined, 60_000);
    const clearTimer = vi.fn((value: ReturnType<typeof setTimeout>) => clearTimeout(value));
    const application = { start: vi.fn().mockResolvedValue(undefined), stop };
    const controller = createShutdownController(application, logger, {
      hardDeadlineMs: 100,
      setTimeout: (handler) => {
        expect(typeof handler).toBe('function');
        return timer;
      },
      clearTimeout: clearTimer,
      exit
    });

    await controller.startup;
    const first = controller.shutdown('SIGINT');
    const repeated = controller.shutdown('SIGTERM');
    expect(repeated).toBe(first);
    await first;

    expect(stop).toHaveBeenCalledOnce();
    expect(flush).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledWith(0);
    expect(clearTimer).toHaveBeenCalledOnce();
  });

  it('forces a non-zero exit at the hard deadline without a later success exit', async () => {
    const logger = pino({ level: 'silent' });
    const exit = vi.fn();
    let releaseStop: (() => void) | undefined;
    const stopping = new Promise<void>((resolve) => { releaseStop = resolve; });
    let forceExit: (() => void) | undefined;
    const timer = setTimeout(() => undefined, 60_000);
    const application = {
      start: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn(() => stopping)
    };
    const controller = createShutdownController(application, logger, {
      hardDeadlineMs: 100,
      setTimeout: (handler) => {
        forceExit = handler;
        return timer;
      },
      clearTimeout: clearTimeout,
      exit
    });

    await controller.startup;
    const shutdown = controller.shutdown('SIGTERM');
    forceExit?.();
    expect(exit).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledWith(1);

    releaseStop?.();
    await shutdown;
    expect(exit).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledWith(1);
    clearTimeout(timer);
  });

  it('exits non-zero when graceful shutdown fails', async () => {
    const logger = pino({ level: 'silent' });
    const error = vi.spyOn(logger, 'error');
    const exit = vi.fn();
    const application = {
      start: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn().mockRejectedValue(new Error('synthetic stop failure'))
    };
    const timer = setTimeout(() => undefined, 60_000);
    const controller = createShutdownController(application, logger, {
      setTimeout: () => timer,
      clearTimeout,
      exit
    });

    await controller.startup;
    await controller.shutdown('SIGINT');

    expect(error).toHaveBeenCalledWith(
      { errorCode: 'Error' },
      'Application shutdown failed'
    );
    expect(exit).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledWith(1);
  });
});
