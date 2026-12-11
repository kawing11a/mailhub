import { NextRequest } from 'next/server';
import { prisma } from '@/lib/db/prisma';
import {
  authenticate,
  requireAdmin,
  apiResponse,
  apiError,
} from '@/lib/auth/middleware';
import { accountAccessWhere, canManageAccountAccess } from '@/lib/accounts/access';
import { updateAccountSchema } from '@/lib/validation';
import { sanitizeAccount, updateAccount, deleteAccount } from '@/lib/accounts/service';
import { MAILBOX_DISABLED_CHANNEL } from '@/lib/accounts/sync-events';
import { z } from 'zod';

interface RouteParams {
  params: Promise<{ id: string }>;
}

const accountStatusSchema = z.object({ isDisabled: z.boolean() }).strict();

export async function PATCH(req: NextRequest, { params }: RouteParams) {
  const auth = await authenticate(req);
  if (auth instanceof Response) return auth;

  const parsed = accountStatusSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return apiError('Provide a boolean isDisabled value.', 422);
  const { isDisabled } = parsed.data;
  const { id } = await params;
  const account = await prisma.emailAccount.findFirst({
    where: accountAccessWhere(auth, id),
    select: {
      id: true, organizationId: true, ownerUserId: true, isActive: true, isDisabled: true,
      authError: true, syncGeneration: true,
    },
  });
  if (!account) return apiError('Account not found', 404);
  if (!canManageAccountAccess(auth, account)) return apiError('Forbidden', 403);
  if (account.isDisabled === isDisabled) {
    return apiResponse({ id, isDisabled, isActive: account.isActive });
  }

  const [updated] = await prisma.emailAccount.updateManyAndReturn({
    where: {
      id,
      organizationId: auth.organizationId,
      ...(auth.role !== 'admin' && { ownerUserId: auth.userId }),
      syncGeneration: account.syncGeneration,
    },
    data: {
      isDisabled,
      syncGeneration: { increment: 1 },
      ...(isDisabled ? {} : { isActive: true, authError: null }),
    },
    select: { id: true, isDisabled: true, isActive: true, workerPartition: true, syncGeneration: true },
  });
  if (!updated) return apiError('Account status changed. Refresh and try again.', 409);

  if (!isDisabled) {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const { enqueueInitialSync } = await import('@/lib/queue/client');
      await Promise.race([
        enqueueInitialSync(updated, { lifo: true }),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(new Error('Timed out queueing account sync')), 10_000);
        }),
      ]);
    } catch (error) {
      // A late job from this attempt must not run after a rollback or a subsequent toggle.
      await prisma.emailAccount.updateMany({
        where: { id, organizationId: auth.organizationId, syncGeneration: updated.syncGeneration },
        data: {
          isDisabled: true,
          isActive: account.isActive,
          authError: account.authError,
          syncGeneration: { increment: 1 },
        },
      });
      console.error('Failed to queue enabled account sync:', error);
      return apiError('Could not start email sync. Try enabling the account again.', 503);
    } finally {
      clearTimeout(timeout);
    }
  }

  void import('@/lib/redis').then(({ redis }) => Promise.all([
    redis.publish(`new_email:${auth.organizationId}`, JSON.stringify({
      event: 'account_status_changed', accountId: id, isDisabled,
    })),
    ...(isDisabled ? [redis.publish(MAILBOX_DISABLED_CHANNEL, id)] : []),
  ])).catch((error) => console.error('Could not publish account status change:', error));

  return apiResponse({ id, isDisabled, isActive: updated.isActive });
}

export async function GET(req: NextRequest, { params }: RouteParams) {
  const auth = await authenticate(req);
  if (auth instanceof Response) return auth;

  const { id } = await params;

  const account = await prisma.emailAccount.findFirst({
    where: accountAccessWhere(auth, id),
  });

  if (!account) return apiError('Account not found', 404);
  return apiResponse(sanitizeAccount(account));
}

export async function PUT(req: NextRequest, { params }: RouteParams) {
  const auth = await authenticate(req);
  if (auth instanceof Response) return auth;

  const adminCheck = requireAdmin(auth);
  if (adminCheck) return adminCheck;

  const { id } = await params;

  const body = await req.json();
  const parsed = updateAccountSchema.safeParse(body);
  if (!parsed.success) return apiError(parsed.error.issues[0].message, 422);

  try {
    const account = await updateAccount(id, auth.organizationId, parsed.data);
    return apiResponse(sanitizeAccount(account));
  } catch {
    return apiError('Account not found', 404);
  }
}

export async function DELETE(req: NextRequest, { params }: RouteParams) {
  const auth = await authenticate(req);
  if (auth instanceof Response) return auth;

  const adminCheck = requireAdmin(auth);
  if (adminCheck) return adminCheck;

  const { id } = await params;

  try {
    await deleteAccount(id, auth.organizationId);
    return apiResponse({ success: true });
  } catch {
    return apiError('Account not found', 404);
  }
}
