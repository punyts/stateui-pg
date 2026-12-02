import type { PreviewBrowser, UiToolDefinition } from '@punyts/statenet/stateui';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Database } from '@punyts/statenet-pg';
import type { TestDatabase } from '@punyts/statenet-pg/testing';
import { edgeTestDatabase } from '../testing/testDb.js';
import { actionWrites, screenFits } from '@punyts/statenet/edge';
import { columnTitleWrites, columnWrites, rowWrites, showsWrites } from '@punyts/statenet/edge';
import type { DataSet, DataSlot } from '@punyts/statenet/edge';
import { computedRule } from '@punyts/statenet/edge';
import { requiredMarks, saveGuard } from '@punyts/statenet/edge';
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

describe("The editor's inspector routes", () => {
    let magnetic: RunningPgEdge;
    let alice: string;
    let appId: string;
    let tools: readonly UiToolDefinition[];

    const get = async (what: string): Promise<{ status: number; body: Record<string, unknown> }> => {
        const response = await fetch(`${magnetic.origin}/edit/${appId}${what}`, { headers: { Cookie: alice } });
        return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    };
    /** A request body as it is: what a write is sent with when the test says the revision itself, or leaves it out */
    const send = async (what: string, body: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> => {
        const response = await fetch(`${magnetic.origin}/edit/${appId}/${what}`, {
            method: 'POST',
            headers: { Cookie: alice, Origin: magnetic.origin, 'Content-Type': 'application/json' },
            body: JSON.stringify(body)
        });
        return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    };
    /** A node write at a revision; without one, at the revision the app is at, as a page that just read it sends */
    const write = async (operations: unknown[], at?: number): Promise<{ status: number; body: Record<string, unknown> }> => send('nodes', { operations, revision: at ?? (await revision()) });
    /** A change to the screens, at the revision it names or else the one the app is at */
    const screens = async (change: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> => send('screens', { revision: await revision(), ...change });
    const revision = async (): Promise<number> => (await (await magnetic.workspaces.get(aliceUser())).instanceViews.find(appId))?.revision as number;
    let aliceId = '';
    const aliceUser = (): string => aliceId;

    beforeAll(async () => {
        magnetic = await startPgEdge({ database: await freshDb(), host: '127.0.0.1', port: 0, report: silent, devUsers: ['alice'], starter: 'none', browser: noBrowser });
        alice = await signIn(magnetic.origin, 'alice');
        aliceId = (await magnetic.sessions.find(alice.split('=')[1]))?.userId as string;
        tools = magnetic.toolsOf(await magnetic.workspaces.get(aliceId));
        await tool(tools, 'ui_model_write', {
            model: 'note',
            operations: [
                { op: 'set', field: 'title', type: 'string', required: true },
                { op: 'set', field: 'done', type: 'boolean' }
            ]
        });
        await tool(tools, 'ui_data_write', { dataset: 'notes', model: 'note', operations: [{ op: 'set', path: 'n1', value: { title: 'First', done: false } }] });
        const created = await tool(tools, 'ui_app_create', {
            name: 'notes',
            data: { notes: { dataset: 'notes' } },
            home: {
                component: 'panel',
                children: {
                    title: { component: 'text', '<-_text': '$.data.notes.n1.title' },
                    list: { component: 'panel', children: { a: { component: 'text', _text: 'alpha' }, b: { component: 'text', _text: 'beta' } } }
                }
            }
        });
        appId = created['id'] as string;
        await tool(tools, 'ui_logic_write', {
            app: 'notes',
            expectedRevision: created['revision'],
            operations: [{ op: 'set', unit: 'rules.finish', value: { when: { path: '$.data.notes.{id}.title' }, do: [{ command: 'set', target: '$.data.notes.{id}.done', value: false }] } }]
        });
    });

    afterAll(async () => {
        await magnetic.stop();
    });

    it("should serve a signed-in person's editor: their own app, its floating panels, the inspector's tabs, and its icons", async () => {
        // Act
        const anonymous = await fetch(`${magnetic.origin}/assets/editor.json`);
        const served = await fetch(`${magnetic.origin}/assets/editor.json`, { headers: { Cookie: alice } });
        const again = await fetch(`${magnetic.origin}/assets/editor.json`, { headers: { Cookie: alice } });
        const script = await fetch(`${magnetic.origin}/assets/inspect.js`);
        type Node = { component: string; children: Record<string, Node> };
        const body = (await served.json()) as { id: string; document: { screens: { home: { root: Node } }; icons?: unknown }; icons: Record<string, unknown>; fallback?: boolean };
        const stage = body.document.screens.home.root.children['stage'] as Node;

        // Assert
        expect(anonymous.status).toBe(401);
        expect(served.status).toBe(200);
        expect(body.fallback).toBeUndefined();
        expect(Object.keys(stage.children)).toEqual(expect.arrayContaining(['nameCorner', 'shareCorner', 'rail', 'zoom', 'chat', 'chatBar', 'library', 'inspector', 'share', 'prefs']));
        // The library is a panel of its own beside the rail; the inspector keeps Properties and State
        expect(Object.keys((stage.children['inspector'] as Node).children['tabs']!.children)).toEqual(['properties', 'state']);
        expect((stage.children['library'] as Node).children['body']!.children['cards']).toMatchObject({ component: 'list', row: { component: 'card', draggable: true } });
        expect(typeof body.icons).toBe('object');
        // The editor's own icons come with its document, not with the icon set
        const own = Object.keys((body.document.icons ?? {}) as object);
        expect(own).toEqual(expect.arrayContaining(['chat', 'send', 'pointer', 'hand']));
        for (const name of own) expect(body.icons, name).not.toHaveProperty(name);
        expect(await again.json()).toEqual(body);
        expect(script.headers.get('content-type')).toMatch(/^text\/javascript/);
    });

    it('should serve the logo, and give every page it as an icon', async () => {
        // Act
        const logo = await fetch(`${magnetic.origin}/assets/logo.svg`);
        const signIn = await (await fetch(`${magnetic.origin}/signin`)).text();
        const editor = await (await fetch(`${magnetic.origin}/edit/${appId}`, { headers: { Cookie: alice } })).text();

        // Assert
        expect(logo.status).toBe(200);
        expect(logo.headers.get('content-type')).toBe('image/svg+xml');
        expect(await logo.text()).toContain('<title>Magnetic</title>');
        for (const page of [signIn, editor]) expect(page).toContain('<link rel="icon" type="image/svg+xml" href="data:image/svg+xml,');
    });

    it('should answer a node with its settings, its children and its component, and no node for a path that is not one', async () => {
        // Act
        const panel = await get(`/node?path=${encodeURIComponent('$.screens.home.children.list')}`);
        const text = await get(`/node?path=${encodeURIComponent('$.screens.home.children.title')}`);
        const missing = await get(`/node?path=${encodeURIComponent('$.screens.home.children.nothing')}`);
        const data = await get(`/node?path=${encodeURIComponent('$.data.notes')}`);

        // Assert
        expect(panel.status).toBe(200);
        expect(panel.body).toMatchObject({ path: '$.screens.home.children.list', tree: 'home', settings: { component: 'panel' }, children: ['a', 'b'] });
        expect(text.body['settings']).toEqual({ component: 'text', '<-_text': '$.data.notes.n1.title' });
        expect((text.body['component'] as { properties: Record<string, unknown> }).properties).toHaveProperty('_text');
        expect(missing.status).toBe(404);
        expect(data.status).toBe(404);
    });

    it("should answer a node's layout: the parent's type for its placement, its children's placements, and whether its component lays out parts", async () => {
        // Arrange: the list becomes a grid whose first part spans two columns
        const placed = await write([
            { op: 'set', path: '$.screens.home.children.list.layout', value: { type: 'grid', cols: 2 } },
            { op: 'set', path: '$.screens.home.children.list.children.a.placement', value: { span: 2 } }
        ]);

        // Act
        const list = await get(`/node?path=${encodeURIComponent('$.screens.home.children.list')}`);
        const alpha = await get(`/node?path=${encodeURIComponent('$.screens.home.children.list.children.a')}`);
        const root = await get(`/node?path=${encodeURIComponent('$.screens.home')}`);
        const { body } = await get('/components');

        // Assert
        expect(placed.status).toBe(200);
        expect(list.body).toMatchObject({ settings: { layout: { type: 'grid', cols: 2 } }, parentLayout: 'column', childPlacements: { a: { span: 2 }, b: {} }, component: { layout: true } });
        expect(alpha.body).toMatchObject({ settings: { placement: { span: 2 } }, parentLayout: 'grid', childPlacements: {}, component: { layout: false } });
        expect(root.body['parentLayout']).toBeNull();
        expect(Object.keys(body['layouts'] as object)).toEqual(['column', 'row', 'grid', 'region', 'adhoc']);
        expect((body['layouts'] as Record<string, { placement: object }>)['grid']!.placement).toHaveProperty('span');

        // Afterwards: the list as it was, for the tests after this one
        await write([
            { op: 'remove', path: '$.screens.home.children.list.layout' },
            { op: 'remove', path: '$.screens.home.children.list.children.a.placement' }
        ]);
    });

    it('should list the screens, and add, copy, rename, delete them and choose the one the app opens on', async () => {
        // Act
        const listed = await get('/screens');
        const added = await screens({ action: 'add', name: 'about' });
        const copied = await screens({ action: 'copy', name: 'home', to: 'home-copy' });
        const renamed = await screens({ action: 'rename', name: 'about', to: 'info' });
        const homed = await screens({ action: 'home', name: 'info' });
        // Any screen may be deleted: the start passes to the next screen, else the one before it
        const startDeleted = await screens({ action: 'delete', name: 'info' });
        const deleted = await screens({ action: 'delete', name: 'home-copy' });
        const taken = await screens({ action: 'add', name: 'home' });
        const unknown = await screens({ action: 'paint', name: 'home' });
        const back = await screens({ action: 'home', name: 'home' });

        // Assert
        expect(listed.body).toMatchObject({ start: 'home', screens: [{ name: 'home' }] });
        expect(added.body['screens']).toEqual([expect.objectContaining({ name: 'home' }), { name: 'about', title: 'About' }]);
        expect((copied.body['screens'] as { name: string }[]).map((screen) => screen.name)).toEqual(['home', 'about', 'home-copy']);
        expect((renamed.body['screens'] as { name: string }[]).map((screen) => screen.name)).toEqual(['home', 'info', 'home-copy']);
        // A screen's title follows its name until it is given one of its own: renamed, about is titled Info
        expect((renamed.body['screens'] as { name: string; title: string }[])[1]).toEqual({ name: 'info', title: 'Info' });
        expect(homed.body['start']).toBe('info');
        expect(startDeleted.body).toMatchObject({ start: 'home-copy', screens: [{ name: 'home' }, { name: 'home-copy' }] });
        expect(deleted.body).toMatchObject({ start: 'home', screens: [{ name: 'home' }] });
        expect(taken.status).toBe(400);
        expect(unknown.status).toBe(400);
        expect(back.body).toMatchObject({ start: 'home', screens: [{ name: 'home' }] });
        // The copy had the home screen's nodes
        const copy = (await get(`/node?path=${encodeURIComponent('$.screens.home')}`)).body;
        expect(copy['children']).toEqual(['title', 'list']);
    });

    it("should give a copied screen's named parts free names, with the links of the copy following them", async () => {
        // Arrange: the title is named and the list hides while the title does
        await write([
            { op: 'set', path: '$.screens.home.children.title.@id', value: 'heading' },
            { op: 'set', path: '$.screens.home.children.list.<-hidden', value: '#heading.hidden' }
        ]);

        // Act
        const copied = await screens({ action: 'copy', name: 'home', to: 'home-copy' });
        const title = (await get(`/node?path=${encodeURIComponent('$.screens.home-copy.children.title')}`)).body;
        const list = (await get(`/node?path=${encodeURIComponent('$.screens.home-copy.children.list')}`)).body;
        const original = (await get(`/node?path=${encodeURIComponent('$.screens.home.children.title')}`)).body;

        // Assert
        expect(copied.status).toBe(200);
        expect(title['settings']).toMatchObject({ '@id': 'heading2' });
        expect(list['settings']).toMatchObject({ '<-hidden': '#heading2.hidden' });
        expect(original['settings']).toMatchObject({ '@id': 'heading' });

        // Afterwards: the app as it was, for the tests after this one
        await screens({ action: 'delete', name: 'home-copy' });
        await write([
            { op: 'remove', path: '$.screens.home.children.list.<-hidden' },
            { op: 'remove', path: '$.screens.home.children.title.@id' }
        ]);
    });

    it('should reorder the screens and retitle one, and refuse an order that leaves one out', async () => {
        // Arrange
        await screens({ action: 'add', name: 'about' });

        // Act
        const ordered = await screens({ action: 'order', order: ['about', 'home'] });
        const short = await screens({ action: 'order', order: ['home'] });
        const titled = await screens({ action: 'title', name: 'about', title: 'Our story' });
        const blank = await screens({ action: 'title', name: 'about', title: '  ' });

        // Assert
        expect((ordered.body['screens'] as { name: string }[]).map((screen) => screen.name)).toEqual(['about', 'home']);
        expect(short.status).toBe(400);
        expect(titled.body['screens']).toEqual([{ name: 'about', title: 'Our story' }, expect.objectContaining({ name: 'home' })]);
        expect(blank.status).toBe(400);
    });

    it('should add, set, move and remove nodes, each as one checked write that moves the revision on by one', async () => {
        // Arrange
        const start = await revision();

        // Act
        const added = await write([{ op: 'add', path: '$.screens.home.children.list', key: 'c', value: { component: 'text', _text: 'gamma' }, after: 'a' }]);
        const set = await write([{ op: 'set', path: '$.screens.home.children.list.children.c._text', value: 'Gamma' }]);
        const moved = await write([{ op: 'move', path: '$.screens.home.children.list.children.c', before: 'a' }]);
        const order = (await get(`/node?path=${encodeURIComponent('$.screens.home.children.list')}`)).body['children'];
        const removed = await write([{ op: 'remove', path: '$.screens.home.children.list.children.c' }]);

        // Assert
        expect([added.status, set.status, moved.status, removed.status]).toEqual([200, 200, 200, 200]);
        expect(added.body['revision']).toBe(start + 1);
        expect(removed.body['revision']).toBe(start + 4);
        expect(order).toEqual(['c', 'a', 'b']);
        expect(await revision()).toBe(start + 4);
    });

    it('should refuse a write at an old revision, one over two trees, one that makes the app invalid, and one with no operations', async () => {
        // Arrange
        const start = await revision();

        // Act
        const stale = await write([{ op: 'set', path: '$.screens.home.children.list.children.a._text', value: 'old' }], start - 1);
        const twoTrees = await write([
            { op: 'set', path: '$.screens.home.children.list.children.a._text', value: 'x' },
            { op: 'set', path: '$.app._title', value: 'y' }
        ]);
        const invalid = await write([{ op: 'add', path: '$.screens.home.children.list', key: 'z', value: { component: 'noSuchComponent' } }]);
        const empty = await write([]);

        // Assert
        expect(stale.status).toBe(409);
        expect(twoTrees.status).toBe(400);
        expect(invalid.status).toBe(400);
        expect((invalid.body['errors'] as unknown[]).length).toBeGreaterThan(0);
        expect(empty.status).toBe(400);
        expect(await revision()).toBe(start);
    });

    it("should answer a node's name, its component's commands and the nodes of its slots", async () => {
        // Arrange: a named button, and a list with a row and no empty state
        const added = await write([
            { op: 'add', path: '$.screens.home', key: 'go', value: { component: 'button', '@id': 'goButton', _title: 'Go' } },
            { op: 'add', path: '$.screens.home', key: 'rows', value: { component: 'list', row: { component: 'text', _text: 'A row' } } }
        ]);

        // Act
        const button = await get(`/node?path=${encodeURIComponent('$.screens.home.children.go')}`);
        const rows = await get(`/node?path=${encodeURIComponent('$.screens.home.children.rows')}`);
        const row = await get(`/node?path=${encodeURIComponent('$.screens.home.children.rows.row')}`);
        const text = await get(`/node?path=${encodeURIComponent('$.screens.home.children.title')}`);

        // Assert
        expect(added.status).toBe(200);
        expect(button.body).toMatchObject({ id: 'goButton', slots: {}, component: { name: 'button', events: ['press'] } });
        expect(rows.body).toMatchObject({ id: null, slots: { row: { component: 'text', text: null, fields: [] }, empty: null } });
        // The slot's node is left out of the settings, and answers at its own path
        expect(rows.body['settings']).not.toHaveProperty('row');
        expect(row.body).toMatchObject({ settings: { component: 'text', _text: 'A row' }, parentLayout: null });
        expect(text.body['id']).toBeNull();
        expect(text.body['component']).not.toHaveProperty('commands');

        // Afterwards: the screen as it was, for the tests after this one
        await write([{ op: 'remove', path: '$.screens.home.children.go' }, { op: 'remove', path: '$.screens.home.children.rows' }]);
    });

    it('should answer what a node may name: the screens, the other parts, the names taken and what names it', async () => {
        // Arrange: a named field, and a text that shows what is typed in it
        const start = await revision();
        const made = await write([
            { op: 'add', path: '$.screens.home', key: 'entry', value: { component: 'textField', '@id': 'entry', _label: 'Your name' } },
            { op: 'add', path: '$.screens.home', key: 'echo', value: { component: 'text', '<-_text': '#entry.value' } }
        ]);

        // Act
        const field = await get(`/scope?path=${encodeURIComponent('$.screens.home.children.entry')}`);
        const echo = await get(`/scope?path=${encodeURIComponent('$.screens.home.children.echo')}`);
        const missing = await get(`/scope?path=${encodeURIComponent('$.screens.home.children.nothing')}`);
        const data = await get(`/scope?path=${encodeURIComponent('$.data.notes')}`);

        // Assert
        expect(made.body).toMatchObject({ revision: start + 1 });
        expect(field.status).toBe(200);
        expect(field.body).toMatchObject({
            revision: start + 1,
            // The node's own commands, as Tell a part to… offers This part
            component: 'textField',
            commands: ['validate', 'reset', 'focus', 'clear'],
            commandValues: {},
            commandNeeds: {},
            screens: [expect.objectContaining({ name: 'about' }), expect.objectContaining({ name: 'home' })],
            // The panel around it takes commands of its own, so it is what $parent means for the field
            parent: { path: '$.screens.home', component: 'panel', commands: ['expand', 'collapse', 'toggle'], commandValues: {}, commandNeeds: {}, fields: ['entry'] },
            namedBy: [{ kind: 'link', path: '$.screens.home.children.echo.<-_text', node: '$.screens.home.children.echo', tree: 'home', value: '#entry.value' }]
        });
        expect(field.body['takenNames']).toEqual(expect.arrayContaining(['home', 'about', 'title', 'list', 'a', 'b', 'echo']));
        expect(field.body['takenNames']).not.toContain('entry');
        const parts = echo.body['parts'] as { name: string; named: boolean; field: boolean; suggested: string; properties: { name: string }[]; commands: string[] }[];
        const entry = parts.find((part) => part.name === 'entry');
        expect(entry).toMatchObject({ named: true, field: true, suggested: 'entry', component: 'textField', label: 'Your name' });
        expect(entry?.properties.map((property) => property.name)).toContain('value');
        // What the field keeps while it runs is no link's target, and its label is content
        expect(entry?.properties.map((property) => property.name)).not.toContain('touched');
        expect(entry?.properties.map((property) => property.name)).not.toContain('_label');
        expect(entry?.commands).toEqual(expect.arrayContaining(['validate', 'reset', 'focus', 'clear']));
        expect(parts.find((part) => part.name === 'a')).toMatchObject({ named: false, suggested: 'alpha' });
        expect(echo.body['namedBy']).toEqual([]);
        expect(missing.status).toBe(404);
        expect(data.status).toBe(404);

        // Afterwards
        await write([{ op: 'remove', path: '$.screens.home.children.echo' }, { op: 'remove', path: '$.screens.home.children.entry' }]);
    });

    it('should answer what logic may name across the app when the scope is asked for without a path', async () => {
        // Arrange
        const start = await revision();

        // Act
        const scope = await get('/scope');

        // Assert
        expect(scope.status).toBe(200);
        expect(scope.body).toMatchObject({ revision: start, screens: [expect.objectContaining({ name: 'about' }), expect.objectContaining({ name: 'home' })] });
        const parts = scope.body['parts'] as { name: string; path: string; properties: { name: string }[] }[];
        expect(parts.find((part) => part.path === '$.screens.home.children.title')?.properties.map((property) => property.name)).toContain('_text');
        expect(scope.body['unitNames']).toEqual(expect.any(Array));
        expect(scope.body['results']).toEqual(expect.any(Array));
        expect(scope.body).not.toHaveProperty('takenNames');
    });

    it('should take the writes Save a record makes, its guard on the empty title included, and answer them back as the save of the button, then as units once removed', async () => {
        // Arrange: a field and a button with no names, as placed
        const home = '$.screens.home.children';
        await write([
            { op: 'add', path: '$.screens.home', key: 'textField', value: { component: 'textField', _label: 'Title' } },
            { op: 'add', path: '$.screens.home', key: 'button', value: { component: 'button', _title: 'Add note' } }
        ]);

        // Act: the names, then the three rules as one units write at the revision the names left
        const named = await write([
            { op: 'set', path: `${home}.button.@id`, value: 'addNote' },
            { op: 'set', path: `${home}.textField.@id`, value: 'noteTitle' }
        ]);
        const saved = await send('views/logic', {
            revision: named.body['revision'],
            units: [
                { unit: 'rules.addNotePressed', value: { when: { path: '#addNote.pressed', if: saveGuard(['#noteTitle']) }, do: [{ command: 'save-data', into: '$.data.notes', value: { title: '#noteTitle.value' }, as: 'addNoteSaved', await: 'applied' }] } },
                { unit: 'rules.addNoteSaved', value: { when: { result: 'addNoteSaved', is: 'accepted' }, do: [{ command: 'set', target: '#noteTitle.value', value: '' }, { command: 'navigate', target: 'about' }] } },
                { unit: 'rules.addNoteRequired', value: { when: { path: '#addNote.pressed' }, runs: 'browser', do: requiredMarks(['#noteTitle']) } }
            ]
        });
        const scope = (await get(`/scope?path=${encodeURIComponent(`${home}.button`)}`)).body;
        const field = (await get(`/scope?path=${encodeURIComponent(`${home}.textField`)}`)).body;
        const removed = await send('views/logic', { revision: saved.body['appRevision'], units: [{ unit: 'rules.addNotePressed', remove: true }, { unit: 'rules.addNoteSaved', remove: true }, { unit: 'rules.addNoteRequired', remove: true }] });
        const after = (await get(`/scope?path=${encodeURIComponent(`${home}.button`)}`)).body;

        // Assert: valid with no warning, one revision step, read back as the save it is
        expect(named.status).toBe(200);
        expect(saved.status).toBe(200);
        expect(saved.body['warnings']).toEqual([]);
        expect(saved.body['appRevision']).toBe((named.body['revision'] as number) + 1);
        expect(scope['units']).toEqual([
            { unit: 'rules.addNotePressed', trigger: '#addNote.pressed', save: { into: '$.data.notes', fields: { title: 'noteTitle' }, form: null, clear: true, then: 'about', result: 'rules.addNoteSaved', required: 'rules.addNoteRequired' } }
        ]);
        expect(field['units']).toEqual([]);
        expect(removed.status).toBe(200);
        expect(after['units']).toEqual([]);

        // Afterwards
        await write([{ op: 'remove', path: `${home}.button` }, { op: 'remove', path: `${home}.textField` }]);
    });

    it('should take the writes Shows a computed value makes and answer the rule back as what the text shows, then nothing once removed', async () => {
        // Arrange: a text with no name, as placed
        const home = '$.screens.home.children';
        await write([{ op: 'add', path: '$.screens.home', key: 'text', value: { component: 'text', _text: 'Notes' } }]);
        const placed = (await get(`/scope?path=${encodeURIComponent(`${home}.text`)}`)).body;

        // Act: the name the scope suggests, then the rule of the count as one units write at the revision the name left
        const named = await write([{ op: 'set', path: `${home}.text.@id`, value: placed['suggested'] }]);
        const rule = computedRule(placed['suggested'] as string, '_text', { kind: 'count', into: '$.data.notes' });
        const shown = await send('views/logic', { revision: named.body['revision'], units: [{ unit: `rules.${placed['suggested'] as string}Text`, value: rule }] });
        const scope = (await get(`/scope?path=${encodeURIComponent(`${home}.text`)}`)).body;
        const expression = computedRule(placed['suggested'] as string, '_text', { kind: 'expression' }, 'size($.data.notes) * 2');
        const changed = await send('views/logic', { revision: shown.body['appRevision'], units: [{ unit: `rules.${placed['suggested'] as string}Text`, value: expression }] });
        const rewritten = (await get(`/scope?path=${encodeURIComponent(`${home}.text`)}`)).body;
        const ran = await tool(tools, 'ui_state_get', { app: 'notes', path: `${home}.text._text` });
        const removed = await send('views/logic', { revision: changed.body['appRevision'], units: [{ unit: `rules.${placed['suggested'] as string}Text`, remove: true }] });
        const after = (await get(`/scope?path=${encodeURIComponent(`${home}.text`)}`)).body;
        const shownAfter = await tool(tools, 'ui_state_get', { app: 'notes', path: `${home}.text._text` });

        // Assert: valid with no warning, read back as the count, then as the expression, then gone
        expect(placed['suggested']).toBe('notes');
        expect(named.status).toBe(200);
        expect(shown.status).toBe(200);
        expect(shown.body['warnings']).toEqual([]);
        expect(scope['computed']).toEqual([{ unit: 'rules.notesText', property: '_text', choice: { kind: 'count', into: '$.data.notes' }, expression: 'size($.data.notes)' }]);
        expect(changed.status).toBe(200);
        expect(changed.body['warnings']).toEqual([]);
        expect(rewritten['computed']).toEqual([{ unit: 'rules.notesText', property: '_text', choice: { kind: 'expression' }, expression: 'size($.data.notes) * 2' }]);
        expect(removed.status).toBe(200);
        expect(after['computed']).toEqual([]);
        // The text the rule wrote into the running app is dropped with it: the part's own text shows again
        expect(ran).toMatchObject({ source: 'instance', value: '2' });
        expect(shownAfter).toMatchObject({ source: 'definition', value: 'Notes' });

        // Afterwards
        await write([{ op: 'remove', path: `${home}.text` }]);
    });

    it('should refuse a logic unit that calls a function expressions lack, reads data the app does not bind or a field its records lack', async () => {
        // Arrange
        const rule = (value: string): Record<string, unknown> => ({ when: { path: '$.data.notes' }, do: [{ command: 'set', target: '$.screens.home.children.title.hidden', value }] });
        const at = await revision();

        // Act
        const unknown = await send('views/logic', { revision: at, units: [{ unit: 'rules.typo', value: rule('{{ sizee($.data.notes) > 0 }}') }] });
        const unbound = await send('views/logic', { revision: at, units: [{ unit: 'rules.typo', value: rule('{{ size($.data.notez) > 0 }}') }] });
        const field = await send('views/logic', { revision: at, units: [{ unit: 'rules.typo', value: rule("{{ count($.data.notes, 'dnoe', true) > 0 }}") }] });
        const fine = await send('views/logic', { revision: at, units: [{ unit: 'rules.typo', value: rule("{{ count($.data.notes, 'done', true) > 0 }}") }] });

        // Assert
        const codes = (answer: { body: Record<string, unknown> }): unknown[] => ((answer.body['errors'] ?? []) as { code: string }[]).map((error) => error.code);
        expect(unknown.status).toBe(400);
        expect(codes(unknown)).toContain('SUI-LOGIC-EXPRESSION');
        expect(unbound.status).toBe(400);
        expect(unbound.body['message']).toBe('Expression at $.logic.rules.typo.do.0.value reads $.data.notez, which the app binds no data at');
        expect(field.status).toBe(400);
        expect(field.body['message']).toBe('Expression at $.logic.rules.typo.do.0.value names the field dnoe, which the records of notes lack');
        expect(fine.status).toBe(200);

        // Afterwards
        await send('views/logic', { revision: fine.body['appRevision'], units: [{ unit: 'rules.typo', remove: true }] });
    });

    it("should answer the app's datasets, the row a node lies in, its own properties and links, and take a link to the row chosen in a list", async () => {
        // Arrange: a list of the notes with a row that shows each title, and a field
        const home = '$.screens.home.children';
        await write([
            { op: 'add', path: '$.screens.home', key: 'shelf', value: { component: 'list', '<-items': '$.data.notes', row: { component: 'text', '<-_text': '$row.title' } } },
            { op: 'add', path: '$.screens.home', key: 'pick', value: { component: 'textField', _label: 'Picked' } }
        ]);

        // Act
        const row = (await get(`/scope?path=${encodeURIComponent(`${home}.shelf.row`)}`)).body;
        const field = (await get(`/scope?path=${encodeURIComponent(`${home}.pick`)}`)).body;
        const start = await revision();
        const linked = await write([
            { op: 'set', path: `${home}.shelf.@id`, value: 'shelf' },
            { op: 'set', path: `${home}.shelf.selectable`, value: 'single' },
            { op: 'set', path: `${home}.pick.<-value`, value: '#shelf.current.title' }
        ]);
        const after = (await get(`/scope?path=${encodeURIComponent(`${home}.pick`)}`)).body;

        // Assert
        expect(row['row']).toEqual({ owner: `${home}.shelf`, binding: 'notes' });
        expect(row['datasets']).toEqual([
            {
                binding: 'notes',
                name: 'notes',
                path: '$.data.notes',
                kind: 'dataset',
                owned: true,
                fields: [
                    { name: 'title', type: 'string', required: true },
                    { name: 'done', type: 'boolean', required: false }
                ]
            }
        ]);
        // No record goes out with the fields
        expect(JSON.stringify(row)).not.toContain('First');
        expect(field['row']).toBeNull();
        expect(field['own']).toEqual(expect.arrayContaining(['size']));
        expect(field['own']).not.toContain('value');
        expect(field['links']).toEqual({});
        const shelf = (field['parts'] as { path: string }[]).find((part) => part.path === `${home}.shelf`);
        expect(shelf).toMatchObject({ records: [{ name: 'current', binding: 'notes' }], selectable: 'none', inRow: false });
        expect(linked.status).toBe(200);
        expect(linked.body['revision']).toBe(start + 1);
        expect(after['links']).toEqual({ value: '#shelf.current.title' });
        expect((after['parts'] as { path: string }[]).find((part) => part.path === `${home}.shelf`)).toMatchObject({ named: true, selectable: 'single' });

        // Afterwards
        await write([{ op: 'remove', path: `${home}.pick` }, { op: 'remove', path: `${home}.shelf` }]);
    });

    it("should take the Data section's writes as the inspector sends them: a list linked with a one-text row, its row changed, unlinked; a table's columns", async () => {
        // Arrange: a list and a table of nothing yet
        const home = '$.screens.home.children';
        const shelf = `${home}.shelf`;
        const grid = `${home}.grid`;
        await write([
            { op: 'add', path: '$.screens.home', key: 'shelf', value: { component: 'list' } },
            { op: 'add', path: '$.screens.home', key: 'grid', value: { component: 'table' } }
        ]);
        const scope = (await get(`/scope?path=${encodeURIComponent(shelf)}`)).body;
        const notes = (scope['datasets'] as (DataSet & { kind: string })[]).find((each) => each.kind === 'dataset') as DataSet;
        const read = async (path: string): Promise<{ settings: Record<string, unknown>; slots: Record<string, DataSlot | null> }> =>
            (await get(`/node?path=${encodeURIComponent(path)}`)).body as never;

        // Act: the list
        let node = await read(shelf);
        const shown = await write(showsWrites(shelf, 'list', node.settings, node.slots, notes).operations);
        node = await read(shelf);
        const rowAfterShows = node.slots['row'];
        const changed = await write((rowWrites(shelf, node.slots['row'] ?? null, 'done') ?? { operations: [] }).operations);
        node = await read(shelf);
        const rowAfterChange = node.slots['row'];
        const unlinked = await write(showsWrites(shelf, 'list', node.settings, node.slots, null).operations);
        node = await read(shelf);

        // Act: the table
        let table = await read(grid);
        const tabled = await write(showsWrites(grid, 'table', table.settings, table.slots, notes).operations);
        table = await read(grid);
        const columnsShown = table.settings['columns'];
        const off = await write(columnWrites(grid, table.settings, { name: 'done', type: 'boolean' }, false, 'done').operations);
        table = await read(grid);
        const on = await write(columnWrites(grid, table.settings, { name: 'done', type: 'boolean' }, true, null).operations);
        table = await read(grid);
        const titled = await write(columnTitleWrites(grid, table.settings, 'title', 'Note').operations);
        table = await read(grid);

        // Assert
        expect([shown.status, changed.status, unlinked.status, tabled.status, off.status, on.status, titled.status]).toEqual([200, 200, 200, 200, 200, 200, 200]);
        expect(rowAfterShows).toEqual({ component: 'text', text: 'title', fields: ['title'] });
        expect(rowAfterChange).toEqual({ component: 'text', text: 'done', fields: ['done'] });
        // Nothing takes the link away and keeps the row
        expect(node.settings).not.toHaveProperty('<-items');
        expect(node.slots['row']).toMatchObject({ text: 'done' });
        expect(columnsShown).toEqual({ title: { _title: 'Title', field: 'title' }, done: { _title: 'Done', field: 'done' } });
        expect(table.settings['<-items']).toBe('$.data.notes');
        expect(table.settings['columns']).toEqual({ title: { _title: 'Note', field: 'title' }, done: { _title: 'Done', field: 'done' } });

        // Afterwards
        await write([{ op: 'remove', path: shelf }, { op: 'remove', path: grid }]);
    });

    it('should set and remove a link key and an @id as one checked write each, and refuse either in the middle of a path', async () => {
        // Arrange
        const a = '$.screens.home.children.list.children.a';
        const start = await revision();

        // Act: the text gets a name and a link in place of its literal; then both go and the literal comes back
        const named = await write([
            { op: 'set', path: `${a}.@id`, value: 'first' },
            { op: 'remove', path: `${a}._text` },
            { op: 'set', path: `${a}.<-_text`, value: '$.data.notes.n1.title' }
        ]);
        const linked = (await get(`/node?path=${encodeURIComponent(a)}`)).body;
        const renamed = await write([{ op: 'set', path: `${a}.@id`, value: 'firstText' }]);
        const afterRename = (await get(`/node?path=${encodeURIComponent(a)}`)).body;
        const unlinked = await write([
            { op: 'remove', path: `${a}.<-_text` },
            { op: 'remove', path: `${a}.@id` },
            { op: 'set', path: `${a}._text`, value: 'alpha' }
        ]);
        const plain = (await get(`/node?path=${encodeURIComponent(a)}`)).body;
        const midLink = await write([{ op: 'set', path: '$.screens.home.children.list.<-items.a', value: 'x' }]);
        const midId = await write([{ op: 'set', path: '$.screens.home.children.@id.a', value: 'x' }]);
        const twoWay = await write([{ op: 'set', path: `${a}.<->_text`, value: '$.data.notes.n1.title' }]);

        // Assert
        expect([named.status, renamed.status, unlinked.status]).toEqual([200, 200, 200]);
        expect(named.body['revision']).toBe(start + 1);
        expect(linked).toMatchObject({ id: 'first', settings: { component: 'text', '@id': 'first', '<-_text': '$.data.notes.n1.title' } });
        expect(linked['settings']).not.toHaveProperty('_text');
        expect(afterRename['id']).toBe('firstText');
        expect(plain['id']).toBeNull();
        expect(plain['settings']).toEqual({ component: 'text', _text: 'alpha' });
        expect([midLink.status, midId.status, twoWay.status]).toEqual([400, 400, 400]);
        expect(await revision()).toBe(start + 3);
    });

    it('should refuse a second equal id in a screen, a link to $.server and a link to a record that is not there', async () => {
        // Arrange
        const list = '$.screens.home.children.list.children';
        const start = await revision();
        await write([{ op: 'set', path: `${list}.a.@id`, value: 'same' }]);

        // Act
        const twice = await write([{ op: 'set', path: `${list}.b.@id`, value: 'same' }]);
        const server = await write([{ op: 'remove', path: `${list}.b._text` }, { op: 'set', path: `${list}.b.<-_text`, value: '$.server.secret' }]);
        const missing = await write([{ op: 'remove', path: `${list}.b._text` }, { op: 'set', path: `${list}.b.<-_text`, value: '$.data.notes.nobody.title' }]);
        const codes = (answer: { body: Record<string, unknown> }): string[] => (answer.body['errors'] as { code: string }[]).map((error) => error.code);

        // Assert
        expect([twice.status, server.status, missing.status]).toEqual([400, 400, 400]);
        expect(codes(twice)).toContain('SUI-NODE-ID-TWICE');
        expect(codes(server)).toContain('SUI-LINK-SERVER');
        expect(codes(missing)).toContain('SUI-LINK-MISSING');
        expect(await revision()).toBe(start + 1);

        // Afterwards
        await write([{ op: 'remove', path: `${list}.a.@id` }]);
    });

    it('should take a link of a translated text, dropping its translation, and refuse a link that loops back', async () => {
        // Arrange
        const list = '$.screens.home.children.list.children';
        await tool(tools, 'ui_locale_write', { app: 'notes', screen: 'home', language: 'de', expectedRevision: await revision(), operations: [{ op: 'set', path: 'root.children.list.children.a._text', value: 'Alpha' }] });
        await write([
            { op: 'set', path: `${list}.c`, value: { component: 'textField', '@id': 'c', '<-value': '#d.value' } },
            { op: 'set', path: `${list}.d`, value: { component: 'textField', '@id': 'd' } }
        ]);
        const start = await revision();

        // Act
        const translated = await write([{ op: 'remove', path: `${list}.a._text` }, { op: 'set', path: `${list}.a.<-_text`, value: '$.runtime.sync.status' }]);
        const app = await tool(tools, 'ui_get', { kind: 'apps', name: 'notes' });
        const loop = await write([{ op: 'set', path: `${list}.d.<-value`, value: '#c.value' }]);
        const codes = (answer: { body: Record<string, unknown> }): string[] => (answer.body['errors'] as { code: string }[]).map((error) => error.code);

        // Assert
        expect(translated.status).toBe(200);
        expect((app['value'] as { screens: Record<string, Record<string, unknown>> }).screens['home']).not.toHaveProperty('locales');
        expect(loop.status).toBe(400);
        expect(codes(loop)).toContain('SUI-LINK-CYCLE');
        expect(await revision()).toBe(start + 1);

        // Afterwards
        await write([
            { op: 'remove', path: `${list}.a.<-_text` },
            { op: 'set', path: `${list}.a._text`, value: 'alpha' },
            { op: 'remove', path: `${list}.c` },
            { op: 'remove', path: `${list}.d` }
        ]);
    });

    it("should write what a button's press does as the inspector sends it: a merge for the first action, a set for the list, a remove for the last, and each step back", async () => {
        // Arrange: a button and a second screen; the app's errors and warnings before anything is written
        const go = '$.screens.home.children.go';
        const about = { command: 'navigate', target: 'about' };
        const undo = { command: 'undo' };
        await screens({ action: 'add', name: 'about' });
        await write([{ op: 'add', path: '$.screens.home', key: 'go', value: { component: 'button', _title: 'Go' } }]);
        const problems = async (): Promise<unknown[]> => {
            const checked = await tool(tools, 'ui_validate', { app: 'notes' });
            return [...(checked['errors'] as unknown[]), ...(checked['warnings'] as unknown[])];
        };
        const before = await problems();
        const onOf = async (): Promise<unknown> => ((await get(`/node?path=${encodeURIComponent(go)}`)).body['settings'] as Record<string, unknown>)['on'];
        const start = await revision();
        const steps: { status: number; on: unknown; problems: unknown[] }[] = [];
        const step = async (on: unknown, next: unknown[]): Promise<ReturnType<typeof actionWrites>> => {
            const writes = actionWrites(go, on, 'press', next);
            const answer = await write(writes.operations);
            steps.push({ status: answer.status, on: await onOf(), problems: await problems() });
            return writes;
        };

        // Act: Go to a screen, then Undo after it, the two moved, the first removed, the last removed
        const first = await step(undefined, [about]);
        await step({ press: about }, [about, undo]);
        await step({ press: [about, undo] }, [undo, about]);
        await step({ press: [undo, about] }, [about]);
        const last = await step({ press: about }, []);
        // The inspector's Undo: the last removal taken back, then the first write taken back
        const restored = await write(last.back);
        const restoredOn = await onOf();
        const cleared = await write(first.back);
        const clearedOn = await onOf();
        const gone = await write([{ op: 'merge', path: go, value: { on: { press: { command: 'navigate', target: 'nowhere' } } } }]);

        // Assert: every step is one revision, and none adds an error or a warning
        expect(steps.map((each) => each.status)).toEqual([200, 200, 200, 200, 200]);
        expect(steps.map((each) => each.on)).toEqual([{ press: about }, { press: [about, undo] }, { press: [undo, about] }, { press: about }, undefined]);
        for (const each of steps) expect(each.problems).toEqual(before);
        expect([restored.status, cleared.status]).toEqual([200, 200]);
        expect(restoredOn).toEqual({ press: about });
        expect(clearedOn).toBeUndefined();
        expect(gone.status).toBe(400);
        expect((gone.body['errors'] as { code: string }[]).map((error) => error.code)).toContain('SUI-ROUTE-SCREEN');
        expect(await revision()).toBe(start + 7);

        // Afterwards
        await write([{ op: 'remove', path: go }]);
        await screens({ action: 'delete', name: 'about' });
    });

    it('should give each screen the route params a navigate needs, and write a Go to a screen to every screen the inspector offers', async () => {
        // Arrange: a button, an about screen, an item screen that needs an id, and a list screen whose page has a default
        const go = '$.screens.home.children.go';
        await screens({ action: 'add', name: 'about' });
        const item = await tool(tools, 'ui_screen_create', { app: 'notes', name: 'item', expectedRevision: await revision(), params: { id: { type: 'string', required: true } }, root: { component: 'panel' } });
        await tool(tools, 'ui_screen_create', { app: 'notes', name: 'list', expectedRevision: item['revision'], params: { page: { type: 'integer', required: true, default: 1 } }, root: { component: 'panel' } });
        await write([{ op: 'add', path: '$.screens.home', key: 'go', value: { component: 'button', _title: 'Go' } }]);

        // Act: a Go to a screen written to each screen of the scope, the ones offered and the one left out
        const scoped = (await get(`/scope?path=${encodeURIComponent(go)}`)).body['screens'] as { name: string; params: string[]; needs: string[] }[];
        const answers: Record<string, { offered: boolean; status: number; codes: string[] }> = {};
        for (const screen of scoped) {
            const answer = await write(actionWrites(go, undefined, 'press', [{ command: 'navigate', target: screen.name }]).operations);
            if (answer.status === 200) await write([{ op: 'remove', path: `${go}.on` }]);
            answers[screen.name] = { offered: screenFits(screen, []), status: answer.status, codes: ((answer.body['errors'] ?? []) as { code: string }[]).map((error) => error.code) };
        }

        // Assert: the item screen says what it needs and is not offered; every screen offered is written
        expect(scoped.find((screen) => screen.name === 'item')).toMatchObject({ params: ['id'], needs: ['id'] });
        expect(scoped.find((screen) => screen.name === 'list')).toMatchObject({ params: ['page'], needs: [] });
        expect(answers['item']).toEqual({ offered: false, status: 400, codes: expect.arrayContaining(['SUI-ROUTE-PARAMS']) });
        for (const name of ['home', 'about', 'list']) expect(answers[name]).toEqual({ offered: true, status: 200, codes: [] });

        // Afterwards
        await write([{ op: 'remove', path: go }]);
        for (const name of ['about', 'item', 'list']) await screens({ action: 'delete', name });
    });

    it('should refuse to delete a screen a button still goes to, say where, and keep the screen', async () => {
        // Arrange: a button on home that goes to about
        const go = '$.screens.home.children.go';
        await screens({ action: 'add', name: 'about' });
        await write([{ op: 'add', path: '$.screens.home', key: 'go', value: { component: 'button', _title: 'Go', on: { press: { command: 'navigate', target: 'about' } } } }]);

        // Act
        const refused = await screens({ action: 'delete', name: 'about' });
        const listed = await get('/screens');
        await write([{ op: 'remove', path: go }]);
        const deleted = await screens({ action: 'delete', name: 'about' });

        // Assert: refused with the place that goes there; once the button is gone, the delete goes through
        expect(refused.status).toBe(400);
        expect(refused.body['message']).toContain(`${go}.on.press`);
        expect((listed.body['screens'] as { name: string }[]).map((screen) => screen.name)).toEqual(['home', 'about']);
        expect(deleted.status).toBe(200);
    });

    it('should refuse a node write and a screen change without the revision they were made at, or with one that is not a whole number', async () => {
        // Arrange
        const start = await revision();
        const operations = [{ op: 'set', path: '$.screens.home.children.list.children.a._text', value: 'unseen' }];

        // Act: one behind as a text was written as if no revision had been sent
        const unsaid = await send('nodes', { operations });
        const worded = await send('nodes', { operations, revision: String(start - 1) });
        const part = await send('nodes', { operations, revision: start + 0.5 });
        const screenUnsaid = await send('screens', { action: 'add', name: 'unseen' });
        const screenWorded = await send('screens', { action: 'add', name: 'unseen', revision: String(start) });

        // Assert
        expect([unsaid.status, worded.status, part.status, screenUnsaid.status, screenWorded.status]).toEqual([400, 400, 400, 400, 400]);
        expect(String(unsaid.body['message'])).toContain('revision');
        expect(await revision()).toBe(start);
    });

    it('should refuse a name another node of the app has, as its id or its key, in the same tree or another', async () => {
        // Arrange: a named text on the home screen
        const list = '$.screens.home.children.list.children';
        await write([{ op: 'set', path: `${list}.a.@id`, value: 'entry' }]);
        const start = await revision();

        // Act
        const otherTree = await write([{ op: 'set', path: '$.app.@id', value: 'entry' }]);
        const siblingKey = await write([{ op: 'set', path: `${list}.a.@id`, value: 'b' }]);
        const carried = await write([{ op: 'add', path: '$.screens.home.children.list', key: 'c', value: { component: 'text', '@id': 'entry', _text: 'gamma' } }]);
        const ownKey = await write([{ op: 'set', path: `${list}.b.@id`, value: 'b' }]);
        const same = await write([{ op: 'set', path: `${list}.a`, value: { component: 'text', '@id': 'entry', _text: 'alpha' } }]);

        // Assert: the validator looks at one tree and at ids; the route holds a name to one node of the whole app
        expect([otherTree.status, siblingKey.status, carried.status]).toEqual([400, 400, 400]);
        expect((otherTree.body['errors'] as { code: string; path: string }[])[0]).toMatchObject({ code: 'SUI-NODE-ID-TWICE', path: '$.app.@id' });
        expect(String(siblingKey.body['message'])).toContain(`${list}.b`);
        // A node's own key as its id, and a node written over with the id it had, name no other node
        expect([ownKey.status, same.status]).toEqual([200, 200]);
        expect(await revision()).toBe(start + 2);

        // Afterwards
        await write([{ op: 'remove', path: `${list}.a.@id` }, { op: 'remove', path: `${list}.b.@id` }]);
    });

    it('should refuse __proto__ as a step of a path, a key of a value and a name, and write nothing', async () => {
        // Arrange
        const a = '$.screens.home.children.list.children.a';
        const start = await revision();

        // Act: JSON text, so the key is the value's own
        const step = await write([{ op: 'set', path: `${a}.__proto__`, value: { x: 1 } }]);
        const raw = await fetch(`${magnetic.origin}/edit/${appId}/nodes`, {
            method: 'POST',
            headers: { Cookie: alice, Origin: magnetic.origin, 'Content-Type': 'application/json' },
            body: `{ "revision": ${start}, "operations": [{ "op": "merge", "path": "${a}", "value": { "__proto__": { "x": 1 } } }] }`
        });
        const name = await write([{ op: 'set', path: `${a}.@id`, value: '__proto__' }]);

        // Assert: none is reported as written, and the revision stays
        expect([step.status, raw.status, name.status]).toEqual([400, 400, 400]);
        expect(await revision()).toBe(start);
    });

    it('should take a write of more than twenty operations, as a rename of a part many others name sends, and refuse more than the tool takes', async () => {
        // Arrange
        const start = await revision();
        const one = { op: 'set', path: '$.screens.home.children.list.children.a._text', value: 'alpha' };

        // Act
        const many = await write(Array.from({ length: 23 }, () => one));
        const tooMany = await write(Array.from({ length: 51 }, () => one));

        // Assert
        expect(many.status, JSON.stringify(many.body)).toBe(200);
        expect(tooMany.status).toBe(400);
        expect(String(tooMany.body['message'])).toContain('1 to 50');
        expect(await revision()).toBe(start + 1);
    });

    it('should not count a text that only holds #name as a place that names the part', async () => {
        // Arrange: b writes a text that mentions #entry, and hides the part named entry
        const list = '$.screens.home.children.list.children';
        await write([
            { op: 'set', path: `${list}.a.@id`, value: 'entry' },
            { op: 'set', path: `${list}.b`, value: { component: 'button', _title: 'Go', on: { press: [{ command: 'set', target: '$.data.notes.n1.title', value: 'Issue #entry closed' }, { command: 'set', target: '#entry.hidden', value: true }] } } }
        ]);
        const plain = await write([{ op: 'set', path: `${list}.b.on`, value: { press: { command: 'set', target: '$.data.notes.n1.title', value: 'Issue #entry closed' } } }]);

        // Act
        const told = (await get(`/scope?path=${encodeURIComponent(`${list}.a`)}`)).body['namedBy'];
        await write([{ op: 'set', path: `${list}.b.on`, value: { press: [{ command: 'set', target: '$.data.notes.n1.title', value: 'Issue #entry closed' }, { command: 'set', target: '#entry.hidden', value: true }] } }]);
        const named = (await get(`/scope?path=${encodeURIComponent(`${list}.a`)}`)).body['namedBy'];

        // Assert: only the target is a place; the value is the person's text
        expect(plain.status).toBe(200);
        expect(told).toEqual([]);
        expect(named).toEqual([expect.objectContaining({ kind: 'on', path: `${list}.b.on`, at: [['press', 1, 'target']] })]);

        // Afterwards
        await write([{ op: 'set', path: `${list}.b`, value: { component: 'text', _text: 'beta' } }, { op: 'remove', path: `${list}.a.@id` }]);
    });

    it('should answer the revision a change to the screens left, so a node write at it is no conflict, and refuse a screen change at an old one', async () => {
        // Arrange
        const start = await revision();

        // Act: the Screens panel adds a screen, then the inspector changes a property with the revision that answered
        const added = await screens({ action: 'add', name: 'extra', revision: start });
        const set = await write([{ op: 'set', path: '$.screens.home.children.list.children.a._text', value: 'alpha' }], added.body['revision'] as number);
        const stale = await screens({ action: 'delete', name: 'extra', revision: start });
        const deleted = await screens({ action: 'delete', name: 'extra', revision: set.body['revision'] });

        // Assert
        expect(added.status).toBe(200);
        expect(added.body['revision']).toBe(start + 1);
        expect(set.status).toBe(200);
        expect(set.body['revision']).toBe(start + 2);
        expect(stale.status).toBe(409);
        expect(deleted.status).toBe(200);
        expect(deleted.body['revision']).toBe(await revision());
    });

    it('should list the component library by category, without the app node', async () => {
        // Act
        const { body } = await get('/components');
        const components = body['components'] as { name: string; category: string; summary: string }[];

        // Assert
        expect(body['categories']).toContain('forms');
        expect(components.find((component) => component.name === 'button')).toMatchObject({ category: 'forms', summary: expect.any(String) });
        expect(components.some((component) => component.name === 'app')).toBe(false);
    });

    it('should give the state with the nodes that link each path and the logic that reads and writes it', async () => {
        // Act
        const { status, body } = await get('/state');

        // Assert
        expect(status).toBe(200);
        expect(body['data']).toMatchObject({ notes: { n1: { title: 'First' } } });
        // A linked text only reads its path: the component never writes its content
        expect(body['bindings']).toContainEqual({ path: '$.data.notes.n1.title', node: '$.screens.home.children.title', property: '_text', writes: false });
        expect(body['logic']).toContainEqual(expect.objectContaining({ name: 'finish', reads: ['$.data.notes.{id}.title'], writes: ['$.data.notes.{id}.done'] }));
    });

    it('should give the latest logic runs', async () => {
        // Act
        const { status, body } = await get('/trace');

        // Assert
        expect(status).toBe(200);
        expect(Array.isArray(body['runs'])).toBe(true);
    });

    it("should answer a node's languages, default first, and the translations and the components' own words of each text it holds, leaving out linked texts", async () => {
        // Arrange: an app with a heading translated into German, a linked text and an alert left at its component's text
        const created = await tool(tools, 'ui_app_create', {
            name: 'translated',
            data: { notes: { dataset: 'notes' } },
            home: {
                component: 'panel',
                children: {
                    title: { component: 'text', _text: 'Orders' },
                    shown: { component: 'text', '<-_text': '$.data.notes.n1.title' },
                    notice: { component: 'alert', _text: 'Message', _closeLabel: 'Close' }
                }
            }
        });
        const id = created['id'] as string;
        const appRevision = async (): Promise<number> => (await tool(tools, 'ui_get', { kind: 'apps', name: 'translated', depth: 0 }))['revision'] as number;
        await tool(tools, 'ui_locale_write', { app: 'translated', screen: 'home', language: 'de', expectedRevision: await appRevision(), operations: [{ op: 'set', path: 'root.children.title._text', value: 'Bestellungen' }] });
        const node = async (path: string): Promise<Record<string, unknown>> => (await (await fetch(`${magnetic.origin}/edit/${id}/node?path=${encodeURIComponent(path)}`, { headers: { Cookie: alice } })).json()) as Record<string, unknown>;

        // Act
        const title = await node('$.screens.home.children.title');
        const shown = await node('$.screens.home.children.shown');
        const notice = await node('$.screens.home.children.notice');
        const root = await node('$.screens.home');
        // The French for the alert written as the inspector writes it: the node's path below its tree
        const saved = await fetch(`${magnetic.origin}/edit/${id}/views/locale`, {
            method: 'POST',
            headers: { Cookie: alice, Origin: magnetic.origin, 'Content-Type': 'application/json' },
            body: JSON.stringify({ revision: await appRevision(), language: 'fr', writes: [{ tree: 'home', op: 'set', path: 'root.children.notice._text', value: 'Avis' }] })
        });
        const noticeAfter = await node('$.screens.home.children.notice');

        // Assert
        expect(title).toMatchObject({ tree: 'home', languages: ['en', 'de'], translations: { _text: { de: 'Bestellungen' } }, library: { _text: {} } });
        expect(shown['translations']).toEqual({});
        expect(notice['translations']).toEqual({ _text: {}, _closeLabel: {} });
        expect((notice['library'] as Record<string, unknown>)['_text']).toEqual({ de: 'Nachricht', es: 'Mensaje', fr: 'Message' });
        // The panel's toggle label is its component's text, which a language the library lacks must translate too
        expect(root['translations']).toEqual({ _toggleLabel: {} });
        expect(saved.status).toBe(200);
        expect(noticeAfter).toMatchObject({ languages: ['en', 'de', 'fr'], translations: { _text: { fr: 'Avis' } } });
    });

    it("should list a text left at its component's default, so translating every listed text leaves the language check with nothing missing", async () => {
        // Arrange: a panel holding an alert, its close label and the panel's toggle label left at their components' texts
        const created = await tool(tools, 'ui_app_create', { name: 'defaults', home: { component: 'panel', children: { a: { component: 'alert', _text: 'Saved' } } } });
        const id = created['id'] as string;
        const appRevision = async (): Promise<number> => (await tool(tools, 'ui_get', { kind: 'apps', name: 'defaults', depth: 0 }))['revision'] as number;
        const node = async (path: string): Promise<Record<string, unknown>> => (await (await fetch(`${magnetic.origin}/edit/${id}/node?path=${encodeURIComponent(path)}`, { headers: { Cookie: alice } })).json()) as Record<string, unknown>;
        const translate = async (path: string, value: string): Promise<number> =>
            (
                await fetch(`${magnetic.origin}/edit/${id}/views/locale`, {
                    method: 'POST',
                    headers: { Cookie: alice, Origin: magnetic.origin, 'Content-Type': 'application/json' },
                    body: JSON.stringify({ revision: await appRevision(), language: 'pt-BR', writes: [{ tree: 'home', op: 'set', path, value }] })
                })
            ).status;
        const missing = async (): Promise<boolean> => JSON.stringify(await tool(tools, 'ui_validate', { app: 'defaults' })).includes('SUI-LOCALE-MISSING');

        // Act: every text the inspector lists for the alert and the panel translated into a language the library lacks
        const alert = await node('$.screens.home.children.a');
        const root = await node('$.screens.home');
        const firstStatus = await translate('root.children.a._text', 'Salvo');
        const missingAfterFirst = await missing();
        const statuses: number[] = [];
        for (const name of Object.keys(alert['translations'] as object).filter((name) => name !== '_text')) statuses.push(await translate(`root.children.a.${name}`, 'x'));
        for (const name of Object.keys(root['translations'] as object)) statuses.push(await translate(`root.${name}`, 'x'));
        const alertAfter = await node('$.screens.home.children.a');

        // Assert
        expect(Object.keys(alert['translations'] as object)).toEqual(expect.arrayContaining(['_text', '_closeLabel']));
        expect((alert['library'] as Record<string, unknown>)['_closeLabel']).toMatchObject({ de: expect.any(String) });
        expect(Object.keys(root['translations'] as object)).toContain('_toggleLabel');
        expect(firstStatus).toBe(200);
        expect(missingAfterFirst).toBe(true);
        expect(statuses.every((status) => status === 200)).toBe(true);
        expect(await missing()).toBe(false);
        expect((alertAfter['translations'] as Record<string, unknown>)['_closeLabel']).toEqual({ 'pt-BR': 'x' });
    });

    it('should keep the inspector routes to signed-in owners', async () => {
        // Act
        const anonymous = await fetch(`${magnetic.origin}/edit/${appId}/state`);

        // Assert
        expect(anonymous.status).toBe(401);
    });
});
