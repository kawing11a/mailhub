import { prisma } from '@/lib/db/prisma';
import { parseEmail, resolveImapReceivedAt } from '@/lib/imap/email-parser';
import { resolveThreadId } from '@/lib/imap/threading';
import { buildReceivedAttachmentMetadata } from '@/lib/email/attachment-storage';
import { redis } from '@/lib/redis';
import { enqueueAttachmentDownload, enqueueGmailBodySync, gmailBodyUnavailableReason, searchQueue } from '@/lib/queue/client';
import { UnrecoverableError } from 'bullmq';
import {
  GmailApiError,
  type GmailMessagePart,
  extractGmailAttachmentParts,
  getValidAccessToken,
  fetchMessageFull,
  fetchMessageMetadata,
  fetchMessagesList,
  fetchMessageRaw,
} from './api';
import { checkIsHighRisk } from '@/lib/ai/spam-checker';
import { processRulesForNewEmail } from '@/lib/rules/engine';
import type { Email, EmailAccount, GmailBodySync } from '@prisma/client';
import { sendAccountPushNotification } from '@/lib/notifications/account-push';
import { retryAsync } from '@/lib/retry';
import { IncompleteSyncError, type SyncResult } from '@/lib/sync-result';
import { runtimeConfig } from '@/lib/runtime-config';

export function extractGmailAttachmentReferences(
  payload: GmailMessagePart | null | undefined
): Array<{ ordinal: number; gmailAttachmentId: string | null }> {
  return extractGmailAttachmentParts(payload).map((part, ordinal) => ({
    ordinal,
    gmailAttachmentId: part.body?.attachmentId ?? null,
  }));
}

type GmailAccount = Pick<EmailAccount, 'id' | 'organizationId' | 'workerPartition'>;
type StoredGmailMessage = Pick<Email, 'id' | 'folder' | 'gmailBodySync'>;

const gmailPollFolders = ['INBOX', 'SPAM'] as const;
type GmailPollFolder = typeof gmailPollFolders[number];
const gmailPollOverlapMs = 5 * 60 * 1000;

async function getGmailPollCutoff(
  account: EmailAccount,
  folder: GmailPollFolder,
  pollStartedAt: Date
): Promise<number> {
  const latest = await prisma.email.findFirst({
    where: {
      accountId: account.id,
      folder,
      providerMessageId: { not: null },
      receivedAt: { lte: pollStartedAt },
    },
    orderBy: { receivedAt: 'desc' },
    select: { receivedAt: true },
  });

  const lastPoll = (account.lastSyncedAt ?? account.createdAt).getTime();
  // A concurrent backfill can save mail newer than the last completed poll.
  const cutoffMs = Math.min(latest?.receivedAt?.getTime() ?? lastPoll, lastPoll, pollStartedAt.getTime());
  return Math.floor((cutoffMs - gmailPollOverlapMs) / 1000);
}

async function publishGmailEmailUpdated(account: GmailAccount, emailId: string): Promise<void> {
  try {
    await redis.publish('new_email:' + account.organizationId, JSON.stringify({
      event: 'gmail_email_updated',
      accountId: account.id,
      emailId,
    }));
  } catch (error) {
    console.error('Failed to publish a Gmail email update for ' + emailId, error);
  }
}

export class GmailSyncManager {
  private pollingIntervals: Map<string, NodeJS.Timeout> = new Map();
  private pollingAccountIds: Set<string> = new Set();
  private readonly pollingCutoffs = new Map<string, Map<GmailPollFolder, number>>();
  private readonly pendingFolderIndexes = new Set<string>();

  private async isCurrentSync(account: EmailAccount): Promise<boolean> {
    const current = await prisma.emailAccount.findUnique({
      where: { id: account.id, isDisabled: false, isActive: true, syncGeneration: account.syncGeneration },
      select: { id: true },
    });
    return Boolean(current);
  }

  private async persistMessages(
    account: EmailAccount,
    accessToken: string,
    messages: Array<{ id: string }>,
    folder: string,
    mode: GmailBodySync
  ): Promise<SyncResult> {
    const gmailIds = [...new Set(messages.map(({ id }) => id))];
    const storedMessages = await prisma.email.findMany({
      where: { accountId: account.id, providerMessageId: { in: gmailIds } },
      select: { id: true, providerMessageId: true, folder: true, gmailBodySync: true },
    });
    const storedByGmailId = new Map<string, StoredGmailMessage>();
    for (const email of storedMessages) {
      if (email.providerMessageId) storedByGmailId.set(email.providerMessageId, email);
    }

    const result: SyncResult = { processed: 0, failed: 0 };
    let nextMessageIndex = 0;

    const worker = async () => {
      while (nextMessageIndex < gmailIds.length) {
        const gmailId = gmailIds[nextMessageIndex++];

        try {
          if (await this.saveMessageMetadata(account, accessToken, gmailId, folder, mode, storedByGmailId.get(gmailId))) {
            result.processed += 1;
          } else {
            result.failed += 1;
          }
        } catch (error) {
          console.error('Could not save Gmail metadata for ' + gmailId, error);
          result.failed += 1;
        }
      }
    };

    await Promise.all(
      Array.from({ length: runtimeConfig.emailPersistConcurrency }, () => worker())
    );

    return result;
  }

  /**
   * Initializes polling for a Gmail account
   */
  async initializeAccount(account: EmailAccount): Promise<void> {
    if (account.isDisabled) return;
    if (this.pollingIntervals.has(account.id)) {
      console.log(`Gmail polling already running for account ${account.id}`);
      return;
    }

    console.log(`Initializing Gmail polling for account ${account.id}`);

    const interval = setInterval(() => {
      this.pollNewEmails(account.id).catch((err) => {
        console.error(`Gmail polling error for account ${account.id}:`, err);
      });
    }, runtimeConfig.gmailPollIntervalMs);

    this.pollingIntervals.set(account.id, interval);
  }

  /**
   * Discovers historical emails and queues their bodies for download.
   */
  async syncHistoricalEmails(accountId: string): Promise<SyncResult> {
    const account = await prisma.emailAccount.findUnique({ where: { id: accountId } });
    if (!account || account.isDisabled || account.isActive === false) return { processed: 0, failed: 0 };

    console.log(`Starting historical sync for Gmail account ${accountId}`);
    const syncResult: SyncResult = { processed: 0, failed: 0 };
    try {
      await this.resumePendingBodies(account);
      const accessToken = await getValidAccessToken(accountId);

      const folders = [
        { labelId: 'INBOX', folder: 'INBOX' },
        { labelId: 'SENT', folder: 'SENT' },
        { labelId: 'TRASH', folder: 'TRASH' },
        { labelId: 'SPAM', folder: 'SPAM' },
      ];

      let fetchedPage = false;
      for (const { labelId, folder } of folders) {
        let pageToken: string | undefined = undefined;
        do {
          if (fetchedPage && !(await this.isCurrentSync(account))) return syncResult;
          fetchedPage = true;
          const result = await fetchMessagesList(accessToken, {
            labelIds: [labelId],
            maxResults: 50,
            pageToken,
            ...((folder === 'TRASH' || folder === 'SPAM') && { includeSpamTrash: true }),
          });

          if (result.messages && result.messages.length > 0) {
            console.log(`Fetched ${result.messages.length} messages for ${folder} (Account ${accountId})`);

            const pageResult = await this.persistMessages(
              account, accessToken, result.messages, folder, 'HISTORICAL'
            );
            syncResult.processed += pageResult.processed;
            syncResult.failed += pageResult.failed;
          }
          pageToken = result.nextPageToken;
        } while (pageToken);
      }
      if (syncResult.failed > 0) {
        throw new IncompleteSyncError(accountId, syncResult);
      }

      return syncResult;
    } catch (error) {
      console.error(`Failed historical sync for Gmail account ${accountId}:`, error);
      throw error;
    }
  }

  /**
   * Polls for new emails around each folder's latest stored receipt time.
   */
  private async pollNewEmails(accountId: string): Promise<SyncResult> {
    if (this.pollingAccountIds.has(accountId)) {
      console.log(`Gmail poll already in progress for account ${accountId}`);
      return { processed: 0, failed: 0 };
    }

    this.pollingAccountIds.add(accountId);

    try {
      const account = await prisma.emailAccount.findUnique({ where: { id: accountId } });
      if (!account || !account.isActive || account.isDisabled) {
        this.destroyAccount(accountId);
        return { processed: 0, failed: 0 };
      }

      const syncResult: SyncResult = { processed: 0, failed: 0 };

      const accessToken = await getValidAccessToken(accountId);

      const pollStartedAt = new Date();

      // Keep the same search boundaries after a partial failure, even if newer
      // rows were already saved. Worker startup backfills history after a restart.
      const cutoffs = this.pollingCutoffs.get(accountId) ?? new Map<GmailPollFolder, number>();
      this.pollingCutoffs.set(accountId, cutoffs);

      let fetchedPage = false;
      for (const folder of gmailPollFolders) {
        const cutoff = cutoffs.get(folder) ?? await getGmailPollCutoff(account, folder, pollStartedAt);
        cutoffs.set(folder, cutoff);
        const q = 'after:' + cutoff;
        let pageToken: string | undefined;
        do {
          if (fetchedPage && !(await this.isCurrentSync(account))) return syncResult;
          fetchedPage = true;
          const result = await fetchMessagesList(accessToken, {
            labelIds: [folder],
            maxResults: 50,
            q,
            ...(folder === 'SPAM' && { includeSpamTrash: true }),
            ...(pageToken ? { pageToken } : {}),
          });

          if (result.messages && result.messages.length > 0) {
            const pollResult = await this.persistMessages(
              account, accessToken, result.messages, folder, 'NEW'
            );
            syncResult.processed += pollResult.processed;
            syncResult.failed += pollResult.failed;
          }
          pageToken = result.nextPageToken;
        } while (pageToken);
      }

      if (syncResult.failed > 0) {
        throw new IncompleteSyncError(accountId, syncResult);
      }

      await prisma.emailAccount.update({
        where: { id: accountId },
        data: { lastSyncedAt: pollStartedAt },
      });
      this.pollingCutoffs.delete(accountId);

      return syncResult;
    } catch (error) {
      console.error(`Polling failed for account ${accountId}:`, error);
      throw error;
    } finally {
      this.pollingAccountIds.delete(accountId);
    }
  }

  private async resumePendingBodies(account: GmailAccount): Promise<void> {
    let lastEmailId: string | undefined;
    for (;;) {
      const pending = await prisma.email.findMany({
        where: {
          accountId: account.id,
          gmailBodySync: { not: null },
          ...(lastEmailId && { id: { gt: lastEmailId } }),
        },
        select: { id: true },
        orderBy: { id: 'asc' },
        take: 100,
      });

      await Promise.all(pending.map(({ id }) =>
        enqueueGmailBodySync({ emailId: id, workerPartition: account.workerPartition })
      ));
      if (pending.length < 100) return;
      lastEmailId = pending.at(-1)?.id;
    }
  }

  private async saveMessageMetadata(
    account: EmailAccount,
    accessToken: string,
    gmailMessageId: string,
    folder: string,
    mode: GmailBodySync,
    existing: StoredGmailMessage | undefined
  ): Promise<boolean> {
    const workerPartition = account.workerPartition ?? null;

    if (existing) {
      let bodySync = existing.gmailBodySync;
      if (existing.folder !== folder) {
        const moved = await prisma.email.update({
          where: { id: existing.id },
          data: { folder },
          select: { gmailBodySync: true },
        });
        bodySync = moved.gmailBodySync;
        if (!bodySync) this.pendingFolderIndexes.add(existing.id);
        await publishGmailEmailUpdated(account, existing.id);
      }
      if (bodySync) {
        await enqueueGmailBodySync({ emailId: existing.id, workerPartition });
      } else if (mode === 'HISTORICAL' || this.pendingFolderIndexes.has(existing.id)) {
        await searchQueue.add('index-email', { emailId: existing.id });
        this.pendingFolderIndexes.delete(existing.id);
      }
      return true;
    }

    let metadata;
    try {
      metadata = await fetchMessageMetadata(accessToken, gmailMessageId);
    } catch (error) {
      // Gmail can delete a message between list and get.
      if (error instanceof GmailApiError && error.status === 404) return true;
      throw error;
    }

    // Parse the header values with the same MIME parser used for complete messages.
    const headerLines = (metadata.payload?.headers ?? [])
      .flatMap(({ name, value }) => name && /^[\w-]+$/.test(name) && value
        ? [name + ': ' + value.replace(/[\r\n]+[ \t]*/g, ' ')]
        : []);
    const parsed = await parseEmail(headerLines.join('\r\n') + '\r\n\r\n');
    const gmailFallbackId = '<gmail-' + gmailMessageId + '@mailhub>';
    const messageId = parsed.rawHeaders['message-id'] ? parsed.messageId : gmailFallbackId;
    const internalDate = metadata.internalDate ? new Date(Number(metadata.internalDate)) : null;
    const providerDate = internalDate && !Number.isNaN(internalDate.getTime()) ? internalDate : parsed.sentAt;
    const receivedAt = resolveImapReceivedAt(providerDate, null);
    const threadId = await resolveThreadId(messageId, parsed.inReplyTo, parsed.referencesHeader, account.organizationId);
    const uid = /^[\da-f]+$/i.test(gmailMessageId) ? BigInt('0x' + gmailMessageId) : null;
    const receivedAfterConnection = providerDate !== null && providerDate >= account.createdAt;
    const shouldNotify = mode === 'NEW'
      ? receivedAfterConnection || providerDate === null
      : !account.lastSyncedAt && receivedAfterConnection;
    const gmailBodySync: GmailBodySync = shouldNotify ? 'NEW' : 'HISTORICAL';

    const data = {
      accountId: account.id,
      messageId,
      providerMessageId: gmailMessageId,
      gmailBodySync,
      uid,
      folder,
      threadId,
      subject: parsed.subject,
      fromAddress: parsed.fromAddress,
      fromName: parsed.fromName,
      toAddresses: parsed.toAddresses,
      ccAddresses: parsed.ccAddresses,
      bccAddresses: parsed.bccAddresses,
      replyTo: parsed.replyTo,
      inReplyTo: parsed.inReplyTo,
      referencesHeader: parsed.referencesHeader,
      receivedAt,
      sentAt: parsed.sentAt,
      isRead: metadata.labelIds ? !metadata.labelIds.includes('UNREAD') : false,
      isStarred: metadata.labelIds?.includes('STARRED') ?? false,
    };

    // Historical and incremental scans can discover the same message concurrently.
    const storeByMessageId = async (id: string) => {
      const created = await prisma.email.createMany({
        data: { ...data, messageId: id },
        skipDuplicates: true,
      });
      const email = await prisma.email.findUniqueOrThrow({
        where: { accountId_messageId: { accountId: account.id, messageId: id } },
        select: { id: true, gmailBodySync: true, providerMessageId: true },
      });
      return { email, changed: created.count > 0 };
    };

    let discovered = await storeByMessageId(messageId);
    if (discovered.email.providerMessageId === null) {
      // Link an existing local sent copy to Gmail while retaining its MailHub ID.
      const linked = await prisma.email.updateMany({
        where: { id: discovered.email.id, providerMessageId: null },
        data: { providerMessageId: gmailMessageId, gmailBodySync, uid, folder },
      });
      if (linked.count > 0) {
        discovered.email = { ...discovered.email, providerMessageId: gmailMessageId, gmailBodySync };
        discovered.changed = true;
      } else {
        discovered = await storeByMessageId(messageId);
      }
    }
    if (discovered.email.providerMessageId !== gmailMessageId && messageId !== gmailFallbackId) {
      // A separate Gmail message may reuse the same RFC Message-ID.
      discovered = await storeByMessageId(gmailFallbackId);
    }
    if (discovered.email.providerMessageId !== gmailMessageId) {
      throw new Error('Could not associate the Gmail message with its MailHub record');
    }

    if (discovered.changed) await publishGmailEmailUpdated(account, discovered.email.id);
    if (discovered.email.gmailBodySync) {
      await enqueueGmailBodySync({ emailId: discovered.email.id, workerPartition });
    }
    return true;
  }

  async syncMessageBody(emailId: string, workerPartition: string): Promise<void> {
    const email = await prisma.email.findUnique({
      where: { id: emailId },
      include: {
        account: { select: { id: true, isActive: true, isDisabled: true, provider: true, organizationId: true, workerPartition: true } },
        attachments: { orderBy: [{ ordinal: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }] },
      },
    });

    if (!email?.providerMessageId || !email.account.isActive || email.account.isDisabled || email.account.provider !== 'gmail') return;
    if ((email.account.workerPartition || 'default') !== workerPartition) {
      if (email.gmailBodySync) {
        await enqueueGmailBodySync({ emailId, workerPartition: email.account.workerPartition });
      }
      return;
    }

    if (!email.gmailBodySync) {
      // Retry indexing if a previous attempt committed the body before Redis failed.
      await searchQueue.add('index-email', { emailId });
      return;
    }

    const account = email.account;
    const accessToken = await getValidAccessToken(account.id);
    let fullMessage;
    let rawBuffer;
    try {
      fullMessage = await fetchMessageFull(accessToken, email.providerMessageId);
      rawBuffer = await fetchMessageRaw(accessToken, email.providerMessageId);
    } catch (error) {
      if (error instanceof GmailApiError && error.status === 404) {
        throw new UnrecoverableError(gmailBodyUnavailableReason);
      }
      throw error;
    }
    const parsed = await parseEmail(rawBuffer);
    const threadId = await resolveThreadId(
      email.messageId, parsed.inReplyTo, parsed.referencesHeader, account.organizationId
    );
    const isNew = email.gmailBodySync === 'NEW';

    const reconciledAttachments = buildReceivedAttachmentMetadata(
      parsed.attachments,
      email.attachments,
      extractGmailAttachmentReferences(fullMessage.payload),
      { preserveStoragePath: email.folder === 'SENT' || email.folder === 'DRAFTS' }
    );

    const savedFolder = await retryAsync(() => prisma.$transaction(async (tx) => {
      const [updated] = await tx.email.updateManyAndReturn({
        select: { folder: true },
        where: { id: emailId, providerMessageId: email.providerMessageId, gmailBodySync: { not: null } },
        data: {
          gmailBodySync: null,
          threadId,
          subject: parsed.subject,
          snippet: parsed.snippet,
          fromAddress: parsed.fromAddress,
          fromName: parsed.fromName,
          toAddresses: parsed.toAddresses,
          ccAddresses: parsed.ccAddresses,
          bccAddresses: parsed.bccAddresses,
          replyTo: parsed.replyTo,
          inReplyTo: parsed.inReplyTo,
          referencesHeader: parsed.referencesHeader,
          hasAttachments: parsed.hasAttachments,
          sentAt: parsed.sentAt,
          rawHeaders: parsed.rawHeaders,
        },
      });
      if (!updated) return null;

      await tx.emailBody.upsert({
        where: { emailId },
        create: {
          emailId,
          bodyHtml: parsed.bodyHtml,
          bodyText: parsed.bodyText,
        },
        update: {
          bodyHtml: parsed.bodyHtml,
          bodyText: parsed.bodyText,
        },
      });

      for (const attachment of reconciledAttachments) {
        if (attachment.existing) {
          await tx.attachment.update({
            where: { id: attachment.id },
            data: {
              filename: attachment.filename,
              contentType: attachment.contentType,
              sizeBytes: attachment.sizeBytes,
              storagePath: attachment.storagePath,
              ordinal: attachment.ordinal,
              imapPart: attachment.imapPart,
              gmailAttachmentId: attachment.gmailAttachmentId,
              cid: attachment.cid,
            },
          });
        } else {
          await tx.attachment.create({
            data: {
              id: attachment.id,
              emailId,
              filename: attachment.filename,
              contentType: attachment.contentType,
              sizeBytes: attachment.sizeBytes,
              storagePath: attachment.storagePath,
              ordinal: attachment.ordinal,
              imapPart: attachment.imapPart,
              gmailAttachmentId: attachment.gmailAttachmentId,
              cid: attachment.cid,
            },
          });
        }
      }

      await tx.attachment.deleteMany({
        where: {
          emailId,
          id: {
            notIn: reconciledAttachments.map((attachment) => attachment.id),
          },
        },
      });

      return updated.folder;
    }, { maxWait: 10_000, timeout: 30_000 }));
    if (savedFolder === null) return;

    await publishGmailEmailUpdated(account, emailId);

    if (isNew) {
      if (savedFolder === 'INBOX') {
        const risk = await checkIsHighRisk(parsed.subject || '', parsed.snippet, parsed.fromAddress || '', account.organizationId);
        if (risk.isHighRisk) {
          await prisma.email.updateMany({
            where: { id: emailId, folder: 'INBOX' },
            data: { isHighRisk: true, riskReason: risk.reason || 'Flagged by local LLM' },
          });
          await publishGmailEmailUpdated(account, emailId);
        }
        processRulesForNewEmail(emailId, account.id, account.organizationId).catch((error) => {
          console.error('Failed to process rules for Gmail email ' + emailId, error);
        });
      }

      await redis.publish('new_email:' + account.organizationId, JSON.stringify({
        event: 'new_email',
        accountId: account.id,
        messageId: email.messageId,
        subject: parsed.subject,
        from: parsed.fromAddress,
        folder: savedFolder,
      })).catch((error) => console.error('Failed to publish new Gmail email ' + emailId, error));

      if (savedFolder === 'INBOX') {
        try {
          await sendAccountPushNotification({
            organizationId: account.organizationId,
            accountId: account.id,
            title: 'New email from ' + parsed.fromAddress,
            body: parsed.subject || 'No Subject',
            url: '/inbox',
          });
        } catch (error) {
          console.error('Failed to send Web Push:', error);
        }
      }
    }

    await searchQueue.add('index-email', { emailId });
    if (savedFolder !== 'SENT' && savedFolder !== 'DRAFTS') {
      await Promise.all(
        reconciledAttachments
          .filter((attachment) => attachment.storagePath === null)
          .map((attachment) => enqueueAttachmentDownload(attachment.id))
      );
    }
  }

  destroyAccount(accountId: string): void {
    this.pollingCutoffs.delete(accountId);
    const interval = this.pollingIntervals.get(accountId);
    if (interval) {
      clearInterval(interval);
      this.pollingIntervals.delete(accountId);
      console.log(`Stopped Gmail polling for account ${accountId}`);
    }
  }

  async shutdown(): Promise<void> {
    console.log(`Shutting down Gmail Sync Manager (${this.pollingIntervals.size} connections)`);
    for (const interval of this.pollingIntervals.values()) {
      clearInterval(interval);
    }
    this.pollingIntervals.clear();
    this.pollingCutoffs.clear();
    this.pendingFolderIndexes.clear();
  }
}

export const gmailSyncManager = new GmailSyncManager();
