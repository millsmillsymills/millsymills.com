#!/usr/bin/env bash
# Static checks only. Never execute assertion or live verification scripts.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

for tool in shellcheck shfmt; do
	if ! command -v "$tool" >/dev/null 2>&1; then
		printf '%s not on PATH. Install with brew install %s\n' "$tool" "$tool" >&2
		exit 1
	fi
done

# Read the entire Git result first. Process substitution would lose producer errors.
inventory=$(mktemp "${TMPDIR:-/tmp}/site-shell.XXXXXXXX")
trap 'unlink "$inventory"' EXIT
git ls-files --stage -z >"$inventory"

check_strict_mode() {
	if ! awk '
		/^[[:space:]]*(#|$)/ { next }
		{ ok = /^set -euo pipefail([[:space:]]+#.*)?[[:space:]]*$/; exit }
		END { exit !ok }
	' <"$1"; then
		printf '%s must start with set -euo pipefail\n' "$1" >&2
		exit 1
	fi
}

reject_env() {
	printf '%s in %s. Use a literal interpreter in the shebang.\n' "$1" "$path" >&2
	exit 1
}

env_runs_bash() {
	local option
	while [[ ${1-} == -* ]]; do
		option=$1
		shift
		case "$option" in
			--) break ;;
			- | -i | --ignore-environment | -u?* | -iu?* | --unset=*) ;;
			-u | -iu | --unset)
				# The variable name can itself be "bash".
				(($#)) || reject_env 'Cannot parse env split string'
				shift
				;;
			*) reject_env 'Unsupported env option' ;;
		esac
	done
	while [[ ${1-} == *=* ]]; do shift; done
	[[ ${1-} == bash || ${1-} == */bash ]]
}

split_env_runs_bash() {
	local rest=$1 word=''
	local -a words=()
	# env can expand variables or turn an escape into an argument boundary.
	case "$rest" in
		*\\* | *"\${"*) reject_env 'Cannot parse env split string' ;;
	esac
	# Adjacent quoted and unquoted fragments form one argument. Never evaluate their contents.
	local fragment="^(\"([^\"]*)\"|'([^']*)'|([^[:space:]\"']+))"
	while [[ $rest =~ $fragment ]]; do
		word+=${BASH_REMATCH[2]}${BASH_REMATCH[3]}${BASH_REMATCH[4]}
		rest=${rest:${#BASH_REMATCH[0]}}
		if [[ -n $rest ]]; then
			[[ $rest =~ ^[[:space:]]+ ]] || continue
			rest=${rest:${#BASH_REMATCH[0]}}
		fi
		words+=("$word")
		word=''
	done
	[[ -z $rest ]] || reject_env 'Cannot parse env split string'
	((${#words[@]})) && env_runs_bash "${words[@]}"
}

scripts=()
shebang_limit=256
# In SHELL=/bin/bash the equals sign precedes the first slash, unlike /opt/v=2/bin/bash.
directory='([^=/[:blank:]]*/([^[:blank:]]*/)?)?'
env_path="${directory}env[[:blank:]]+"
env_prefix="^#![[:blank:]]*${env_path}"
split_env="${env_prefix}(-i*S|--split-string=)[[:space:]]*"
env_option="${env_prefix}-"
bash_path="^#![[:blank:]]*(${env_path})?${directory}bash([[:blank:]]|$)"
while IFS= read -r -d '' record; do
	header=${record%%$'\t'*}
	path=${record#*$'\t'}
	case "$header" in
		120000* | 160000*) continue ;; # Symlinks and submodule entries.
		100644*" 0" | 100755*" 0") ;;
		*)
			printf 'Unexpected Git entry for %s\n' "$path" >&2
			exit 1
			;;
	esac
	if [[ ! -f $path || ! -r $path || -L $path ]]; then
		printf 'Cannot inspect tracked file %s\n' "$path" >&2
		exit 1
	fi

	# A declared interpreter takes precedence over the filename.
	IFS= read -r -n 2 first <"$path" || [[ -n $first ]] || first=''
	if [[ $first == '#!' ]]; then
		IFS= read -r -n "$((shebang_limit + 1))" first <"$path" || [[ -n $first ]] || first=''
	fi
	if [[ $first =~ $env_prefix ]] && ((${#first} > shebang_limit)); then
		reject_env "env shebang exceeds $shebang_limit characters"
	elif [[ $first =~ $split_env ]]; then
		split_env_runs_bash "${first:${#BASH_REMATCH[0]}}" || continue
	elif [[ $first =~ $env_option ]]; then
		reject_env 'Unsupported env option'
	elif [[ $first == '#!'* ]]; then
		[[ $first =~ $bash_path ]] || continue
	elif [[ $path != *.sh && $path != *.bash ]]; then
		continue
	fi

	# Sourced libraries must not change the caller's shell options.
	if [[ $header == 100755* || ($first == '#!'* && $path != scripts/lib/*) ]]; then
		check_strict_mode "$path"
	fi
	# Both tools read stdin for a bare dash, even after the end of options.
	if [[ $path == - ]]; then
		path=./-
	fi
	scripts+=("$path")
done <"$inventory"

if [[ -n $record || ${#scripts[@]} -eq 0 ]]; then
	printf 'Incomplete or empty tracked Bash inventory\n' >&2
	exit 1
fi

shellcheck -x -s bash -- "${scripts[@]}"
shfmt -ci -ln bash -d -- "${scripts[@]}"
