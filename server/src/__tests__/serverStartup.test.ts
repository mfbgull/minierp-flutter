import { afterAll, afterEach, describe, expect, it, jest } from '@jest/globals';
import Database from 'better-sqlite3';
import type { Server } from 'http';
import { logServerListening, runBootTasksThenListen, runStartupExpirySweep } from '../boot/serverStartup';
import type { runExpiryDetection } from '../boot/expiryDetection';

const db = new Database(':memory:');
afterEach(() => { jest.clearAllMocks(); });
afterAll(() => { db.close(); });

const successfulSweep: ReturnType<typeof runExpiryDetection> = {
  candidates: 2,
  moved: 2,
  failed: 0,
  failures: [],
};

function logger() {
  return { warn: jest.fn<(message: string) => void>(), error: jest.fn<(message: string, error?: unknown) => void>() };
}

describe('startup expiry sweep', () => {
  it('runs the sweep before listening', () => {
    const order: string[] = [];
    const runSweep = jest.fn<typeof runExpiryDetection>(() => {
      order.push('sweep');
      return successfulSweep;
    });
    const listen = jest.fn(() => order.push('listen'));

    runBootTasksThenListen(db, runSweep, logger(), listen);

    expect(order).toEqual(['sweep', 'listen']);
  });

  it('warns about partial failures and continues listening', () => {
    const log = logger();
    const runSweep = jest.fn<typeof runExpiryDetection>(() => ({
      ...successfulSweep,
      failed: 1,
      failures: [{ batchId: 4, batchNo: 'B-4', reason: 'busy' }],
    }));
    const listen = jest.fn();

    runBootTasksThenListen(db, runSweep, log, listen);

    expect(log.warn).toHaveBeenCalledWith(
      'Expiry detection: 1 batch(es) failed and will retry on next boot',
    );
    expect(listen).toHaveBeenCalledTimes(1);
  });

  it('logs a thrown sweep error and continues listening', () => {
    const log = logger();
    const failure = new Error('warehouse missing');
    const runSweep = jest.fn<typeof runExpiryDetection>(() => { throw failure; });
    const listen = jest.fn();

    runBootTasksThenListen(db, runSweep, log, listen);

    expect(log.error).toHaveBeenCalledWith('Expiry detection boot task failed:', failure);
    expect(listen).toHaveBeenCalledTimes(1);
  });

  it('reports the bound port and logs when writing PORT_FILE fails', () => {
    const log = logger();
    const writeFailure = new Error('permission denied');
    const output: string[] = [];
    const server = { address: () => ({ port: 43210 }) } as Pick<Server, 'address'>;

    logServerListening({
      server,
      port: 3011,
      host: '0.0.0.0',
      portFile: '/runtime/server.port',
      dbPath: '/database',
      writeRuntimeFile: () => { throw writeFailure; },
      getLocalIP: () => '192.0.2.5',
      log: (...messages) => output.push(...messages),
      error: log.error,
    });

    expect(log.error).toHaveBeenCalledWith('Failed to write PORT_FILE:', writeFailure);
    expect(output).toContain('📍 Local:    http://127.0.0.1:43210');
    expect(output).toContain('📍 Network:  http://192.0.2.5:43210');
  });

  it('writes the actual bound port atomically through the runtime-file seam', () => {
    const writeRuntimeFile = jest.fn<(file: string, value: string) => void>();
    const output: string[] = [];

    logServerListening({
      server: { address: () => ({ port: 45678 }) } as Pick<Server, 'address'>,
      port: 3011,
      host: '127.0.0.1',
      portFile: '/runtime/server.port',
      dbPath: '/database',
      writeRuntimeFile,
      getLocalIP: () => '192.0.2.5',
      log: (...messages) => output.push(...messages),
      error: jest.fn(),
    });

    expect(writeRuntimeFile).toHaveBeenCalledWith('/runtime/server.port', '45678');
    expect(output).not.toContain('📍 Network:  http://192.0.2.5:45678');
  });

  it('uses configured PORT when the server address is not a TCP address', () => {
    const writeRuntimeFile = jest.fn<(file: string, value: string) => void>();

    logServerListening({
      server: { address: () => null } as Pick<Server, 'address'>,
      port: 3011,
      host: 'localhost',
      portFile: '/runtime/server.port',
      dbPath: '/database',
      writeRuntimeFile,
      getLocalIP: () => 'unused',
      log: () => {},
      error: () => {},
    });

    expect(writeRuntimeFile).toHaveBeenCalledWith('/runtime/server.port', '3011');
  });
});
