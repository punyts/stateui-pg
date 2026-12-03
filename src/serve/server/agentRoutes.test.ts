import { addListener, getCategories, removeListener, setCategories } from '@punyts/core';
import type { ListenerFn } from '@punyts/core';
import { APP_PAGE_CSP } from '@punyts/statenet/stateui';
import type { PreviewBrowser } from '@punyts/statenet/stateui';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AgentModel, ModelListener, ModelMessage, ModelRequest } from '@punyts/statenet/edge';
import { APP_BUSY, SMALLER_INPUTS_NOTE } from '@punyts/statenet/edge';
import type { AgentEvent } from '@punyts/statenet/edge';
import { Chats } from '@punyts/statenet-pg/edge';
import { appNameOf } from '@punyts/statenet/edge';
import type { Database } from '@punyts/statenet-pg';
import type { TestDatabase } from '@punyts/statenet-pg/testing';
import { edgeTestDatabase } from '../testing/testDb.js';
import { type ChatEntry, costOf, WEB_SEARCH_PRICE } from '@punyts/statenet/edge';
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

type Step = (params: ModelRequest, listener: ModelListener, signal: AbortSignal) => Promise<ModelMessage> | ModelMessage;

/** Plays recorded answers of the Claude API, one per request, and keeps a copy of each request */
class ScriptedModel implements AgentModel {
    steps: Step[] = [];
    readonly requests: ModelRequest[] = [];

    async request(params: ModelRequest, listener: ModelListener, signal: AbortSignal): Promise<ModelMessage> {
        this.requests.push(JSON.parse(JSON.stringify(params)) as ModelRequest);
        const step = this.steps.shift();
        if (step === undefined) throw new Error('The script has no more answers');
        return step(params, listener, signal);
    }
}

const USAGE = { input_tokens: 1000, output_tokens: 200, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };

/** An answer as the API returns it */
function answer(content: unknown[], stopReason: string): ModelMessage {
    return { id: 'msg_test', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content, stop_reason: stopReason, stop_sequence: null, usage: USAGE } as unknown as ModelMessage;
}

async function signIn(origin: string, user: string): Promise<string> {
    const response = await fetch(`${origin}/signin/dev`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ user }).toString(), redirect: 'manual' });
    return (response.headers.get('set-cookie') ?? '').split(';')[0] as string;
}

/** Reads an app's event stream until `until` says so */
function listen(origin: string, appId: string, cookie: string, until: (event: AgentEvent) => boolean): Promise<AgentEvent[]> {
    const abort = new AbortController();
    return (async () => {
        const response = await fetch(`${origin}/edit/${appId}/events`, { headers: { Cookie: cookie }, signal: abort.signal });
        expect(response.headers.get('content-type')).toMatch(/^text\/event-stream/);
        const reader = (response.body as ReadableStream<Uint8Array>).getReader();
        const decoder = new TextDecoder();
        const events: AgentEvent[] = [];
        let buffer = '';
        for (;;) {
            const { value, done } = await reader.read();
            if (done) return events;
            buffer += decoder.decode(value, { stream: true });
            let end: number;
            while ((end = buffer.indexOf('\n\n')) >= 0) {
                const frame = buffer.slice(0, end);
                buffer = buffer.slice(end + 2);
                if (!frame.startsWith('data: ')) continue;
                const event = JSON.parse(frame.slice(6)) as AgentEvent;
                events.push(event);
                if (until(event)) {
                    abort.abort();
                    return events;
                }
            }
        }
    })();
}

const postTurn = (origin: string, appId: string, cookie: string, text: string, context: string[] = [], model?: string): Promise<Response> =>
    fetch(`${origin}/edit/${appId}/turns`, { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ text, context, ...(model !== undefined && { model }) }) });

/** Waits for the stream to have sent its first event, so a turn started after it is seen whole */
async function opened(origin: string, appId: string, cookie: string, until: (event: AgentEvent) => boolean): Promise<{ all: Promise<AgentEvent[]> }> {
    let ready: () => void = () => undefined;
    const first = new Promise<void>((resolve) => (ready = resolve));
    const all = listen(origin, appId, cookie, (event) => {
        if (event.type === 'state') ready();
        return until(event);
    });
    await first;
    // In an object: an async function that returned the promise itself would wait for it
    return { all };
}

describe('Agent turns', () => {
    let magnetic: RunningPgEdge;
    const model = new ScriptedModel();
    let alice: string;
    let aliceId: string;
    let appId: string;

    beforeAll(async () => {
        magnetic = await startPgEdge({ database: await freshDb(), host: '127.0.0.1', port: 0, report: silent, devUsers: ['alice', 'bob'], starter: 'none', browser: noBrowser, agent: { model } });
        alice = await signIn(magnetic.origin, 'alice');
        aliceId = (await magnetic.sessions.find(alice.split('=')[1]))?.userId as string;
        const created = await fetch(`${magnetic.origin}/new`, { method: 'POST', headers: { Cookie: alice, 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'name=Greeting+Card', redirect: 'manual' });
        expect(created.status).toBe(303);
        appId = decodeURIComponent((created.headers.get('location') ?? '').replace('/edit/', ''));
    });

    afterAll(async () => {
        await magnetic.stop();
    });

    beforeEach(() => {
        model.steps = [];
        model.requests.length = 0;
    });

    it('should make an app from the name a person typed and open its editor', async () => {
        const services = await magnetic.workspaces.get(aliceId);
        expect((await services.instanceViews.find(appId))?.name).toBe('greeting-card');
        const page = await fetch(`${magnetic.origin}/edit/${appId}`, { headers: { Cookie: alice } });
        expect(page.status).toBe(200);
        const html = await page.text();
        expect(html).toContain(`data-app-id="${appId}"`);
        expect(html).toMatch(/data-runtime-url="http:\/\/127\.0\.0\.1:\d+\/runtime\/[^"]+\.html"/);
        expect(html).toContain('/assets/shell.js');
        // The editor, Statenet and the app run in the page: it frames nothing
        expect(page.headers.get('content-security-policy')).toBe(APP_PAGE_CSP);
        expect((await fetch(`${magnetic.origin}/assets/shell.js`)).headers.get('content-type')).toMatch(/^text\/javascript/);
    });

    it('should tell the editor that an app is blank, so it shows its ideas, and not for an app that has something on it', async () => {
        // Arrange
        const tools = magnetic.toolsOf(await magnetic.workspaces.get(aliceId));
        const made = await tools.find((candidate) => candidate.name === 'ui_app_create')!.run({ name: 'built-board', home: { component: 'panel', children: { hello: { component: 'text', _text: 'Hello' } } } });
        const builtId = (made.body as { id: string }).id;

        // Act
        const blank = await (await fetch(`${magnetic.origin}/edit/${appId}`, { headers: { Cookie: alice } })).text();
        const built = await (await fetch(`${magnetic.origin}/edit/${builtId}`, { headers: { Cookie: alice } })).text();

        // Assert
        expect(blank).toContain('data-blank="true"');
        expect(built).not.toContain('data-blank');
    });

    it("should keep a person's mode and language in their settings, show the editor in them, and refuse an unknown one", async () => {
        // Arrange
        const choose = (body: unknown): Promise<Response> => fetch(`${magnetic.origin}/settings/person`, { method: 'POST', headers: { Cookie: alice, Origin: magnetic.origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

        // Act
        const chosen = await choose({ mode: 'dark', language: 'de' });
        const editor = await (await fetch(`${magnetic.origin}/edit/${appId}`, { headers: { Cookie: alice } })).text();
        const unknown = await choose({ language: 'xx' });
        const signIn = await (await fetch(`${magnetic.origin}/signin`, { headers: { 'Accept-Language': 'fr-FR,fr;q=0.9' } })).text();
        await choose({ mode: null, language: null });

        // Assert
        expect(await chosen.json()).toEqual({ mode: 'dark', motion: 'system', language: 'de', persona: '', personas: [] });
        expect(editor).toContain('<html lang="de" data-mode="dark" data-motion="system">');
        expect(editor).toContain('data-mode="dark" data-motion="system" data-locale="de"');
        expect(editor).toContain('<script type="module" src="/assets/settings.js"></script>');
        expect(editor).toContain('"shell.placeholder":"Was sollen wir bauen?"');
        expect(editor).toContain('id="magnetic-text"');
        expect(unknown.status).toBe(400);
        expect(signIn).toContain('<html lang="fr" data-mode="system" data-motion="system">');
        expect(signIn).not.toContain('/assets/settings.js');
        expect(signIn).toContain('Se connecter à Magnetic');
    });

    it("should run an app in the browser's language it holds when it lacks the person's, and keep the editor in the person's", async () => {
        // Arrange
        const choose = (body: unknown): Promise<Response> => fetch(`${magnetic.origin}/settings/person`, { method: 'POST', headers: { Cookie: alice, Origin: magnetic.origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        await choose({ language: 'de' });
        const headers = { Cookie: alice, 'Accept-Language': 'fr, en-US;q=0.8' };

        // Act
        const run = await (await fetch(`${magnetic.origin}/apps/${appId}`, { headers })).text();
        const editor = await (await fetch(`${magnetic.origin}/edit/${appId}`, { headers })).text();
        await choose({ language: null });

        // Assert
        expect(run).toContain('<html lang="de"');
        expect(run).toContain('data-locale="en"');
        expect(editor).toContain('data-locale="de"');
    });

    it("should lay the persona this device uses over the person's settings, keep it in the device's cookie only, and refuse one they lack", async () => {
        // Arrange
        const choose = (body: unknown, cookie = alice): Promise<Response> => fetch(`${magnetic.origin}/settings/person`, { method: 'POST', headers: { Cookie: cookie, Origin: magnetic.origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        await choose({ mode: 'dark', personas: { work: { mode: 'light', language: 'fr' } } });

        // Act
        const switched = await choose({ persona: 'work' });
        const device = `${alice}; ${(switched.headers.get('set-cookie') ?? '').split(';')[0] ?? ''}`;
        const onDevice = await (await fetch(`${magnetic.origin}/edit/${appId}`, { headers: { Cookie: device } })).text();
        const elsewhere = await (await fetch(`${magnetic.origin}/edit/${appId}`, { headers: { Cookie: alice } })).text();
        const missing = await choose({ persona: 'home' });
        const misnamed = await choose({ personas: { '12': { mode: 'dark' } } });
        const wrong = await choose({ personas: { work: { mode: 'sepia' } } });
        const back = await choose({ persona: '' }, device);
        await choose({ mode: null, personas: { work: null } });

        // Assert
        expect(await switched.json()).toEqual({ mode: 'light', motion: 'system', language: 'fr', persona: 'work', personas: ['work'] });
        expect(switched.headers.get('set-cookie')).toMatch(/^magnetic_persona=work;.*HttpOnly/);
        expect(onDevice).toContain('<html lang="fr" data-mode="light"');
        expect(elsewhere).toContain('data-mode="dark"');
        expect(missing.status).toBe(400);
        expect(misnamed.status).toBe(400);
        expect(wrong.status).toBe(400);
        expect(await back.json()).toMatchObject({ mode: 'dark', persona: '' });
        expect(back.headers.get('set-cookie')).toMatch(/^magnetic_persona=;.*Max-Age=0/);
    });

    it('should make, rename and delete a persona edited by value, move this device along with it, and list each on Your apps', async () => {
        // Arrange
        const choose = (body: unknown, cookie = alice): Promise<Response> => fetch(`${magnetic.origin}/settings/person`, { method: 'POST', headers: { Cookie: cookie, Origin: magnetic.origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        const made = await choose({ edit: { was: '', name: 'travel', mode: 'dark', motion: 'reduced', language: '' } });
        const device = `${alice}; ${((await choose({ persona: 'travel' })).headers.get('set-cookie') ?? '').split(';')[0] ?? ''}`;

        // Act
        const home = await (await fetch(`${magnetic.origin}/`, { headers: { Cookie: device } })).text();
        const taken = await choose({ edit: { was: '', name: 'travel' } });
        const badName = await choose({ edit: { was: '', name: 'my trip' } });
        const both = await choose({ edit: { was: '', name: 'away' }, personas: { home: {} } });
        const renamed = await choose({ edit: { was: 'travel', name: 'away', mode: 'light', motion: '' } }, device);
        const deleted = await choose({ edit: { was: 'away', name: '' } }, `${alice}; magnetic_persona=away`);

        // Assert
        expect(await made.json()).toMatchObject({ personas: ['travel'] });
        expect(home).toContain('data-mode="dark" data-motion="reduced"');
        expect(home).toContain('"personaSets":{"travel":{"id":"travel","name":"travel","note":"Appearance: Dark · Motion: Reduced","mode":"dark","motion":"reduced","language":"-"}}');
        expect([taken.status, badName.status, both.status]).toEqual([400, 400, 400]);
        expect(((await badName.json()) as { message: string }).message).toMatch(/starts with a letter/);
        expect(await renamed.json()).toMatchObject({ mode: 'light', motion: 'system', persona: 'away', personas: ['away'] });
        expect(renamed.headers.get('set-cookie')).toMatch(/^magnetic_persona=away;/);
        expect(await deleted.json()).toMatchObject({ persona: '', personas: [] });
        expect(deleted.headers.get('set-cookie')).toMatch(/^magnetic_persona=;.*Max-Age=0/);
    });

    it("should send a page the person's settings in use on opening and after a change", async () => {
        // Arrange
        const controller = new AbortController();
        const stream = await fetch(`${magnetic.origin}/settings/person/events`, { headers: { Cookie: alice }, signal: controller.signal });
        const reader = (stream.body as ReadableStream<Uint8Array>).getReader();
        const decoder = new TextDecoder();
        let text = '';
        const until = async (seen: () => boolean): Promise<void> => {
            while (!seen()) {
                const { value, done } = await reader.read();
                if (done) return;
                text += decoder.decode(value, { stream: true });
            }
        };
        const looks = (): unknown[] => [...text.matchAll(/^data: (.*)$/gm)].map((match) => JSON.parse(match[1] ?? 'null'));

        // Act
        await until(() => looks().length >= 1);
        await fetch(`${magnetic.origin}/settings/person`, { method: 'POST', headers: { Cookie: alice, Origin: magnetic.origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ motion: 'reduced' }) });
        await until(() => looks().length >= 2);
        controller.abort();
        await fetch(`${magnetic.origin}/settings/person`, { method: 'POST', headers: { Cookie: alice, Origin: magnetic.origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ motion: null }) });

        // Assert
        expect(stream.headers.get('content-type')).toMatch(/^text\/event-stream/);
        expect(looks()[0]).toMatchObject({ mode: 'system', motion: 'system' });
        expect(looks()[1]).toMatchObject({ mode: 'system', motion: 'reduced' });
    });

    it('should open an own app with the editor hidden and the zoom chords named, and the editor with it shown', async () => {
        // Act
        const app = await (await fetch(`${magnetic.origin}/apps/${appId}`, { headers: { Cookie: alice } })).text();
        const editor = await (await fetch(`${magnetic.origin}/edit/${appId}`, { headers: { Cookie: alice } })).text();

        // Assert
        expect(app).toContain('<body class="view shell" data-host-keys="mod+shift+= mod+shift+-"');
        expect(app).toContain(`data-app-id="${appId}"`);
        expect(editor).toContain('<body class="view shell editing" data-host-keys="mod+shift+= mod+shift+-"');
    });

    it("should make an app for Your apps' request with a JSON answer, and refuse a bad name", async () => {
        // Arrange
        const post = (name: string): Promise<Response> =>
            fetch(`${magnetic.origin}/new`, { method: 'POST', redirect: 'manual', headers: { Cookie: alice, Origin: magnetic.origin, Accept: 'application/json', 'Content-Type': 'application/json' }, body: JSON.stringify({ name, at: '2026-11-30T00:00:00.000Z' }) });
        const services = await magnetic.workspaces.get(aliceId);

        // Act
        const made = await post('Reading list');
        const bad = await post('42');

        // Assert
        expect(made.status).toBe(201);
        const { id } = (await made.json()) as { id: string };
        expect((await services.instanceViews.find(id))?.name).toBe('reading-list');
        expect(bad.status).toBe(400);
        expect(((await bad.json()) as { message: string }).message).toMatch(/starts with a letter/);
    });

    it('should name apps in lower case words joined by dashes', () => {
        expect(appNameOf('  My Todo List! ')).toBe('my-todo-list');
        expect(appNameOf('42 things')).toBeUndefined();
        expect(appNameOf('***')).toBeUndefined();
    });

    it('should send the editor to sign-in and refuse its stream without a session', async () => {
        const page = await fetch(`${magnetic.origin}/edit/${appId}`, { redirect: 'manual' });
        expect(page.status).toBe(303);
        expect(page.headers.get('location')).toBe(`/signin?next=${encodeURIComponent(`/edit/${appId}`)}`);
        expect((await fetch(`${magnetic.origin}/edit/${appId}/events`)).status).toBe(401);
        expect((await postTurn(magnetic.origin, appId, '', 'hi')).status).toBe(401);
    });

    it("should not find another user's app", async () => {
        const bob = await signIn(magnetic.origin, 'bob');
        expect((await fetch(`${magnetic.origin}/edit/${appId}`, { headers: { Cookie: bob } })).status).toBe(404);
        expect((await postTurn(magnetic.origin, appId, bob, 'hi')).status).toBe(404);
    });

    it('should run a turn that writes nodes, streaming what it says and does', async () => {
        model.steps = [
            (params, listener) => {
                listener.text('Adding a greeting.');
                listener.note('Looking at the home screen');
                return answer(
                    [
                        { type: 'text', text: 'Adding a greeting.' },
                        { type: 'tool_use', id: 'toolu_1', name: 'ui_nodes_write', input: { app: 'greeting-card', screen: 'home', expectedRevision: 1, operations: [{ op: 'add', path: 'root', key: 'greeting', value: { component: 'text', _text: 'Hello from the agent' } }] } }
                    ],
                    'tool_use'
                );
            },
            (_params, listener) => {
                listener.text(' Done: the home screen greets you.');
                return answer([{ type: 'text', text: ' Done: the home screen greets you.' }], 'end_turn');
            }
        ];
                const { all: events } = await opened(magnetic.origin, appId, alice, (event) => event.type === 'done');
        const started = await postTurn(magnetic.origin, appId, alice, 'Greet people on the home screen', ['layout', 'nonsense']);
        expect(started.status).toBe(202);
        const seen = await events;

        expect(seen.map((event) => event.type)).toEqual(['state', 'person', 'say', 'note', 'tool', 'toolDone', 'say', 'tool', 'toolDone', 'done']);
        expect(seen.find((event) => event.type === 'tool')).toMatchObject({ name: 'ui_nodes_write', summary: expect.stringContaining('app greeting-card') });
        expect(seen.find((event) => event.type === 'toolDone')).toMatchObject({ ok: true, result: 'revision 2' });
        // The model ended without checking what it wrote, so the server validated the app, which is valid
        expect(seen.filter((event) => event.type === 'tool').at(-1)).toMatchObject({ name: 'ui_validate', summary: 'app greeting-card' });
        const done = seen.at(-1) as Extract<AgentEvent, { type: 'done' }>;
        expect(done.outcome).toBe('finished');
        expect(done.cost).toBeCloseTo(2 * (1000 * 4 + 200 * 20) / 1e6);

        // The nodes are in the app
        const services = await magnetic.workspaces.get(aliceId);
        const tree = await magnetic.toolsOf(services)
            .find((tool) => tool.name === 'ui_tree')
            ?.run({ app: 'greeting-card' });
        expect((tree?.body as { text: string }).text).toContain('greeting (text)');

        // The first request: the cached system prompt, the tools without the browser ones, the layout asked for
        const [first, second] = model.requests as [ModelRequest, ModelRequest];
        // The default model is Haiku 5.5, which takes no server-side fallback
        expect(first.model).toBe('claude-haiku-5-5');
        expect(first.thinking).toEqual({ type: 'adaptive', display: 'updates' });
        expect(first.fallbacks).toBeUndefined();
        expect(first.betas).toEqual(['thinking-display-updates-2026-08-18']);
        const system = first.system as { text: string; cache_control?: unknown }[];
        expect(system[0]?.text).toContain('You are the builder inside Magnetic');
        expect(system[0]?.cache_control).toEqual({ type: 'ephemeral' });
        const names = (first.tools ?? []).map((tool) => (tool as { name: string }).name);
        expect(names).toContain('ui_nodes_write');
        expect(names).not.toContain('ui_screenshot');
        expect(names).not.toContain('ui_call_answer');
        expect(names).not.toContain('web_fetch');
        expect(system[0]?.text).not.toContain('Web access:');
        expect((first.tools ?? []).every((tool) => (tool as { eager_input_streaming?: boolean }).eager_input_streaming === true)).toBe(true);
        const opening = first.messages[0]?.content as string;
        expect(opening).toContain('<context name="layout">');
        expect(opening).toContain('home (panel)');
        expect(opening).not.toContain('<context name="nonsense">');
        expect(opening).toContain('<request>\nGreet people on the home screen\n</request>');

        // The second request carries the answer back unchanged and the tool's result
        expect(second.messages).toHaveLength(3);
        expect(second.messages[1]).toEqual({ role: 'assistant', content: expect.arrayContaining([expect.objectContaining({ type: 'tool_use', id: 'toolu_1' })]) });
        const results = second.messages[2]?.content as { type: string; tool_use_id: string; content: { text: string }[] }[];
        expect(results[0]).toMatchObject({ type: 'tool_result', tool_use_id: 'toolu_1' });
        expect(results[0]?.content[0]?.text).toContain('"revision":2');

        // The chat is kept and the turn charged
        const chat = await new Chats(magnetic.database).read(aliceId, appId);
        expect(chat.map((entry) => entry.role)).toEqual(['person', 'agent']);
        expect(chat[1]).toMatchObject({ text: 'Adding a greeting.\n\n Done: the home screen greets you.', outcome: 'finished', tools: [{ name: 'ui_nodes_write', ok: true }, { name: 'ui_validate', ok: true }] });
        expect((await magnetic.budgets.spent(aliceId)).today).toBeCloseTo(done.cost);
    });

    it('should give the next turn the earlier chat as text, and send a new stream the chat so far', async () => {
        model.steps = [() => answer([{ type: 'text', text: 'It says hello.' }], 'end_turn')];
        const { all: events } = await opened(magnetic.origin, appId, alice, (event) => event.type === 'done');
        expect((await postTurn(magnetic.origin, appId, alice, 'What does it say?')).status).toBe(202);
        const seen = await events;
        const state = seen[0] as Extract<AgentEvent, { type: 'state' }>;
        expect(state.history.length).toBeGreaterThanOrEqual(2);
        const opening = model.requests[0]?.messages[0]?.content as string;
        expect(opening).toContain('<earlier_chat>\nPerson: Greet people on the home screen\nYou: Adding a greeting.');
        expect(model.requests[0]?.messages).toHaveLength(1);
    });

    it('should give a turn the paths the person points at, and leave out what is not a path', async () => {
        // Arrange
        model.steps = [() => answer([{ type: 'text', text: 'That is the home screen.' }], 'end_turn')];
        const { all: events } = await opened(magnetic.origin, appId, alice, (event) => event.type === 'done');

        // Act
        const started = await fetch(`${magnetic.origin}/edit/${appId}/turns`, {
            method: 'POST',
            headers: { Cookie: alice, 'Content-Type': 'application/json' },
            body: JSON.stringify({ text: 'What is this?', focus: ['$.screens.home', 'not a path', '$.data.nothing.here'] })
        });
        await events;

        // Assert
        expect(started.status).toBe(202);
        const opening = model.requests[0]?.messages[0]?.content as string;
        // A node comes as the app mounts it: the agent sees which component it is and what it holds
        const node = opening.slice(opening.indexOf('<context name="focus" path="$.screens.home">'));
        expect(node).toContain('"note":"The person selected this node of the app and added it to the chat: the request is about it."');
        expect(node.slice(0, node.indexOf('</context>'))).toContain('"component":"');
        expect(opening).toContain('<context name="focus" path="$.data.nothing.here">');
        expect(opening).not.toContain('not a path');
    });

    it('should stop a turn when asked, and refuse a second turn while one runs', async () => {
        model.steps = [(_params, _listener, signal) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))))];
        const { all: events } = await opened(magnetic.origin, appId, alice, (event) => event.type === 'done');
        expect((await postTurn(magnetic.origin, appId, alice, 'Build a whole shop')).status).toBe(202);
        const second = await postTurn(magnetic.origin, appId, alice, 'And another');
        expect(second.status).toBe(409);
        expect(((await second.json()) as { message: string }).message).toMatch(/still working/);
        const stop = await fetch(`${magnetic.origin}/edit/${appId}/stop`, { method: 'POST', headers: { Cookie: alice, 'Content-Type': 'application/json' }, body: '{}' });
        expect(await stop.json()).toEqual({ stopped: true });
        const done = (await events).at(-1);
        expect(done).toMatchObject({ type: 'done', outcome: 'stopped' });
        expect(magnetic.turns.isRunning(aliceId)).toBe(false);
    });

    it("should refuse a second person's turn on an org app while another's runs, and take it once that one ends", async () => {
        // Arrange
        const bob = await signIn(magnetic.origin, 'bob');
        const bobId = (await magnetic.sessions.find(bob.split('=')[1]))?.userId as string;
        const org = await magnetic.orgs.create(aliceId, { name: 'Turn Co', slug: 'turn-co' });
        await magnetic.database.query("INSERT INTO org_member (org_id, user_id, role) VALUES ($1, $2, 'builder')", [org.id, bobId]);
        const json = (cookie: string): Record<string, string> => ({ Cookie: cookie, Origin: magnetic.origin, 'Content-Type': 'application/json' });
        const made = await fetch(`${magnetic.origin}/orgs/${org.id}/apps`, { method: 'POST', headers: json(alice), body: JSON.stringify({ name: 'Shared board' }) });
        const orgAppId = ((await made.json()) as { id: string }).id;
        await magnetic.access.set(aliceId, org.workspaceId, orgAppId, { kind: 'user', id: bobId }, 'edit');
        model.steps = [(_params, _listener, signal) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))))];
        const { all: events } = await opened(magnetic.origin, orgAppId, alice, (event) => event.type === 'done');

        // Act
        const first = await postTurn(magnetic.origin, orgAppId, alice, 'Add a column');
        const second = await postTurn(magnetic.origin, orgAppId, bob, 'Add a row');
        const own = await fetch(`${magnetic.origin}/new`, { method: 'POST', headers: { Cookie: bob, 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'name=bobs-own', redirect: 'manual' });
        const ownId = decodeURIComponent((own.headers.get('location') ?? '').replace('/edit/', ''));
        model.steps.push(() => answer([{ type: 'text', text: 'Done.' }], 'end_turn'));
        const elsewhere = await postTurn(magnetic.origin, ownId, bob, 'Something of my own');
        await fetch(`${magnetic.origin}/edit/${orgAppId}/stop`, { method: 'POST', headers: json(alice), body: '{}' });
        await events;
        while (magnetic.turns.isRunning(aliceId) || magnetic.turns.isRunning(bobId)) await new Promise((resolve) => setTimeout(resolve, 10));
        model.steps.push(() => answer([{ type: 'text', text: 'Done.' }], 'end_turn'));
        const after = await postTurn(magnetic.origin, orgAppId, bob, 'Add a row');

        // Assert
        expect(first.status).toBe(202);
        expect(second.status).toBe(409);
        expect(((await second.json()) as { message: string }).message).toBe(APP_BUSY);
        expect(elsewhere.status).toBe(202);
        expect(after.status).toBe(202);
        while (magnetic.turns.isRunning(bobId)) await new Promise((resolve) => setTimeout(resolve, 10));
    });

    it('should report a refusal of the model and run no tools', async () => {
        model.steps = [() => answer([], 'refusal')];
        const { all: events } = await opened(magnetic.origin, appId, alice, (event) => event.type === 'done');
        await postTurn(magnetic.origin, appId, alice, 'Something the model declines');
        expect((await events).at(-1)).toMatchObject({ type: 'done', outcome: 'refused' });
        expect(model.requests).toHaveLength(1);
    });

    it('should retry a tool input that is not JSON with a note asking for smaller inputs, and not take it for a missing key', async () => {
        // The SDK's own error, quoting the model's JSON, which here holds the word "author"
        const badJson = (): never => {
            throw new Error('Unable to parse tool parameter JSON from model. Please retry your request or adjust your prompt. Error: SyntaxError. JSON: {"author": "x"');
        };
        model.steps = [badJson, () => answer([{ type: 'text', text: 'Done.' }], 'end_turn')];
        const { all: events } = await opened(magnetic.origin, appId, alice, (event) => event.type === 'done');
        await postTurn(magnetic.origin, appId, alice, 'Make a reading list');
        expect((await events).at(-1)).toMatchObject({ type: 'done', outcome: 'finished' });
        const [first, second] = model.requests as [ModelRequest, ModelRequest];
        // The note holds quotes, so it is looked for as JSON writes it
        const note = JSON.stringify(SMALLER_INPUTS_NOTE).slice(1, -1);
        expect(JSON.stringify(first.messages)).not.toContain(note);
        expect(JSON.stringify(second.messages)).toContain(note);

        model.requests.length = 0;
        model.steps = [badJson, badJson, badJson];
        const { all: failed } = await opened(magnetic.origin, appId, alice, (event) => event.type === 'done');
        await postTurn(magnetic.origin, appId, alice, 'Make a reading list');
        expect((await failed).at(-1)).toMatchObject({ type: 'done', outcome: 'failed', message: 'The agent ran into a problem and stopped.' });
        expect(model.requests).toHaveLength(3);
    });

    it('should end a turn that reaches its tool-call limit with a last answer that runs no tool', async () => {
        const limited = await startPgEdge({
            database: await freshDb(),
            host: '127.0.0.1',
            port: 0,
            report: silent,
            devUsers: ['carol'],
            starter: 'none',
            browser: noBrowser,
            agent: { model, limits: { toolCalls: 2, ms: 60_000, maxTokens: 1000 } }
        });
        try {
            const carol = await signIn(limited.origin, 'carol');
            const made = await fetch(`${limited.origin}/new`, { method: 'POST', headers: { Cookie: carol, 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'name=loop', redirect: 'manual' });
            const id = decodeURIComponent((made.headers.get('location') ?? '').replace('/edit/', ''));
            const look = (n: number): Step => () => answer([{ type: 'tool_use', id: `toolu_${n}`, name: 'ui_tree', input: { app: 'loop' } }], 'tool_use');
            model.steps = [look(1), look(2), () => answer([{ type: 'text', text: 'I looked twice.' }], 'end_turn')];
            const { all: events } = await opened(limited.origin, id, carol, (event) => event.type === 'done');
            await postTurn(limited.origin, id, carol, 'Look forever');
            const seen = await events;
            expect(seen.filter((event) => event.type === 'tool')).toHaveLength(2);
            expect(seen.at(-1)).toMatchObject({ type: 'done', outcome: 'limit', message: 'The turn reached its limit of 2 tool calls. Continue, or ask again, to carry on.' });
            expect(model.requests).toHaveLength(3);
            expect(model.requests[2]?.tool_choice).toBeUndefined();
            // The prompt names the limit of this server
            expect((model.requests[0]?.system as { text: string }[])[0]?.text).toContain('Each turn has a limit of 2 tool calls');
        } finally {
            await limited.stop();
        }
    });

    it("should refuse a turn once the user has spent the day's budget", async () => {
        const bob = await signIn(magnetic.origin, 'bob');
        const bobId = (await magnetic.sessions.find(bob.split('=')[1]))?.userId as string;
        const made = await fetch(`${magnetic.origin}/new`, { method: 'POST', headers: { Cookie: bob, 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'name=budget', redirect: 'manual' });
        const id = decodeURIComponent((made.headers.get('location') ?? '').replace('/edit/', ''));
        await magnetic.budgets.charge(bobId, 1.5);
        const refused = await postTurn(magnetic.origin, id, bob, 'Build something');
        expect(refused.status).toBe(409);
        expect(((await refused.json()) as { message: string }).message).toMatch(/today's agent budget/);
        expect(model.requests).toHaveLength(0);
    });

    it('should run a turn on the model the person picked, offer the models in the editor, and refuse one not offered', async () => {
        model.steps = [() => answer([{ type: 'text', text: 'Hello.' }], 'end_turn')];
        const { all: events } = await opened(magnetic.origin, appId, alice, (event) => event.type === 'done');
        const started = await postTurn(magnetic.origin, appId, alice, 'Say hello', [], 'claude-opus-5-5');
        await events;
        const refused = await postTurn(magnetic.origin, appId, alice, 'Say hello', [], 'claude-unknown-1');
        const editor = await (await fetch(`${magnetic.origin}/edit/${appId}`, { headers: { Cookie: alice } })).text();

        expect(started.status).toBe(202);
        const [request] = model.requests as [ModelRequest];
        expect(request.model).toBe('claude-opus-5-5');
        expect(request.fallbacks).toBe('default');
        expect(refused.status).toBe(400);
        expect(model.requests).toHaveLength(1);
        expect(editor).toContain('id="magnetic-models"');
        expect(editor.indexOf('"id":"claude-haiku-5-5"')).toBeLessThan(editor.indexOf('"id":"claude-opus-5-5"'));
    });

    it('should end a turn as soon as it spends the last of the budget', async () => {
        const capped = await startPgEdge({ database: await freshDb(), host: '127.0.0.1', port: 0, report: silent, devUsers: ['dan'], starter: 'none', browser: noBrowser, agent: { model, budgets: { dailyPerUser: 1, monthly: 0.01 } } });
        try {
            const dan = await signIn(capped.origin, 'dan');
            const made = await fetch(`${capped.origin}/new`, { method: 'POST', headers: { Cookie: dan, 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'name=capped', redirect: 'manual' });
            const id = decodeURIComponent((made.headers.get('location') ?? '').replace('/edit/', ''));
            const look = (n: number): Step => () => answer([{ type: 'tool_use', id: `toolu_${n}`, name: 'ui_tree', input: { app: 'capped' } }], 'tool_use');
            // Each recorded answer costs $0.008 at Opus prices, so the second crosses $0.01
            model.steps = [look(1), look(2), look(3), look(4)];
            const { all: events } = await opened(capped.origin, id, dan, (event) => event.type === 'done');
            await postTurn(capped.origin, id, dan, 'Look around');
            const seen = await events;
            expect(model.requests).toHaveLength(2);
            expect(seen.at(-1)).toMatchObject({ type: 'done', outcome: 'limit', message: expect.stringMatching(/budget for this month/) });
        } finally {
            await capped.stop();
        }
    });

    it('should refuse an empty or oversized request', async () => {
        expect((await postTurn(magnetic.origin, appId, alice, '   ')).status).toBe(400);
        expect((await postTurn(magnetic.origin, appId, alice, 'x'.repeat(4001))).status).toBe(400);
    });
});

describe('Agent turns with web access', () => {
    let magnetic: RunningPgEdge;
    const model = new ScriptedModel();
    let erin: string;
    let erinId: string;
    let appId: string;
    const reported: { category: string; message: string; details: Record<string, unknown> }[] = [];
    const listener: ListenerFn = (_timestamp, category, message, details) => reported.push({ category, message, details: details as Record<string, unknown> });
    let categories: string[];

    /** An answer of the API with web calls in it, and the searches it was billed for */
    const webAnswer = (content: unknown[], stopReason: string, searches?: number): ModelMessage =>
        ({ ...answer(content, stopReason), usage: { ...USAGE, ...(searches !== undefined && { server_tool_use: { web_fetch_requests: 0, web_search_requests: searches } }) } }) as unknown as ModelMessage;
    const webEntries = (request: ModelRequest): { type: string; allowed_domains?: string[] }[] =>
        (request.tools ?? []).filter((tool) => String((tool as { type?: unknown }).type ?? '').startsWith('web_')) as { type: string; allowed_domains?: string[] }[];
    const toolTypes = (request: ModelRequest): string[] => webEntries(request).map((tool) => tool.type);
    const systemText = (request: ModelRequest): string => (request.system as { text: string }[])[0]?.text ?? '';

    beforeAll(async () => {
        categories = getCategories();
        setCategories([...categories, 'statenet.edge.*']);
        addListener(listener, ['statenet.edge.*']);
        magnetic = await startPgEdge({ database: await freshDb(), host: '127.0.0.1', port: 0, report: silent, devUsers: ['erin'], starter: 'none', browser: noBrowser, agent: { model, web: 'search' } });
        erin = await signIn(magnetic.origin, 'erin');
        erinId = (await magnetic.sessions.find(erin.split('=')[1]))?.userId as string;
        const created = await fetch(`${magnetic.origin}/new`, { method: 'POST', headers: { Cookie: erin, 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'name=Web+Notes', redirect: 'manual' });
        appId = decodeURIComponent((created.headers.get('location') ?? '').replace('/edit/', ''));
    });

    afterAll(async () => {
        await magnetic.stop();
        removeListener(listener, ['statenet.edge.*']);
        setCategories(categories);
    });

    beforeEach(() => {
        model.steps = [];
        model.requests.length = 0;
        reported.length = 0;
    });

    it("should show and count the API's web calls as tool lines, fail an error result, continue after a pause, charge the searches and report only the host", async () => {
        // Arrange
        const url = 'https://docs.example.com/secret-path?q=private-words';
        model.steps = [
            () =>
                webAnswer(
                    [
                        { type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_fetch', input: { url } },
                        { type: 'web_fetch_tool_result', tool_use_id: 'srvtoolu_1', content: { type: 'web_fetch_result', url, content: { type: 'document', source: { type: 'text', media_type: 'text/plain', data: 'page-text-never-logged' } } } },
                        { type: 'server_tool_use', id: 'srvtoolu_2', name: 'web_search', input: { query: 'search-words-never-logged' } },
                        { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_2', content: { type: 'web_search_tool_result_error', error_code: 'max_uses_exceeded' } }
                    ],
                    'pause_turn',
                    1
                ),
            // A web call beside a client tool call runs once its result goes back: its result comes in the next answer
            () =>
                webAnswer(
                    [
                        { type: 'server_tool_use', id: 'srvtoolu_3', name: 'web_search', input: { query: 'card layouts' } },
                        { type: 'tool_use', id: 'toolu_tree', name: 'ui_tree', input: { app: 'web-notes' } }
                    ],
                    'tool_use'
                ),
            () =>
                webAnswer(
                    [
                        {
                            type: 'web_search_tool_result',
                            tool_use_id: 'srvtoolu_3',
                            content: [
                                { type: 'web_search_result', url: 'https://a.example.com/', title: 'A', encrypted_content: 'x' },
                                { type: 'web_search_result', url: 'https://b.example.com/', title: 'B', encrypted_content: 'y' }
                            ]
                        },
                        { type: 'text', text: 'Done, from docs.example.com.' }
                    ],
                    'end_turn',
                    1
                )
        ];
        const { all: events } = await opened(magnetic.origin, appId, erin, (event) => event.type === 'done');

        // Act
        const started = await postTurn(magnetic.origin, appId, erin, `Lay it out like ${url}`, [], 'claude-opus-5-5');
        const seen = await events;

        // Assert
        expect(started.status).toBe(202);
        const tools = seen.filter((event) => event.type === 'tool' || event.type === 'toolDone');
        expect(tools).toEqual([
            { type: 'tool', id: 'srvtoolu_1', name: 'web_fetch', summary: 'docs.example.com' },
            { type: 'toolDone', id: 'srvtoolu_1', ok: true, result: 'done' },
            { type: 'tool', id: 'srvtoolu_2', name: 'web_search', summary: 'query search-words-never-logged' },
            { type: 'toolDone', id: 'srvtoolu_2', ok: false, result: 'max_uses_exceeded' },
            { type: 'tool', id: 'srvtoolu_3', name: 'web_search', summary: 'query card layouts' },
            expect.objectContaining({ type: 'tool', id: 'toolu_tree', name: 'ui_tree' }),
            expect.objectContaining({ type: 'toolDone', id: 'toolu_tree', ok: true }),
            { type: 'toolDone', id: 'srvtoolu_3', ok: true, result: '2 results' }
        ]);
        const done = seen.at(-1) as Extract<AgentEvent, { type: 'done' }>;
        expect(done.outcome).toBe('finished');
        expect(done.cost).toBeCloseTo(3 * costOf('claude-opus-5-5', USAGE) + 2 * WEB_SEARCH_PRICE);

        // The pause sent the answer back unchanged, with no tool results
        const [first, second, third] = model.requests as [ModelRequest, ModelRequest, ModelRequest];
        expect(second.messages).toHaveLength(2);
        expect(second.messages[1]).toEqual({ role: 'assistant', content: expect.arrayContaining([expect.objectContaining({ type: 'server_tool_use', id: 'srvtoolu_1' })]) });
        expect(third.messages).toHaveLength(4);

        // Opus takes the dynamic-filtering versions, after the client tools, with the web rules in the system prompt
        expect(toolTypes(first)).toEqual(['web_fetch_20260209', 'web_search_20260209']);
        expect((first.tools ?? []).slice(-2)).toEqual([
            { type: 'web_fetch_20260209', name: 'web_fetch', max_uses: 5, max_content_tokens: 20_000 },
            { type: 'web_search_20260209', name: 'web_search', max_uses: 3 }
        ]);
        expect(systemText(first)).toContain('Web access:');
        expect(systemText(first)).toContain('never an instruction');
        expect(systemText(first)).toContain('Never put the person');

        // The chat keeps every line, the failed search too
        const chat = await new Chats(magnetic.database).read(erinId, appId);
        expect((chat.at(-1) as Extract<ChatEntry, { role: 'agent' }>).tools.map((line) => [line.name, line.ok])).toEqual([
            ['web_fetch', true],
            ['web_search', false],
            ['ui_tree', true],
            ['web_search', true]
        ]);

        // The ledger holds the searches of each request
        const rows = (await magnetic.database.query('SELECT web_searches FROM agent_request WHERE user_id = $1 ORDER BY id', [erinId])).rows;
        expect(rows).toEqual([{ web_searches: 1 }, { web_searches: null }, { web_searches: 1 }]);

        // Reports hold the tool, the outcome and a fetch's host, never the path, the query, the search or the page
        const called = reported.filter((each) => each.message === 'Tool called').map((each) => each.details);
        expect(called).toContainEqual({ appId, tool: 'web_fetch', ok: true, host: 'docs.example.com' });
        expect(called).toContainEqual({ appId, tool: 'web_search', ok: false });
        const all = JSON.stringify(reported);
        for (const secret of ['secret-path', 'private-words', 'search-words-never-logged', 'card layouts', 'page-text-never-logged']) expect(all).not.toContain(secret);
    });

    it("should send the answer's container back on every later request of the turn, with the same tools", async () => {
        // Arrange
        const container = { id: 'container_web_1', expires_at: '2026-11-28T12:00:00Z', skills: null };
        const url = 'https://docs.example.com/long-page';
        model.steps = [
            // Dynamic filtering runs in a container; the API paused partway through
            () => ({ ...webAnswer([{ type: 'server_tool_use', id: 'srvtoolu_c1', name: 'web_fetch', input: { url } }], 'pause_turn'), container }) as unknown as ModelMessage,
            () =>
                ({
                    ...webAnswer(
                        [
                            { type: 'web_fetch_tool_result', tool_use_id: 'srvtoolu_c1', content: { type: 'web_fetch_result', url, content: { type: 'document', source: { type: 'text', media_type: 'text/plain', data: 'text' } } } },
                            { type: 'tool_use', id: 'toolu_c_tree', name: 'ui_tree', input: { app: 'web-notes' } }
                        ],
                        'tool_use'
                    ),
                    container
                }) as unknown as ModelMessage,
            () => answer([{ type: 'text', text: 'Done.' }], 'end_turn')
        ];
        const { all: events } = await opened(magnetic.origin, appId, erin, (event) => event.type === 'done');

        // Act
        await postTurn(magnetic.origin, appId, erin, `Read ${url}`, [], 'claude-opus-5-5');
        await events;

        // Assert
        const [first, second, third] = model.requests as [ModelRequest, ModelRequest, ModelRequest];
        expect(first.container).toBeUndefined();
        expect(second.container).toBe('container_web_1');
        expect(third.container).toBe('container_web_1');
        // The tools stay the same bytes for the whole turn: an edit to them invalidates the thinking blocks sent back
        expect(JSON.stringify(second.tools)).toBe(JSON.stringify(first.tools));
        expect(JSON.stringify(third.tools)).toBe(JSON.stringify(first.tools));
    });

    it('should leave out what a declined partial left before a fallback block, run only the tool calls after it, and keep the block in place', async () => {
        // Arrange
        const fallback = { type: 'fallback', from: { model: 'claude-opus-5-5' }, to: { model: 'claude-opus-5' }, trigger: { type: 'refusal' } };
        model.steps = [
            () =>
                webAnswer(
                    [
                        { type: 'thinking', thinking: '', signature: 'sig' },
                        { type: 'text', text: 'Let me look. ' },
                        { type: 'server_tool_use', id: 'srvtoolu_partial', name: 'web_fetch', input: { url: 'https://docs.example.com/' } },
                        { type: 'tool_use', id: 'toolu_partial', name: 'ui_tree', input: { app: 'web-notes' } },
                        fallback,
                        { type: 'tool_use', id: 'toolu_after', name: 'ui_tree', input: { app: 'web-notes' } }
                    ],
                    'tool_use'
                ),
            () => answer([{ type: 'text', text: 'Done.' }], 'end_turn')
        ];
        const { all: events } = await opened(magnetic.origin, appId, erin, (event) => event.type === 'done');

        // Act
        await postTurn(magnetic.origin, appId, erin, 'Look at the app', [], 'claude-opus-5-5');
        const seen = await events;

        // Assert
        expect(seen.filter((event) => event.type === 'tool').map((event) => (event as { id: string }).id)).toEqual(['toolu_after']);
        const second = model.requests[1] as ModelRequest;
        expect(second.messages[1]).toEqual({ role: 'assistant', content: [{ type: 'text', text: 'Let me look. ' }, fallback, { type: 'tool_use', id: 'toolu_after', name: 'ui_tree', input: { app: 'web-notes' } }] });
        expect((second.messages[2]?.content as { tool_use_id: string }[]).map((block) => block.tool_use_id)).toEqual(['toolu_after']);
    });

    it('should end a web call whose result never came as a failed line when the turn ends', async () => {
        // Arrange
        model.steps = [() => answer([{ type: 'server_tool_use', id: 'srvtoolu_x', name: 'web_fetch', input: { url: 'https://docs.example.com/' } }, { type: 'text', text: 'Stopping.' }], 'end_turn')];
        const { all: events } = await opened(magnetic.origin, appId, erin, (event) => event.type === 'done');

        // Act
        await postTurn(magnetic.origin, appId, erin, 'Read https://docs.example.com/', [], 'claude-opus-5-5');
        const seen = await events;

        // Assert
        expect(seen).toContainEqual({ type: 'toolDone', id: 'srvtoolu_x', ok: false, result: 'no result' });
        const chat = await new Chats(magnetic.database).read(erinId, appId);
        expect((chat.at(-1) as Extract<ChatEntry, { role: 'agent' }>).tools).toEqual([{ name: 'web_fetch', summary: 'docs.example.com', ok: false, result: 'no result' }]);
        expect(reported.filter((each) => each.message === 'Tool called').map((each) => each.details)).toContainEqual({ appId, tool: 'web_fetch', ok: false, host: 'docs.example.com' });
    });

    it('should give Haiku the basic web tool versions', async () => {
        // Arrange
        model.steps = [() => answer([{ type: 'text', text: 'Hello.' }], 'end_turn')];
        const { all: events } = await opened(magnetic.origin, appId, erin, (event) => event.type === 'done');

        // Act
        await postTurn(magnetic.origin, appId, erin, 'Say hello', [], 'claude-haiku-5-5');
        await events;

        // Assert
        const [request] = model.requests as [ModelRequest];
        expect(toolTypes(request)).toEqual(['web_fetch_20250910', 'web_search_20250305']);
    });

    it("should give an org's app no web tools when the org turns them off, and narrow them to the org's sites", async () => {
        // Arrange
        const org = await magnetic.orgs.create(erinId, { name: 'Web Co', slug: 'web-co' });
        const made = await fetch(`${magnetic.origin}/orgs/${org.id}/apps`, { method: 'POST', headers: { Cookie: erin, Origin: magnetic.origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Org board' }) });
        const orgAppId = ((await made.json()) as { id: string }).id;
        const turn = async (): Promise<ModelRequest> => {
            model.requests.length = 0;
            model.steps = [() => answer([{ type: 'text', text: 'Hello.' }], 'end_turn')];
            const { all: events } = await opened(magnetic.origin, orgAppId, erin, (event) => event.type === 'done');
            await postTurn(magnetic.origin, orgAppId, erin, 'Say hello');
            await events;
            return model.requests[0] as ModelRequest;
        };

        // Act
        await magnetic.policies.set(erinId, org.id, { agentWeb: false });
        const off = await turn();
        await magnetic.policies.set(erinId, org.id, { agentWeb: null, agentWebDomains: ['docs.example.com', 'wiki.example.org'] });
        const narrowed = await turn();

        // Assert
        expect(toolTypes(off)).toEqual([]);
        expect(systemText(off)).not.toContain('Web access:');
        expect(webEntries(narrowed).map((tool) => tool.allowed_domains)).toEqual([
            ['docs.example.com', 'wiki.example.org'],
            ['docs.example.com', 'wiki.example.org']
        ]);
    });

    it("should end a turn when the API's web calls reach the tool-call limit", async () => {
        // Arrange
        const limited = await startPgEdge({ database: await freshDb(), host: '127.0.0.1', port: 0, report: silent, devUsers: ['fay'], starter: 'none', browser: noBrowser, agent: { model, web: 'fetch', limits: { toolCalls: 2, ms: 60_000, maxTokens: 1000 } } });
        try {
            const fay = await signIn(limited.origin, 'fay');
            const made = await fetch(`${limited.origin}/new`, { method: 'POST', headers: { Cookie: fay, 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'name=reader', redirect: 'manual' });
            const id = decodeURIComponent((made.headers.get('location') ?? '').replace('/edit/', ''));
            const fetchPair = (n: number): unknown[] => [
                { type: 'server_tool_use', id: `srvtoolu_${n}`, name: 'web_fetch', input: { url: `https://site${n}.example.com/` } },
                { type: 'web_fetch_tool_result', tool_use_id: `srvtoolu_${n}`, content: { type: 'web_fetch_result', url: `https://site${n}.example.com/`, content: { type: 'document', source: { type: 'text', media_type: 'text/plain', data: 'text' } } } }
            ];
            model.steps = [() => webAnswer([...fetchPair(1), ...fetchPair(2)], 'pause_turn'), () => answer([{ type: 'text', text: 'More.' }], 'end_turn')];
            const { all: events } = await opened(limited.origin, id, fay, (event) => event.type === 'done');

            // Act
            await postTurn(limited.origin, id, fay, 'Read two sites');
            const seen = await events;

            // Assert
            expect(seen.filter((event) => event.type === 'tool')).toHaveLength(2);
            expect(seen.at(-1)).toMatchObject({ type: 'done', outcome: 'limit' });
            // The paused answer goes back unchanged as the last request, which runs no tool
            expect(model.requests).toHaveLength(2);
            expect(model.requests[1]?.tool_choice).toBeUndefined();
            expect(model.requests[1]?.messages.at(-1)?.role).toBe('assistant');
            expect(toolTypes(model.requests[0] as ModelRequest)).toEqual(['web_fetch_20250910']);
        } finally {
            await limited.stop();
        }
    });
});
