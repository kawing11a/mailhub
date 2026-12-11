'use client';

import { CalendarEventSection } from '@/components/calendar/CalendarEventSection';
import { isCalendarAttachment } from '@/lib/calendar/ics-parser';
import { LabelBadge } from '@/components/labels/LabelBadge';
import { buildReplyAllRecipients } from '@/lib/email/addresses';
import { extractCleanEmailText } from '@/lib/email/clean-text';
import { formatStoredAddresses } from '@/lib/email/display-addresses';
import { getEmailDisplayTimestamp } from '@/lib/email/timestamps';
import { useAccountStore } from '@/stores/accountStore';
import { useUIStore } from '@/stores/uiStore';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { format } from 'date-fns';
import { ArrowLeft, AlertTriangle, Download, Forward, Inbox, Loader2, Mail, MoreHorizontal, Paperclip, Reply, ReplyAll, RotateCcw, Trash2, ShieldAlert, ShieldCheck, ListFilter } from 'lucide-react';
import { useMemo, useRef, useState } from 'react';
import { EmailBodySkeleton, EmailContentSkeleton } from './EmailSkeletons';
import toast from 'react-hot-toast';
import { EmailExplainPanel } from './EmailExplainPanel';
import { EmailToolbox } from './EmailToolbox';
import { RuleModal } from '@/components/rules/RuleModal';
import { EmailActionMenu, type EmailActionMenuItem } from './EmailActionMenu';
import type { Prisma } from '@prisma/client';
import type { GmailBodySyncStatus } from '@/lib/queue/client';
import type { EmailRuleDefinition } from '@/lib/rules/types';

type EmailViewerData = Prisma.EmailGetPayload<{
  include: {
    account: { select: { id: true; emailAddress: true; label: true; color: true } };
    body: true;
    attachments: { select: { id: true; filename: true; contentType: true; sizeBytes: true; cid: true } };
    emailLabels: { include: { label: { select: { id: true; name: true; color: true } } } };
  };
}> & { bodySyncStatus?: GmailBodySyncStatus };

const emailContentStyles = `
  html { max-width: 100%; overflow-x: auto; }
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; color: #111827; margin: 0; padding: 12px; line-height: 1.5; font-size: 14px; max-width: 100%; overflow-wrap: anywhere; }
  h1 { font-size: 1.5rem !important; font-weight: 700 !important; margin: 1rem 0 0.5rem 0 !important; }
  h2 { font-size: 1.25rem !important; font-weight: 600 !important; margin: 0.875rem 0 0.5rem 0 !important; }
  h3 { font-size: 1.125rem !important; font-weight: 600 !important; margin: 0.75rem 0 0.375rem 0 !important; }
  ul { list-style-type: disc !important; padding-left: 1.5rem !important; margin: 0.5rem 0 !important; }
  ol { list-style-type: decimal !important; padding-left: 1.5rem !important; margin: 0.5rem 0 !important; }
  li { margin: 0.25rem 0 !important; display: list-item !important; }
  blockquote { border-left: 3px solid #cbd5e1 !important; padding-left: 1rem !important; margin: 0.75rem 0 !important; color: #4b5563 !important; font-style: italic !important; }
  code { background: #f3f4f6 !important; color: #111827 !important; padding: 2px 5px !important; border-radius: 4px !important; font-family: monospace !important; }
  pre { max-width: 100% !important; background: #1f2937 !important; color: #f9fafb !important; padding: 10px 14px !important; border-radius: 6px !important; overflow-x: auto !important; }
  a { color: #2563eb !important; text-decoration: underline !important; overflow-wrap: anywhere; }
  s, del, strike { text-decoration: line-through !important; color: #6b7280 !important; }
  strong, b { font-weight: 700 !important; }
  em, i { font-style: italic !important; }
  img { max-width: 100% !important; height: auto !important; display: inline-block !important; }
  hr { border: 0 !important; border-top: 1px solid #e5e7eb !important; margin: 1rem 0 !important; }
`;

function createEmailDocument(html: string) {
  const style = `<style>${emailContentStyles}</style>`;
  if (/<head\b[^>]*>/i.test(html)) {
    const afterExistingStyles = html.replace(/<\/head\s*>/i, `${style}</head>`);
    return afterExistingStyles === html
      ? html.replace(/<head\b[^>]*>/i, (head) => `${head}${style}`)
      : afterExistingStyles;
  }
  if (/<html\b[^>]*>/i.test(html)) {
    return html.replace(/<html\b[^>]*>/i, (documentTag) => `${documentTag}<head>${style}</head>`);
  }
  return `<!DOCTYPE html><html><head>${style}</head><body>${html}</body></html>`;
}

interface EmailViewerProps {
  emailId: string;
  accountId?: string;
  onBack?: () => void;
}

export function EmailViewer({ emailId, accountId, onBack }: EmailViewerProps) {
  const selectedAccountId = useAccountStore((state) => accountId ?? state.selectedAccountId);
  const setComposeModalOpen = useAccountStore((state) => state.setComposeModalOpen);
  const setComposeDraft = useAccountStore((state) => state.setComposeDraft);
  const showAvatars = useUIStore((state) => state.showAvatars);
  const timeFormat = useUIStore((state) => state.timeFormat);

  const [downloadConfirmStep, setDownloadConfirmStep] = useState(0);
  const [pendingDownloadUrl, setPendingDownloadUrl] = useState<string | null>(null);
  const [isExplainOpen, setIsExplainOpen] = useState(false);
  const [isRuleModalOpen, setIsRuleModalOpen] = useState(false);
  const [initialRuleData, setInitialRuleData] = useState<Partial<EmailRuleDefinition> | null>(null);

  const queryClient = useQueryClient();
  const openedEmailUrl = useRef<string | undefined>(undefined);
  const emailQueryKey = ['email', emailId];
  const emailUrl = `/api/accounts/${selectedAccountId}/emails/${emailId}`;
  const { data: email, isLoading } = useQuery<EmailViewerData>({
    queryKey: emailQueryKey,
    queryFn: async ({ signal }) => {
      const url = openedEmailUrl.current === emailUrl ? emailUrl + '?bodyRefresh=1' : emailUrl;
      const res = await fetch(url, { signal });
      if (!res.ok) throw new Error('Failed to fetch email');
      const data = await res.json();
      openedEmailUrl.current = emailUrl;
      return data;
    },
    refetchOnMount: (query) => query.state.data?.bodySyncStatus ? 'always' : true,
    refetchInterval: (query) => query.state.data?.bodySyncStatus === 'pending' ? 2000 : false,
    enabled: !!emailId && !!selectedAccountId,
  });
  const bodyHtml = email?.body?.bodyHtml;
  const emailDocument = useMemo(() => bodyHtml ? createEmailDocument(bodyHtml) : undefined, [bodyHtml]);

  const retryGmailBody = useMutation({
    mutationFn: async (): Promise<EmailViewerData> => {
      const res = await fetch(emailUrl + '?retryGmailBody=1&bodyRefresh=1');
      if (!res.ok) throw new Error('Failed to retry Gmail download');
      return res.json();
    },
    onSuccess: (data) => queryClient.setQueryData(['email', data.id], data),
    onError: () => toast.error('Could not retry the message download.'),
  });

  const { data: labelsData } = useQuery({
    queryKey: ['labels'],
    queryFn: async () => {
      const res = await fetch('/api/labels');
      return res.json();
    },
  });

  const { data: accountsData } = useQuery({
    queryKey: ['accounts'],
    queryFn: async () => {
      const res = await fetch('/api/accounts');
      return res.json();
    },
  });

  const labels = labelsData?.labels || [];
  const accounts = Array.isArray(accountsData) ? accountsData : [];

  const handleCreateRuleFromEmail = () => {
    if (!email) return;
    setInitialRuleData({
      name: `Filter: ${email.fromName || email.fromAddress}`,
      accountId: email.accountId,
      conditions: {
        matchType: 'ALL',
        criteria: [
          { field: 'from', operator: 'contains', value: email.fromAddress || '' },
        ],
      },
      actions: {
        addLabelIds: [],
        markAsRead: false,
        markAsStarred: false,
      },
    });
    setIsRuleModalOpen(true);
  };

  const labelSpamMutation = useMutation({
    mutationFn: async (label: 'spam' | 'ham') => {
      if (!email) return;
      const res = await fetch('/api/ai/spam/label', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          emailId: email.id,
          subject: email.subject,
          snippet: email.snippet,
          fromAddress: email.fromAddress,
          label,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to submit spam feedback');
      return data;
    },
    onSuccess: (data, label) => {
      queryClient.setQueryData<EmailViewerData>(['email', emailId], (old) => {
        if (!old) return old;
        return {
          ...old,
          isHighRisk: label === 'spam',
          riskReason: label === 'spam' ? 'Flagged as definite spam by user feedback' : null,
        };
      });
      queryClient.invalidateQueries({ queryKey: ['emails'] });
      queryClient.invalidateQueries({ queryKey: ['spam-stats'] });
      toast.success(
        label === 'spam'
          ? '🎯 Marked as Definite Spam. Model trained!'
          : '🛡️ Marked as Safe. Model updated!'
      );
    },
    onError: (err: Error) => {
      toast.error(err.message || 'Failed to update spam label');
    },
  });

  const updateEmailMutation = useMutation({
    mutationFn: async ({ isRead }: { isRead: boolean }) => {
      const res = await fetch(`/api/accounts/${selectedAccountId}/emails/${emailId}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ isRead }),
      });
      if (!res.ok) throw new Error('Failed to update email');
      return res.json();
    },
    onSuccess: (_data, variables) => {
      queryClient.setQueryData<EmailViewerData>(['email', emailId], (old) => old ? { ...old, isRead: variables.isRead } : old);
      queryClient.invalidateQueries({ queryKey: ['emails'] });
      queryClient.invalidateQueries({ queryKey: ['dashboard'] });
      queryClient.invalidateQueries({ queryKey: ['search'] });
      queryClient.invalidateQueries({ queryKey: ['accountStats'] });
      queryClient.invalidateQueries({ queryKey: ['new-emails-count'] });
      if (!variables.isRead && onBack) onBack();
    },
  });

  const moveEmailMutation = useMutation({
    mutationFn: async (toFolder: 'INBOX' | 'SPAM') => {
      if (!email) throw new Error('Email is not loaded');
      const res = await fetch(`/api/accounts/${email.accountId}/emails/${emailId}/move`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ toFolder }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to move email');
      return { ...data, toFolder };
    },
    onSuccess: ({ serverSynced, toFolder }) => {
      queryClient.invalidateQueries({ queryKey: ['emails'] });
      queryClient.invalidateQueries({ queryKey: ['search'] });
      queryClient.invalidateQueries({ queryKey: ['dashboard'] });
      queryClient.invalidateQueries({ queryKey: ['accountStats'] });
      queryClient.invalidateQueries({ queryKey: ['new-emails-count'] });
      queryClient.invalidateQueries({ queryKey: ['email', emailId] });
      const name = toFolder === 'SPAM' ? 'spam' : 'inbox';
      if (serverSynced === false) toast.error(`Moved to ${name} locally, but the mail server could not be updated`);
      else toast.success(`Email moved to ${name}`);
      onBack?.();
    },
    onError: (error: Error) => toast.error(error.message || 'Failed to move email'),
  });

  const restoreEmailMutation = useMutation({
    mutationFn: async () => {
      if (!email) throw new Error('Email is not loaded');
      const res = await fetch(`/api/accounts/${email.accountId}/emails/${emailId}/restore`, { method: 'POST' });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to restore email');
      return data;
    },
    onSuccess: (result) => {
      queryClient.invalidateQueries({ queryKey: ['emails'] });
      queryClient.invalidateQueries({ queryKey: ['search'] });
      queryClient.invalidateQueries({ queryKey: ['dashboard'] });
      queryClient.invalidateQueries({ queryKey: ['accountStats'] });
      queryClient.invalidateQueries({ queryKey: ['new-emails-count'] });
      queryClient.invalidateQueries({ queryKey: ['email', emailId] });
      const name = result.folder === 'SENT' ? 'Sent' : result.folder === 'SPAM' ? 'Spam' : 'Inbox';
      if (result.serverSynced === false) toast.error(`Restored to ${name} locally, but the mail server could not be updated`);
      else toast.success(`Email restored to ${name}`);
      onBack?.();
    },
    onError: (error: Error) => toast.error(error.message || 'Failed to restore email'),
  });

  const deleteEmailMutation = useMutation({
    mutationFn: async () => {
      const res = await fetch(`/api/accounts/${selectedAccountId}/emails/${emailId}`, {
        method: 'DELETE',
      });
      if (!res.ok) throw new Error('Failed to delete email');
      return res.json();
    },
    onSuccess: (result) => {
      queryClient.invalidateQueries({ queryKey: ['emails'] });
      queryClient.invalidateQueries({ queryKey: ['dashboard'] });
      queryClient.invalidateQueries({ queryKey: ['search'] });
      queryClient.invalidateQueries({ queryKey: ['accountStats'] });
      queryClient.invalidateQueries({ queryKey: ['new-emails-count'] });

      if (result?.serverSynced === false) {
        toast.error('Removed locally, but the mail server could not be updated');
      } else {
        toast.success(result?.permanent ? 'Email permanently deleted' : 'Email moved to trash');
      }
      if (onBack) onBack();
    },
    onError: () => toast.error('Failed to delete email'),
  });

  const handleDelete = () => {
    // Deleting from trash is permanent and propagates to the mail server.
    if (email?.folder === 'TRASH') {
      const confirmed = window.confirm(
        `Permanently delete "${email.subject || '(no subject)'}"?\n\nThis removes it from the mail server too and cannot be undone.`
      );
      if (!confirmed) return;
    }
    deleteEmailMutation.mutate();
  };

  const regularAttachments = useMemo(() => {
    if (!email?.attachments) return [];
    return email.attachments.filter((att) => !isCalendarAttachment(att));
  }, [email]);

  const calendarAttachments = useMemo(() => {
    if (!email?.attachments) return [];
    return email.attachments.filter((att) => isCalendarAttachment(att));
  }, [email]);

  const inlineIcsContent = useMemo(() => {
    if (calendarAttachments.length > 0) return null;
    const text = email?.body?.bodyText || '';
    if (text.includes('BEGIN:VCALENDAR')) {
      const startIdx = text.indexOf('BEGIN:VCALENDAR');
      const endIdx = text.indexOf('END:VCALENDAR');
      if (endIdx > startIdx) {
        return text.substring(startIdx, endIdx + 'END:VCALENDAR'.length);
      }
    }
    const html = email?.body?.bodyHtml || '';
    if (html.includes('BEGIN:VCALENDAR')) {
      const startIdx = html.indexOf('BEGIN:VCALENDAR');
      const endIdx = html.indexOf('END:VCALENDAR');
      if (endIdx > startIdx) {
        const raw = html.substring(startIdx, endIdx + 'END:VCALENDAR'.length);
        return raw.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '');
      }
    }
    return null;
  }, [email?.body?.bodyText, email?.body?.bodyHtml, calendarAttachments]);

  const hasMeetingInEmail = useMemo(() => {
    if (calendarAttachments.length > 0 || inlineIcsContent) return true;
    const combined = (email?.body?.bodyText || '') + ' ' + (email?.body?.bodyHtml || '');
    return combined.includes('teams.microsoft.com') || combined.includes('Microsoft Teams meeting') || combined.includes('zoom.us') || combined.includes('meet.google.com');
  }, [calendarAttachments.length, inlineIcsContent, email?.body?.bodyText, email?.body?.bodyHtml]);

  const getFormattedDate = (date?: Date | null) => {
    if (!date) return '';
    return format(date, timeFormat === '24h' ? 'MMM d, yyyy, HH:mm' : 'MMM d, yyyy, h:mm a');
  };

  const toRecipients = formatStoredAddresses(email?.toAddresses);
  const ccRecipients = formatStoredAddresses(email?.ccAddresses);
  const bccRecipients = formatStoredAddresses(email?.bccAddresses);
  const canShowBcc = email?.folder === 'SENT' || email?.isDraft;
  const displayTimestamp = email ? getEmailDisplayTimestamp(email) : null;

  const formatSize = (bytes?: number) => {
    if (!bytes) return 'Unknown size';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  };

  const handleReply = () => {
    if (!email) return;
    const fromStr = email.fromName ? `${email.fromName} <${email.fromAddress}>` : email.fromAddress;
    const dateStr = getFormattedDate(getEmailDisplayTimestamp(email));
    const quoteHtml = `
      <br/><br/>
      <div class="gmail_quote" style="border-left: 1px solid #ccc; margin: 0 0 0 .8ex; padding-left: 1ex;">
        On ${dateStr}, ${fromStr} wrote:<br/>
        <blockquote class="gmail_quote" style="margin: 0 0 0 .8ex; border-left: 1px #ccc solid; padding-left: 1ex;">
          ${email.body?.bodyHtml || email.body?.bodyText || ''}
        </blockquote>
      </div>
    `;
    const cleanBody = email.body?.bodyText || extractCleanEmailText(email.body?.bodyHtml);
    setComposeDraft({
      accountId: email.accountId,
      to: email.fromAddress ?? '',
      subject: email.subject?.startsWith('Re:') ? email.subject : `Re: ${email.subject || ''}`,
      bodyHtml: quoteHtml,
      replyToSubject: email.subject ?? undefined,
      replyToBody: cleanBody,
    });
    setComposeModalOpen(true);
  };

  const handleReplyAll = () => {
    if (!email) return;
    const fromStr = email.fromName ? `${email.fromName} <${email.fromAddress}>` : email.fromAddress;
    const dateStr = getFormattedDate(getEmailDisplayTimestamp(email));
    const quoteHtml = `
      <br/><br/>
      <div class="gmail_quote" style="border-left: 1px solid #ccc; margin: 0 0 0 .8ex; padding-left: 1ex;">
        On ${dateStr}, ${fromStr} wrote:<br/>
        <blockquote class="gmail_quote" style="margin: 0 0 0 .8ex; border-left: 1px #ccc solid; padding-left: 1ex;">
          ${email.body?.bodyHtml || email.body?.bodyText || ''}
        </blockquote>
      </div>
    `;

    const recipients = buildReplyAllRecipients({
      replyTo: email.replyTo,
      fromAddress: email.fromAddress,
      toAddresses: email.toAddresses,
      ccAddresses: email.ccAddresses,
      currentAccountAddress: email.account?.emailAddress,
    });

    const cleanBody = email.body?.bodyText || extractCleanEmailText(email.body?.bodyHtml);
    setComposeDraft({
      accountId: email.accountId,
      to: recipients.to.join(', '),
      cc: recipients.cc.join(', '),
      subject: email.subject?.toLowerCase().startsWith('re:') ? email.subject : `Re: ${email.subject || ''}`,
      bodyHtml: quoteHtml,
      replyToSubject: email.subject ?? undefined,
      replyToBody: cleanBody,
    });
    setComposeModalOpen(true);
  };

  const handleForward = () => {
    if (!email) return;
    const fromStr = email.fromName ? `${email.fromName} <${email.fromAddress}>` : email.fromAddress;
    const dateStr = getFormattedDate(getEmailDisplayTimestamp(email));
    const quoteHtml = `
      <br/><br/>
      <div class="gmail_quote">
        ---------- Forwarded message ---------<br/>
        From: ${fromStr}<br/>
        Date: ${dateStr}<br/>
        Subject: ${email.subject || ''}<br/>
        To: ${formatStoredAddresses(email.toAddresses)}<br/>
        <br/>
        ${email.body?.bodyHtml || email.body?.bodyText || ''}
      </div>
    `;
    const cleanBody = email.body?.bodyText || extractCleanEmailText(email.body?.bodyHtml);
    setComposeDraft({
      accountId: email.accountId,
      to: '',
      subject: email.subject?.startsWith('Fwd:') ? email.subject : `Fwd: ${email.subject || ''}`,
      bodyHtml: quoteHtml,
      replyToSubject: email.subject ?? undefined,
      replyToBody: cleanBody,
    });
    setComposeModalOpen(true);
  };

  if (isLoading) {
    return <EmailContentSkeleton />;
  }

  if (!email || (Array.isArray(accountsData) && !accounts.some((account) => account.id === email.accountId))) {
    return (
      <div className="flex items-center justify-center h-full text-gray-500">
        Email not found.
      </div>
    );
  }

  const mailActions: EmailActionMenuItem[] = [
    {
      id: 'create-rule',
      label: 'Create rule from this email',
      icon: <ListFilter className="h-4 w-4" />,
      onSelect: handleCreateRuleFromEmail,
    },
    {
      id: 'spam',
      label: email.isHighRisk ? 'Mark as safe' : 'Report spam',
      icon: email.isHighRisk ? <ShieldCheck className="h-4 w-4" /> : <ShieldAlert className="h-4 w-4" />,
      disabled: labelSpamMutation.isPending,
      onSelect: () => labelSpamMutation.mutate(email.isHighRisk ? 'ham' : 'spam'),
    },
    ...(email.folder === 'INBOX' || !email.isRead
      ? [{
          id: 'read-status',
          label: email.isRead ? 'Mark as unread' : 'Mark as read',
          icon: <Mail className="h-4 w-4" />,
          disabled: updateEmailMutation.isPending,
          onSelect: () => updateEmailMutation.mutate({ isRead: !email.isRead }),
        }]
      : []),
    ...(email.folder === 'INBOX' || email.folder === 'TRASH'
      ? [{
          id: 'move-spam',
          label: 'Move to spam',
          icon: <ShieldAlert className="h-4 w-4" />,
          disabled: moveEmailMutation.isPending || restoreEmailMutation.isPending,
          onSelect: () => moveEmailMutation.mutate('SPAM'),
        }]
      : []),
    ...(email.folder === 'SPAM' || email.folder === 'JUNK' || email.folder === 'TRASH'
      ? [{
          id: 'move-inbox',
          label: 'Move to inbox',
          icon: <Inbox className="h-4 w-4" />,
          disabled: moveEmailMutation.isPending || restoreEmailMutation.isPending,
          onSelect: () => moveEmailMutation.mutate('INBOX'),
        }]
      : []),
    {
      id: 'delete',
      label: email.folder === 'TRASH' ? 'Delete permanently' : 'Delete',
      icon: deleteEmailMutation.isPending
        ? <Loader2 className="h-4 w-4 animate-spin" />
        : <Trash2 className="h-4 w-4" />,
      disabled: deleteEmailMutation.isPending || moveEmailMutation.isPending || restoreEmailMutation.isPending,
      tone: 'danger',
      onSelect: handleDelete,
    },
  ];

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-white">
      {/* Action Bar */}
      <div className="flex shrink-0 flex-col gap-3 border-b border-gray-200 p-4">
        <div className="flex min-w-0 items-start gap-2">
          {onBack && (
            <button onClick={onBack} className="shrink-0 rounded-md p-2 hover:bg-gray-100 sm:hidden">
              <ArrowLeft className="w-5 h-5 text-gray-600" />
            </button>
          )}
          <h2 className="max-h-24 min-w-0 flex-1 overflow-y-auto break-words pr-1 text-xl font-semibold leading-snug text-gray-900 [overflow-wrap:anywhere]">
            {email.subject || '(No Subject)'}
          </h2>
        </div>

        <div className="flex min-w-0 flex-wrap items-center justify-end gap-2">
          {!email.bodySyncStatus && (
            <>
              <EmailToolbox
                accountId={email.accountId || selectedAccountId || undefined}
                emailSubject={email.subject || ''}
                emailText={email.body?.bodyText || email.snippet || ''}
                explanation={{ isOpen: isExplainOpen, onToggle: () => setIsExplainOpen((open) => !open) }}
              />
              <div className="w-px h-6 bg-gray-200 mx-1" />
              <button onClick={handleReply} className="p-2 text-gray-600 hover:bg-gray-100 rounded-md transition-colors" title="Reply">
                <Reply className="w-5 h-5" />
              </button>
              <button onClick={handleReplyAll} className="p-2 text-gray-600 hover:bg-gray-100 rounded-md transition-colors" title="Reply All">
                <ReplyAll className="w-5 h-5" />
              </button>
              <button onClick={handleForward} className="p-2 text-gray-600 hover:bg-gray-100 rounded-md transition-colors" title="Forward">
                <Forward className="w-5 h-5" />
              </button>
              <div className="w-px h-6 bg-gray-200 mx-1" />
            </>
          )}
          {email.folder === 'TRASH' && (
            <button
              type="button"
              onClick={() => restoreEmailMutation.mutate()}
              disabled={restoreEmailMutation.isPending || moveEmailMutation.isPending}
              className="rounded-md p-2 text-gray-600 transition-colors hover:bg-gray-100 disabled:opacity-50"
              title="Restore to original folder"
              aria-label="Restore to original folder"
            >
              {restoreEmailMutation.isPending
                ? <Loader2 className="h-5 w-5 animate-spin" />
                : <RotateCcw className="h-5 w-5" />}
            </button>
          )}
          <EmailActionMenu
            label="More email actions"
            title="More email actions"
            icon={<MoreHorizontal className="h-5 w-5" />}
            items={mailActions}
          />
        </div>
      </div>

      {/* Header Info */}
      <div className="flex min-w-0 shrink-0 flex-col items-start justify-between gap-2 border-b border-gray-100 p-6 sm:flex-row">
        <div className="flex min-w-0 items-center space-x-3">
          {showAvatars && (
            <div className="w-10 h-10 rounded-full bg-accent-100 flex flex-shrink-0 items-center justify-center text-accent-700 font-medium">
              {email.fromName ? email.fromName.charAt(0).toUpperCase() : '?'}
            </div>
          )}
          <div className="min-w-0 flex-1">
            <div className="font-medium text-gray-900 flex items-center gap-2 flex-wrap">
              <span className="break-words [overflow-wrap:anywhere]">{email.fromName}</span>
              <span className="break-words text-sm font-normal text-gray-500 [overflow-wrap:anywhere]">&lt;{email.fromAddress}&gt;</span>
              {email.account && (
                <span
                  className="inline-flex items-center space-x-1.5 px-2 py-0.5 rounded-md text-xs font-semibold bg-gray-100 text-gray-800 border border-gray-300"
                  title={email.account.emailAddress}
                >
                  <span
                    className="w-2 h-2 rounded-full flex-shrink-0"
                    style={{ backgroundColor: email.account.color || '#3B82F6' }}
                  />
                  <span className="min-w-0 break-words [overflow-wrap:anywhere]">{email.account.label || email.account.emailAddress}</span>
                </span>
              )}
            </div>
            <div className="text-sm text-gray-500 mt-0.5">
              To: <span className="break-words [overflow-wrap:anywhere]">{toRecipients}</span>
            </div>
            {ccRecipients && (
              <div className="text-sm text-gray-500 mt-0.5 break-words">
                Cc: {ccRecipients}
              </div>
            )}
            {canShowBcc && bccRecipients && (
              <div className="text-sm text-gray-500 mt-0.5 break-words">
                Bcc: {bccRecipients}
              </div>
            )}
            {email.emailLabels?.length > 0 && (
              <div className="flex flex-wrap gap-1.5 mt-2">
                {email.emailLabels.map((el) => (
                  <LabelBadge key={el.label.id} label={el.label} />
                ))}
              </div>
            )}
          </div>
        </div>
        <div className="max-w-full break-words text-sm text-gray-500 [overflow-wrap:anywhere] sm:whitespace-nowrap">
          {getFormattedDate(displayTimestamp)}
        </div>
      </div>
      {/* Attachments Section — pinned under the addresses, above the body */}
      {regularAttachments.length > 0 ? (
        <div className="px-6 py-4 border-b border-gray-100 max-h-56 overflow-y-auto flex-shrink-0">
          <h3 className="text-sm font-medium text-gray-900 flex items-center mb-4">
            <Paperclip className="w-4 h-4 mr-2 text-gray-500" />
            Attachments ({regularAttachments.length})
          </h3>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
            {regularAttachments.map((att) => {
              const downloadUrl = `/api/accounts/${selectedAccountId}/emails/${emailId}/attachments/${att.id}`;
              const isSpam = email.folder === 'SPAM' || email.folder === 'JUNK';

              return (
                <div key={att.id} className="flex items-center p-3 border border-gray-200 rounded-lg bg-gray-50 hover:bg-gray-100 transition-colors">
                  <div className="flex-1 min-w-0 mr-3">
                    <p className="text-sm font-medium text-gray-900 truncate" title={att.filename ?? undefined}>
                      {att.filename || 'Unnamed attachment'}
                    </p>
                    <p className="text-xs text-gray-500">
                      {formatSize(att.sizeBytes ?? undefined)}
                    </p>
                  </div>
                  <a
                    href={downloadUrl}
                    download
                    onClick={(e) => {
                      if (isSpam) {
                        e.preventDefault();
                        setPendingDownloadUrl(downloadUrl);
                        setDownloadConfirmStep(1);
                      }
                    }}
                    className="p-2 text-gray-500 hover:text-accent-600 hover:bg-gray-200 rounded-full transition-colors flex-shrink-0"
                    title="Download"
                  >
                    <Download className="w-4 h-4" />
                  </a>
                </div>
              );
            })}
          </div>
        </div>
      ) : email.hasAttachments && calendarAttachments.length === 0 ? (
        <div className="px-6 py-4 border-b border-gray-100 flex-shrink-0">
          <h3 className="text-sm font-medium text-gray-900 flex items-center mb-2">
            <Paperclip className="w-4 h-4 mr-2 text-gray-500" />
            Attachments
          </h3>
          <div className="p-4 bg-gray-50 border border-gray-200 rounded-lg text-sm text-gray-600">
            This email has attachments, but they were not saved to the server during the initial sync.
            Only newly synced emails will have their attachments available for download.
          </div>
        </div>
      ) : null}

      {/* Calendar Event Timetable View for Calendar Attachments, Inline Invites or Teams Meetings */}
      {hasMeetingInEmail && (
        <CalendarEventSection
          attachments={calendarAttachments}
          inlineIcsContent={inlineIcsContent}
          defaultSubject={email.subject}
          selectedAccountId={email.accountId || selectedAccountId}
          emailId={emailId}
          email={email}
        />
      )}

      {/* Security Warning Banner if High Risk */}
      {email.isHighRisk && (
        <div className="mx-6 mt-4 flex min-w-0 flex-wrap items-start justify-between gap-4 rounded-lg border border-amber-200 bg-amber-50 p-4 text-amber-900 shadow-sm">
          <div className="flex items-start space-x-3 flex-1 min-w-0">
            <AlertTriangle className="w-5 h-5 text-amber-600 flex-shrink-0 mt-0.5" />
            <div className="min-w-0 flex-1 text-sm [overflow-wrap:anywhere]">
              <span className="font-semibold">Security Warning:</span> This message was flagged as high risk by automated spam check.
              {email.riskReason && (
                <p className="mt-1 break-words rounded border border-amber-200 bg-amber-100/60 p-2 font-mono text-xs [overflow-wrap:anywhere]">
                  <span className="font-semibold font-sans">Reason:</span> {email.riskReason}
                </p>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Body Content & Side Explanation Panel Layout */}
      <div className="@container flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden @3xl:flex-row">
        <div className="min-h-0 min-w-0 flex-1 overflow-auto p-6">
          {email.bodySyncStatus === 'pending' || retryGmailBody.isPending ? (
            <div role="status" className="space-y-4 text-sm text-gray-600">
              <p>Downloading message from Gmail…</p>
              <EmailBodySkeleton />
            </div>
          ) : email.bodySyncStatus === 'unavailable' ? (
            <p role="status" className="text-sm text-gray-600">This message is no longer available in Gmail.</p>
          ) : email.bodySyncStatus === 'failed' ? (
            <div role="status" className="flex flex-wrap items-center gap-3 text-sm text-gray-600">
              <span>Could not download this message from Gmail.</span>
              <button
                type="button"
                className="font-medium text-accent-700 underline underline-offset-2"
                onClick={() => retryGmailBody.mutate()}
              >
                Retry
              </button>
            </div>
          ) : emailDocument ? (
            <iframe
              title="Email Content"
              className="block h-full w-full min-w-0 max-w-full border-none"
              srcDoc={emailDocument}
              sandbox="allow-popups allow-same-origin"
              onLoad={(event) => {
                event.currentTarget.contentDocument?.querySelectorAll<HTMLAnchorElement>('a[href]').forEach((link) => {
                  link.target = '_blank';
                  link.rel = 'noopener noreferrer';
                });
              }}
              translate="yes"
            />
          ) : (
            <div className="whitespace-pre-wrap break-words font-sans text-gray-800 [overflow-wrap:anywhere]">
              {email.body?.bodyText || 'Empty message.'}
            </div>
          )}
        </div>

        <EmailExplainPanel
          key={email.id}
          emailId={email.id}
          subject={email.subject ?? undefined}
          bodyText={email.body?.bodyText || email.snippet || undefined}
          isOpen={isExplainOpen}
          onClose={() => setIsExplainOpen(false)}
        />
      </div>

      {/* Playful Spam Warning Modal */}
      {downloadConfirmStep > 0 && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="bg-white rounded-xl shadow-2xl p-6 max-w-md w-full text-center">
            <div className="mb-6">
              {downloadConfirmStep === 1 && (
                <>
                  <h3 className="text-xl font-bold text-red-600 mb-2">Hold your horses! 🐎</h3>
                  <p className="text-gray-600">
                    This email is in the SPAM folder. Are you sure you want to download this file? It could be from a Nigerian Prince!
                  </p>
                </>
              )}
              {downloadConfirmStep === 2 && (
                <>
                  <h3 className="text-xl font-bold text-orange-600 mb-2">Really sure? 🤔</h3>
                  <p className="text-gray-600">
                    Like, 100% sure? We take zero responsibility if your computer starts mining crypto for hackers.
                  </p>
                </>
              )}
              {downloadConfirmStep === 3 && (
                <>
                  <h3 className="text-xl font-bold text-yellow-600 mb-2">Last Chance! 🛑</h3>
                  <p className="text-gray-600">
                    Okay, brave soul. Proceed at your own peril!
                  </p>
                </>
              )}
            </div>

            <div className="flex justify-center space-x-3">
              <button
                onClick={() => {
                  setDownloadConfirmStep(0);
                  setPendingDownloadUrl(null);
                }}
                className="px-4 py-2 bg-gray-100 text-gray-700 rounded-lg hover:bg-gray-200 font-medium transition-colors"
              >
                 Nevermind, I&apos;m scared 🏃‍♂️
              </button>
              <button
                onClick={() => {
                  if (downloadConfirmStep < 3) {
                    setDownloadConfirmStep(step => step + 1);
                  } else {
                    // Proceed with download
                    if (pendingDownloadUrl) {
                      const a = document.createElement('a');
                      a.href = pendingDownloadUrl;
                      a.download = '';
                      document.body.appendChild(a);
                      a.click();
                      document.body.removeChild(a);
                    }
                    setDownloadConfirmStep(0);
                    setPendingDownloadUrl(null);
                  }
                }}
                className="px-4 py-2 bg-red-600 text-white rounded-lg hover:bg-red-700 font-medium transition-colors"
              >
                {downloadConfirmStep === 1 ? "I know what I'm doing 😎" :
                  downloadConfirmStep === 2 ? "Yes, I like living dangerously 🎲" :
                    "GIVE ME THE FILE! 📥"}
              </button>
            </div>
          </div>
        </div>
      )}
      {/* Email Rule Modal */}
      <RuleModal
        isOpen={isRuleModalOpen}
        onClose={() => setIsRuleModalOpen(false)}
        onSaved={() => {
          queryClient.invalidateQueries({ queryKey: ['rules'] });
          queryClient.invalidateQueries({ queryKey: ['email', emailId] });
          queryClient.invalidateQueries({ queryKey: ['emails'] });
        }}
        initialRule={initialRuleData}
        accounts={accounts}
        labels={labels}
      />
    </div>
  );
}
