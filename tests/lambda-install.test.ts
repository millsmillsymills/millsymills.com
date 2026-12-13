import { readFileSync } from 'node:fs';

import { expect, it } from 'vitest';
import { parse } from 'yaml';

const directory = 'infra/lambdas/webauthn_demo';
const install = 'npm ci --ignore-scripts --include=dev';
const tests = `--test '${directory}/tests/**/*.test.mjs'`;

it('disables Lambda install scripts and includes dev imports before local tests', () => {
	const lines = readFileSync('scripts/ci-local.sh', 'utf8').split('\n');
	const expected = `(cd ${directory} && ${install})`;
	const commands = lines.filter((line) => line.startsWith(`(cd ${directory} &&`));
	expect(commands).toEqual([expected]);
	const handler = lines.findIndex((line) => line.startsWith('node ') && line.endsWith(tests));
	expect(handler).toBeGreaterThan(lines.indexOf(expected));
});

it('disables Lambda install scripts and includes dev imports before hosted tests', () => {
	const workflow = parse(readFileSync('.github/workflows/ci.yml', 'utf8'));
	const job = workflow.jobs['webauthn-demo-lambda'];
	expect(job).not.toHaveProperty('if');
	expect(job).not.toHaveProperty('continue-on-error');
	const steps: { name?: string; run?: string; 'working-directory'?: string }[] = job.steps;
	const commands = steps.filter((step) => step['working-directory'] === directory);
	expect(commands.map(({ name, ...step }) => step)).toEqual([
		{ 'working-directory': directory, run: install },
	]);
	const handler = steps.findIndex(({ run }) => run?.startsWith('node ') && run.endsWith(tests));
	const setup = steps.findIndex((step) => step['working-directory'] === directory);
	expect(handler).toBeGreaterThan(setup);
});
