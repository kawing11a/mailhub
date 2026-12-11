import { ImapFlow, FetchMessageObject, type ImapFlowOptions, type MailboxLockObject, type MailboxObject } from 'imapflow';
import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db/prisma';
import { decrypt, encrypt } from '@/lib/crypto';
import {
  extractImapAttachmentReferences,
  parseEmail,
  resolveImapReceivedAt,
} from './email-parser';
import { resolveThreadId } from './threading';
import { buildReceivedAttachmentMetadata } from '@/lib/email/attachment-storage';
import { redis } from '@/lib/redis';
import { enqueueAttachmentDownload, searchQueue } from '@/lib/queue/client';
import { checkIsHighRisk } from '@/lib/ai/spam-checker';
import { processRulesForNewEmail } from '@/lib/rules/engine';
import type { EmailAccount } from '@prisma/client';
import { sendAccountPushNotification } from '@/lib/notifications/account-push';
import { resolveSafeOutboundHost } from '@/lib/network/outbound-host';
import { retryAsync } from '@/lib/retry';
import { IncompleteSyncError, type SyncResult } from '@/lib/sync-result';
import { runtimeConfig } from '@/lib/runtime-config';
import { retryImapRequest } from './rate-limit';

interface ConnectionEntry {
  client: ImapFlow;
  accountId: string;
  organizationId: string;
  isConnected: boolean;
  reconnectTimer?: NodeJS.Timeout;
  reconciliationTimer?: NodeJS.Timeout;
  reconciliationInFlight?: boolean;
  reconnectAttempts: number;
  idleLock?: MailboxLockObject;
  idleLoopPromise?: Promise<void>;
  existsHandlerAttached?: boolean;
}

const MAX_RECONNECT_DELAY_MS = 5 * 60 * 1000; // 5 minutes
const BASE_RECONNECT_DELAY_MS = 1000; // 1 second
const IMAP_RECONCILIATION_OVERLAP_MS = 24 * 60 * 60 * 1000;

/**
 * Decrypt an account's IMAP credentials, refreshing an expiring OAuth token
 * first. Shared by the pooled worker connections and the per-request ones the
 * API routes open, so both handle password *and* OAuth (Microsoft/Google) auth.
 */
export async function resolveImapCredentials(
  account: EmailAccount
): Promise<{ password: string | null; accessToken: string | null }> {
  const password = account.passwordEncrypted ? decrypt(account.passwordEncrypted) : null;
  let accessToken = account.oauthAccessToken ? decrypt(account.oauthAccessToken) : null;

  const expiringSoon =
    !!accessToken &&
    !!account.oauthTokenExpiry &&
    account.oauthTokenExpiry < new Date(Date.now() + 5 * 60000);

  if (expiringSoon && account.oauthRefreshToken) {
    const refreshToken = decrypt(account.oauthRefreshToken);
    const endpoint =
      account.oauthProvider === 'microsoft'
        ? 'https://login.microsoftonline.com/common/oauth2/v2.0/token'
        : account.oauthProvider === 'google'
          ? 'https://oauth2.googleapis.com/token'
          : null;

    const clientId =
      account.oauthProvider === 'microsoft'
        ? process.env.MICROSOFT_CLIENT_ID
        : process.env.GOOGLE_CLIENT_ID;
    const clientSecret =
      account.oauthProvider === 'microsoft'
        ? process.env.MICROSOFT_CLIENT_SECRET
        : process.env.GOOGLE_CLIENT_SECRET;

    if (endpoint) {
      try {
        console.log(`Refreshing ${account.oauthProvider} OAuth token for account ${account.id}`);
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            client_id: clientId || '',
            client_secret: clientSecret || '',
            refresh_token: refreshToken,
            grant_type: 'refresh_token',
          }),
        });

        if (res.ok) {
          const data = await res.json();
          const updateData: Prisma.EmailAccountUpdateInput = {
            oauthAccessToken: encrypt(data.access_token),
            oauthTokenExpiry: new Date(Date.now() + data.expires_in * 1000),
          };
          if (data.refresh_token) {
            updateData.oauthRefreshToken = encrypt(data.refresh_token);
          }

          await prisma.emailAccount.update({ where: { id: account.id }, data: updateData });
          accessToken = data.access_token;
          console.log(`Successfully refreshed OAuth token for account ${account.id}`);
        } else {
          console.error(
            `Failed to refresh ${account.oauthProvider} token: ${await res.text()}`
          );
        }
      } catch (error) {
        console.error(`Error refreshing OAuth token for account ${account.id}:`, error);
      }
    }
  }

  return { password, accessToken };
}

/**
 * Open a short-lived IMAP connection, run an operation, and log out.
 *
 * The pooled `imapManager` connections live in the worker process, so API routes
 * (a different process) cannot use them. This mirrors how sending mail and draft
 * sync already work: build a connection per request from stored credentials.
 *
 * Returns null if the account can't be connected, so callers can report that the
 * server wasn't updated rather than claiming success.
 */
export async function withImapConnection<T>(
  accountId: string,
  operation: (client: ImapFlow) => Promise<T>,
  options: { propagateErrors?: boolean } = {}
): Promise<T | null> {
  const account = await prisma.emailAccount.findUnique({ where: { id: accountId } });
  if (!account) return null;

  const { password, accessToken } = await resolveImapCredentials(account);

  if (!account.imapHost || (!password && !accessToken)) {
    console.warn(`Account ${accountId} has no usable IMAP credentials.`);
    return null;
  }

      const auth: NonNullable<ImapFlowOptions['auth']> = { user: account.username || account.emailAddress || '' };
  if (accessToken) {
    auth.accessToken = accessToken;
  } else if (password) {
    auth.pass = password;
  }

  let client: ImapFlow;
  try {
    const destination = await resolveSafeOutboundHost(account.imapHost);
    client = new ImapFlow({
      host: destination.address,
      port: account.imapPort || 993,
      secure: account.imapSecure ?? true,
      ...(destination.servername ? { servername: destination.servername } : {}),
      auth,
      logger: false,
    });
    client.on('error', (error: Error) => {
      console.error(`IMAP connection error for account ${accountId}:`, error);
    });
    await client.connect();
  } catch (error) {
    console.error(`Failed to open IMAP connection for account ${accountId}:`, error);
    if (options.propagateErrors) throw error;
    return null;
  }

  try {
    return await operation(client);
  } catch (error) {
    console.error(`IMAP operation failed for account ${accountId}:`, error);
    if (options.propagateErrors) throw error;
    return null;
  } finally {
    try {
      await client.logout();
    } catch {
      // Connection already torn down
    }
  }
}

/** Resolve a folder bucket to a real mailbox path on an arbitrary client. */
export async function resolveMailboxPathOn(
  client: ImapFlow,
  folder: string,
  options: { propagateErrors?: boolean } = {}
): Promise<string | null> {
  try {
    const mailboxes = await client.list();
    for (const mailbox of mailboxes) {
      if (mapSpecialUseToFolder(mailbox) === folder) return mailbox.path;
    }
  } catch (error) {
    console.error('Failed to list mailboxes:', error);
    if (options.propagateErrors) throw error;
  }
  return null;
}

/** Confirm a UID in a mailbox really is the message we think it is. */
async function uidMatches(
  client: ImapFlow,
  mailboxPath: string,
  uid: bigint | number,
  messageId: string
): Promise<boolean> {
  const expected = normalizeMessageId(messageId);
  if (!expected) return false;

  const lock = await client.getMailboxLock(mailboxPath);
  try {
    for await (const message of client.fetch(String(uid), { uid: true, envelope: true })) {
      if (normalizeMessageId(message.envelope?.messageId || '') === expected) return true;
    }
  } catch {
    // Treat a failed lookup as "not confirmed"
  } finally {
    lock.release();
  }
  return false;
}

/**
 * Find a message anywhere on the server by Message-ID.
 *
 * Stored UIDs go stale: rows trashed before delete-sync existed still point at
 * their original mailbox, and a MOVE reassigns UIDs. Rather than refuse to act
 * (or worse, act on whatever now holds that UID), locate the real message.
 */
export async function locateMessageOn(
  client: ImapFlow,
  messageId: string
): Promise<{ path: string; uid: bigint } | null> {
  const expected = normalizeMessageId(messageId);
  if (!expected) return null;

  let mailboxes;
  try {
    mailboxes = await client.list();
  } catch (error) {
    console.error('Failed to list mailboxes:', error);
    return null;
  }

  for (const mailbox of mailboxes) {
    // Only search mailboxes we actually track, to bound the work.
    if (!mapSpecialUseToFolder(mailbox)) continue;

    let lock;
    try {
      lock = await client.getMailboxLock(mailbox.path);
    } catch {
      continue; // Unselectable (e.g. a container folder)
    }

    try {
      const uids = await client.search({ header: { 'message-id': messageId } }, { uid: true });
      if (uids && uids.length > 0) {
        return { path: mailbox.path, uid: BigInt(uids[uids.length - 1]) };
      }
    } catch {
      // Server may not support this SEARCH; fall through to the next mailbox
    } finally {
      lock.release();
    }
  }

  return null;
}

/**
 * Move a message between folders on an arbitrary client.
 * See IMAPConnectionManager.moveMessage for why the new UID matters.
 *
 * If the stored UID doesn't identify the message in the expected source folder,
 * the message is located by Message-ID and moved from wherever it actually is —
 * which self-heals rows whose folder drifted from the server's.
 */
export async function moveMessageOn(
  client: ImapFlow,
  uid: bigint | number,
  fromFolder: string,
  toFolder: string,
  messageId?: string
): Promise<{ ok: boolean; newUid: bigint | null; notFound?: boolean }> {
  const targetPath = await resolveMailboxPathOn(client, toFolder);
  if (!targetPath) {
    console.warn(`Cannot move: no ${toFolder} mailbox on server.`);
    return { ok: false, newUid: null };
  }

  let sourcePath = await resolveMailboxPathOn(client, fromFolder);
  let sourceUid: bigint | number = uid;

  // Verify the UID really points at this message before trusting it.
  if (messageId) {
    const confirmed =
      !!sourcePath && (await uidMatches(client, sourcePath, uid, messageId));

    if (!confirmed) {
      const located = await locateMessageOn(client, messageId);
      if (!located) {
        console.warn(`Message ${messageId} not found on server; nothing to move.`);
        return { ok: false, newUid: null, notFound: true };
      }
      if (located.path === targetPath) {
        console.log(`Message ${messageId} is already in ${toFolder}; nothing to move.`);
        return { ok: true, newUid: located.uid };
      }
      console.log(
        `Stale UID for ${messageId}: found in ${located.path} (uid ${located.uid}) instead of ${sourcePath ?? fromFolder}.`
      );
      sourcePath = located.path;
      sourceUid = located.uid;
    }
  }

  if (!sourcePath) {
    console.warn(`Cannot move: no ${fromFolder} mailbox on server.`);
    return { ok: false, newUid: null };
  }

  const lock = await client.getMailboxLock(sourcePath);
  try {
      const result = await client.messageMove(String(sourceUid), targetPath, { uid: true });
    let newUid: bigint | null = null;
    try {
      const mapped = result && result.uidMap?.get?.(Number(sourceUid));
      if (mapped !== undefined && mapped !== null) newUid = BigInt(mapped);
    } catch {
      newUid = null;
    }
    return { ok: true, newUid };
  } finally {
    lock.release();
  }
}

/**
 * Permanently delete messages on an arbitrary client, verifying each UID's
 * Message-ID first so a stale UID can never destroy an unrelated message.
 */
export async function deleteMessagesOn(
  client: ImapFlow,
  messages: Array<{ uid: bigint | number; messageId: string }>,
  folder: string
): Promise<{ deleted: number; skipped: number; notFound: number }> {
  if (messages.length === 0) return { deleted: 0, skipped: 0, notFound: 0 };

  const mailboxPath = await resolveMailboxPathOn(client, folder);
  const expectedByUid = new Map<string, string>();
  for (const message of messages) {
    expectedByUid.set(String(message.uid), normalizeMessageId(message.messageId));
  }

  const confirmed: string[] = [];
  const unconfirmed = new Map<string, string>(expectedByUid); // messageId -> pending

  if (mailboxPath) {
    const lock = await client.getMailboxLock(mailboxPath);
    try {
      for await (const message of client.fetch([...expectedByUid.keys()].join(','), {
        uid: true,
        envelope: true,
      })) {
        const uid = String(message.uid);
        const expected = expectedByUid.get(uid);
        const actual = normalizeMessageId(message.envelope?.messageId || '');

        if (expected && actual && expected === actual) {
          confirmed.push(uid);
          unconfirmed.delete(uid);
        }
      }

      if (confirmed.length > 0) {
        await client.messageDelete(confirmed.join(','), { uid: true });
      }
    } finally {
      lock.release();
    }
  }

  // Anything whose stored UID didn't check out: the row's pointer is stale (it
  // was trashed locally before delete-sync existed, or a move reassigned it).
  // Find the real message by Message-ID instead of silently leaving it behind.
  let deleted = confirmed.length;
  let notFound = 0;

  for (const [, messageId] of unconfirmed) {
    const original = messages.find((m) => normalizeMessageId(m.messageId) === messageId);
    if (!original) continue;

    const located = await locateMessageOn(client, original.messageId);
    if (!located) {
      console.warn(`Message ${original.messageId} not found on server; already gone.`);
      notFound++;
      continue;
    }

    const lock = await client.getMailboxLock(located.path);
    try {
      console.log(`Stale UID for ${original.messageId}: deleting from ${located.path} (uid ${located.uid}).`);
      await client.messageDelete(String(located.uid), { uid: true });
      deleted++;
    } catch (error) {
      console.error(`Failed to delete ${original.messageId} from ${located.path}:`, error);
    } finally {
      lock.release();
    }
  }

  return { deleted, skipped: messages.length - deleted - notFound, notFound };
}

/** Message-IDs are compared with/without angle brackets and case-insensitively. */
function normalizeMessageId(messageId: string): string {
  return messageId.trim().replace(/^<|>$/g, '').toLowerCase();
}

/**
 * Map a server mailbox to one of our normalized folder buckets.
 * Returns null for mailboxes we don't track.
 */
export function mapSpecialUseToFolder(mailbox: Pick<MailboxObject, 'specialUse' | 'path'>): string | null {
  const use = (mailbox.specialUse || '').toLowerCase();
  const path = (mailbox.path || '').toLowerCase();

  if (use.includes('\\sent') || path.includes('sent')) return 'SENT';
  if (use.includes('\\trash') || path.includes('trash') || path.includes('deleted')) return 'TRASH';
  if (use.includes('\\drafts') || path.includes('draft')) return 'DRAFTS';
  if (use.includes('\\junk') || path.includes('junk') || path.includes('spam')) return 'SPAM';
  if (path === 'inbox') return 'INBOX';

  return null;
}

export class IMAPConnectionManager {
  private connections: Map<string, ConnectionEntry> = new Map();
  private fetchQueues: Map<string, Promise<void>> = new Map();
  private initializations: Map<string, Promise<void>> = new Map();

  private queueAccountMailboxOperation<T>(accountId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.fetchQueues.get(accountId) ?? Promise.resolve();
    const task = previous.then(operation, operation);
    const tail = task.then(
      () => undefined,
      () => undefined
    );

    this.fetchQueues.set(accountId, tail);
    void tail.finally(() => {
      if (this.fetchQueues.get(accountId) === tail) {
        this.fetchQueues.delete(accountId);
      }
    });

    return task;
  }

  /**
   * Initialize an IMAP connection for a single account.
   * Opens connection, enters IDLE on INBOX.
   */
  async initializeAccount(account: EmailAccount, reconnectAttempts: number = 0): Promise<void> {
    if (account.isDisabled) return;
    const existingEntry = this.connections.get(account.id);
    if (existingEntry?.isConnected) {
      console.log(`Account ${account.id} already connected, skipping`);
      return;
    }

    const existingInitialization = this.initializations.get(account.id);
    if (existingInitialization) return existingInitialization;

    const initialization = this.initializeDisconnectedAccount(account, reconnectAttempts);
    this.initializations.set(account.id, initialization);

    try {
      await initialization;
    } finally {
      if (this.initializations.get(account.id) === initialization) {
        this.initializations.delete(account.id);
      }
    }
  }

  private async initializeDisconnectedAccount(
    account: EmailAccount,
    reconnectAttempts: number
  ): Promise<void> {
    const staleEntry = this.connections.get(account.id);
    if (staleEntry && !staleEntry.isConnected) {
      await this.disposeConnectionEntry(account.id, staleEntry);
    }

    const password = account.passwordEncrypted
      ? decrypt(account.passwordEncrypted)
      : null;

    let accessToken = account.oauthAccessToken
      ? decrypt(account.oauthAccessToken)
      : null;

    if (account.oauthRefreshToken && (account.oauthProvider === 'microsoft' || account.provider === 'outlook')) {
      try {
        const { getValidOAuthAccessToken } = await import('@/lib/accounts/tokens');
        accessToken = await getValidOAuthAccessToken(
          account.id,
          'https://outlook.office.com/IMAP.AccessAsUser.All offline_access'
        );
      } catch (tokenErr) {
        console.error(`Failed to acquire Microsoft IMAP access token for account ${account.id}:`, tokenErr);
      }
    } else if (accessToken && account.oauthTokenExpiry) {
      const now = new Date();
      if (account.oauthTokenExpiry < new Date(now.getTime() + 5 * 60000)) {
        if (account.oauthRefreshToken) {
          const refreshToken = decrypt(account.oauthRefreshToken);
          try {
            let newAccessToken: string | null = null;
            let newExpiry: Date | null = null;
            let newRefreshToken: string | null = null;

            if (account.oauthProvider === 'google') {
              console.log(`Refreshing Google OAuth token for account ${account.id}`);
              const res = await fetch('https://oauth2.googleapis.com/token', {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: new URLSearchParams({
                  client_id: process.env.GOOGLE_CLIENT_ID || '',
                  client_secret: process.env.GOOGLE_CLIENT_SECRET || '',
                  refresh_token: refreshToken,
                  grant_type: 'refresh_token',
                }),
              });

              if (res.ok) {
                const data = await res.json();
                newAccessToken = data.access_token;
                newExpiry = new Date(Date.now() + (data.expires_in * 1000));
                if (data.refresh_token) newRefreshToken = data.refresh_token;
              } else {
                console.error(`Failed to refresh Google token: ${await res.text()}`);
              }
            }

            if (newAccessToken && newExpiry) {
              const updateData: Prisma.EmailAccountUpdateInput = {
                oauthAccessToken: encrypt(newAccessToken),
                oauthTokenExpiry: newExpiry,
              };
              if (newRefreshToken) {
                updateData.oauthRefreshToken = encrypt(newRefreshToken);
              }

              await prisma.emailAccount.update({
                where: { id: account.id },
                data: updateData
              });

              accessToken = newAccessToken;
              console.log(`Successfully refreshed OAuth token for account ${account.id}`);
            }
          } catch (error) {
            console.error(`Error refreshing OAuth token for account ${account.id}:`, error);
          }
        }
      }
    }

    if (!account.imapHost || (!password && !accessToken)) {
      console.warn(`Account ${account.id} missing IMAP credentials, skipping`);
      return;
    }

    const destination = await resolveSafeOutboundHost(account.imapHost);

    const auth: NonNullable<ImapFlowOptions['auth']> = {
      user: account.username || account.emailAddress,
    };
    if (accessToken) {
      auth.accessToken = accessToken;
    } else if (password) {
      auth.pass = password;
    }

    const client = new ImapFlow({
      host: destination.address,
      port: account.imapPort || 993,
      secure: account.imapSecure ?? true,
      ...(destination.servername ? { servername: destination.servername } : {}),
      auth,
      logger: false,
    });

    await this.registerConnection(account, client, reconnectAttempts);
  }

  private async disposeConnectionEntry(accountId: string, entry: ConnectionEntry): Promise<void> {
    if (this.connections.get(accountId) === entry) {
      this.connections.delete(accountId);
    }
    if (entry.reconnectTimer) clearTimeout(entry.reconnectTimer);
    if (entry.reconciliationTimer) clearInterval(entry.reconciliationTimer);
    this.releaseIdle(entry);

    try {
      await entry.client.logout();
    } catch {
      // Connection may already be torn down.
    }
  }

  /** Wire up event handlers, connect, and start IDLE for a pooled connection. */
  private async registerConnection(
    account: EmailAccount,
    client: ImapFlow,
    reconnectAttempts: number
  ): Promise<void> {
    const entry: ConnectionEntry = {
      client,
      accountId: account.id,
      organizationId: account.organizationId,
      isConnected: false,
      reconnectAttempts: reconnectAttempts,
    };

    this.connections.set(account.id, entry);

    // Handle connection events
    client.on('close', () => {
      console.log(`IMAP connection closed for account ${account.id}`);
      this.handleConnectionLoss(account.id, entry);
    });

    client.on('error', (err: Error) => {
      console.error(`IMAP error for account ${account.id}:`, err.message);
      this.handleConnectionLoss(account.id, entry);
    });

    try {
      await client.connect();
      entry.isConnected = true;
      entry.reconnectAttempts = 0;
      console.log(`Connected to IMAP for account ${account.id} (${account.emailAddress})`);

      // Start IDLE on INBOX
      await this.startIDLE(account.id);
      // IDLE is immediate but can miss events after a provider/network hiccup.
      // Start the low-frequency fallback even while the historical sync is
      // pending, so an incomplete backfill cannot leave the account stale.
      this.startReconciliation(account.id, entry);
    } catch (error: unknown) {
      console.error(`Failed to connect account ${account.id}:`, error);
      entry.isConnected = false;

      const errorMessage = (error instanceof Error ? error.message : String(error)).toLowerCase();
      const isAuthError = errorMessage.includes('auth') ||
                          errorMessage.includes('login') ||
                          errorMessage.includes('credential');

      if (isAuthError) {
        try {
          await prisma.emailAccount.update({
            where: { id: account.id },
            data: { isActive: false, authError: errorMessage }
          });
          console.log(`Disabled account ${account.id} due to auth error.`);
        } catch (dbError) {
          console.error(`Failed to update authError for account ${account.id}`, dbError);
        }
        return; // Do not schedule reconnect
      }

      this.scheduleReconnect(account.id, entry);
    }
  }

  /**
   * Enter IDLE mode on INBOX, listening for new emails.
   */
  public async startIDLE(accountId: string): Promise<void> {
    const entry = this.connections.get(accountId);
    if (!entry || !entry.isConnected) return;
    if (entry.idleLock) return; // Already in IDLE

    // A previous IDLE command may still be unwinding after another IMAP
    // command interrupted it. Wait for that command before acquiring a new
    // mailbox lock, otherwise the next IDLE can race the previous DONE.
    if (entry.idleLoopPromise) {
      await entry.idleLoopPromise;
      if (this.connections.get(accountId) !== entry || !entry.isConnected) return;
      if (entry.idleLock) return;
    }

    const { client } = entry;

    try {
      const lock = await client.getMailboxLock('INBOX');
      entry.idleLock = lock;

      try {
        // Listen for new mail via EXISTS event.
        // Attach once per connection — startIDLE is re-entered after every sync and
        // every server-side mutation, and re-registering would fetch each new
        // message once per listener.
        if (!entry.existsHandlerAttached) {
          entry.existsHandlerAttached = true;
          client.on('exists', async (data: { path: string; count: number; prevCount: number }) => {
            if (data.path === 'INBOX' && data.count > data.prevCount) {
              console.log(
                `New email(s) in INBOX for account ${accountId}: ${data.count - data.prevCount} new`
              );
              try {
                await this.fetchNewEmails(accountId, data.prevCount + 1, data.count);
              } catch (error) {
                console.error(`Failed to sync new IMAP emails for account ${accountId}:`, error);
              }
            }
          });
        }

        // Holding a mailbox lock alone does not issue the IMAP IDLE command.
        // Keep a real IDLE command running so providers push EXISTS events
        // immediately instead of waiting for reconciliation.
        if (typeof (client as ImapFlow & { idle?: () => Promise<boolean> }).idle === 'function') {
          entry.idleLoopPromise = this.runIdleLoop(accountId, entry).finally(() => {
            if (this.connections.get(accountId) === entry) {
              entry.idleLoopPromise = undefined;
            }
          });
        }

        console.log(`Entered IDLE for account ${accountId}`);
      } catch (idleError) {
        lock.release();
        entry.idleLock = undefined;
        throw idleError;
      }
    } catch (error) {
      console.error(`Failed to start IDLE for account ${accountId}:`, error);
    }
  }

  /**
   * Fetch and persist new emails by sequence numbers.
   */
  private async fetchNewEmails(
    accountId: string,
    startSeqOrUid: number | number[],
    endSeq?: number,
    folder: string = 'INBOX',
    skipNotifications: boolean = false
  ): Promise<SyncResult> {
    return this.queueAccountMailboxOperation(accountId, () =>
      this.fetchNewEmailsForAccount(
        accountId,
        startSeqOrUid,
        endSeq,
        folder,
        skipNotifications
      )
    );
  }

  /** Mark the current connection unavailable and schedule one reconnect attempt. */
  private handleConnectionLoss(accountId: string, entry: ConnectionEntry): void {
    if (this.connections.get(accountId) !== entry) {
      return;
    }

    entry.isConnected = false;
    this.releaseIdle(entry);
    this.scheduleReconnect(accountId, entry);
  }

  /** Start the periodic INBOX and Spam/Junk reconciliation loop for an account. */
  private startReconciliation(accountId: string, entry: ConnectionEntry): void {
    if (entry.reconciliationTimer) return;

    const intervalMs = runtimeConfig.imapReconcileIntervalMs || 5 * 60 * 1000;
    entry.reconciliationTimer = setInterval(() => {
      void this.reconcileRecentMailboxes(accountId).catch((error) => {
        console.error(`Failed to reconcile IMAP mailboxes for account ${accountId}:`, error);
      });
    }, intervalMs);
  }

  /** Enable reconciliation after the worker has completed the initial sync. */
  public enableReconciliation(accountId: string): void {
    const entry = this.connections.get(accountId);
    if (!entry || !entry.isConnected) return;

    this.startReconciliation(accountId, entry);
  }

  /**
   * Reconcile recent INBOX and Spam/Junk messages without opening another IMAP connection.
   * The account mailbox queue keeps this separate from IDLE event fetches and
   * historical sync, while the in-flight marker prevents interval overlap.
   */
  private async reconcileRecentMailboxes(accountId: string): Promise<void> {
    const entry = this.connections.get(accountId);
    if (!entry || !entry.isConnected || entry.reconciliationInFlight) return;

    entry.reconciliationInFlight = true;
    try {
      await this.queueAccountMailboxOperation(accountId, () =>
        this.reconcileMailboxesForAccount(accountId, entry)
      );
    } finally {
      if (this.connections.get(accountId) === entry) {
        entry.reconciliationInFlight = false;
      }
    }
  }

  private async runIdleLoop(accountId: string, entry: ConnectionEntry): Promise<void> {
    while (
      this.connections.get(accountId) === entry &&
      entry.isConnected &&
      entry.idleLock
    ) {
      try {
        await entry.client.idle();
      } catch (error) {
        if (this.connections.get(accountId) === entry && entry.isConnected) {
          console.error(`IMAP IDLE failed for account ${accountId}:`, error);
        }
        break;
      }
    }
  }

  private async reconcileMailboxesForAccount(
    accountId: string,
    expectedEntry: ConnectionEntry
  ): Promise<void> {
    const entry = this.connections.get(accountId);
    if (entry !== expectedEntry || !entry.isConnected) return;

    this.releaseIdle(entry);

    try {
      const account = await prisma.emailAccount.findUnique({
        where: { id: accountId },
        select: { lastSyncedAt: true, isDisabled: true, isActive: true },
      });
      if (!account || account.isDisabled || account.isActive === false) {
        await this.disposeConnectionEntry(accountId, entry);
        return;
      }

      const cutoff = new Date();
      const since = account.lastSyncedAt
        ? new Date(account.lastSyncedAt.getTime() - IMAP_RECONCILIATION_OVERLAP_MS)
        : new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
      const mailboxes = await retryImapRequest(accountId, () => entry.client.list());

      for (const mailbox of mailboxes) {
        const folder = mapSpecialUseToFolder(mailbox);
        if (folder !== 'INBOX' && folder !== 'SPAM') continue;

        try {
          const lock = await entry.client.getMailboxLock(mailbox.path);
          try {
            const uids = await retryImapRequest(accountId, () =>
              entry.client.search({ since }, { uid: true })
            );
            if (Array.isArray(uids) && uids.length > 0) {
              await this.fetchNewEmailsForAccount(accountId, uids, undefined, folder, true);
            }
          } finally {
            lock.release();
          }
        } catch (error) {
          console.error(`Failed to reconcile IMAP ${folder} mailbox ${mailbox.path} for account ${accountId}:`, error);
        }
      }

      await prisma.emailAccount.update({
        where: { id: accountId },
        data: { lastSyncedAt: cutoff },
      });
    } finally {
      if (this.connections.get(accountId) === entry) {
        await this.startIDLE(accountId);
      }
    }
  }

  private async fetchNewEmailsForAccount(
    accountId: string,
    startSeqOrUid: number | number[],
    endSeq?: number,
    folder: string = 'INBOX',
    skipNotifications: boolean = false
  ): Promise<SyncResult> {
    const entry = this.connections.get(accountId);
    if (!entry || !entry.isConnected) {
      throw new Error(`Cannot fetch emails: account ${accountId} is not connected.`);
    }

    const { organizationId } = entry;
    const syncResult: SyncResult = { processed: 0, failed: 0 };

    try {
      const account = await prisma.emailAccount.findUnique({
        where: { id: accountId },
        select: { isDisabled: true, isActive: true },
      });
      if (!account || account.isDisabled || account.isActive === false) return syncResult;

      const range = typeof startSeqOrUid === 'number' && endSeq !== undefined
        ? `${startSeqOrUid}:${endSeq}`
        : (startSeqOrUid as number[]).join(',');

      const fetchByUid = Array.isArray(startSeqOrUid);

      // First fetch only identifiers and envelopes. Full RFC822 source is much
      // more expensive, so do not download it for messages already persisted.
      const discoveredMessages = await this.fetchImapMessagesWithRetry(
        accountId,
        range,
        { uid: true, envelope: true, internalDate: true },
        { uid: fetchByUid }
      );
      if (discoveredMessages.length === 0) return syncResult;

      const messageIds = discoveredMessages
        .map((message) => normalizeMessageId(message.envelope?.messageId || ''))
        .filter((messageId): messageId is string => Boolean(messageId));
      const lookupClauses = [
        {
          folder,
          uid: { in: discoveredMessages.map((message) => BigInt(message.uid)) },
        },
        ...(messageIds.length > 0 ? [{ messageId: { in: messageIds } }] : []),
      ];
      const existingEmails = await prisma.email.findMany({
        where: { accountId, OR: lookupClauses },
        select: { uid: true, messageId: true, folder: true },
      });
      const existingUids = new Set(
        existingEmails
          .filter((email) => email.folder === folder)
          .map((email) => (email.uid === null ? null : String(email.uid)))
          .filter((uid): uid is string => uid !== null)
      );
      const existingMessageIds = new Set(
        existingEmails
          .filter((email) => email.folder === folder)
          .map((email) => normalizeMessageId(email.messageId || ''))
          .filter(Boolean)
      );
      const missingMessages = discoveredMessages.filter((message) => {
        const messageId = normalizeMessageId(message.envelope?.messageId || '');
        return !existingUids.has(String(message.uid)) && !existingMessageIds.has(messageId);
      });

      syncResult.processed = discoveredMessages.length - missingMessages.length;
      if (missingMessages.length === 0) return syncResult;

      const missingUids = missingMessages.map((message) => message.uid);
      const messages = await this.fetchImapMessagesWithRetry(
        accountId,
        missingUids.length > 0 ? missingUids.join(',') : range,
        {
          source: true,
          uid: true,
          bodyStructure: true,
          internalDate: true,
        },
        { uid: missingUids.length > 0 || fetchByUid }
      );

      let nextMessageIndex = 0;
      const worker = async () => {
        while (nextMessageIndex < messages.length) {
          const message = messages[nextMessageIndex];
          nextMessageIndex += 1;
          try {
            if (await this.persistEmail(accountId, organizationId, message, folder, skipNotifications)) {
              syncResult.processed += 1;
            } else {
              syncResult.failed += 1;
            }
          } catch {
            syncResult.failed += 1;
          }
        }
      };

      await Promise.all(
        Array.from({ length: runtimeConfig.emailPersistConcurrency }, () => worker())
      );

      if (syncResult.failed > 0) {
        throw new IncompleteSyncError(accountId, syncResult);
      }

      return syncResult;
    } catch (error) {
      console.error(`Failed to fetch new emails for account ${accountId}:`, error);
      throw error;
    }
  }

  private async fetchImapMessagesWithRetry(
    accountId: string,
    range: string,
    query: Parameters<ImapFlow['fetch']>[1],
    options: Parameters<ImapFlow['fetch']>[2]
  ): Promise<FetchMessageObject[]> {
    return retryImapRequest(accountId, async () => {
      const messages: FetchMessageObject[] = [];
      for await (const message of this.connections.get(accountId)!.client.fetch(range, query, options)) {
        messages.push(message);
      }
      return messages;
    });
  }

  /**
   * Parse and persist a single email to the database.
   */
  private async persistEmail(
    accountId: string,
    organizationId: string,
    message: FetchMessageObject,
    folder: string = 'INBOX',
    skipNotifications: boolean = false
  ): Promise<boolean> {
    try {
      const rawSource = message.source;
      if (!rawSource) return false;
      const parsed = await parseEmail(rawSource);
      const receivedAt = resolveImapReceivedAt(message.internalDate, parsed.receivedAt);

      // Resolve thread ID (cross-account)
      const threadId = await resolveThreadId(
        parsed.messageId,
        parsed.inReplyTo,
        parsed.referencesHeader,
        organizationId
      );

      const finalFolder = folder;
      let isHighRisk = false;
      let riskReason: string | null = null;

      // Only check spam for INBOX and non-historical syncs
      if (!skipNotifications && folder === 'INBOX') {
        const aiCheck = await checkIsHighRisk(parsed.subject || '', parsed.snippet || '', parsed.fromAddress || '', organizationId);
        if (aiCheck.isHighRisk) {
          isHighRisk = true;
          riskReason = aiCheck.reason || 'Flagged by local LLM';
        }
      }

      // Read attachment metadata before the transaction so filesystem work does
      // not consume Prisma's interactive transaction timeout.
      const existingEmail = await prisma.email.findUnique({
        where: {
          accountId_messageId: {
            accountId,
            messageId: parsed.messageId,
          },
        },
        select: {
          attachments: {
            orderBy: [{ ordinal: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
            select: {
              id: true,
              filename: true,
              contentType: true,
              sizeBytes: true,
              storagePath: true,
              cid: true,
              ordinal: true,
              imapPart: true,
              gmailAttachmentId: true,
              createdAt: true,
            },
          },
        },
      });

      const existingAttachments = existingEmail?.attachments ?? [];
      const reconciledAttachments = buildReceivedAttachmentMetadata(
        parsed.attachments,
        existingAttachments,
        extractImapAttachmentReferences(message.bodyStructure),
        { preserveStoragePath: folder === 'SENT' || folder === 'DRAFTS' }
      );

      // Persist email envelope, body, and attachment metadata in a short transaction.
      const email = await retryAsync(() => prisma.$transaction(async (tx) => {
        const email = await tx.email.upsert({
          where: {
            accountId_messageId: {
              accountId,
              messageId: parsed.messageId,
            },
          },
          create: {
            accountId,
            messageId: parsed.messageId,
            providerMessageId: null,
            uid: message.uid ? BigInt(message.uid) : null,
            threadId,
            folder: finalFolder,
            isHighRisk,
            riskReason,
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
            receivedAt,
            sentAt: parsed.sentAt,
            rawHeaders: parsed.rawHeaders,
          },
          update: {
            providerMessageId: null,
            uid: message.uid ? BigInt(message.uid) : null,
            threadId,
            folder: finalFolder,
            isHighRisk,
            riskReason,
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
            receivedAt,
            sentAt: parsed.sentAt,
            rawHeaders: parsed.rawHeaders,
          },
        });

        // Store body separately
        await tx.emailBody.upsert({
          where: { emailId: email.id },
          create: {
            emailId: email.id,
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
                emailId: email.id,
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
            emailId: email.id,
            id: {
              notIn: reconciledAttachments.map((attachment) => attachment.id),
            },
          },
        });

        return email;
      }, { maxWait: 10_000, timeout: 30_000 }));
      const persistedAt = new Date();

      if (folder !== 'SENT' && folder !== 'DRAFTS') {
        await Promise.all(
          reconciledAttachments
            .filter((attachment) => attachment.storagePath === null)
            .map((attachment) => enqueueAttachmentDownload(attachment.id))
        );
      }

      // Add to search indexing queue
      await searchQueue.add('index-email', { emailId: email.id });

      // Run automated email rules (skip on historical syncs)
      if (!skipNotifications && folder === 'INBOX') {
        processRulesForNewEmail(email.id, accountId, organizationId).catch((ruleErr) => {
          console.error(`[IMAP] Failed to process email rules for email ${email.id}:`, ruleErr);
        });
      }

      // Publish new email event via Redis for SSE only if not skipping
      if (!skipNotifications) {
        await redis.publish(
          `new_email:${organizationId}`,
          JSON.stringify({
            event: 'new_email',
            accountId,
            messageId: parsed.messageId,
            subject: parsed.subject,
            from: parsed.fromAddress,
            folder: 'INBOX',
          })
        );
      }

      if (!skipNotifications) {
        try {
          await sendAccountPushNotification({
            organizationId,
            accountId,
            title: `New email from ${parsed.fromAddress}`,
            body: parsed.subject || 'No Subject',
            url: '/inbox',
          });
        } catch (err) {
          console.error('Failed to send Web Push:', err);
        }
      }

      console.log(
        `[IMAP] Persisted email: ${parsed.subject} (${parsed.messageId}) ` +
        `serverReceivedAt=${receivedAt.toISOString()} ` +
        `persistedAt=${persistedAt.toISOString()} ` +
        `latencyMs=${Math.max(0, persistedAt.getTime() - receivedAt.getTime())}`
      );
      return true;
    } catch (error) {
      console.error(`Failed to persist email for account ${accountId}:`, error);
      return false;
    }
  }

  /** Drop the IDLE lock so another mailbox can be locked. */
  private releaseIdle(entry: ConnectionEntry): void {
    if (entry.idleLock) {
      try {
        entry.idleLock.release();
      } catch {
        // Already released
      }
      entry.idleLock = undefined;
    }
  }

  /**
   * Run a mailbox mutation on this account's pooled connection, handling the
   * IDLE dance. Shares its implementation with the per-request helpers above, so
   * worker-side and API-side mutations can't drift apart.
   *
   * Only usable in the process that owns the connection (the worker). API routes
   * should call withImapConnection instead.
   */
  private async onPooledClient<T>(
    accountId: string,
    operation: (client: ImapFlow) => Promise<T>
  ): Promise<T | null> {
    const entry = this.connections.get(accountId);
    if (!entry || !entry.isConnected) {
      console.warn(`Cannot mutate mailbox: account ${accountId} not connected.`);
      return null;
    }

    this.releaseIdle(entry);

    try {
      return await operation(entry.client);
    } catch (error) {
      console.error(`Mailbox operation failed for account ${accountId}:`, error);
      return null;
    } finally {
      await this.startIDLE(accountId);
    }
  }

  /** Move a message between folders. See moveMessageOn for UID semantics. */
  async moveMessage(
    accountId: string,
    uid: bigint | number,
    fromFolder: string,
    toFolder: string
  ): Promise<{ ok: boolean; newUid: bigint | null }> {
    const result = await this.onPooledClient(accountId, (client) =>
      moveMessageOn(client, uid, fromFolder, toFolder)
    );
    return result ?? { ok: false, newUid: null };
  }

  /** Permanently delete messages, verifying each UID's Message-ID first. */
  async deleteMessages(
    accountId: string,
    messages: Array<{ uid: bigint | number; messageId: string }>,
    folder: string
  ): Promise<{ ok: boolean; deleted: number; skipped: number }> {
    if (messages.length === 0) return { ok: true, deleted: 0, skipped: 0 };

    const result = await this.onPooledClient(accountId, (client) =>
      deleteMessagesOn(client, messages, folder)
    );

    if (result === null) {
      return { ok: false, deleted: 0, skipped: messages.length };
    }
    return { ok: true, ...result };
  }

  /** Permanently delete a single message from a folder. */
  async deleteMessage(
    accountId: string,
    uid: bigint | number,
    messageId: string,
    folder: string
  ): Promise<boolean> {
    const { ok, deleted } = await this.deleteMessages(
      accountId,
      [{ uid, messageId }],
      folder
    );
    return ok && deleted === 1;
  }

  /**
   * Fetch historical emails across standard mailboxes.
   */
  async syncHistoricalEmails(accountId: string): Promise<SyncResult> {
    // The historical job itself is deliberately not one giant account-queue
    // item. It yields between mailbox batches so an EXISTS/IDLE fetch can run
    // promptly for an account whose backfill is still in progress.
    return this.syncHistoricalEmailsForAccount(accountId);
  }

  private async syncHistoricalEmailsForAccount(accountId: string): Promise<SyncResult> {
    const entry = this.connections.get(accountId);
    if (!entry || !entry.isConnected) {
      console.warn(`Cannot sync history: Account ${accountId} not connected.`);
      throw new Error(`Cannot sync history: account ${accountId} is not connected.`);
    }

    const { client } = entry;
    const syncResult: SyncResult = { processed: 0, failed: 0 };

    // Release IDLE lock so we can lock other mailboxes during sync
    if (entry.idleLock) {
      try { entry.idleLock.release(); } catch {}
      entry.idleLock = undefined;
    }

    try {
      const mailboxes = await this.queueAccountMailboxOperation(accountId, () =>
        retryImapRequest(accountId, () => client.list())
      );

      for (const mailbox of mailboxes) {
        const mappedFolder = mapSpecialUseToFolder(mailbox);
        if (!mappedFolder) continue;

        console.log(`Syncing ${mailbox.path} -> ${mappedFolder} for account ${accountId}`);
        try {
          const ninetyDaysAgo = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
          const uids = await this.queueAccountMailboxOperation(accountId, () =>
            this.searchHistoricalMailbox(accountId, entry, mailbox.path, ninetyDaysAgo)
          );

          if (uids && uids.length > 0) {
            // Small batches bound the time an incremental EXISTS fetch waits
            // behind historical persistence for this account.
            const CHUNK_SIZE = 10;
            for (let i = 0; i < uids.length; i += CHUNK_SIZE) {
              const chunk = uids.slice(i, i + CHUNK_SIZE);
              console.log(`Fetching UIDs chunk ${i} to ${i + chunk.length} from ${mailbox.path} (Total recent: ${uids.length})`);
              try {
                const chunkResult = await this.queueAccountMailboxOperation(accountId, () =>
                  this.fetchHistoricalChunk(accountId, entry, mailbox.path, chunk, mappedFolder)
                );
                syncResult.processed += chunkResult.processed;
                syncResult.failed += chunkResult.failed;
              } catch (error) {
                console.error(
                  `Failed to sync chunk ${i} from ${mailbox.path} for account ${accountId}:`,
                  error
                );
                if (error instanceof IncompleteSyncError) {
                  syncResult.processed += error.result.processed;
                  syncResult.failed += error.result.failed;
                } else {
                  syncResult.failed += 1;
                }
              }
            }
          }
        } catch (err) {
          console.error(`Failed to sync mailbox ${mailbox.path} for account ${accountId}:`, err);
          syncResult.failed += 1;
        }
      }
    } catch (error) {
      console.error(`Failed to list mailboxes for account ${accountId}:`, error);
      syncResult.failed += 1;
    } finally {
      // Always resume IDLE on INBOX after syncing is done
      await this.startIDLE(accountId);
    }

    if (syncResult.failed > 0) {
      throw new IncompleteSyncError(accountId, syncResult);
    }

    return syncResult;
  }

  private async searchHistoricalMailbox(
    accountId: string,
    expectedEntry: ConnectionEntry,
    mailboxPath: string,
    since: Date
  ): Promise<number[]> {
    const entry = this.connections.get(accountId);
    if (entry !== expectedEntry || !entry.isConnected) return [];

    this.releaseIdle(entry);
    const lock = await entry.client.getMailboxLock(mailboxPath);
    try {
      const result = await retryImapRequest(accountId, () =>
        entry.client.search({ since }, { uid: true })
      );
      return result === false ? [] : result;
    } finally {
      lock.release();
      await this.startIDLE(accountId);
    }
  }

  private async fetchHistoricalChunk(
    accountId: string,
    expectedEntry: ConnectionEntry,
    mailboxPath: string,
    uids: number[],
    folder: string
  ): Promise<SyncResult> {
    const entry = this.connections.get(accountId);
    if (entry !== expectedEntry || !entry.isConnected) {
      throw new Error(`IMAP connection changed during historical sync for account ${accountId}`);
    }

    this.releaseIdle(entry);
    const lock = await entry.client.getMailboxLock(mailboxPath);
    try {
      return await this.fetchNewEmailsForAccount(accountId, uids, undefined, folder, true);
    } finally {
      lock.release();
      await this.startIDLE(accountId);
    }
  }

  /** Spread retries after a provider or network outage. */
  private scheduleReconnect(accountId: string, entry: ConnectionEntry): void {
    if (this.connections.get(accountId) !== entry || entry.reconnectTimer) return;

    const backoff = Math.min(
      BASE_RECONNECT_DELAY_MS * Math.pow(2, entry.reconnectAttempts),
      MAX_RECONNECT_DELAY_MS / 2
    );
    const delay = backoff + Math.floor(Math.random() * backoff);

    console.log(`Scheduling reconnect for account ${accountId} in ${delay}ms`);

    entry.reconnectTimer = setTimeout(async () => {
      entry.reconnectTimer = undefined;
      if (this.connections.get(accountId) !== entry) return;

      const currentAttempts = entry.reconnectAttempts + 1;
      try {
        const account = await prisma.emailAccount.findUnique({
          where: { id: accountId },
        });
        if (account?.isActive && !account.isDisabled) {
          this.connections.delete(accountId);
          await this.initializeAccount(account, currentAttempts);
          if (entry.reconciliationTimer) clearInterval(entry.reconciliationTimer);
        } else {
          if (entry.reconciliationTimer) clearInterval(entry.reconciliationTimer);
          this.connections.delete(accountId);
        }
      } catch (error) {
        console.error(`Reconnect failed for account ${accountId}:`, error);
        const currentEntry = this.connections.get(accountId);
        if (currentEntry && currentEntry !== entry) return;
        if (!currentEntry) this.connections.set(accountId, entry);
        entry.reconnectAttempts = currentAttempts;
        this.scheduleReconnect(accountId, entry);
      }
    }, delay);
  }

  /**
   * Disconnect a single account.
   */
  async destroyAccount(accountId: string): Promise<void> {
    const entry = this.connections.get(accountId);
    if (!entry) return;

    await this.disposeConnectionEntry(accountId, entry);

    console.log(`Destroyed IMAP connection for account ${accountId}`);
  }

  /**
   * Graceful shutdown — close all connections.
   */
  async shutdown(): Promise<void> {
    console.log(`Shutting down IMAP Connection Manager (${this.connections.size} connections)`);
    const promises = Array.from(this.connections.keys()).map((id) =>
      this.destroyAccount(id)
    );
    await Promise.allSettled(promises);
  }

  /**
   * Get connection status for all accounts.
   */
  getStatus(): Array<{ accountId: string; isConnected: boolean }> {
    return Array.from(this.connections.entries()).map(([id, entry]) => ({
      accountId: id,
      isConnected: entry.isConnected,
    }));
  }
}

// Singleton instance
export const imapManager = new IMAPConnectionManager();
