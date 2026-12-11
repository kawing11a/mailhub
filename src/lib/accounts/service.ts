import { prisma } from '@/lib/db/prisma';
import { encrypt, decrypt } from '@/lib/crypto';
import type { CreateAccountInput, UpdateAccountInput } from '@/lib/validation';
import type { EmailAccount, Prisma } from '@prisma/client';
import { mailboxAccountWhere, type AccountAuth } from '@/lib/accounts/access';
import { resolveSafeOutboundHost } from '@/lib/network/outbound-host';

// Color palette for auto-assigning account colors
const ACCOUNT_COLORS = [
  '#10B981', '#3B82F6', '#8B5CF6', '#EC4899', '#F59E0B',
  '#EF4444', '#06B6D4', '#84CC16', '#F97316', '#6366F1',
];

function getInitials(label: string): string {
  return label
    .split(/[\s-]+/)
    .map((w) => w[0])
    .join('')
    .toUpperCase()
    .slice(0, 3);
}

export type OwnedAccountCreateData = {
  label: string;
  emailAddress: string;
  provider: CreateAccountInput['provider'];
  color: string;
  avatarInitials: string;
  imapHost?: string;
  imapPort?: number;
  imapSecure?: boolean;
  smtpHost?: string;
  smtpPort?: number;
  smtpSecure?: boolean;
  username?: string;
  passwordEncrypted: string | null;
  workerPartition: string;
  oauthProvider?: string | null;
  oauthAccessToken?: string | null;
  oauthRefreshToken?: string | null;
  oauthTokenExpiry?: Date | null;
};

export async function createOwnedAccount(
  organizationId: string,
  ownerUserId: string,
  data: OwnedAccountCreateData
): Promise<EmailAccount> {
  return prisma.$transaction(async (tx) => {
    const account = await tx.emailAccount.create({
      data: {
        organizationId,
        ownerUserId,
        label: data.label,
        emailAddress: data.emailAddress,
        provider: data.provider,
        color: data.color,
        avatarInitials: data.avatarInitials,
        imapHost: data.imapHost,
        imapPort: data.imapPort,
        imapSecure: data.imapSecure,
        smtpHost: data.smtpHost,
        smtpPort: data.smtpPort,
        smtpSecure: data.smtpSecure,
        username: data.username,
        passwordEncrypted: data.passwordEncrypted,
        workerPartition: data.workerPartition,
        oauthProvider: data.oauthProvider ?? null,
        oauthAccessToken: data.oauthAccessToken ?? null,
        oauthRefreshToken: data.oauthRefreshToken ?? null,
        oauthTokenExpiry: data.oauthTokenExpiry ?? null,
      },
    });

    await tx.memberEmailAccountAccess.create({
      data: {
        organizationId,
        userId: ownerUserId,
        accountId: account.id,
      },
    });

    return account;
  });
}

export async function createAccount(
  organizationId: string,
  ownerUserId: string,
  input: CreateAccountInput
): Promise<EmailAccount> {
  await Promise.all(
    [input.imapHost, input.smtpHost]
      .filter((host): host is string => !!host)
      .map((host) => resolveSafeOutboundHost(host))
  );

  // Auto-assign color if not provided
  const accountCount = await prisma.emailAccount.count({
    where: { organizationId },
  });
  const color = input.color || ACCOUNT_COLORS[accountCount % ACCOUNT_COLORS.length];
  const avatarInitials = input.avatarInitials || getInitials(input.label);
  
  // Distribute accounts between worker-1 and worker-2
  const workerPartition = accountCount % 2 === 0 ? 'worker-1' : 'worker-2';

  return createOwnedAccount(organizationId, ownerUserId, {
    label: input.label,
    emailAddress: input.emailAddress,
    provider: input.provider,
    color,
    avatarInitials,
    imapHost: input.imapHost,
    imapPort: input.imapPort,
    imapSecure: input.imapSecure,
    smtpHost: input.smtpHost,
    smtpPort: input.smtpPort,
    smtpSecure: input.smtpSecure,
    username: input.username,
    passwordEncrypted: input.password ? encrypt(input.password) : null,
    workerPartition,
  });
}

export async function getDecryptedAccount(accountId: string): Promise<
  EmailAccount & { decryptedPassword: string | null; decryptedRefreshToken: string | null }
> {
  const account = await prisma.emailAccount.findUnique({
    where: { id: accountId },
  });
  if (!account) throw new Error('Account not found');

  return {
    ...account,
    decryptedPassword: account.passwordEncrypted
      ? decrypt(account.passwordEncrypted)
      : null,
    decryptedRefreshToken: account.oauthRefreshToken
      ? decrypt(account.oauthRefreshToken)
      : null,
  };
}

export function sanitizeAccount(account: EmailAccount) {
  // Strip sensitive fields before returning to client
  const {
    ownerUserId,
    syncGeneration,
    passwordEncrypted,
    oauthAccessToken,
    oauthRefreshToken,
    ...safe
  } = account;
  return safe;
}

export async function updateAccount(
  accountId: string,
  organizationId: string,
  input: UpdateAccountInput
): Promise<EmailAccount> {
  await Promise.all(
    [input.imapHost, input.smtpHost]
      .filter((host): host is string => !!host)
      .map((host) => resolveSafeOutboundHost(host))
  );

  const { password, ...accountUpdates } = input;
  const data: Prisma.EmailAccountUpdateInput = { ...accountUpdates };
  if (password) {
    data.passwordEncrypted = encrypt(password);
  }
  
  // If we are updating connection settings, re-activate the account to trigger a sync
  if (input.imapHost || input.smtpHost || input.password || input.username) {
    data.isActive = true;
    data.authError = null;
  }

  const account = await prisma.emailAccount.update({
    where: { id: accountId, organizationId },
    data,
  });

  // If connection settings changed, queue a sync
  if (data.isActive && !account.isDisabled) {
    const { enqueueInitialSync } = await import('@/lib/queue/client');
    await enqueueInitialSync(account);
  }

  return account;
}

export async function deleteAccount(
  accountId: string,
  organizationId: string
): Promise<void> {
  await prisma.emailAccount.delete({
    where: { id: accountId, organizationId },
  });
}

export async function getAccountStats(accountId: string, auth: AccountAuth) {
  const accountWhere = mailboxAccountWhere(
    auth,
    accountId === 'all' ? undefined : accountId
  );
  const where = { account: accountWhere };

  const [unreadCount, spamUnreadCount, totalCount, lastSynced] = await Promise.all([
    prisma.email.count({
      where: { ...where, folder: 'INBOX', isRead: false },
    }),
    prisma.email.count({
      where: { ...where, folder: { in: ['SPAM', 'JUNK'] }, isRead: false },
    }),
    prisma.email.count({ where }),
    prisma.emailAccount.findFirst({
      where: accountWhere,
      ...(accountId === 'all' ? { orderBy: { lastSyncedAt: 'desc' as const } } : {}),
      select: { lastSyncedAt: true },
    }),
  ]);

  return {
    unreadCount,
    spamUnreadCount,
    totalCount,
    lastSyncedAt: lastSynced?.lastSyncedAt,
  };
}
