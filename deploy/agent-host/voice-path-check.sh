#!/usr/bin/env bash
# From the agent host: do the audio services answer, and does each persona's LLM, ASR and voice work?
#   voice-path-check.sh AUDIO_HOST PERSONA_DIR [PERSONA_DIR ...]
#   voice-path-check.sh 192.168.1.50 ~/voip-agents/*/          (example address)
# Run after `npm run build`. Set VERBOSE=1 to print every persona's line. Never prints secret values.
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
HOST="${1:?audio host address}"; shift
for p in 8001 8002; do
  curl -s -o /dev/null -m 6 -w "$HOST:$p /v1/models -> %{http_code} in %{time_total}s\n" "http://$HOST:$p/v1/models"
done
ok=0; bad=0
for d in "$@"; do
  [ -f "$d/.env" ] || continue
  out=$(cd "$d" && timeout 90 node "$REPO/scripts/persona-smoke.mjs" 2>&1 | tail -1 | cut -c1-170)
  case "$out" in
    *FAIL*|*rror*|"") bad=$((bad+1)); printf '  %-14s %s\n' "$(basename "$d")" "${out:-no output}" ;;
    *) ok=$((ok+1)); [ -n "${VERBOSE:-}" ] && printf '  %-14s %s\n' "$(basename "$d")" "$out" ;;
  esac
done
echo "persona checks passed: $ok, with a problem: $bad"
[ "$bad" = 0 ]
