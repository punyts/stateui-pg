import { NamespaceUiInstanceRepository, userStateAddress } from '@punyts/statenet/stateui';
import type { OwnerNames, UiInstanceRepository } from '@punyts/statenet/stateui';
import { PgEpochStorage } from '@punyts/statenet-pg';
import type { Database, Queryable } from '@punyts/statenet-pg';

/**
 * One person's instances in a workspace's apps, read and written inside a transaction that is already open (a test's
 * arrangement): each write is part of it, and goes past the owner node
 */
export function txInstances(tx: Queryable, workspaceId: string, person: string, owners?: OwnerNames): UiInstanceRepository {
    const within = { transaction: ((work: (inner: Queryable) => Promise<unknown>) => work(tx)) as Database['transaction'] };
    return new NamespaceUiInstanceRepository(new PgEpochStorage(within, () => workspaceId), (appId) => userStateAddress(person, appId, owners));
}
