import type { PreviewBrowser, UiToolDefinition } from '@punyts/statenet/stateui';
import type { Database } from '@punyts/statenet-pg';
import type { TestDatabase } from '@punyts/statenet-pg/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EDITOR_MODELS } from '@punyts/statenet/edge';
import { edgeTestDatabase } from '../testing/testDb.js';
import { startPgEdge } from '../backend.js';
import type { RunningPgEdge } from '../backend.js';

const databases: TestDatabase[] = [];
async function freshDb(): Promise<Database> {
    const test = await edgeTestDatabase();
    databases.push(test);
    return test.db;
}
afterAll(async () => {
    await Promise.all(databases.splice(0).map((test) => test.drop()));
});

/** What the server reported, message and fields: the Locale view's writes are reported with no text */
const reported: string[] = [];
const silent = {
    info: (message: string, fields?: unknown): void => {
        reported.push(JSON.stringify([message, fields ?? {}]));
    }
};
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

async function tool(tools: readonly UiToolDefinition[], name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const outcome = await tools.find((candidate) => candidate.name === name)?.run(args as never);
    if (outcome === undefined || outcome.isError) throw new Error(`${name}: ${JSON.stringify(outcome?.body)}`);
    return outcome.body as Record<string, unknown>;
}

type Answer = { status: number; body: Record<string, any> };

describe("The editor's view routes", () => {
    let magnetic: RunningPgEdge;
    let alice: string;
    let aliceId: string;
    let appId: string;
    let tools: readonly UiToolDefinition[];

    const get = async (what: string): Promise<Answer> => {
        const response = await fetch(`${magnetic.origin}/edit/${appId}/views/${what}`, { headers: { Cookie: alice } });
        return { status: response.status, body: (await response.json()) as Record<string, any> };
    };
    const post = async (what: string, body: Record<string, unknown>): Promise<Answer> => {
        const response = await fetch(`${magnetic.origin}/edit/${appId}/views/${what}`, {
            method: 'POST',
            headers: { Cookie: alice, Origin: magnetic.origin, 'Content-Type': 'application/json' },
            body: JSON.stringify(body)
        });
        return { status: response.status, body: (await response.json()) as Record<string, any> };
    };

    /** The app's revision now, as the page holds it */
    const appAt = async (): Promise<number> => (await get('logic')).body['revision'] as number;

    beforeAll(async () => {
        magnetic = await startPgEdge({ database: await freshDb(), host: '127.0.0.1', port: 0, report: silent, devUsers: ['alice'], starter: 'none', browser: noBrowser, secretKey: 'a-test-secret-key-of-length' });
        alice = await signIn(magnetic.origin, 'alice');
        aliceId = (await magnetic.sessions.find(alice.split('=')[1]))?.userId as string;
        tools = magnetic.toolsOf(await magnetic.workspaces.get(aliceId));
        await tool(tools, 'ui_model_write', { model: 'note', operations: [{ op: 'set', field: 'title', type: 'string', required: true }, { op: 'set', field: 'done', type: 'boolean' }] });
        await tool(tools, 'ui_data_write', { dataset: 'notes', model: 'note', operations: [{ op: 'set', path: 'n1', value: { title: 'First', done: false } }] });
        await tool(tools, 'ui_theme_create', { name: 'calm', preset: 'clean' });
        const created = await tool(tools, 'ui_app_create', {
            name: 'notes',
            themes: ['calm'],
            data: { notes: { dataset: 'notes' }, mine: { model: 'note', scope: 'person' } },
            home: {
                component: 'panel',
                layout: { type: 'column', gap: 'md' },
                children: {
                    title: { component: 'text', '<-_text': '$.data.notes.n1.title' },
                    more: { component: 'button', _title: 'More', on: { press: { command: 'navigate', target: 'home' } } }
                }
            }
        });
        appId = created['id'] as string;
        await tool(tools, 'ui_logic_write', {
            app: 'notes',
            expectedRevision: created['revision'],
            operations: [{ op: 'set', unit: 'rules.finish', value: { when: { path: '$.data.notes.{id}.title' }, do: [{ command: 'set', target: '$.data.notes.{id}.done', value: false }] } }]
        });
        // Another app on the same theme, so it is shared
        await tool(tools, 'ui_app_create', { name: 'other', title: 'Other', themes: ['calm'], home: { component: 'panel', children: {} } });
    });

    afterAll(async () => {
        await magnetic.stop();
    });

    it("should sync the app at its address with the owner's own instance, and the editor with the test run, each page with its own only", async () => {
        // Arrange
        const page = async (path: string): Promise<string> => (await fetch(`${magnetic.origin}${path}`, { headers: { Cookie: alice } })).text();
        const attribute = (html: string, name: string): string | undefined => new RegExp(`${name}="([^"]+)"`).exec(html)?.[1];

        // Act
        const app = await page(`/apps/${appId}`);
        const editor = await page(`/edit/${appId}`);

        // Assert
        const own = `instances.${aliceId}.${aliceId}.${appId}`.toLowerCase();
        const test = `instances.test-${aliceId}.${aliceId}.${appId}`.toLowerCase();
        expect(attribute(app, 'data-namespace')).toBe(own);
        expect(attribute(app, 'data-run')).toBeUndefined();
        expect(attribute(editor, 'data-namespace')).toBe(test);
        expect(attribute(editor, 'data-run')).toBe('test');
        // Each page names only its own instance: a zoom loads the other page
        expect([app.includes(test), editor.includes(own)]).toEqual([false, false]);
    });

    it("should answer a screen's layout, the paths it uses, its handlers and the units touching it", async () => {
        // Act
        const answer = await get('screen?screen=home');

        // Assert
        expect(answer.status, JSON.stringify(answer.body)).toBe(200);
        expect(answer.body['layout']).toMatchObject({ key: 'home', layout: 'column' });
        expect(answer.body['paths']).toContainEqual(expect.objectContaining({ path: '$.data.notes', reads: true, outside: false }));
        expect(answer.body['handlers']).toContainEqual(expect.objectContaining({ event: 'press' }));
        expect(answer.body['units']).toContainEqual(expect.objectContaining({ name: 'finish', runs: 'server' }));
        expect((await get('screen?screen=nowhere')).status).toBe(404);
    });

    it("should answer the owner's statenet by state path: the app with its screens and bindings, its theme, its dataset with its model", async () => {
        // Act
        const answer = await get('graph');

        // Assert
        expect(answer.status, JSON.stringify(answer.body)).toBe(200);
        const ids = (answer.body['nodes'] as { id: string }[]).map((node) => node.id);
        expect(ids).toEqual(expect.arrayContaining(['$', '$.components.notes', '$.components.other', '$.components.notes.screens.home', '$.components.notes.uses.data.notes', '$.themes.calm', '$.data.notes', '$.data.notes.n1', '$.models.note', '$.models.note.fields.title']));
        expect(answer.body['nodes']).toContainEqual(expect.objectContaining({ id: '$.components.notes', current: true }));
        expect(answer.body['nodes']).toContainEqual(expect.objectContaining({ id: '$.components.other', used: false }));
        expect(answer.body['nodes']).toContainEqual(expect.objectContaining({ id: '$.themes.calm', isDefault: true, used: true }));
        expect(answer.body['edges']).toContainEqual({ from: '$.components.notes.uses.data.notes', to: '$.data.notes', kind: 'binding', label: '$.data.notes' });
        expect(answer.body['app']).toBe('notes');
        expect(answer.body['manages']).toBe(true);
    });

    it('should list in the Logic view the functions a compute or an effect may run, with their schemas and no code', async () => {
        // Act
        const answer = await get('logic');

        // Assert
        const functions = answer.body['functions'] as { path: string; kind: string; summary: string; inputs: unknown }[];
        expect(functions).toContainEqual(expect.objectContaining({ path: '$.functions.host.http', kind: 'effect', summary: expect.any(String), inputs: expect.any(Object) }));
        expect(functions.every((entry) => entry.kind === 'compute' || entry.kind === 'effect')).toBe(true);
        expect(functions.every((entry) => !('id' in entry))).toBe(true);
    });

    it("should show on a unit of the Logic view why its last run in the test run failed", async () => {
        // Arrange: a rule writing under a field the record lacks, so it fails each time a title changes
        const made = await post('logic', { unit: 'rules.breaks', revision: await appAt(), value: { when: { path: '$.data.notes.{id}.title' }, do: [{ command: 'set', target: '$.data.notes.{id}.extra.deep', value: 1 }] } });
        expect(made.status, JSON.stringify(made.body)).toBe(200);
        const before = (await get('logic')).body['units'] as { name: string; failed?: string }[];

        // Act: a title changed in the test run
        const set = await post('state', { path: '$.data.notes.n1.title', value: 'Broken' });
        const after = (await get('logic')).body['units'] as { name: string; failed?: string }[];

        // Assert: the failure is on that unit only, in the engine's words
        expect(set.status, JSON.stringify(set.body)).toBe(200);
        expect(before.find((unit) => unit.name === 'breaks')?.failed).toBeUndefined();
        expect(after.find((unit) => unit.name === 'breaks')?.failed).toContain('cannot be written');
        expect(after.filter((unit) => unit.failed !== undefined).map((unit) => unit.name)).toEqual(['breaks']);
        await post('logic', { unit: 'rules.breaks', revision: await appAt(), remove: true });
        await post('state', { path: '$.data.notes.n1.title', value: 'First' });
    });

    it("should leave Magnetic's own page models out of a person's statenet", async () => {
        // Arrange: the models the person's copy of the editor writes into their workspace
        await fetch(`${magnetic.origin}/editor`, { method: 'POST', headers: { Cookie: alice, Origin: magnetic.origin } });
        const pageModels = EDITOR_MODELS;

        // Act
        const answer = await get('graph');

        // Assert: their own model is there, none of Magnetic's
        expect(answer.status, JSON.stringify(answer.body)).toBe(200);
        const ids = (answer.body['nodes'] as { id: string }[]).map((node) => node.id);
        expect(pageModels.length).toBeGreaterThan(0);
        expect(ids).toContain('$.models.note');
        expect(ids.filter((id) => pageModels.some((model) => id === `$.models.${model}` || id.startsWith(`$.models.${model}.`)))).toEqual([]);
    });

    it("should change a dataset's records and a model's fields through the person's tools", async () => {
        // Act
        const written = await post('data', { dataset: 'notes', operations: [{ op: 'set', path: 'n1.title', value: 'Changed' }] });
        const model = await get('part?kind=models&name=note');
        const field = await post('data', { model: 'note', revision: model.body['revision'], operations: [{ op: 'set', field: 'due', type: 'string' }] });
        const refused = await post('data', { dataset: 'notes', operations: [{ op: 'set', path: 'n1.done', value: 'not a boolean' }] });

        // Assert
        expect(written.status, JSON.stringify(written.body)).toBe(200);
        expect((await get('part?kind=data&name=notes')).body['records']).toMatchObject({ n1: { title: 'Changed' } });
        expect(field.status, JSON.stringify(field.body)).toBe(200);
        expect((await get('part?kind=models&name=note')).body['fields']).toHaveProperty('due');
        expect(refused.status).toBe(400);
    });

    it("should read and set a path of the test run's state, write a shared dataset to its copy, and refuse a path outside $.data", async () => {
        // Arrange
        const dataset = (await get('part?kind=data&name=notes')).body['records'];

        // Act
        const set = await post('state', { path: '$.data.mine.m1', value: { title: 'Mine', done: true } });
        const read = await get('state?path=' + encodeURIComponent('$.data.mine.m1.title'));
        const shared = await post('state', { path: '$.data.notes.n1.title', value: 'Open' });
        const copy = await get('state?path=' + encodeURIComponent('$.data.notes.n1.title'));
        const outside = await post('state', { path: '$.theme.active', value: {} });

        // Assert
        expect(set.status, JSON.stringify(set.body)).toBe(200);
        expect(read.body['value']).toBe('Mine');
        expect(shared.status, JSON.stringify(shared.body)).toBe(200);
        expect(copy.body['value']).toBe('Open');
        expect((await get('part?kind=data&name=notes')).body['records']).toEqual(dataset);
        expect(outside.status).toBe(400);
    });

    it("should show the person editing under $.people, at their own id, with the app once they have state in it, and no one else's", async () => {
        // Arrange: state of the person's own in the app, from using it at its address; the editor's test run is not theirs
        const services = await magnetic.workspaces.get(aliceId);
        const app = (await services.parts.findById('apps', appId)) as NonNullable<Awaited<ReturnType<typeof services.parts.findById<'apps'>>>>;
        const own = await services.instanceViews.authority(app, aliceId);
        own.write({ op: 'set', path: '$.data.mine.m2', value: { title: 'Kept', done: false } });
        await own.flush();
        await post('state', { path: '$.data.mine.m3', value: { title: 'Tried', done: false } });

        // Act
        const answer = await get('graph');

        // Assert
        const nodes = answer.body['nodes'] as { id: string; parent: string | null; kind: string; current?: boolean; appId?: string }[];
        const person = `$.people.${aliceId.toLowerCase()}`;
        expect(nodes).toContainEqual(expect.objectContaining({ id: person, parent: '$.people', kind: 'person' }));
        expect(nodes.filter((node) => node.parent === '$.people')).toHaveLength(1);
        const instance = nodes.find((node) => node.kind === 'instance' && node.current === true);
        expect(instance?.id).toBe(`${person}.apps.${appId.toLowerCase()}`);
        expect(answer.body['edges']).toContainEqual({ from: '$.components.notes', to: instance?.id, kind: 'instance' });
    });

    it("should draw the statenet over the owner's namespaces: each part at its address with its @part and revision, the part index, and the person's instance laid over the app", async () => {
        // Arrange: state of the person's own in the app, so their instance is stored
        const services = await magnetic.workspaces.get(aliceId);
        const app = (await services.parts.findById('apps', appId)) as NonNullable<Awaited<ReturnType<typeof services.parts.findById<'apps'>>>>;
        const own = await services.instanceViews.authority(app, aliceId);
        own.write({ op: 'set', path: '$.data.mine.m4', value: { title: 'Laid over', done: false } });
        await own.flush();
        const owner = magnetic.owners.of(aliceId);

        // Act
        const answer = await get('graph');

        // Assert
        expect(answer.status, JSON.stringify(answer.body)).toBe(200);
        const nodes = answer.body['nodes'] as { id: string; parent: string | null; kind: string; label: string; note: string; address?: string; revision?: number; part?: { id: string; kind: string; createdAt: string }; current?: boolean }[];
        const node = (id: string) => nodes.find((each) => each.id === id);
        expect(node('$')?.label).toBe(owner);
        expect(['$.components', '$.data', '$.models', '$.themes'].map((id) => node(id)?.label)).toEqual([`${owner}/component`, `${owner}/data`, `${owner}/model`, `${owner}/theme`]);
        expect(node('$.components.notes')).toMatchObject({ address: `${owner}/component/notes`, part: { id: appId, kind: 'apps', createdAt: expect.any(String) }, revision: expect.any(Number) });
        expect(node('$.data.notes')).toMatchObject({ address: `${owner}/data/notes`, part: { kind: 'data' }, revision: expect.any(Number) });
        expect(node('$.models.note')).toMatchObject({ address: `${owner}/model/note`, part: { kind: 'models' } });
        expect(node('$.themes.calm')).toMatchObject({ address: `${owner}/theme/calm`, part: { kind: 'themes' } });
        // The derived index, with how many parts it lists
        expect(node('$.system.parts')).toMatchObject({ parent: '$.system', kind: 'index', address: `${owner}/system/parts`, revision: expect.any(Number) });
        expect(Number(node('$.system.parts')?.note)).toBeGreaterThanOrEqual(5);
        // The person's instance at its address, and what it holds over the definition
        const instance = nodes.find((each) => each.kind === 'instance' && each.current === true);
        expect(instance).toMatchObject({ address: `${magnetic.owners.of(aliceId)}/instance/${appId.toLowerCase()}`, revision: expect.any(Number) });
        expect(node(`${instance?.id}.data`)).toMatchObject({ parent: instance?.id, kind: 'overlay', label: '$.data' });
        // No write token is held at rest
        expect(node('$.tokens')).toBeUndefined();
    });

    it("should answer a theme's tokens in each mode and the other apps that use it, and write one mode's value", async () => {
        // Arrange
        const before = await get('theme');

        // Act
        const written = await post('theme', {
            action: 'write',
            theme: 'calm',
            revision: before.body['revision'],
            operations: [{ op: 'set', path: 'color.accent.base', value: '#ff6600', overlay: 'dark' }]
        });
        const after = await get('theme?theme=calm');

        // Assert: a theme's tokens are the theme's, so the answer has no revision of the app for the page to take
        expect(written.body).not.toHaveProperty('appRevision');
        expect(before.body['theme']).toBe('calm');
        expect(before.body['usedBy']).toEqual(['Other']);
        expect(before.body['modes']).toEqual(expect.arrayContaining(['light', 'dark']));
        expect(written.status, JSON.stringify(written.body)).toBe(200);
        const accent = (after.body['tokens'] as { path: string; values: Record<string, unknown>; modes: Record<string, unknown> }[]).find((token) => token.path === 'color.accent.base');
        expect(accent?.modes['dark']).toBe('#ff6600');
        expect(accent?.values['dark']).toBe('#ff6600');
        expect(accent?.values['light']).not.toBe('#ff6600');
    });

    it("should clone a shared theme into the app's place for it, make a theme, choose the default and remove one", async () => {
        // Arrange
        const start = await appAt();

        // Act: each change of the app's themes goes at the revision the one before it answered
        const unsaid = await post('theme', { action: 'clone', theme: 'calm', to: 'calm-notes' });
        const worded = await post('theme', { action: 'clone', theme: 'calm', to: 'calm-notes', revision: String(start) });
        const stale = await post('theme', { action: 'clone', theme: 'calm', to: 'calm-notes', revision: start - 1 });
        const cloned = await post('theme', { action: 'clone', theme: 'calm', to: 'calm-notes', revision: start });
        const made = await post('theme', { action: 'create', theme: 'bold', preset: 'playful', revision: cloned.body['appRevision'] });
        const again = await post('theme', { action: 'default', theme: 'bold', revision: cloned.body['appRevision'] });
        const chosen = await post('theme', { action: 'default', theme: 'bold', revision: made.body['appRevision'] });
        const themes = (await get('theme')).body['themes'] as { name: string; isDefault: boolean }[];
        const removed = await post('theme', { action: 'remove', theme: 'bold', revision: chosen.body['appRevision'] });
        const bad = await post('theme', { action: 'clone', theme: 'calm-notes', to: 'Not A Name', revision: removed.body['appRevision'] });

        // Assert: a change without the revision it was made at, or at an old one, writes nothing and makes no theme
        expect([unsaid.status, worded.status, stale.status, again.status]).toEqual([400, 400, 409, 409]);
        expect(cloned.body).toEqual({ theme: 'calm-notes', appRevision: start + 1 });
        expect(removed.body['appRevision']).toBe(start + 4);
        expect(made.status, JSON.stringify(made.body)).toBe(200);
        expect(chosen.status, JSON.stringify(chosen.body)).toBe(200);
        expect(themes.map((theme) => theme.name)).toEqual(['bold', 'calm-notes']);
        expect(themes[0]?.isDefault).toBe(true);
        expect(removed.status, JSON.stringify(removed.body)).toBe(200);
        expect(((await get('theme')).body['themes'] as { name: string }[]).map((theme) => theme.name)).toEqual(['calm-notes']);
        expect(bad.status).toBe(400);
    });

    it('should refuse a new theme or a copy under a name a theme has, with the reason for the page to say', async () => {
        // Arrange
        const start = await appAt();

        // Act
        const made = await post('theme', { action: 'create', theme: 'calm', preset: 'moody', revision: start });
        const cloned = await post('theme', { action: 'clone', theme: 'calm-notes', to: 'calm', revision: start });

        // Assert: nothing is written, so the app stays at its revision
        expect(made.status).toBe(400);
        expect(made.body).toMatchObject({ reason: 'themeTaken', name: 'calm' });
        expect(cloned.status).toBe(400);
        expect(cloned.body).toMatchObject({ reason: 'themeTaken', name: 'calm' });
        expect(await appAt()).toBe(start);
    });

    it('should list the units with where each runs, move one to the browser, and refuse a guard there', async () => {
        // Arrange
        const before = await get('logic');

        // Act
        const moved = await post('logic', { unit: 'rules.finish', revision: before.body['revision'], value: { when: { path: '$.data.notes.{id}.title' }, do: [{ command: 'set', target: '$.data.notes.{id}.done', value: false }], runs: 'browser' } });
        const after = await get('logic');
        const guard = await post('logic', { unit: 'rules.keep', revision: after.body['revision'], value: { when: { path: '$.data.notes.{id}' }, do: [{ command: 'reject', value: 'no' }], runs: 'browser' } });
        const unsaid = await post('logic', { unit: 'rules.finish', remove: true });
        const worded = await post('logic', { unit: 'rules.finish', revision: String(after.body['revision']), remove: true });
        const removed = await post('logic', { unit: 'rules.finish', revision: after.body['revision'], remove: true });

        // Assert
        expect(before.body['units']).toContainEqual(expect.objectContaining({ group: 'rules', name: 'finish', runs: 'server', own: true }));
        expect(before.body['handlers']).toContainEqual(expect.objectContaining({ screen: 'home', event: 'press' }));
        expect(moved.status, JSON.stringify(moved.body)).toBe(200);
        expect(after.body['units']).toContainEqual(expect.objectContaining({ name: 'finish', runs: 'browser' }));
        expect(guard.status).toBe(400);
        expect(JSON.stringify(guard.body)).toContain('server');
        // A unit of the app is written at the revision the person saw: none, or one that is not a number, is refused
        expect([unsaid.status, worded.status]).toEqual([400, 400]);
        expect(removed.status, JSON.stringify(removed.body)).toBe(200);
        expect((await get('logic')).body['units']).toEqual([]);
    });

    it('should write two units as one revision step, remove both the same way, and refuse five or a unit named twice', async () => {
        // Arrange
        const before = await get('logic');
        const at = before.body['revision'] as number;
        const rule = (target: string) => ({ when: { path: '$.data.notes.{id}.title' }, do: [{ command: 'set', target, value: false }] });
        const five = ['a', 'b', 'c', 'd', 'e'].map((name) => ({ unit: `rules.${name}`, value: rule('$.data.notes.{id}.done') }));

        // Act
        const written = await post('logic', { revision: at, units: [{ unit: 'rules.first', value: rule('$.data.notes.{id}.done') }, { unit: 'rules.second', value: rule('$.data.notes.{id}.done') }] });
        const listed = await get('logic');
        const tooMany = await post('logic', { revision: written.body['appRevision'], units: five });
        const twice = await post('logic', { revision: written.body['appRevision'], units: [{ unit: 'rules.first', remove: true }, { unit: 'rules.first', remove: true }] });
        const both = await post('logic', { revision: written.body['appRevision'], units: [{ unit: 'rules.first', value: rule('$.data.notes.{id}.done') }], unit: 'rules.second' });
        const removed = await post('logic', { revision: written.body['appRevision'], units: [{ unit: 'rules.first', remove: true }, { unit: 'rules.second', remove: true }] });

        // Assert
        expect(written.status, JSON.stringify(written.body)).toBe(200);
        expect(written.body['appRevision']).toBe(at + 1);
        expect((listed.body['units'] as { name: string }[]).map((unit) => unit.name)).toEqual(expect.arrayContaining(['first', 'second']));
        expect([tooMany.status, twice.status, both.status]).toEqual([400, 400, 400]);
        expect(removed.status, JSON.stringify(removed.body)).toBe(200);
        expect(removed.body['appRevision']).toBe(at + 2);
        expect((await get('logic')).body['units']).toEqual(before.body['units']);
    });

    it("should make a connection and an endpoint through the Connections page's code, and answer it without a secret", async () => {
        // Act
        const made = await post('connections', { do: 'create', name: 'weather', baseUrl: 'https://api.example.com', kind: 'key', keyName: 'X-Key', secret: 'secret-value' });
        const info = await get('part?kind=connections&name=weather');
        const endpoint = await post('connections', { do: 'endpoint', id: info.body['id'], name: 'today', method: 'GET', path: '/today' });
        const graph = await get('graph');

        // Assert
        expect(made.status, JSON.stringify(made.body)).toBe(200);
        expect(info.body).toMatchObject({ name: 'weather', baseUrl: 'https://api.example.com', keySet: true });
        expect(JSON.stringify(info.body)).not.toContain('secret-value');
        expect(endpoint.status, JSON.stringify(endpoint.body)).toBe(200);
        expect(graph.body['nodes']).toContainEqual(expect.objectContaining({ id: '$.connections.weather.endpoints.today', used: false }));
    });

    it("should make a model, a dataset bound in the app, a module the app uses, and bind a dataset the owner has, from the tree's +", async () => {
        // Arrange
        const modelAt = await appAt();

        // Act: what is put to use in the app goes at the revision the one before it answered
        const model = await post('add', { what: 'model', name: 'task', field: 'title', type: 'string' });
        const unsaid = await post('add', { what: 'dataset', name: 'open-tasks', model: 'task', record: { title: 'First' } });
        const stale = await post('add', { what: 'dataset', name: 'open-tasks', model: 'task', record: { title: 'First' }, revision: modelAt - 1 });
        const madeUnused = (await get('graph')).body['nodes'] as { id: string }[];
        const dataset = await post('add', { what: 'dataset', name: 'open-tasks', model: 'task', record: { title: 'First' }, revision: modelAt });
        const module = await post('add', { what: 'module', name: 'chores', need: 'notes', revision: dataset.body['appRevision'] });
        await tool(tools, 'ui_data_write', { dataset: 'later', model: 'task', operations: [{ op: 'add', value: { title: 'Later' } }] });
        const boundStale = await post('add', { what: 'binding', dataset: 'later', binding: 'someday', revision: dataset.body['appRevision'] });
        const bound = await post('add', { what: 'binding', dataset: 'later', binding: 'someday', revision: module.body['appRevision'] });
        const taken = await post('add', { what: 'binding', dataset: 'later', binding: 'someday', revision: bound.body['appRevision'] });
        const badName = await post('add', { what: 'module', name: 'Not A Name', need: 'notes', revision: bound.body['appRevision'] });
        const noNeed = await post('add', { what: 'module', name: 'loose', revision: bound.body['appRevision'] });
        const rule = await post('logic', { module: 'chores', unit: 'rules.example', revision: (await get('part?kind=logic&name=chores')).body['revision'], value: { when: { path: '$.data.notes.{id}.title', is: 'example' }, do: [{ command: 'set', target: '$.data.notes.{id}.title', value: '' }] } });
        const machine = await post('logic', { module: 'chores', unit: 'machines.example', revision: rule.body['revision'], value: { state: '$.data.notes.status', initial: 'idle', transitions: [{ from: 'idle', when: { path: '$.data.notes.{id}.title', is: 'example' }, to: 'done' }] } });
        const table = await post('logic', { module: 'chores', unit: 'tables.example', revision: machine.body['revision'], value: { inputs: { value: '$.data.notes.{id}.title' }, outputs: { copy: '$.data.notes.{id}.done' }, rows: [{ copy: '{{ $value }}' }] } });
        const graph = await get('graph');
        // The page keeps one revision of the app: a unit of the app written at the one the binding answered is no conflict
        const atAnswered = await post('logic', { unit: 'rules.afterBinding', revision: bound.body['appRevision'], value: { when: { path: '$.data.notes.{id}.title' }, do: [{ command: 'set', target: '$.data.notes.{id}.done', value: false }] } });
        const atOld = await post('logic', { unit: 'rules.afterBinding', revision: bound.body['appRevision'], remove: true });
        const removed = await post('logic', { unit: 'rules.afterBinding', revision: atAnswered.body['appRevision'], remove: true });

        // Assert: each answer of a change to the app has its revision after it; a model alone does not move the app on
        // and answers none. Without the revision, or at an old one, nothing is made: no dataset is left behind unused
        expect(model.body, JSON.stringify(model.body)).toEqual({ path: '$.models.task' });
        expect([unsaid.status, stale.status, boundStale.status]).toEqual([400, 409, 409]);
        expect(madeUnused.map((node) => node.id)).not.toContain('$.data.open-tasks');
        expect(dataset.body, JSON.stringify(dataset.body)).toEqual({ path: '$.data.open-tasks', appRevision: modelAt + 1 });
        expect(module.body, JSON.stringify(module.body)).toEqual({ path: '$.logic.chores', appRevision: modelAt + 2 });
        expect(bound.body, JSON.stringify(bound.body)).toEqual({ path: '$.data.someday', appRevision: modelAt + 3 });
        expect(atAnswered.status, JSON.stringify(atAnswered.body)).toBe(200);
        expect(atAnswered.body).toMatchObject({ revision: modelAt + 4, appRevision: modelAt + 4 });
        expect(atOld.status).toBe(409);
        expect(removed.status).toBe(200);
        expect(taken.status).toBe(409);
        expect(badName.status).toBe(400);
        expect(noNeed.status).toBe(400);
        expect([rule.status, machine.status, table.status], JSON.stringify([rule.body, machine.body, table.body])).toEqual([200, 200, 200]);
        const nodes = graph.body['nodes'] as { id: string; used: boolean }[];
        expect(nodes).toContainEqual(expect.objectContaining({ id: '$.components.notes.uses.data.openTasks', kind: 'binding', note: 'open-tasks' }));
        expect(nodes).toContainEqual(expect.objectContaining({ id: '$.components.notes.uses.data.someday', kind: 'binding', note: 'later' }));
        expect(nodes).toContainEqual(expect.objectContaining({ id: '$.data.open-tasks', used: true }));
        expect(nodes).toContainEqual(expect.objectContaining({ id: '$.logic.chores', used: true }));
        expect(nodes).toContainEqual(expect.objectContaining({ id: '$.models.task', used: true }));
    });

    it("should keep where the person left Statenet's view of the app, and refuse a place out of range", async () => {
        // Act
        const before = await get('kept?view=statenet');
        const kept = await post('kept', { view: 'statenet', place: { x: 120, y: -40, zoom: 0.8 } });
        const after = await get('kept?view=statenet');
        const tooFar = await post('kept', { view: 'statenet', place: { x: 0, y: 0, zoom: 9 } });
        const noView = await get('kept?view=elsewhere');

        // Assert
        expect(before).toEqual({ status: 200, body: { place: null } });
        expect(kept.status).toBe(200);
        expect(after).toEqual({ status: 200, body: { place: { x: 120, y: -40, zoom: 0.8 } } });
        expect(tooFar.status).toBe(400);
        expect(noView.status).toBe(400);
    });

    it("should list the texts of the app node and two screens with their translations, the components' own (spelled as the default too) and the stale ones with their counts, content maps text by text and the texts left at their component's default, leaving out linked texts, handlers and arrays", async () => {
        // Arrange
        const created = await tool(tools, 'ui_app_create', {
            name: 'words',
            app: { _title: 'Words' },
            data: { notes: { dataset: 'notes' }, mine: { model: 'note', scope: 'person' } },
            home: {
                component: 'panel',
                layout: { type: 'column', gap: 'md' },
                children: {
                    title: { component: 'text', '@id': 'heading', _text: 'Orders' },
                    shown: { component: 'text', '<-_text': '$.data.notes.n1.title' },
                    add: { component: 'button', _title: 'Add', on: { press: { command: 'set', target: '$.data.mine.done', value: true } } },
                    name: { component: 'textField', _label: 'Name', _errors: { required: 'A name is needed' } },
                    fruit: { component: 'selectField', _label: 'Fruit', options: [{ value: 'apple', _label: 'Apple' }] },
                    notice: { component: 'alert', _text: 'Message', _closeLabel: 'Close' }
                }
            }
        });
        const wordsId = created['id'] as string;
        const revision = async (): Promise<number> => (await tool(tools, 'ui_get', { kind: 'apps', name: 'words', depth: 0 }))['revision'] as number;
        await tool(tools, 'ui_screen_create', { app: 'words', name: 'more', title: 'More', expectedRevision: await revision(), root: { component: 'panel', children: { intro: { component: 'text', _text: 'More words' } } } });
        await tool(tools, 'ui_locale_write', { app: 'words', screen: 'home', language: 'de', expectedRevision: await revision(), operations: [{ op: 'set', path: 'root.children.title._text', value: 'Bestellungen' }] });
        await tool(tools, 'ui_locale_write', { app: 'words', screen: 'app', language: 'de', expectedRevision: await revision(), operations: [{ op: 'set', path: 'root._title', value: 'Wörter' }] });
        await tool(tools, 'ui_locale_write', { app: 'words', screen: 'more', language: 'fr', expectedRevision: await revision(), operations: [{ op: 'set', path: 'root.children.intro._text', value: 'Plus de mots' }] });
        // Translations whose texts are gone, as a library change under the stored app leaves them: written past the tools' checks
        const parts = (await magnetic.workspaces.get(aliceId)).parts;
        const stored = (await parts.findByName('apps', 'words')) as { body: Record<string, any>; revision: number };
        const body = structuredClone(stored.body);
        body['locales']['de']['gone'] = { _text: 'Weg', _title: 'Fort' };
        body['screens']['more']['locales']['fr']['children']['old'] = { _text: 'Vieux' };
        await parts.write('apps', 'words', body as never, stored.revision);

        // Act
        const response = await fetch(`${magnetic.origin}/edit/${wordsId}/views/locale`, { headers: { Cookie: alice } });
        const answer = (await response.json()) as Record<string, any>;

        // Assert
        expect(response.status).toBe(200);
        expect(answer).toMatchObject({ revision: await revision(), locale: 'en', localeSet: false, languages: ['de', 'fr'], library: ['de', 'es', 'fr'], linked: 1 });
        expect(answer['trees']).toEqual([
            { tree: 'app', title: '' },
            { tree: 'home', title: 'Home' },
            { tree: 'more', title: 'More' }
        ]);
        const rows = answer['rows'] as Array<Record<string, any>>;
        expect(rows.map((row) => `${row['tree']}:${row['path']}`)).toEqual([
            'app:root._title',
            'home:root._toggleLabel',
            'home:root.children.title._text',
            'home:root.children.add._title',
            'home:root.children.name._label',
            'home:root.children.name._errors.required',
            'home:root.children.name._reveal',
            'home:root.children.name._conceal',
            'home:root.children.name._strength.weak',
            'home:root.children.name._strength.fair',
            'home:root.children.name._strength.good',
            'home:root.children.name._strength.strong',
            'home:root.children.name._errors.minLength',
            'home:root.children.name._errors.maxLength',
            'home:root.children.name._errors.min',
            'home:root.children.name._errors.max',
            'home:root.children.name._errors.pattern',
            'home:root.children.fruit._label',
            'home:root.children.fruit._errors.required',
            'home:root.children.notice._text',
            'home:root.children.notice._closeLabel',
            'more:root._toggleLabel',
            'more:root.children.intro._text'
        ]);
        const row = (path: string): Record<string, any> | undefined => rows.find((entry) => `${entry['tree']}:${entry['path']}` === path);
        expect(rows[0]).toEqual({ tree: 'app', path: 'root._title', node: '$.app', part: 'root', component: 'app', property: '_title', base: 'Words', values: { de: 'Wörter' }, library: {} });
        expect(row('home:root.children.title._text')).toEqual({ tree: 'home', path: 'root.children.title._text', node: '$.screens.home.children.title', part: 'heading', component: 'text', property: '_text', base: 'Orders', values: { de: 'Bestellungen' }, library: {} });
        // The library's French for the alert's default text is spelled as the English: a visitor sees it, so it counts
        expect(row('home:root.children.notice._text')).toMatchObject({ part: 'notice', component: 'alert', base: 'Message', values: {}, library: { de: 'Nachricht', es: 'Mensaje', fr: 'Message' } });
        expect(row('home:root.children.notice._closeLabel')).toMatchObject({ part: 'notice', component: 'alert', base: 'Close', values: {}, library: { de: 'Schließen', fr: 'Fermer' } });
        expect(row('more:root.children.intro._text')).toMatchObject({ node: '$.screens.more.children.intro', values: { fr: 'Plus de mots' } });
        expect(row('home:root.children.name._errors.required')).toMatchObject({ property: '_errors.required', base: 'A name is needed', values: {} });
        expect(row('home:root.children.fruit._errors.required')).toMatchObject({ part: 'fruit', values: {} });
        expect(answer['stale']).toEqual([
            { tree: 'app', language: 'de', path: 'root.gone', count: 2 },
            { tree: 'more', language: 'fr', path: 'root.children.old', count: 1 }
        ]);
    });

    describe('POST locale', () => {
        let localeAppId: string;
        const revisionOf = async (name: string): Promise<number> => (await tool(tools, 'ui_get', { kind: 'apps', name, depth: 0 }))['revision'] as number;
        const bodyOf = async (name: string): Promise<Record<string, any>> => ((await (await magnetic.workspaces.get(aliceId)).parts.findByName('apps', name)) as { body: Record<string, any> }).body;
        const postTo = async (id: string, body: Record<string, unknown>): Promise<Answer> => {
            const response = await fetch(`${magnetic.origin}/edit/${id}/views/locale`, {
                method: 'POST',
                headers: { Cookie: alice, Origin: magnetic.origin, 'Content-Type': 'application/json' },
                body: JSON.stringify(body)
            });
            return { status: response.status, body: (await response.json()) as Record<string, any> };
        };
        const readOf = async (id: string): Promise<Record<string, any>> => (await (await fetch(`${magnetic.origin}/edit/${id}/views/locale`, { headers: { Cookie: alice } })).json()) as Record<string, any>;

        beforeAll(async () => {
            const created = await tool(tools, 'ui_app_create', {
                name: 'phrases',
                app: { _title: 'Phrases' },
                data: { notes: { dataset: 'notes' } },
                home: {
                    component: 'panel',
                    children: {
                        title: { component: 'text', _text: 'Orders' },
                        shown: { component: 'text', '<-_text': '$.data.notes.n1.title' },
                        add: { component: 'button', _title: 'Add order' }
                    }
                }
            });
            localeAppId = created['id'] as string;
        });

        it('should set a translation in a new language, remove it, and refuse a linked text, a bad code, the default language, an old revision and a body without a revision, reporting no text', async () => {
            // Arrange
            const start = await revisionOf('phrases');
            reported.length = 0;

            // Act
            const set = await postTo(localeAppId, { revision: start, language: 'ja', writes: [{ tree: 'home', op: 'set', path: 'root.children.title._text', value: 'Chumon' }] });
            const afterSet = await bodyOf('phrases');
            const read = await readOf(localeAppId);
            const removed = await postTo(localeAppId, { revision: set.body['appRevision'], language: 'ja', writes: [{ tree: 'home', op: 'remove', path: 'root.children.title._text' }] });
            const afterRemove = await bodyOf('phrases');
            const now = await revisionOf('phrases');
            const linked = await postTo(localeAppId, { revision: now, language: 'de', writes: [{ tree: 'home', op: 'set', path: 'root.children.shown._text', value: 'Verknuepft' }] });
            const badCode = await postTo(localeAppId, { revision: now, language: 'German', writes: [{ tree: 'home', op: 'set', path: 'root.children.title._text', value: 'Bestellungen' }] });
            const theDefault = await postTo(localeAppId, { revision: now, language: 'en', writes: [{ tree: 'home', op: 'set', path: 'root.children.title._text', value: 'Purchases' }] });
            const old = await postTo(localeAppId, { revision: start, language: 'de', writes: [{ tree: 'home', op: 'set', path: 'root.children.title._text', value: 'Bestellungen' }] });
            const noRevision = await postTo(localeAppId, { language: 'de', writes: [{ tree: 'home', op: 'set', path: 'root.children.title._text', value: 'Bestellungen' }] });
            const twoTrees = await postTo(localeAppId, { revision: now, language: 'de', writes: [{ tree: 'home', op: 'set', path: 'root.children.title._text', value: 'Bestellungen' }, { tree: 'app', op: 'set', path: 'root._title', value: 'Saetze' }] });

            // Assert: the new language exists with its first translation, and the untranslated texts are not passed on as warnings
            expect(set).toEqual({ status: 200, body: { appRevision: start + 1, warnings: [] } });
            expect(afterSet['screens']['home']['locales']).toEqual({ ja: { children: { title: { _text: 'Chumon' } } } });
            expect(read['languages']).toEqual(['ja']);
            expect(removed).toEqual({ status: 200, body: { appRevision: start + 2, warnings: [] } });
            expect(afterRemove['screens']['home']).not.toHaveProperty('locales');
            expect(linked.status).toBe(400);
            expect(linked.body['errors'][0]).toMatchObject({ code: 'SUI-LOCALE-LINKED' });
            expect(badCode.status).toBe(400);
            expect(theDefault.status).toBe(400);
            expect(old.status).toBe(409);
            expect(noRevision.status).toBe(400);
            expect(twoTrees.status).toBe(400);
            expect(await revisionOf('phrases')).toBe(now);
            const locale = reported.filter((line) => line.includes('"view":"locale"'));
            expect(locale.length).toBeGreaterThanOrEqual(2);
            for (const line of reported) for (const text of ['Chumon', 'Verknuepft', 'Bestellungen', 'Purchases', 'Saetze']) expect(line).not.toContain(text);
        });

        it('should remove a language from three trees holding more than fifty of its translations, in steps chained by revision', async () => {
            // Arrange: sixty texts on home, five on a second screen and the app's title, all in German; one text in French
            const texts = Object.fromEntries(Array.from({ length: 60 }, (_, index) => [`t${index}`, { component: 'text', _text: `Text ${index}` }]));
            const created = await tool(tools, 'ui_app_create', { name: 'many', app: { _title: 'Many' }, home: { component: 'panel', children: texts } });
            const id = created['id'] as string;
            await tool(tools, 'ui_screen_create', { app: 'many', name: 'more', title: 'More', expectedRevision: await revisionOf('many'), root: { component: 'panel', children: Object.fromEntries(Array.from({ length: 5 }, (_, index) => [`m${index}`, { component: 'text', _text: `More ${index}` }])) } });
            const german = (from: number, to: number) => Array.from({ length: to - from }, (_, index) => ({ op: 'set', path: `root.children.t${from + index}._text`, value: `Text ${from + index} de` }));
            await tool(tools, 'ui_locale_write', { app: 'many', screen: 'home', language: 'de', expectedRevision: await revisionOf('many'), operations: german(0, 50) });
            await tool(tools, 'ui_locale_write', { app: 'many', screen: 'home', language: 'de', expectedRevision: await revisionOf('many'), operations: german(50, 60) });
            await tool(tools, 'ui_locale_write', { app: 'many', screen: 'more', language: 'de', expectedRevision: await revisionOf('many'), operations: Array.from({ length: 5 }, (_, index) => ({ op: 'set', path: `root.children.m${index}._text`, value: `Mehr ${index}` })) });
            await tool(tools, 'ui_locale_write', { app: 'many', screen: 'app', language: 'de', expectedRevision: await revisionOf('many'), operations: [{ op: 'set', path: 'root._title', value: 'Viele' }] });
            await tool(tools, 'ui_locale_write', { app: 'many', screen: 'home', language: 'fr', expectedRevision: await revisionOf('many'), operations: [{ op: 'set', path: 'root.children.t0._text', value: 'Texte 0' }] });
            const start = await revisionOf('many');

            // Act
            const removed = await postTo(id, { revision: start, language: 'de', remove: true });
            const body = await bodyOf('many');
            const again = await postTo(id, { revision: removed.body['appRevision'], language: 'de', remove: true });

            // Assert: home in two steps, the second screen and the app node in one each
            expect(removed).toEqual({ status: 200, body: { appRevision: start + 4 } });
            expect(await revisionOf('many')).toBe(start + 4);
            expect(body).not.toHaveProperty('locales');
            expect(body['screens']['more']).not.toHaveProperty('locales');
            expect(body['screens']['home']['locales']).toEqual({ fr: { children: { t0: { _text: 'Texte 0' } } } });
            expect((await readOf(id))['languages']).toEqual(['fr']);
            expect(again.status).toBe(404);
        });

        it('should remove a language from a tree whose overlay holds only empty objects and one where they sit beside a text', async () => {
            // Arrange: an agent's set of an empty object leaves German on home holding nothing; on the second screen an empty object sits beside a text
            const created = await tool(tools, 'ui_app_create', { name: 'hollow', app: { _title: 'Hollow' }, home: { component: 'panel', children: { title: { component: 'text', _text: 'Orders' }, add: { component: 'button', _title: 'Add' } } } });
            const id = created['id'] as string;
            await tool(tools, 'ui_locale_write', { app: 'hollow', screen: 'home', language: 'de', expectedRevision: await revisionOf('hollow'), operations: [{ op: 'set', path: 'root.children.title', value: {} }] });
            await tool(tools, 'ui_screen_create', { app: 'hollow', name: 'more', title: 'More', expectedRevision: await revisionOf('hollow'), root: { component: 'panel', children: { intro: { component: 'text', _text: 'Intro' }, add: { component: 'button', _title: 'Add' } } } });
            await tool(tools, 'ui_locale_write', { app: 'hollow', screen: 'more', language: 'de', expectedRevision: await revisionOf('hollow'), operations: [{ op: 'set', path: 'root.children.intro', value: {} }, { op: 'set', path: 'root.children.add._title', value: 'Hinzu' }] });
            const start = await revisionOf('hollow');
            const before = await bodyOf('hollow');

            // Act
            const removed = await postTo(id, { revision: start, language: 'de', remove: true });
            const body = await bodyOf('hollow');

            // Assert
            expect(before['screens']['home']['locales']).toEqual({ de: { children: { title: {} } } });
            expect(removed).toEqual({ status: 200, body: { appRevision: start + 2 } });
            expect(body['screens']['home']).not.toHaveProperty('locales');
            expect(body['screens']['more']).not.toHaveProperty('locales');
            expect((await readOf(id))['languages']).toEqual([]);
        });

        it('should set the default language, and refuse one that holds translations, a bad code, an old revision and a body without a revision, reporting no text', async () => {
            // Arrange: an app written in German with a French translation, and no default language named
            const created = await tool(tools, 'ui_app_create', { name: 'deutsch', app: { _title: 'Laden' }, home: { component: 'panel', children: { title: { component: 'text', _text: 'Bestellungen' } } } });
            const id = created['id'] as string;
            await tool(tools, 'ui_locale_write', { app: 'deutsch', screen: 'home', language: 'fr', expectedRevision: await revisionOf('deutsch'), operations: [{ op: 'set', path: 'root.children.title._text', value: 'Commandes' }] });
            const start = await revisionOf('deutsch');
            const before = await readOf(id);
            reported.length = 0;

            // Act
            const set = await postTo(id, { revision: start, default: 'de' });
            const after = await readOf(id);
            const again = await postTo(id, { revision: set.body['appRevision'], default: 'de' });
            const translated = await postTo(id, { revision: set.body['appRevision'], default: 'fr' });
            const badCode = await postTo(id, { revision: set.body['appRevision'], default: 'German' });
            const old = await postTo(id, { revision: start, default: 'es' });
            const noRevision = await postTo(id, { default: 'es' });

            // Assert: named, and the French translation stays a translation
            expect(before).toMatchObject({ locale: 'en', localeSet: false, languages: ['fr'] });
            expect(set).toEqual({ status: 200, body: { appRevision: start + 1, warnings: [] } });
            expect((await bodyOf('deutsch'))['locale']).toBe('de');
            expect(after).toMatchObject({ locale: 'de', localeSet: true, languages: ['fr'] });
            expect(again).toEqual({ status: 200, body: { appRevision: start + 1, warnings: [] } });
            expect(translated.status).toBe(400);
            expect(translated.body['errors'][0]).toMatchObject({ code: 'SUI-LOCALE-BASE' });
            expect(badCode.status).toBe(400);
            expect(old.status).toBe(409);
            expect(noRevision.status).toBe(400);
            expect(await revisionOf('deutsch')).toBe(start + 1);
            expect(reported.filter((line) => line.includes('"view":"locale"'))).toHaveLength(2);
            for (const line of reported) for (const text of ['Bestellungen', 'Commandes', 'Laden']) expect(line).not.toContain(text);
        });

        it('should remove the translations whose texts are gone in two trees and two languages, and then save a translation', async () => {
            // Arrange: German on the app node and French on home, each beside a translation whose text is gone, written past the tools' checks
            const created = await tool(tools, 'ui_app_create', { name: 'gone', app: { _title: 'Gone' }, home: { component: 'panel', children: { title: { component: 'text', _text: 'Orders' } } } });
            const id = created['id'] as string;
            await tool(tools, 'ui_locale_write', { app: 'gone', screen: 'app', language: 'de', expectedRevision: await revisionOf('gone'), operations: [{ op: 'set', path: 'root._title', value: 'Weg' }] });
            await tool(tools, 'ui_locale_write', { app: 'gone', screen: 'home', language: 'fr', expectedRevision: await revisionOf('gone'), operations: [{ op: 'set', path: 'root.children.title._text', value: 'Commandes' }] });
            const parts = (await magnetic.workspaces.get(aliceId)).parts;
            const stored = (await parts.findByName('apps', 'gone')) as { body: Record<string, any>; revision: number };
            const changed = structuredClone(stored.body);
            changed['locales']['de']['old'] = { _text: 'Alt', _title: 'Alt' };
            changed['screens']['home']['locales']['fr']['children']['old'] = { _text: 'Vieux' };
            await parts.write('apps', 'gone', changed as never, stored.revision);
            const start = await revisionOf('gone');
            const before = await readOf(id);

            // Act
            const removed = await postTo(id, { revision: start, removeStale: true });
            const after = await readOf(id);
            const saved = await postTo(id, { revision: removed.body['appRevision'], language: 'fr', writes: [{ tree: 'app', op: 'set', path: 'root._title', value: 'Parti' }] });
            const body = await bodyOf('gone');

            // Assert
            expect(before['stale']).toHaveLength(2);
            expect(removed).toEqual({ status: 200, body: { appRevision: start + 2, removed: 2 } });
            expect(after['stale']).toEqual([]);
            expect(saved.status).toBe(200);
            expect(body['locales']).toEqual({ de: { _title: 'Weg' }, fr: { _title: 'Parti' } });
            expect(body['screens']['home']['locales']).toEqual({ fr: { children: { title: { _text: 'Commandes' } } } });
        });

        it('should refuse a default language while the app holds a translation whose text is gone, naming its path', async () => {
            // Arrange: a French translation on home beside one whose text is gone, written past the tools' checks
            const created = await tool(tools, 'ui_app_create', { name: 'stale-default', app: { _title: 'Shop' }, home: { component: 'panel', children: { title: { component: 'text', _text: 'Orders' } } } });
            const id = created['id'] as string;
            await tool(tools, 'ui_locale_write', { app: 'stale-default', screen: 'home', language: 'fr', expectedRevision: await revisionOf('stale-default'), operations: [{ op: 'set', path: 'root.children.title._text', value: 'Commandes' }] });
            const parts = (await magnetic.workspaces.get(aliceId)).parts;
            const stored = (await parts.findByName('apps', 'stale-default')) as { body: Record<string, any>; revision: number };
            const changed = structuredClone(stored.body);
            changed['screens']['home']['locales']['fr']['children']['gone'] = { _text: 'Parti' };
            await parts.write('apps', 'stale-default', changed as never, stored.revision);
            const start = await revisionOf('stale-default');

            // Act
            const refused = await postTo(id, { revision: start, default: 'de' });

            // Assert
            expect(refused.status).toBe(400);
            expect(refused.body['errors'][0]).toMatchObject({ code: 'SUI-LOCALE-PATH' });
            expect(refused.body['errors'][0]['statePath']).toContain('gone');
            expect(await revisionOf('stale-default')).toBe(start);
        });
    });

    it('should keep the view routes to signed-in people who may edit the app', async () => {
        // Act
        const anonymous = await fetch(`${magnetic.origin}/edit/${appId}/views/graph`);
        const unknown = await get('nothing');

        // Assert
        expect(anonymous.status).toBe(401);
        expect(unknown.status).toBe(405);
    });

    it('should list the parts of the app for the Code pane and read one with its Expanded', async () => {
        // Arrange and Act
        const listed = await get('code');
        const themeName = (listed.body['parts'] as { kind: string; name: string }[]).find((part) => part.kind === 'theme')?.name ?? '';
        const screen = await get('code?kind=screen&name=home');
        const theme = await get(`code?kind=theme&name=${themeName}`);
        const missing = await get('code?kind=screen&name=nope');
        const badKind = await get('code?kind=nope&name=x');

        // Assert
        expect(listed.status).toBe(200);
        expect(listed.body['parts']).toEqual(expect.arrayContaining([
            { kind: 'screen', name: 'home' },
            { kind: 'appLogic', name: 'logic' },
            { kind: 'model', name: 'note' }
        ]));
        expect(screen.body['revision']).toBe(await appAt());
        expect(screen.body['body']['root']['children']['title']['component']).toBe('text');
        expect(screen.body['body']['locales']).toBeUndefined();
        expect(screen.body['expanded']['root']['component']).toBe('panel');
        expect(theme.body['body']['@part']).toBeUndefined();
        expect(theme.body['body']['tokens']).toBeDefined();
        expect(missing.status).toBe(404);
        expect(badKind.status).toBe(400);
    });

    it('should write a screen as edited through the node tool, its title too, and refuse a stale revision unless the part is as read', async () => {
        // Arrange
        const read = await get('code?kind=screen&name=home');
        const body = structuredClone(read.body['body']) as Record<string, any>;
        body['title'] = 'Start';
        body['root']['children']['more']['_title'] = 'Much more';
        body['root']['children']['badge'] = { component: 'badge', _text: 'New' };

        // Act
        const written = await post('code', { kind: 'screen', name: 'home', revision: read.body['revision'], body });
        const after = await get('code?kind=screen&name=home');
        const stale = await post('code', { kind: 'screen', name: 'home', revision: read.body['revision'], body });
        const same = await post('code', { kind: 'screen', name: 'home', revision: after.body['revision'], body });
        const moved = await post('code', { kind: 'screen', name: 'home', revision: read.body['revision'], base: after.body['body'], body: after.body['body'] });

        // Assert
        expect(written.status).toBe(200);
        expect(written.body['appRevision']).toBe(after.body['revision']);
        expect(after.body['body']['title']).toBe('Start');
        expect(after.body['body']['root']['children']['more']['_title']).toBe('Much more');
        expect(Object.keys(after.body['body']['root']['children'])).toEqual(['title', 'more', 'badge']);
        expect(stale.status).toBe(409);
        expect(same.body['unchanged']).toBe(true);
        expect(moved.status).toBe(200);
        expect(moved.body['unchanged']).toBe(true);
        expect(reported.some((line) => line.includes('Much more'))).toBe(false);
    });

    it('should answer the problems of a refused write at their paths in the part, and write nothing', async () => {
        // Arrange
        const read = await get('code?kind=screen&name=home');
        const body = structuredClone(read.body['body']) as Record<string, any>;
        body['root']['children']['title']['component'] = 'noSuchComponent';

        // Act
        const refused = await post('code', { kind: 'screen', name: 'home', revision: read.body['revision'], body });
        const extra = await post('code', { kind: 'screen', name: 'home', revision: read.body['revision'], body: { ...read.body['body'], nope: 1 } });
        const after = await get('code?kind=screen&name=home');

        // Assert
        expect(refused.status).toBe(400);
        expect(refused.body['errors'].some((problem: { path: string }) => problem.path.startsWith('$.root.children.title'))).toBe(true);
        expect(extra.status).toBe(400);
        expect(extra.body['errors']).toEqual([expect.objectContaining({ path: '$.nope' })]);
        expect(after.body['revision']).toBe(read.body['revision']);
    });

    it("should write the app's logic by unit, a theme by token and a model by field", async () => {
        // Arrange
        const listed = await get('code');
        const themeName = (listed.body['parts'] as { kind: string; name: string }[]).find((part) => part.kind === 'theme')?.name ?? '';
        const logic = await get('code?kind=appLogic&name=logic');
        const theme = await get(`code?kind=theme&name=${themeName}`);
        const model = await get('code?kind=model&name=note');
        const logicBody = structuredClone(logic.body['body']) as Record<string, any>;
        const rule = { when: { path: '$.data.notes.{id}.title' }, do: [{ command: 'set', target: '$.data.notes.{id}.done', value: true }] };
        logicBody['rules'] = { ...(logicBody['rules'] ?? {}), codeMark: rule };
        const themeBody = structuredClone(theme.body['body']) as Record<string, any>;
        themeBody['tokens']['radius']['md'] = '3px';
        const modelBody = structuredClone(model.body['body']) as Record<string, any>;
        modelBody['fields']['due'] = { type: 'date' };

        // Act
        const logicWritten = await post('code', { kind: 'appLogic', name: 'logic', revision: logic.body['revision'], body: logicBody });
        const themeWritten = await post('code', { kind: 'theme', name: themeName, revision: theme.body['revision'], body: themeBody });
        const modelWritten = await post('code', { kind: 'model', name: 'note', revision: model.body['revision'], body: modelBody });

        // Assert
        expect(logicWritten.status).toBe(200);
        expect((await get('code?kind=appLogic&name=logic')).body['body']['rules']['codeMark']).toEqual(rule);
        expect(themeWritten.status).toBe(200);
        expect(themeWritten.body['revision']).toBe(theme.body['revision'] + 1);
        expect((await get(`code?kind=theme&name=${themeName}`)).body['body']['tokens']['radius']['md']).toBe('3px');
        expect(modelWritten.status).toBe(200);
        expect((await get('code?kind=model&name=note')).body['body']['fields']['due']).toEqual({ type: 'date' });
    });
});
