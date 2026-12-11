import { NextRequest } from 'next/server';
import { prisma } from '@/lib/db/prisma';
import { authenticate, apiResponse, apiError } from '@/lib/auth/middleware';
import { updateEmailSchema } from '@/lib/validation';
import { logActivity } from '@/lib/activity/log';
import { deleteOnServer, moveToTrashOnServer } from '@/lib/email/server-sync';
import { mailboxAccountWhere } from '@/lib/accounts/access';
import type { GmailBodySyncStatus } from '@/lib/queue/client';

interface RouteParams {
  params: Promise<{ id: string; emailId: string }>;
}

export async function GET(req: NextRequest, { params }: RouteParams) {
  const auth = await authenticate(req);
  if (auth instanceof Response) return auth;

  const { id: accountId, emailId } = await params;

  const where: Record<string, unknown> = { id: emailId };

  if (accountId !== 'all' && accountId !== 'new-emails') {
    const account = await prisma.emailAccount.findFirst({
      where: mailboxAccountWhere(auth, accountId),
      select: { id: true },
    });
    if (!account) return apiError('Account not found', 404);
    where.accountId = accountId;
  } else {
    where.account = mailboxAccountWhere(auth);
  }

  const email = await prisma.email.findFirst({
    where,
    include: {
      account: {
        select: {
          id: true,
          emailAddress: true,
          workerPartition: true,
        },
      },
      body: true,
      attachments: {
        select: {
          id: true,
          filename: true,
          contentType: true,
          sizeBytes: true,
          cid: true,
        },
      },
      emailLabels: {
        include: { label: { select: { id: true, name: true, color: true } } },
      },
    },
  });

  if (!email) return apiError('Email not found', 404);

  const searchParams = new URL(req.url).searchParams;
  const { workerPartition, ...account } = email.account;
  let bodySyncStatus: GmailBodySyncStatus | undefined;

  if (email.gmailBodySync && !email.body) {
    try {
      const { prioritizeGmailBodySync } = await import('@/lib/queue/client');
      bodySyncStatus = await prioritizeGmailBodySync(
        { emailId: email.id, workerPartition },
        searchParams.get('retryGmailBody') === '1'
      );
    } catch (error) {
      console.error('Could not prioritize Gmail body sync for ' + email.id, error);
      bodySyncStatus = 'failed';
    }
  }

  const markAsRead = !email.isRead && searchParams.get('bodyRefresh') !== '1';
  if (markAsRead) {
    await prisma.email.update({
      where: { id: emailId },
      data: { isRead: true },
    });
  }

  return apiResponse({
    ...email,
    account,
    isRead: markAsRead || email.isRead,
    ...(bodySyncStatus && { bodySyncStatus }),
  });
}

export async function PUT(req: NextRequest, { params }: RouteParams) {
  const auth = await authenticate(req);
  if (auth instanceof Response) return auth;

  const { id: accountId, emailId } = await params;

  const body = await req.json();
  const parsed = updateEmailSchema.safeParse(body);
  if (!parsed.success) return apiError(parsed.error.issues[0].message, 422);

  const where: Record<string, unknown> = { id: emailId };

  if (accountId !== 'all' && accountId !== 'new-emails') {
    const account = await prisma.emailAccount.findFirst({
      where: mailboxAccountWhere(auth, accountId),
      select: { id: true },
    });
    if (!account) return apiError('Account not found', 404);
    where.accountId = accountId;
  } else {
    where.account = mailboxAccountWhere(auth);
  }

  try {
    // Note: Prisma update doesn't support complex relation wheres easily in `where`, 
    // so we verify existence first
    const emailToUpdate = await prisma.email.findFirst({ where });
    if (!emailToUpdate) return apiError('Email not found', 404);

    const data =
      parsed.data.isRead === false && emailToUpdate.folder !== 'INBOX'
        ? { ...parsed.data, isRead: true }
        : parsed.data;

    const updated = await prisma.email.update({
      where: { id: emailId },
      data,
    });
    return apiResponse(updated);
  } catch {
    return apiError('Email not found', 404);
  }
}

export async function DELETE(req: NextRequest, { params }: RouteParams) {
  const auth = await authenticate(req);
  if (auth instanceof Response) return auth;

  const { id: accountId, emailId } = await params;

  const where: Record<string, unknown> = { id: emailId };

  if (accountId !== 'all' && accountId !== 'new-emails') {
    const account = await prisma.emailAccount.findFirst({
      where: mailboxAccountWhere(auth, accountId),
      select: { id: true },
    });
    if (!account) return apiError('Account not found', 404);
    where.accountId = accountId;
  } else {
    where.account = mailboxAccountWhere(auth);
  }

  const email = await prisma.email.findFirst({ where });
  if (!email) return apiError('Email not found', 404);

  const account = await prisma.emailAccount.findUnique({
    where: { id: email.accountId },
    select: { id: true, provider: true },
  });
  if (!account) return apiError('Account not found', 404);

  // Drafts are discarded directly. They are not user mail and moving one to
  // Trash leaves it visible in the Drafts workflow after the composer closes.
  const permanent = email.isDraft || email.folder === 'TRASH';

  // Propagate to the server first. For a permanent delete this is what stops the
  // next sync from re-inserting the row via the accountId+messageId upsert.
  const sync = permanent
    ? await deleteOnServer(account, email)
    : await moveToTrashOnServer(account, email);

  if (permanent) {
    await prisma.email.delete({ where: { id: emailId } });
  } else {
    await prisma.email.update({
      where: { id: emailId },
      data: {
        folder: 'TRASH',
        previousFolder: email.folder,
        // An IMAP MOVE reassigns the UID; keeping the old one would make a later
        // permanent delete target a different message in the trash mailbox.
        ...(sync.uidChanged ? { uid: sync.newUid ?? null } : {}),
      },
    });
  }

  await logActivity({
    organizationId: auth.organizationId,
    userId: auth.userId,
    // Not the route param, which may be the 'all' / 'new-emails' pseudo-account
    accountId: email.accountId,
    // The row is gone on a permanent delete, so referencing it would violate the FK
    emailId: permanent ? undefined : emailId,
    action: 'deleted',
    metadata: {
      subject: email.subject,
      fromTrash: email.folder === 'TRASH',
      ...(email.isDraft ? { fromDraft: true } : {}),
    },
  });

  return apiResponse({
    success: true,
    permanent,
    // False only when there was a server copy we failed to update — a local-only
    // email (never uploaded) reports true, since nothing needed syncing.
    serverSynced: sync.ok,
  });
}
