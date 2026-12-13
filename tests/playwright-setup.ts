import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

import { chromium, type FullProject } from '@playwright/test';
import { preview } from 'astro';

const host = '127.0.0.1';
const port = 4321;
const origin = `http://${host}:${port}`;

async function verifyChromium() {
	const core = createRequire(import.meta.url).resolve('playwright-core/package.json');
	const catalog: { browsers: { name: string; browserVersion?: string }[] } = JSON.parse(
		readFileSync(join(dirname(core), 'browsers.json'), 'utf8'),
	);
	const shell = catalog.browsers.find((browser) => browser.name === 'chromium-headless-shell');
	const browser = await chromium.launch();
	try {
		if (browser.version() !== shell?.browserVersion) {
			throw new Error('Run node_modules/.bin/playwright install --only-shell chromium');
		}
	} finally {
		await browser.close();
	}
}

export default async function setup({ projects }: { projects: Pick<FullProject, 'use'>[] }) {
	if (!projects.length || projects.some(({ use }) => use.baseURL !== origin)) {
		throw new Error(`Playwright must target ${origin}`);
	}
	const expected = readFileSync('dist/index.html');
	if (!expected.length) throw new Error('Empty dist/index.html. Run npm run build.');

	// Strict binding rejects any existing listener before the first HTTP request.
	const server = await preview({
		server: { host, port },
		vite: { preview: { strictPort: true } },
	});
	try {
		if (server.host !== host || server.port !== port) {
			throw new Error(`Astro did not bind ${origin}`);
		}
		const response = await fetch(origin, {
			redirect: 'error',
			signal: AbortSignal.timeout(5000),
		});
		const served = Buffer.from(await response.arrayBuffer());
		if (response.status !== 200 || !expected.equals(served)) {
			throw new Error(`Preview at ${origin} does not match dist/index.html`);
		}
		await verifyChromium();
		return () => server.stop();
	} catch (error) {
		await server.stop();
		throw error;
	}
}
