import { NextRequest } from 'next/server';
import { prisma } from '@/lib/db/prisma';
import { authenticate, apiResponse, apiError } from '@/lib/auth/middleware';
import { accountAccessWhere, mailboxAccountWhere } from '@/lib/accounts/access';
import { createAccountSchema } from '@/lib/validation';
import { createAccount, sanitizeAccount } from '@/lib/accounts/service';
import {
  resolveSafeOutboundHost,
  UnsafeOutboundHostError,
} from '@/lib/network/outbound-host';

export async function GET(req: NextRequest) {
  const auth = await authenticate(req);
  if (auth instanceof Response) return auth;

  const accounts = await prisma.emailAccount.findMany({
    where: new URL(req.url).searchParams.get('includeDisabled') === 'true'
      ? accountAccessWhere(auth)
      : mailboxAccountWhere(auth),
    orderBy: { createdAt: 'asc' },
    select: {
      id: true,
      label: true,
      emailAddress: true,
      provider: true,
      color: true,
      avatarInitials: true,
      isActive: true,
      isDisabled: true,
      authError: true,
      lastSyncedAt: true,
      createdAt: true,
      owner: { select: { userId: true } },
      // The current user's favourite row for this account (active rows only),
      // carrying the ordering so one query can drive both the sidebar and modal.
      favouritedBy: {
        where: { userId: auth.userId, deletedAt: null },
        select: { sortOrder: true },
      },
    },
  });

  // Flatten the favourite relation into a boolean flag plus its ordering
  // (sortOrder is null for accounts the user has not favourited).
  const result = accounts.map(({ favouritedBy, owner, ...account }) => ({
    ...account,
    canManageAccess: auth.role === 'admin' || owner.userId === auth.userId,
    isFavourite: favouritedBy.length > 0,
    sortOrder: favouritedBy[0]?.sortOrder ?? null,
  }));

  return apiResponse(result);
}

export async function POST(req: NextRequest) {
  const auth = await authenticate(req);
  if (auth instanceof Response) return auth;

  const body = await req.json();
  const parsed = createAccountSchema.safeParse(body);
  if (!parsed.success) return apiError(parsed.error.issues[0].message, 422);

  try {
    await Promise.all(
      [parsed.data.imapHost, parsed.data.smtpHost]
        .filter((host): host is string => !!host)
        .map((host) => resolveSafeOutboundHost(host))
    );
    const account = await createAccount(auth.organizationId, auth.userId, parsed.data);
    // After creating the account, queue initial sync
    // Connection initialization happens asynchronously inside the worker process
    const { enqueueInitialSync } = await import('@/lib/queue/client');
    await enqueueInitialSync(account);
    return apiResponse(sanitizeAccount(account), 201);
  } catch (error: unknown) {
    if (error instanceof UnsafeOutboundHostError) {
      return apiError(error.message, 422);
    }
    if (
      error instanceof Error &&
      error.message.includes('Unique constraint')
    ) {
      return apiError('An account with this email address already exists', 409);
    }
    console.error('Create account error:', error);
    return apiError('Internal server error', 500);
  }
}
