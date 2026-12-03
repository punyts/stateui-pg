import { testWire } from '../testing/syncWire.js';
import { randomUUID } from 'node:crypto';
import type { PreviewBrowser } from '@punyts/statenet/stateui';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import type { Database } from '@punyts/statenet-pg';
import type { TestDatabase } from '@punyts/statenet-pg/testing';
import { edgeTestDatabase } from '../testing/testDb.js';
import { startPgEdge } from '../backend.js';
import type { RunningPgEdge } from '../backend.js';

const databases: TestDatabase[] = [];
/** A database of its own for each server a test starts, dropped after the file */
async function freshDb(): Promise<Database> {
    const test = await edgeTestDatabase();
    databases.push(test);
    return test.db;
}
afterAll(async () => {
    await Promise.all(databases.splice(0).map((test) => test.drop()));
});

const silent = { info: () => undefined };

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

/** Signs a development user in and returns the `Cookie` header that carries the session */
async function signIn(origin: string, user: string): Promise<string> {
    const response = await fetch(`${origin}/signin/dev`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ user }).toString(),
        redirect: 'manual'
    });
    expect(response.status).toBe(303);
    return (response.headers.get('set-cookie') ?? '').split(';')[0] as string;
}

type Frame = { type: string; [key: string]: unknown };

/** A view socket: every frame it was sent, and the first frame that satisfies a test */
interface View {
    readonly ws: WebSocket;
    send(message: object): void;
    readonly frames: Frame[];
    next(where: (frame: Frame) => boolean): Promise<Frame>;
}

/** Opens a view socket of an app, with the query the page's sync client adds (`run=defaults` in Team defaults mode) */
function openView(magnetic: RunningPgEdge, appId: string, cookie: string, query = ''): Promise<View> {
    return new Promise((resolve, reject) => {
        const ws = new WebSocket(`${magnetic.origin.replace('http', 'ws')}/apps/${appId}/sync?view=${randomUUID()}${query}`, { headers: { Origin: magnetic.origin, Cookie: cookie } });
        const frames: Frame[] = [];
        const waiting: Array<{ where: (frame: Frame) => boolean; resolve: (frame: Frame) => void }> = [];
        const wire = testWire();
        ws.on('message', (data, isBinary) => {
            const frame = wire.readSocket(data, isBinary);
            frames.push(frame);
            for (const wait of [...waiting]) {
                if (!wait.where(frame)) continue;
                waiting.splice(waiting.indexOf(wait), 1);
                wait.resolve(frame);
            }
        });
        ws.once('open', () =>
            resolve({
                ws,
                send: (message) => ws.send(wire.write(message)),
                frames,
                next: (where) => {
                    const seen = frames.find(where);
                    return seen !== undefined ? Promise.resolve(seen) : new Promise((done) => waiting.push({ where, resolve: done }));
                }
            })
        );
        ws.once('unexpected-response', (_request, response) => reject(new Error(`socket refused with ${response.statusCode ?? 0}`)));
        ws.once('error', reject);
    });
}

const typed = (type: string) => (frame: Frame): boolean => frame.type === type;
/** A sync frame (a welcome or changes) that carries this text anywhere in it */
const carrying = (text: string) => (frame: Frame): boolean => (frame.type === 'welcome' || frame.type === 'changes') && JSON.stringify(frame).includes(text);

const namespaceOf = (html: string): string => /data-namespace="([^"]+)"/.exec(html)?.[1] as string;
const runOf = (html: string): string | undefined => /data-run="([^"]+)"/.exec(html)?.[1];

/** An org's team defaults of its apps (docs/design/instance-layers-and-history.md, "Team defaults") over HTTP */
describe('Team defaults over HTTP', () => {
    let magnetic: RunningPgEdge;
    let alice: string;
    let bob: string;
    let bobId: string;
    let orgId: string;
    let workspaceId: string;
    let appId: string;

    const get = (path: string, cookie: string): Promise<Response> => fetch(`${magnetic.origin}${path}`, { redirect: 'manual', headers: { Cookie: cookie } });
    const send = (path: string, cookie: string, method: string, body?: unknown): Promise<Response> =>
        fetch(`${magnetic.origin}${path}`, {
            method,
            redirect: 'manual',
            headers: { Cookie: cookie, Origin: magnetic.origin, 'Content-Type': 'application/json', Accept: 'application/json' },
            ...(body !== undefined && { body: JSON.stringify(body) })
        });

    /** A view of an app, welcomed on the namespace its page names */
    async function welcomed(cookie: string, namespace: string, query = ''): Promise<{ view: View; welcome: Frame }> {
        const view = await openView(magnetic, appId, cookie, query);
        view.send({ type: 'hello', namespace, revision: 0, clientId: randomUUID(), protocol: 4 });
        const welcome = await view.next(typed('welcome'));
        return { view, welcome };
    }

    beforeAll(async () => {
        magnetic = await startPgEdge({ database: await freshDb(), host: '127.0.0.1', port: 0, report: silent, devUsers: ['alice', 'bob'], starter: 'none', browser: noBrowser });
        alice = await signIn(magnetic.origin, 'alice');
        bob = await signIn(magnetic.origin, 'bob');
        bobId = (await magnetic.sessions.find(bob.split('=')[1] as string))?.userId as string;
        // Development users have no email; an invite needs a verified one
        await magnetic.database.query("UPDATE app_user SET email = 'bob@acme.test', email_verified = true WHERE id = $1", [bobId]);
        orgId = ((await (await send('/orgs', alice, 'POST', { name: 'Acme', slug: 'acme' })).json()) as { id: string }).id;
        const invite = (await (await send(`/orgs/${orgId}/invites`, alice, 'POST', { email: 'bob@acme.test', role: 'member' })).json()) as { link: string };
        expect((await send(`/invites/${invite.link.split('/invites/')[1]}/accept`, bob, 'POST')).status).toBe(200);
        workspaceId = (await magnetic.orgs.get(orgId))?.workspaceId as string;
        appId = ((await (await send(`/orgs/${orgId}/apps`, alice, 'POST', { name: 'Inventory' })).json()) as { id: string }).id;
        await send(`/orgs/${orgId}/apps/${appId}/access`, alice, 'POST', { principalKind: 'user', principalId: bobId, permission: 'use' });
    }, 60_000);

    afterAll(async () => {
        await magnetic.stop();
    });

    it("should run the editor of an org app over the org's defaults when someone who may edit it asks ?defaults=1", async () => {
        // Arrange
        const defaultsPerson = `defaults-${workspaceId.toLowerCase()}`;

        // Act
        const plain = await get(`/edit/${appId}`, alice);
        const asked = await get(`/edit/${appId}?defaults=1`, alice);
        const plainHtml = await plain.text();
        const askedHtml = await asked.text();

        // Assert
        expect(plain.status).toBe(200);
        expect(asked.status).toBe(200);
        expect(runOf(plainHtml)).toBe('test');
        expect(namespaceOf(plainHtml)).not.toContain(defaultsPerson);
        expect(runOf(askedHtml)).toBe('defaults');
        expect(namespaceOf(askedHtml)).toContain(defaultsPerson);
        expect(namespaceOf(askedHtml)).toContain(appId.toLowerCase());
    });

    it('should not run the defaults for a member who may only use the org app, whatever they ask', async () => {
        // Arrange
        const defaultsPerson = `defaults-${workspaceId.toLowerCase()}`;

        // Act
        const editor = await get(`/edit/${appId}?defaults=1`, bob);
        const page = await get(`/apps/${appId}?defaults=1`, bob);
        const pageHtml = await page.text();
        const own = namespaceOf(pageHtml);
        const { view, welcome } = await welcomed(bob, own, '&run=defaults');
        view.ws.close();

        // Assert
        expect(editor.status).toBe(303);
        expect(editor.headers.get('location')).toBe(`/apps/${appId}`);
        expect(page.status).toBe(200);
        expect(runOf(pageHtml)).toBeUndefined();
        expect(own).not.toContain(defaultsPerson);
        expect(own).toContain(bobId.toLowerCase());
        expect(welcome['namespace']).toBe(own);
    });

    it('should ignore ?defaults=1 for an app of a person of their own', async () => {
        // Arrange
        const made = await fetch(`${magnetic.origin}/new`, {
            method: 'POST',
            headers: { Cookie: alice, Origin: magnetic.origin, Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
            body: 'name=diary'
        });
        const ownAppId = ((await made.json()) as { id: string }).id;

        // Act
        const plain = await (await get(`/edit/${ownAppId}`, alice)).text();
        const asked = await get(`/edit/${ownAppId}?defaults=1`, alice);
        const askedHtml = await asked.text();

        // Assert
        expect(asked.status).toBe(200);
        expect(runOf(askedHtml)).toBe('test');
        expect(namespaceOf(askedHtml)).toBe(namespaceOf(plain));
        expect(namespaceOf(askedHtml)).not.toContain('defaults-');
    });

    it("should lay a default the builder writes under a member's instance, and send them its next value live", async () => {
        // Arrange
        const defaultsNamespace = namespaceOf(await (await get(`/edit/${appId}?defaults=1`, alice)).text());
        const builder = await welcomed(alice, defaultsNamespace, '&run=defaults');
        builder.view.send({ type: 'change', change: { id: 'd1', op: 'set', path: '$.app.note', value: 'first default', base: builder.welcome['revision'] as number } });
        const firstAck = await builder.view.next(typed('ack'));
        const memberNamespace = namespaceOf(await (await get(`/apps/${appId}`, bob)).text());

        // Act
        const member = await welcomed(bob, memberNamespace);
        const first = await member.view.next(carrying('first default'));
        builder.view.send({ type: 'change', change: { id: 'd2', op: 'set', path: '$.app.note', value: 'second default', base: firstAck['revision'] as number } });
        const secondAck = await builder.view.next((frame) => frame.type === 'ack' && frame['id'] === 'd2');
        const second = await member.view.next(carrying('second default'));
        member.view.send({ type: 'change', change: { id: 'm1', op: 'set', path: '$.defaults.app.note', value: 'mine', base: member.welcome['revision'] as number } });
        const refused = await member.view.next((frame) => frame.type === 'ack' && frame['id'] === 'm1');
        builder.view.ws.close();
        member.view.ws.close();

        // Assert
        expect(firstAck).toMatchObject({ id: 'd1', result: 'applied' });
        expect(secondAck).toMatchObject({ id: 'd2', result: 'applied' });
        expect(member.welcome['namespace']).toBe(memberNamespace);
        expect(JSON.stringify(first)).toContain('defaults');
        expect(second.type).toBe('changes');
        expect((second['changes'] as Array<{ path: string }>).map((change) => change.path)).toEqual(expect.arrayContaining([expect.stringMatching(/^\$\.defaults/)]));
        expect(refused).toMatchObject({ id: 'm1', result: 'rejected' });
    });
});
