jest.mock('@/lib/db/prisma', () => ({
  prisma: {
    emailAccount: { findUnique: jest.fn(), update: jest.fn() },
    email: { findFirst: jest.fn(), findUnique: jest.fn(), findUniqueOrThrow: jest.fn(), findMany: jest.fn(), createMany: jest.fn() },
    $transaction: jest.fn(),
  },
}));
jest.mock('@/lib/gmail/api', () => ({
  getValidAccessToken: jest.fn(),
  fetchMessagesList: jest.fn(),
  fetchMessageMetadata: jest.fn(),
  fetchMessageFull: jest.fn(),
  fetchMessageRaw: jest.fn(),
  extractGmailAttachmentParts: jest.requireActual('@/lib/gmail/api').extractGmailAttachmentParts,
}));
jest.mock('@/lib/queue/client', () => ({
  enqueueGmailBodySync: jest.fn(),
  searchQueue: { add: jest.fn() },
}));
jest.mock('@/lib/redis', () => ({ redis: { publish: jest.fn() } }));
jest.mock('@/lib/ai/spam-checker', () => ({ checkIsHighRisk: jest.fn() }));
jest.mock('@/lib/rules/engine', () => ({ processRulesForNewEmail: jest.fn() }));

import { GmailSyncManager } from '@/lib/gmail/sync-manager';
import { fetchMessageFull, fetchMessageRaw, fetchMessagesList, getValidAccessToken } from '@/lib/gmail/api';
import { redis } from '@/lib/redis';

const { fetchMessageMetadata } = jest.requireMock('@/lib/gmail/api');
const { enqueueGmailBodySync } = jest.requireMock('@/lib/queue/client');

const account = {
  id: 'account-1',
  organizationId: 'org-1',
  workerPartition: 'worker-1',
  provider: 'gmail',
  isActive: true,
  createdAt: new Date('2026-12-02T00:00:00Z'),
  lastSyncedAt: null,
};
const messageId = '<hello@example.test>';
const gmailId = 'abcdef';
const emailId = 'email-1';

beforeEach(() => {
  jest.resetAllMocks();
  jest.mocked(getValidAccessToken).mockResolvedValue('token');
});

it('commits sender and subject for a listed message before queuing its body', async () => {
  const manager = new GmailSyncManager();
  const database = jest.requireMock('@/lib/db/prisma').prisma;
  database.emailAccount.findUnique.mockResolvedValue(account);
  database.email.findMany.mockResolvedValue([]);
  database.email.findFirst.mockResolvedValue(null);
  database.email.findUniqueOrThrow.mockResolvedValue({ id: emailId, gmailBodySync: 'HISTORICAL', providerMessageId: gmailId });
  database.email.createMany.mockResolvedValue({ count: 1 });

  jest.mocked(fetchMessagesList).mockImplementation(async (_token, options) => ({
    messages: options?.labelIds?.[0] === 'INBOX' ? [{ id: gmailId, threadId: 'gmail-thread-1' }] : [],
    resultSizeEstimate: 1,
  }));
  fetchMessageMetadata.mockResolvedValue({
    internalDate: '1796140800000',
    payload: { headers: [
      { name: 'Message-ID', value: messageId },
      { name: 'Subject', value: '=?UTF-8?B?5ris6Kmm?=' },
      { name: 'From', value: 'Alice <alice@example.test>' },
    ] },
  });

  await expect(manager.syncHistoricalEmails(account.id)).resolves.toEqual({ processed: 1, failed: 0 });
  expect(database.email.createMany).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({
      messageId,
      providerMessageId: gmailId,
      subject: '測試',
      fromAddress: 'alice@example.test',
      fromName: 'Alice',
      gmailBodySync: 'HISTORICAL',
    }),
  }));
  expect(enqueueGmailBodySync).toHaveBeenCalledWith({ emailId, workerPartition: 'worker-1' });
  expect(jest.mocked(redis.publish).mock.invocationCallOrder[0])
    .toBeGreaterThan(database.email.createMany.mock.invocationCallOrder[0]);
  expect(fetchMessageFull).not.toHaveBeenCalled();
  expect(fetchMessageRaw).not.toHaveBeenCalled();
});

it('stores mail from before connection as historical when a poll finds it in the overlap', async () => {
  const manager = new GmailSyncManager();
  const database = jest.requireMock('@/lib/db/prisma').prisma;
  database.emailAccount.findUnique.mockResolvedValue({
    ...account,
    createdAt: new Date('2026-08-26T00:00:00Z'),
  });
  database.email.findMany.mockResolvedValue([]);
  database.email.findFirst.mockResolvedValue(null);
  database.email.findUniqueOrThrow.mockResolvedValue({ id: emailId, gmailBodySync: 'HISTORICAL', providerMessageId: gmailId });
  database.email.createMany.mockResolvedValue({ count: 1 });
  jest.mocked(fetchMessagesList)
    .mockResolvedValueOnce({ messages: [{ id: gmailId, threadId: 'thread-1' }], resultSizeEstimate: 1 })
    .mockResolvedValueOnce({ messages: [], resultSizeEstimate: 0 });
  fetchMessageMetadata.mockResolvedValue({
    internalDate: String(Date.parse('2026-08-25T23:59:00Z')),
    payload: { headers: [{ name: 'Message-ID', value: messageId }] },
  });

  const polling = manager as unknown as { pollNewEmails(accountId: string): Promise<unknown> };
  await polling.pollNewEmails(account.id);

  expect(database.email.createMany).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ gmailBodySync: 'HISTORICAL' }),
  }));
});

it('writes the downloaded body to the original row without changing its read or folder state', async () => {
  const database = jest.requireMock('@/lib/db/prisma').prisma;
  database.email.findUnique.mockResolvedValue({
    id: emailId,
    messageId,
    folder: 'INBOX',
    isRead: true,
    gmailBodySync: 'HISTORICAL',
    providerMessageId: gmailId,
    account,
    attachments: [],
  });
  const tx = {
    email: { updateManyAndReturn: jest.fn().mockResolvedValue([{ folder: 'INBOX' }]) },
    emailBody: { upsert: jest.fn() },
    attachment: { deleteMany: jest.fn() },
  };
  database.$transaction.mockImplementation((operation: (client: typeof tx) => unknown) => operation(tx));
  jest.mocked(fetchMessageFull).mockResolvedValue({});
  jest.mocked(fetchMessageRaw).mockResolvedValue(Buffer.from(
    'Message-ID: ' + messageId + '\r\nSubject: Hello\r\nFrom: Alice <alice@example.test>\r\n\r\nBody text.'
  ));

  await new GmailSyncManager().syncMessageBody(emailId, account.workerPartition);

  const [update] = tx.email.updateManyAndReturn.mock.calls[0];
  expect(update.where).toEqual({ id: emailId, providerMessageId: gmailId, gmailBodySync: { not: null } });
  expect(update.data).toMatchObject({ gmailBodySync: null, subject: 'Hello' });
  expect(update.data).not.toHaveProperty('isRead');
  expect(update.data).not.toHaveProperty('folder');
  expect(tx.emailBody.upsert).toHaveBeenCalledWith(expect.objectContaining({
    where: { emailId },
    create: { emailId, bodyText: 'Body text.', bodyHtml: null },
  }));
  expect(jest.mocked(redis.publish)).toHaveBeenCalledWith(
    'new_email:org-1',
    JSON.stringify({ event: 'gmail_email_updated', accountId: account.id, emailId })
  );
});
