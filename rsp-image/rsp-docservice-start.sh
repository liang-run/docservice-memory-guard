#!/bin/bash
# Start script for the ONLYOFFICE docservice (image 10.0.0.1-rsp2).
#
# supervisor runs this instead of the packaged docservice binary. It reads the
# heap size from runtime.json, validates it against the machine memory and then
# execs Node 20 on the docservice sources.
#
# Environment variables exported for docservice (shown in the statistics line):
#   RSP_HEAP_SETTING_MB     heap size actually used (empty when the default is used)
#   RSP_HEAP_SOURCE         runtime | clamped | default
#   RSP_HEAP_RUNTIME_VALUE  raw value found in runtime.json (JSON text, empty if absent)
#   RSP_MACHINE_MEM_MB      min(MemTotal, cgroup limit) in MB (empty if unknown)
#
# Test overrides (defaults are the production paths):
#   RSP_START_RUNTIME_JSON, RSP_START_MEMINFO, RSP_START_CGROUP_ROOT,
#   RSP_START_NODE, RSP_START_DOCSERVICE_DIR, RSP_START_RETRY_SLEEP_SECONDS

set -u

RUNTIME_JSON="${RSP_START_RUNTIME_JSON:-/var/www/onlyoffice/Data/runtime.json}"
MEMINFO="${RSP_START_MEMINFO:-/proc/meminfo}"
CGROUP_ROOT="${RSP_START_CGROUP_ROOT:-/sys/fs/cgroup}"
NODE_BIN="${RSP_START_NODE:-/opt/rsp/node/bin/node}"
DOCSERVICE_DIR="${RSP_START_DOCSERVICE_DIR:-/var/www/onlyoffice/documentserver/server/DocService}"
RETRY_SLEEP="${RSP_START_RETRY_SLEEP_SECONDS:-5}"

readonly MAX_ATTEMPTS=3
readonly MIN_HEAP_MB=2048
readonly DEFAULT_RESERVE_MB=4096
readonly SAFETY_MARGIN_MB=48
readonly ROUND_MB=512

log() {
  echo "[rsp-docservice-start] $*" >&2
}

# Prints "<MB>" for the smaller of MemTotal and the cgroup limit; prints nothing if unknown.
detect_machine_mem_mb() {
  local total_kb="" limit="" best_mb=""
  if [ -r "$MEMINFO" ]; then
    total_kb="$(awk '/^MemTotal:/ {print $2; exit}' "$MEMINFO" 2>/dev/null)"
  fi
  if [[ "$total_kb" =~ ^[0-9]+$ ]]; then
    best_mb=$((total_kb / 1024))
  fi

  if [ -r "$CGROUP_ROOT/memory.max" ]; then
    limit="$(head -n 1 "$CGROUP_ROOT/memory.max" 2>/dev/null)"
  elif [ -r "$CGROUP_ROOT/memory/memory.limit_in_bytes" ]; then
    limit="$(head -n 1 "$CGROUP_ROOT/memory/memory.limit_in_bytes" 2>/dev/null)"
  fi
  # "max" (v2) or non-numeric means no limit; a huge v1 value loses the min() anyway.
  if [[ "$limit" =~ ^[0-9]{1,18}$ ]]; then
    local limit_mb=$((limit / 1048576))
    if [ -z "$best_mb" ] || [ "$limit_mb" -lt "$best_mb" ]; then
      best_mb="$limit_mb"
    fi
  fi
  echo "$best_mb"
}

# Parses runtime.json with Node. Exit code 0 means the file was read and parsed.
# Output lines: ok, raw heap value (JSON text), valid heap integer or empty,
# valid reserve integer or empty, raw reserve value, end.
read_runtime_json() {
  RSP_JSON_PATH="$RUNTIME_JSON" "$NODE_BIN" -e '
    const fs = require("fs");
    const cfg = JSON.parse(fs.readFileSync(process.env.RSP_JSON_PATH, "utf8"));
    const h = cfg && cfg.rspExtensions && cfg.rspExtensions.docserviceHeap;
    const heap = h ? h.maxOldSpaceSizeMB : undefined;
    const reserve = h ? h.reserveMB : undefined;
    const raw = (v) => (v === undefined ? "" : JSON.stringify(v).slice(0, 100));
    const int = (v, min) => (Number.isSafeInteger(v) && v >= min ? String(v) : "");
    console.log(["ok", raw(heap), int(heap, '"$MIN_HEAP_MB"'), int(reserve, 0), raw(reserve), "end"].join("\n"));
  ' 2>/dev/null
}

start_docservice() {
  local args=()
  if [ -n "${RSP_HEAP_SETTING_MB:-}" ]; then
    args+=("--max-old-space-size=${RSP_HEAP_SETTING_MB}")
  fi
  export RSP_HEAP_SETTING_MB RSP_HEAP_SOURCE RSP_HEAP_RUNTIME_VALUE RSP_MACHINE_MEM_MB
  log "starting docservice: heap_source=${RSP_HEAP_SOURCE} heap_mb=${RSP_HEAP_SETTING_MB:-default} machine_mem_mb=${RSP_MACHINE_MEM_MB:-unknown} runtime_value=${RSP_HEAP_RUNTIME_VALUE:-none}"
  cd "$DOCSERVICE_DIR" || { log "ERROR: cannot cd to $DOCSERVICE_DIR"; exit 1; }
  exec "$NODE_BIN" "${args[@]}" sources/server.js
}

RSP_HEAP_SETTING_MB=""
RSP_HEAP_SOURCE="default"
RSP_HEAP_RUNTIME_VALUE=""
RSP_MACHINE_MEM_MB="$(detect_machine_mem_mb)"

if [ ! -x "$NODE_BIN" ]; then
  log "ERROR: Node not found or not executable: $NODE_BIN"
  exit 1
fi

# Step 1 and 3: read runtime.json, retry to avoid a mount that is not ready yet.
parsed=""
attempt=1
while [ "$attempt" -le "$MAX_ATTEMPTS" ]; do
  if parsed="$(read_runtime_json)" && [ -n "$parsed" ]; then
    break
  fi
  parsed=""
  log "runtime.json not readable or not valid JSON (attempt $attempt of $MAX_ATTEMPTS): $RUNTIME_JSON"
  if [ "$attempt" -lt "$MAX_ATTEMPTS" ]; then
    sleep "$RETRY_SLEEP"
  fi
  attempt=$((attempt + 1))
done

if [ -z "$parsed" ]; then
  log "WARNING: runtime.json unusable after $MAX_ATTEMPTS attempts, starting without heap option"
  start_docservice
fi

mapfile -t fields <<<"$parsed"
heap_raw="${fields[1]:-}"
heap_mb="${fields[2]:-}"
reserve_mb="${fields[3]:-}"
reserve_raw="${fields[4]:-}"
RSP_HEAP_RUNTIME_VALUE="$heap_raw"

if [ -z "$heap_raw" ]; then
  log "no rspExtensions.docserviceHeap.maxOldSpaceSizeMB in runtime.json, starting without heap option"
  start_docservice
fi
if [ -z "$heap_mb" ]; then
  log "WARNING: maxOldSpaceSizeMB=$heap_raw is not an integer >= $MIN_HEAP_MB, starting without heap option"
  start_docservice
fi

if [ -z "$reserve_mb" ]; then
  if [ -n "$reserve_raw" ]; then
    log "WARNING: reserveMB=$reserve_raw is not a non-negative integer, using $DEFAULT_RESERVE_MB"
  fi
  reserve_mb="$DEFAULT_RESERVE_MB"
fi

if [ -z "$RSP_MACHINE_MEM_MB" ]; then
  log "WARNING: machine memory unknown, cannot check the heap setting, starting without heap option"
  start_docservice
fi

# Step 5: safe limit = machine memory - reserve - margin, rounded down to a multiple of 512.
safe_mb=$(((RSP_MACHINE_MEM_MB - reserve_mb - SAFETY_MARGIN_MB) / ROUND_MB * ROUND_MB))
if [ "$safe_mb" -lt "$MIN_HEAP_MB" ]; then
  log "WARNING: safe heap limit ${safe_mb}MB is below ${MIN_HEAP_MB}MB (machine ${RSP_MACHINE_MEM_MB}MB, reserve ${reserve_mb}MB), starting without heap option"
  start_docservice
fi

if [ "$heap_mb" -gt "$safe_mb" ]; then
  log "WARNING: maxOldSpaceSizeMB=$heap_mb exceeds the safe limit ${safe_mb}MB (machine ${RSP_MACHINE_MEM_MB}MB, reserve ${reserve_mb}MB), clamped to ${safe_mb}MB"
  RSP_HEAP_SETTING_MB="$safe_mb"
  RSP_HEAP_SOURCE="clamped"
else
  RSP_HEAP_SETTING_MB="$heap_mb"
  RSP_HEAP_SOURCE="runtime"
fi
start_docservice
