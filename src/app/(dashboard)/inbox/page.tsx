'use client';

import { Suspense, useCallback } from 'react';
import { useSearchParams, usePathname } from 'next/navigation';
import { EmailList } from '@/components/email/EmailList';
import { EmailListSkeleton } from '@/components/email/EmailSkeletons';
import { LazyEmailViewer } from '@/components/email/LazyEmailViewer';
import { useUIStore } from '@/stores/uiStore';
import clsx from 'clsx';

function InboxContent() {
  const searchParams = useSearchParams();
  const pathname = usePathname();
  const selectedEmailId = searchParams.get('emailId');
  const readingPane = useUIStore((state) => state.readingPane);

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

  if (readingPane === 'off') {
    return (
      <div className="flex min-w-0 flex-1 h-full overflow-hidden relative">
        {selectedEmailId ? (
          <div className="absolute inset-0 z-10 flex min-h-0 min-w-0 flex-col bg-white">
            <LazyEmailViewer
              key={selectedEmailId}
              emailId={selectedEmailId} 
              onBack={() => handleSelectEmail(null)}
            />
          </div>
        ) : (
          <div className="w-full h-full flex flex-col">
            <EmailList
              selectedEmailId={selectedEmailId}
              onSelectEmail={handleSelectEmail}
            />
          </div>
        )}
      </div>
    );
  }

  const isBottomPane = readingPane === 'bottom';

  return (
    <div className={clsx("flex min-w-0 flex-1 h-full overflow-hidden", isBottomPane ? "flex-col" : "")}>
      <div className={clsx(
        "flex flex-col",
        isBottomPane 
          ? (selectedEmailId ? "h-[45%] min-h-[300px]" : "h-full")
          : "w-1/3 min-w-[320px] max-w-[480px] h-full"
      )}>
        <EmailList
          selectedEmailId={selectedEmailId}
          onSelectEmail={handleSelectEmail}
        />
      </div>
      <div className={clsx(
        "relative min-h-0 min-w-0 bg-white",
        isBottomPane ? "flex-1 border-t border-gray-200" : "flex-1 h-full border-l border-gray-200"
      )}>
        {selectedEmailId ? (
          <LazyEmailViewer
            key={selectedEmailId}
            emailId={selectedEmailId} 
            onBack={() => handleSelectEmail(null)}
          />
        ) : (
          <div className="flex h-full flex-col items-center justify-center text-gray-500 bg-gray-50/50">
            <div className="w-16 h-16 bg-white rounded-full flex items-center justify-center mb-4 shadow-sm border border-gray-100">
              <svg className="w-8 h-8 text-gray-300" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M3 8l7.89 5.26a2 2 0 002.22 0L21 8M5 19h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z" />
              </svg>
            </div>
            <p className="text-sm font-medium">Select an item to read</p>
          </div>
        )}
      </div>
    </div>
  );
}

export default function InboxPage() {
  return (
    <Suspense fallback={<div className="min-h-0 flex-1 overflow-hidden"><EmailListSkeleton /></div>}>
      <InboxContent />
    </Suspense>
  );
}
