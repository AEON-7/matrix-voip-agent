# Audio GPU host files

Speech recognition and speech synthesis for matrix-voip-agent on their own GPU. Background, measurements and the
reason for every value: [docs/REALTIME-VOICE.md](../../docs/REALTIME-VOICE.md).

These files assume one folder, `~/aeon-voice/`, on a Linux host or a WSL2 distribution with an NVIDIA GPU:

```
~/aeon-voice/
  env.sh                 sourced by every launcher; keeps caches inside this folder
  tts/  run-tts.sh  tts.env  venv/  <the TTS server>
  asr/  run-asr.sh  venv/
  models/  Qwen3-TTS-12Hz-1.7B-VoiceDesign  Qwen3-TTS-12Hz-1.7B-Base  Qwen3-ASR-1.7B
  voices/                reference clips for cloned voices
  cache/
```

| File | Purpose |
|---|---|
| `env.sh` | Cache and temp locations. |
| `tts/tts.env` | TTS server settings. |
| `tts/run-tts.sh`, `tts/aeon-tts.service` | TTS launcher and systemd user unit, port 8002. |
| `asr/run-asr.sh`, `asr/aeon-asr.service` | Qwen3-ASR on vLLM, launcher and unit, port 8001. |
| `voice-up.sh`, `voice-down.sh` | Start both and wait until they answer; stop both. |
| `windows/lan_fwd.py` | WSL2 only: forwards a LAN address to the WSL localhost ports, no admin rights. |
| `windows/expose-firewall.ps1`, `unexpose-firewall.ps1` | WSL2 only: firewall rule that admits the agent host alone. |

Install the units:

```bash
mkdir -p ~/.config/systemd/user
cp tts/aeon-tts.service asr/aeon-asr.service ~/.config/systemd/user/
systemctl --user daemon-reload
bash voice-up.sh
```

`run-tts.sh` starts the streaming TTS server from
[qwen3-tts-server](https://github.com/AEON-7/qwen3-tts-server). Copy its `server.py` to
`~/aeon-voice/tts/tts_server.py`, or set `TTS_SERVER` to where it is. The Python packages it needs are in that
repo's `requirements.txt`.

The ASR virtual environment needs `vllm` 0.34 or newer with audio support. The models come from the Qwen
organization on Hugging Face.
