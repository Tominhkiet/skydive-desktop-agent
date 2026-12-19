# Skydive Desktop Agent

Real-time hands-free voice + Win32 UIAutomation Set-of-Mark (`[#ID]`) + Multi-Step Screen-Aware Computer-Use Agent for Windows.
Zero external npm dependencies (runs directly on Node.js 20+ and native Windows PowerShell / `.NET` / Win32 APIs).

## Key Capabilities (v1.3.0)

### 1. Native 24-FPS Zero-Copy Screen Ring & Precision Grounding
- **Dedicated Native C# `24 FPS` Background Video Ring (`0ms` UI-Thread Stall)**:
  - Captures the active monitor on a dedicated background C# thread at `24 FPS` (`41ms`/frame) via direct Win32 GDI `BitBlt(SRCCOPY)`, computes `16x16` luminance diffs via `LockBits` (`<0.06ms`), and performs **Lazy JPEG Encoding** only on dispatched frames (zero wasted CPU/GC on background frames).
- **Win32 UIAutomation + Set-of-Mark (`[#ID]` Pixel-Exact Grounding)**:
  - Harvests live interactive controls (`Button`, `Edit`, `Hyperlink`, `TabItem`, `MenuItem`, `ComboBox`, `CheckBox`, `ListItem`) from the foreground window via `.NET UIAutomation` (bounded `48ms` timeout so unresponsive apps never stall capture).
  - Overlays high-contrast `[#1]..[#N]` badges onto the screenshot and exposes `click_id(#N)` + `type(#N, text)` so the agent clicks **100% exact physical control centers** instead of guessing compressed coordinates.
- **Multi-Monitor & 1:1 High-Res Focus Crop**:
  - Automatically tracks the active display (`Screen.FromPoint` / foreground window monitor) across multi-monitor setups and sends an additional `1:1` unscaled focus crop of the active window or cursor region so small 9-10pt text stays crisp.
- **Dynamic Window Vocabulary STT + 24kHz Audio Pipeline**:
  - Injects live open window and browser tab titles (`GetWindowTextW`) into the Speech-to-Text prompt on every utterance so proper nouns, repo names, contacts, and tabs transcribe accurately in Vietnamese and English.
  - Records hardware `48,000 Hz Stereo`, selects the highest-SNR non-phase-cancelled channel, applies a 3-tap FIR low-pass filter to `24,000 Hz`, and normalizes speech via 95th-percentile AGC with soft-knee limiting.
  - Floating HUD pill is excluded from screen capture via `SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE)` so the agent never sees or clicks its own overlay.

### 2. Autonomous Multi-Step & Continuous Autopilot Engine
- **Command-Triggered Continuous Autopilot + Voice Barge-In**:
  - Automatically enters an unbounded watch-and-act loop (`up to 240 beats` with sliding `O(1)` tactical memory) when commanded to play a game continuously or monitor the screen until completion (or toggled manually via the HUD `Auto` pill button).
  - Supports non-blocking observation waits (`wait(3000..6000ms)`) during game combat/loading phases without freezing the UI, DirectX-friendly drag/click hold timings, and **live parallel Voice Barge-In** so you can speak mid-run (`"dừng lại"` to stop or `"lên cấp 6 đi"` to steer strategy immediately).
- **Adaptive Screen-Settle Gate (`16x16` Luminance Diff)**:
  - Dynamically waits between multi-step actions (`up to 6-8 steps` with structured `subgoals` tracking) until newly opened pages/apps render and visually stabilize (`~260ms` for fast UI clicks, up to `3.4s` for heavy web page loads) — eliminating blank-screen premature clicks.
- **Post-Action Focus & Diff Self-Verification**:
  - Inspects Win32 `GetGUIThreadInfo` caret/focus state, UIAutomation focused role, and pre/post `16x16` pixel diffs after each step, feeding explicit verification diagnostics (`diff=0` miss warnings vs `focus=Edit` confirmation) into the next step so the planner self-corrects missed clicks automatically.
- **Session Memory & Anti-Loop Guard**:
  - Maintains rolling multi-turn conversation memory (`sessionTurns`) for natural follow-up commands (`"mở chưa?"`, `"bấm bài đầu tiên"`, `"đóng nó đi"`), paired with duplicate-click/key loop blocking and instant `Esc` emergency abort.

### 3. Near-Zero-Latency Execution (`40ms` DMA + `PostMessage` + Zero-Hop Fast-Path + Multi-Action Stream)
- **`40ms` Audio DMA + Win32 `PostMessage` Wakeup + Two-Stage Speculative Dual-Pipeline (`240ms` / `480ms`)**:
  - Uses `40ms` WaveIn DMA buffers with instant Win32 `PostMessage` wakeup (`<2ms`), downsampling `48kHz -> 16kHz` mono with trailing-silence trimming (`~50%` smaller WAV).
  - At `240ms` of speech pause, simultaneously launches background Speculative Early-STT **and** pre-captures Win32 UIAutomation `[#ID]` marks + `1:1` Focus Crop in parallel; Adaptive Energy-Cliff VAD confirms end-of-turn in `480-580ms` so both text and UIA frame are ready immediately (`0ms` post-speech capture wait).
- **Zero-Hop Inline `instantPlan` (`40+` Commands Executed Direct from `/transcribe`)**:
  - Embeds `<3ms` local intent resolution directly inside `/api/voice/transcribe` so app/site launches, searches, tab/window controls, media keys, and Autopilot stop commands execute immediately without a second HTTP hop.
- **Full-Batch Multi-Action Streaming (`NDJSON`) + `45ms` Turbo Settle Gate**:
  - Streams every completed `{...}` action in `actions[0..N]` live over chunked NDJSON while the model is still generating `subgoals`/`reply`, paired with a `45ms` RAM-backed `16x16` Luma settle gate.

### 4. Dual Provider Support (API Key or CLI Login)
1. **OpenAI-Compatible API (`openai-api`)**: Standard `OPENAI_API_KEY` + `OPENAI_BASE_URL` (OpenAI, OpenRouter, Gemini OpenAI-compatible endpoint, Groq, local vLLM/LM Studio).
2. **Codex CLI OAuth (`codex-cli`)**: Uses a local `codex login` session (`~/.codex/auth.json`) out of the box without requiring a separate API key.

## Requirements

- Windows 10 (build 2004+) or Windows 11
- Node.js `>= 20.0.0`

## Quick Start

1. Clone the repository:
   ```powershell
   git clone https://github.com/Tominhkiet/skydive-desktop-agent.git
   cd skydive-desktop-agent
   ```
2. *(Optional)* Copy `.env.example` to `.env` to preconfigure `OPENAI_API_KEY` or `PORT=17890` (or configure everything directly in the Web Control Panel at `http://127.0.0.1:17890/`).
   - If you already signed in via `codex login`, `SKYDIVE_PROVIDER=auto` detects `~/.codex/auth.json` automatically.
3. Double-click **`Start-Skydive-Agent.cmd`** (or run `Start-Tray-Hidden.vbs`).
   - A green **`S`** icon appears in the Windows System Tray and opens the Control Panel at `http://127.0.0.1:17890/`.

## Hotkeys & Controls

- **`F9`** (or `Ctrl+Shift+Space` / `Alt+Q` / `Alt+~`, configurable in UI or Tray menu):
  - Press once to open **Live Skydive Agent** (starts 4-FPS RAM screen buffer + Two-Stage Speculative VAD microphone).
  - Speak naturally in Vietnamese or English; pause `~0.9s` (or press the hotkey again / click `Chay`) to execute immediately.
  - Press the hotkey while silent (or click `Tat`) to close the Live session (`0%` idle CPU, mic and screen buffer stopped).
- **`Esc`**:
  - While executing actions or waiting for screen settle: immediately aborts the active multi-step chain and returns to standby listening.
  - While idle in standby: closes the Live session.

## Security & Privacy

- Listening and screen buffering are **off by default** until you trigger the hotkey.
- Screen frames live strictly in a 6-frame in-memory ring buffer and are never written to disk.
- Local API keys and preferences are saved in `data/settings.local.json`, which is excluded by `.gitignore`.
- Local HTTP endpoints bind strictly to `127.0.0.1` and require an ephemeral per-process CSRF token (`X-Skydive-Token`).

## License

MIT
