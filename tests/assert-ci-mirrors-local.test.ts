import { spawnSync } from 'node:child_process';
import {
	copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

let fixture: string;
beforeEach(() => {
	fixture = mkdtempSync(join(tmpdir(), 'ci-assert-parity-'));
	mkdirSync(join(fixture, 'scripts/lib'), { recursive: true });
	mkdirSync(join(fixture, '.github/workflows'), { recursive: true });
	symlinkSync(join(root, 'node_modules'), join(fixture, 'node_modules'), 'dir');
	const files = ['scripts/assert-ci-mirrors-local.sh', 'scripts/lib/check-ci-assert-parity.mjs'];
	for (const file of files) {
		copyFileSync(join(root, file), join(fixture, file));
	}
});
afterEach(() => rmSync(fixture, { recursive: true, force: true }));

const stack = 'node scripts/assert-stack-workflows.mjs';
const files = `${stack} workflow-files`;
const environments = `${stack} workflow-environments`;

function withStackChecks(local: string, workflow: string) {
	const stackJob = `  stack:
    steps:
      - run: ${files}
      - run: ${environments}`;
	return check(`${local}\n${files}\n${environments}`, `${workflowDocument(workflow)}\n${stackJob}`);
}

function workflowDocument(workflow: string) {
	const steps = workflow.split('\n').map((line) => `      ${line}`).join('\n');
	return workflow.startsWith('jobs:') ? workflow : `jobs:\n  check:\n    steps:\n${steps}`;
}

function check(local: string, workflow: string) {
	writeFileSync(join(fixture, 'scripts/ci-local.sh'), local);
	writeFileSync(join(fixture, '.github/workflows/ci.yml'), workflowDocument(workflow));
	const result = spawnSync('bash', [join(fixture, 'scripts/assert-ci-mirrors-local.sh')], {
		encoding: 'utf8',
	});
	return { status: result.status, output: result.stdout + result.stderr };
}

describe('CI assert inventory', () => {
	it('accepts active inline and block run commands', () => {
		const result = withStackChecks('./scripts/assert-a.sh\nnode scripts/assert-b.mjs\n', `jobs:
  check:
    steps:
      - run: ./scripts/assert-a.sh
      - name: Block check
        run: |
          # ignore this comment
          node scripts/assert-b.mjs mode
`);
		expect(result.status).toBe(0);
		expect(result.output).toContain('all 3 assert scripts');
	});

	it.each([
		'# run: ./scripts/assert-a.sh',
		'- name: ./scripts/assert-a.sh\n  run: echo checked',
		'- run: |\n    # ./scripts/assert-a.sh\n    echo checked',
		'- run: echo "./scripts/assert-a.sh"',
		'- run: echo checked # ./scripts/assert-a.sh',
		'- run: echo checked\n  env:\n    EXPECTED: ./scripts/assert-a.sh',
		'- run: |\n    exit 0\n    ./scripts/assert-a.sh',
		'- run: |\n    cat <<EOF\n    ./scripts/assert-a.sh\n    EOF',
	])('rejects a workflow that only mentions the script: %s', (workflow) => {
		const result = withStackChecks('./scripts/assert-a.sh', workflow);
		expect(result.status).toBe(1);
		expect(result.output).toContain('scripts/assert-a.sh');
		expect(result.output).toContain('no active run step');
	});

	it.each([
		'MMS_FOO=1 ./scripts/assert-b.sh',
		'MMS_FOO="two words" MMS_BAR= ./scripts/assert-b.sh',
		"env MMS_FOO='two words' node scripts/assert-b.sh",
	])('does not lose env-prefixed local calls: %s', (command) => {
		const local = `./scripts/assert-a.sh\n${command}`;
		const missing = withStackChecks(local, '- run: ./scripts/assert-a.sh');
		expect(missing.status).toBe(1);
		expect(missing.output).toContain('scripts/assert-b.sh');
		expect(withStackChecks(local, `- run: ./scripts/assert-a.sh\n- run: ${command}`).status).toBe(0);
	});

	it('accepts quoted YAML commands and ignores local comments and output strings', () => {
		const result = withStackChecks(
			'# ./scripts/assert-missing.sh\necho "./scripts/assert-other.sh"\n./scripts/assert-a.sh',
			'- run: "./scripts/assert-a.sh" # check\n',
		);
		expect(result.status).toBe(0);
	});

	it('does not consume sibling metadata as part of a run block', () => {
		const result = withStackChecks('./scripts/assert-a.sh', `- run: |
    echo checked
  name: ./scripts/assert-a.sh
`);
		expect(result.status).toBe(1);
	});

	it('fails clearly when no invocations are extracted', () => {
		const result = check('# no checks\necho done', '- run: echo done');
		expect(result.status).toBe(1);
		expect(result.output).toContain('extracted zero assert invocations');
	});

	it.each([
		'- run: >\n    echo checked\n    ./scripts/assert-a.sh',
		'jobs:\n  check:\n    env:\n      run: ./scripts/assert-a.sh\n' +
			'    steps:\n      - run: echo checked',
		'- name: |\n    description\n    run: ./scripts/assert-a.sh\n  run: echo checked',
	])('rejects metadata and folded non-execution: %s', (workflow) => {
		const result = withStackChecks('./scripts/assert-a.sh', workflow);
		expect(result.status).toBe(1);
		expect(result.output).toContain('no active run step');
	});

	it('accepts a folded command that actually invokes an assert', () => {
		const folded = '- run: >-\n    node\n    scripts/assert-a.mjs';
		expect(withStackChecks('node scripts/assert-a.mjs', folded).status).toBe(0);
	});

	it('rejects malformed YAML instead of guessing at run lines', () => {
		const invalid = '- run: ./scripts/assert-a.sh\n  run: echo checked';
		const result = withStackChecks('./scripts/assert-a.sh', invalid);
		expect(result.status).toBe(1);
		expect(result.output).toContain('invalid YAML');
	});

	it('preserves explicit local-only exemptions without exempting other scripts', () => {
		const helper = join(fixture, 'scripts/lib/check-ci-assert-parity.mjs');
		writeFileSync(helper, readFileSync(helper, 'utf8').replace(
			'const ALLOWLIST = new Set();',
			"const ALLOWLIST = new Set(['scripts/assert-local.sh']);",
		));
		const local = './scripts/assert-local.sh\n./scripts/assert-a.sh';
		expect(withStackChecks(local, '- run: ./scripts/assert-a.sh').status).toBe(0);
		const missing = withStackChecks(local, '- run: echo checked');
		expect(missing.status).toBe(1);
		expect(missing.output).toContain('scripts/assert-a.sh');
		expect(missing.output).not.toContain('scripts/assert-local.sh runs');
	});
});

describe('stack workflow modes', () => {
	const local = `${files}\n${environments}`;

	it.each([
		['missing', 'echo skipped'],
		['duplicate', files],
		['extra argument', `${files} workflow-environments`],
		['dynamic mode', `${stack} "$MODE"`],
		['comment', `${stack} # workflow-environments`],
		['masked failure', `${environments} || true`],
		['early exit', `|\n    exit 0\n    ${environments}`],
		['conditional block', `|\n    if false; then\n      ${environments}\n    fi`],
		['wrong launcher', environments.replace('node ', './')],
	])('rejects %s in the environment check', (_, command) => {
		const result = check(local, `- run: ${files}\n- run: ${command}`);
		expect(result.status).toBe(1);
		expect(result.output).toContain('workflow-environments');
	});

	it('requires both explicit modes locally and in CI', () => {
		const ci = `- run: ${environments}\n- run: ${files}`;
		expect(check(local, `- run: ${environments}`).output).toContain('workflow-files');
		expect(check(files, ci).status).toBe(1);
		expect(check(environments, ci).status).toBe(1);
	});

	it.each([
		'',
		`- run: ${files}\n- run: ${environments}\n  if: false`,
		`- run: ${files}\n- run: ${environments}`,
	])('rejects losing both local modes even with another mirrored check and %s', (steps) => {
		const other = './scripts/assert-a.sh';
		const result = check(other, `- run: ${other}\n${steps}`);
		expect(result.status).toBe(1);
		expect(result.output).toContain('workflow-files');
		expect(result.output).toContain('workflow-environments');
	});

	it.each([
		['step', 'if: false'],
		['job', 'if: false'],
		['step', 'if: ${{ false }}'],
		['step', 'continue-on-error: true'],
		['job', 'continue-on-error: ${{ true }}'],
		['job', 'if: ${{ github.event_name == "push" }}'],
		['step', 'continue-on-error: ${{ inputs.optional }}'],
	])('rejects %s with %s as proof', (scope, property) => {
		const result = check(local, `jobs:
  filenames:
    steps:
      - run: ${files}
  environments:
    ${scope === 'job' ? property : ''}
    steps:
      - run: ${environments}
        ${scope === 'step' ? property : ''}
`);
		expect(result.status).toBe(1);
		expect(result.output).toContain('workflow-environments');
		expect(result.output).not.toContain('workflow-files');
		if (/github|inputs/.test(property)) expect(result.output).toContain('unknown');
	});

	it('accepts active fatal steps with folded and quoted commands', () => {
		const result = check(local, `jobs:
  check:
    if: true
    continue-on-error: false
    steps:
      - run: ${files}
      - run: ${environments}
        if: \${{ inputs.optional }}
      - run: >-
          env MMS_FOO="two words" ${stack}
          'workflow-environments' # check
        if: \${{ true }}
        continue-on-error: \${{ false }}
`);
		expect(result.status).toBe(0);
	});
});

describe('wrapper refusal scenarios', () => {
	const command = 'node scripts/assert-tf-wrapper-refusals.mjs';
	const cases = ['invalid-stack', 'missing-init', 'wrong-stack', 'wrong-stack-unlock'];
	const steps = cases.map((name) => `- run: ${command} ${name}`);

	it('accepts four hosted checks for one argument-free local command', () => {
		expect(withStackChecks(command, steps.join('\n')).status).toBe(0);
	});

	it.each(cases)('detects a missing %s scenario', (name) => {
		const result = withStackChecks(command, steps.filter((step) => !step.endsWith(name)).join('\n'));
		expect(result.status).toBe(1);
		expect(result.output).toContain(name);
	});
});
