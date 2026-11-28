import 'dotenv/config';
import { userInfo } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { AnnouncementRepository } from '../src/database/repositories/announcement.repo.js';
import { DeliveryAttemptRepository } from '../src/database/repositories/delivery-attempt.repo.js';
import { DeliveryJobRepository } from '../src/database/repositories/delivery-job.repo.js';
import { EventLogRepository } from '../src/database/repositories/event-log.repo.js';
import { DatabaseClient } from '../src/database/client.js';
import { AnnouncementReconciler } from '../src/delivery/reconciler.js';
import { DeliveryAttemptTracker } from '../src/delivery/attempt-tracker.js';
import { DeliveryEventLogger } from '../src/delivery/event-logger.js';
import { UncertainDeliveryOperations } from '../src/delivery/uncertain-delivery-operations.js';

type UncertainCommand =
  | Readonly<{ type: 'help' }>
  | Readonly<{ type: 'list'; limit: number }>
  | Readonly<{
      type: 'resolve';
      jobId: string;
      actualStatus: 'sent' | 'failed_permanent';
      evidenceReference: string;
      outgoingMessageId?: string;
    }>;

export type UncertainCliDependencies = Readonly<{
  databasePath: string;
  operatorId: string;
  writeOutput: (text: string) => void;
}>;

const JOB_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

export function parseUncertainCommand(args: readonly string[]): UncertainCommand {
  if (args.length === 0 || (args.length === 1 && (args[0] === '--help' || args[0] === '-h'))) {
    return { type: 'help' };
  }
  if (args[0] === 'list') return parseListCommand(args.slice(1));
  if (args[0] === 'resolve') return parseResolveCommand(args.slice(1));
  throw new Error('Expected "list", "resolve", or "--help"');
}

export async function executeUncertainCommand(
  args: readonly string[],
  dependencies: Partial<UncertainCliDependencies> = {}
): Promise<number> {
  const command = parseUncertainCommand(args);
  const writeOutput = dependencies.writeOutput ?? ((text: string) => process.stdout.write(text));
  if (command.type === 'help') {
    writeOutput(uncertainCliHelp());
    return 0;
  }
  const databasePath = dependencies.databasePath ?? databasePathFromEnvironment();
  if (!databasePath.trim() || databasePath === ':memory:') {
    throw new Error('DATABASE_URL must identify an existing SQLite database file');
  }

  const database = new DatabaseClient(databasePath, undefined, {
    readonly: command.type === 'list',
    fileMustExist: true
  });
  try {
    const jobs = new DeliveryJobRepository(database);
    const eventLogger = new DeliveryEventLogger(new EventLogRepository(database));
    const reconciler = new AnnouncementReconciler(
      jobs,
      new AnnouncementRepository(database),
      eventLogger
    );
    const attemptTracker = new DeliveryAttemptTracker(
      database,
      new DeliveryAttemptRepository(database),
      jobs,
      eventLogger,
      reconciler
    );
    const operations = new UncertainDeliveryOperations(database, jobs, eventLogger, attemptTracker);
    if (command.type === 'list') {
      writeOutput(`${JSON.stringify(operations.list(command.limit), null, 2)}\n`);
      return 0;
    }

    const operatorId = dependencies.operatorId ?? userInfo().username;
    const resolved = operations.resolve({
      jobId: command.jobId,
      actualStatus: command.actualStatus,
      operatorId,
      evidenceReference: command.evidenceReference,
      ...(command.outgoingMessageId ? { outgoingMessageId: command.outgoingMessageId } : {})
    });
    writeOutput(`${JSON.stringify({
      jobId: resolved.id,
      status: resolved.status,
      outgoingMessageId: resolved.outgoingMessageId,
      operatorId,
      evidenceReference: command.evidenceReference
    }, null, 2)}\n`);
    return 0;
  } finally {
    database.close();
  }
}

export function uncertainCliHelp(): string {
  return [
    'Usage:',
    '  npm run --silent ops:uncertain -- list [--limit 1-100]',
    '  npm run --silent ops:uncertain -- resolve <job-id> --status sent|failed_permanent',
    '    --confirm <same-job-id> --evidence-ref <safe-reference>',
    '    [--outgoing-message-id <whatsapp-message-id>]',
    '',
    'Resolve only after verifying the remote outcome. Unknown outcomes must remain uncertain.'
  ].join('\n') + '\n';
}

function parseListCommand(args: readonly string[]): UncertainCommand {
  const options = parseOptions(args, new Set(['--limit']));
  const value = options.get('--limit') ?? '50';
  if (!/^\d+$/.test(value)) throw new Error('--limit must be an integer between 1 and 100');
  const limit = Number(value);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new Error('--limit must be an integer between 1 and 100');
  }
  return { type: 'list', limit };
}

function parseResolveCommand(args: readonly string[]): UncertainCommand {
  const [jobId, ...optionArgs] = args;
  if (!jobId || !JOB_ID_PATTERN.test(jobId)) {
    throw new Error('A valid delivery job ID is required');
  }
  const options = parseOptions(optionArgs, new Set([
    '--status', '--confirm', '--evidence-ref', '--outgoing-message-id'
  ]));
  const status = options.get('--status');
  if (status !== 'sent' && status !== 'failed_permanent') {
    throw new Error('--status must be sent or failed_permanent');
  }
  if (options.get('--confirm') !== jobId) {
    throw new Error('--confirm must exactly match the delivery job ID');
  }
  const evidenceReference = options.get('--evidence-ref');
  if (!evidenceReference) throw new Error('--evidence-ref is required');
  const outgoingMessageId = options.get('--outgoing-message-id');
  if (options.has('--outgoing-message-id') && !outgoingMessageId) {
    throw new Error('--outgoing-message-id must not be empty');
  }
  if (options.has('--outgoing-message-id') && status !== 'sent') {
    throw new Error('--outgoing-message-id is allowed only with --status sent');
  }
  return {
    type: 'resolve',
    jobId,
    actualStatus: status,
    evidenceReference,
    ...(outgoingMessageId !== undefined ? { outgoingMessageId } : {})
  };
}

function parseOptions(args: readonly string[], allowed: ReadonlySet<string>): Map<string, string> {
  const options = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const name = args[index];
    const value = args[index + 1];
    if (!name || !allowed.has(name)) throw new Error(`Unknown option: ${name ?? ''}`);
    if (value === undefined || value.startsWith('--')) throw new Error(`${name} requires a value`);
    if (options.has(name)) throw new Error(`${name} may be specified only once`);
    options.set(name, value);
  }
  return options;
}

function databasePathFromEnvironment(): string {
  const databasePath = process.env.DATABASE_URL ?? './data/automation.sqlite';
  if (!databasePath.trim()) throw new Error('DATABASE_URL must not be empty');
  return databasePath;
}

async function main(): Promise<void> {
  process.exitCode = await executeUncertainCommand(process.argv.slice(2));
}

const isDirectRun = process.argv[1]
  ? import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
  : false;

if (isDirectRun) {
  void main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : 'UNEXPECTED_CLI_ERROR';
    process.stderr.write(`Uncertain-delivery command failed: ${message}\n`);
    process.exitCode = 1;
  });
}
