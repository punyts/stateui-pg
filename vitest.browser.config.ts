import { defineConfig } from 'vitest/config';

export default defineConfig({
    test: {
        environment: 'node',
        globals: true,
        include: ['src/**/*.browser.test.ts'],
        testTimeout: 60000,
        maxWorkers: 2,
        hookTimeout: 60000
    }
});
