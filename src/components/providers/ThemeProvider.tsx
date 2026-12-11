'use client';

import { useEffect } from 'react';
import { useUIStore } from '@/stores/uiStore';

export function ThemeProvider({ children }: { children: React.ReactNode }) {
  const theme = useUIStore((state) => state.theme);
  const density = useUIStore((state) => state.density);
  useEffect(() => {
    // Remove any existing theme and density classes
    const classes = document.body.className.split(' ');
    const newClasses = classes.filter(
      (c) => !c.startsWith('theme-') && !c.startsWith('density-')
    );

    // Add current theme and density
    newClasses.push(theme);
    newClasses.push(density);

    document.body.className = newClasses.join(' ').trim();
  }, [theme, density]);

  // Render children immediately to avoid hydration mismatch, but body class updates via useEffect
  return <>{children}</>;
}
