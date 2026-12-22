# Skydive Desktop Agent

Real-time hands-free voice + Win32 UIAutomation Set-of-Mark (`[#ID]`) + Safety-Gated Desktop Computer-Use Agent for Windows.
Zero external npm dependencies (runs directly on Node.js 20+ and native Windows PowerShell / `.NET` / Win32 APIs).

## Key Capabilities (v2.0.0)

### 1. Safety Gate, Execution Modes & Physical Takeover
**New installs default to Toàn quyền (`full_access`).** Valid voice and desktop commands run without approval. A misheard command can send content, close a tab, or delete data immediately. Use the mic preview to check recognition without executing a command.

Change **Quyền thực thi** in the control panel at [127.0.0.1:17890](http://127.0.0.1:17890/) to switch modes. Switching cancels any pending approval without running it. Existing installations keep the mode saved in `data/settings.local.json`. With no saved choice, `SKYDIVE_EXECUTION_MODE` in `.env` sets the initial mode.

| Mode | Behavior |
| --- | --- |
| `full_access` (default) | Runs valid commands without a confirmation card, including multi-step plans. |
| `standard` | Prompts for sensitive shortcuts, submissions, commands, and target labels. |
| `step_confirm` | Prompts before each action except ordinary waits. |
| `guide` | Provides guidance without injecting input. |

- **Atomic Batch Validation & Circuit Breakers**: Validates the full action batch before executing any item (max 3 actions per standard block, max 6 in continuous mode), paired with `RepeatGuard`, `ProgressGuard`, `VerifyBudget`, and non-retryable `applied_unverified` receipts.
- **LL Hook Physical Takeover (`WH_MOUSE_LL` / `WH_KEYBOARD_LL`)**: Physical mouse movement or keypress bumps `ExecutionEpoch` immediately, cancelling in-flight LLM/STT requests and blocking stale actions. Physical confirmation cards enforce `physicalAttested === true` and pre-click anti-drift verification.
- **Electron Browser Guard**: Guards browser shortcuts (`Ctrl+T/W/R/Tab`, `Alt+Left/Right`) with `isBrowserWindow(winClass, title)` so VS Code, Discord, and other Chromium/Electron apps never receive stray tab hotkeys.

### 2. Pre-Compiled Native C# DLL & 24-FPS Persistent Ring
- **Pre-Compiled `native/SkydiveNative.dll`**: Built and hash-cached via `native/Build-SkydiveNative.ps1` (`<30ms` cached startup) instead of slow inline PowerShell `Add-Type` recompilation.
- **24-FPS Persistent DIB Ring & Anti-Flicker ROI**: Captures the active monitor on a background C# thread with `SigHash64` change detection, anti-flicker caret filtering, and non-leaking `CacheRequest` BFS UIAutomation `[#ID]` extraction.
- **Capture-Excluded HUD & Overlay**: Floating HUD pill and `SkydiveCanvasOverlay` annotations use `WDA_EXCLUDEFROMCAPTURE` so the agent never captures or clicks its own overlays.

### 3. WASAPI Audio Pipeline, EchoGate & ClapStop
- **WASAPI + RateConverter**: Hardware capture resampled cleanly to `16kHz` mono with `VoiceGateVad`, `EchoGate` playback suppression, and `ClapStopDetector` (3-clap emergency stop).
- **Two-Stage Speculative STT with Socket-Abort Propagation**: Aborted speculative client sockets immediately cancel upstream STT requests via `AbortController`; voice stop commands (`"dung"`, `"stop"`, `"cancel"`) interrupt immediately.

### 4. Session Memory, Persistent `memory.md` & Telemetry
- **KV-Cache-Friendly Dual Prefix**: Static Part 0 (system prompt + pinned anchors + non-authoritative `memory.md`) and rolling Part 1 (2000-char 4-tier priority-evicted summary, rotated every 8 events), with automatic prior-turn screenshot pruning (`pruneTurnImages`) and provider cache hints (`prompt_cache_key`, `enable_thinking: false`).
- **Persistent `memory.md`**: Stored under `%LOCALAPPDATA%\SkydiveAgent\memory\default.md` with a 1500-char hard cap, symlink/NUL rejection, secret scanner (`sk-`, `Bearer`, `ghp_`, PEM, `password=`), and compare-and-swap (`CAS`) revisions. Editable directly in the Web Control Panel.
- **Integer Micro-USD Metering & Scrubbed JSONL Ledger**: Tracks session spend in `BigInt` micro-USD (`codex-cli` / local providers metered at `0`), preserves `retiredBase` across session clears, and writes daily secret-scrubbed UTC JSONL telemetry under `data/telemetry/`.

### 5. MCP Server (STDIO + SID-Locked Named Pipe IPC)
Run `npm run mcp` (`node src/mcp-server.mjs`) to expose 6 desktop tools (`desktop_observe`, `desktop_act`, `overlay_annotate`, `session_status`, `session_resume`, `session_stop`) over a SID-locked Windows Named Pipe (`\\.\pipe\skydive-ipc-<SID>`) with authenticated localhost HTTP fallback.
- `desktop_observe` supports `since_observation_id` deduplication (`{ status: "unchanged", observation_id }` with 0 image bytes).
- `session_resume` is strictly read-only with respect to safety policy and can never lower `executionMode` or approve pending confirmations.
- `session_stop` dispatches out-of-band and aborts in-flight `desktop_act` calls immediately.

#### MCP Client Configuration (Antigravity / Codex CLI / Claude Code)
Add the following entry to your MCP server config (`mcp_config.json`, `~/.codex/config.toml` equivalent, or `.mcp.json`):

```json
{
  "mcpServers": {
    "skydive-desktop-agent": {
      "command": "node",
      "args": ["E:/skydive-desktop-agent/src/mcp-server.mjs"],
      "env": {
        "PORT": "17890"
      }
    }
  }
}
```

### 6. Optional Python GPU Sidecars
For local visual grounding and fast 250ms System-1 verification without cloud round-trips, run the optional FastAPI sidecars:
- **Local Grounder (`127.0.0.1:8001`)**: `python sidecars/grounder_server.py` (set `LOCAL_GROUNDER_URL=http://127.0.0.1:8001`).
- **Local Decider (`127.0.0.1:8000`)**: `python sidecars/decider_server.py` (set `LOCAL_DECIDER_URL=http://127.0.0.1:8000`; fails closed to `Review`/`Uncertain` on timeout).

### 7. Lệnh tiếng Việt và PhoWhisper

Để nhận giọng nói trên máy, chạy `npm run setup:phowhisper` trong thư mục dự án. Lần cài đầu cần mạng để tải mô hình. Có thể chỉ định `npm run setup:phowhisper -- --model large --device cuda` hoặc `--model small --device cpu`. Khởi động lại Skydive, chọn **PhoWhisper (trên máy)** và chờ **Sẵn sàng**. Dùng thử mic để xem bản ghi lời nói trước khi bật chế độ Agent.

Trong bảng điều khiển, mở **Lệnh tiếng Việt**. Nhập mỗi dòng một cặp cách đọc và cách viết rồi lưu từ điển. Ví dụ dưới đây đặt biệt danh cho một ứng dụng và sửa một cụm từ tìm kiếm.

```text
kênh nhà = YouTube
phở quýt pờ = PhoWhisper
```

Skydive lưu tối đa 128 dòng, mỗi vế tối đa 80 ký tự, tại `data/voice-dictionary.local.json`. Tên ứng dụng phải trỏ tới một đích có sẵn. Nếu máy thường nghe “tìm” thành “tim”, lưu riêng dòng `tim = tìm` để sửa từ đầu câu tìm kiếm. Từ điển có tác dụng trong lệnh Agent và phần thử câu. Nội dung đọc để dán và bản ghi thử mic được giữ nguyên.

Dùng **Thử câu** với tối đa 5 dòng. Mỗi lần thử bắt đầu với ngữ cảnh trống, không gửi phím, không mở cửa sổ và không thay đổi phiên đang chạy. Thử ba câu này theo thứ tự.

```text
mở du túp
tìm nhạc Huế
đổi sang gu gồ
```

Kết quả lần lượt mở YouTube, tìm “nhạc Huế” trên YouTube rồi tìm lại đúng cụm đó trên Google. Trong phiên thật, Skydive nhớ đích và từ khóa tối đa 2 phút kể từ lần mở hoặc tìm thành công gần nhất. Nói “dừng lại” hoặc xóa ngữ cảnh để quên chủ đề. “Mở kết quả thứ hai” cần AI đối chiếu màn hình hiện tại.

Các lệnh như “chuyển sang tab thứ ba”, “sao chép link trang này”, “cuộn xuống một chút” và “mở cài đặt âm thanh” được xử lý trên máy khi phù hợp với cửa sổ và quyền thực thi. Mở trang web vẫn cần mạng. Những tác vụ cần AI tiếp tục dùng nhà cung cấp đã cấu hình.

Bảng thời gian giữ tối đa 30 lượt đo trong bộ nhớ. Các số đo tính bằng mili giây cho nhận giọng nói, phân loại lệnh, lập kế hoạch khi cần và thao tác do khay hệ thống báo về. Thời gian từ cuối câu đến khi thao tác xong có thể chồng lấp với nhận giọng nói sớm. Chỉ các giai đoạn có dữ liệu mới hiện số đo.

### Xoay màn hình Windows bằng giọng nói

Trong chế độ **Agent**, bật mic bằng phím tắt đã chọn rồi nói một lệnh. Bạn có thể thử trong **Lệnh tiếng Việt → Thử câu** để xem màn hình đích và góc xoay trước khi dùng mic.

| Câu nói | Kết quả |
| --- | --- |
| “Xoay màn hình 180 độ” hoặc “Lật ngược màn hình” | Đặt màn hình chính ở 180°. Nói lại vẫn giữ 180°. |
| “Đưa màn hình về bình thường” hoặc “Xoay màn hình 0 độ” | Trả màn hình chính về 0°. |
| “Xoay màn hình phụ 180 độ” hoặc “Đưa màn hình phụ về bình thường” | Chỉ áp dụng khi Windows nhận đúng một màn hình phụ đang hoạt động. |

Skydive kiểm tra góc với driver trước khi đổi, sau đó đọc lại hướng từ Windows. Thay đổi áp dụng trong phiên hiện tại. Nếu không thể dùng mic để xoay lại, vào **Cài đặt → Hệ thống → Màn hình**, chọn màn hình cần sửa và đặt **Hướng màn hình** thành **Ngang (Landscape)**.

## Requirements

- Windows 10 (build 2004+) or Windows 11
- Node.js `>= 20.0.0`
- .NET Framework 4.8 (`csc.exe`, pre-installed on Windows)

## Quick Start

1. Clone the repository:
   ```powershell
   git clone https://github.com/Tominhkiet/skydive-desktop-agent.git
   cd skydive-desktop-agent
   ```
2. *(Optional)* Copy `.env.example` to `.env` to preconfigure `OPENAI_API_KEY` or `PORT=17890` (or configure directly in the Web Control Panel at `http://127.0.0.1:17890/`).
3. Run diagnostics:
   ```powershell
   npm run doctor
   ```
4. Start the daemon and tray agent via **`Start-Skydive-Agent.cmd`** (or run `npm start` for the HTTP/Pipe daemon only).

## Diagnostics & Verification

```powershell
# Syntax check
npm run check

# Environment & toolchain diagnostics (JSON)
npm run doctor

# Deterministic offline replay test suite
npm test
```

## Security & Hardening

- HTTP server binds strictly to `127.0.0.1`, validates loopback `Host` and `Origin` headers on every non-`GET /` request to prevent DNS rebinding and CSRF, and requires `X-Skydive-Token` (or `?token=` for SSE `/api/events`) on all API routes.
- Named Pipe IPC is isolated to the current Windows user SID (`\\.\pipe\skydive-ipc-<SID>`).
- Error messages and telemetry logs are automatically scrubbed via `sanitizeErrorString`.
- Local API keys and preferences are stored in `data/settings.local.json` (`0600`, gitignored).

## License

MIT
