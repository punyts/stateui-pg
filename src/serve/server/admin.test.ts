import type { PreviewBrowser } from '@punyts/statenet/stateui';
import type { TestDatabase } from '@punyts/statenet-pg/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Budgets } from '@punyts/statenet-pg/edge';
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

describe('The admin pages over HTTP', () => {
    let test: TestDatabase;
    let magnetic: RunningPgEdge;
    let admin: string;
    let bob: string;
    let bobId: string;
    let carolId: string;
    const LIMITS = { perUserTotal: 5, monthly: 100 };
    const signIn = async (user: string): Promise<{ cookie: string; id: string }> => {
        const response = await fetch(`${magnetic.origin}/signin/dev`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ user }).toString(), redirect: 'manual' });
        const cookie = (response.headers.get('set-cookie') ?? '').split(';')[0] as string;
        return { cookie, id: (await magnetic.sessions.find(cookie.split('=')[1] as string))?.userId as string };
    };
    const get = (path: string, cookie: string): Promise<Response> => fetch(`${magnetic.origin}${path}`, { redirect: 'manual', headers: { Cookie: cookie } });
    /** The data the admin app's page writes into it, by state path */
    const data = async (path: string, cookie: string): Promise<Record<string, Record<string, unknown>>> => {
        const html = await (await get(path, cookie)).text();
        return JSON.parse(/<script type="application\/json" id="page-app-data">(.*?)<\/script>/s.exec(html)?.[1] as string) as Record<string, Record<string, unknown>>;
    };
    const post = (path: string, cookie: string, form: Record<string, string>): Promise<Response> =>
        fetch(`${magnetic.origin}${path}`, { method: 'POST', redirect: 'manual', headers: { Cookie: cookie, Origin: magnetic.origin, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form).toString() });

    beforeAll(async () => {
        test = await edgeTestDatabase();
        magnetic = await startPgEdge({
            database: test.db,
            host: '127.0.0.1',
            port: 0,
            report: { info: () => undefined },
            devUsers: ['alice', 'bob', 'carol'],
            starter: 'none',
            browser: noBrowser,
            admins: ['Ops@Example.com'],
            agent: { budgets: LIMITS }
        });
        // the beta's places are a setting
        await magnetic.settings.save({ ...magnetic.settings.record, places: 2 });
        const alice = await signIn('alice');
        admin = alice.cookie;
        await magnetic.database.query("UPDATE app_user SET email = 'ops@example.com', email_verified = true, created_at = '2026-11-01' WHERE id = $1", [alice.id]);
        const b = await signIn('bob');
        bob = b.cookie;
        bobId = b.id;
        await magnetic.database.query("UPDATE app_user SET email = 'bob@example.com', created_at = '2026-11-02' WHERE id = $1", [bobId]);
        carolId = (await signIn('carol')).id;
        await magnetic.database.query("UPDATE app_user SET created_at = '2026-11-03' WHERE id = $1", [carolId]);
        await magnetic.database.query("INSERT INTO feedback (id, user_id, kind, text, app_name, context) VALUES (gen_random_uuid(), $1, 'bug', 'The <chart> is blank', 'sales', '{\"size\":\"phone\"}')", [bobId]);
    }, 60_000);

    afterAll(async () => {
        await magnetic.stop();
        await test.drop();
    });

    it('should be no page at all to someone who is not an admin, even with the email unverified', async () => {
        expect((await get('/admin', bob)).status).toBe(404);
        await magnetic.database.query("UPDATE app_user SET email = 'ops@example.com', email_verified = false WHERE id = $1", [bobId]);
        expect((await get('/admin/people', bob)).status).toBe(404);
        await magnetic.database.query("UPDATE app_user SET email = 'bob@example.com' WHERE id = $1", [bobId]);
        expect((await fetch(`${magnetic.origin}/admin`, { redirect: 'manual' })).headers.get('location')).toBe('/signin?next=%2Fadmin');
    });

    it('should show the numbers, with the open feedback and the places left', async () => {
        // Act
        const page = await data('/admin', admin);

        // Assert
        expect(page['$.data.admin']).toMatchObject({ section: 'overview', people: '3', openFeedback: '1', agentThisMonth: '$0.00 of $100.00' });
        expect(page['$.data.admin']?.['freeLine']).toContain('$5.00 once, to the first 2 people. No places are left.');
    });

    it('should list open feedback and mark it done and open again, by form and by request effect', async () => {
        // Act
        const open = await data('/admin/feedback', admin);
        const id = Object.keys(open['$.data.feedback'] ?? {})[0] as string;
        const done = await post(`/admin/feedback/${id}`, admin, { status: 'done', back: '/admin/feedback?status=open' });
        const after = await data('/admin/feedback?status=open&done=done', admin);
        const all = await data('/admin/feedback?status=all&kind=bug', admin);
        const effect = await fetch(`${magnetic.origin}/admin/feedback/${id}`, { method: 'POST', headers: { Cookie: admin, Origin: magnetic.origin, Accept: 'application/json', 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'done', back: '/admin/feedback?status=all&kind=bug', at: '1' }) });
        const elsewhere = await post(`/admin/feedback/${id}`, admin, { status: 'open', back: 'https://evil.example/' });

        // Assert
        expect(open['$.data.feedback']?.[id]).toMatchObject({ id, title: 'Bug · bob', text: 'The <chart> is blank', open: true, closed: false });
        expect((open['$.data.feedback']?.[id] as { note: string }).note).toContain('in sales · phone');
        expect(done.headers.get('location')).toBe('/admin/feedback?status=open&done=done');
        expect(after['$.data.feedback']).toEqual({});
        expect(after['$.data.admin']).toMatchObject({ section: 'feedback', notice: 'Marked done.', status: 'open', statusNow: 'open', back: '/admin/feedback?status=open' });
        expect(Object.keys(all['$.data.feedback'] ?? {})).toEqual([id]);
        expect(all['$.data.admin']).toMatchObject({ status: 'all', kind: 'bug' });
        expect(await effect.json()).toEqual({ next: '/admin/feedback?status=all&kind=bug&done=done' });
        expect(elsewhere.headers.get('location')).toBe('/admin/feedback?done=open');
        expect((await post(`/admin/feedback/${id}`, bob, { status: 'done' })).status).toBe(404);
    });

    it('should list people in sign-in order with who got the allowance, and give agent use that lets them start a turn', async () => {
        // Arrange: carol is third, so she got nothing
        const budgets = new Budgets(magnetic.database, { ...LIMITS, allowanceUsers: 2 });
        expect(await budgets.check(carolId)).toMatch(/first 2 people/);

        // Act
        const refused = await post(`/admin/people/${carolId}/give`, admin, { dollars: '5000', note: 'typo' });
        const given = await post(`/admin/people/${carolId}/give`, admin, { dollars: '$2.50', note: 'Beta tester' });
        const page = await data(given.headers.get('location') as string, admin);
        const refusedAsEffect = await fetch(`${magnetic.origin}/admin/people/${carolId}/give`, { method: 'POST', headers: { Cookie: admin, Origin: magnetic.origin, Accept: 'application/json', 'Content-Type': 'application/json' }, body: JSON.stringify({ dollars: '0', at: '1' }) });

        // Assert
        expect(refused.status).toBe(400);
        expect(given.headers.get('location')).toBe(`/admin/people?gave=${carolId}&dollars=2.5`);
        expect(page['$.data.admin']).toMatchObject({ section: 'people', notice: 'Gave carol $2.50 of agent use.' });
        expect(Object.values(page['$.data.people'] ?? {}).map((row) => (row as { name: string }).name)).toEqual(['alice', 'bob', 'carol']);
        expect(page['$.data.people']?.[carolId]).toMatchObject({ free: '$0.00', given: '$2.50', left: '$2.50' });
        expect(refusedAsEffect.status).toBe(400);
        expect(await refusedAsEffect.json()).toEqual({ message: 'Give between $0.01 and $500.00, in cents at most.' });
        expect(await budgets.check(carolId)).toBeUndefined();
        expect((await magnetic.database.query("SELECT kind, dollars::float AS dollars, note FROM agent_credit WHERE user_id = $1", [carolId])).rows).toEqual([{ kind: 'gift', dollars: 2.5, note: 'Beta tester' }]);
        expect((await post(`/admin/people/${carolId}/give`, bob, { dollars: '5' })).status).toBe(404);
    });

    it("should show Magnetic's settings on the Settings tab and save them, so the privacy page and the sign-in title follow, and refuse a wrong one", async () => {
        // Arrange
        const json = (body: Record<string, string>): Promise<Response> =>
            fetch(`${magnetic.origin}/admin/settings`, { method: 'POST', headers: { Cookie: admin, Origin: magnetic.origin, Accept: 'application/json', 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        const fields = { siteName: 'Acme Apps', sitePlaces: '2', siteTopUps: '10, 25', siteBetaOrg: 'Acme beta', siteCompanyOrg: '', siteOperator: 'Acme Ltd', siteContact: 'privacy@acme.example', at: '1' };
        const before = await data('/admin/settings', admin);
        const privacyBefore = await fetch(`${magnetic.origin}/privacy`);

        // Act
        const saved = await json(fields);
        const refused = await json({ ...fields, sitePlaces: 'many', siteContact: 'nobody' });
        const after = await data('/admin/settings?done=saved', admin);
        const privacy = await (await fetch(`${magnetic.origin}/privacy`)).text();
        const signInPage = await (await fetch(`${magnetic.origin}/signin`)).text();

        // Assert
        expect(before['$.data.admin']).toMatchObject({ section: 'settings', siteName: 'Magnetic', sitePlaces: '2', siteOperator: '' });
        expect(privacyBefore.status).toBe(404);
        expect(await saved.json()).toEqual({ next: '/admin/settings?done=saved' });
        expect(refused.status).toBe(400);
        expect(((await refused.json()) as { message: string }).message).toMatch(/^Not saved: .*whole number.*email address/);
        expect(after['$.data.admin']).toMatchObject({ notice: 'Saved: every page uses them now.', siteName: 'Acme Apps', siteContact: 'privacy@acme.example' });
        expect(privacy).toContain('Acme Apps is run by Acme Ltd');
        expect(signInPage).toContain('<title>Sign in to Acme Apps</title>');
        expect(magnetic.settings.current).toMatchObject({ places: 2, topUps: [10, 25] });
        expect((await post('/admin/settings', bob, { siteName: 'Bob' })).status).toBe(404);
    });
});
