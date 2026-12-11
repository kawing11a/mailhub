'use client';

import { useState, useEffect } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Loader2, Plus, Mail, RefreshCw, Trash2, Settings, AlertTriangle } from 'lucide-react';
import { format } from 'date-fns';
import { AddAccountModal } from '@/components/settings/AddAccountModal';
import { EditAccountModal, type EditableAccount } from '@/components/settings/EditAccountModal';
import { ManageAccountAccessModal } from '@/components/settings/ManageAccountAccessModal';
import { useSearchParams, useRouter } from 'next/navigation';
import { useAccountStore } from '@/stores/accountStore';
import { refreshMailboxAccountViews } from '@/lib/email/account-view-cache';
import toast from 'react-hot-toast';
import type { EmailAccount } from '@prisma/client';

type AccountWithPermissions = EmailAccount & { canManageAccess?: boolean };

import { Suspense } from 'react';

function EmailAccountsContent() {
  const [isAddModalOpen, setIsAddModalOpen] = useState(false);
  const [editingAccount, setEditingAccount] = useState<EditableAccount | null>(null);
  const [activeTab, setActiveTab] = useState<string>('');
  const queryClient = useQueryClient();
  const searchParams = useSearchParams();
  const router = useRouter();
  const [sharingAccountId, setSharingAccountId] = useState<string | null>(() =>
    searchParams.get('share') === '1' ? searchParams.get('accountId') : null
  );
  const setSelectedAccountId = useAccountStore((s) => s.setSelectedAccountId);

  const handleAccountClick = (accountId: string) => {
    setSelectedAccountId(accountId);
    router.push(`/inbox?accountId=${accountId}`);
  };

  /* eslint-disable react-hooks/set-state-in-effect -- preserve OAuth and direct-share callback behavior */
  useEffect(() => {
    const error = searchParams.get('error');
    const success = searchParams.get('success');
    const accountId = searchParams.get('accountId');
    const share = searchParams.get('share');

    if (error) {
      toast.error(`OAuth Error: ${error.replace(/_/g, ' ')}`);
      router.replace('/settings/accounts');
    } else if (success === 'true') {
      toast.success('Account successfully connected!');
      if (share === '1' && accountId) {
        setSharingAccountId(accountId);
      }
      router.replace('/settings/accounts');
    } else if (share === '1' && accountId) {
      setSharingAccountId(accountId);
      router.replace('/settings/accounts');
    }
  }, [searchParams, router]);
  /* eslint-enable react-hooks/set-state-in-effect */

  const { data, isLoading: isLoadingAccounts } = useQuery({
    queryKey: ['accounts', 'settings'],
    queryFn: async () => {
      const res = await fetch('/api/accounts?includeDisabled=true');
      if (!res.ok) throw new Error('Failed to fetch accounts');
      return res.json();
    },
  });

  const { data: authData, isLoading: isLoadingAuth } = useQuery({
    queryKey: ['auth-me'],
    queryFn: async () => {
      const res = await fetch('/api/auth/me');
      if (!res.ok) throw new Error('Failed to fetch auth info');
      return res.json();
    },
  });

  const isLoading = isLoadingAccounts || isLoadingAuth;

  const deleteMutation = useMutation({
    mutationFn: async (id: string) => {
      const res = await fetch(`/api/accounts/${id}`, { method: 'DELETE' });
      if (!res.ok) throw new Error('Failed to delete account');
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['accounts'] });
    },
  });

  const statusMutation = useMutation({
    mutationFn: async ({ id, isDisabled }: { id: string; isDisabled: boolean }): Promise<
      Pick<EmailAccount, 'id' | 'isDisabled' | 'isActive'>
    > => {
      const res = await fetch(`/api/accounts/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ isDisabled }),
      });
      const result = await res.json();
      if (!res.ok) throw new Error(result.error || 'Could not change account status.');
      return result;
    },
    onSuccess: (result) => {
      queryClient.setQueryData<AccountWithPermissions[]>(['accounts', 'settings'], (current) =>
        current?.map((account) => account.id === result.id ? { ...account, ...result } : account)
      );
      void refreshMailboxAccountViews(queryClient, result.id, result.isDisabled);
      toast.success(result.isDisabled ? 'Email account disabled.' : 'Email account enabled. Sync queued.');
    },
    onError: (error) => {
      void queryClient.invalidateQueries({ queryKey: ['accounts'] });
      toast.error(error.message);
    },
  });

  const accounts: AccountWithPermissions[] = Array.isArray(data) ? data : [];

  const groupedAccounts = accounts.reduce<Record<string, AccountWithPermissions[]>>((acc, account) => {
    let provider = account.provider || 'Other';
    if (provider.toLowerCase() === 'google') provider = 'Google / Gmail';
    else if (provider.toLowerCase() === 'microsoft') provider = 'Microsoft / Outlook';
    else if (provider.toLowerCase() === 'imap') provider = 'Custom IMAP/SMTP';
    
    if (!acc[provider]) {
      acc[provider] = [];
    }
    acc[provider].push(account);
    return acc;
  }, {});

  const providers = Object.keys(groupedAccounts);
  const currentTab = activeTab && providers.includes(activeTab) ? activeTab : (providers[0] || '');
  const providerAccounts = groupedAccounts[currentTab] || [];

  return (
    <div>
      <div className="flex items-center justify-between mb-8">
        <div>
          <h1 className="app-title text-2xl font-semibold">Email Accounts</h1>
          <p className="text-sm text-gray-500 mt-1">
            Connect and manage email accounts for your organization.
          </p>
        </div>
        {(authData?.role === 'admin' || authData?.role === 'member') && (
          <button 
            onClick={() => setIsAddModalOpen(true)}
            className="flex items-center space-x-2 bg-accent-600 hover:bg-accent-700 text-white px-4 py-2 rounded-md font-medium transition-colors shadow-sm text-sm"
          >
            <Plus className="w-4 h-4" />
            <span>Connect Account</span>
          </button>
        )}
      </div>

      {isLoading ? (
        <div className="bg-white border border-gray-200 rounded-lg shadow-sm overflow-hidden flex justify-center p-12">
          <Loader2 className="w-8 h-8 animate-spin text-gray-400" />
        </div>
      ) : accounts.length === 0 ? (
        <div className="bg-white border border-gray-200 rounded-lg shadow-sm overflow-hidden p-12 text-center">
          <div className="w-12 h-12 rounded-full bg-gray-100 flex items-center justify-center mx-auto mb-4">
            <Mail className="w-6 h-6 text-gray-400" />
          </div>
          <h3 className="text-lg font-medium text-gray-900">No accounts connected</h3>
          <p className="mt-1 text-sm text-gray-500 max-w-sm mx-auto">
            {authData?.role === 'admin' 
              ? 'Get started by connecting an IMAP email account to start receiving and sending emails.'
              : 'Connect an account to get started. You can share access with teammates after it connects.'}
          </p>
          {(authData?.role === 'admin' || authData?.role === 'member') && (
            <button
              onClick={() => setIsAddModalOpen(true)}
              className="mt-6 inline-flex items-center space-x-2 bg-accent-600 hover:bg-accent-700 text-white px-4 py-2 rounded-md font-medium transition-colors shadow-sm text-sm"
            >
              <Plus className="w-4 h-4" />
              <span>Connect Account</span>
            </button>
          )}
        </div>
      ) : (
        <div>
          <div className="border-b border-gray-200 mb-6">
            <nav className="-mb-px flex space-x-8 overflow-x-auto">
              {providers.map((provider) => (
                <button
                  key={provider}
                  onClick={() => setActiveTab(provider)}
                  className={`
                    whitespace-nowrap pb-4 px-1 border-b-2 font-medium text-sm capitalize transition-colors
                    ${currentTab === provider
                      ? 'border-accent-500 text-accent-600'
                      : 'border-transparent text-gray-500 hover:text-gray-700 hover:border-gray-300'
                    }
                  `}
                >
                  {provider} <span className="ml-2 text-xs px-2 py-0.5 rounded-full bg-gray-100 text-gray-600">{groupedAccounts[provider].length}</span>
                </button>
              ))}
            </nav>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            {providerAccounts.map((account) => (
              <div 
                key={account.id} 
                className={`bg-white border border-gray-200 rounded-xl shadow-sm p-4 flex flex-col ${account.isDisabled ? '' : 'transition-all duration-200 hover:border-accent-300 hover:shadow-md cursor-pointer group'}`}
                onClick={account.isDisabled ? undefined : () => handleAccountClick(account.id)}
              >
                <div className="flex justify-between items-start mb-4">
                  <div className="flex items-center space-x-3 overflow-hidden">
                    <div 
                      className="flex-shrink-0 h-10 w-10 rounded-full flex items-center justify-center text-white font-medium shadow-sm"
                      style={{ backgroundColor: account.color || '#3B82F6' }}
                    >
                      {account.avatarInitials || account.label.substring(0, 2).toUpperCase()}
                    </div>
                    <div className="min-w-0">
                      <h3 className="text-sm font-semibold text-gray-900 group-hover:text-accent-600 transition-colors truncate" title={account.label}>{account.label}</h3>
                      <p className="text-xs text-gray-500 truncate" title={account.emailAddress}>{account.emailAddress}</p>
                    </div>
                  </div>
                  
                  <div className="flex items-center space-x-1 ml-2">
                    {account.canManageAccess && (
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          setSharingAccountId(account.id);
                        }}
                        className="text-gray-400 hover:text-accent-600 p-1.5 rounded-md hover:bg-accent-50 transition-colors flex-shrink-0"
                        title="Manage Access"
                      >
                        <span className="text-xs font-semibold">Manage Access</span>
                      </button>
                    )}
                    {authData?.role === 'admin' && (
                      <button 
                        onClick={(e) => {
                          e.stopPropagation();
                          setEditingAccount(account);
                        }}
                        className="text-gray-400 hover:text-gray-600 p-1.5 rounded-md hover:bg-gray-100 transition-colors flex-shrink-0"
                        title="Edit Account Settings"
                      >
                        <Settings className="w-4 h-4" />
                      </button>
                    )}
                    {authData?.role === 'admin' && (
                      <button 
                        onClick={(e) => {
                          e.stopPropagation();
                          if (confirm('Are you sure you want to disconnect this account? All synchronized emails will be deleted from the system.')) {
                            deleteMutation.mutate(account.id);
                          }
                        }}
                        disabled={deleteMutation.isPending && deleteMutation.variables === account.id}
                        className="text-gray-400 hover:text-red-500 p-1.5 rounded-md hover:bg-red-50 transition-colors disabled:opacity-50 flex-shrink-0"
                        title="Disconnect"
                      >
                        {deleteMutation.isPending && deleteMutation.variables === account.id ? (
                          <Loader2 className="w-4 h-4 animate-spin" />
                        ) : (
                          <Trash2 className="w-4 h-4" />
                        )}
                      </button>
                    )}
                  </div>
                </div>
                
                <div className="mt-auto pt-4 border-t border-gray-100 flex items-center justify-between">
                  <div className="flex items-center space-x-2">
                    <span className={`px-2.5 py-0.5 inline-flex text-[10px] uppercase leading-5 font-bold rounded-full ${account.isDisabled ? 'bg-gray-100 text-gray-600' : account.isActive ? 'bg-green-100 text-green-700' : 'bg-red-100 text-red-700'}`}>
                      {account.isDisabled ? 'Disabled' : account.isActive ? 'Active' : 'Inactive'}
                    </span>
                    {authData?.role === 'admin' && account.canManageAccess && !account.isActive && (
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          setEditingAccount(account);
                        }}
                        className="text-xs font-semibold text-rose-700 bg-rose-50 hover:bg-rose-100 border border-rose-200 px-2.5 py-0.5 rounded-md transition-colors"
                      >
                        Reauthorize
                      </button>
                    )}
                    {account.authError && (
                      <span className="flex items-center text-red-600 text-xs font-medium" title={account.authError}>
                        <AlertTriangle className="w-3.5 h-3.5 mr-1" />
                        Auth Error
                      </span>
                    )}
                  </div>
                  
                  <div className="flex items-center space-x-3">
                    <div className="flex items-center space-x-1.5 text-xs text-gray-500" title="Last Synced">
                      <RefreshCw className="w-3.5 h-3.5" />
                      <span>{account.lastSyncedAt ? format(new Date(account.lastSyncedAt), 'MMM d, HH:mm') : 'Never'}</span>
                    </div>

                    {account.canManageAccess && (
                      <button
                        type="button"
                        onClick={(event) => {
                          event.stopPropagation();
                          statusMutation.mutate({ id: account.id, isDisabled: !account.isDisabled });
                        }}
                        disabled={statusMutation.isPending}
                        className="rounded-md border border-gray-200 px-2 py-1 text-xs font-medium text-gray-700 hover:bg-gray-100 disabled:opacity-50"
                      >
                        {account.isDisabled ? 'Enable' : 'Disable'}
                      </button>
                    )}
                    {!account.isDisabled && (
                      <button
                        type="button"
                        onClick={(event) => {
                          event.stopPropagation();
                          handleAccountClick(account.id);
                        }}
                        className="text-xs font-medium text-accent-600 hover:text-accent-700 bg-accent-50 hover:bg-accent-100 border border-accent-200 px-2 py-1 rounded-md transition-colors inline-flex items-center space-x-1"
                        title="View Inbox"
                      >
                        <Mail className="w-3 h-3" />
                        <span>Inbox</span>
                      </button>
                    )}
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      <AddAccountModal 
        isOpen={isAddModalOpen} 
        onClose={() => setIsAddModalOpen(false)}
        onAccountCreated={(accountId) => setSharingAccountId(accountId)}
      />

      <EditAccountModal
        isOpen={!!editingAccount}
        account={editingAccount}
        onClose={() => setEditingAccount(null)}
      />

      <ManageAccountAccessModal
        isOpen={!!sharingAccountId}
        accountId={sharingAccountId}
        onClose={() => setSharingAccountId(null)}
      />
    </div>
  );
}

export default function EmailAccountsPage() {
  return (
    <Suspense fallback={
      <div className="flex justify-center p-12">
        <Loader2 className="w-8 h-8 animate-spin text-gray-400" />
      </div>
    }>
      <EmailAccountsContent />
    </Suspense>
  );
}
