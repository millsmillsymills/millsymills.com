// @vitest-environment node
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { parse } from 'yaml';

import setup from './playwright-setup';

const mock = vi.hoisted(() => ({
	index: vi.fn(),
	preview: vi.fn(),
	stop: vi.fn(),
	fetch: vi.fn(),
	launch: vi.fn(),
	close: vi.fn(),
}));

vi.mock('astro', () => ({ preview: mock.preview }));
vi.mock('@playwright/test', () => ({
	chromium: { launch: mock.launch },
	devices: { 'Desktop Chrome': {} },
	defineConfig: (value: unknown) => value,
}));
vi.mock('node:fs', async (original) => {
	const fs = await original<typeof import('node:fs')>();
	return {
		...fs,
		readFileSync: (path: string, encoding: BufferEncoding) =>
			path === 'dist/index.html' ? mock.index() : fs.readFileSync(path, encoding),
	};
});

const origin = 'http://127.0.0.1:4321';
const config = { projects: [{ use: { baseURL: origin } }] };
const server = { host: '127.0.0.1', port: 4321, stop: mock.stop };
const html = '<p>same SHA, current build</p>';
const core = createRequire(import.meta.url).resolve('playwright-core/package.json');
const catalog = JSON.parse(readFileSync(join(dirname(core), 'browsers.json'), 'utf8'));
const shell = catalog.browsers.find(({ name }: { name: string }) =>
	name === 'chromium-headless-shell',
);

beforeEach(() => {
	vi.resetAllMocks();
	vi.stubGlobal('fetch', mock.fetch);
	mock.index.mockReturnValue(Buffer.from(html));
	mock.preview.mockResolvedValue(server);
	mock.fetch.mockResolvedValue(new Response(html));
	mock.launch.mockResolvedValue({ version: () => shell.browserVersion, close: mock.close });
});
afterEach(() => { vi.unstubAllGlobals(); });

it('requires the owned preview on every Playwright run', async () => {
	const loaded = await vi.importActual<{ default: unknown }>(resolve('playwright.config.ts'));
	expect(loaded.default).toMatchObject({
		globalSetup: './tests/playwright-setup.ts', use: { baseURL: origin },
	});
	expect(loaded.default).not.toHaveProperty('webServer');
});

it('keeps the exclusive preview alive until teardown after checking Chromium', async () => {
	const teardown = await setup(config);
	expect(mock.preview).toHaveBeenCalledWith({
		server: { host: server.host, port: server.port }, vite: { preview: { strictPort: true } },
	});
	expect(mock.fetch).toHaveBeenCalledWith(origin, expect.objectContaining({ redirect: 'error' }));
	expect(mock.launch).toHaveBeenCalledOnce();
	expect(mock.close).toHaveBeenCalledOnce();
	expect(mock.stop).not.toHaveBeenCalled();
	await teardown();
	expect(mock.stop).toHaveBeenCalledOnce();
});

it('rejects a project targeting another origin', async () => {
	await expect(setup({ projects: [{ use: { baseURL: 'http://127.0.0.1:4322' } }] }))
		.rejects.toThrow('must target');
	expect(mock.preview).not.toHaveBeenCalled();
});

it('rejects an empty build', async () => {
	mock.index.mockReturnValue(Buffer.alloc(0));
	await expect(setup(config)).rejects.toThrow('Empty dist/index.html');
	expect(mock.preview).not.toHaveBeenCalled();
});

it('never contacts an occupied port', async () => {
	mock.preview.mockRejectedValue(new Error('address in use'));
	await expect(setup(config)).rejects.toThrow('address in use');
	expect(mock.fetch).not.toHaveBeenCalled();
	expect(mock.stop).not.toHaveBeenCalled();
});

it.each([{ host: 'localhost' }, { port: 4322 }])('rejects binding %o', async (change) => {
	mock.preview.mockResolvedValue({ ...server, ...change });
	await expect(setup(config)).rejects.toThrow('did not bind');
	expect(mock.fetch).not.toHaveBeenCalled();
	expect(mock.stop).toHaveBeenCalledOnce();
});

it.each([[404, html], [200, '<p>same SHA, old build</p>']] as const)(
	'rejects a response with status %i and body %s',
	async (status, body) => {
		mock.fetch.mockResolvedValue(new Response(body, { status }));
		await expect(setup(config)).rejects.toThrow('does not match');
		expect(mock.launch).not.toHaveBeenCalled();
		expect(mock.stop).toHaveBeenCalledOnce();
	},
);

it('stops the preview on timeout without launching Chromium', async () => {
	mock.fetch.mockRejectedValue(new Error('timeout'));
	await expect(setup(config)).rejects.toThrow('timeout');
	expect(mock.launch).not.toHaveBeenCalled();
	expect(mock.stop).toHaveBeenCalledOnce();
});

it('stops the preview if the browser cannot launch', async () => {
	mock.launch.mockRejectedValue(new Error('missing executable'));
	await expect(setup(config)).rejects.toThrow('missing executable');
	expect(mock.stop).toHaveBeenCalledOnce();
});

it('closes a browser with the wrong version and stops the preview', async () => {
	mock.launch.mockResolvedValue({ version: () => '0.0.0', close: mock.close });
	await expect(setup(config)).rejects.toThrow('install --only-shell chromium');
	expect(mock.close).toHaveBeenCalledOnce();
	expect(mock.stop).toHaveBeenCalledOnce();
});

const runner = 'node_modules/.bin/playwright test --project=chromium';
const build = 'npm run build';
const relevant = /^(?:npm run (?:build|test:e2e)|.*playwright test|.*astro build)/;

it('uses the local CI build once', () => {
	const script = readFileSync('scripts/ci-local.sh', 'utf8');
	const lines = script.split('\n').map((line) => line.trim());
	expect(lines.filter((line) => relevant.test(line))).toEqual([build, runner]);
	expect(lines.indexOf('export CI=true')).toBeGreaterThan(lines.indexOf(runner));
});

it('uses the hosted CI build once and requires the browser tests', () => {
	const workflow = parse(readFileSync('.github/workflows/ci.yml', 'utf8'));
	const steps: { name?: string; run?: string }[] = workflow.jobs.astro.steps;
	const commands = steps.filter(({ run }) => run && relevant.test(run));
	expect(commands.map(({ name, ...step }) => step)).toEqual([{ run: build }, { run: runner }]);
});

it('keeps one fresh build for standalone runs', () => {
	const { scripts } = JSON.parse(readFileSync('package.json', 'utf8'));
	expect(scripts['pretest:e2e']).toBe(build);
	expect(scripts['test:e2e']).toBe('playwright test');
});
