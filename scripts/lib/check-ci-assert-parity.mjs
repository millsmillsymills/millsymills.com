import { readFileSync } from 'node:fs';
import { parseDocument } from 'yaml';

const LOCAL = 'scripts/ci-local.sh';
const WORKFLOW = '.github/workflows/ci.yml';
// One entry per exemption, with a comment explaining why it cannot run in CI.
const ALLOWLIST = new Set();
const STACK = 'scripts/assert-stack-workflows.mjs';
const STACK_MODES = ['workflow-files', 'workflow-environments'];
const REFUSALS = 'scripts/assert-tf-wrapper-refusals.mjs';
const SCENARIOS = ['invalid-stack', 'missing-init', 'wrong-stack', 'wrong-stack-unlock'];

// Match the repository's line-oriented commands, without evaluating shell expressions.
const assignment = String.raw`[A-Za-z_][A-Za-z0-9_]*=(?:"[^"\n]*"|'[^'\n]*'|[^\s'";]*)`;
const invocation = new RegExp(
	String.raw`^\s*(?:env\s+)?(?:${assignment}\s+)*(\./|node\s+)` +
	String.raw`(scripts/assert-[a-z0-9-]+\.(?:sh|mjs))(?=\s|$)(.*)$`,
);

function checks(line, local) {
	const match = invocation.exec(line);
	if (!match) return [];
	const [, launcher, script, args] = match;
	if (script !== STACK && script !== REFUSALS) return [script];
	if (launcher !== './') {
		const modes = namedChecks(script, args, local);
		if (modes.length) return modes;
	}
	if (local) throw new Error(`${LOCAL} has an unrecognized invocation of ${script}`);
	return [];
}

function namedChecks(script, args, local) {
	// The local refusal runner selects all four cases when invoked without arguments.
	if (local && script === REFUSALS && /^\s*(?:#.*)?$/.test(args)) {
		return SCENARIOS.map((name) => `${script} ${name}`);
	}
	const mode = /^\s+(['"]?)([a-z-]+)\1(?:\s+#.*)?\s*$/.exec(args)?.[2];
	const names = script === STACK ? STACK_MODES : SCENARIOS;
	return names.includes(mode) ? [`${script} ${mode}`] : [];
}

function literal(value) {
	if (typeof value === 'boolean') return value;
	if (typeof value !== 'string') return undefined;
	const text = value.trim();
	const word = /^\$\{\{\s*(true|false)\s*\}\}$/.exec(text)?.[1] ?? text;
	if (word === 'true') return true;
	if (word === 'false') return false;
	return undefined;
}

function eligibility(job, step) {
	let unknown = false;
	for (const scope of [job, step]) {
		for (const [key, required] of [['if', true], ['continue-on-error', false]]) {
			if (!Object.hasOwn(scope, key)) continue;
			const value = literal(scope[key]);
			if (value === undefined) unknown = true;
			else if (value !== required) return 'disabled';
		}
	}
	return unknown ? 'unknown' : 'active';
}

// Fold YAML scalars before matching commands. Metadata never counts as a run step.
function workflowJobs(source) {
	const document = parseDocument(source);
	if (document.errors.length) {
		const errors = document.errors.map((error) => error.message).join('; ');
		throw new Error(`${WORKFLOW}: invalid YAML: ${errors}`);
	}
	const jobs = document.toJS()?.jobs;
	if (!jobs || typeof jobs !== 'object' || Array.isArray(jobs)) {
		throw new Error(`${WORKFLOW}: expected a jobs mapping`);
	}
	return Object.values(jobs);
}

function stepChecks(run) {
	// Other commands can exit early or treat an assertion as data in a heredoc.
	const commands = run.split('\n').filter((line) => !/^\s*(?:#|$)/.test(line));
	return commands.length === 1 ? checks(commands[0], false) : [];
}

function hostedChecks(source) {
	const found = { active: new Set(), unknown: new Set() };
	for (const job of workflowJobs(source)) {
		if (!Array.isArray(job?.steps)) continue;
		for (const step of job.steps) {
			if (typeof step?.run !== 'string') continue;
			const state = eligibility(job, step);
			if (state === 'disabled') continue;
			for (const check of stepChecks(step.run)) found[state].add(check);
		}
	}
	return found;
}

try {
	const lines = readFileSync(LOCAL, 'utf8').split('\n');
	const local = new Set(lines.flatMap((line) => checks(line, true)));
	if (!local.size) throw new Error(`extracted zero assert invocations from ${LOCAL}`);
	const scripts = new Set([...local].map((check) => check.split(' ')[0]));
	const { active, unknown } = hostedChecks(readFileSync(WORKFLOW, 'utf8'));
	const errors = [];
	for (const mode of STACK_MODES) {
		if (!local.has(`${STACK} ${mode}`)) errors.push(`${LOCAL} is missing ${STACK} ${mode}`);
	}
	for (const check of local) {
		if (ALLOWLIST.has(check) || active.has(check)) continue;
		const reason = unknown.has(check) ? 'unknown condition or failure policy' : 'no active run step';
		errors.push(`${check} runs in ${LOCAL} but has ${reason} in ${WORKFLOW}`);
	}
	if (errors.length) throw new Error(errors.join('\n'));
	console.log(`✓ all ${scripts.size} assert scripts in ${LOCAL} are mirrored in ${WORKFLOW}`);
} catch (error) {
	console.error(`✗ ${error.message}`);
	process.exitCode = 1;
}
