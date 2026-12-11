'use client';

import { useUIStore } from '@/stores/uiStore';

export function EmailListSkeleton({ more = false }: { more?: boolean }) {
  const showAvatars = useUIStore((state) => state.showAvatars);

  return (
    <div role="status">
      <span className="sr-only">{more ? 'Loading more emails' : 'Loading emails'}</span>
      <div aria-hidden="true">
        {Array.from({ length: more ? 3 : 8 }, (_, index) => (
          <div key={index} className="flex items-center gap-3 border-b border-gray-100 bg-white px-[var(--spacing-density-col)] py-[var(--spacing-density-row)]">
            {showAvatars && <div className="size-8 shrink-0 rounded-full bg-accent-100" />}
            <div className="min-w-0 flex-1 space-y-0.5">
              <div className="flex h-5 items-center justify-between gap-4">
                <div className="h-3 w-2/5 rounded bg-gray-200" />
                <div className="h-2.5 w-10 shrink-0 rounded bg-gray-100" />
              </div>
              <div className="flex h-5 items-center">
                <div className="h-3 w-4/5 rounded bg-gray-100" />
              </div>
            </div>
            <div className="size-4 shrink-0 rounded bg-gray-100" />
          </div>
        ))}
      </div>
    </div>
  );
}

export function EmailBodySkeleton() {
  return (
    <div aria-hidden="true" className="max-w-2xl space-y-3">
      <div className="h-3 w-3/4 rounded bg-gray-200" />
      <div className="h-3 w-full rounded bg-gray-100" />
      <div className="h-3 w-11/12 rounded bg-gray-100" />
      <div className="h-3 w-1/2 rounded bg-gray-100" />
      <div className="mt-7 h-3 w-2/3 rounded bg-gray-200" />
      <div className="h-3 w-5/6 rounded bg-gray-100" />
    </div>
  );
}

export function EmailContentSkeleton() {
  return (
    <div role="status" className="h-full bg-white">
      <span className="sr-only">Loading email content</span>
      <div aria-hidden="true" className="space-y-4 border-b border-gray-100 p-6">
        <div className="h-5 w-2/3 max-w-96 rounded bg-gray-200" />
        <div className="flex items-center gap-3">
          <div className="size-10 shrink-0 rounded-full bg-accent-100" />
          <div className="w-1/2 max-w-60 space-y-2">
            <div className="h-3 w-2/3 rounded bg-gray-200" />
            <div className="h-2.5 w-full rounded bg-gray-100" />
          </div>
        </div>
      </div>
      <div className="p-6">
        <EmailBodySkeleton />
      </div>
    </div>
  );
}
