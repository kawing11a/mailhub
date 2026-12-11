jest.mock('@/lib/auth/middleware', () => ({
  authenticate: jest.fn(),
  apiResponse: (data: unknown, status = 200) => Response.json(data, { status }),
  apiError: (error: string, status = 400) => Response.json({ error }, { status }),
}));

jest.mock('@/lib/db/prisma', () => ({
  prisma: { emailAccount: { findFirst: jest.fn(), updateManyAndReturn: jest.fn(), updateMany: jest.fn() } },
}));

jest.mock('@/lib/queue/client', () => ({ enqueueInitialSync: jest.fn() }));
jest.mock('@/lib/redis', () => ({ redis: { publish: jest.fn().mockResolvedValue(0) } }));

import { NextRequest } from 'next/server';
import { PATCH } from '@/app/api/accounts/[id]/route';
import { authenticate } from '@/lib/auth/middleware';
import { prisma } from '@/lib/db/prisma';
import { enqueueInitialSync } from '@/lib/queue/client';

const owner = { userId: 'owner', organizationId: 'org', role: 'member' };
const account = {
  id: 'account', ownerUserId: owner.userId, organizationId: owner.organizationId,
  isActive: true, isDisabled: false, authError: null, syncGeneration: 0, workerPartition: 'worker-1',
};

function changeStatus(isDisabled: boolean) {
  return PATCH(new NextRequest('http://localhost/api/accounts/account', {
    method: 'PATCH',
    body: JSON.stringify({ isDisabled }),
  }), { params: Promise.resolve({ id: account.id }) });
}

beforeEach(() => {
  jest.clearAllMocks();
  (authenticate as jest.Mock).mockResolvedValue(owner);
  (prisma.emailAccount.findFirst as jest.Mock).mockResolvedValue(account);
  (prisma.emailAccount.updateManyAndReturn as jest.Mock).mockResolvedValue([]);
  (prisma.emailAccount.updateMany as jest.Mock).mockResolvedValue({ count: 1 });
  (enqueueInitialSync as jest.Mock).mockResolvedValue(undefined);
});

it('lets an owner hide the account without queuing a mail fetch', async () => {
  (prisma.emailAccount.updateManyAndReturn as jest.Mock).mockResolvedValueOnce([
    { ...account, isDisabled: true, syncGeneration: 1 },
  ]);

  const response = await changeStatus(true);

  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ id: account.id, isDisabled: true, isActive: true });
  expect(enqueueInitialSync).not.toHaveBeenCalled();
});

it('queues the same initial sync on the stored partition when re-enabling', async () => {
  (prisma.emailAccount.findFirst as jest.Mock).mockResolvedValueOnce({ ...account, isDisabled: true, syncGeneration: 1 });
  const enabled = { ...account, syncGeneration: 2 };
  (prisma.emailAccount.updateManyAndReturn as jest.Mock).mockResolvedValueOnce([enabled]);

  const response = await changeStatus(false);

  expect(response.status).toBe(200);
  expect(enqueueInitialSync).toHaveBeenCalledTimes(1);
  expect(enqueueInitialSync).toHaveBeenCalledWith(enabled, { lifo: true });
});

it('does not let a shared member change the account status', async () => {
  (authenticate as jest.Mock).mockResolvedValueOnce({ ...owner, userId: 'shared-member' });

  expect((await changeStatus(true)).status).toBe(403);
  expect(prisma.emailAccount.updateManyAndReturn).not.toHaveBeenCalled();
});

it('allows retry after enqueueing fails without reverting a newer change', async () => {
  (prisma.emailAccount.findFirst as jest.Mock).mockResolvedValueOnce({ ...account, isDisabled: true, syncGeneration: 1 });
  (prisma.emailAccount.updateManyAndReturn as jest.Mock).mockResolvedValueOnce([{ ...account, syncGeneration: 2 }]);
  (enqueueInitialSync as jest.Mock).mockRejectedValueOnce(new Error('Queue unavailable'));

  expect((await changeStatus(false)).status).toBe(503);
  expect(prisma.emailAccount.updateMany).toHaveBeenCalledWith(expect.objectContaining({
    where: expect.objectContaining({ id: account.id, syncGeneration: 2 }),
    data: expect.objectContaining({ isDisabled: true, syncGeneration: { increment: 1 } }),
  }));
});
