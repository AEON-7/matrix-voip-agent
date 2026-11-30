#!/usr/bin/env bash
# Start ASR (:8001) and TTS (:8002) and wait until both answer. Safe to run when they are already up.
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
systemctl --user start aeon-asr aeon-tts
code() { curl -s -o /dev/null -m 5 -w '%{http_code}' "$1" 2>/dev/null; }
for i in $(seq 1 150); do
  a=$(code http://127.0.0.1:8001/v1/models); t=$(code http://127.0.0.1:8002/v1/models)
  [ "$a" = 200 ] && [ "$t" = 200 ] && break
  sleep 2
done
echo "ASR /v1/models: $a   TTS /v1/models: $t"
for u in aeon-asr aeon-tts; do printf '%-9s %s\n' "$u" "$(systemctl --user is-active $u)"; done
command -v nvidia-smi >/dev/null && echo "gpu: $(nvidia-smi --query-gpu=memory.used,memory.total --format=csv,noheader)"
[ "$a" = 200 ] && [ "$t" = 200 ]
