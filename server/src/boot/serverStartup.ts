import type { Server } from 'http';
import type Database from 'better-sqlite3';
import type { runExpiryDetection as RunExpiryDetection } from './expiryDetection';

interface StartupLogger {
  warn(message: string): void;
  error(message: string, error?: unknown): void;
}

interface ExpirySweepResult {
  failed: number;
}

export function runStartupExpirySweep(
  db: Database.Database,
  runExpiryDetection: typeof RunExpiryDetection,
  logger: StartupLogger,
): void {
  try {
    const sweep: ExpirySweepResult = runExpiryDetection(db);
    if (sweep.failed > 0) {
      logger.warn(`Expiry detection: ${sweep.failed} batch(es) failed and will retry on next boot`);
    }
  } catch (error) {
    logger.error('Expiry detection boot task failed:', error);
  }
}

export function runBootTasksThenListen(
  db: Database.Database,
  runExpiryDetection: typeof RunExpiryDetection,
  logger: StartupLogger,
  listen: () => void,
): void {
  runStartupExpirySweep(db, runExpiryDetection, logger);
  listen();
}

interface ListeningOptions {
  server: Pick<Server, 'address'>;
  port: number;
  host: string;
  portFile?: string;
  dbPath: string;
  writeRuntimeFile: (filePath: string, value: string) => void;
  getLocalIP: () => string;
  log: (...messages: string[]) => void;
  error: (message: string, error?: unknown) => void;
}

export function logServerListening(options: ListeningOptions): void {
  const address = options.server.address();
  const actualPort = typeof address === 'object' && address !== null ? address.port : options.port;
  if (options.portFile) {
    try {
      options.writeRuntimeFile(options.portFile, String(actualPort));
    } catch (error) {
      options.error('Failed to write PORT_FILE:', error);
    }
  }

  options.log('\n=================================');
  options.log('🚀 Mini ERP Server Started');
  options.log('=================================');
  options.log(`📍 Local:    http://127.0.0.1:${actualPort}`);
  if (options.host !== '127.0.0.1' && options.host !== 'localhost') {
    options.log(`📍 Network:  http://${options.getLocalIP()}:${actualPort}`);
  }
  options.log(`🗄️  Database: SQLite (${options.dbPath})`);
  options.log('=================================\n');
}
