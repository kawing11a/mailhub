import type { QueryClient } from '@tanstack/react-query';
import { useAccountStore } from '@/stores/accountStore';

export function refreshMailboxAccountViews(
  queryClient: QueryClient,
  accountId: string,
  isDisabled: boolean
) {
  if (isDisabled) {
    const store = useAccountStore.getState();
    if (store.selectedAccountId === accountId) store.setSelectedAccountId(null);
    queryClient.setQueryData<{ id: string }[]>(['accounts'], (accounts) =>
      accounts?.filter((account) => account.id !== accountId)
    );
  }

  return Promise.all([
    'accounts', 'emails', 'email', 'labelEmails', 'labels', 'search',
    'accountStats', 'new-emails-count',
  ].map((key) => queryClient.invalidateQueries({ queryKey: [key] })));
}
