import { execFileSync, spawnSync } from 'node:child_process';
import {
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseDocument } from 'yaml';

const checks = [
	'node scripts/assert-no-stray-inline-scripts.mjs',
	'./scripts/assert-fonts-csp.sh',
	'node scripts/assert-og-image-per-app.mjs',
	'node scripts/assert-sri-on-cross-origin-assets.mjs',
	'./scripts/assert-llms-txt-completeness.sh',
	'./scripts/assert-mta-sts-policy.sh',
];

type Step = { name?: string; run?: string; uses?: string; id?: string };
type Job = {
	steps: Step[];
	needs?: string | string[];
	permissions?: Record<string, string>;
	if?: boolean | string;
};

function condition(job: Job) {
	return typeof job.if === 'string' ? job.if.replace(/\s+/g, ' ') : job.if;
}

function workflow(file: string) {
	const document = parseDocument(readFileSync(file, 'utf8'));
	if (document.errors.length) throw document.errors[0];
	return document.toJS();
}

const deploy = workflow('.github/workflows/deploy.yml');
const { build, provenance, deploy: publish, retry, 'notify-failure': notify } = deploy.jobs as
	Record<'build' | 'provenance' | 'deploy' | 'retry' | 'notify-failure', Job>;
const sbom = build.steps.findIndex((step) => step.uses?.startsWith('anchore/sbom-action@'));
const tar = 'tar -czf dist.tar.gz dist/';
// The hash step must not rebuild or replace the checked archive.
const hash = [
	'set -euo pipefail',
	'hashes=$(sha256sum dist.tar.gz | base64 -w0)',
	'echo "hashes=${hashes}" >> "$GITHUB_OUTPUT"',
	'',
].join('\n');

it('validates the final dist in the read-only build before packaging', () => {
	expect(build.permissions).toEqual({ contents: 'read' });
	expect(build).not.toHaveProperty('environment');
	expect(deploy).not.toHaveProperty('defaults');
	expect(build).not.toHaveProperty('defaults');
	expect(build).not.toHaveProperty('continue-on-error');
	// Check the prefix too. An earlier archive would bypass all six checks.
	expect(build.steps.map(({ name, ...step }) => step)).toEqual([
		expect.objectContaining({ uses: expect.stringMatching(/^actions\/checkout@/) }),
		expect.objectContaining({ uses: expect.stringMatching(/^actions\/setup-node@/) }),
		{ run: 'npm ci --ignore-scripts' },
		{ run: 'npm test' },
		{ run: 'npm run check' },
		{ run: 'npm run build' },
		{
			uses: expect.stringMatching(/^anchore\/sbom-action@/),
			with: expect.objectContaining({ 'output-file': 'dist/.well-known/sbom.spdx.json' }),
		},
		...checks.map((run) => ({ run })),
		{ run: tar },
		{ id: 'hash', run: hash },
		{
			uses: expect.stringMatching(/^actions\/upload-artifact@/),
			with: expect.objectContaining({ path: 'dist.tar.gz' }),
		},
	]);
	expect(provenance.needs).toBe('build');
	expect(publish.needs).toEqual(['build', 'provenance']);
	expect(provenance).not.toHaveProperty('if');
	expect(publish).not.toHaveProperty('if');
});

it('keeps scheduled, manual and retry releases on the same build path', () => {
	expect(deploy.on).toEqual({
		schedule: [{ cron: '0 3 1 * *' }],
		workflow_dispatch: {
			inputs: { is_retry: expect.objectContaining({ type: 'boolean', default: false }) },
		},
	});
	expect(build).not.toHaveProperty('needs');
	expect(condition(build)).toBe(
		"${{ github.event_name == 'workflow_dispatch' || github.event_name == 'schedule' || " +
			"(github.event.workflow_run.conclusion == 'success' && " +
			"github.event.workflow_run.head_branch == 'main') }}",
	);

	for (const job of [retry, notify]) {
		expect(job).toBeDefined();
		expect(job).not.toHaveProperty('continue-on-error');
		expect(job.steps).toHaveLength(1);
		expect(job.steps[0]).not.toHaveProperty('if');
		expect(job.steps[0]).not.toHaveProperty('continue-on-error');
	}
	expect(retry.needs).toEqual(['build', 'provenance', 'deploy']);
	expect(condition(retry)).toBe(
		"${{ always() && contains(needs.*.result, 'failure') && github.event_name == 'schedule' }}",
	);
	expect(retry.steps[0]?.run?.trim().split('\n').at(-1)).toBe(
		'gh workflow run deploy.yml --repo "$REPO" --ref main -f is_retry=true',
	);
	expect(notify.needs).toEqual(['build', 'provenance', 'deploy', 'retry']);
	expect(condition(notify)).toBe(
		"${{ always() && ( (github.event_name == 'schedule' && needs.retry.result == 'failure') || " +
			"(github.event_name == 'workflow_dispatch' && github.event.inputs.is_retry == 'true' && " +
			"contains(needs.*.result, 'failure')) ) }}",
	);
	expect(notify.steps[0]?.run?.trim().split('\n').slice(-5)).toEqual([
		'if [ -n "$existing" ]; then',
		'  gh issue comment "$existing" --repo "$REPO" --body "$body"',
		'else',
		'  gh issue create --repo "$REPO" --title "$title" --label "$label" --body "$body"',
		'fi',
	]);
});

it('keeps the six post-build commands in CI and local checks', () => {
	const ci: Step[] = workflow('.github/workflows/ci.yml').jobs.astro.steps;
	const start = ci.findIndex((step) => step.run === 'npm run build');
	expect(start).toBeGreaterThan(0);
	const assertions = ci.slice(start).filter((step) => step.run?.includes('scripts/assert-'));
	expect(assertions.map(({ name, ...step }) => step)).toEqual(checks.map((run) => ({ run })));

	const local = readFileSync('scripts/ci-local.sh', 'utf8').split('\n');
	const buildLine = local.indexOf('npm run build');
	expect(buildLine).toBeGreaterThan(0);
	expect(local.slice(buildLine).filter((line) => checks.includes(line))).toEqual(checks);
});

function fixtureEnvironment(root: string) {
	return { HOME: root, GIT_CONFIG_NOSYSTEM: '1', PATH: process.env['PATH'] };
}

describe('release output', () => {
	let root: string;

	function write(file: string, text: string) {
		mkdirSync(dirname(join(root, file)), { recursive: true });
		writeFileSync(join(root, file), text);
	}

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), 'release-'));
		execFileSync('git', ['init', '-q', '--template=', '-b', 'main'], {
			cwd: root,
			env: fixtureEnvironment(root),
		});
		mkdirSync(join(root, 'scripts/lib'), { recursive: true });
		for (const command of [...checks, 'scripts/lib/lint.sh']) {
			const script = command.replace(/^node /, '');
			copyFileSync(script, join(root, script));
		}
		write('infra/cloudfront.tf', "script-src 'self'");
		write('src/data/apps.ts', "const _APPS_DATA = [\n\t{\n\t\tid: 'demo',\n\t},\n] as const");
		write('src/data/pgp.ts', "{ fingerprint: 'ABCD 1234' }");
		write('src/pages/.well-known/mta-sts.txt.ts', "'mode: enforce'");
		write('src/style.css', 'body { src: url(/fonts/demo.woff2) }');
		write('public/fonts/demo.woff2', 'wOF2');
		write('dist/fonts/demo.woff2', 'wOF2');
		write('dist/demo/index.html', '<meta property="og:image" content="/og/demo.png">');
		write('dist/llms-full.txt', 'demo');
		write(
			'dist/llms.txt',
			[
				'[demo](https://example.test/demo/)',
				'/files/resume.md',
				'/llms-full.txt',
				'/sitemap.xml',
				'/.well-known/security.txt',
				'/.well-known/sbom.spdx.json',
				'ABCD 1234',
			].join('\n'),
		);
		write(
			'dist/.well-known/mta-sts.txt',
			'version: STSv1\nmode: enforce\nmx: mail.example.test\nmax_age: 604800\n',
		);
		write('dist/.well-known/sbom.spdx.json', '{}');
	});

	afterEach(() => rmSync(root, { recursive: true, force: true }));

	function runCheck(command?: string) {
		// Only the six trusted local commands may run, even if the workflow changes.
		if (!command || !checks.includes(command)) throw new Error(`Unexpected step: ${command}`);
		const node = command.startsWith('node ');
		const result = spawnSync(node ? process.execPath : command, node ? [command.slice(5)] : [], {
			cwd: root,
			env: fixtureEnvironment(root),
			encoding: 'utf8',
		});
		if (result.error) throw result.error;
		return result;
	}

	function release() {
		const calls: string[] = [];
		for (const { run, id, uses } of build.steps.slice(sbom + 1)) {
			if (run === tar) calls.push('tar');
			else if (id === 'hash' && run === hash) calls.push('hash');
			else if (uses?.startsWith('actions/upload-artifact@')) calls.push('upload');
			else {
				const result = runCheck(run);
				if (result.status !== 0) return { calls, failed: run, error: result.stderr };
			}
		}
		calls.push('provenance', 'publish');
		return { calls };
	}

	it('packages clean output once', () => {
		expect(release()).toEqual({ calls: ['tar', 'hash', 'upload', 'provenance', 'publish'] });
	});

	it.each([
		['dist/index.html', '<script>demo()</script>', 'stray inline'],
		['dist/fonts/demo.woff2', '', 'missing built font'],
		['dist/demo/index.html', '<html></html>', 'visible app missing'],
		['dist/index.html', '<script src="https://cdn.example.test/x"></script>', 'missing integrity'],
		['dist/llms.txt', null, 'dist/llms.txt missing or empty'],
		['dist/llms.txt', '', 'dist/llms.txt missing or empty'],
		['dist/.well-known/mta-sts.txt', '', 'mta-sts.txt missing or empty'],
	] as const)('stops before packaging for %s containing %j', (file, contents, message) => {
		if (contents === null) rmSync(join(root, file));
		else write(file, contents);
		const result = release();
		expect(result.calls).toEqual([]);
		expect(result.error).toContain(message);
	});
});
