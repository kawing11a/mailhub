jest.mock('dotenv', () => ({ config: jest.fn() }));

jest.mock('@/lib/imap/connection-manager', () => ({
  imapManager: { initializeAccount: jest.fn().mockResolvedValue(undefined), shutdown: jest.fn() },
}));

jest.mock('@/lib/db/prisma', () => ({
  prisma: {
    emailAccount: { findMany: jest.fn() },
    systemPreference: {
      upsert: jest.fn().mockResolvedValue({
        isAiEnabled: true,
        semanticSearchEnabled: true,
      }),
    },
    $disconnect: jest.fn(),
  },
}));

jest.mock('@/lib/redis', () => ({
  redis: {
    set: jest.fn(),
    duplicate: jest.fn(() => ({
      on: jest.fn(),
      subscribe: jest.fn().mockResolvedValue(1),
      disconnect: jest.fn(),
    })),
  },
}));
jest.mock('@/lib/search/meilisearch', () => ({
  initMeilisearch: jest.fn(),
  configureEmailEmbedder: jest.fn(),
}));
jest.mock('@/lib/queue/workers/sync', () => ({
  syncWorker: { close: jest.fn() },
  legacySyncWorker: { close: jest.fn() },
  ensureSyncWorkersForPartitions: jest.fn(),
  closeSyncWorkers: jest.fn(),
}));
jest.mock('@/lib/queue/workers/search', () => ({ searchWorker: { close: jest.fn() } }));
jest.mock('@/lib/queue/workers/summary', () => ({ summaryWorker: { close: jest.fn() } }));
jest.mock('@/lib/queue/workers/attachment-download', () => ({ attachmentDownloadWorker: { close: jest.fn() } }));
jest.mock('@/lib/queue/attachment-download-recovery', () => ({ startAttachmentDownloadRecovery: jest.fn() }));
jest.mock('@/lib/gmail/sync-manager', () => ({
  gmailSyncManager: { initializeAccount: jest.fn().mockResolvedValue(undefined), shutdown: jest.fn() },
}));
jest.mock('@/lib/queue/client', () => ({ enqueueInitialSync: jest.fn() }));

import { prisma } from '@/lib/db/prisma';
import { configureEmailEmbedder, initMeilisearch } from '@/lib/search/meilisearch';
import { enqueueInitialSync } from '@/lib/queue/client';
import { ensureSyncWorkersForPartitions } from '@/lib/queue/workers/sync';
import { imapManager } from '@/lib/imap/connection-manager';
import { redis } from '@/lib/redis';
import { gmailSyncManager } from '@/lib/gmail/sync-manager';

describe('worker bootstrap partition routing', () => {
  const workerSignals = ['SIGTERM', 'SIGINT'] as const;
  const baselineSignalListeners = new Map(workerSignals.map((signal) => [signal, new Set(process.listeners(signal))]));

  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    process.env.WORKER_PARTITION = 'worker-1';
    process.env.WORKER_STARTUP_JITTER_MS = '0';
    (prisma.emailAccount.findMany as jest.Mock).mockResolvedValue([
      { id: 'account-1', workerPartition: 'worker-1' },
    ]);
    (initMeilisearch as jest.Mock).mockResolvedValue(undefined);
    (enqueueInitialSync as jest.Mock).mockResolvedValue(undefined);
  });

  afterEach(() => {
    for (const signal of workerSignals) {
      for (const listener of process.listeners(signal)) {
        if (!baselineSignalListeners.get(signal)?.has(listener)) process.removeListener(signal, listener);
      }
    }
    jest.useRealTimers();
    jest.restoreAllMocks();
    delete process.env.WORKER_PARTITION;
    delete process.env.WORKER_STARTUP_JITTER_MS;
  });

  it('keeps worker-1 accounts on their stored partition queue during bootstrap', async () => {
    await import('@/worker');
    await jest.advanceTimersByTimeAsync(1);

    expect(prisma.emailAccount.findMany).toHaveBeenCalledWith({
      where: { isActive: true, isDisabled: false, workerPartition: 'worker-1' },
    });
    expect(enqueueInitialSync).toHaveBeenCalledWith({
      id: 'account-1',
      workerPartition: 'worker-1',
    });
    expect(imapManager.initializeAccount).toHaveBeenCalledWith({
      id: 'account-1',
      workerPartition: 'worker-1',
    });
  });

  it('starts mail sync and writes a heartbeat while Meilisearch settings are pending', async () => {
    jest.mocked(configureEmailEmbedder).mockReturnValueOnce(new Promise(() => {}));

    await jest.isolateModulesAsync(async () => {
      await import('@/worker');
      await jest.advanceTimersByTimeAsync(30_001);
    });

    expect(configureEmailEmbedder).toHaveBeenCalledWith(true);
    expect(enqueueInitialSync).toHaveBeenCalledTimes(1);
    expect(redis.set).toHaveBeenCalledWith('worker:worker-1:heartbeat', expect.any(Number), 'EX', 60);
  });

  it('staggers listener startup and publishes a heartbeat as soon as bootstrap completes', async () => {
    process.env.WORKER_STARTUP_JITTER_MS = '4000';
    jest.spyOn(Math, 'random').mockReturnValue(0.5);

    await jest.isolateModulesAsync(async () => {
      await import('@/worker');
      await jest.advanceTimersByTimeAsync(1_999);
      expect(imapManager.initializeAccount).not.toHaveBeenCalled();
      expect(redis.set).not.toHaveBeenCalled();

      await jest.advanceTimersByTimeAsync(1);
      expect(imapManager.initializeAccount).toHaveBeenCalledTimes(1);
      expect(enqueueInitialSync).toHaveBeenCalledTimes(1);
      expect(redis.set).toHaveBeenCalledWith('worker:worker-1:heartbeat', expect.any(Number), 'EX', 60);
    });
  });

  it('cancels mailbox startup when the worker is stopped during its startup delay', async () => {
    process.env.WORKER_STARTUP_JITTER_MS = '4000';
    jest.spyOn(Math, 'random').mockReturnValue(0.5);
    const exit = jest.spyOn(process, 'exit').mockReturnValue(undefined as never);

    await jest.isolateModulesAsync(async () => {
      await import('@/worker');
      expect(process.emit('SIGTERM')).toBe(true);
      await jest.advanceTimersByTimeAsync(4_000);

      expect(prisma.emailAccount.findMany).not.toHaveBeenCalled();
      expect(imapManager.initializeAccount).not.toHaveBeenCalled();
      expect(redis.set).not.toHaveBeenCalled();
      expect(imapManager.shutdown).toHaveBeenCalledTimes(1);
      expect(exit).toHaveBeenCalledWith(0);
    });
  });

  it('exits unsuccessfully when startup cannot load account assignments', async () => {
    jest.mocked(prisma.emailAccount.findMany).mockRejectedValueOnce(new Error('Database unavailable'));
    const exit = jest.spyOn(process, 'exit').mockReturnValue(undefined as never);

    await jest.isolateModulesAsync(async () => {
      await import('@/worker');
      await jest.advanceTimersByTimeAsync(1);

      expect(redis.set).not.toHaveBeenCalled();
      expect(imapManager.initializeAccount).not.toHaveBeenCalled();
      expect(exit).toHaveBeenCalledWith(1);
    });
  });

  it('starts polling Gmail before queuing any historical sync jobs', async () => {
    const first = { id: 'gmail-1', provider: 'gmail', workerPartition: 'worker-1' };
    const second = { id: 'gmail-2', provider: 'gmail', workerPartition: 'worker-1' };
    (prisma.emailAccount.findMany as jest.Mock).mockResolvedValueOnce([first, second]);

    await jest.isolateModulesAsync(async () => {
      await import('@/worker');
      await jest.advanceTimersByTimeAsync(1);
    });

    const initialize = jest.mocked(gmailSyncManager.initializeAccount);
    expect(initialize).toHaveBeenNthCalledWith(1, first);
    expect(initialize).toHaveBeenNthCalledWith(2, second);
    expect(initialize.mock.invocationCallOrder[1]).toBeLessThan(
      jest.mocked(enqueueInitialSync).mock.invocationCallOrder[0]
    );
  });

  it('starts consumers for every stored partition in default worker mode', async () => {
    delete process.env.WORKER_PARTITION;
    (prisma.emailAccount.findMany as jest.Mock).mockResolvedValue([
      { id: 'account-1', workerPartition: 'worker-1' },
      { id: 'account-2', workerPartition: 'worker-2' },
    ]);

    await jest.isolateModulesAsync(async () => {
      await import('@/worker');
      for (let index = 0; index < 8; index += 1) await Promise.resolve();
    });

    expect(ensureSyncWorkersForPartitions).toHaveBeenCalledWith(['worker-1', 'worker-2']);
  });
});
