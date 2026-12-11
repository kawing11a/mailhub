jest.mock('ioredis', () =>
  jest.fn().mockImplementation(() => ({
    on: jest.fn(),
  }))
);

jest.mock('bullmq', () => ({
  Worker: jest.fn().mockImplementation(() => ({
    on: jest.fn(),
  })),
  Queue: jest.fn().mockImplementation(() => ({
    add: jest.fn(),
    close: jest.fn(),
  })),
}));

jest.mock('@/lib/redis', () => ({
  redis: { publish: jest.fn() },
}));

jest.mock('@/lib/db/prisma', () => ({
  prisma: {
    emailAccount: {
      findUnique: jest.fn(),
      updateMany: jest.fn(),
    },
  },
}));

jest.mock('@/lib/imap/connection-manager', () => ({
  imapManager: {
    getStatus: jest.fn(),
    initializeAccount: jest.fn(),
    syncHistoricalEmails: jest.fn(),
    enableReconciliation: jest.fn(),
  },
}));

jest.mock('@/lib/gmail/sync-manager', () => ({
  gmailSyncManager: {
    initializeAccount: jest.fn(),
    syncHistoricalEmails: jest.fn(),
  },
}));

import { Worker } from 'bullmq';
import { prisma } from '@/lib/db/prisma';
import { gmailSyncManager } from '@/lib/gmail/sync-manager';
import { imapManager } from '@/lib/imap/connection-manager';
import { redis } from '@/lib/redis';
import '@/lib/queue/workers/sync';

const syncProcessor = (Worker as unknown as jest.Mock).mock.calls[0][1] as (
  job: { name: string; data: { accountId: string; folder: string; syncGeneration?: number } }
) => Promise<void>;

const gmailAccount = {
  id: 'account-1',
  organizationId: 'org-1',
  provider: 'gmail',
  workerPartition: 'default',
  initialSyncCompletedAt: null,
  syncGeneration: 0,
};

describe('initial sync watermark handling', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (prisma.emailAccount.findUnique as jest.Mock).mockResolvedValue(gmailAccount);
    (prisma.emailAccount.updateMany as jest.Mock).mockResolvedValue({ count: 1 });
    (gmailSyncManager.initializeAccount as jest.Mock).mockResolvedValue(undefined);
  });

  it('rejects an incomplete provider sync without advancing account timestamps', async () => {
    (gmailSyncManager.syncHistoricalEmails as jest.Mock).mockResolvedValue({
      processed: 3,
      failed: 1,
    });

    await expect(
      syncProcessor({
        name: 'initial-sync',
        data: { accountId: 'account-1', folder: 'ALL' },
      })
    ).rejects.toThrow('account-1');

    expect(prisma.emailAccount.updateMany).not.toHaveBeenCalled();
    expect(redis.publish).not.toHaveBeenCalled();
    expect(gmailSyncManager.initializeAccount).toHaveBeenCalledWith(gmailAccount);
  });

  it('starts Gmail polling before historical sync so failed backfills still keep receiving mail', async () => {
    let resolveHistoricalSync: ((result: { processed: number; failed: number }) => void) | undefined;
    const historicalSyncStarted = new Promise<void>((resolve) => {
      (gmailSyncManager.syncHistoricalEmails as jest.Mock).mockImplementation(
        () =>
          new Promise((resolveHistorical) => {
            resolveHistoricalSync = resolveHistorical;
            resolve();
          })
      );
    });

    const job = syncProcessor({
      name: 'initial-sync',
      data: { accountId: 'account-1', folder: 'ALL' },
    });

    await historicalSyncStarted;
    expect(gmailSyncManager.initializeAccount).toHaveBeenCalledWith(gmailAccount);

    resolveHistoricalSync?.({ processed: 3, failed: 0 });
    await job;

    expect(gmailSyncManager.initializeAccount).toHaveBeenCalledWith(gmailAccount);
  });

  it('records historical Gmail discovery without moving the polling watermark', async () => {
    (gmailSyncManager.syncHistoricalEmails as jest.Mock).mockResolvedValue({
      processed: 3,
      failed: 0,
    });

    await syncProcessor({
      name: 'initial-sync',
      data: { accountId: 'account-1', folder: 'ALL' },
    });

    expect(prisma.emailAccount.updateMany).toHaveBeenCalledWith({
      where: { id: 'account-1', isDisabled: false, syncGeneration: 0 },
      data: {
        initialSyncCompletedAt: expect.any(Date),
      },
    });
  });

  it('enables IMAP reconciliation only after its initial-sync watermark update succeeds', async () => {
    const imapAccount = {
      ...gmailAccount,
      provider: 'imap',
      initialSyncCompletedAt: null,
    };
    let resolveUpdate: ((result: { count: number }) => void) | undefined;
    const updateStarted = new Promise<void>((resolve) => {
      (prisma.emailAccount.updateMany as jest.Mock).mockImplementation(
        () =>
          new Promise<{ count: number }>((updateResolve) => {
            resolveUpdate = updateResolve;
            resolve();
          })
      );
    });
    (prisma.emailAccount.findUnique as jest.Mock).mockResolvedValue(imapAccount);
    (imapManager.getStatus as jest.Mock).mockReturnValue([
      { accountId: 'account-1', isConnected: true },
    ]);
    (imapManager.syncHistoricalEmails as jest.Mock).mockResolvedValue({
      processed: 3,
      failed: 0,
    });

    const job = syncProcessor({
      name: 'initial-sync',
      data: { accountId: 'account-1', folder: 'ALL' },
    });
    await updateStarted;

    expect(imapManager.enableReconciliation).not.toHaveBeenCalled();

    resolveUpdate?.({ count: 1 });
    await job;

    expect(imapManager.enableReconciliation).toHaveBeenCalledWith('account-1');
  });

  it.each([
    [{ ...gmailAccount, isDisabled: true, syncGeneration: 1 }, 1],
    [{ ...gmailAccount, isDisabled: false, syncGeneration: 2 }, 1],
  ])('skips provider calls for disabled accounts and stale queued jobs', async (account, generation) => {
    (prisma.emailAccount.findUnique as jest.Mock).mockResolvedValueOnce(account);
    await syncProcessor({
      name: 'initial-sync',
      data: { accountId: account.id, folder: 'ALL', syncGeneration: generation },
    });

    expect(gmailSyncManager.initializeAccount).not.toHaveBeenCalled();
    expect(gmailSyncManager.syncHistoricalEmails).not.toHaveBeenCalled();
    expect(redis.publish).not.toHaveBeenCalled();
  });
});
