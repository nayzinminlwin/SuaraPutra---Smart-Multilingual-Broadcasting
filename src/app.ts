import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { getSafeConfig, parseEnv, type EnvConfig } from './config/env.js';
import { getGroupRouting } from './config/groups.js';
import { AiProcessor } from './ai/ai-processor.js';
import { GeminiModelProvider, MockModelProvider, type IModelProvider } from './ai/model-provider.js';
import { DatabaseClient } from './database/client.js';
import { MigrationRunner } from './database/migrator.js';
import { AnnouncementRepository } from './database/repositories/announcement.repo.js';
import { DeliveryAttemptRepository } from './database/repositories/delivery-attempt.repo.js';
import { DeliveryJobRepository } from './database/repositories/delivery-job.repo.js';
import { EventLogRepository } from './database/repositories/event-log.repo.js';
import { SourceMessageRepository } from './database/repositories/source-message.repo.js';
import { TranslationRepository } from './database/repositories/translation.repo.js';
import { DeliveryDispatcher } from './delivery/dispatcher.js';
import { DeliveryAttemptTracker } from './delivery/attempt-tracker.js';
import { DeliveryEventLogger } from './delivery/event-logger.js';
import { DeliveryQueue } from './delivery/queue.js';
import { AnnouncementReconciler } from './delivery/reconciler.js';
import { DeliveryRecoveryScheduler } from './delivery/recovery-scheduler.js';
import { MessageIngestor, messageIngestorOptionsFromConfig } from './ingestion/message-ingestor.js';
import { AnnouncementPipeline } from './ingestion/announcement-pipeline.js';
import { IngestionGatekeeper } from './ingestion/gatekeeper.js';
import { HealthMonitor } from './observability/health.js';
import { bootstrapLogger, createLogger, logSafeConfig } from './observability/logger.js';
import { BaileysWhatsAppAdapter } from './whatsapp/baileys-client.js';
import { MockWhatsAppAdapter } from './whatsapp/mock-adapter.js';
import type { IWhatsAppAdapter } from './whatsapp/adapter.js';
import type { PipelineTracer } from './observability/telemetry.js';

/** Overrides defaults; injected repositories must match the database, which the app migrates and closes. */
export interface ApplicationDependencies {
  database?: DatabaseClient;
  sources?: SourceMessageRepository;
  announcements?: AnnouncementRepository;
  translations?: TranslationRepository;
  jobs?: DeliveryJobRepository;
  events?: EventLogRepository;
  aiProcessor?: AiProcessor;
  deliveryQueue?: DeliveryQueue;
  deliveryEventLogger?: DeliveryEventLogger;
  deliveryAttemptTracker?: DeliveryAttemptTracker;
  announcementReconciler?: AnnouncementReconciler;
  ingestionGatekeeper?: IngestionGatekeeper;
  announcementPipeline?: AnnouncementPipeline;
  adapter?: IWhatsAppAdapter;
}

const TRACER_MAX_AGE_MS = 5 * 60 * 1000;
const TRACER_SWEEP_INTERVAL_MS = 60 * 1000;
const SHUTDOWN_TIMEOUT_MS = 29_000;
const SHUTDOWN_FORCE_EXIT_MS = 30_000;

export interface ApplicationOptions {
  config?: EnvConfig;
  logger?: ReturnType<typeof createLogger>;
  adapter?: IWhatsAppAdapter;
  modelProvider?: IModelProvider;
  startDeliveryLoop?: boolean;
  dependencies?: ApplicationDependencies;
}

type ApplicationRuntime = Readonly<{
  logger: ReturnType<typeof createLogger>;
  database: DatabaseClient;
  adapter: IWhatsAppAdapter;
  queue: DeliveryQueue;
  ingestor: MessageIngestor;
  dispatcher: DeliveryDispatcher;
  health: HealthMonitor;
  recovery: DeliveryRecoveryScheduler;
}>;

type TracerEntry = Readonly<{ tracer: PipelineTracer; createdAtMs: number }>;

export class SuaraPutraApplication {
  readonly config: EnvConfig;
  private readonly options: ApplicationOptions;
  private runtime: ApplicationRuntime | null = null;
  private dispatchTimer: ReturnType<typeof setInterval> | null = null;
  private retentionTimer: ReturnType<typeof setInterval> | null = null;
  private tracerCleanupTimer: ReturnType<typeof setInterval> | null = null;
  private readonly tracers = new Map<string, TracerEntry>();
  private started = false;
  private startupFailed = false;
  private stopPromise: Promise<void> | null = null;
  private activeRetentionPromise: Promise<void> | null = null;

  constructor(options: ApplicationOptions = {}) {
    this.options = options;
    this.config = options.config ?? parseEnv();
  }

  get database(): DatabaseClient {
    return this.requireRuntime().database;
  }

  get adapter(): IWhatsAppAdapter {
    return this.requireRuntime().adapter;
  }

  get queue(): DeliveryQueue {
    return this.requireRuntime().queue;
  }

  get ingestor(): MessageIngestor {
    return this.requireRuntime().ingestor;
  }

  get dispatcher(): DeliveryDispatcher {
    return this.requireRuntime().dispatcher;
  }

  get health(): HealthMonitor {
    return this.requireRuntime().health;
  }

  async start(): Promise<void> {
    if (this.started) return;
    if (this.startupFailed) throw new Error('Application startup failed; create a new application instance');
    if (this.runtime) throw new Error('Application has already been initialized and cannot be restarted');
    const runtime = this.createRuntime();
    this.runtime = runtime;
    try {
      runtime.adapter.onConnectionChange((status, reason) => {
        runtime.logger.info({ status, reason }, 'WhatsApp connection state changed');
      });
      runtime.ingestor.attach(runtime.adapter);

      const interruptedCutoff = new Date(Date.now() - 5 * 60 * 1000).toISOString();
      const recovered = await runtime.ingestor.recoverInterrupted(interruptedCutoff);
      if (recovered > 0) runtime.logger.info({ recovered }, 'AI_INTERRUPTED_RECOVERY_COMPLETED');

      await runtime.adapter.connect();
      runtime.recovery.start();
      this.retentionTimer = setInterval(() => { void this.runRetentionAndTrack(); }, 24 * 60 * 60 * 1000);
      this.retentionTimer.unref?.();
      this.tracerCleanupTimer = setInterval(() => this.evictExpiredTracers(Date.now()), TRACER_SWEEP_INTERVAL_MS);
      this.tracerCleanupTimer.unref?.();
      this.started = true;
      if (this.options.startDeliveryLoop !== false) this.startDispatchLoop();
    } catch (error) {
      this.clearTimers();
      runtime.recovery.stop();
      this.startupFailed = true;
      let cleanupFailed = false;
      let cleanupError: unknown;
      try {
        await runtime.adapter.disconnect();
      } catch (error) {
        cleanupFailed = true;
        cleanupError = error;
      }
      runtime.database.close();
      this.runtime = null;
      if (cleanupFailed) {
        throw new AggregateError(
          [error, cleanupError],
          'Application startup failed and adapter cleanup also failed'
        );
      }
      throw error;
    }
  }

  async stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    if (!this.started) return;
    this.started = false;
    const runtime = this.requireRuntime();
    this.stopPromise = this.stopRuntime(runtime);
    return this.stopPromise;
  }

  private async stopRuntime(runtime: ApplicationRuntime): Promise<void> {
    const deadline = Date.now() + SHUTDOWN_TIMEOUT_MS;
    this.clearTimers();
    runtime.recovery.stop();
    const dispatcherDrain = runtime.dispatcher.stopAndDrain(remainingMs(deadline));
    if (!(await dispatcherDrain)) throw new Error('Delivery dispatch did not drain before the shutdown deadline');
    await withTimeout(runtime.adapter.disconnect(), remainingMs(deadline), 'WhatsApp adapter disconnect');
    const ingestionDrained = await runtime.ingestor.drainAndStop(remainingMs(deadline));
    if (!ingestionDrained) throw new Error('Ingestion did not drain before the shutdown deadline');
    const retentionDrain = this.activeRetentionPromise;
    if (retentionDrain) {
      await withTimeout(retentionDrain, remainingMs(deadline), 'Data retention task');
    }
    runtime.database.database.pragma('wal_checkpoint(TRUNCATE)');
    runtime.database.close();
    await flushLogger(runtime.logger);
  }

  getPipelineTracer(announcementId: string): PipelineTracer | undefined {
    return this.tracers.get(announcementId)?.tracer;
  }

  private async runRetention(): Promise<void> {
    try {
      const result = await this.health.runRetention();
      this.requireRuntime().logger.info({ ...result }, 'DATA_RETENTION_COMPLETED');
    } catch (error) {
      this.requireRuntime().logger.error({
        errorCode: error instanceof Error ? error.name : 'DATA_RETENTION_ERROR'
      }, 'DATA_RETENTION_FAILED');
    }
  }

  private async runRetentionAndTrack(): Promise<void> {
    if (this.activeRetentionPromise) return this.activeRetentionPromise;
    const operation = this.runRetention();
    this.activeRetentionPromise = operation;
    try {
      await operation;
    } finally {
      if (this.activeRetentionPromise === operation) this.activeRetentionPromise = null;
    }
  }

  private startDispatchLoop(): void {
    this.dispatchTimer = setInterval(() => {
      void this.dispatcher.dispatchOnce().catch((error: unknown) => {
        this.requireRuntime().logger.error({ errorCode: error instanceof Error ? error.name : 'DISPATCH_LOOP_ERROR' }, 'Delivery loop failed');
      });
    }, this.config.DELIVERY_POLL_INTERVAL_MS);
  }

  private createRuntime(): ApplicationRuntime {
    const logger = this.options.logger ?? createLogger(this.config);
    logSafeConfig(logger, getSafeConfig(this.config));
    const dependencies = this.options.dependencies ?? {};
    const database = dependencies.database ?? new DatabaseClient(this.config.DATABASE_URL, this.config);
    try {
      new MigrationRunner(database, logger).migrate();
      const sources = dependencies.sources ?? new SourceMessageRepository(database);
      const announcements = dependencies.announcements ?? new AnnouncementRepository(database);
      const translations = dependencies.translations ?? new TranslationRepository(database);
      const jobs = dependencies.jobs ?? new DeliveryJobRepository(database);
      const events = dependencies.events ?? new EventLogRepository(database);
      const destinations = getGroupRouting(this.config);
      const deliveryEventLogger = dependencies.deliveryEventLogger ?? new DeliveryEventLogger(events, logger);
      const announcementReconciler = dependencies.announcementReconciler ?? new AnnouncementReconciler(
        jobs,
        announcements,
        deliveryEventLogger,
        (announcementId) => this.tracers.delete(announcementId)
      );
      const deliveryAttemptTracker = dependencies.deliveryAttemptTracker ?? new DeliveryAttemptTracker(
        database,
        new DeliveryAttemptRepository(database),
        jobs,
        deliveryEventLogger,
        announcementReconciler
      );
      const queue = dependencies.deliveryQueue ?? new DeliveryQueue(
        database,
        announcements,
        translations,
        jobs,
        destinations,
        { eventLogger: deliveryEventLogger, attemptTracker: deliveryAttemptTracker }
      );
      const adapter = dependencies.adapter ?? this.options.adapter ?? (
        this.config.WHATSAPP_ADAPTER_MODE === 'baileys'
          ? new BaileysWhatsAppAdapter(this.config, { logger })
          : new MockWhatsAppAdapter({ maxMediaBytes: this.config.MAX_MEDIA_BYTES, logger })
      );
      const provider = this.options.modelProvider ?? this.createModelProvider();
      const processor = dependencies.aiProcessor ?? new AiProcessor({
        provider,
        scoreThreshold: this.config.ANNOUNCEMENT_SCORE_THRESHOLD,
        rateLimitRpm: this.config.AI_RATE_LIMIT_RPM,
        logger,
        announcements,
        eventLogs: events
      });
      const ingestorOptions = messageIngestorOptionsFromConfig(this.config, {
        botJidProvider: () => {
          const identities = adapter.getBotIdentities();
          return identities.length > 0 ? identities : adapter.getBotJid();
        },
        logger,
        sources,
        announcements,
        database,
        translations,
        aiProcessor: processor,
        onAnnouncementReady: (announcement) => {
          queue.persistAnnouncement(announcement);
        },
        onTracer: (announcementId, tracer) => this.storeTracer(announcementId, tracer)
      });
      const gatekeeper = dependencies.ingestionGatekeeper ?? new IngestionGatekeeper(ingestorOptions);
      const announcementPipeline = dependencies.announcementPipeline ?? new AnnouncementPipeline(ingestorOptions);
      const ingestor = new MessageIngestor({
        ...ingestorOptions,
        gatekeeper,
        announcementPipeline
      });
      const dispatcher = new DeliveryDispatcher({
        adapter,
        queue,
        attemptTracker: deliveryAttemptTracker,
        eventLogger: deliveryEventLogger,
        pacingMs: this.config.DELIVERY_PACING_MS,
        killSwitch: this.config.BROADCAST_KILL_SWITCH,
        retryPolicy: undefined,
        logger,
        tracerForJob: (job) => this.getPipelineTracer(job.announcementId)
      });
      const recovery = new DeliveryRecoveryScheduler(queue, deliveryEventLogger, {
        intervalMs: this.config.DELIVERY_POLL_INTERVAL_MS * 60
      });
      const health = new HealthMonitor(database, adapter, jobs, sources, this.config);
      return { logger, database, adapter, queue, ingestor, dispatcher, health, recovery };
    } catch (error) {
      database.close();
      throw error;
    }
  }

  private storeTracer(announcementId: string, tracer: PipelineTracer): void {
    const createdAtMs = Date.now();
    this.evictExpiredTracers(createdAtMs);
    this.tracers.set(announcementId, { tracer, createdAtMs });
  }

  private evictExpiredTracers(nowMs: number): void {
    for (const [announcementId, entry] of this.tracers) {
      if (nowMs - entry.createdAtMs >= TRACER_MAX_AGE_MS) this.tracers.delete(announcementId);
    }
  }

  private clearTimers(): void {
    if (this.dispatchTimer) clearInterval(this.dispatchTimer);
    this.dispatchTimer = null;
    if (this.retentionTimer) clearInterval(this.retentionTimer);
    this.retentionTimer = null;
    if (this.tracerCleanupTimer) clearInterval(this.tracerCleanupTimer);
    this.tracerCleanupTimer = null;
  }

  private requireRuntime(): ApplicationRuntime {
    if (!this.runtime) throw new Error('Application has not been started');
    return this.runtime;
  }

  private createModelProvider(): IModelProvider {
    if (this.config.AI_PROVIDER === 'gemini') {
      return new GeminiModelProvider({ apiKey: this.config.AI_API_KEY, model: this.config.AI_MODEL });
    }
    return new MockModelProvider([({ id, type, content }: { id: string; type: string; content: string }) => ({
      id,
      score: type === 'TEXT CAPTION FROM IMAGE' ? 10 : 8,
      English: content,
      Malay: content,
      Tamil: content,
      Mandarin: content
    })]);
  }
}

export function createApplication(options: ApplicationOptions = {}): SuaraPutraApplication {
  return new SuaraPutraApplication(options);
}

async function main(): Promise<void> {
  const config = parseEnv();
  const logger = createLogger(config);
  const application = createApplication({ config, logger });
  const controller = createShutdownController(application, logger, {
    exit: (code) => process.exit(code)
  });
  process.on('SIGINT', () => { void controller.shutdown('SIGINT'); });
  process.on('SIGTERM', () => { void controller.shutdown('SIGTERM'); });
  await controller.startup;
}

const isDirectRun = process.argv[1]
  ? import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
  : false;

if (isDirectRun) {
  void main().catch((error: unknown) => {
    bootstrapLogger.fatal({
      errorCode: error instanceof Error ? error.name : 'STARTUP_ERROR'
    }, 'Application startup failed');
    process.exit(1);
  });
}

export interface ShutdownControllerOptions {
  hardDeadlineMs?: number;
  setTimeout?: (handler: () => void, timeoutMs: number) => ReturnType<typeof setTimeout>;
  clearTimeout?: (timer: ReturnType<typeof setTimeout>) => void;
  exit?: (code: number) => void;
}

export function createShutdownController(
  application: Pick<SuaraPutraApplication, 'start' | 'stop'>,
  logger: ReturnType<typeof createLogger>,
  options: ShutdownControllerOptions = {}
): {
  startup: Promise<void>;
  shutdown: (signal: 'SIGINT' | 'SIGTERM') => Promise<void>;
} {
  const hardDeadlineMs = options.hardDeadlineMs ?? SHUTDOWN_FORCE_EXIT_MS;
  const setTimeoutFn = options.setTimeout ?? setTimeout;
  const clearTimeoutFn = options.clearTimeout ?? clearTimeout;
  const exit = options.exit ?? ((code: number) => process.exit(code));
  const startup = application.start();
  let shutdownPromise: Promise<void> | null = null;
  let exitRequested = false;

  const shutdown = (signal: 'SIGINT' | 'SIGTERM'): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;
    logger.info({ signal }, 'Shutdown signal received');
    let forceExitTimer: ReturnType<typeof setTimeout> | undefined;
    forceExitTimer = setTimeoutFn(() => {
      if (exitRequested) return;
      exitRequested = true;
      logger.fatal({ timeoutMs: hardDeadlineMs }, 'Shutdown deadline exceeded');
      exit(1);
    }, hardDeadlineMs);
    shutdownPromise = (async () => {
      try {
        await startup;
        await application.stop();
        if (exitRequested) return;
        await flushLogger(logger);
        if (exitRequested) return;
        exitRequested = true;
        exit(0);
      } catch (error) {
        if (!exitRequested) {
          exitRequested = true;
          logger.error({
            errorCode: error instanceof Error ? error.name : 'SHUTDOWN_ERROR'
          }, 'Application shutdown failed');
          exit(1);
        }
      } finally {
        if (forceExitTimer) clearTimeoutFn(forceExitTimer);
      }
    })();
    return shutdownPromise;
  };

  return { startup, shutdown };
}

function remainingMs(deadline: number): number {
  return Math.max(0, deadline - Date.now());
}

async function withTimeout<T>(operation: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} did not complete before the shutdown deadline`)), timeoutMs);
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function flushLogger(logger: ReturnType<typeof createLogger>): Promise<void> {
  return new Promise((resolve, reject) => {
    logger.flush((error) => error ? reject(error) : resolve());
  });
}
