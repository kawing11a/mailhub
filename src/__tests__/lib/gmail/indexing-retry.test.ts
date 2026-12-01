jest.mock('@/lib/db/prisma', () => ({
  prisma: {
    email: { findFirst: jest.fn(), findUnique: jest.fn() },
    $transaction: jest.fn(),
  },
}));

jest.mock('@/lib/gmail/api', () => ({
  getValidAccessToken: jest.fn().mockResolvedValue('token'),
  fetchMessagesList: jest.fn(),
  fetchMessageFull: jest.fn(),
  fetchMessageRaw: jest.fn(),
  extractGmailAttachmentParts: jest.fn(() => []),
}));

jest.mock('@/lib/imap/email-parser', () => ({ parseEmail: jest.fn() }));
jest.mock('@/lib/imap/threading', () => ({ resolveThreadId: jest.fn() }));
jest.mock('@/lib/email/attachment-storage', () => ({
  buildReceivedAttachmentMetadata: jest.fn(() => []),
}));
jest.mock('@/lib/queue/client', () => ({ searchQueue: { add: jest.fn() } }));
jest.mock('@/lib/redis', () => ({ redis: { publish: jest.fn() } }));
jest.mock('@/lib/ai/spam-checker', () => ({ checkIsHighRisk: jest.fn() }));
jest.mock('@/lib/rules/engine', () => ({ processRulesForNewEmail: jest.fn() }));
jest.mock('@/lib/retry', () => ({ retryAsync: (operation: () => unknown) => operation() }));
jest.mock('@/lib/runtime-config', () => ({
  runtimeConfig: { emailPersistConcurrency: 1, gmailPollIntervalMs: 60_000 },
}));

import { prisma } from '@/lib/db/prisma';
import { fetchMessageFull, fetchMessageRaw } from '@/lib/gmail/api';
import { parseEmail } from '@/lib/imap/email-parser';
import { resolveThreadId } from '@/lib/imap/threading';
import { searchQueue } from '@/lib/queue/client';
import { GmailSyncManager } from '@/lib/gmail/sync-manager';

describe('Gmail indexing retry', () => {
  it('re-attempts indexing without downloading a body again after an indexing error', async () => {
    const email = {
      id: 'email-1',
      messageId: '<message-1@example.test>',
      providerMessageId: 'message-1',
      folder: 'INBOX',
      gmailBodySync: 'HISTORICAL',
      attachments: [],
      account: {
        id: 'account-1',
        organizationId: 'org-1',
        isActive: true,
        provider: 'gmail',
        workerPartition: null,
      },
    };
    const transactionClient = {
      email: { updateManyAndReturn: jest.fn().mockResolvedValue([{ folder: 'INBOX' }]) },
      emailBody: { upsert: jest.fn() },
      attachment: { update: jest.fn(), create: jest.fn(), deleteMany: jest.fn() },
    };
    (prisma.email.findUnique as jest.Mock)
      .mockResolvedValueOnce(email)
      .mockResolvedValueOnce({ ...email, gmailBodySync: null });
    (prisma.$transaction as jest.Mock).mockImplementation((operation) => operation(transactionClient));
    (fetchMessageFull as jest.Mock).mockResolvedValue({ payload: {} });
    (fetchMessageRaw as jest.Mock).mockResolvedValue(Buffer.from('raw'));
    (parseEmail as jest.Mock).mockResolvedValue({
      messageId: '<message-1@example.test>',
      inReplyTo: null,
      referencesHeader: null,
      attachments: [],
      subject: 'Subject',
      snippet: 'Snippet',
      fromAddress: 'sender@example.test',
      fromName: 'Sender',
      toAddresses: [],
      ccAddresses: [],
      bccAddresses: [],
      replyTo: null,
      hasAttachments: false,
      receivedAt: new Date('2026-08-26T00:00:00.000Z'),
      sentAt: new Date('2026-08-26T00:00:00.000Z'),
      rawHeaders: {},
      bodyHtml: null,
      bodyText: 'Body',
    });
    (resolveThreadId as jest.Mock).mockResolvedValue(null);
    (searchQueue.add as jest.Mock).mockRejectedValueOnce(new Error('search queue unavailable'));

    const manager = new GmailSyncManager();

    await expect(manager.syncMessageBody('email-1', 'default')).rejects.toThrow('search queue unavailable');
    await expect(manager.syncMessageBody('email-1', 'default')).resolves.toBeUndefined();

    expect(fetchMessageFull).toHaveBeenCalledTimes(1);
    expect(fetchMessageRaw).toHaveBeenCalledTimes(1);
    expect(transactionClient.emailBody.upsert).toHaveBeenCalledTimes(1);
    expect(searchQueue.add).toHaveBeenCalledTimes(2);
    expect(searchQueue.add).toHaveBeenLastCalledWith('index-email', { emailId: 'email-1' });
  });
});
