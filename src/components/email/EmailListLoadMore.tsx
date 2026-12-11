'use client';

import { useCallback, useEffect, useRef, type RefObject } from 'react';
import { EmailListSkeleton } from './EmailSkeletons';

interface EmailListLoadMoreProps {
  scrollRef: RefObject<HTMLDivElement | null>;
  isFetching: boolean;
  isFetchingNextPage: boolean;
  hasError: boolean;
  fetchNextPage: (options: { cancelRefetch: boolean }) => Promise<unknown>;
}

export function EmailListLoadMore({
  scrollRef, isFetching, isFetchingNextPage, hasError, fetchNextPage,
}: EmailListLoadMoreProps) {
  const sentinelRef = useRef<HTMLDivElement>(null);
  const loadMore = useCallback(() => {
    if (!isFetching) void fetchNextPage({ cancelRefetch: false });
  }, [fetchNextPage, isFetching]);

  useEffect(() => {
    const root = scrollRef.current;
    const sentinel = sentinelRef.current;
    if (!root || !sentinel || isFetching || hasError || typeof IntersectionObserver === 'undefined') return;

    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) loadMore();
    }, { root, rootMargin: '0px 0px 240px 0px' });
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [hasError, isFetching, loadMore, scrollRef]);

  return (
    <div ref={sentinelRef}>
      {isFetchingNextPage ? (
        <EmailListSkeleton more />
      ) : (
        <div className="p-3 text-center">
          <button
            type="button"
            onClick={loadMore}
            disabled={isFetching}
            className="rounded px-3 py-1.5 text-sm font-medium text-accent-700 hover:bg-accent-50 disabled:opacity-50"
          >
            {hasError ? 'Retry loading more emails' : 'Load more emails'}
          </button>
        </div>
      )}
    </div>
  );
}
