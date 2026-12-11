import { NextRequest } from 'next/server';
import { authenticate, apiResponse, apiError } from '@/lib/auth/middleware';
import { prisma } from '@/lib/db/prisma';
import { z } from 'zod';
import { ImapFlow } from 'imapflow';
import { decrypt } from '@/lib/crypto';
import { getValidAccessToken, syncDraftRaw } from '@/lib/gmail/api';
import { mailboxAccountWhere } from '@/lib/accounts/access';
import { resolveSafeOutboundHost } from '@/lib/network/outbound-host';

import * as fs from 'fs/promises';

const syncDraftSchema = z.object({
  draftId: z.string(),
});

interface RouteParams {
  params: Promise<{ id: string }>;
}

export async function POST(req: NextRequest, { params }: RouteParams) {
  const auth = await authenticate(req);
  if (auth instanceof Response) return auth;

  const { id: accountId } = await params;

  // Verify account access
  const account = await prisma.emailAccount.findFirst({
    where: mailboxAccountWhere(auth, accountId),
  });

  if (!account) return apiError('Account not found', 404);

  const body = await req.json();
  const parsed = syncDraftSchema.safeParse(body);
  if (!parsed.success) return apiError(parsed.error.issues[0].message, 422);

  const { draftId } = parsed.data;

  const draft = await prisma.email.findFirst({
    where: { id: draftId, accountId },
    include: { body: true, attachments: true },
  });

  if (!draft || !draft.isDraft) {
    return apiError('Draft not found', 404);
  }

  try {
    let warning: string | undefined;
    const { default: MailComposer } = await import('nodemailer/lib/mail-composer');
    const joinAddresses = (json: unknown): string | undefined => {
      if (!Array.isArray(json)) return undefined;
      const addrs = json
        .map((a) => (a as { address?: string })?.address)
        .filter((a): a is string => !!a);
      return addrs.length ? addrs.join(', ') : undefined;
    };

    const attachmentsList = await Promise.all(
      (draft.attachments || []).map(async (att) => {
        if (!att.storagePath) return null;
        try {
          const content = await fs.readFile(att.storagePath);
          return {
            filename: att.filename || 'attachment',
            content,
            contentType: att.contentType || 'application/octet-stream',
          };
        } catch {
          return null;
        }
      })
    );
    const validAttachments = attachmentsList.filter(
      (a): a is NonNullable<typeof a> => a !== null
    );

    const composerOptions = {
      from: `"${account.label}" <${account.emailAddress}>`,
      to: joinAddresses(draft.toAddresses),
      cc: joinAddresses(draft.ccAddresses),
      bcc: joinAddresses(draft.bccAddresses),
      subject: draft.subject ?? '',
      html: draft.body?.bodyHtml ?? undefined,
      text: draft.body?.bodyText ?? undefined,
      attachments: validAttachments.length > 0 ? validAttachments : undefined,
      keepBcc: true,
    };
    const composer = new MailComposer(composerOptions);
    const rawBuffer = await composer.compile().build();

    if (account.provider === 'gmail') {
      const accessToken = await getValidAccessToken(account.id);
      try {
        await syncDraftRaw(accessToken, rawBuffer);
      } catch (e: unknown) {
        console.error('Failed to sync draft to Gmail:', e);
        warning = 'Failed to sync draft to Gmail';
      }
    } else {
      if (account.imapHost && account.passwordEncrypted) {
        const destination = await resolveSafeOutboundHost(account.imapHost);
        const client = new ImapFlow({
          host: destination.address,
          port: account.imapPort || 993,
          secure: account.imapSecure ?? true,
          ...(destination.servername ? { servername: destination.servername } : {}),
          auth: {
            user: account.username || account.emailAddress,
            pass: decrypt(account.passwordEncrypted),
          },
          logger: false,
        });

        await client.connect();
        await client.append('Drafts', rawBuffer, ['\\Draft']);
        await client.logout();
      }
    }

    return apiResponse({ success: true, ...(warning ? { warning } : {}) });
  } catch (error) {
    console.error('IMAP sync draft error:', error);
    // Don't fail the API call if IMAP sync fails, as local save succeeded
    return apiResponse({ success: true, warning: 'Failed to sync to IMAP' });
  }
}
