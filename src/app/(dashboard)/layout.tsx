'use client';

import { Suspense, useEffect } from 'react';
import { Sidebar } from '@/components/sidebar/Sidebar';
import { ComposeModal } from '@/components/email/ComposeModal';
import { useSSE } from '@/hooks/useSSE';

import { SearchModal } from '@/components/search/SearchModal';
import { AllAccountsModal } from '@/components/accounts/AllAccountsModal';
import { FloatingSummaryWidget } from '@/components/labels/floating-summary-widget';
import { SummarizeLabelModal } from '@/components/labels/summarize-label-modal';
import { ShortcutProvider } from '@/components/providers/ShortcutProvider';
import { Menu } from 'lucide-react';
import { useUIStore } from '@/stores/uiStore';
import { Toaster, useToasterStore, toast } from 'react-hot-toast';

import { ThemeProvider } from '@/components/providers/ThemeProvider';
import Image from 'next/image';

export default function DashboardLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  // Initialize SSE connection globally for the dashboard
  useSSE();
  const setMobileSidebarOpen = useUIStore((state) => state.setMobileSidebarOpen);

  return (
    <ThemeProvider>
      <ShortcutProvider>
        <div className="mail-surface flex h-screen overflow-hidden">
        {/* Mobile header (only visible on small screens) */}
        <div className="mail-surface mail-rule md:hidden fixed top-0 left-0 right-0 h-14 border-b z-30 flex items-center px-4">
          <button 
            onClick={() => setMobileSidebarOpen(true)}
            className="p-2 -ml-2 text-gray-500 hover:text-gray-700"
          >
            <Menu className="h-6 w-6" />
          </button>
          <div className="ml-2 flex items-center">
            <Image src="/logo-transparent.png" alt="MailHub Logo" width={40} height={40} className="h-10 w-auto object-contain -ml-2" />
          </div>
        </div>

        <div className="hidden md:flex h-full">
          <Suspense fallback={<div className="ledger-surface mail-rule w-64 border-r h-full" />}>
            <Sidebar />
          </Suspense>
        </div>

        {/* Mobile Sidebar overlay */}
        <MobileSidebarOverlay />

        <main className="flex-1 flex flex-col min-w-0 overflow-hidden pt-14 md:pt-0">
          {children}
        </main>
        
        <ComposeModal />
        <SearchModal />
        <AllAccountsModal />
        <SummarizeLabelModal />
        <FloatingSummaryWidget />
        <ToastLimit />
        <Toaster position="bottom-right" />
        </div>
      </ShortcutProvider>
    </ThemeProvider>
  );
}

function MobileSidebarOverlay() {
  const isMobileSidebarOpen = useUIStore((state) => state.isMobileSidebarOpen);
  const setMobileSidebarOpen = useUIStore((state) => state.setMobileSidebarOpen);
  
  if (!isMobileSidebarOpen) return null;

  return (
    <div className="md:hidden fixed inset-0 z-40 flex">
      <div 
        className="fixed inset-0 bg-gray-900/50"
        onClick={() => setMobileSidebarOpen(false)}
      />
      <div className="mail-surface mail-float relative w-64 max-w-sm h-full">
        <Sidebar />
      </div>
    </div>
  );
}

function ToastLimit() {
  const { toasts } = useToasterStore();

  useEffect(() => {
    toasts
      .filter((t) => t.visible)
      .filter((_, i) => i >= 3)
      .forEach((t) => toast.dismiss(t.id));
  }, [toasts]);

  return null;
}
