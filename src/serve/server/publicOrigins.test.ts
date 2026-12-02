import { request } from 'node:http';
import { APP_PAGE_CSP } from '@punyts/statenet/stateui';
import type { PreviewBrowser } from '@punyts/statenet/stateui';
import type { TestDatabase } from '@punyts/statenet-pg/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { edgeTestDatabase } from '../testing/testDb.js';
import { startPgEdge } from '../backend.js';
import type { RunningPgEdge } from '../backend.js';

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

interface Answer {
    readonly status: number;
    readonly headers: Record<string, string | string[] | undefined>;
    readonly body: string;
}

/** A GET with the `Host` a proxy passes on, which fetch does not let a caller set */
function getAs(host: string, port: number, path: string): Promise<Answer> {
    return new Promise((resolve, reject) => {
        const req = request({ host: '127.0.0.1', port, path, headers: { Host: host } }, (response) => {
            let body = '';
            response.setEncoding('utf8');
            response.on('data', (chunk: string) => (body += chunk));
            response.on('end', () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body }));
        });
        req.on('error', reject);
        req.end();
    });
}

describe('A server behind a proxy, at two public origins', () => {
    const databases: TestDatabase[] = [];
    let magnetic: RunningPgEdge;
    let port: number;

    beforeAll(async () => {
        const database = await edgeTestDatabase();
        databases.push(database);
        magnetic = await startPgEdge({
            database: database.db,
            host: '127.0.0.1',
            port: 0,
            report: { info: () => undefined },
            starter: 'none',
            browser: noBrowser,
            publicOrigin: 'https://magnetic.example',
            runtimeOrigin: 'https://run.magnetic.example'
        });
        // who runs the server is a setting
        await magnetic.settings.save({ ...magnetic.settings.record, operator: 'Example Operator', contactEmail: 'privacy@magnetic.example' });
        port = magnetic.port;
    });

    afterAll(async () => {
        await magnetic?.stop();
        await Promise.all(databases.splice(0).map((test) => test.drop()));
    });

    it('should give a page the public runtime origin, and run its app in the page with no frame', async () => {
        // Act
        const page = await getAs('magnetic.example', port, '/signin');

        // Assert
        expect(page.status).toBe(200);
        expect(page.headers['content-security-policy']).toBe(APP_PAGE_CSP);
        expect(page.body).toMatch(/https:\/\/run\.magnetic\.example\/runtime\/[^"]+\.html/);
    });

    it('should let only the public page origin frame the runtime page', async () => {
        // Arrange
        const page = await getAs('magnetic.example', port, '/signin');
        const path = (/https:\/\/run\.magnetic\.example(\/runtime\/[^"]+\.html)/.exec(page.body) as RegExpExecArray)[1] as string;

        // Act
        const runtime = await getAs('run.magnetic.example', magnetic.runtimePort, path);

        // Assert
        expect(runtime.status).toBe(200);
        expect(runtime.headers['content-security-policy']).toContain('frame-ancestors https://magnetic.example');
    });

    it('should refuse a host name it was not given', async () => {
        // Act
        const page = await getAs('elsewhere.example', port, '/signin');
        const runtime = await getAs('elsewhere.example', magnetic.runtimePort, '/runtime/runtime.css');

        // Assert
        expect(page.status).toBe(403);
        expect(runtime.status).toBe(403);
    });

    it('should show who runs it and where privacy requests go, without a sign-in', async () => {
        // Act
        const page = await getAs('magnetic.example', port, '/privacy');

        // Assert
        expect(page.status).toBe(200);
        expect(page.headers['content-type']).toContain('text/html');
        expect(page.body).toContain('Magnetic is run by Example Operator');
        expect(page.body).toContain('href="mailto:privacy@magnetic.example"');
        expect(page.body).toContain('Anthropic');
    });

    it('should still answer a health check on loopback', async () => {
        // Act
        const page = await getAs('127.0.0.1', port, '/signin');

        // Assert
        expect(page.status).toBe(200);
    });
});

describe('Starting with a runtime origin', () => {
    const databases: TestDatabase[] = [];

    afterAll(async () => {
        await Promise.all(databases.splice(0).map((test) => test.drop()));
    });

    async function startWith(origins: { publicOrigin?: string; runtimeOrigin: string }): Promise<RunningPgEdge> {
        const database = await edgeTestDatabase();
        databases.push(database);
        return startPgEdge({ database: database.db, host: '127.0.0.1', port: 0, report: { info: () => undefined }, starter: 'none', browser: noBrowser, ...origins });
    }

    it('should refuse one without a public origin', async () => {
        // Act and assert
        await expect(startWith({ runtimeOrigin: 'https://run.magnetic.example' })).rejects.toThrow('needs a public origin');
    });

    it('should refuse one on the same host as the public origin, where an app could reach the session cookie', async () => {
        // Act and assert
        await expect(startWith({ publicOrigin: 'https://magnetic.example', runtimeOrigin: 'https://magnetic.example' })).rejects.toThrow('another host');
    });
});
