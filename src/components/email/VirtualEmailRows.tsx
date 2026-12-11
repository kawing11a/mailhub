'use client';

import { defaultRangeExtractor, useVirtualizer, type Range } from '@tanstack/react-virtual';
import { useCallback, useMemo, useState, type ReactNode, type RefObject } from 'react';
import { useUIStore } from '@/stores/uiStore';

interface VirtualEmailRowsProps<Email extends { id: string }> {
  emails: Email[];
  scrollRef: RefObject<HTMLDivElement | null>;
  renderEmail: (email: Email) => ReactNode;
}

export function VirtualEmailRows<Email extends { id: string }>({
  emails, scrollRef, renderEmail,
}: VirtualEmailRowsProps<Email>) {
  const density = useUIStore((state) => state.density);
  const [focusedEmailId, setFocusedEmailId] = useState<string | null>(null);
  const focusedIndex = useMemo(
    () => focusedEmailId === null ? -1 : emails.findIndex((email) => email.id === focusedEmailId),
    [emails, focusedEmailId],
  );
  const rangeExtractor = useCallback((range: Range) => {
    const indexes = defaultRangeExtractor(range);
    // Keep a focused action mounted when the user scrolls it out of view.
    if (focusedIndex >= 0 && !indexes.includes(focusedIndex)) {
      indexes.push(focusedIndex);
      indexes.sort((a, b) => a - b);
    }
    return indexes;
  }, [focusedIndex]);
  const getItemKey = useCallback((index: number) => emails[index].id, [emails]);
  const estimateSize = useCallback(() => density === 'density-compact' ? 59 : 75, [density]);

  // eslint-disable-next-line react-hooks/incompatible-library -- The virtualizer stays local to this component.
  const virtualizer = useVirtualizer({
    count: emails.length,
    getScrollElement: () => scrollRef.current,
    getItemKey,
    estimateSize,
    overscan: 5,
    rangeExtractor,
  });

  return (
    <div
      className="relative"
      style={{ height: virtualizer.getTotalSize() }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocusedEmailId(null);
      }}
    >
      {virtualizer.getVirtualItems().map((row) => {
        const email = emails[row.index];
        return (
          <div
            key={row.key}
            ref={virtualizer.measureElement}
            data-index={row.index}
            className="absolute inset-x-0"
            style={{ top: row.start }}
            onFocus={() => setFocusedEmailId(email.id)}
          >
            {renderEmail(email)}
          </div>
        );
      })}
    </div>
  );
}
