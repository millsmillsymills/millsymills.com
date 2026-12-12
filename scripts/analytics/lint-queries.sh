#!/usr/bin/env bash
# Keep the typed log schema in memory. A nonempty row exercises casts in EXPLAIN ANALYZE.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

if ! command -v duckdb >/dev/null 2>&1; then
	printf 'Cannot verify analytics queries without DuckDB CLI 2.0.1\n' >&2
	exit 1
fi

run_sql() {
	env -i PATH="$PATH" duckdb -safe -no-init -bail -noheader -list :memory: -c "$1"
}

if [[ $(run_sql "SELECT version(), current_setting('enable_external_access'),
	current_setting('lock_configuration')") != 'v2.0.1|false|true' ]]; then
	printf 'Cannot verify DuckDB CLI 2.0.1 in safe mode\n' >&2
	exit 1
fi

expected=(
	bot-split deep-sessions device-split errors geography path-hits referrers
	requests-over-time status-distribution top-urls user-agents
)
queries=()
for name in "${expected[@]}"; do
	queries+=("scripts/analytics/queries/$name.sql")
done
tracked=$(git ls-files -- 'scripts/analytics/queries/*.sql')
if [[ $tracked != "$(printf '%s\n' "${queries[@]}")" ]]; then
	printf 'Reconcile tracked analytics queries with the expected list in %s\n' "$0" >&2
	exit 1
fi

FAKE_SCHEMA="
CREATE TEMP VIEW sentinel AS
SELECT
	CAST('2026-01-01' AS DATE)             AS \"date\",
	CAST('12:00:01' AS TIME)               AS \"time\",
	CAST('IAD12-C1' AS VARCHAR)            AS x_edge_location,
	CAST(0 AS BIGINT)                      AS sc_bytes,
	CAST('0.0.0.0' AS VARCHAR)             AS c_ip,
	CAST('GET' AS VARCHAR)                 AS cs_method,
	CAST('example.com' AS VARCHAR)         AS cs_Host,
	CAST('/example/test' AS VARCHAR)       AS cs_uri_stem,
	CAST(500 AS INTEGER)                   AS sc_status,
	CAST('https://other.com/' AS VARCHAR)  AS cs_Referer,
	CAST('GoogleBot/2.0' AS VARCHAR)       AS cs_User_Agent,
	CAST('' AS VARCHAR)                    AS cs_uri_query,
	CAST('-' AS VARCHAR)                   AS cs_Cookie,
	CAST('Hit' AS VARCHAR)                 AS x_edge_result_type,
	CAST('req-123' AS VARCHAR)             AS x_edge_request_id,
	CAST('example.com' AS VARCHAR)         AS x_host_header,
	CAST('https' AS VARCHAR)               AS cs_protocol,
	CAST(0 AS BIGINT)                      AS cs_bytes,
	CAST(0.0 AS DOUBLE)                    AS time_taken,
	CAST(0.0 AS DOUBLE)                    AS time_to_first_byte,
	CAST('TLSv1.3' AS VARCHAR)             AS ssl_protocol,
	CAST('TLS_AES_128_GCM_SHA256' AS VARCHAR) AS ssl_cipher,
	CAST('Hit' AS VARCHAR)                 AS x_edge_response_result_type,
	CAST('HTTP/2.0' AS VARCHAR)            AS cs_protocol_version,
	CAST(0 AS INTEGER)                     AS c_port,
	CAST('Hit' AS VARCHAR)                 AS x_edge_detailed_result_type,
	CAST('text/html' AS VARCHAR)           AS sc_content_type,
	CAST(0 AS BIGINT)                      AS sc_content_len,
	CAST('123456789012' AS VARCHAR)        AS \"aws-account-id\";
CREATE TEMP VIEW fake_locations AS SELECT 'IAD' AS pop, 'Example' AS city, 'US' AS country;
"

CLASSIFY_SQL=$(cat scripts/analytics/lib/classify.sql)

rewrite_query() {
	local query
	# Balance nested arguments, including list_value(...) for multi-bucket queries.
	query=$(perl -0777 -ne '
		die "$ARGV: reserved source name\n" if /__ci_(parquet|edges)/i;
		my $count = s/\bFROM\s+\Kread_parquet\s*(\((?:[^()]|(?1))*\))/__ci_parquet/gsi;
		die "$ARGV: expected one Parquet source\n" if $count != 1 || /\bread_parquet\b/i;
		if ($ARGV =~ /\/geography\.sql$/) {
			my $edge = qr{read_csv\(\x27scripts/analytics/edge-locations\.csv\x27, header = true\)};
			$count = s/\bJOIN\s+\K$edge/__ci_edges/gi;
			die "$ARGV: expected one edge lookup\n" if $count != 1 || /\bread_csv\b/i;
		}
		print;
	' "$1") || return 1
	query=${query//<bucket>/example-bucket}
	query=${query//<since_date>/2026-01-01}
	query=${query//<since_ts>/2026-01-01 12:00:00}
	query=${query//<days>/30}
	printf '%s' "${query//<path>/\/example\/}"
}

SCHEMA="$CLASSIFY_SQL $FAKE_SCHEMA CREATE TEMP VIEW fake_logs AS SELECT * FROM sentinel;"

# A string or comment can contain a source call. Only a bound table reference
# gives this catalog error when the other sources are available.
require_binding() {
	local missing=$1 query=$2 message
	if message=$(run_sql "$SCHEMA EXPLAIN $query" 2>&1) ||
		[[ $message != "Catalog Error: Table with name $missing does not exist!"* ]]; then
		printf '%s requires an executable %s reference\n' "$file" "$missing" >&2
		exit 1
	fi
}

check_sessions() {
	local label=$1 values=$2 expected_result=$3 third_time=${4:-12:00:01} result
	result=$(run_sql "$CLASSIFY_SQL $FAKE_SCHEMA
		CREATE TEMP VIEW fake_logs AS
			SELECT s.* REPLACE (
				'192.0.2.' || ip AS c_ip,
				'/_astro/' || asset || '.js' AS cs_uri_stem,
				agent AS cs_User_Agent,
				IF(asset = 3, TIME '$third_time', s.time) AS \"time\"
			)
			FROM sentinel s CROSS JOIN (VALUES $values) AS fixture(ip, asset, agent);
		CREATE TEMP TABLE sessions AS $sessions_query
		SELECT count(*), coalesce(sum(astro_assets), 0), coalesce(min(c_ip), 'none')
		FROM sessions;")
	if [[ $result != "$expected_result" ]]; then
		printf 'deep-sessions %s expected %s, got %s\n' \
			"$label" "$expected_result" "${result:-no output}" >&2
		exit 1
	fi
	completed+=("$label")
	printf 'deep-sessions %s passed (%s)\n' "$label" "$result"
}

for file in "${queries[@]}"; do
	if [[ ! -f $file || -L $file || ! -s $file ]]; then
		printf 'Expected a nonempty query file at %s\n' "$file" >&2
		exit 1
	fi
	query=$(rewrite_query "$file")
	with_logs=${query//__ci_parquet/fake_logs}
	rewritten=${with_logs//__ci_edges/fake_locations}
	plan=$(run_sql "$SCHEMA EXPLAIN ANALYZE $rewritten")
	if [[ -z $plan ]]; then
		printf 'DuckDB returned no plan for %s\n' "$file" >&2
		exit 1
	fi
	require_binding __ci_parquet "${query//__ci_edges/fake_locations}"
	if [[ $file == */geography.sql ]]; then
		require_binding __ci_edges "$with_logs"
	fi
	printf 'Schema check passed for %s\n' "$file"
	if [[ $file == */deep-sessions.sql ]]; then
		sessions_query=$rewritten
	fi
done

completed=()
human="(1,1,'Mozilla'),(1,2,'Mozilla'),(1,3,'Mozilla')"
check_sessions human "$human" '1|3|192.0.2.1'
check_sessions two "(1,1,'Mozilla'),(1,2,'Mozilla')" '0|0|none'
check_sessions duplicate "(1,1,'Mozilla'),(1,2,'Mozilla'),(1,2,'Mozilla')" '0|0|none'
check_sessions split "(1,1,'Mozilla'),(1,2,'Mozilla'),(2,3,'Mozilla')" '0|0|none'
check_sessions bot "(1,1,'GoogleBot'),(1,2,'GoogleBot'),(1,3,'GoogleBot')" '0|0|none'
# Same date as the other two hits, so the date filter cannot hide a missing time cutoff.
check_sessions stale "$human" '0|0|none' '11:59:59'
check_sessions boundary "$human" '1|3|192.0.2.1' '12:00:00'

if [[ ${completed[*]} != 'human two duplicate split bot stale boundary' ]]; then
	printf 'Incomplete deep-sessions checks. Completed %s\n' "${completed[*]}" >&2
	exit 1
fi
