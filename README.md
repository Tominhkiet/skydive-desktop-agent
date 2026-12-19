# Skydive Desktop Agent

Real-time hands-free voice + continuous 4-FPS screen-aware Computer-Use Agent for Windows.
Zero external npm dependencies (runs directly on Node.js 20+ and native Windows PowerShell / Win32 APIs).

## Key Capabilities

- **Continuous 4-FPS Rolling Screen Buffer in RAM (`1280x720` JPEG)**:
  - DPI-aware physical pixel capture (`SetProcessDPIAware`) with live red cursor crosshair overlay.
  - Non-activating floating HUD pill excluded from screen capture via Win32 `SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE)` so the agent never sees or clicks its own overlay.
  - Motion-aware frame selection (`8x8` luminance diff): sends 1 high-detail frame when static and a 2-frame `[previous, current]` pair when screen motion is detected.
- **Real-Time Hands-Free Voice (Adaptive VAD + 24kHz Audio Pipeline)**:
  - Records hardware `48,000 Hz Stereo`, auto-selects the cleanest non-phase-cancelled channel for laptop microphone arrays, applies a 3-tap FIR low-pass filter down to `24,000 Hz`, and normalizes speech via 95th-percentile AGC with soft-knee limiting.
  - Adaptive hysteresis Voice Activity Detection (`~1.05s - 1.25s` natural pause auto-submit, or tap the hotkey again / click `Chay` to submit immediately in `0ms`).
- **Direct Win32 Computer-Use Execution**:
  - Normalized `0..1000` mouse coordinates (`click`, `right_click`, `double_click`, `move`, `drag`, `scroll`), Unicode clipboard-backed typing (`type`, `type_enter`), keyboard chords (`key`, e.g. `ctrl+l`, `ctrl+t`, `alt+tab`), and foreground app/URL launcher (`open` with `AttachThreadInput` + `SetForegroundWindow`).
  - `2ms` instant fast-path for direct site/app/search commands (`YouTube`, `Gmail`, `Google`, `GitHub`, `ChatGPT`, `Facebook`, `Zalo`, `Notepad`, `Calculator`, `Explorer`).
  - Multi-turn session conversation memory (remembers prior turns across follow-up commands) + 3-step anti-loop safety guard + instant `Esc` emergency stop.
- **Dual Provider Support (API Key or CLI Login)**:
  1. **OpenAI-Compatible API (`openai-api`)**: Works with standard `OPENAI_API_KEY` and `OPENAI_BASE_URL` (OpenAI, OpenRouter, Gemini OpenAI-compatible endpoint, Groq, local vLLM/LM Studio).
  2. **Codex CLI OAuth (`codex-cli`)**: Works out of the box with a local `codex login` session (`~/.codex/auth.json`) without requiring a separate API key.

## Requirements

- Windows 10 (build 2004+) or Windows 11
- Node.js `>= 20.0.0`

## Quick Start

1. Clone the repository:
   ```powershell
   git clone https://github.com/<your-username>/skydive-desktop-agent.git
   cd skydive-desktop-agent
   ```
2. *(Optional)* Copy `.env.example` to `.env` if you want to preconfigure `OPENAI_API_KEY` or `PORT=17890` (you can also configure everything directly in the Web Control Panel UI at `http://127.0.0.1:17890/`).
   - If you already signed in via `codex login`, `SKYDIVE_PROVIDER=auto` detects `~/.codex/auth.json` automatically.
3. Double-click **`Start-Skydive-Agent.cmd`** (or run `Start-Tray-Hidden.vbs`).
   - A green **`S`** icon appears in the Windows System Tray and opens the Control Panel at `http://127.0.0.1:17890/`.

## Hotkeys & Controls

- **`F9`** (or `Ctrl+Shift+Space` / `Alt+Q` / `Alt+~`, configurable in UI or Tray menu):
  - Press once to open **Live Skydive Agent** (starts 4-FPS RAM screen buffer + continuous VAD microphone).
  - Speak naturally in Vietnamese or English; pause `~1.1s` (or press the hotkey again right after speaking) to execute.
  - Press the hotkey while silent (or click `Tat`) to close the Live session (`0%` idle CPU, mic and screen buffer stopped).
- **`Esc`**:
  - While executing actions: immediately aborts the active action batch and returns to standby listening.
  - While idle in standby: closes the Live session.

## Security & Privacy

- Listening and screen buffering are **off by default** until you trigger the hotkey.
- Screen frames live strictly in a 6-frame in-memory ring buffer and are never written to disk.
- Local API keys and preferences are saved in `data/settings.local.json`, which is excluded by `.gitignore`.
- Local HTTP endpoints bind strictly to `127.0.0.1` and require an ephemeral per-process CSRF token (`X-Skydive-Token`).

## License

MIT
