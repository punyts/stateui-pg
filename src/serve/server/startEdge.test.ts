import { randomUUID } from 'node:crypto';
import { APP_PAGE_CSP } from '@punyts/statenet/stateui';
import type { PreviewBrowser } from '@punyts/statenet/stateui';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { DEMO_WORKSPACE_ID, LIBRARY_WORKSPACE_ID, SHOWCASE_WORKSPACE_ID, THEMES_WORKSPACE_ID } from '@punyts/statenet/edge';
import { homeOf } from '@punyts/statenet/edge/testing';
import type { Database } from '@punyts/statenet-pg';
import type { TestDatabase } from '@punyts/statenet-pg/testing';
import { edgeTestDatabase } from '../testing/testDb.js';
import { startPgEdge } from '../backend.js';
import type { PgEdgeOptions, RunningPgEdge } from '../backend.js';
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

async function start(extra: Partial<PgEdgeOptions> = {}): Promise<RunningPgEdge> {
    return startPgEdge({ database: await freshDb(), host: '127.0.0.1', port: 0, report: silent, devUsers: ['alice', 'bob'], starter: 'none', browser: noBrowser, ...extra });
}

/** Signs a development user in and returns the `Cookie` header that carries the session */
async function signIn(origin: string, user: string): Promise<string> {
    const response = await fetch(`${origin}/signin/dev`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ user }).toString(),
        redirect: 'manual'
    });
    expect(response.status).toBe(303);
    const cookie = response.headers.get('set-cookie') ?? '';
    return cookie.split(';')[0] as string;
}

const get = (origin: string, path: string, cookie?: string): Promise<Response> => fetch(`${origin}${path}`, { redirect: 'manual', ...(cookie !== undefined && { headers: { Cookie: cookie } }) });

/** Opens a view socket; resolves with the socket once open, or with the refusal's status */
function openSocket(magnetic: RunningPgEdge, appId: string, cookie?: string): Promise<WebSocket | number> {
    return new Promise((resolve, reject) => {
        const ws = new WebSocket(`${magnetic.origin.replace('http', 'ws')}/apps/${appId}/sync?view=${randomUUID()}`, {
            headers: { Origin: magnetic.origin, ...(cookie !== undefined && { Cookie: cookie }) }
        });
        ws.once('open', () => resolve(ws));
        ws.once('unexpected-response', (_request, response) => resolve(response.statusCode ?? 0));
        ws.once('error', reject);
    });
}

const closed = (ws: WebSocket): Promise<{ code: number; reason: string }> => new Promise((resolve) => ws.once('close', (code, reason) => resolve({ code, reason: reason.toString() })));

async function createApp(magnetic: RunningPgEdge, cookie: string, name: string): Promise<string> {
    const session = await magnetic.sessions.find(cookie.split('=')[1]);
    if (session === undefined) throw new Error('signed in');
    const services = await magnetic.workspaces.get(session.userId);
    const created = await services.useCases.createPartApp.execute({ name });
    if (created.kind !== 'created') throw new Error(`created ${name}: ${created.kind}`);
    return created.id;
}

describe('Magnetic', () => {
    let magnetic: RunningPgEdge;
    let alice: string;
    let bob: string;
    let aliceApp: string;

    beforeAll(async () => {
        magnetic = await start();
        alice = await signIn(magnetic.origin, 'alice');
        bob = await signIn(magnetic.origin, 'bob');
        aliceApp = await createApp(magnetic, alice, 'notes');
    });

    afterAll(async () => {
        await magnetic.stop();
    });

    describe('signing in', () => {
        it('should send a page request without a session to the sign-in page', async () => {
            // Act
            const home = await get(magnetic.origin, '/');
            const app = await get(magnetic.origin, `/apps/${aliceApp}`);

            // Assert
            expect(home.status).toBe(303);
            expect(home.headers.get('location')).toBe('/signin');
            expect(app.status).toBe(303);
            expect(app.headers.get('location')).toBe(`/signin?next=${encodeURIComponent(`/apps/${aliceApp}`)}`);
        });

        it('should refuse anything else without a session with 401', async () => {
            // Act
            const report = await fetch(`${magnetic.origin}/apps/${aliceApp}/report`, { method: 'POST', body: '{}' });
            const file = await get(magnetic.origin, `/paths/1/instance/${aliceApp}/data/photo`);

            // Assert
            expect(report.status).toBe(401);
            expect(await report.json()).toMatchObject({ error: 'unauthorized' });
            // Without a session or a grant /paths asks for one before it looks at the path, so it tells nothing of what exists
            expect(file.status).toBe(401);
        });

        it('should offer a button for each development user', async () => {
            // Act
            const response = await get(magnetic.origin, '/signin');
            const html = await response.text();

            // Assert
            expect(response.status).toBe(200);
            // The page is a StateUI app run in the page: it posts with fetch, not a form, and frames nothing
            expect(response.headers.get('content-security-policy')).toBe(APP_PAGE_CSP);
            // With no-referrer a browser posts with Origin: null, which the same-origin check refuses
            expect(response.headers.get('referrer-policy')).toBe('same-origin');
            expect(html).toContain('Sign in as alice');
            expect(html).toContain('Sign in as bob');
        });

        it('should set an HttpOnly, SameSite=Lax session cookie and keep only its hash on disk', async () => {
            // Act
            const response = await fetch(`${magnetic.origin}/signin/dev`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: 'user=alice',
                redirect: 'manual'
            });
            const cookie = response.headers.get('set-cookie') ?? '';
            const token = cookie.split(';')[0]?.split('=')[1] as string;

            // Assert
            expect(response.headers.get('location')).toBe('/');
            expect(cookie).toContain('HttpOnly');
            expect(cookie).toContain('SameSite=Lax');
            expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
            expect(JSON.stringify((await magnetic.database.query('SELECT * FROM session')).rows)).not.toContain(token);
        });

        it('should sign the same development user in as the same user each time', async () => {
            // Act
            const again = await signIn(magnetic.origin, 'alice');

            // Assert
            const first = await magnetic.sessions.find(alice.split('=')[1]);
            const second = await magnetic.sessions.find(again.split('=')[1]);
            expect(second?.userId).toBe(first?.userId);
        });

        it('should refuse a name that is not a development user', async () => {
            // Act
            const response = await fetch(`${magnetic.origin}/signin/dev`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: 'user=mallory',
                redirect: 'manual'
            });

            // Assert
            expect(response.status).toBe(403);
        });

        it('should refuse a cross-origin sign-in', async () => {
            // Act
            const response = await fetch(`${magnetic.origin}/signin/dev`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: 'https://elsewhere.example' },
                body: 'user=alice',
                redirect: 'manual'
            });

            // Assert
            expect(response.status).toBe(403);
        });
    });

    describe('workspaces', () => {
        it("should list only the signed-in user's apps", async () => {
            // Act
            const aliceHome = await homeOf(magnetic, alice);
            const bobHome = await homeOf(magnetic, bob);

            // Assert
            expect(aliceHome.status).toBe(200);
            expect(aliceHome.page).toContain('id="page-app-document"');
            expect(aliceHome.apps.map((app) => app.id)).toEqual([aliceApp]);
            expect(bobHome.apps).toEqual([]);
            expect(bobHome.page).not.toContain(aliceApp);
        });

        it("should not find another user's app, page or socket", async () => {
            // Act
            const own = await get(magnetic.origin, `/apps/${aliceApp}`, alice);
            const other = await get(magnetic.origin, `/apps/${aliceApp}`, bob);
            const socket = await openSocket(magnetic, aliceApp, bob);

            // Assert
            expect(own.status).toBe(200);
            expect(other.status).toBe(404);
            expect(socket).toBe(404);
        });

        it("should keep each user's parts in their own workspace", async () => {
            // Arrange
            const session = await magnetic.sessions.find(alice.split('=')[1]);

            // Act
            const stored = (await magnetic.database.transaction(async (tx) => (await tx.query("SELECT id FROM part WHERE workspace_id = $1 AND kind = 'apps' AND name = 'notes'", [session?.userId])).rows, { workspaceIds: [session?.userId as string] }));

            // Assert
            expect(stored).toEqual([{ id: aliceApp }]);
        });

        it('should refuse a view socket without a session', async () => {
            // Act
            const socket = await openSocket(magnetic, aliceApp);

            // Assert
            expect(socket).toBe(401);
        });
    });

    describe('signing out', () => {
        it("should close the session's sockets and stop its cookie working", async () => {
            // Arrange
            const cookie = await signIn(magnetic.origin, 'alice');
            const ws = await openSocket(magnetic, aliceApp, cookie);
            if (typeof ws === 'number') throw new Error(`socket refused with ${ws}`);
            const other = await openSocket(magnetic, aliceApp, alice);
            if (typeof other === 'number') throw new Error(`socket refused with ${other}`);
            const ended = closed(ws);

            // Act
            const response = await fetch(`${magnetic.origin}/signout`, { method: 'POST', headers: { Cookie: cookie }, redirect: 'manual' });

            // Assert
            expect(response.status).toBe(303);
            expect(response.headers.get('set-cookie')).toContain('Max-Age=0');
            expect(await ended).toEqual({ code: 1008, reason: 'Signed out' });
            expect(other.readyState).toBe(WebSocket.OPEN);
            expect((await get(magnetic.origin, '/', cookie)).headers.get('location')).toBe('/signin');
            other.close();
        });
    });
});

describe('Magnetic limits', () => {
    it('should close a view socket that sends more messages than its rate allows', async () => {
        // Arrange
        const magnetic = await start({ socketMessagesPerSecond: 5 });
        try {
            const cookie = await signIn(magnetic.origin, 'alice');
            const appId = await createApp(magnetic, cookie, 'flood');
            const ws = await openSocket(magnetic, appId, cookie);
            if (typeof ws === 'number') throw new Error(`socket refused with ${ws}`);
            const ended = closed(ws);

            // Act
            for (let index = 0; index < 30; index++) ws.send(JSON.stringify({ type: 'emit', name: 'ping' }));

            // Assert
            expect(await ended).toEqual({ code: 1008, reason: 'Too many messages' });
        } finally {
            await magnetic.stop();
        }
    });

    it('should refuse to offer development users on a host that is not loopback', async () => {
        await expect(start({ host: '0.0.0.0' })).rejects.toThrow('Development users are only offered on a loopback host');
    });

    // A start installs every seed owner, the library's thousand namespaces among them
    it('should install the seed owners, the library with its released bodies, give a new workspace the showcase and the demo apps as its starters, and let it link a library part and a theme org theme', async () => {
        // Arrange
        const magnetic = await start({ starter: 'showcase' });
        try {
            const cookie = await signIn(magnetic.origin, 'bob');

            // Act
            const home = await homeOf(magnetic, cookie);

            // Assert
            expect(home.apps.map((app) => app.name).sort()).toEqual(['component-showcase', 'lumen-desktop', 'northwind-ops', 'tide-admin', 'tide-store']);
            const seeded = await magnetic.database.transaction(async (tx) => (await tx.query<{ address: string }>("SELECT address FROM namespace_head WHERE address LIKE '2/component/%' OR address LIKE '3/component/%' ORDER BY address COLLATE \"C\"")).rows.map((row) => row.address), { workspaceIds: [DEMO_WORKSPACE_ID, SHOWCASE_WORKSPACE_ID] });
            expect(seeded).toEqual(expect.arrayContaining(['2/component/tide-store', '2/component/northwind-ops', '3/component/component-showcase']));
            const library = await magnetic.database.transaction(async (tx) => (await tx.query<{ address: string; revision: string }>("SELECT address, revision FROM namespace_head WHERE address LIKE '4/%' AND address NOT LIKE '4/system/%' ORDER BY address COLLATE \"C\"")).rows, { workspaceIds: [LIBRARY_WORKSPACE_ID] });
            expect(library.length).toBeGreaterThan(300);
            expect(library.map((row) => [row.address, Number(row.revision)])).toContainEqual(['4/model/universal.role.role', 1]);
            // the person's own workspace is in the scope, so row security would show a copy there
            const session = await magnetic.sessions.find(cookie.split('=')[1]);
            if (session === undefined) throw new Error('Not signed in');
            const released = await magnetic.database.transaction(async (tx) => (await tx.query<{ count: string }>("SELECT count(*) FROM part_release WHERE kind = 'models' AND name = 'universal.role.role'")).rows[0]?.count, { workspaceIds: [LIBRARY_WORKSPACE_ID] });
            expect(Number(released)).toBe(1);
            const taken = await (await magnetic.workspaces.get(session.userId)).useCases.takeLibraryPart.execute({ take: 'link', from: 'library.model.universal.role.role' });
            expect(taken.kind).toBe('taken');
            const copied = await magnetic.database.transaction(async (tx) => (await tx.query<{ address: string }>("SELECT address FROM namespace_head WHERE address LIKE '%/model/universal.role.role' AND address NOT LIKE '4/%'")).rows, { workspaceIds: [session.userId, LIBRARY_WORKSPACE_ID, DEMO_WORKSPACE_ID, SHOWCASE_WORKSPACE_ID] });
            expect(copied).toHaveLength(1);
            const linked = await (await magnetic.workspaces.get(session.userId)).parts.findByName('models', 'universal.role.role');
            expect(linked?.link?.version).toBeDefined();
            const themes = await magnetic.database.transaction(async (tx) => (await tx.query<{ address: string }>("SELECT address FROM namespace_head WHERE address LIKE '5/theme/%'")).rows.map((row) => row.address), { workspaceIds: [THEMES_WORKSPACE_ID] });
            expect(themes).toHaveLength(23);
            const theme = await (await magnetic.workspaces.get(session.userId)).useCases.takeLibraryPart.execute({ take: 'link', from: 'themes.theme.universal.platform.fluent@^1.0.0' });
            expect(theme.kind).toBe('taken');
        } finally {
            await magnetic.stop();
        }
    }, 120_000);
});
