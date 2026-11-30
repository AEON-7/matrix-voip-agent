#!/usr/bin/env bash
# Qwen3-ASR-1.7B (bf16) on upstream vLLM: OpenAI-style /v1/audio/transcriptions on 127.0.0.1:8001.
# Memory: weights 3.9 GB + KV cache fixed at ASR_KV_BYTES (256 MiB) + CUDA context and graphs; about 5.3 GB held.
# Options: ASR_EXTRA_ARGS="--quantization fp8" (faster, about 1.4 GB less; accuracy not shown equal),
#          ASR_MODEL_DIR=.../Qwen3-ASR-0.6B for the small model.
set -euo pipefail
. "$HOME/aeon-voice/env.sh"
export VLLM_CACHE_ROOT="$AEON_VOICE/cache/vllm"
export VLLM_NO_USAGE_STATS=1 DO_NOT_TRACK=1
# Keep vLLM's internal engine sockets on loopback (otherwise they bind the hostname's address)
export VLLM_HOST_IP=127.0.0.1 GLOO_SOCKET_IFNAME=lo NCCL_SOCKET_IFNAME=lo
# JIT caches that ignore XDG_CACHE_HOME
export FLASHINFER_WORKSPACE_BASE="$AEON_VOICE/cache" TILELANG_CACHE_DIR="$AEON_VOICE/cache/tilelang" CUDA_CACHE_PATH="$AEON_VOICE/cache/nv"
MODEL="${ASR_MODEL_DIR:-$AEON_VOICE/models/Qwen3-ASR-1.7B}"
exec "$AEON_VOICE/asr/venv/bin/vllm" serve "$MODEL" \
  --served-model-name qwen3-asr \
  --host 127.0.0.1 --port 8001 \
  --dtype bfloat16 \
  --max-model-len "${ASR_MAX_MODEL_LEN:-2048}" \
  --max-num-seqs "${ASR_MAX_NUM_SEQS:-4}" \
  --max-num-batched-tokens "${ASR_MAX_BATCHED:-2048}" \
  --kv-cache-memory-bytes "${ASR_KV_BYTES:-268435456}" \
  --gpu-memory-utilization "${ASR_GPU_FRACTION:-0.19}" \
  --limit-mm-per-prompt '{"audio":1}' \
  --trust-remote-code \
  --disable-log-requests ${ASR_EXTRA_ARGS:-}
