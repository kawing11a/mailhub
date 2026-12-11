import { config } from 'dotenv';
config();

import { imapManager } from '@/lib/imap/connection-manager';
import { prisma } from '@/lib/db/prisma';
import { redis } from '@/lib/redis';
import { configureEmailEmbedder, initMeilisearch } from '@/lib/search/meilisearch';
import { getSystemPreferences } from '@/lib/settings/system-preferences';
import { searchWorker } from '@/lib/queue/workers/search';
import { summaryWorker } from '@/lib/queue/workers/summary';
import { attachmentDownloadWorker } from '@/lib/queue/workers/attachment-download';
import { startAttachmentDownloadRecovery } from '@/lib/queue/attachment-download-recovery';
import { gmailSyncManager } from '@/lib/gmail/sync-manager';
import { MAILBOX_DISABLED_CHANNEL } from '@/lib/accounts/sync-events';
import type { EmailAccount } from '@prisma/client';

const WORKER_PARTITION = process.env.WORKER_PARTITION || 'default';
const MAX_TIMEOUT_MS = 2_147_483_647;
const IMAP_STARTUP_CONCURRENCY = (() => {
  const value = Number(process.env.IMAP_STARTUP_CONCURRENCY);
  return Number.isInteger(value) && value > 0 ? value : 3;
})();
const WORKER_STARTUP_JITTER_MS = (() => {
  const value = Number(process.env.WORKER_STARTUP_JITTER_MS);
  return Number.isInteger(value) && value >= 0 && value <= MAX_TIMEOUT_MS ? value : 5_000;
})();

const startup = new AbortController();
let heartbeat: NodeJS.Timeout | undefined;
let stopAttachmentDownloadRecovery: ReturnType<typeof startAttachmentDownloadRecovery> | undefined;
let syncWorkers: Promise<typeof import('@/lib/queue/workers/sync')> | undefined;
let mailboxSubscriber: ReturnType<typeof redis.duplicate> | undefined;

function watchForDisabledMailboxes(): void {
  mailboxSubscriber = redis.duplicate();
  mailboxSubscriber.on('error', (error) => console.error('Worker mailbox subscriber error:', error));
  mailboxSubscriber.on('message', (channel, accountId) => {
    if (startup.signal.aborted || channel !== MAILBOX_DISABLED_CHANNEL) return;
    void (async () => {
      const account = await prisma.emailAccount.findUnique({
        where: { id: accountId },
        select: { isDisabled: true },
      });
      if (!account?.isDisabled) return;
      gmailSyncManager.destroyAccount(accountId);
      await imapManager.destroyAccount(accountId);
    })().catch((error) => console.error('Could not stop the disabled mailbox:', error));
  });
  void mailboxSubscriber.subscribe(MAILBOX_DISABLED_CHANNEL).catch((error) =>
    console.error('Could not subscribe to mailbox status changes:', error)
  );
}

function waitForStartupDelay(): Promise<void> {
  const delayMs = Math.floor(Math.random() * WORKER_STARTUP_JITTER_MS);
  if (delayMs === 0) return Promise.resolve();

  return new Promise((resolve) => {
    const timer = setTimeout(finish, delayMs);
    function finish() {
      clearTimeout(timer);
      startup.signal.removeEventListener('abort', finish);
      resolve();
    }
    startup.signal.addEventListener('abort', finish, { once: true });
  });
}

/** Open mailbox listeners promptly; historical sync is queued separately. */
async function initializeImapConnections(accounts: EmailAccount[]): Promise<void> {
  const imapAccounts = accounts.filter((account) => account.provider !== 'gmail');
  let nextAccount = 0;

  const initializeBatch = async () => {
    while (!startup.signal.aborted && nextAccount < imapAccounts.length) {
      const account = imapAccounts[nextAccount++];
      try {
        await imapManager.initializeAccount(account);
      } catch (error) {
        // The initial-sync job will retry historical work and connection setup.
        // One unavailable account must not delay monitoring for the other 199.
        console.error(`Failed to initialize IMAP listener for account ${account.id}:`, error);
      }
    }
  };

  await Promise.all(
    Array.from(
      { length: Math.min(IMAP_STARTUP_CONCURRENCY, imapAccounts.length) },
      () => initializeBatch()
    )
  );
}

async function initializeEmailSearch(): Promise<void> {
  await initMeilisearch();
  const systemPreferences = await getSystemPreferences();
  await configureEmailEmbedder(systemPreferences.semanticSearchEnabled);
}

async function bootstrap() {
  console.log(`Bootstrapping Worker [Partition: ${WORKER_PARTITION}]`);

  await waitForStartupDelay();
  if (startup.signal.aborted) return;
  watchForDisabledMailboxes();

  // Search settings can queue behind indexing jobs during recovery.
  void initializeEmailSearch().catch((error) => {
    console.error('Failed to initialize email search in worker:', error);
  });

  // Fetch accounts assigned to this partition.
  const accounts = await prisma.emailAccount.findMany({
    where: {
      isActive: true,
      isDisabled: false,
      ...(WORKER_PARTITION !== 'default' && { workerPartition: WORKER_PARTITION }),
    },
  });
  if (startup.signal.aborted) return;
  console.log(`Found ${accounts.length} accounts to monitor.`);

  syncWorkers = import('@/lib/queue/workers/sync');
  const { ensureSyncWorkersForPartitions } = await syncWorkers;
  if (startup.signal.aborted) return;
  if (WORKER_PARTITION === 'default') {
    ensureSyncWorkersForPartitions(accounts.map((account) => account.workerPartition));
  }

  // Start live listeners before the serial backfill jobs so new mail does not wait in that queue.
  for (const account of accounts) {
    if (startup.signal.aborted) return;
    if (account.provider === 'gmail') await gmailSyncManager.initializeAccount(account);
  }
  await initializeImapConnections(accounts);
  if (startup.signal.aborted) return;

  // After initializing connections, enqueue initial sync for each account
  const { enqueueInitialSync } = await import('@/lib/queue/client');
  for (const account of accounts) {
    if (startup.signal.aborted) return;
    await enqueueInitialSync(account);
  }
  if (startup.signal.aborted) return;

  let heartbeatInFlight = false;
  const sendHeartbeat = async () => {
    if (heartbeatInFlight || startup.signal.aborted) return;
    heartbeatInFlight = true;
    try {
      await redis.set(`worker:${WORKER_PARTITION}:heartbeat`, Date.now(), 'EX', 60);
    } catch (e) {
      console.error('Failed to send worker heartbeat:', e);
    } finally {
      heartbeatInFlight = false;
    }
  };

  const configuredIntervalMs = Number(process.env.ATTACHMENT_RECOVERY_INTERVAL_MS);
  // Node schedules delays above its maximum as 1 ms.
  const recoveryIntervalMs = Number.isInteger(configuredIntervalMs)
    && configuredIntervalMs > 0
    && configuredIntervalMs <= MAX_TIMEOUT_MS
    ? configuredIntervalMs
    : undefined;
  stopAttachmentDownloadRecovery = startAttachmentDownloadRecovery(recoveryIntervalMs);

  // A fresh heartbeat marks completion of bootstrap, including enqueueing catch-up work.
  void sendHeartbeat();
  heartbeat = setInterval(sendHeartbeat, 30_000);
  console.log(`Worker bootstrap complete [Partition: ${WORKER_PARTITION}].`);
}

async function shutdown(reason: string, exitCode = 0): Promise<void> {
  if (startup.signal.aborted) return;
  startup.abort();
  mailboxSubscriber?.disconnect();

  console.log(`${reason}. Shutting down worker...`);
  clearInterval(heartbeat);
  const jobs = await Promise.allSettled([
    stopAttachmentDownloadRecovery?.(),
    syncWorkers?.then((workers) => workers.closeSyncWorkers()),
    searchWorker.close(),
    summaryWorker.close(),
    attachmentDownloadWorker.close(),
  ]);
  const connections = await Promise.allSettled([
    imapManager.shutdown(),
    gmailSyncManager.shutdown(),
  ]);
  try {
    await prisma.$disconnect();
  } catch (error) {
    console.error('Failed to disconnect Prisma during worker shutdown:', error);
    exitCode = 1;
  }
  for (const result of [...jobs, ...connections]) {
    if (result.status === 'rejected') {
      console.error('Worker shutdown step failed:', result.reason);
      exitCode = 1;
    }
  }
  process.exit(exitCode);
}

process.on('SIGTERM', () => void shutdown('SIGTERM received'));
process.on('SIGINT', () => void shutdown('SIGINT received'));

void bootstrap().catch((error) => {
  if (startup.signal.aborted) return;
  console.error('Worker bootstrap failed:', error);
  void shutdown('Startup failed', 1);
});
