jest.mock('@/lib/db/prisma', () => ({
  prisma: {
    emailAccount: {
      findUnique: jest.fn(),
      update: jest.fn(),
    },
  },
}));

jest.mock('@/lib/crypto', () => ({
  decrypt: jest.fn(() => 'secret'),
  encrypt: jest.fn(),
}));

jest.mock('@/lib/network/outbound-host', () => ({
  resolveSafeOutboundHost: jest.fn(),
}));

jest.mock('imapflow', () => ({ ImapFlow: jest.fn() }));
jest.mock('@/lib/redis', () => ({ redis: { publish: jest.fn() } }));
jest.mock('@/lib/queue/client', () => ({ searchQueue: { add: jest.fn() } }));
jest.mock('@/lib/ai/spam-checker', () => ({ checkIsHighRisk: jest.fn() }));
jest.mock('@/lib/rules/engine', () => ({ processRulesForNewEmail: jest.fn() }));

import { imapManager, withImapConnection } from '@/lib/imap/connection-manager';
import { prisma } from '@/lib/db/prisma';
import { resolveSafeOutboundHost } from '@/lib/network/outbound-host';
import { ImapFlow } from 'imapflow';

const unsafeAccount = {
  id: 'account-1',
  organizationId: 'org-1',
  emailAddress: 'user@example.com',
  provider: 'imap',
  imapHost: 'imap.internal',
  imapPort: 993,
  imapSecure: true,
  username: 'user@example.com',
  passwordEncrypted: 'encrypted',
  oauthAccessToken: null,
  oauthRefreshToken: null,
  oauthTokenExpiry: null,
  oauthProvider: null,
};

describe('IMAP worker connection SSRF guard', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (resolveSafeOutboundHost as jest.Mock).mockRejectedValue(
      new Error('imap.internal resolves to a non-public address')
    );
  });

  it('blocks short-lived provider connections before constructing ImapFlow', async () => {
    (prisma.emailAccount.findUnique as jest.Mock).mockResolvedValue(unsafeAccount);

    await expect(
      withImapConnection('account-1', async () => 'never')
    ).resolves.toBeNull();
    expect(ImapFlow).not.toHaveBeenCalled();
  });

  it('blocks pooled worker initialization before constructing ImapFlow', async () => {
    await expect(
      imapManager.initializeAccount(
        unsafeAccount as unknown as Parameters<typeof imapManager.initializeAccount>[0]
      )
    ).rejects.toThrow(
      'resolves to a non-public address'
    );
    expect(ImapFlow).not.toHaveBeenCalled();
  });
});

it('handles socket error events on short-lived IMAP connections', async () => {
  const { ImapFlow: RealImapFlow } = jest.requireActual<typeof import('imapflow')>('imapflow');
  const client = new RealImapFlow({ host: 'imap.example.com', port: 993, logger: false });
  jest.spyOn(client, 'connect').mockResolvedValue(undefined);
  const logout = jest.spyOn(client, 'logout').mockResolvedValue(undefined);
  jest.mocked(ImapFlow).mockImplementationOnce(() => client);
  jest.mocked(resolveSafeOutboundHost).mockResolvedValueOnce({
    address: '93.184.215.14',
    family: 4,
    servername: 'imap.example.com',
  });
  jest.mocked(prisma.emailAccount.findUnique).mockResolvedValueOnce(
    unsafeAccount as unknown as Parameters<typeof imapManager.initializeAccount>[0]
  );
  const timeout = new Error('read ETIMEDOUT');

  const operation = withImapConnection('account-1', async (connection) => {
    expect(() => connection.emit('error', timeout)).not.toThrow();
    throw timeout;
  }, { propagateErrors: true });

  await expect(operation).rejects.toBe(timeout);
  expect(logout).toHaveBeenCalledTimes(1);
});
