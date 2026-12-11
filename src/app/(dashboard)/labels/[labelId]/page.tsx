'use client';

import { Suspense, use, useCallback, useMemo, useRef } from 'react';
import { useSearchParams, usePathname } from 'next/navigation';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { EmailListLoadMore } from '@/components/email/EmailListLoadMore';
import { EmailRow } from '@/components/email/EmailRow';
import { EmailListSkeleton } from '@/components/email/EmailSkeletons';
import { LazyEmailViewer } from '@/components/email/LazyEmailViewer';
import { VirtualEmailRows } from '@/components/email/VirtualEmailRows';
import { flattenEmailPages } from '@/lib/email/list-pages';
import { useSummaryStore } from '@/stores/summaryStore';
import { Sparkles } from 'lucide-react';
import type { EmailRowData } from '@/components/email/EmailRow';

type LabelSummary = { id: string; name: string; color: string | null };
type LabelEmailPage = { emails: EmailRowData[]; page: number; limit: number };

function LabelContent({ labelId }: { labelId: string }) {
  const searchParams = useSearchParams();
  const pathname = usePathname();
  const selectedEmailId = searchParams.get('emailId');
  const openSummaryModal = useSummaryStore((s) => s.openSummaryModal);
  const scrollRef = useRef<HTMLDivElement>(null);

  const handleSelectEmail = useCallback((id: string | null) => {
    const newParams = new URLSearchParams(window.location.search);
    if (id) {
      newParams.set('emailId', id);
    } else {
      newParams.delete('emailId');
    }
    const queryString = newParams.toString();
    const url = queryString ? `${pathname}?${queryString}` : pathname;
    window.history.pushState(null, '', url);
  }, [pathname]);

  const handleRowClick = useCallback((email: EmailRowData) => {
    handleSelectEmail(email.id);
  }, [handleSelectEmail]);

  const { data: labelData } = useQuery<{ labels: LabelSummary[] }>({
    queryKey: ['labels'],
    queryFn: async () => {
      const res = await fetch('/api/labels');
      return res.json();
    },
  });

  const label = labelData?.labels?.find((l) => l.id === labelId);

  const {
    data,
    isLoading,
    isLoadingError,
    isFetching,
    isFetchingNextPage,
    isFetchNextPageError,
    hasNextPage,
    fetchNextPage,
    refetch,
  } = useInfiniteQuery<LabelEmailPage>({
    queryKey: ['labelEmails', labelId],
    queryFn: async ({ pageParam, signal }) => {
      const res = await fetch(`/api/labels/${labelId}/emails?page=${pageParam}&limit=20`, { signal });
      if (!res.ok) throw new Error('Failed to fetch labeled emails');
      return res.json();
    },
    initialPageParam: 1,
    getNextPageParam: (page) => page.emails.length === page.limit ? page.page + 1 : undefined,
  });

  const emails = useMemo(() => flattenEmailPages(data?.pages), [data?.pages]);

  return (
    <div className="flex min-w-0 flex-1 h-full overflow-hidden">
      <div className="w-1/3 min-w-[320px] max-w-[480px] h-full flex flex-col bg-white border-r border-gray-200">
        <div className="p-4 border-b border-gray-200 bg-gray-50 flex items-center justify-between">
          <div className="flex items-center space-x-2">
            {label && (
              <div
                className="w-3 h-3 rounded-full"
                style={{ backgroundColor: label.color || undefined }}
              />
            )}
            <h2 className="font-semibold text-gray-900">
              {label ? label.name : 'Loading label...'}
            </h2>
          </div>
          <button
            onClick={() => openSummaryModal(labelId, label?.name)}
            className="px-2.5 py-1 bg-purple-100 hover:bg-purple-200 text-purple-700 text-xs font-semibold rounded-md transition-colors flex items-center space-x-1"
            title="Summarize emails in this label using AI"
          >
            <Sparkles className="w-3.5 h-3.5" />
            <span>AI Summary</span>
          </button>
        </div>
        
        <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto">
          {isLoading ? (
            <EmailListSkeleton />
          ) : isLoadingError ? (
            <div className="p-8 text-center text-sm text-gray-600">
              <p>Could not load emails.</p>
              <button type="button" onClick={() => void refetch()} className="mt-2 font-medium text-accent-700 hover:underline">
                Retry
              </button>
            </div>
          ) : emails.length === 0 ? (
            <div className="p-8 text-center text-gray-500">
              No emails with this label.
            </div>
          ) : (
            <>
              <VirtualEmailRows
                emails={emails}
                scrollRef={scrollRef}
                renderEmail={(email) => (
                  <EmailRow
                    email={email}
                    onClick={handleRowClick}
                    isSelected={selectedEmailId === email.id}
                  />
                )}
              />
              {hasNextPage && (
                <EmailListLoadMore
                  scrollRef={scrollRef}
                  isFetching={isFetching}
                  isFetchingNextPage={isFetchingNextPage}
                  hasError={isFetchNextPageError}
                  fetchNextPage={fetchNextPage}
                />
              )}
            </>
          )}
        </div>
      </div>

      <div className="relative min-h-0 min-w-0 flex-1 h-full bg-white">
        {selectedEmailId ? (
          <LazyEmailViewer
            key={selectedEmailId}
            emailId={selectedEmailId}
            accountId="all"
            onBack={() => handleSelectEmail(null)}
          />
        ) : (
          <div className="flex h-full flex-col items-center justify-center text-gray-500 bg-gray-50/50">
            <p className="text-sm font-medium">Select an item to read</p>
          </div>
        )}
      </div>
    </div>
  );
}

export default function LabelPage({ params }: { params: Promise<{ labelId: string }> }) {
  const { labelId } = use(params);
  return (
    <Suspense fallback={<div className="min-h-0 flex-1 overflow-hidden"><EmailListSkeleton /></div>}>
      <LabelContent key={labelId} labelId={labelId} />
    </Suspense>
  );
}
