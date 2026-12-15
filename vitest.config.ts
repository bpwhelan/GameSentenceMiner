import { defineConfig } from 'vitest/config';

export default defineConfig({
    test: {
        include: [
            'tests/**/*.test.ts',
            'scripts/engine-hooks/lib/**/*.test.ts',
            'electron-src/renderer/**/*.test.ts',
            'electron-src/renderer/**/*.test.tsx',
            'electron-src/shared/**/*.test.ts',
            'GSM_Overlay/tests/yomitan/*.test.js',
        ],
        environment: 'node',
        setupFiles: ['tests/vitest.setup.ts'],
        clearMocks: true,
        restoreMocks: true,
        isolate: true,
        passWithNoTests: false,
        testTimeout: 15000,
    },
});
