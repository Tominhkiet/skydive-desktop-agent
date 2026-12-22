# PhoWhisper cho Skydive trên Windows

PhoWhisper chép lời tiếng Việt ngay trên máy. Sau lần cài đầu tiên, bạn có thể ngắt mạng để thử mic hoặc đọc văn bản ở chế độ Paste. Không cần API key hay Codex để chép lời. Agent và Hỏi đáp vẫn dùng nhà cung cấp đã cấu hình khi cần xử lý văn bản hoặc ảnh màn hình. Nếu PhoWhisper gặp lỗi, Skydive báo lỗi và không tự chuyển âm thanh sang nhà cung cấp khác.

## Cài đặt

Dùng Windows x64, Node.js 20 trở lên, `curl.exe` và [uv](https://docs.astral.sh/uv/). Nếu thiếu uv, chạy `winget install --id astral-sh.uv -e` rồi mở lại PowerShell. Thoát Skydive trước khi cài hoặc đổi mô hình.

Chạy lệnh sau ở thư mục chứa `package.json` khi có mạng.

```powershell
npm.cmd run setup:phowhisper
```

Bộ cài tạo môi trường Python 3.12 riêng trong `data/pho-runtime`, kiểm tra SHA-256 của từng tệp mô hình và chạy thử trước khi ghi `config.json`. Mặc định, nếu `nvidia-smi` báo GPU đầu tiên có ít nhất 6000 MiB VRAM, bộ cài chọn Large. Các máy còn lại dùng Small. Có thể chủ động chọn một trong các cấu hình sau.

| Lệnh | Phù hợp với |
| --- | --- |
| `npm.cmd run setup:phowhisper -- --model large --device auto` | GPU NVIDIA, ưu tiên CUDA FP16, thử CPU nếu không khởi tạo được CUDA |
| `npm.cmd run setup:phowhisper -- --model medium --device cuda` | Chỉ chạy trên GPU NVIDIA |
| `npm.cmd run setup:phowhisper -- --model small --device cpu` | Chỉ dùng CPU, lượng tử hóa INT8 |

Riêng tệp trọng số lần lượt khoảng 3,09 GB, 1,53 GB và 0,48 GB. Cần thêm chỗ cho môi trường Python, thư viện CUDA nếu dùng GPU và bộ nhớ đệm. Chạy lại lệnh để kiểm tra cài đặt hoặc sửa tệp tải hỏng. Các tệp đúng mã kiểm tra sẽ được dùng lại.

## Sử dụng

1. Mở `Start-Skydive-Agent.cmd`. Nếu chỉ muốn dùng bảng điều khiển, chạy `npm.cmd start` rồi mở [localhost](http://127.0.0.1:17890/).
2. Trong mục **Nhận dạng giọng nói**, chọn **PhoWhisper (trên máy)** và bấm **Lưu cấu hình**. Lần cài mới tự chọn PhoWhisper nếu chưa có lựa chọn khác.
3. Chờ **Sẵn sàng** kèm tên thiết bị. Lần đầu nạp Large có thể mất hàng chục giây. Bấm **Thử mic (chỉ chép lời)**, nói “mở cài đặt” rồi bấm **Dừng và chép lời**. Bản thử chỉ hiển thị chữ, không chạy lệnh, hỏi đáp hay thêm vào lịch sử.
4. Dùng phím tắt của khay hệ thống (mặc định F9) như trước. Kiểm tra tên riêng và lệnh ngắn nếu máy nghe nhầm. Dùng phím tắt để ngắt ngay khi cần.

Lựa chọn đã lưu trong `data/settings.local.json` được ưu tiên hơn `STT_ENGINE` trong môi trường hoặc `.env`. Nếu chưa lưu lựa chọn, đặt `STT_ENGINE=phowhisper` để luôn yêu cầu nhận dạng tại máy, kể cả khi thiếu tệp cấu hình mô hình. Chọn `provider` để dùng lại dịch vụ nhận dạng của API hoặc Codex. Khi không có lựa chọn nào và chưa cài mô hình, Skydive giữ cách nhận dạng qua nhà cung cấp như trước.

## Nhúng PhoWhisper vào proxy Node.js

Nếu dùng bảng điều khiển Skydive tích hợp trong proxy ở [127.0.0.1:18765](http://127.0.0.1:18765/), proxy có thể nạp trực tiếp `PhoWhisperProxy` từ [src/phowhisper-proxy.mjs](../src/phowhisper-proxy.mjs). Không cần mở thêm máy chủ Skydive trên cổng 17890. Hai ứng dụng có thể đọc chung thư mục mô hình. Nếu bật cả hai cùng lúc, mỗi tiến trình sẽ nạp một bản vào bộ nhớ.

### Dùng trên bản proxy đã tích hợp

Chờ mục **PhoWhisper** báo **Sẵn sàng**. Bấm **Thử mic**, đọc một câu rồi bấm **Dừng và chép lời**. Bản thử chỉ hiển thị chữ trong trình duyệt. Không tạo hành động, ghi lịch sử giọng nói hoặc sao chép vào clipboard. Phím tắt của khay hệ thống và nút **Thu âm trên Web** vẫn dùng chế độ xử lý thông thường. Agent và Hỏi đáp có thể gửi văn bản hoặc ảnh màn hình tới dịch vụ đã cấu hình. Âm thanh được nhận dạng trên máy.

Có thể kiểm tra riêng tình trạng nhận dạng trong PowerShell.

```powershell
$voice = (Invoke-RestMethod 'http://127.0.0.1:18765/status').voiceGuard
$voice | Select-Object sttEngine, sttLanguage, hotkey, mode
$voice.phoWhisper | Select-Object state, model, device, compute
```

### Kết nối với một máy chủ khác

Kho này cung cấp bộ nhận dạng và phần đọc yêu cầu HTTP. Chỉ cài mô hình sẽ không thay đổi một proxy bên ngoài. Máy chủ cần tạo một đối tượng dùng chung, xác thực yêu cầu theo cơ chế hiện có và chỉ gọi bộ nhận dạng từ đường dẫn giọng nói. Đặt `SKYDIVE_PHOWHISPER_HOME` trỏ tới thư mục gốc của Skydive nếu proxy dùng biến này để tìm mô-đun.

```js
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const home = process.env.SKYDIVE_PHOWHISPER_HOME;
const { PhoWhisperProxy } = await import(pathToFileURL(join(home, 'src', 'phowhisper-proxy.mjs')).href);
const speech = new PhoWhisperProxy(join(home, 'data', 'pho-runtime'), broadcastStatus);
server.once('close', () => speech.stop());
speech.start();

async function handleVoice(req, res, signal) {
  const result = await speech.transcribeRequest(req, { signal, defaultMode: 'preview' });
  if (result.mode === 'preview') {
    return sendJson(res, 200, { ok: true, ...result });
  }
  return handleTranscript(result.mode, result.text, result.audioSec);
}
```

Gọi `handleVoice` sau khi xác thực. `server`, `broadcastStatus`, `req`, `res`, `signal`, `sendJson` và `handleTranscript` do máy chủ cung cấp. Truyền `speech.voiceStatus` vào trạng thái giọng nói của bảng điều khiển. Gọi `speech.stop()` khi thoát tiến trình. Khi nhận lỗi, trả mã `statusCode` nếu có hoặc báo dịch vụ tạm thời không khả dụng. Không chuyển dữ liệu âm thanh sang API khác.

Bộ nhận dạng đọc nội dung nhị phân của `POST /api/voice/transcribe`. `X-Voice-Mode` hoặc tham số `mode` nhận một trong các giá trị `preview`, `paste`, `agent`, `ask`. Mặc định của mô-đun là `preview`. Máy chủ có thể truyền chế độ hiện tại vào `defaultMode` và giảm giới hạn tải lên bằng `maxBytes`. `X-STT-Engine: phowhisper` xác định bộ nhận dạng mong muốn. Một yêu cầu chỉ định bộ nhận dạng khác hoặc hai chế độ mâu thuẫn sẽ bị từ chối trước khi giải mã.

## Hoạt động và kiểm tra

- Skydive nạp một tiến trình Python khi khởi động với PhoWhisper hoặc khi chuyển sang PhoWhisper. Tắt máy chủ hoặc chuyển sang nhà cung cấp khác sẽ giải phóng mô hình. Tiến trình này trao đổi âm thanh qua stdin và trả văn bản qua stdout, không mở cổng mạng riêng.
- `POST /api/voice/transcribe` vẫn yêu cầu `X-Skydive-Token`. Đặt `X-Voice-Mode: preview` để chỉ chép lời và `X-STT-Engine: phowhisper` để từ chối bản ghi nếu bộ nhận dạng đã đổi. Nhận WAV, WebM, Ogg hoặc MP4 có âm thanh. Giới hạn 25 MiB và 5 phút. Tối ưu cho các lệnh ngắn.
- Âm thanh được giải mã trong RAM. Các chế độ thông thường vẫn có thể lưu nội dung đã nhận dạng trong lịch sử phiên. Chế độ thử mic không ghi lịch sử.
- `npm.cmd test` kiểm tra hàng đợi, ngắt lệnh, chuyển chế độ, ngăn gửi âm thanh khi lỗi và các kiểm thử sẵn có. Các kiểm thử tự động không tải mô hình và không cần mic.
- Nếu máy báo thiếu tệp, chạy lại bộ cài trong đúng thư mục dự án. Nếu GPU hết bộ nhớ, thoát Skydive và cài lại với Small và CPU.

Mô hình gốc [PhoWhisper của VinAI](https://github.com/VinAIResearch/PhoWhisper) được chạy bằng [faster-whisper](https://github.com/SYSTRAN/faster-whisper). Bộ cài sử dụng các bản chuyển đổi CTranslate2 của mad1999 cho [Small](https://huggingface.co/mad1999/pho-whisper-small-ct2), [Medium](https://huggingface.co/mad1999/pho-whisper-medium-ct2) và [Large](https://huggingface.co/mad1999/pho-whisper-large-ct2). Phiên bản và mã kiểm tra có trong [danh sách mô hình](../scripts/phowhisper-models.json).
