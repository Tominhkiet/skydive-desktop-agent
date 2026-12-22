import { isBrowserWindow } from './safety-gate.mjs';

function shortcut(keys, reply) {
  const actions = [keys].flat().map(arg => makeAction('key', { arg }));
  return { done: true, finishOnSuccess: true, reply, subgoals: [], actions };
}

const DIRECT_TARGETS = {
  youtube: ['https://www.youtube.com/', 'YouTube'],
  gmail: ['https://mail.google.com/', 'Gmail'],
  email: ['https://mail.google.com/', 'Gmail'],
  mail: ['https://mail.google.com/', 'Gmail'],
  google: ['https://www.google.com/', 'Google'],
  facebook: ['https://www.facebook.com/', 'Facebook'],
  zalo: ['https://chat.zalo.me/', 'Zalo'],
  messenger: ['https://www.messenger.com/', 'Messenger'],
  github: ['https://github.com/', 'GitHub'],
  chatgpt: ['https://chatgpt.com/', 'ChatGPT'],
  tiktok: ['https://www.tiktok.com/', 'TikTok'],
  discord: ['https://discord.com/app', 'Discord'],
  netflix: ['https://www.netflix.com/', 'Netflix'],
  spotify: ['https://open.spotify.com/', 'Spotify'],
  shopee: ['https://shopee.vn/', 'Shopee'],
  drive: ['https://drive.google.com/', 'Google Drive'],
  'google drive': ['https://drive.google.com/', 'Google Drive'],
  maps: ['https://www.google.com/maps', 'Google Maps'],
  'google maps': ['https://www.google.com/maps', 'Google Maps'],
  'bản đồ': ['https://www.google.com/maps', 'Google Maps'],
  translate: ['https://translate.google.com/', 'Google Dịch'],
  'google dịch': ['https://translate.google.com/', 'Google Dịch'],
  notepad: ['notepad.exe', 'Notepad'],
  calculator: ['calc.exe', 'Calculator'],
  'máy tính': ['calc.exe', 'Calculator'],
  explorer: ['explorer.exe', 'File Explorer'],
  'file explorer': ['explorer.exe', 'File Explorer'],
  'this pc': ['explorer.exe', 'File Explorer'],
  vscode: ['code', 'VS Code'],
  'vs code': ['code', 'VS Code'],
  'visual studio code': ['code', 'VS Code'],
  cmd: ['cmd.exe', 'Command Prompt'],
  'command prompt': ['cmd.exe', 'Command Prompt'],
  powershell: ['powershell.exe', 'PowerShell'],
  terminal: ['wt.exe', 'Windows Terminal'],
  'task manager': ['taskmgr.exe', 'Task Manager'],
  'quản lý tác vụ': ['taskmgr.exe', 'Task Manager'],
  settings: ['ms-settings:', 'Windows Settings'],
  'cài đặt': ['ms-settings:', 'Windows Settings'],
  'ghi chú': ['notepad.exe', 'Notepad'],
  'trình quản lý tệp': ['explorer.exe', 'File Explorer'],
  'cài đặt âm thanh': ['ms-settings:sound', 'Âm thanh'],
  'cài đặt bluetooth': ['ms-settings:bluetooth', 'Bluetooth'],
  'cài đặt wifi': ['ms-settings:network-wifi', 'Wi-Fi'],
  'cài đặt màn hình': ['ms-settings:display', 'Màn hình'],
  'cài đặt mic': ['ms-settings:privacy-microphone', 'Quyền dùng mic'],
  paint: ['mspaint.exe', 'Paint'],
};

const SEARCH_URL_BUILDERS = {
  youtube: [q => `https://www.youtube.com/results?search_query=${encodeURIComponent(q)}`, 'YouTube'],
  google: [q => `https://www.google.com/search?q=${encodeURIComponent(q)}`, 'Google'],
  github: [q => `https://github.com/search?q=${encodeURIComponent(q)}`, 'GitHub'],
  facebook: [q => `https://www.facebook.com/search/top/?q=${encodeURIComponent(q)}`, 'Facebook'],
  tiktok: [q => `https://www.tiktok.com/search?q=${encodeURIComponent(q)}`, 'TikTok'],
  shopee: [q => `https://shopee.vn/search?keyword=${encodeURIComponent(q)}`, 'Shopee'],
  maps: [q => `https://www.google.com/maps/search/${encodeURIComponent(q)}`, 'Google Maps'],
  'google maps': [q => `https://www.google.com/maps/search/${encodeURIComponent(q)}`, 'Google Maps'],
};

export function makeAction(kind, { x = 0, y = 0, toX = 0, toY = 0, arg = '', num = 0, query = '' } = {}) {
  return { kind, x, y, toX, toY, arg, num, query };
}

export function isStopAutopilotCommand(rawText) {
  const t = String(rawText || '').trim();
  if (!t || /\bnhạc\b/iu.test(t)) return false;
  return /^(?:(?:alo|ê|ok|oke|rồi|thôi)\s*,?\s*)*(?:dừng(?:\s+lại)?|ngừng(?:\s+lại|\s+chơi|\s+thao\s+tác)?|thôi(?:\s+đi|\s+nha|\s+nhé|\s+khỏi|\s+nghỉ|\s+dừng|\s+đừng\s+(?:chơi|làm|bấm)\s+nữa)?|nghỉ(?:\s+đi|\s+nha|\s+tay|\s+chơi)?|đừng\s+(?:chơi|bấm|làm)\s+nữa|tắt\s+auto(?:pilot)?|tắt\s+chế\s+độ\s+liên\s+tục|đủ\s+rồi|stop(?:\s+playing|\s+now|\s+autopilot)?|pause|cancel|abort)(?:\s+(?:đi|nha|nhé|cho\s+tao|liền|ngay))?[\s.,!?]*$/iu.test(t);
}

export function detectContinuousAgentIntent(rawText) {
  const t = String(rawText || '').trim();
  if (!t || isStopAutopilotCommand(t)) return false;
  return /\b(?:chơi\s+(?:game|tiếp|liên\s+tục|đi|luôn|hết\s+trận|cho\s+tao|giúp\s+tao|tft|đấu\s+trường)|tự\s+(?:chơi|đánh|thao\s+tác|chạy|hoạt\s+động)|đánh\s+(?:tiếp|hết\s+trận|trận\s+này)|leo\s+rank|top\s*[1234]|đừng\s+afk|\bafk\b|liên\s+tục|treo\s+máy|canh\s+(?:màn\s+hình|trận|game|cho\s+tới)|theo\s+dõi\s+liên\s+tục|(?:làm|chạy|chơi|bấm|canh)\s+cho\s+(?:tới|đến)\s+khi|đừng\s+(?:dừng|nghỉ|ngừng)|autopilot|auto[\s-]*play|keep\s+(?:playing|going|running)|play\s+(?:the\s+game|continuously))\b/iu.test(t);
}

const targetKeysPattern = Object.keys(DIRECT_TARGETS)
  .sort((a, b) => b.length - a.length)
  .map(k => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+'))
  .join('|');
const reDirect = new RegExp(
  `^(?:(?:ý\\s+là\\s+)?(?:mày\\s+)?(?:mở|lên|vào|vô|bật|khởi\\s+động|chạy|open|launch)(?:\\s+lại)?(?:\\s+trang|\\s+web|\\s+ứng\\s+dụng|\\s+app|\\s+phần\\s+mềm)?\\s+)?(${targetKeysPattern})(?:\\s+lên)?$`,
  'iu'
);

function matchCommand(goal, { activeWindowClass = '', activeWindowTitle = '' } = {}) {
  if (isStopAutopilotCommand(goal)) {
    return {
      done: true,
      finishOnSuccess: true,
      stopAutopilot: true,
      continuous: false,
      reply: 'Đã dừng chế độ tự hành liên tục theo lệnh của bạn.',
      subgoals: [],
      actions: [],
    };
  }
  if (detectContinuousAgentIntent(goal)) return null;
  const cleanGoal = String(goal || '')
    .replace(/^[\s,\.\!\?\-]+|[\s,\.\!\?\-]+$/g, '')
    .replace(/^(?:alo|ê|ơi|này|ok|oke|rồi\s+ok|rồi\s+oke|rồi|hãy|làm\s+ơn|ý\s+là|mày(?:\s+ơi)?|giúp\s+tao|cho\s+tao|please)\s*,?\s*/iu, '')
    .replace(/\b(mở|lên|vào|vô|bật|open)\s*,\s*/giu, '$1 ')
    .replace(/\s+(?:cho\s+tao|giúp\s+tao|giùm\s+tao|dùm\s+tao|cho\s+mình|nha|nhé|đi|với|coi|liền|ngay|now|please)$/iu, '')
    .trim();

  if (!cleanGoal) return null;
  if (/(?:chưa|sao\s+không|đâu\s+rồi|nãy\s+giờ|là\s+gì|như\s+thế\s+nào)\s*$/iu.test(cleanGoal)) return null;

  // 1. Multi-platform search
  const mSearchFirst = cleanGoal.match(
    /^(?:mày\s+)?(?:mở|lên|vào|vô|bật|open)\s+(youtube|google\s+maps|google|github|facebook|tiktok|shopee|maps)(?:\s+rồi|\s+xong)?\s+(?:tìm(?:\s+kiếm)?|search|kiếm|tra|nghe|xem|for)\s+(.+)$/iu
  );
  const mSearchOn = !mSearchFirst && cleanGoal.match(
    /^(?:tìm(?:\s+kiếm)?|search|kiếm|tra)\s+(.+?)\s+(?:trên|ở|trong|on|in)\s+(youtube|google\s+maps|google|github|facebook|tiktok|shopee|maps)$/iu
  );

  if (mSearchFirst || mSearchOn) {
    const rawPlatform = (mSearchFirst ? mSearchFirst[1] : mSearchOn[2]).toLowerCase().replace(/\s+/g, ' ');
    let rawQuery = (mSearchFirst ? mSearchFirst[2] : mSearchOn[1]).trim();
    const builderEntry = SEARCH_URL_BUILDERS[rawPlatform];
    if (builderEntry && rawQuery.length >= 1) {
      let followUpTask = '';
      const followMatch = rawQuery.match(/^(.+?)\s+(?:rồi|sau\s+đó|xong(?:\s+rồi)?|tiếp\s+theo|then)\s+((?:bấm|click|nhấn|chọn|mở|phát|bật|xem|đọc)\s+.+)$/iu);
      if (followMatch && followMatch[1].trim().length >= 1) {
        rawQuery = followMatch[1].trim();
        followUpTask = followMatch[2].trim();
      }
      rawQuery = rawQuery.replace(/\s+(?:cho\s+tao|giúp\s+tao|nha|nhé|đi)$/iu, '').trim();
      if (rawQuery.length >= 1) {
        const targetUrl = builderEntry[0](rawQuery);
        const label = builderEntry[1];
        const topic = { platform: rawPlatform, query: rawQuery };
        if (followUpTask) {
          return {
            topic,
            done: false,
            finishOnSuccess: false,
            reply: `Đang mở ${label} tìm "${rawQuery}", sau đó sẽ tiếp tục: ${followUpTask}.`,
            subgoals: [
              { title: `Mở ${label} tìm "${rawQuery}"`, done: true },
              { title: followUpTask, done: false },
            ],
            actions: [makeAction('open', { arg: targetUrl })],
          };
        }
        return {
          topic,
          done: true,
          finishOnSuccess: true,
          reply: `Đã mở ${label} tìm "${rawQuery}".`,
          subgoals: [{ title: `Mở ${label} tìm "${rawQuery}"`, done: true }],
          actions: [makeAction('open', { arg: targetUrl })],
        };
      }
    }
  }

  if (/\s+(?:sau\s+đó|xong(?:\s+rồi)?|tiếp\s+theo|rồi|then)\s+/iu.test(cleanGoal)) {
    const mCompoundOpen = cleanGoal.match(
      /^(?:mở|lên|vào|vô|bật|open)\s+(youtube|gmail|email|mail|google\s+drive|google\s+maps|google\s+dịch|google|facebook|zalo|messenger|github|chatgpt|tiktok|discord|netflix|spotify|shopee|notepad|calculator|máy\s+tính|file\s+explorer|explorer|vs\s*code|vscode|terminal|task\s+manager|settings|cài\s+đặt)\s+(?:rồi|sau\s+đó|xong(?:\s+rồi)?|tiếp\s+theo|then)\s+(.+)$/iu
    );
    if (mCompoundOpen) {
      const k = mCompoundOpen[1].toLowerCase().replace(/\s+/g, ' ');
      const hit = DIRECT_TARGETS[k === 'vscode' ? 'vscode' : k];
      const remTask = mCompoundOpen[2].trim();
      if (hit && remTask.length >= 2) {
        return {
          topic: { platform: k, query: '' },
          done: false,
          finishOnSuccess: false,
          reply: `Đang mở ${hit[1]}, chờ giao diện tải xong sẽ thực hiện: ${remTask}.`,
          subgoals: [
            { title: `Mở ${hit[1]}`, done: true },
            { title: remTask, done: false },
          ],
          actions: [makeAction('open', { arg: hit[0] })],
        };
      }
    }
    return null;
  }

  // 2. Direct single-step Web / Desktop App open
  const mDirect = cleanGoal.match(reDirect);
  if (mDirect) {
    const key = mDirect[1].toLowerCase().replace(/\s+/g, ' ');
    const hit = DIRECT_TARGETS[key];
    if (hit) {
      return {
        done: true,
        finishOnSuccess: true,
        topic: { platform: key, query: '' },
        reply: `Đã mở ${hit[1]} lên trước màn hình cho bạn.`,
        subgoals: [{ title: `Mở ${hit[1]}`, done: true }],
        actions: [makeAction('open', { arg: hit[0] })],
      };
    }
  }

  // 3. Browser Tabs & Navigation (Electron-guarded via isBrowserWindow)
  const lower = cleanGoal.toLowerCase();
  const hasWindowInfo = Boolean(String(activeWindowClass || '').trim() || String(activeWindowTitle || '').trim());
  const browserAllowed = !hasWindowInfo || isBrowserWindow(activeWindowClass, activeWindowTitle);

  if (browserAllowed) {
    const tab = lower.match(/^(?:(?:mở|qua|sang|chuyển(?:\s+sang)?)\s+)?tab\s+(?:(?:thứ|số)\s+)?([1-8]|một|hai|ba|bốn|năm|sáu|bảy|tám|đầu tiên|cuối(?: cùng)?)$/u);
    if (tab) {
      const index = tab[1].startsWith('cuối') ? 9 : tab[1] === 'đầu tiên' ? 1 :
        Number(tab[1]) || ['một', 'hai', 'ba', 'bốn', 'năm', 'sáu', 'bảy', 'tám'].indexOf(tab[1]) + 1;
      return shortcut('ctrl+' + index, 'Đã chuyển sang tab ' + (index === 9 ? 'cuối' : index) + '.');
    }
    if (/^(?:mở |vào )?(?:lịch sử duyệt web|lịch sử trình duyệt|lịch sử web)$/u.test(lower)) return shortcut('ctrl+h', 'Đã mở lịch sử duyệt web.');
    if (/^(?:mở |xem )?(?:danh sách tải xuống|trang tải xuống|các tệp tải xuống)$/u.test(lower)) return shortcut('ctrl+j', 'Đã mở danh sách tải xuống.');
    if (/^(?:chọn |vào |mở )?thanh địa chỉ$/u.test(lower)) return shortcut('ctrl+l', 'Đã chọn thanh địa chỉ.');
    if (/^(?:sao chép|copy) (?:đường dẫn|địa chỉ|link|đường link|liên kết)(?: (?:trang này|hiện tại))?$/u.test(lower)) return shortcut(['ctrl+l', 'ctrl+c', 'esc'], 'Đã sao chép địa chỉ trang.');
    if (/^(?:tìm kiếm|tìm|mở ô tìm kiếm) (?:trên|trong) trang(?: này)?$/u.test(lower)) return shortcut('ctrl+f', 'Đã mở ô tìm kiếm trên trang.');
    if (/^(?:mở )?(?:cửa sổ ẩn danh|tab ẩn danh)$/u.test(lower)) {
      const firefox = /firefox/iu.test(activeWindowTitle) || /mozilla/iu.test(activeWindowClass);
      return shortcut(firefox ? 'ctrl+shift+p' : 'ctrl+shift+n', 'Đã mở cửa sổ riêng tư.');
    }
    if (/^(?:mở\s+tab\s+mới|tab\s+mới|new\s+tab)$/iu.test(lower)) {
      return { done: true, finishOnSuccess: true, reply: 'Đã mở tab mới.', subgoals: [], actions: [makeAction('key', { arg: 'ctrl+t' })] };
    }
    if (/^(?:đóng\s+tab(?:\s+này|\s+hiện\s+tại)?|tắt\s+tab(?:\s+này|\s+hiện\s+tại)?|close\s+tab)$/iu.test(lower)) {
      return { done: true, finishOnSuccess: true, reply: 'Đã đóng tab hiện tại.', subgoals: [], actions: [makeAction('key', { arg: 'ctrl+w' })] };
    }
    if (/^(?:mở\s+lại\s+tab(?:\s+vừa\s+đóng|\s+cũ)?|khôi\s+phục\s+tab|reopen\s+tab)$/iu.test(lower)) {
      return { done: true, finishOnSuccess: true, reply: 'Đã khôi phục tab vừa đóng.', subgoals: [], actions: [makeAction('key', { arg: 'ctrl+shift+t' })] };
    }
    if (/^(?:chuyển\s+(?:sang\s+)?tab\s+(?:tiếp(?:\s+theo)?|kế(?:\s+tiếp)?|sau)|tab\s+(?:tiếp(?:\s+theo)?|kế(?:\s+tiếp)?)|next\s+tab)$/iu.test(lower)) {
      return { done: true, finishOnSuccess: true, reply: 'Đã chuyển sang tab kế tiếp.', subgoals: [], actions: [makeAction('key', { arg: 'ctrl+tab' })] };
    }
    if (/^(?:chuyển\s+(?:về\s+|lại\s+)?tab\s+trước(?:\s+đó)?|tab\s+trước(?:\s+đó)?|previous\s+tab|prev\s+tab)$/iu.test(lower)) {
      return { done: true, finishOnSuccess: true, reply: 'Đã quay về tab trước.', subgoals: [], actions: [makeAction('key', { arg: 'ctrl+shift+tab' })] };
    }
    if (/^(?:tải\s+lại(?:\s+trang)?|làm\s+mới(?:\s+trang)?|refresh(?:\s+page)?|reload(?:\s+page)?|nhấn\s+f5|bấm\s+f5)$/iu.test(lower)) {
      return { done: true, finishOnSuccess: true, reply: 'Đã tải lại trang.', subgoals: [], actions: [makeAction('key', { arg: 'ctrl+r' })] };
    }
    if (/^(?:quay\s+lại\s+trang\s+trước|lùi\s+trang|go\s+back|navigate\s+back)$/iu.test(lower)) {
      return { done: true, finishOnSuccess: true, reply: 'Đã quay lại trang trước.', subgoals: [], actions: [makeAction('key', { arg: 'alt+left' })] };
    }
    if (/^(?:tiến\s+tới\s+trang\s+sau|trang\s+tiếp|go\s+forward)$/iu.test(lower)) {
      return { done: true, finishOnSuccess: true, reply: 'Đã tiến tới trang sau.', subgoals: [], actions: [makeAction('key', { arg: 'alt+right' })] };
    }
  }

  if (/^(?:bật\s+toàn\s+màn\s+hình|toàn\s+màn\s+hình|thoát\s+toàn\s+màn\s+hình|fullscreen|full\s+screen)$/iu.test(lower)) {
    return { done: true, finishOnSuccess: true, reply: 'Đã chuyển chế độ toàn màn hình.', subgoals: [], actions: [makeAction('key', { arg: 'f11' })] };
  }

  // Scrolling
  if (/^(?:cuộn\s+xuống|kéo\s+xuống|lăn\s+xuống|scroll\s+down)(?:\s+(?:dưới|nữa|tiếp))?$/iu.test(lower)) {
    return { done: true, finishOnSuccess: true, reply: 'Đã cuộn xuống.', subgoals: [], actions: [makeAction('scroll', { x: 500, y: 500, num: -7 })] };
  }
  if (/^(?:cuộn\s+xuống\s+(?:nhiều|sâu|mạnh)|kéo\s+xuống\s+(?:nhiều|sâu|mạnh))$/iu.test(lower)) {
    return { done: true, finishOnSuccess: true, reply: 'Đã cuộn xuống sâu.', subgoals: [], actions: [makeAction('scroll', { x: 500, y: 500, num: -15 })] };
  }
  if (/^(?:cuộn\s+lên|kéo\s+lên|lăn\s+lên|scroll\s+up)(?:\s+(?:trên|nữa|tiếp))?$/iu.test(lower)) {
    return { done: true, finishOnSuccess: true, reply: 'Đã cuộn lên.', subgoals: [], actions: [makeAction('scroll', { x: 500, y: 500, num: 7 })] };
  }
  if (/^(?:cuộn\s+lên\s+(?:nhiều|mạnh)|kéo\s+lên\s+(?:nhiều|mạnh))$/iu.test(lower)) {
    return { done: true, finishOnSuccess: true, reply: 'Đã cuộn lên nhiều.', subgoals: [], actions: [makeAction('scroll', { x: 500, y: 500, num: 15 })] };
  }
  if (/^(?:lên\s+đầu\s+trang|cuộn\s+lên\s+đầu(?:\s+trang)?|về\s+đầu\s+trang|scroll\s+to\s+top)$/iu.test(lower)) {
    return { done: true, finishOnSuccess: true, reply: 'Đã lên đầu trang.', subgoals: [], actions: [makeAction('key', { arg: 'home' })] };
  }
  if (/^(?:xuống\s+cuối\s+trang|cuộn\s+xuống\s+cuối(?:\s+trang)?|về\s+cuối\s+trang|scroll\s+to\s+bottom)$/iu.test(lower)) {
    return { done: true, finishOnSuccess: true, reply: 'Đã xuống cuối trang.', subgoals: [], actions: [makeAction('key', { arg: 'end' })] };
  }

  if (/^(?:cuộn|kéo|lăn) (xuống|lên) (?:một (?:chút|tí|ít)|nhẹ|chút)$/u.test(lower)) {
    const num = lower.includes('xuống') ? -3 : 3;
    return { done: true, finishOnSuccess: true, reply: 'Đã cuộn nhẹ.', subgoals: [], actions: [makeAction('scroll', { x: 500, y: 500, num })] };
  }

  // Window & Desktop management
  if (/^(?:mở |xem )?(?:lịch sử clipboard|lịch sử sao chép|bộ nhớ tạm)$/u.test(lower)) return shortcut('win+v', 'Đã mở lịch sử sao chép.');
  if (/^(?:mở |xem )?(?:trình chuyển cửa sổ|tất cả cửa sổ|task view)$/u.test(lower)) return shortcut('win+tab', 'Đã mở Task View.');
  if (/^(?:ghim|chia|đưa|dồn) cửa sổ (?:sang |bên )?(trái|phải)$/u.test(lower)) return shortcut(lower.endsWith('trái') ? 'win+left' : 'win+right', 'Đã sắp xếp cửa sổ.');
  if (/^(?:bấm |nhấn )?(?:escape|esc|phím thoát)$/u.test(lower)) return shortcut('esc', 'Đã nhấn Escape.');
  if (/^(?:làm lại thao tác|làm lại bước vừa hoàn tác|redo)$/u.test(lower)) return shortcut('ctrl+y', 'Đã làm lại thao tác.');
  if (/^(?:thu\s+nhỏ\s+cửa\s+sổ|ẩn\s+cửa\s+sổ\s+này|minimize(?:\s+window)?)$/iu.test(lower)) {
    return { done: true, finishOnSuccess: true, reply: 'Đã thu nhỏ cửa sổ.', subgoals: [], actions: [makeAction('key', { arg: 'win+down' })] };
  }
  if (/^(?:phóng\s+to\s+cửa\s+sổ|cực\s+đại\s+cửa\s+sổ|maximize(?:\s+window)?)$/iu.test(lower)) {
    return { done: true, finishOnSuccess: true, reply: 'Đã phóng to cửa sổ.', subgoals: [], actions: [makeAction('key', { arg: 'win+up' })] };
  }
  if (/^(?:ra\s+màn\s+hình\s+chính|về\s+màn\s+hình\s+chính|ẩn\s+hết\s+cửa\s+sổ|hiện\s+desktop|show\s+desktop)$/iu.test(lower)) {
    return { done: true, finishOnSuccess: true, reply: 'Đã hiển thị màn hình Desktop.', subgoals: [], actions: [makeAction('key', { arg: 'win+d' })] };
  }
  if (/^(?:chuyển\s+cửa\s+sổ|đổi\s+cửa\s+sổ|switch\s+window)$/iu.test(lower)) {
    return { done: true, finishOnSuccess: true, reply: 'Đã chuyển cửa sổ.', subgoals: [], actions: [makeAction('key', { arg: 'alt+tab' })] };
  }
  if (/^(?:chụp\s+màn\s+hình|chụp\s+ảnh\s+màn\s+hình|take\s+screenshot|screenshot)$/iu.test(lower)) {
    return { done: true, finishOnSuccess: true, reply: 'Đã mở công cụ chụp màn hình Windows.', subgoals: [], actions: [makeAction('key', { arg: 'win+shift+s' })] };
  }

  // Media & Volume
  if (/^(?:tăng\s+âm\s+lượng|to\s+tiếng\s+lên|tăng\s+tiếng|volume\s+up)$/iu.test(lower)) {
    return {
      done: true,
      finishOnSuccess: true,
      reply: 'Đã tăng âm lượng.',
      subgoals: [],
      actions: [makeAction('key', { arg: 'volume_up' }), makeAction('key', { arg: 'volume_up' }), makeAction('key', { arg: 'volume_up' })],
    };
  }
  if (/^(?:giảm\s+âm\s+lượng|nhỏ\s+tiếng\s+xuống|giảm\s+tiếng|volume\s+down)$/iu.test(lower)) {
    return {
      done: true,
      finishOnSuccess: true,
      reply: 'Đã giảm âm lượng.',
      subgoals: [],
      actions: [makeAction('key', { arg: 'volume_down' }), makeAction('key', { arg: 'volume_down' }), makeAction('key', { arg: 'volume_down' })],
    };
  }
  if (/^(?:tắt\s+tiếng|bật\s+tiếng|tắt\s+âm|mute|unmute)$/iu.test(lower)) {
    return { done: true, finishOnSuccess: true, reply: 'Đã chuyển trạng thái tắt/bật tiếng.', subgoals: [], actions: [makeAction('key', { arg: 'volume_mute' })] };
  }
  if (/^(?:tạm\s+dừng\s+nhạc|ngừng\s+nhạc|tiếp\s+tục\s+phát(?:\s+nhạc)?|dừng\s+nhạc|(?:phát|bật)\s+nhạc|play\s+pause)$/iu.test(lower)) {
    return { done: true, finishOnSuccess: true, reply: 'Đã bấm Play/Pause đa phương tiện.', subgoals: [], actions: [makeAction('key', { arg: 'media_play_pause' })] };
  }
  if (/^(?:bài\s+tiếp\s+theo|qua\s+bài(?:\s+mới)?|next\s+track|next\s+song)$/iu.test(lower)) {
    return { done: true, finishOnSuccess: true, reply: 'Đã chuyển sang bài tiếp theo.', subgoals: [], actions: [makeAction('key', { arg: 'media_next' })] };
  }
  if (/^(?:bài\s+trước(?:\s+đó)?|lùi\s+bài|previous\s+track|previous\s+song)$/iu.test(lower)) {
    return { done: true, finishOnSuccess: true, reply: 'Đã quay lại bài trước.', subgoals: [], actions: [makeAction('key', { arg: 'media_prev' })] };
  }

  // Clipboard & Quick Keys
  if (/^(?:sao\s+chép|copy(?:\s+nó)?)$/iu.test(lower)) {
    return { done: true, finishOnSuccess: true, reply: 'Đã sao chép (Ctrl+C).', subgoals: [], actions: [makeAction('key', { arg: 'ctrl+c' })] };
  }
  if (/^(?:dán(?:\s+ra|\s+vào)?|paste)$/iu.test(lower)) {
    return { done: true, finishOnSuccess: true, reply: 'Đã dán (Ctrl+V).', subgoals: [], actions: [makeAction('key', { arg: 'ctrl+v' })] };
  }
  if (/^(?:hoàn\s+tác|quay\s+lại\s+bước\s+trước|undo)$/iu.test(lower)) {
    return { done: true, finishOnSuccess: true, reply: 'Đã hoàn tác (Ctrl+Z).', subgoals: [], actions: [makeAction('key', { arg: 'ctrl+z' })] };
  }
  if (/^(?:chọn\s+tất\s+cả|bôi\s+đen\s+tất\s+cả|select\s+all)$/iu.test(lower)) {
    return { done: true, finishOnSuccess: true, reply: 'Đã chọn tất cả (Ctrl+A).', subgoals: [], actions: [makeAction('key', { arg: 'ctrl+a' })] };
  }
  if (/^(?:lưu\s+lại|lưu\s+file|save)$/iu.test(lower)) {
    return { done: true, finishOnSuccess: true, reply: 'Đã lưu (Ctrl+S).', subgoals: [], actions: [makeAction('key', { arg: 'ctrl+s' })] };
  }
  if (/^(?:nhấn\s+enter|bấm\s+enter|gửi\s+đi)$/iu.test(lower)) {
    return { done: true, finishOnSuccess: true, reply: 'Đã nhấn Enter.', subgoals: [], actions: [makeAction('key', { arg: 'enter' })] };
  }

  return null;
}

// Dictionary entries are literal phrases. They can name an app or adjust search
// terms, but cannot create a keyboard macro, a new executable or a shell command.
const aliases = {
  YouTube: ['du túp', 'diu túp', 'iu túp', 'y túp', 'dư túp', 'du tuýp', 'du tup', 'diu tup', 'yu túp', 'you tube', 'youtube'],
  Gmail: ['cửa mấy', 'cờ mêu', 'gờ mêu', 'gi mêu', 'gờ mail', 'gi mail', 'g mail', 'g-mail', 'game taylor', 'game cho taylor', 'game mail', 'gờ meo'],
  Facebook: ['phây búc', 'fây búc', 'phây bút', 'face book', 'phây bốc'],
  GitHub: ['gít hấp', 'gít húp', 'git hấp', 'git hub', 'ghít hắp', 'gít hắp', 'gít hớp'],
  Shopee: ['sốp pi', 'shóp pi', 'xốp pi', 'sóp pi'],
  Google: ['gu gồ', 'gu gờ', 'gút gồ', 'gu gơ', 'gu gô'],
  'Google Maps': ['gu gồ máp', 'gu gồ mép', 'google map', 'google máp'],
  'Google Drive': ['gu gồ đờ rai', 'gu gồ drive', 'google đờ rai'],
  ChatGPT: ['chat gpt', 'chát gpt', 'chát gi pi ti', 'chat gi pi ti', 'chát gờ pê tê', 'chat g p t'],
  'VS Code': ['vi ét cốt', 'vi ét code', 'vi ét cốt đờ', 'vi es code', 'vê ét cốt', 'vs cốt'],
  TikTok: ['tích tóc', 'tích tốc', 'tíc tóc', 'tik tok'],
  Zalo: ['za lô', 'gia lô', 'da lô', 'za lo'],
  Discord: ['đít cọt', 'đít co', 'đít cốt', 'dis cord'],
  Spotify: ['sờ pót ti phai', 'sờ pót ti fai', 'spotify'],
  Notepad: ['nốt pát', 'nốt pét', 'note pad'],
  'cài đặt wifi': ['cài đặt wi-fi', 'cài đặt wi fi', 'cài đặt quai phai'],
  'cài đặt mic': ['cài đặt micro', 'cài đặt mi cờ rô', 'cài đặt microphone'],
  'cài đặt bluetooth': ['cài đặt blue tooth', 'cài đặt blu tút'],
};
const keyOf = s => s.normalize('NFC').trim().toLowerCase().replace(/\s+/gu, ' ');
const defaults = new Map();
for (const [target, names] of Object.entries(aliases)) {
  for (const name of names) {
    defaults.set(name, target);
    defaults.set(name.replaceAll(' ', ''), target);
  }
}

const negated = /^(?:(?:ê|ơi|này|rồi|ok|oke|hãy|mày|làm ơn|thôi)[ ,]+)*(?:đừng|chớ|khỏi|không|chưa|dừng|ngừng|hủy|huỷ|đâu có|đâu cần|đừng có|khong|dung|huy|cancel|stop|do not|don['’]t)(?:[ ,.!?]|$)/iu;
const cleanEnd = /(?:\s+(?:cho (?:tao|tôi|mình|tớ|tui)|giúp (?:tao|tôi|mình|tớ|tui)|giùm tao|dùm tao|nha|nhé|đi|với|coi|liền|ngay|now|please))+[.!?,]*$/iu;
const appPrefix = /^((?:(?:mở|lên|vào|vô|bật|khởi động|chạy|open|launch)(?: lại)? )?)(.+)$/iu;
const splitTail = /\s+(?=(?:(?:rồi|sau đó|xong|tiếp theo|then)\s+|(?:tìm(?: kiếm)?|search|kiếm|tra|nghe|xem|for)\s+))/iu;

function lookupTarget(value, entries) {
  const key = keyOf(value);
  const target = entries.get(key) || defaults.get(key) || value;
  return Object.hasOwn(DIRECT_TARGETS, keyOf(target)) ? target : value;
}

export function compileDictionary(entries = []) {
  if (!Array.isArray(entries) || entries.length > 128) throw new Error('Từ điển hỗ trợ tối đa 128 dòng.');
  const map = new Map();
  const rows = [];
  for (const row of entries) {
    const from = typeof row?.from === 'string' ? row.from.trim().normalize('NFC') : '';
    const to = typeof row?.to === 'string' ? row.to.trim().normalize('NFC') : '';
    if (![from, to].every(v => v.length > 0 && v.length <= 80 && /^[\p{L}\p{M}\p{N} .+#_’'&-]+$/u.test(v) && /[\p{L}\p{N}]/u.test(v))) {
      throw new Error('Dòng ' + (rows.length + 1) + ' cần hai cụm từ hợp lệ, mỗi cụm tối đa 80 ký tự.');
    }
    const key = keyOf(from);
    if (map.has(key)) throw new Error('Trùng cách đọc ở dòng ' + (rows.length + 1) + '.');
    if (negated.test(key) || isStopAutopilotCommand(key)) throw new Error('Không dùng lệnh dừng hoặc phủ định làm tên gọi.');
    map.set(key, to);
    rows.push({ from, to });
  }
  // A spelling for the search verb belongs only at the start of the
  // command. In particular, "tim = tìm" must preserve "trái tim".
  const words = [...map.keys()].filter(k => keyOf(map.get(k)) !== 'tìm').sort((a, b) => b.length - a.length).map(s => s.replace(/[.*+?^$()|[\]{}\\]/g, '\\$&'));
  const pattern = words.length ? new RegExp('(?<![\\p{L}\\p{M}\\p{N}_])(?:' + words.join('|') + ')(?![\\p{L}\\p{M}\\p{N}_])', 'giu') : null;
  return { rows, map, correctQuery: q => pattern ? q.replace(pattern, word => map.get(keyOf(word)) ?? word) : q };
}

const emptyDictionary = compileDictionary();

function normalizeNames(input, dictionary) {
  let text = input.normalize('NFC').replace(/\s+/gu, ' ').trim()
    .replace(/^(?:hello|hi|hey)\s*,\s*/iu, '')
    .replace(/^(?:alo|ê|ơi|này|ok|oke|rồi ok|rồi oke|rồi|hãy|làm ơn|ý là|mày(?: ơi)?|giúp tao|cho tao|please)(?:[, ]+)(?=\S)/iu, '')
    .replace(/^(mở|vào|lên|vô|bật)\s*,\s*/iu, '$1 ')
    .replace(/^(mở|vào|bật|tìm) (?:giúp|giùm|dùm|cho) (?:tôi|mình|tao|tui|tớ) /iu, '$1 ')
    .replace(/^((?:mở|lên|vào|vô|bật|open) [^,]+),\s*(?=(?:rồi|xong|sau đó|tìm|kiếm|tra) )/iu, '$1 ')
    .replace(/^(?:mọi người mang|mở người mang)(?= (?:cho tao|cháu tao|giúp tao|nha|nhé|đi))/iu, 'mở Gmail')
    .replace(/ (?:theo bao|cháu tao) (nha|nhé|đi)[.!?]*$/iu, ' cho tao $1')
    .replace(/[,.!?]+$/u, '').replace(cleanEnd, '').trim();
  if (!text || negated.test(text) || isStopAutopilotCommand(text)) return input;

  // Only an explicit personal spelling can introduce a search verb.
  // Other dictionary values stay in the app name or query position.
  const space = text.indexOf(' ');
  if (space > 0 && keyOf(dictionary.map.get(keyOf(text.slice(0, space))) || '') === 'tìm') {
    text = 'tìm' + text.slice(space);
  }
  const search = text.match(/^((?:tìm(?: kiếm)?|search|kiếm|tra) )(.+)( (?:trên|ở|trong|on|in) )(.+)$/iu);
  if (search) {
    const platform = lookupTarget(search[4], dictionary.map);
    if (Object.hasOwn(SEARCH_URL_BUILDERS, keyOf(platform))) {
      return search[1] + dictionary.correctQuery(search[2].replace(/,$/u, '')) + search[3] + platform;
    }
  }
  const switchTo = text.match(/^((?:đổi sang|chuyển sang|tìm lại trên|thử trên|còn trên|trên) )(.+)$/iu);
  if (switchTo) {
    const name = switchTo[2].replace(/ thì sao$/iu, '');
    return switchTo[1] + lookupTarget(name, dictionary.map) + switchTo[2].slice(name.length);
  }
  const simple = text.match(/^((?:tìm(?: kiếm| tiếp)?|kiếm|tra|search) )(.+)$/iu);
  if (simple) return simple[1] + dictionary.correctQuery(simple[2]);
  const [, prefix, rest] = text.match(appPrefix) || [];
  if (!rest) return input;
  const index = rest.search(splitTail);
  const name = index < 0 ? rest.replace(/ lên$/iu, '') : rest.slice(0, index);
  const tail = rest.slice(name.length);
  // Prefer a literal alias such as "trang nhà" before dropping an optional noun.
  let target = lookupTarget(name, dictionary.map);
  if (prefix && !Object.hasOwn(DIRECT_TARGETS, keyOf(target))) {
    const shortName = name.replace(/^(?:trang|web|ứng dụng|app|phần mềm) /iu, '');
    if (shortName !== name) target = lookupTarget(shortName, dictionary.map);
  }
  if (!Object.hasOwn(DIRECT_TARGETS, keyOf(target))) return input;
  const normalizedTail = tail.replace(/^( (?:rồi |xong )?(?:tìm(?: kiếm)?|search|kiếm|tra|nghe|xem|for) )(.+)$/iu,
    (_, verb, query) => verb + dictionary.correctQuery(query));
  return prefix + target + normalizedTail;
}

export function filterTranscript(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return '';
  const lower = text.toLowerCase();
  if (
    lower.includes('ra lệnh điều khiển máy tính windows bằng tiếng việt') ||
    lower.includes('các cửa sổ và tiêu đề đang hiển thị trên màn hình') ||
    /^(?:hãy\s+subscribe|đăng\s+ký\s+kênh|cảm\s+ơn\s+các\s+bạn\s+đã\s+(?:xem|theo\s+dõi)|hẹn\s+gặp\s+lại\s+các\s+bạn|ghiền\s+mì\s+gõ|subtitles\s+by|amara\.org)/iu.test(text)
  ) {
    return '';
  }
  return text;
}

export function normalizeTranscriptText(rawText, lang = 'vi') {
  const text = filterTranscript(rawText);
  return lang.toLowerCase().startsWith('vi') ? normalizeNames(text, emptyDictionary) : text;
}

export const TOPIC_TTL_MS = 2 * 60_000;
function resolveFollowUp(text, topic, now) {
  if (!topic || now < topic.at || now - topic.at >= TOPIC_TTL_MS || !Object.hasOwn(DIRECT_TARGETS, topic.platform)) return null;
  const { platform, query } = topic;
  const cleaned = text.replace(/[.,!?]+$/u, '').replace(cleanEnd, '').trim();
  const search = (site, q) => 'tìm ' + q + ' trên ' + site;
  if (/^(?:mở lại(?: nó| cái đó| trang đó| trang vừa rồi)?|mở nó|mở cái đó|tìm lại(?: cái đó| cái vừa rồi)?)$/iu.test(cleaned)) {
    if (!query && /^tìm/iu.test(cleaned)) return null;
    return query ? search(platform, query) : 'mở ' + platform;
  }
  const change = cleaned.match(/^(?:đổi sang|chuyển sang|tìm lại trên|thử trên|còn trên|trên|tìm (?:cái đó|nó|từ đó|cái vừa rồi) trên) (.+?)(?: thì sao)?$/iu);
  if (change && query && Object.hasOwn(SEARCH_URL_BUILDERS, keyOf(change[1]))) return search(change[1], query);
  const next = cleaned.match(/^(?:tìm(?: tiếp| kiếm)?|kiếm|tra|search) (.+)$/iu);
  if (next && Object.hasOwn(SEARCH_URL_BUILDERS, platform) &&
      !/(?:^| )(?:trên|trong|ở|on|in|rồi|sau đó|xong|tiếp theo|then)(?: |$)/iu.test(next[1]) &&
      !/^(?:nó|cái đó|lại|tiếp|trên trang|trong trang)$/iu.test(next[1])) {
    return search(platform, next[1]);
  }
  return null;
}

// Match the original utterance only. A dictionary alias or search query
// must never change the display.
function displayCommand(original) {
  if (!/màn\s+hình/iu.test(original)) return null;
  const phrase = keyOf(original)
    .replace(/[,]+ */gu, ' ').replace(/\s+/gu, ' ')
    .replace(/^(?:(?:ê|alo|này|ok|oke|mày|hãy|làm ơn|giúp tôi|giúp mình|giúp tao|skydive(?: ơi)?) )+/u, '')
    .replace(/[.,!?？ ]+$/u, '').replace(cleanEnd, '')
    .replace(/ (?:cho|giúp|giùm|dùm) (?:mình|tao|tôi|tớ|tui|t)$/u, '')
    .replace(/^(xoay|quay|lật|đảo|đưa|đặt|chỉnh) (?:cho|giúp|giùm|dùm) (?:mình|tao|tôi|tớ|t) /u, '$1 ');
  const command = phrase.match(/^(xoay|quay|lật|đảo|đặt lại|đặt|đưa|trả|chỉnh|khôi phục)( ngược| lại)? (?:hướng )?màn hình(?: (chính|phụ))?(?: (.+))?$/u);
  if (!command) {
    // Questions and requests for instructions should not reach the desktop planner.
    if (/^(?:có |làm sao |làm thế nào |cách |hướng dẫn |muốn |thử |chỉ |tôi |mình |tao |bạn |đừng |không )/u.test(phrase) &&
        /(?:xoay|quay|lật|đảo|khôi phục)(?: ngược| lại)? (?:hướng )?màn hình/u.test(phrase)) return displayHelp();
    return null;
  }

  const [, verb, modifier, monitor, tail = ''] = command;
  const angle = tail.replace(/^(?:về lại|về|lại|trở về|trở lại|sang|thành|góc|một góc) /u, '');
  const inverted = modifier === ' ngược';
  const flip = /^(?:ngược |ngược lại )?(?:180|một trăm tám mươi|một trăm tám chục)(?: ?(?:độ|°))?$/u.test(angle);
  const reset = /^(?:0 ?(?:độ|°)?|không độ|bình thường|như cũ|mặc định|hướng ban đầu|ban đầu|hướng bình thường|hướng mặc định)$/u.test(angle);
  const restore = verb === 'khôi phục' || verb === 'đặt lại';
  const reverse = (inverted && !tail) || /^(?:ngược|ngược lại)$/u.test(tail);
  // "Quay màn hình" alone refers to video recording.
  if (verb === 'quay' && !inverted && !reverse && !flip && !reset && !/(?:độ|°|180)/u.test(tail)) return null;
  if (/[?？]/u.test(original)) return displayHelp();
  let degrees;
  if (!restore && (flip || reverse)) degrees = 180;
  else if (!inverted && (reset || (restore && !tail))) degrees = 0;
  else if (/^(?:xoay|quay|lật|đảo)$/u.test(verb) || restore || /(?:độ|°|180)/u.test(tail)) return displayHelp();
  else return null;

  const arg = monitor === 'phụ' ? 'secondary' : 'primary';
  return {
    done: true, finishOnSuccess: true, subgoals: [], requiresReceipt: true,
    reply: 'Đặt màn hình ' + (monitor || 'chính') + ' ở ' + degrees + '°.',
    actions: [makeAction('rotate_display', { arg, num: degrees })],
  };
}

function displayHelp() {
  return {
    done: true, finishOnSuccess: true, subgoals: [], actions: [],
    reply: 'Chưa đổi hướng. Nói “xoay màn hình 180 độ” hoặc “đưa màn hình về bình thường”.',
  };
}

export function analyzeVoiceCommand(input, { dictionary = emptyDictionary, topic = null, now = Date.now(), ...win } = {}) {
  const original = String(input ?? '').trim().normalize('NFC');
  const started = performance.now();
  let text = original;
  let usedContext = false;
  let plan = null;
  if (isStopAutopilotCommand(original)) {
    plan = matchCommand(original, win);
  } else if (original && original.length <= 2048 && !detectContinuousAgentIntent(original)) {
    if (negated.test(original) && !/^(?:dừng nhạc|ngừng nhạc)$/iu.test(original.replace(/[.!?]+$/u, ''))) {
      plan = { done: true, finishOnSuccess: true, reply: 'Đã bỏ qua lệnh phủ định.', subgoals: [], actions: [] };
    } else {
      text = normalizeNames(original, dictionary);
      if (/^tìm (?:lại|cái đó|nó|từ đó|cái vừa rồi) trên /iu.test(text)) {
        const expanded = resolveFollowUp(text, topic, now);
        if (expanded) {
          text = expanded;
          usedContext = true;
        } else return { original, text, plan: null, usedContext, routeMs: 0 };
      }
      plan = displayCommand(original) ?? matchCommand(text, win);
      if (!plan) {
        const expanded = resolveFollowUp(text, topic, now);
        if (expanded) {
          plan = matchCommand(expanded, win);
          if (plan) {
            text = expanded;
            usedContext = true;
          }
        }
      }
    }
  }
  const routeMs = Math.round((performance.now() - started) * 100) / 100;
  return { original, text, plan, usedContext, routeMs };
}

export function tryInstantFastPath(goal, options) {
  return analyzeVoiceCommand(goal, options).plan;
}
