import { defineConfig } from 'vitest/config';

export default defineConfig({
    test: {
        environment: 'node',
        globals: true,
        include: ['src/**/*.test.ts'],
        exclude: ['src/**/*.browser.test.ts'],
        testTimeout: 30000,
        // The server tests start a server and make a database schema in beforeAll; with a worker per core they starve
        // each other of CPU and time out, so a few run at once
        maxWorkers: 4,
        hookTimeout: 60000
    }
});
