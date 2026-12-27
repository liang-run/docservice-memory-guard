#!/bin/bash
# Scenario tests for ../rsp-docservice-start.sh using fake runtime.json, meminfo
# and cgroup files. Node is wrapped: "-e" (JSON parsing) goes to a real node,
# the final exec only prints its arguments and the RSP_* variables.
# Usage: bash run-start-tests.sh [path-to-real-node]

set -u
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
START="$HERE/../rsp-docservice-start.sh"
REAL_NODE="${1:-$(command -v node)}"
WORK="$(mktemp -d "$HERE/work.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

cat >"$WORK/fake-node" <<EOF
#!/bin/bash
if [ "\$1" = "-e" ]; then command -v cygpath >/dev/null && RSP_JSON_PATH="\$(cygpath -m "\$RSP_JSON_PATH")"; export RSP_JSON_PATH; exec "$REAL_NODE" "\$@"; fi
echo "EXEC args: \$*"
echo "EXEC cwd: \$(basename "\$(pwd)")"
echo "EXEC RSP_HEAP_SETTING_MB=[\${RSP_HEAP_SETTING_MB-unset}] RSP_HEAP_SOURCE=[\${RSP_HEAP_SOURCE-unset}] RSP_HEAP_RUNTIME_VALUE=[\${RSP_HEAP_RUNTIME_VALUE-unset}] RSP_MACHINE_MEM_MB=[\${RSP_MACHINE_MEM_MB-unset}]"
echo "EXEC KEEP_ME=[\${KEEP_ME-unset}]"
EOF
chmod +x "$WORK/fake-node"
mkdir -p "$WORK/DocService/sources"

pass=0
fail=0

# run_case <name> <runtime.json content or "-" for missing> <MemTotal MB> <cgroup kind: none|v2max|v2:<bytes>|v1:<bytes>> <expected args> <expected source> [expected heap env]
run_case() {
  local name="$1" json="$2" mem_mb="$3" cg="$4" exp_args="$5" exp_src="$6"
  local d="$WORK/case"
  rm -rf "$d"; mkdir -p "$d/cg/memory"
  if [ "$json" != "-" ]; then printf '%s' "$json" >"$d/runtime.json"; fi
  echo "MemTotal:       $((mem_mb * 1024)) kB" >"$d/meminfo"
  case "$cg" in
    none) ;;
    v2max) echo max >"$d/cg/memory.max" ;;
    v2:*) echo "${cg#v2:}" >"$d/cg/memory.max" ;;
    v1:*) echo "${cg#v1:}" >"$d/cg/memory/memory.limit_in_bytes" ;;
  esac
  local start_ts end_ts out
  start_ts=$(date +%s)
  out="$(KEEP_ME=kept RSP_START_RUNTIME_JSON="$d/runtime.json" RSP_START_MEMINFO="$d/meminfo" \
    RSP_START_CGROUP_ROOT="$d/cg" RSP_START_NODE="$WORK/fake-node" \
    RSP_START_DOCSERVICE_DIR="$WORK/DocService" RSP_START_RETRY_SLEEP_SECONDS="${RETRY_SLEEP:-0}" \
    bash "$START" 2>&1)"
  end_ts=$(date +%s)
  local got_args got_src
  got_args="$(grep '^EXEC args:' <<<"$out" | sed 's/^EXEC args: //')"
  got_src="$(grep -o 'RSP_HEAP_SOURCE=\[[a-z]*\]' <<<"$out" | sed 's/.*\[\(.*\)\]/\1/')"
  if [ "$got_args" = "$exp_args" ] && [ "$got_src" = "$exp_src" ]; then
    pass=$((pass + 1)); echo "PASS  $name"
  else
    fail=$((fail + 1)); echo "FAIL  $name (expected args [$exp_args] source [$exp_src])"
  fi
  echo "      elapsed=$((end_ts - start_ts))s"
  sed 's/^/      | /' <<<"$out"
}

J='{"rspExtensions":{"docserviceHeap":{"maxOldSpaceSizeMB":%s%s}}}'
mk() { printf "$J" "$1" "${2:+,\"reserveMB\":$2}"; }

run_case "normal value, 16GB machine"             "$(mk 8192)"    15946 none  "--max-old-space-size=8192 sources/server.js"  runtime
run_case "8GB machine (8192), 11776 clamped"      "$(mk 11776)"   8192  none  "--max-old-space-size=3584 sources/server.js"  clamped
run_case "16GB machine (15946), 12288 clamped"    "$(mk 12288)"   15946 none  "--max-old-space-size=11776 sources/server.js" clamped
run_case "16GB, reserveMB 3584, 12288 kept"       "$(mk 12288 3584)" 15946 none "--max-old-space-size=12288 sources/server.js" runtime
run_case "exactly at safe limit (3584 on 8GB)"    "$(mk 3584)"    8192  none  "--max-old-space-size=3584 sources/server.js"  runtime
run_case "below 2048 (2047)"                      "$(mk 2047)"    15946 none  "sources/server.js" default
run_case "below 2048 (40)"                        "$(mk 40)"      15946 none  "sources/server.js" default
run_case "string value"                           "$(mk '"4096"')" 15946 none "sources/server.js" default
run_case "float value"                            "$(mk 4096.5)"  15946 none  "sources/server.js" default
run_case "no rspExtensions block"                 '{"services":{}}' 15946 none "sources/server.js" default
run_case "invalid reserveMB falls back to 4096"   "$(mk 11776 '"x"')" 8192 none "--max-old-space-size=3584 sources/server.js" clamped
run_case "cgroup v2 limit 8GB below MemTotal 16GB" "$(mk 11776)" 15946 "v2:8589934592" "--max-old-space-size=3584 sources/server.js" clamped
run_case "cgroup v1 limit 8GB below MemTotal 16GB" "$(mk 11776)" 15946 "v1:8589934592" "--max-old-space-size=3584 sources/server.js" clamped
run_case "cgroup v2 'max' ignored"                "$(mk 11776)"   15946 v2max "--max-old-space-size=11776 sources/server.js" runtime
run_case "cgroup v1 unlimited value ignored"      "$(mk 11776)"   15946 "v1:9223372036854771712" "--max-old-space-size=11776 sources/server.js" runtime
run_case "tiny machine, safe limit < 2048"        "$(mk 2048)"    4096  none  "sources/server.js" default
run_case "JSON corrupted (3 attempts then default)" '{"rspExtensions":{' 15946 none "sources/server.js" default
run_case "empty file"                             "" 15946 none "sources/server.js" default

echo "--- missing file with real 5s sleep, expect 3 attempts and about 10s"
RETRY_SLEEP=5 run_case "file missing (retry, then default)" "-" 15946 none "sources/server.js" default

echo
echo "passed=$pass failed=$fail"
[ "$fail" -eq 0 ]
