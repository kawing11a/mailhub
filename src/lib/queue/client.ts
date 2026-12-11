import { Queue, QueueOptions } from 'bullmq';
import Redis from 'ioredis';
import { getGmailBodyQueueName, getInitialSyncJobId, getSyncQueueName } from '@/lib/queue/identifiers';

export { getInitialSyncJobId, getSyncQueueName } from '@/lib/queue/identifiers';

const redisUrl = process.env.REDIS_URL || 'redis://localhost:6379';

const defaultOptions: QueueOptions = {
  connection: new Redis(redisUrl, {
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
    lazyConnect: true,
    retryStrategy(times) {
      console.warn(`Redis connection lost. Retrying in queue client (attempt ${times})...`);
      return Math.min(times * 100, 3000);
    }
  }) as unknown as QueueOptions['connection'],
  defaultJobOptions: {
    attempts: 3,
    backoff: {
      type: 'exponential',
      delay: 2000, // 2s, 4s, 8s
    },
    removeOnComplete: 100, // Keep last 100 completed
    removeOnFail: 500,     // Keep last 500 failed
  },
};

// Queues
export const syncQueue = new Queue('imap-sync', defaultOptions);
export const searchQueue = new Queue('search-index', defaultOptions);
export const emailSendQueue = new Queue('email-send', defaultOptions);
export const workerHealthQueue = new Queue('worker-health', defaultOptions);
export const summaryQueue = new Queue('email-summary', defaultOptions);
export const attachmentDownloadQueue = new Queue('attachment-download', {
  ...defaultOptions,
  defaultJobOptions: {
    ...defaultOptions.defaultJobOptions,
    attempts: 10,
    backoff: { type: 'exponential', delay: 2000 },
    removeOnComplete: 1000,
    removeOnFail: 5000,
  },
});

export function createAttachmentRecoveryProducer(commandTimeoutMs: number) {
  const redis = new Redis(redisUrl, {
    lazyConnect: true,
    enableReadyCheck: false,
    enableOfflineQueue: false,
    autoResendUnfulfilledCommands: false,
    retryStrategy: () => null,
    connectTimeout: commandTimeoutMs,
    commandTimeout: commandTimeoutMs,
    socketTimeout: commandTimeoutMs,
  });
  const queue = new Queue(attachmentDownloadQueue.name, {
    ...attachmentDownloadQueue.opts,
    connection: redis,
    defaultJobOptions: attachmentDownloadQueue.defaultJobOptions,
    skipMetasUpdate: true,
  });
  return { queue, redis };
}

export function getAttachmentDownloadJobId(attachmentId: string): string {
  return `attachment-${attachmentId}`;
}

export async function enqueueAttachmentDownload(
  attachmentId: string,
  queue = attachmentDownloadQueue,
): Promise<void> {
  await queue.add(
    'download-attachment',
    { attachmentId },
    { jobId: getAttachmentDownloadJobId(attachmentId) }
  );
}

const partitionSyncQueues = new Map<string, Queue>();

export interface SyncAccountTarget {
  id: string;
  workerPartition: string | null;
  isDisabled?: boolean;
  syncGeneration?: number;
}

export function getSyncQueue(workerPartition: string | null | undefined): Queue {
  const partition = workerPartition || 'default';
  const existingQueue = partitionSyncQueues.get(partition);
  if (existingQueue) return existingQueue;

  const queue = new Queue(getSyncQueueName(partition), defaultOptions);
  partitionSyncQueues.set(partition, queue);
  return queue;
}

export async function enqueueInitialSync(
  account: SyncAccountTarget,
  options?: { lifo: boolean }
): Promise<void> {
  if (account.isDisabled) return;
  const jobId = getInitialSyncJobId(account.id);
  await getSyncQueue(account.workerPartition).add(
    'initial-sync',
    {
      accountId: account.id,
      folder: 'ALL',
      workerPartition: account.workerPartition || 'default',
      ...(account.syncGeneration ? { syncGeneration: account.syncGeneration } : {}),
    },
    {
      jobId: account.syncGeneration ? `${jobId}-${account.syncGeneration}` : jobId,
      ...options,
      removeOnComplete: true,
      removeOnFail: true,
    }
  );
}

export interface GmailBodyTarget {
  emailId: string;
  workerPartition: string | null;
}

export interface GmailBodyJob {
  emailId: string;
}

export type GmailBodySyncStatus = 'pending' | 'failed' | 'unavailable';
export const gmailBodyUnavailableReason = 'Gmail message no longer exists';

const interactiveGmailBodyPriority = 1;
const backgroundGmailBodyPriority = 10;
const gmailBodyQueues = new Map<string, Queue<GmailBodyJob>>();

function getGmailBodyQueue(partition: string | null): Queue<GmailBodyJob> {
  const name = getGmailBodyQueueName(partition);
  const existing = gmailBodyQueues.get(name);
  if (existing) return existing;

  const queue = new Queue<GmailBodyJob>(name, defaultOptions);
  gmailBodyQueues.set(name, queue);
  return queue;
}

function gmailBodyJobId(emailId: string): string {
  return 'gmail-body-' + emailId;
}

function addGmailBodyJob(target: GmailBodyTarget, priority: number) {
  return getGmailBodyQueue(target.workerPartition).add(
    'sync-body',
    { emailId: target.emailId },
    {
      jobId: gmailBodyJobId(target.emailId),
      priority,
      removeOnComplete: true,
    }
  );
}

export async function enqueueGmailBodySync(target: GmailBodyTarget): Promise<void> {
  await addGmailBodyJob(target, backgroundGmailBodyPriority);
}

export async function prioritizeGmailBodySync(
  target: GmailBodyTarget,
  retryFailed = false
): Promise<GmailBodySyncStatus> {
  const controller = new AbortController();
  let timeout: ReturnType<typeof setTimeout> | undefined;

  try {
    return await Promise.race([
      changeGmailBodyPriority(target, retryFailed, controller.signal),
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => {
          const error = new Error('Timed out contacting the Gmail body queue');
          controller.abort(error);
          reject(error);
        }, 3000);
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

async function changeGmailBodyPriority(
  target: GmailBodyTarget,
  retryFailed: boolean,
  signal: AbortSignal
): Promise<GmailBodySyncStatus> {
  const queue = getGmailBodyQueue(target.workerPartition);
  const id = gmailBodyJobId(target.emailId);
  const client = await queue.client;
  signal.throwIfAborted();
  if (client.status !== 'ready') throw new Error('Gmail body queue is unavailable');
  let job = await queue.getJob(id);
  signal.throwIfAborted();

  if (!job) {
    await addGmailBodyJob(target, interactiveGmailBodyPriority);
    // A concurrent discovery may have added the same job with background priority.
    job = await queue.getJob(id);
    if (!job) return 'pending';
  }

  signal.throwIfAborted();
  const state = await job.getState();
  signal.throwIfAborted();
  if (state === 'failed') {
    if (job.failedReason === gmailBodyUnavailableReason) return 'unavailable';
    if (!retryFailed) return 'failed';
  }
  if (state === 'active' || state === 'completed' || state === 'unknown') return 'pending';

  try {
    if (state === 'failed') {
      await job.retry('failed', { resetAttemptsMade: true, resetAttemptsStarted: true });
    }
    signal.throwIfAborted();
    if (job.priority !== interactiveGmailBodyPriority || state === 'failed') {
      await job.changePriority({ priority: interactiveGmailBodyPriority });
      signal.throwIfAborted();
      if (state === 'delayed') await job.promote();
    }
  } catch (error) {
    signal.throwIfAborted();
    // A worker or another browser may have already moved the job.
    const currentState = await job.getState();
    if (currentState === state) throw error;
  }

  return 'pending';
}

export async function closeQueues() {
  await Promise.all([
    syncQueue.close(),
    searchQueue.close(),
    emailSendQueue.close(),
    workerHealthQueue.close(),
    summaryQueue.close(),
    attachmentDownloadQueue.close(),
    ...Array.from(partitionSyncQueues.values(), (queue) => queue.close()),
    ...Array.from(gmailBodyQueues.values(), (queue) => queue.close()),
  ]);
}
