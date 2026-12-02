import { createHash, randomBytes } from 'node:crypto';
import { createDeviceKey, createTokenDevice, TokenRefusedError } from '@punyts/state-sync';
import type { TokenDevice, TokenNodeMessage } from '@punyts/state-sync';
import type { PreviewBrowser } from '@punyts/statenet/stateui';
import type { UiPart } from '@punyts/statenet/stateui';
import type { TestDatabase } from '@punyts/statenet-pg/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { AgentTokens } from '@punyts/statenet-pg/edge';
import { edgeTestDatabase } from '../testing/testDb.js';
import { startPgEdge } from '../backend.js';
import type { RunningPgEdge } from '../backend.js';

const silent = { info: () => undefined };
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

async function signIn(origin: string, user: string): Promise<string> {
    const response = await fetch(`${origin}/signin/dev`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ user }).toString(), redirect: 'manual' });
    return (response.headers.get('set-cookie') ?? '').split(';')[0] as string;
}

/**
 * Write tokens at a Magnetic server's statenet node (docs/design/statenet-write-token.md): a signed-in person's device
 * takes the authority of their namespaces over the token socket, orders changes there, and gives them back
 */
describe('write tokens at a Magnetic node', () => {
    let test: TestDatabase;
    let magnetic: RunningPgEdge;
    let alice: { cookie: string; id: string; owner: string };
    let bob: { cookie: string; owner: string };
    const devices: Array<{ device: TokenDevice; ws: WebSocket }> = [];

    beforeAll(async () => {
        test = await edgeTestDatabase();
        magnetic = await startPgEdge({
            database: test.db,
            host: '127.0.0.1',
            port: 0,
            report: silent,
            devUsers: ['alice', 'bob'],
            starter: 'none',
            browser: noBrowser,
            secretKey: 'write-token-test-secret-key-0123456789',
            statenet: { meshPort: 0, heartbeatMs: 150, leaseMs: 1_500 }
        });
        const person = async (name: string) => {
            const cookie = await signIn(magnetic.origin, name);
            const id = ((await magnetic.sessions.find(cookie.split('=')[1] as string)) as { userId: string }).userId;
            await magnetic.owners.ensure(id);
            return { cookie, id, owner: magnetic.owners.of(id) };
        };
        alice = await person('alice');
        bob = await person('bob');
    });

    afterAll(async () => {
        for (const { device, ws } of devices) {
            device.close();
            ws.close();
        }
        await magnetic?.stop();
        await test?.drop();
    });

    /** A new app of alice's with its test run started at the node, and the run's address */
    async function runningApp(name: string): Promise<{ app: UiPart<'apps'>; address: string; authority: Awaited<ReturnType<Awaited<ReturnType<RunningPgEdge['workspaces']['get']>>['instanceViews']['authority']>> }> {
        const services = await magnetic.workspaces.get(alice.id);
        const created = await services.useCases.createPartApp.execute({ name });
        if (created.kind !== 'created') throw new Error(created.kind);
        const app = (await services.parts.findById('apps', created.id)) as UiPart<'apps'>;
        const authority = await services.instanceViews.authority(app);
        return { app, address: `${alice.owner}/instance/${app.id}.test`, authority };
    }

    /** An agent's access token for the person signed in with `cookie`: the ask, the person allowing it, and the trade of the code */
    async function agentTokenFor(cookie: string): Promise<string> {
        const redirect = 'http://127.0.0.1:53111/callback';
        const verifier = randomBytes(32).toString('base64url');
        const challenge = createHash('sha256').update(verifier).digest('base64url');
        const ask = `/agent/authorize?response_type=code&client_id=stateui-mcp&redirect_uri=${encodeURIComponent(redirect)}&code_challenge=${challenge}&code_challenge_method=S256&state=st`;
        const page = await (await fetch(`${magnetic.origin}${ask}`, { headers: { Cookie: cookie } })).text();
        const id = /"id":"([A-Za-z0-9_-]{43})"/.exec(page)?.[1] as string;
        const allowed = await fetch(`${magnetic.origin}/agent/allow/${id}`, { redirect: 'manual', headers: { Cookie: cookie } });
        const code = new URL(allowed.headers.get('location') as string).searchParams.get('code') as string;
        const answer = await fetch(`${magnetic.origin}/agent/token`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirect }).toString()
        });
        return ((await answer.json()) as { access_token: string }).access_token;
    }

    /** Who made a change the aggregate logged, by the change's id */
    async function actorOf(address: string, id: string): Promise<string | null | undefined> {
        return (await test.db.query<{ actor: string | null }>('SELECT actor FROM state_change WHERE address = $1 AND id = $2 AND seq = 0', [address, id])).rows[0]?.actor;
    }

    /** A device signed in as `subject` with these headers (a session cookie, or an agent's bearer token), over the token socket */
    async function deviceWith(headers: Record<string, string>, subject: string): Promise<TokenDevice> {
        const ws = new WebSocket(magnetic.writeTokens?.url as string, { headers: { Origin: magnetic.origin, ...headers } });
        await new Promise((resolve, reject) => ws.once('open', resolve).once('error', reject));
        const device = createTokenDevice({ key: await createDeviceKey(), subject, heartbeatMs: 1_000 });
        ws.on('message', (data) => device.receive(JSON.parse(data.toString()) as TokenNodeMessage));
        device.connect((message) => ws.send(JSON.stringify(message)));
        devices.push({ device, ws });
        return device;
    }

    /** A device signed in with `cookie` as `subject`, over the token socket */
    const deviceOf = (cookie: string, subject: string): Promise<TokenDevice> => deviceWith({ Cookie: cookie }, subject);

    it("should log a person's device's changes as the person's, and an agent's as the agent's", async () => {
        // Arrange
        const notes = await runningApp('actors');
        const agentToken = await agentTokenFor(alice.cookie);
        const agentId = (await new AgentTokens(test.db).find(agentToken))?.agentId;
        const person = await deviceOf(alice.cookie, alice.owner);
        const agent = await deviceWith({ Authorization: `Bearer ${agentToken}` }, alice.owner);

        // Act
        const byPerson = await person.take({ scope: [{ address: notes.address, pattern: '$' }] });
        byPerson.order(notes.address, { id: 'person-1', path: '$.app.byPerson', op: 'set', value: 1 });
        await byPerson.return();
        const byAgent = await agent.take({ scope: [{ address: notes.address, pattern: '$' }] });
        byAgent.order(notes.address, { id: 'agent-1', path: '$.app.byAgent', op: 'set', value: 2 });
        await byAgent.return();

        // Assert
        expect(agentId).toMatch(/^[0-9a-f-]{36}$/);
        expect(await actorOf(notes.address, 'person-1')).toBe(alice.owner);
        expect(await actorOf(notes.address, 'agent-1')).toBe(agentId);
        expect(notes.authority.get('$.app')).toMatchObject({ byPerson: 1, byAgent: 2 });
    });

    it("should refuse a token socket with an agent's bearer token that is not one", async () => {
        // Arrange
        const ws = new WebSocket(magnetic.writeTokens?.url as string, { headers: { Origin: magnetic.origin, Cookie: alice.cookie, Authorization: `Bearer ${'x'.repeat(43)}` } });

        // Act
        const status = await new Promise<number | undefined>((resolve) => {
            ws.once('unexpected-response', (_request, response) => resolve(response.statusCode));
            ws.once('open', () => {
                ws.close();
                resolve(101);
            });
            ws.once('error', () => resolve(undefined));
        });

        // Assert
        expect(status).toBe(401);
    });

    it('should hand a device two of its person\'s namespaces, take back what it ordered as one batch, and order them again at the node', async () => {
        // Arrange
        const notes = await runningApp('notes');
        const tasks = await runningApp('tasks');
        notes.authority.write({ op: 'set', path: '$.app.before', value: 'at the node' });
        const device = await deviceOf(alice.cookie, alice.owner);

        // Act
        const held = await device.take({ scope: [{ address: notes.address, pattern: '$' }, { address: tasks.address, pattern: '$' }] });
        const whileHeld = notes.authority.held();
        held.order(notes.address, { id: 'phone-1', path: '$.app.fromPhone', op: 'set', value: 'notes' });
        held.order(tasks.address, { id: 'phone-2', path: '$.app.fromPhone', op: 'set', value: 'tasks' });
        const end = await held.return();
        notes.authority.write({ op: 'set', path: '$.app.after', value: 'at the node again' });
        const saved = (
            await test.db.query<{ address: string; revision: number }>('SELECT address, revision FROM namespace_head WHERE address = ANY ($1) ORDER BY address', [[notes.address, tasks.address]])
        ).rows;

        // Assert
        expect(whileHeld).toBe(true);
        expect(end).toEqual({ result: 'returned' });
        expect(notes.authority.get('$.app')).toMatchObject({ before: 'at the node', fromPhone: 'notes', after: 'at the node again' });
        expect(tasks.authority.get('$.app.fromPhone')).toBe('tasks');
        expect(saved.find((row) => row.address === tasks.address)?.revision).toBe(tasks.authority.revision());
        expect(magnetic.writeTokens?.tokens.held()).toEqual([]);
    });

    it('should refuse a take by a person who may not write the namespace', async () => {
        // Arrange
        const notes = await runningApp('diary');
        const device = await deviceOf(bob.cookie, bob.owner);

        // Act
        const taken = device.take({ scope: [{ address: notes.address, pattern: '$' }] });

        // Assert
        await expect(taken).rejects.toBeInstanceOf(TokenRefusedError);
        await expect(taken).rejects.toMatchObject({ code: 'access' });
        expect(notes.authority.held()).toBe(false);
    });

    it('should refuse a token socket without a session, or from another origin', async () => {
        // Arrange
        const status = (headers: Record<string, string>) =>
            new Promise<number | undefined>((resolve) => {
                const ws = new WebSocket(magnetic.writeTokens?.url as string, { headers });
                ws.once('unexpected-response', (_request, response) => resolve(response.statusCode));
                ws.once('open', () => {
                    ws.close();
                    resolve(101);
                });
                ws.once('error', () => resolve(undefined));
            });

        // Act
        const anonymous = await status({ Origin: magnetic.origin });
        const elsewhere = await status({ Origin: 'http://elsewhere.test', Cookie: alice.cookie });

        // Assert
        expect(anonymous).toBe(401);
        expect(elsewhere).toBe(403);
    });

    it("should refuse a device's take when the owner's org keeps devices from taking tokens", async () => {
        // Arrange: an org of alice's whose policy turns device tokens off, and the test run of an app in it (the policy is
        // read before the person's access)
        const org = await magnetic.orgs.create(alice.id, { name: 'No devices', slug: 'no-devices' });
        await magnetic.policies.set(alice.id, org.id, { deviceTokens: false });
        const workspaceId = org.workspaceId;
        await magnetic.owners.ensure(workspaceId);
        const services = await magnetic.workspaces.get(workspaceId);
        const created = await services.useCases.createPartApp.execute({ name: 'ledger' });
        if (created.kind !== 'created') throw new Error(created.kind);
        const app = (await services.parts.findById('apps', created.id)) as UiPart<'apps'>;
        await services.instanceViews.authority(app);
        const address = `${magnetic.owners.of(workspaceId)}/instance/${app.id}.test`;
        const device = await deviceOf(alice.cookie, alice.owner);

        // Act
        const taken = device.take({ scope: [{ address, pattern: '$' }] });

        // Assert
        await expect(taken).rejects.toMatchObject({ code: 'policy' });
    });
});
