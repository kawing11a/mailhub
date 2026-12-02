import { config } from 'dotenv';
config();

import { imapManager } from '@/lib/imap/connection-manager';
import { prisma } from '@/lib/db/prisma';
import { redis } from '@/lib/redis';
import { configureEmailEmbedder, initMeilisearch } from '@/lib/search/meilisearch';
import { getSystemPreferences } from '@/lib/settings/system-preferences';
import { closeSyncWorkers, ensureSyncWorkersForPartitions } from '@/lib/queue/workers/sync';
import { searchWorker } from '@/lib/queue/workers/search';
import { summaryWorker } from '@/lib/queue/workers/summary';
import { attachmentDownloadWorker } from '@/lib/queue/workers/attachment-download';
import { startAttachmentDownloadRecovery } from '@/lib/queue/attachment-download-recovery';
import { gmailSyncManager } from '@/lib/gmail/sync-manager';
import type { EmailAccount } from '@prisma/client';

const WORKER_PARTITION = process.env.WORKER_PARTITION || 'default';
const MAX_TIMEOUT_MS = 2_147_483_647;
const IMAP_STARTUP_CONCURRENCY = (() => {
  const value = Number(process.env.IMAP_STARTUP_CONCURRENCY);
  return Number.isInteger(value) && value > 0 ? value : 10;
})();

/** Open mailbox listeners promptly; historical sync is queued separately. */
async function initializeImapConnections(accounts: EmailAccount[]): Promise<void> {
  const imapAccounts = accounts.filter((account) => account.provider !== 'gmail');
  let nextAccount = 0;

  const initializeBatch = async () => {
    while (nextAccount < imapAccounts.length) {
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

  // Search settings can queue behind indexing jobs during recovery.
  void initializeEmailSearch().catch((error) => {
    console.error('Failed to initialize email search in worker:', error);
  });

  // Fetch accounts assigned to this partition.
  const accounts = await prisma.emailAccount.findMany({
    where: {
      isActive: true,
      ...(WORKER_PARTITION !== 'default' && { workerPartition: WORKER_PARTITION }),
    },
  });
  console.log(`Found ${accounts.length} accounts to monitor.`);

  if (WORKER_PARTITION === 'default') {
    ensureSyncWorkersForPartitions(accounts.map((account) => account.workerPartition));
  }

  // Start live listeners before the serial backfill jobs so new mail does not wait in that queue.
  for (const account of accounts) {
    if (account.provider === 'gmail') await gmailSyncManager.initializeAccount(account);
  }
  await initializeImapConnections(accounts);

  // After initializing connections, enqueue initial sync for each account
  const { enqueueInitialSync } = await import('@/lib/queue/client');
  for (const account of accounts) {
    await enqueueInitialSync(account);
  }

  // Send a heartbeat once mailbox listeners and sync jobs are ready.
  const heartbeat = setInterval(async () => {
    try {
      await redis.set(`worker:${WORKER_PARTITION}:heartbeat`, Date.now(), 'EX', 60);
    } catch (e) {
      console.error('Failed to send worker heartbeat:', e);
    }
  }, 30000);

  // Graceful shutdown handler.
  let shuttingDown = false;
  const shutdown = async (signal: NodeJS.Signals) => {
    if (shuttingDown) return;
    shuttingDown = true;

    console.log(`${signal} received. Shutting down worker...`);
    clearInterval(heartbeat);
    await stopAttachmentDownloadRecovery();
    await closeSyncWorkers();
    await searchWorker.close();
    await summaryWorker.close();
    await attachmentDownloadWorker.close();
    await imapManager.shutdown();
    await gmailSyncManager.shutdown();
    await prisma.$disconnect();
    process.exit(0);
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  const configuredIntervalMs = Number(process.env.ATTACHMENT_RECOVERY_INTERVAL_MS);
  // Node schedules delays above its maximum as 1 ms.
  const recoveryIntervalMs = Number.isInteger(configuredIntervalMs)
    && configuredIntervalMs > 0
    && configuredIntervalMs <= MAX_TIMEOUT_MS
    ? configuredIntervalMs
    : undefined;
  const stopAttachmentDownloadRecovery = startAttachmentDownloadRecovery(recoveryIntervalMs);

  // Workers are already imported and running from queue/workers/*.
  console.log('BullMQ workers started.');
}

bootstrap().catch(console.error);
