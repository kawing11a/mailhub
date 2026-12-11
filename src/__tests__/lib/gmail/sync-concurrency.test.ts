jest.mock('@/lib/db/prisma', () => ({
  prisma: {
    emailAccount: {
      findUnique: jest.fn(),
      update: jest.fn(),
    },
    email: {
      findFirst: jest.fn(),
      findMany: jest.fn().mockResolvedValue([]),
      update: jest.fn(),
    },
  },
}));

jest.mock('@/lib/gmail/api', () => ({
  getValidAccessToken: jest.fn(),
  fetchMessagesList: jest.fn(),
  fetchMessageMetadata: jest.fn(),
  fetchMessageFull: jest.fn(),
  fetchMessageRaw: jest.fn(),
}));

jest.mock('@/lib/runtime-config', () => ({
  runtimeConfig: {
    emailPersistConcurrency: 2,
    gmailPollIntervalMs: 30_000,
  },
}));

jest.mock('@/lib/queue/client', () => ({
  enqueueGmailBodySync: jest.fn(),
  searchQueue: { add: jest.fn() },
}));

jest.mock('@/lib/redis', () => ({
  redis: { publish: jest.fn() },
}));

jest.mock('@/lib/ai/spam-checker', () => ({
  checkIsHighRisk: jest.fn(),
}));

jest.mock('@/lib/rules/engine', () => ({
  processRulesForNewEmail: jest.fn(),
}));

import { prisma } from '@/lib/db/prisma';
import {
  fetchMessageFull,
  fetchMessageRaw,
  fetchMessagesList,
  fetchMessageMetadata,
  getValidAccessToken,
} from '@/lib/gmail/api';
import { GmailSyncManager } from '@/lib/gmail/sync-manager';
import { IncompleteSyncError } from '@/lib/sync-result';
import { enqueueGmailBodySync, searchQueue } from '@/lib/queue/client';

type GmailSyncTestAccess = {
  pollNewEmails: (...args: unknown[]) => Promise<{ processed: number; failed: number }>;
  saveMessageMetadata: (...args: unknown[]) => Promise<boolean>;
};

function getTestAccess(manager: GmailSyncManager): GmailSyncTestAccess {
  return manager as unknown as GmailSyncTestAccess;
}

const activeAccount = {
  id: 'account-1',
  organizationId: 'org-1',
  workerPartition: 'worker-1',
  createdAt: new Date('2026-08-25T20:00:00Z'),
  isActive: true,
  lastSyncedAt: new Date('2026-08-26T00:00:00.000Z'),
};

describe('Gmail polling concurrency', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (prisma.emailAccount.findUnique as jest.Mock).mockResolvedValue(activeAccount);
    (prisma.email.findFirst as jest.Mock).mockReset().mockResolvedValue(null);
    (prisma.email.findMany as jest.Mock).mockReset().mockResolvedValue([]);
    jest.mocked(fetchMessagesList).mockReset().mockResolvedValue({ messages: [], resultSizeEstimate: 0 });
    (getValidAccessToken as jest.Mock).mockResolvedValue('access-token');
  });

  it('stops before requesting Gmail for a manually disabled account', async () => {
    const manager = new GmailSyncManager();
    (prisma.emailAccount.findUnique as jest.Mock).mockResolvedValueOnce({ ...activeAccount, isDisabled: true });

    await expect(Reflect.get(manager, 'pollNewEmails').call(manager, activeAccount.id))
      .resolves.toEqual({ processed: 0, failed: 0 });
    expect(getValidAccessToken).not.toHaveBeenCalled();
    expect(fetchMessagesList).not.toHaveBeenCalled();
  });

  it('does not start a second provider fetch while the account poll is still running', async () => {
    const manager = new GmailSyncManager();
    let resolveFirstFetch: ((value: { messages: []; resultSizeEstimate: number }) => void) | undefined;
    let firstFetchStarted: (() => void) | undefined;
    const firstFetchHasStarted = new Promise<void>((resolve) => {
      firstFetchStarted = resolve;
    });

    const pendingFetch = new Promise<{ messages: []; resultSizeEstimate: number }>((resolve) => {
      resolveFirstFetch = resolve;
    });
    (fetchMessagesList as jest.Mock).mockImplementation(() => {
      firstFetchStarted?.();
      return pendingFetch;
    });

    const firstPoll = getTestAccess(manager).pollNewEmails('account-1', 'org-1');
    await firstFetchHasStarted;

    const secondPoll = getTestAccess(manager).pollNewEmails('account-1', 'org-1');
    await new Promise((resolve) => setImmediate(resolve));

    try {
      expect(fetchMessagesList).toHaveBeenCalledTimes(1);
    } finally {
      resolveFirstFetch?.({ messages: [], resultSizeEstimate: 0 });
      await Promise.all([firstPoll, secondPoll]);
    }
  });

  it('persists every polling page before advancing the watermark', async () => {
    const manager = new GmailSyncManager();
    const firstPage = Array.from({ length: 50 }, (_, index) => ({ id: `message-${index + 1}` }));
    const secondPage = [{ id: 'message-51' }];
    (fetchMessagesList as jest.Mock)
      .mockResolvedValueOnce({
        messages: firstPage,
        nextPageToken: 'page-2',
        resultSizeEstimate: 51,
      })
      .mockResolvedValueOnce({
        messages: secondPage,
        resultSizeEstimate: 51,
      })
      .mockResolvedValueOnce({ messages: [], resultSizeEstimate: 0 });
    jest.spyOn(getTestAccess(manager), 'saveMessageMetadata').mockResolvedValue(true);

    await expect(getTestAccess(manager).pollNewEmails('account-1', 'org-1')).resolves.toEqual({
      processed: 51,
      failed: 0,
    });

    expect(fetchMessagesList).toHaveBeenNthCalledWith(2, 'access-token', {
      labelIds: ['INBOX'],
      maxResults: 50,
      q: 'after:1787702100',
      pageToken: 'page-2',
    });
    expect(prisma.emailAccount.update).toHaveBeenCalledTimes(1);
  });

  it('preserves the earlier search boundary when a later page fails and newer rows were saved', async () => {
    const manager = new GmailSyncManager();
    const findNewest = prisma.email.findFirst as jest.Mock;
    findNewest.mockResolvedValueOnce({ receivedAt: new Date('2026-08-25T23:40:00.456Z') });
    (fetchMessagesList as jest.Mock)
      .mockResolvedValueOnce({
        messages: [{ id: 'message-1' }],
        nextPageToken: 'page-2',
        resultSizeEstimate: 2,
      })
      .mockResolvedValueOnce({
        messages: [{ id: 'message-2' }],
        resultSizeEstimate: 2,
      })
      .mockResolvedValueOnce({ messages: [], resultSizeEstimate: 0 });
    jest
      .spyOn(getTestAccess(manager), 'saveMessageMetadata')
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);

    await expect(getTestAccess(manager).pollNewEmails('account-1', 'org-1')).rejects.toBeInstanceOf(
      IncompleteSyncError
    );

    expect(prisma.emailAccount.update).not.toHaveBeenCalled();
    expect(fetchMessagesList).toHaveBeenNthCalledWith(1, 'access-token', {
      labelIds: ['INBOX'],
      maxResults: 50,
      q: 'after:1787700900',
    });

    findNewest.mockResolvedValue({ receivedAt: new Date('2026-08-25T23:58:00Z') });
    await expect(getTestAccess(manager).pollNewEmails('account-1')).resolves.toEqual({ processed: 0, failed: 0 });
    expect(fetchMessagesList).toHaveBeenNthCalledWith(4, 'access-token', {
      labelIds: ['INBOX'],
      maxResults: 50,
      q: 'after:1787700900',
    });
    expect(prisma.emailAccount.update).toHaveBeenCalledTimes(1);
  });

  it('starts each folder from its own newest stored receipt time with a five-minute overlap', async () => {
    const manager = new GmailSyncManager();
    (prisma.email.findFirst as jest.Mock)
      .mockResolvedValueOnce({ receivedAt: new Date('2026-08-25T23:40:00.456Z') })
      .mockResolvedValueOnce({ receivedAt: new Date('2026-08-25T22:00:00Z') });

    await getTestAccess(manager).pollNewEmails('account-1');

    expect(fetchMessagesList).toHaveBeenNthCalledWith(1, 'access-token', {
      labelIds: ['INBOX'],
      maxResults: 50,
      q: 'after:1787700900',
    });
    expect(fetchMessagesList).toHaveBeenNthCalledWith(2, 'access-token', {
      labelIds: ['SPAM'],
      maxResults: 50,
      includeSpamTrash: true,
      q: 'after:1787694900',
    });
  });

  it('limits historical email persistence to the configured concurrency', async () => {
    const manager = new GmailSyncManager();
    (fetchMessagesList as jest.Mock).mockImplementation(
      (_accessToken: string, params: { labelIds: string[] }) =>
        Promise.resolve({
          messages:
            params.labelIds[0] === 'INBOX'
              ? [
                  { id: 'message-1', threadId: 'thread-1' },
                  { id: 'message-2', threadId: 'thread-2' },
                  { id: 'message-3', threadId: 'thread-3' },
                  { id: 'message-4', threadId: 'thread-4' },
                ]
              : [],
          resultSizeEstimate: 0,
        })
    );

    let activePersistences = 0;
    let maxConcurrentPersistences = 0;
    jest.spyOn(getTestAccess(manager), 'saveMessageMetadata').mockImplementation(async () => {
      activePersistences += 1;
      maxConcurrentPersistences = Math.max(maxConcurrentPersistences, activePersistences);
      await new Promise((resolve) => setImmediate(resolve));
      activePersistences -= 1;
      return true;
    });

    await expect(manager.syncHistoricalEmails('account-1')).resolves.toEqual({
      processed: 4,
      failed: 0,
    });

    expect(maxConcurrentPersistences).toBe(2);
  });

  it('skips duplicate Gmail IDs and resumes only the body still pending', async () => {
    const manager = new GmailSyncManager();
    const existing = {
      id: 'email-existing',
      providerMessageId: 'gmail-message-1',
      gmailBodySync: null,
      folder: 'INBOX',
    };
    (prisma.email.findMany as jest.Mock).mockResolvedValue([
      existing,
      {
        id: 'email-pending',
        providerMessageId: 'gmail-message-2',
        gmailBodySync: 'NEW',
        folder: 'INBOX',
      },
    ]);
    (prisma.email.findFirst as jest.Mock).mockResolvedValue(existing);
    jest.mocked(fetchMessagesList).mockResolvedValueOnce({
      messages: [
        { id: 'gmail-message-1', threadId: 'thread-1' },
        { id: 'gmail-message-2', threadId: 'thread-2' },
        { id: 'gmail-message-2', threadId: 'thread-2' },
      ],
      resultSizeEstimate: 2,
    });

    await expect(getTestAccess(manager).pollNewEmails('account-1')).resolves.toEqual({ processed: 2, failed: 0 });

    expect(fetchMessageMetadata).not.toHaveBeenCalled();
    expect(fetchMessageFull).not.toHaveBeenCalled();
    expect(fetchMessageRaw).not.toHaveBeenCalled();
    expect(searchQueue.add).not.toHaveBeenCalled();
    expect(enqueueGmailBodySync).toHaveBeenCalledTimes(1);
    expect(enqueueGmailBodySync).toHaveBeenCalledWith({
      emailId: 'email-pending',
      workerPartition: 'worker-1',
    });
  });

  it('refreshes search when a known Gmail message moves to a different folder', async () => {
    const manager = new GmailSyncManager();
    (prisma.email.findMany as jest.Mock).mockResolvedValue([
      { id: 'email-existing', providerMessageId: 'gmail-message-1', gmailBodySync: null, folder: 'INBOX' },
    ]);
    (prisma.email.update as jest.Mock).mockResolvedValue({ gmailBodySync: null });
    jest.mocked(fetchMessagesList)
      .mockResolvedValueOnce({ messages: [], resultSizeEstimate: 0 })
      .mockResolvedValueOnce({
        messages: [{ id: 'gmail-message-1', threadId: 'thread-1' }],
        resultSizeEstimate: 1,
      });

    await getTestAccess(manager).pollNewEmails('account-1');

    expect(prisma.email.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'email-existing' },
      data: { folder: 'SPAM' },
    }));
    expect(searchQueue.add).toHaveBeenCalledWith('index-email', { emailId: 'email-existing' });
    expect(fetchMessageMetadata).not.toHaveBeenCalled();
  });

});
