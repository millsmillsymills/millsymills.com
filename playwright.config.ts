import { defineConfig, devices } from '@playwright/test';

// CI builds once. Standalone npm run test:e2e builds via pretest:e2e.
export default defineConfig({
	testDir: 'tests/e2e',
	globalSetup: './tests/playwright-setup.ts',
	fullyParallel: true,
	forbidOnly: !!process.env['CI'],
	retries: process.env['CI'] ? 1 : 0,
	reporter: process.env['CI'] ? 'github' : 'list',
	use: {
		baseURL: 'http://127.0.0.1:4321',
		trace: 'retain-on-failure',
	},
	projects: [
		{
			name: 'chromium',
			use: { ...devices['Desktop Chrome'] },
		},
	],
});
