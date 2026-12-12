import { execFileSync, spawnSync } from 'node:child_process';
import {
	copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync,
	rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';

const shell = '#!/usr/bin/env bash\nset -euo pipefail\nexit 99\n';
const standalone = [
	'scripts/assert-new.sh', 'scripts/verify-live.sh', 'scripts/smoke-new.sh',
	'scripts/analytics/run.sh', 'scripts/analytics/lint-queries.sh',
	'extensionless', 'scripts/tool with spaces', 'scripts/tool\nwith newline.sh',
	'-prefixed.sh',
];
const helpers = ['scripts/lib/lint.sh', 'scripts/lib/space name.bash'];
let root: string;
let env: NodeJS.ProcessEnv;

function stub(name: string, command: string) {
	const script = `#!/bin/bash\nset -euo pipefail\n${command}\n`;
	writeFileSync(join(root, 'bin', name), script, { mode: 0o755 });
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), 'shell-lint-'));
	env = { HOME: root, TMPDIR: root, PATH: `${root}/bin:/usr/bin:/bin`, LINT_ROOT: root };
	mkdirSync(join(root, 'scripts/analytics'), { recursive: true });
	mkdirSync(join(root, 'scripts/lib'));
	mkdirSync(join(root, 'bin'));
	copyFileSync('scripts/lint-shell.sh', join(root, 'scripts/lint-shell.sh'));
	for (const file of standalone) writeFileSync(join(root, file), shell, { mode: 0o755 });
	writeFileSync(join(root, 'scripts/tool with spaces'), shell.replace('env bash', 'env -S bash'));
	writeFileSync(join(root, 'scripts/lib/lint.sh'), '#!/bin/bash\nexit 99\n');
	writeFileSync(join(root, 'scripts/lib/space name.bash'), 'exit 99\n');
	writeFileSync(join(root, 'ignored.txt'), 'echo "#!/bin/bash"\n');
	writeFileSync(join(root, 'not-bash.sh'), '#!/bin/sh\nexit 99\n');
	symlinkSync('extensionless', join(root, 'link.sh'));
	execFileSync('git', ['init', '--quiet'], { cwd: root, env });
	execFileSync('git', ['add', '--all'], { cwd: root, env });
	writeFileSync(join(root, 'scripts/assert-untracked.sh'), shell);
	for (const tool of ['shellcheck', 'shfmt']) {
		stub(tool, `printf '%s\\0' "$@" >> "$LINT_ROOT/${tool}.args"
exit "\${${tool.toUpperCase()}_STATUS:-0}"`);
	}
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function run(extra = {}) {
	return spawnSync('/bin/bash', [join(root, 'scripts/lint-shell.sh')], {
		cwd: tmpdir(), encoding: 'utf8', env: { ...env, ...extra },
	});
}

function expectNoTools() {
	for (const tool of ['shellcheck', 'shfmt']) {
		expect(existsSync(join(root, `${tool}.args`))).toBe(false);
	}
}

it('passes all tracked Bash inputs to both tools exactly once without executing them', () => {
	const result = run();
	expect(result.status, result.stderr).toBe(0);
	const paths = [...standalone, ...helpers, 'scripts/lint-shell.sh'].sort();
	for (const tool of ['shellcheck', 'shfmt']) {
		const args = readFileSync(join(root, `${tool}.args`), 'utf8').split('\0');
		const flags = tool === 'shellcheck'
			? ['-x', '-s', 'bash', '--']
			: ['-ci', '-ln', 'bash', '-d', '--'];
		expect(args).toEqual([...flags, ...paths, '']);
	}
});

it.each([
	['-', '#!/bin/bash', './-'],
	['env-absolute', '#!/usr/bin/env /bin/bash', 'env-absolute'],
	['split-absolute', '#!/usr/bin/env -S /bin/bash -eu', 'split-absolute'],
	['clear', '#!/usr/bin/env -S -i bash', 'clear'],
	['unset', '#!/usr/bin/env -S -u DEMO /bin/bash', 'unset'],
	['prefix', '#!/usr/bin/env -iS -u DEMO /bin/bash', 'prefix'],
	['leading', '#!/usr/bin/env --split-string=  -u DEMO /bin/bash', 'leading'],
	['spacing', '#!/usr/bin/env -S -u\tDEMO\v/bin/bash\f-e', 'spacing'],
	['joined', '#!/usr/bin/env -S -uDEMO bash -eu', 'joined'],
	['clustered', '#!/usr/bin/env -S -iu DEMO bash', 'clustered'],
	['combined', '#!/usr/bin/env -S -iuDEMO bash', 'combined'],
	['long-unset', '#!/usr/bin/env --split-string=--unset DEMO bash', 'long-unset'],
	['repeated', '#!/usr/bin/env -S -i --unset=A -u "B C" -- X=1 "/bin/bash"', 'repeated'],
	['assign', '#!/usr/bin/env -S LANG=C bash -eu', 'assign'],
	['both', '#!/usr/bin/env -S -i PATH=/bin MODE="two words" /bin/bash', 'both'],
	['long', "#!/usr/bin/env --split-string=--ignore-environment -- X='a b' bash", 'long'],
	['empty', '#!/usr/bin/env -S - X= /bin/bash', 'empty'],
	['equals', '#!/opt/version=2/bin/bash', 'equals'],
	['mixed', '#!/usr/bin/env -S -i PATH="/usr/bin":/bin bash', 'mixed'],
	['quoted', '#!/usr/bin/env -S -i "/bin/bash"', 'quoted'],
	['parts', "#!/usr/bin/env -S 'LANG=C' '/bin/'ba'sh' -eu", 'parts'],
])('passes the tracked script %s to both tools as a file', (file, shebang, expected) => {
	const script = `${shebang}\nset -euo pipefail\nexit 99\n`;
	writeFileSync(join(root, file), script, { mode: 0o755 });
	execFileSync('git', ['add', '--', file], { cwd: root, env });
	const result = run();
	expect(result.status, result.stderr).toBe(0);
	for (const tool of ['shellcheck', 'shfmt']) {
		const args = readFileSync(join(root, `${tool}.args`), 'utf8').split('\0');
		expect(args.filter((arg) => arg === expected)).toHaveLength(1);
		expect(args).not.toContain('-');
	}
});

it.each([
	'#!/usr/bin/env -S -i python bash',
	'#!/usr/bin/env -S -u bash python',
	'#!/usr/bin/env -S --unset /bin/bash sh',
	'#!/usr/bin/env -S -u DEMO python bash',
	'#!/usr/bin/env -S -- -u DEMO bash',
	'#!/usr/bin/env -S COMMAND=demo -u NAME bash',
	'#!/usr/bin/env -S -u bash',
	'#!/usr/bin/env -S --unset=bash sh',
	'#!/usr/bin/env -S COMMAND=/bin/bash',
	'#!/usr/bin/env -S MESSAGE="use bash here" sh',
	'#!/usr/bin/env -S -i PATH="/usr/bin":/bin "python" bash',
	'#!/usr/bin/env -S -i "COMMAND=/bin/bash" sh',
	'#!/usr/bin/env -S -i "bash"ful',
	'#!/usr/bin/env -S -- -i bash',
	'#!/usr/bin/env COMMAND=/bin/bash',
])('excludes a non-Bash interpreter even when it mentions bash in %s', (shebang) => {
	writeFileSync(join(root, 'extensionless'), `${shebang}\nexit 99\n`);
	const result = run();
	expect(result.status, result.stderr).toBe(0);
	for (const tool of ['shellcheck', 'shfmt']) {
		const args = readFileSync(join(root, `${tool}.args`), 'utf8').split('\0');
		expect(args).not.toContain('extensionless');
	}
});

it.each([
	'#!/usr/bin/env -S -u DEMO\\_/bin/bash',
	'#!/usr/bin/env -S -u DEMO /bin/bash\\_-e',
	'#!/usr/bin/env -S -u DEMO /bin/bash\\cignored',
	'#!/usr/bin/env -S -u DEMO ${MYBASH}',
	'#!/usr/bin/env --split-string=-u DEMO "/bin/ba${SUFFIX}"',
	'#!/usr/bin/env -S -i "bash',
	"#!/usr/bin/env -S -u DEMO /bin/ba'sh",
	'#!/usr/bin/env -S -u',
])('refuses unsupported or malformed env splitting in %s', (shebang) => {
	writeFileSync(join(root, 'extensionless'), `${shebang}\nexit 99\n`);
	const result = run({ MYBASH: '/bin/bash', SUFFIX: 'sh' });
	expect(result.status).toBe(1);
	expect(result.stderr).toContain('extensionless');
	expect(result.stderr).toContain('Cannot parse env split string');
	expectNoTools();
});

it.each([
	'#!/usr/bin/env -S --unknown NAME bash',
	'#!/usr/bin/env -vS -u DEMO bash',
])('refuses an unsupported env option before lint starts in %s', (shebang) => {
	writeFileSync(join(root, 'extensionless'), `${shebang}\n`);
	const result = run();
	expect(result.status).toBe(1);
	expect(result.stderr).toContain('extensionless');
	expect(result.stderr).toContain('Unsupported env option');
	expectNoTools();
});

it('rejects an env shebang when the interpreter falls outside the read limit', () => {
	const shebang = `#!/usr/bin/env -S -u ${'x'.repeat(250)} /bin/bash`;
	writeFileSync(join(root, 'extensionless'), `${shebang}\nexit 99\n`);
	const result = run();
	expect(result.status).toBe(1);
	expect(result.stderr).toContain('extensionless');
	expect(result.stderr).toContain('env shebang exceeds');
	expectNoTools();
});

it.each(['shellcheck', 'shfmt'])('refuses a missing %s before lint starts', (tool) => {
	rmSync(join(root, 'bin', tool));
	symlinkSync('/usr/bin/dirname', join(root, 'bin/dirname'));
	const result = run({ PATH: join(root, 'bin') });
	expect(result.status).toBe(1);
	expect(result.stderr).toContain(tool);
	expectNoTools();
});

it.each([
	'exit 0',
	"printf '100755 abc 0\\tscripts/assert-new.sh\\0partial'",
	"printf '100644 abc 0\\tmissing.sh\\0'",
	"printf '100755 abc 0\\tscripts/assert-new.sh\\0'; exit 17",
])('rejects an empty or failed Git selection (%s)', (command) => {
	stub('git', command);
	expect(run().status).not.toBe(0);
	expectNoTools();
});

it.each([
	'#!/bin/bash',
	'#!/usr/bin/env -S -u DEMO /bin/bash',
	'#!/usr/bin/env -S --unset=DEMO bash',
	'#!/usr/bin/env -S -i PATH="/usr/bin":/bin bash',
	'#!/usr/bin/env -S -i "/bin/bash"',
])('requires strict mode before the first command with %s', (shebang) => {
	writeFileSync(join(root, 'extensionless'), `${shebang}\nexit 99\nset -euo pipefail\n`);
	const result = run();
	expect(result.status).toBe(1);
	expect(result.stderr).toContain('extensionless');
	expect(result.stderr).toContain('must start with set -euo pipefail');
	expectNoTools();
});

it('propagates a ShellCheck failure', () => {
	expect(run({ SHELLCHECK_STATUS: '17' }).status).toBe(17);
});

it('propagates a shfmt failure', () => {
	expect(run({ SHFMT_STATUS: '18' }).status).toBe(18);
});
