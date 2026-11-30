#!/usr/bin/env bash
# TTS launcher. Settings: $TTS_ENV (default ~/aeon-voice/tts/tts.env). Binds 127.0.0.1 only.
# TTS_SERVER is server.py from github.com/AEON-7/qwen3-tts-server (see ../README.md).
set -euo pipefail
. "$HOME/aeon-voice/env.sh"
T="$HOME/aeon-voice/tts"
TTS_ENV="${TTS_ENV:-$T/tts.env}"
set -a
. "$TTS_ENV"
set +a
M="$HOME/aeon-voice/models"
exec "${TTS_VENV:-$T/venv}/bin/python" "${TTS_SERVER:-$T/tts_server.py}" \
  --host 127.0.0.1 --port "${TTS_PORT:-8002}" \
  --voices-dir "$HOME/aeon-voice/voices" \
  --design-model "$M/Qwen3-TTS-12Hz-1.7B-VoiceDesign" \
  --clone-model "$M/Qwen3-TTS-12Hz-1.7B-Base" "$@"
