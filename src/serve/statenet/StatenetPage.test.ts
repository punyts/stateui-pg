import type { PreviewBrowser } from '@punyts/statenet/stateui';
import type { TestDatabase } from '@punyts/statenet-pg/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { edgeTestDatabase } from '../testing/testDb.js';
import { STATENET_HEARING, STATENET_KEYS } from '@punyts/statenet/edge';
import { startPgEdge } from '../backend.js';
import type { RunningPgEdge } from '../backend.js';

const silent = { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined } as never;
const noBrowser = { open: async () => ({ rendered: false }), rendered: async () => [], screenshot: async () => ({}), interact: async () => ({}), closePage: async () => undefined, close: async () => undefined } as unknown as PreviewBrowser;

interface Node {
    component: string;
    children?: Record<string, Node>;
    content?: Node;
    card?: Node;
    on?: Record<string, unknown>;
}

describe("Statenet's page", () => {
    let magnetic: RunningPgEdge;
    let test: TestDatabase;
    let alice: string;

    beforeAll(async () => {
        test = await edgeTestDatabase();
        magnetic = await startPgEdge({ database: test.db, host: '127.0.0.1', port: 0, report: silent, devUsers: ['alice'], starter: 'none', browser: noBrowser });
        const response = await fetch(`${magnetic.origin}/signin/dev`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ user: 'alice' }).toString(), redirect: 'manual' });
        alice = (response.headers.get('set-cookie') ?? '').split(';')[0] as string;
    }, 60_000);

    afterAll(async () => {
        await magnetic.stop();
        await test.drop();
    });

    it('should serve a signed-in person the canvas around the tree, in every language, with the node ids the page script hears', async () => {
        // Act
        const anonymous = await fetch(`${magnetic.origin}/assets/statenet.json`);
        const served = await fetch(`${magnetic.origin}/assets/statenet.json`, { headers: { Cookie: alice } });
        const body = (await served.json()) as { document: { screens: { home: { root: Node; locales?: Record<string, unknown> } } } };

        // Assert
        expect(anonymous.status).toBe(401);
        expect(served.status).toBe(200);
        const home = body.document.screens.home;
        expect(Object.keys(home.locales ?? {}).sort()).toEqual(['de', 'es', 'fr']);
        const canvas = home.root.children?.[STATENET_KEYS.canvas] as Node;
        expect(canvas).toMatchObject({ component: 'viewport', '<-zoom': '$.data.statenet.view.zoom', '<-inset': '$.data.statenet.inset' });
        expect(canvas).toMatchObject({ '@id': 'canvas' });
        const tree = canvas.content as Node;
        expect(tree).toMatchObject({ component: 'treeDiagram', twoSided: true, leafBlock: 420, '<-nodes': '$.data.statenet.nodes' });
        expect(tree).toMatchObject({ '@id': 'tree' });
        expect(Object.keys(STATENET_HEARING).filter((key) => key.startsWith('tree.')).sort()).toEqual(['tree.layout', 'tree.open', 'tree.select']);
        expect(tree.card?.component).toBe('card');
    }, 60_000);
});
