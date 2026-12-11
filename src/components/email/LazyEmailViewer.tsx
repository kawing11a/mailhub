'use client';

import { lazy, Suspense, type ComponentProps } from 'react';
import { EmailContentSkeleton } from './EmailSkeletons';

const EmailViewer = lazy(
  () => import('./EmailViewer').then((module) => ({ default: module.EmailViewer })),
);

export function LazyEmailViewer(props: ComponentProps<typeof EmailViewer>) {
  return (
    <Suspense fallback={<EmailContentSkeleton />}>
      <EmailViewer {...props} />
    </Suspense>
  );
}
