#!/usr/bin/env bash
# Stop ASR and TTS and free their GPU memory. Unit files, models and settings are left alone.
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
systemctl --user stop aeon-tts aeon-asr
for u in aeon-asr aeon-tts; do printf '%-9s %s\n' "$u" "$(systemctl --user is-active $u)"; done
command -v nvidia-smi >/dev/null && echo "gpu: $(nvidia-smi --query-gpu=memory.used,memory.total --format=csv,noheader)"
