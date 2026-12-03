import type { PreviewBrowser } from '@punyts/statenet/stateui';
import type { TestDatabase } from '@punyts/statenet-pg/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { edgeTestDatabase } from '../testing/testDb.js';
import { startPgEdge } from '../backend.js';
import type { RunningPgEdge } from '../backend.js';

/** No headless browser: these tests never preview */
const noBrowser: PreviewBrowser = {
    open: async () => ({ rendered: false }),
    screenshot: async () => {
        throw new Error('no browser in this test');
    },
    interact: async () => {
        throw new Error('no browser in this test');
    },
    rendered: async () => {
        throw new Error('no browser in this test');
    },
    closePage: async () => undefined,
    close: async () => undefined
};

interface Layer {
    readonly id: string;
    readonly kind: string;
    readonly ownerName?: string;
    readonly path?: string;
    readonly write?: boolean;
    readonly ended?: boolean;
}
interface Mounts {
    readonly layers: Layer[];
    readonly mountable: Array<{ grant: string; ownerName: string; path: string; write: boolean }>;
    readonly max: number;
}

interface Branches {
    readonly people: Array<{ id: string; name: string }>;
    readonly branches: Array<{ id: string; person: string; personName: string; path: string; write: boolean }>;
}

/** The editor's Mounts sheet over HTTP (docs/design/instance-layers-and-history.md, "Mounts") */
describe('Mounts over HTTP', () => {
    let database: TestDatabase;
    let magnetic: RunningPgEdge;
    let alice: string;
    let bob: string;
    let bobId: string;
    let orgId: string;
    let appId: string;

    const send = (path: string, cookie: string, method: string, body?: unknown): Promise<Response> =>
        fetch(`${magnetic.origin}${path}`, {
            method,
            redirect: 'manual',
            headers: { Cookie: cookie, Origin: magnetic.origin, 'Content-Type': 'application/json', Accept: 'application/json' },
            ...(body !== undefined && { body: JSON.stringify(body) })
        });
    const signIn = async (user: string): Promise<string> => {
        const response = await fetch(`${magnetic.origin}/signin/dev`, { method: 'POST', redirect: 'manual', headers: { Origin: magnetic.origin, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ user }).toString() });
        return (response.headers.get('set-cookie') ?? '').split(';')[0] as string;
    };
    const mounts = async (cookie = alice): Promise<Mounts> => (await (await send(`/edit/${appId}/mounts`, cookie, 'GET')).json()) as Mounts;
    const share = async (prefix: string, rights: string[]): Promise<string> =>
        ((await (await send('/grants', bob, 'POST', { subject: (await magnetic.sessions.find(alice.split('=')[1] as string))?.userId, address: `${bobId}/instance/${appId}`, prefix, rights })).json()) as { id: string }).id;

    beforeAll(async () => {
        database = await edgeTestDatabase();
        magnetic = await startPgEdge({ database: database.db, host: '127.0.0.1', port: 0, report: { info: () => undefined }, devUsers: ['alice', 'bob'], starter: 'none', browser: noBrowser, secretKey: 'a test secret key of some length' });
        [alice, bob] = [await signIn('alice'), await signIn('bob')];
        bobId = (await magnetic.sessions.find(bob.split('=')[1] as string))?.userId as string;
        await magnetic.database.query("UPDATE app_user SET email = 'bob@acme.test', email_verified = true WHERE id = $1", [bobId]);
        orgId = ((await (await send('/orgs', alice, 'POST', { name: 'Acme', slug: 'acme-mounts' })).json()) as { id: string }).id;
        const invite = (await (await send(`/orgs/${orgId}/invites`, alice, 'POST', { email: 'bob@acme.test', role: 'member' })).json()) as { link: string };
        expect((await send(`/invites/${invite.link.split('/invites/')[1]}/accept`, bob, 'POST')).status).toBe(200);
        appId = ((await (await send(`/orgs/${orgId}/apps`, alice, 'POST', { name: 'Inventory' })).json()) as { id: string }).id;
        await send(`/orgs/${orgId}/apps/${appId}/access`, alice, 'POST', { principalKind: 'user', principalId: bobId, permission: 'use' });
    }, 60_000);

    afterAll(async () => {
        await magnetic.stop();
        await database.drop();
    });

    it('should list the layers lowest first, and a branch shared with the person as mountable', async () => {
        // Arrange
        const grant = await share('$.screens.home', ['read']);

        // Act
        const listed = await mounts();

        // Assert
        expect(listed.layers.map((layer) => layer.kind)).toEqual(['definition', 'defaults', 'settings', 'own']);
        expect(listed.mountable).toEqual([expect.objectContaining({ grant, ownerName: 'bob', path: '$.screens.home', write: false })]);
        expect(listed.max).toBe(16);
    });

    it('should mount a share on top, reorder it under the own state, and remove it', async () => {
        // Arrange
        const grant = await share('$.app', ['read', 'write']);

        // Act
        const added = await send(`/edit/${appId}/mounts`, alice, 'POST', { grant });
        const afterAdd = (await added.json()) as Mounts;
        const key = afterAdd.layers.find((layer) => layer.kind === 'mount')?.id as string;
        const again = await send(`/edit/${appId}/mounts`, alice, 'POST', { grant });
        const reordered = (await (await send(`/edit/${appId}/mounts/order`, alice, 'POST', { keys: [key, 'own'] })).json()) as Mounts;
        const wrongOrder = await send(`/edit/${appId}/mounts/order`, alice, 'POST', { keys: [key] });
        const removed = (await (await send(`/edit/${appId}/mounts/${key}/remove`, alice, 'POST')).json()) as Mounts;

        // Assert
        expect(added.status).toBe(201);
        expect(afterAdd.layers.slice(3)).toEqual([{ id: 'own', kind: 'own' }, expect.objectContaining({ id: key, kind: 'mount', ownerName: 'bob', path: '$.app', write: true, ended: false })]);
        expect(afterAdd.mountable.some((share) => share.grant === grant)).toBe(false);
        expect(again.status).toBe(409);
        expect(reordered.layers.slice(3).map((layer) => layer.id)).toEqual([key, 'own']);
        expect(wrongOrder.status).toBe(400);
        expect(removed.layers.map((layer) => layer.kind)).toEqual(['definition', 'defaults', 'settings', 'own']);
        expect(removed.mountable.some((share) => share.grant === grant)).toBe(true);
    });

    it('should show a mount whose share was revoked as ended, and refuse a share that is not the person’s', async () => {
        // Arrange
        const grant = await share('$.screens.list', ['read']);
        const added = (await (await send(`/edit/${appId}/mounts`, alice, 'POST', { grant })).json()) as Mounts;
        const key = added.layers.find((layer) => layer.kind === 'mount' && layer.path === '$.screens.list')?.id as string;

        // Act
        await send(`/grants/${grant}/revoke`, bob, 'POST');
        const listed = await mounts();
        const stranger = await send(`/edit/${appId}/mounts`, alice, 'POST', { grant: 'not-a-grant' });

        // Assert
        expect(listed.layers.find((layer) => layer.id === key)).toEqual(expect.objectContaining({ ended: true, write: false }));
        expect(stranger.status).toBe(404);
    });

    it('should keep both of two mounts asked for at the same moment', async () => {
        // Arrange
        const [first, second] = [await share('$.screens.one', ['read']), await share('$.screens.two', ['read'])];

        // Act
        const answers = await Promise.all([send(`/edit/${appId}/mounts`, alice, 'POST', { grant: first }), send(`/edit/${appId}/mounts`, alice, 'POST', { grant: second })]);
        const listed = await mounts();

        // Assert
        expect(answers.map((answer) => answer.status)).toEqual([201, 201]);
        expect(listed.layers.filter((layer) => layer.kind === 'mount').map((layer) => layer.path)).toEqual(expect.arrayContaining(['$.screens.one', '$.screens.two']));
    });

    it('should share a branch of the person’s own state with a person of the org, list it and revoke it', async () => {
        // Act
        const shared = await send(`/edit/${appId}/branches`, alice, 'POST', { person: bobId, path: '$.screens.home', right: 'write' });
        const listed = (await shared.json()) as Branches;
        const id = listed.branches[0]?.id as string;
        const revoked = (await (await send(`/edit/${appId}/branches/${id}/revoke`, alice, 'POST')).json()) as Branches;

        // Assert
        expect(shared.status).toBe(201);
        expect(listed.people).toEqual([{ id: bobId, name: 'bob' }]);
        expect(listed.branches).toEqual([{ id, person: bobId, personName: 'bob', path: '$.screens.home', write: true }]);
        expect(revoked.branches).toEqual([]);
    });

    it('should refuse a branch share with someone outside the org, at a path that is no branch, or with no right', async () => {
        // Arrange
        const body = { person: bobId, path: '$.screens.home', right: 'read' };

        // Act
        const stranger = await send(`/edit/${appId}/branches`, alice, 'POST', { ...body, person: 'not-a-person' });
        const notBranch = await send(`/edit/${appId}/branches`, alice, 'POST', { ...body, path: '$.data.items' });
        const noRight = await send(`/edit/${appId}/branches`, alice, 'POST', { ...body, right: 'all' });
        const unknown = await send(`/edit/${appId}/branches/00000000-0000-4000-8000-000000000000/revoke`, alice, 'POST');

        // Assert
        expect([stranger.status, notBranch.status, noRight.status, unknown.status]).toEqual([400, 400, 400, 404]);
    });
});
