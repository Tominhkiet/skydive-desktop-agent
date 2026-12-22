using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Automation;
using System.Windows.Forms;
using Microsoft.Win32;

// ============================================================================
// 1. SkydiveExecutionState - Monotonic Execution Epoch & Interrupt Authority
// ============================================================================
public static class SkydiveExecutionState {
  private static long _epoch = 1;
  private static int _isRunning = 0;
  private static string _lastInterruptReason = "";
  private static readonly object _reasonLock = new object();
  private static Action<Action> _uiDispatcher = null;

  public static event Action<long, string> OnInterrupted;

  public static void SetUiDispatcher(Action<Action> dispatcher) {
    _uiDispatcher = dispatcher;
  }

  public static void DispatchToUi(Action action) {
    if (action == null) return;
    Action<Action> disp = _uiDispatcher;
    if (disp != null) {
      try {
        disp(action);
        return;
      } catch {
      }
    }
    try {
      action();
    } catch {
    }
  }

  public static long CurrentEpoch {
    get { return Interlocked.Read(ref _epoch); }
  }

  public static bool IsRunning {
    get { return Interlocked.CompareExchange(ref _isRunning, 0, 0) != 0; }
  }

  public static string LastInterruptReason {
    get {
      lock (_reasonLock) {
        return _lastInterruptReason;
      }
    }
  }

  public static void SetRunning(bool running) {
    Interlocked.Exchange(ref _isRunning, running ? 1 : 0);
  }

  public static long BumpEpoch(string reason) {
    string cleanReason = reason ?? "";
    lock (_reasonLock) {
      _lastInterruptReason = cleanReason;
    }
    Interlocked.Exchange(ref _isRunning, 0);
    long nextEpoch = Interlocked.Increment(ref _epoch);

    Action<long, string> handler = OnInterrupted;
    if (handler != null) {
      Delegate[] list = handler.GetInvocationList();
      for (int i = 0; i < list.Length; i++) {
        Action<long, string> sub = list[i] as Action<long, string>;
        if (sub != null) {
          Action<long, string> capSub = sub;
          long capEpoch = nextEpoch;
          string capReason = cleanReason;
          DispatchToUi(delegate() {
            capSub(capEpoch, capReason);
          });
        }
      }
    }
    return nextEpoch;
  }
}

// ============================================================================
// 2. PhysicalPixelsScope - RAII Per-Monitor-V2 Thread DPI Context
// ============================================================================
public sealed class PhysicalPixelsScope : IDisposable {
  private static readonly IntPtr DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = new IntPtr(-4);
  private static readonly IntPtr DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE = new IntPtr(-3);
  private static int _apiUnavailable = 0;

  [DllImport("user32.dll", SetLastError = true)]
  private static extern IntPtr SetThreadDpiAwarenessContext(IntPtr dpiContext);

  private IntPtr _previousContext = IntPtr.Zero;
  private bool _disposed = false;

  public bool IsActive {
    get { return _previousContext != IntPtr.Zero && !_disposed; }
  }

  public PhysicalPixelsScope() {
    if (Interlocked.CompareExchange(ref _apiUnavailable, 0, 0) != 0) return;
    try {
      IntPtr prev = SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
      if (prev == IntPtr.Zero) {
        prev = SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE);
      }
      _previousContext = prev;
    } catch (EntryPointNotFoundException) {
      Interlocked.Exchange(ref _apiUnavailable, 1);
      _previousContext = IntPtr.Zero;
    } catch (DllNotFoundException) {
      Interlocked.Exchange(ref _apiUnavailable, 1);
      _previousContext = IntPtr.Zero;
    } catch {
      _previousContext = IntPtr.Zero;
    }
  }

  public void Dispose() {
    if (_disposed) return;
    _disposed = true;
    IntPtr prev = _previousContext;
    _previousContext = IntPtr.Zero;
    if (prev != IntPtr.Zero) {
      try {
        SetThreadDpiAwarenessContext(prev);
      } catch {
      }
    }
  }
}

// ============================================================================
// 3. Shared Data Contracts (Global Namespace for PowerShell & C# Binding)
// ============================================================================
public sealed class SkydiveUiMark {
  public int Id;
  public string Name;
  public string ControlType;
  public int X;
  public int Y;
  public int W;
  public int H;
  public int NormX;
  public int NormY;
  public bool IsEditable;

  public SkydiveUiMark() {
    Name = "";
    ControlType = "";
  }
}

public sealed class SkydiveFocusDiag {
  public IntPtr Hwnd;
  public string ProcessName;
  public string WindowClass;
  public string Title;
  public bool IsEditable;
  public int MonitorX;
  public int MonitorY;
  public int MonitorW;
  public int MonitorH;

  public SkydiveFocusDiag() {
    Hwnd = IntPtr.Zero;
    ProcessName = "";
    WindowClass = "";
    Title = "";
  }
}

public sealed class SkydiveFrameSig {
  public int Width;
  public int Height;
  public ulong Hash64;
  public byte[] Luma256x160;
  public long TimestampTicks;

  public SkydiveFrameSig() {
    Luma256x160 = new byte[256 * 160];
  }
}

public sealed class SkydiveRoiCompareResult {
  public string Status;
  public int ChangedPixels;
  public int DirtyX;
  public int DirtyY;
  public int DirtyW;
  public int DirtyH;
  public double FullFrameMad;

  public SkydiveRoiCompareResult() {
    Status = "inconclusive";
  }
}

public sealed class SkydiveScreenFrame {
  public string FrameDataUrl;
  public string MotionDeltaDataUrl;
  public string FocusCropDataUrl;
  public string FocusCropLabel;
  public long ObservationId;
  public ulong SigHash64;
  public int DirtyX;
  public int DirtyY;
  public int DirtyW;
  public int DirtyH;
  public SkydiveUiMark[] Marks;
  public SkydiveFocusDiag Focus;
  public long CapturedAtMs;
  public bool FromRing;
  public byte[] RawBgr;
  public int RawW;
  public int RawH;

  public SkydiveScreenFrame() {
    FrameDataUrl = "";
    MotionDeltaDataUrl = "";
    FocusCropDataUrl = "";
    FocusCropLabel = "";
    Marks = new SkydiveUiMark[0];
    Focus = new SkydiveFocusDiag();
  }
}

// A display action sets an absolute orientation. No command line, keyboard
// shortcut or registry update is involved. The three OS calls can be faked
// in tests without touching a monitor.
internal class SkydiveDisplayRotation {
  private const uint DM_DISPLAYORIENTATION = 0x80, DM_PELSWIDTH = 0x80000, DM_PELSHEIGHT = 0x100000;
  private const uint CDS_TEST = 2;
  private const int ENUM_CURRENT_SETTINGS = -1;

  // DEVMODEW has a fixed 220-byte public layout on both x86 and x64.
  // Use the display arm of its union. Keep the rest of the driver data intact.
  [StructLayout(LayoutKind.Explicit, Size = 220)]
  internal struct Mode {
    [FieldOffset(68)] public ushort Size;
    [FieldOffset(72)] public uint Fields;
    [FieldOffset(84)] public uint Orientation;
    [FieldOffset(172)] public uint Width;
    [FieldOffset(176)] public uint Height;
  }

  [DllImport("user32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
  private static extern bool EnumDisplaySettingsW(string device, int index, ref Mode mode);

  [DllImport("user32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
  private static extern int ChangeDisplaySettingsExW(string device, ref Mode mode, IntPtr hwnd, uint flags, IntPtr param);

  internal virtual IEnumerable<string> Devices(bool primary) {
    foreach (Screen screen in Screen.AllScreens) {
      if (screen.Primary == primary) yield return screen.DeviceName;
    }
  }

  internal virtual bool Read(string device, out Mode mode) {
    mode = new Mode { Size = (ushort)Marshal.SizeOf(typeof(Mode)) };
    return EnumDisplaySettingsW(device, ENUM_CURRENT_SETTINGS, ref mode) &&
      (mode.Fields & DM_DISPLAYORIENTATION) != 0 && mode.Orientation <= 3 && mode.Width > 0 && mode.Height > 0;
  }

  internal virtual int Change(string device, Mode mode, uint flags) {
    return ChangeDisplaySettingsExW(device, ref mode, IntPtr.Zero, flags, IntPtr.Zero);
  }

  private static bool Fail(SkydiveActionExecResult result, string message) {
    result.Error = message;
    return false;
  }

  private string Resolve(bool primary) {
    string selected = null;
    foreach (string device in Devices(primary)) {
      if (selected != null) return null;
      selected = device;
    }
    return selected;
  }

  internal bool Apply(string target, int degrees, long epoch, SkydiveActionExecResult result) {
    if ((target != "primary" && target != "secondary") || (degrees != 0 && degrees != 180))
      return Fail(result, "invalid_display_rotation");
    if (epoch != SkydiveExecutionState.CurrentEpoch) return Fail(result, "epoch_mismatch");

    try {
      bool primary = target == "primary";
      string device = Resolve(primary);
      if (String.IsNullOrEmpty(device)) return Fail(result, primary
        ? "Không xác định được màn hình chính."
        : "Cần đúng một màn hình phụ đang hoạt động.");

      Mode current;
      if (!Read(device, out current)) return Fail(result, "Không đọc được hướng màn hình.");
      uint orientation = (uint)(degrees / 90);
      if (current.Orientation == orientation) return true;
      Mode next = current;
      // When leaving portrait mode the physical width and height trade places.
      if ((current.Orientation & 1) != (orientation & 1)) {
        next.Width = current.Height;
        next.Height = current.Width;
      }
      next.Orientation = orientation;
      next.Fields = DM_DISPLAYORIENTATION | DM_PELSWIDTH | DM_PELSHEIGHT;

      int code = Change(device, next, CDS_TEST);
      if (code != 0) return Fail(result, "Windows không hỗ trợ hướng này (mã " + code + ").");
      Mode before;
      if (Resolve(primary) != device || !Read(device, out before) ||
          before.Orientation != current.Orientation || before.Width != current.Width || before.Height != current.Height)
        return Fail(result, "Cấu hình màn hình đã thay đổi.");
      if (epoch != SkydiveExecutionState.CurrentEpoch) return Fail(result, "epoch_mismatch");

      // Flags 0 changes the current session only. Verify from Windows, since
      // a 180-degree flip need not change any pixels in the desktop capture.
      code = Change(device, next, 0);
      if (code != 0) return Fail(result, "Windows không thể đổi hướng (mã " + code + ").");
      result.AppliedUnverified = true;
      for (int attempt = 0; attempt < 20; attempt++) {
        if (epoch != SkydiveExecutionState.CurrentEpoch) return Fail(result, "epoch_mismatch");
        Mode actual;
        if (Read(device, out actual) && actual.Orientation == orientation &&
            actual.Width == next.Width && actual.Height == next.Height) {
          result.AppliedUnverified = false;
          return true;
        }
        Thread.Sleep(50);
      }
      return Fail(result, "Chưa xác minh được hướng màn hình. Hãy kiểm tra Cài đặt hiển thị.");
    } catch (Exception ex) {
      return Fail(result, "Lỗi hiển thị Windows (" + ex.GetType().Name + ").");
    }
  }
}

public sealed class SkydiveActionItem {
  public string Kind;
  public int X;
  public int Y;
  public int ToX;
  public int ToY;
  public string Arg;
  public int Num;
  public string Pacing;
  public long TimestampMs;

  public SkydiveActionItem() {
    Kind = "";
    Arg = "";
    Pacing = "standard";
  }
}

public sealed class SkydiveActionExecResult {
  public bool Ok;
  public bool Aborted;
  public bool AppliedUnverified;
  public int ExecutedCount;
  public string Error;
  public string LastRoiStatus;
  public long EpochAtEnd;

  public SkydiveActionExecResult() {
    Error = "";
    LastRoiStatus = "";
  }
}

// ============================================================================
// 4. PersistentDibCapturer - Zero-Alloc Cached 32-bit Top-Down DIB Capturer
// ============================================================================
public sealed class PersistentDibCapturer : IDisposable {
  private const uint SRCCOPY = 0x00CC0020u;
  private const uint CAPTUREBLT = 0x40000000u;
  private const uint DIB_RGB_COLORS = 0u;
  private const uint BI_RGB = 0u;

  [StructLayout(LayoutKind.Sequential)]
  private struct BITMAPINFOHEADER {
    public uint biSize;
    public int biWidth;
    public int biHeight;
    public ushort biPlanes;
    public ushort biBitCount;
    public uint biCompression;
    public uint biSizeImage;
    public int biXPelsPerMeter;
    public int biYPelsPerMeter;
    public uint biClrUsed;
    public uint biClrImportant;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct BITMAPINFO {
    public BITMAPINFOHEADER bmiHeader;
    public uint bmiColors;
  }

  [DllImport("user32.dll")]
  private static extern IntPtr GetDC(IntPtr hWnd);

  [DllImport("user32.dll")]
  private static extern int ReleaseDC(IntPtr hWnd, IntPtr hDC);

  [DllImport("gdi32.dll")]
  private static extern IntPtr CreateCompatibleDC(IntPtr hdc);

  [DllImport("gdi32.dll")]
  private static extern bool DeleteDC(IntPtr hdc);

  [DllImport("gdi32.dll")]
  private static extern IntPtr CreateDIBSection(
    IntPtr hdc,
    ref BITMAPINFO pbmi,
    uint iUsage,
    out IntPtr ppvBits,
    IntPtr hSection,
    uint dwOffset
  );

  [DllImport("gdi32.dll")]
  private static extern IntPtr SelectObject(IntPtr hdc, IntPtr hgdiobj);

  [DllImport("gdi32.dll")]
  private static extern bool DeleteObject(IntPtr hObject);

  [DllImport("gdi32.dll")]
  private static extern bool BitBlt(
    IntPtr hdcDest,
    int nXDest,
    int nYDest,
    int nWidth,
    int nHeight,
    IntPtr hdcSrc,
    int nXSrc,
    int nYSrc,
    uint dwRop
  );

  [DllImport("gdi32.dll")]
  private static extern bool GdiFlush();

  private readonly object _lock = new object();
  private IntPtr _memDc = IntPtr.Zero;
  private IntPtr _hBitmap = IntPtr.Zero;
  private IntPtr _oldObj = IntPtr.Zero;
  private IntPtr _bitsPtr = IntPtr.Zero;
  private int _width = 0;
  private int _height = 0;
  private bool _disposed = false;

  public int CachedWidth { get { return _width; } }
  public int CachedHeight { get { return _height; } }

  private bool EnsureSurfaceLocked(IntPtr screenDc, int width, int height) {
    if (_memDc != IntPtr.Zero && _hBitmap != IntPtr.Zero && _bitsPtr != IntPtr.Zero &&
        _width == width && _height == height) {
      return true;
    }

    ReleaseSurfaceLocked();

    IntPtr dc = CreateCompatibleDC(screenDc);
    if (dc == IntPtr.Zero) return false;

    BITMAPINFO bmi = new BITMAPINFO();
    bmi.bmiHeader.biSize = (uint)Marshal.SizeOf(typeof(BITMAPINFOHEADER));
    bmi.bmiHeader.biWidth = width;
    bmi.bmiHeader.biHeight = -height; // Top-down DIB
    bmi.bmiHeader.biPlanes = 1;
    bmi.bmiHeader.biBitCount = 32;
    bmi.bmiHeader.biCompression = BI_RGB;
    bmi.bmiHeader.biSizeImage = (uint)(width * height * 4);

    IntPtr bits = IntPtr.Zero;
    IntPtr hbmp = CreateDIBSection(dc, ref bmi, DIB_RGB_COLORS, out bits, IntPtr.Zero, 0u);
    if (hbmp == IntPtr.Zero || bits == IntPtr.Zero) {
      DeleteDC(dc);
      return false;
    }

    IntPtr old = SelectObject(dc, hbmp);
    _memDc = dc;
    _hBitmap = hbmp;
    _oldObj = old;
    _bitsPtr = bits;
    _width = width;
    _height = height;
    return true;
  }

  private void ReleaseSurfaceLocked() {
    if (_memDc != IntPtr.Zero && _oldObj != IntPtr.Zero) {
      try { SelectObject(_memDc, _oldObj); } catch { }
      _oldObj = IntPtr.Zero;
    }
    if (_hBitmap != IntPtr.Zero) {
      try { DeleteObject(_hBitmap); } catch { }
      _hBitmap = IntPtr.Zero;
    }
    if (_memDc != IntPtr.Zero) {
      try { DeleteDC(_memDc); } catch { }
      _memDc = IntPtr.Zero;
    }
    _bitsPtr = IntPtr.Zero;
    _width = 0;
    _height = 0;
  }

  public unsafe bool CaptureBgr24(int srcX, int srcY, int width, int height, byte[] dstBgr, int dstStride) {
    if (width <= 0 || height <= 0 || dstBgr == null) return false;
    if (dstStride < width * 3) return false;
    if (dstBgr.Length < dstStride * height) return false;

    lock (_lock) {
      if (_disposed) return false;
      IntPtr screenDc = GetDC(IntPtr.Zero);
      if (screenDc == IntPtr.Zero) return false;
      try {
        if (!EnsureSurfaceLocked(screenDc, width, height)) return false;
        bool bltOk = BitBlt(_memDc, 0, 0, width, height, screenDc, srcX, srcY, SRCCOPY | CAPTUREBLT);
        if (!bltOk) {
          bltOk = BitBlt(_memDc, 0, 0, width, height, screenDc, srcX, srcY, SRCCOPY);
        }
        if (!bltOk) return false;
        GdiFlush();

        byte* srcBase = (byte*)_bitsPtr.ToPointer();
        int srcStride = width * 4;
        fixed (byte* dstBase = dstBgr) {
          for (int y = 0; y < height; y++) {
            byte* s = srcBase + (y * srcStride);
            byte* d = dstBase + (y * dstStride);
            int remaining = width;
            while (remaining >= 4) {
              d[0] = s[0]; d[1] = s[1]; d[2] = s[2];
              d[3] = s[4]; d[4] = s[5]; d[5] = s[6];
              d[6] = s[8]; d[7] = s[9]; d[8] = s[10];
              d[9] = s[12]; d[10] = s[13]; d[11] = s[14];
              s += 16;
              d += 12;
              remaining -= 4;
            }
            while (remaining > 0) {
              d[0] = s[0];
              d[1] = s[1];
              d[2] = s[2];
              s += 4;
              d += 3;
              remaining--;
            }
          }
        }
        return true;
      } finally {
        ReleaseDC(IntPtr.Zero, screenDc);
      }
    }
  }

  public unsafe bool CaptureBgra32(int srcX, int srcY, int width, int height, byte[] dstBgra) {
    if (width <= 0 || height <= 0 || dstBgra == null) return false;
    int totalBytes = width * height * 4;
    if (dstBgra.Length < totalBytes) return false;

    lock (_lock) {
      if (_disposed) return false;
      IntPtr screenDc = GetDC(IntPtr.Zero);
      if (screenDc == IntPtr.Zero) return false;
      try {
        if (!EnsureSurfaceLocked(screenDc, width, height)) return false;
        bool bltOk = BitBlt(_memDc, 0, 0, width, height, screenDc, srcX, srcY, SRCCOPY | CAPTUREBLT);
        if (!bltOk) {
          bltOk = BitBlt(_memDc, 0, 0, width, height, screenDc, srcX, srcY, SRCCOPY);
        }
        if (!bltOk) return false;
        GdiFlush();

        int qwords = totalBytes >> 3;
        ulong* s64 = (ulong*)_bitsPtr.ToPointer();
        fixed (byte* dstBase = dstBgra) {
          ulong* d64 = (ulong*)dstBase;
          for (int i = 0; i < qwords; i++) {
            d64[i] = s64[i];
          }
          int done = qwords << 3;
          byte* s8 = (byte*)_bitsPtr.ToPointer();
          for (int i = done; i < totalBytes; i++) {
            dstBase[i] = s8[i];
          }
        }
        return true;
      } finally {
        ReleaseDC(IntPtr.Zero, screenDc);
      }
    }
  }

  public void Dispose() {
    lock (_lock) {
      if (_disposed) return;
      _disposed = true;
      ReleaseSurfaceLocked();
    }
    GC.SuppressFinalize(this);
  }

  ~PersistentDibCapturer() {
    lock (_lock) {
      if (!_disposed) {
        _disposed = true;
        ReleaseSurfaceLocked();
      }
    }
  }
}

// ============================================================================
// 5. SkydiveVisionEngine - 24 FPS Ring, 256x160 Luma, Anti-Flicker ROI, UIA
// ============================================================================
public sealed class SkydiveVisionEngine : IDisposable {
  private const int RING_SIZE = 8;
  private const int SIG_W = 256;
  private const int SIG_H = 160;
  private const int SIG_LEN = SIG_W * SIG_H;
  private const uint MONITOR_DEFAULTTONEAREST = 2u;
  private const uint GW_ENABLEDPOPUP = 6u;
  private const int DWMWA_CLOAKED = 14;
  private const int SM_CXSCREEN = 0;
  private const int SM_CYSCREEN = 1;

  [StructLayout(LayoutKind.Sequential)]
  private struct RECT {
    public int Left;
    public int Top;
    public int Right;
    public int Bottom;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct POINT {
    public int X;
    public int Y;
  }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  private struct MONITORINFO {
    public int cbSize;
    public RECT rcMonitor;
    public RECT rcWork;
    public uint dwFlags;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct GUITHREADINFO {
    public int cbSize;
    public int flags;
    public IntPtr hwndActive;
    public IntPtr hwndFocus;
    public IntPtr hwndCapture;
    public IntPtr hwndMenuOwner;
    public IntPtr hwndMoveSize;
    public IntPtr hwndCaret;
    public RECT rcCaret;
  }

  private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

  [DllImport("user32.dll")]
  private static extern IntPtr GetForegroundWindow();

  [DllImport("user32.dll")]
  private static extern bool IsWindowVisible(IntPtr hWnd);

  [DllImport("user32.dll")]
  private static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

  [DllImport("user32.dll")]
  private static extern IntPtr GetWindow(IntPtr hWnd, uint uCmd);

  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  private static extern int GetClassNameW(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);

  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  private static extern int GetWindowTextW(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  private static extern int GetWindowTextLengthW(IntPtr hWnd);

  [DllImport("user32.dll")]
  private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

  [DllImport("user32.dll")]
  private static extern bool GetGUIThreadInfo(uint idThread, ref GUITHREADINFO lpgui);

  [DllImport("user32.dll")]
  private static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

  [DllImport("user32.dll")]
  private static extern bool GetCursorPos(out POINT lpPoint);

  [DllImport("user32.dll")]
  private static extern IntPtr MonitorFromWindow(IntPtr hwnd, uint dwFlags);

  [DllImport("user32.dll")]
  private static extern IntPtr MonitorFromPoint(POINT pt, uint dwFlags);

  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  private static extern bool GetMonitorInfoW(IntPtr hMonitor, ref MONITORINFO lpmi);

  [DllImport("user32.dll")]
  private static extern int GetSystemMetrics(int nIndex);

  [DllImport("dwmapi.dll")]
  private static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out int pvAttribute, int cbAttribute);

  private sealed class RawRingSlot {
    public byte[] RawBgr;
    public int Width;
    public int Height;
    public int MonitorX;
    public int MonitorY;
    public int CursorX;
    public int CursorY;
    public IntPtr ForegroundHwnd;
    public string ForegroundTitle;
    public byte[] Luma256x160;
    public ulong Hash64;
    public long CapturedAtMs;
    public long StopwatchTicks;

    public RawRingSlot() {
      ForegroundTitle = "";
      Luma256x160 = new byte[SIG_LEN];
    }
  }

  private struct UiaQueueEntry {
    public AutomationElement Element;
    public int Depth;
  }

  private static ImageCodecInfo _jpegCodec;
  private static readonly object _codecLock = new object();

  private readonly object _ringLock = new object();
  private readonly RawRingSlot[] _ringSlots = new RawRingSlot[RING_SIZE];
  private RawRingSlot _workSlot = new RawRingSlot();
  private int _ringHead = 0;
  private int _ringCount = 0;

  private PersistentDibCapturer _bgCapturer = new PersistentDibCapturer();
  private PersistentDibCapturer _fgCapturer = new PersistentDibCapturer();
  private Thread _videoThread = null;
  private int _videoRunning = 0;
  private int _disposed = 0;
  private long _observationSeq = 0;

  private readonly object _obsLock = new object();
  private byte[] _lastObservedLuma = null;
  private int _lastObservedW = 0;
  private int _lastObservedH = 0;

  public bool IsVideoRunning {
    get { return Interlocked.CompareExchange(ref _videoRunning, 0, 0) != 0; }
  }

  public int RingCount {
    get {
      lock (_ringLock) {
        return _ringCount;
      }
    }
  }

  private static long GetUnixTimeMs() {
    return (DateTime.UtcNow.Ticks - 621355968000000000L) / 10000L;
  }

  private static ImageCodecInfo GetJpegCodec() {
    if (_jpegCodec != null) return _jpegCodec;
    lock (_codecLock) {
      if (_jpegCodec != null) return _jpegCodec;
      ImageCodecInfo[] codecs = ImageCodecInfo.GetImageEncoders();
      for (int i = 0; i < codecs.Length; i++) {
        if (string.Equals(codecs[i].MimeType, "image/jpeg", StringComparison.OrdinalIgnoreCase)) {
          _jpegCodec = codecs[i];
          return _jpegCodec;
        }
      }
    }
    return null;
  }

  public static bool IsWindowCloaked(IntPtr hwnd) {
    if (hwnd == IntPtr.Zero) return false;
    int cloaked = 0;
    try {
      int hr = DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, out cloaked, 4);
      return hr == 0 && cloaked != 0;
    } catch {
      return false;
    }
  }

  public static string GetWindowTitleSafe(IntPtr hwnd) {
    if (hwnd == IntPtr.Zero) return "";
    try {
      int len = GetWindowTextLengthW(hwnd);
      if (len <= 0) return "";
      int cap = Math.Min(256, len + 2);
      StringBuilder sb = new StringBuilder(cap);
      GetWindowTextW(hwnd, sb, cap);
      return sb.ToString().Trim();
    } catch {
      return "";
    }
  }

  public static string GetWindowClassSafe(IntPtr hwnd) {
    if (hwnd == IntPtr.Zero) return "";
    try {
      StringBuilder sb = new StringBuilder(256);
      int n = GetClassNameW(hwnd, sb, sb.Capacity);
      return n > 0 ? sb.ToString(0, n) : "";
    } catch {
      return "";
    }
  }

  private static Rectangle ResolveMonitorBoundsForWindow(IntPtr hwnd) {
    IntPtr hMon = IntPtr.Zero;
    if (hwnd != IntPtr.Zero) {
      hMon = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
    }
    if (hMon == IntPtr.Zero) {
      POINT pt;
      if (GetCursorPos(out pt)) {
        hMon = MonitorFromPoint(pt, MONITOR_DEFAULTTONEAREST);
      }
    }
    if (hMon != IntPtr.Zero) {
      MONITORINFO mi = new MONITORINFO();
      mi.cbSize = Marshal.SizeOf(typeof(MONITORINFO));
      if (GetMonitorInfoW(hMon, ref mi)) {
        int mw = mi.rcMonitor.Right - mi.rcMonitor.Left;
        int mh = mi.rcMonitor.Bottom - mi.rcMonitor.Top;
        if (mw >= 160 && mh >= 120) {
          return new Rectangle(mi.rcMonitor.Left, mi.rcMonitor.Top, mw, mh);
        }
      }
    }
    int sw = Math.Max(320, GetSystemMetrics(SM_CXSCREEN));
    int sh = Math.Max(240, GetSystemMetrics(SM_CYSCREEN));
    return new Rectangle(0, 0, sw, sh);
  }

  private static bool IsKnownEditClassName(string cls) {
    if (string.IsNullOrEmpty(cls)) return false;
    if (string.Equals(cls, "Edit", StringComparison.OrdinalIgnoreCase)) return true;
    if (cls.IndexOf("RichEdit", StringComparison.OrdinalIgnoreCase) >= 0) return true;
    if (string.Equals(cls, "Scintilla", StringComparison.OrdinalIgnoreCase)) return true;
    if (string.Equals(cls, "ConsoleWindowClass", StringComparison.OrdinalIgnoreCase)) return true;
    if (string.Equals(cls, "CASCADIA_HOSTING_WINDOW_CLASS", StringComparison.OrdinalIgnoreCase)) return true;
    if (cls.IndexOf("TextBox", StringComparison.OrdinalIgnoreCase) >= 0) return true;
    return false;
  }

  public static SkydiveFocusDiag GetForegroundWindowMeta() {
    using (new PhysicalPixelsScope()) {
      SkydiveFocusDiag diag = new SkydiveFocusDiag();
      IntPtr hFg = GetForegroundWindow();
      diag.Hwnd = hFg;

      Rectangle mon = ResolveMonitorBoundsForWindow(hFg);
      diag.MonitorX = mon.Left;
      diag.MonitorY = mon.Top;
      diag.MonitorW = mon.Width;
      diag.MonitorH = mon.Height;

      if (hFg == IntPtr.Zero) return diag;

      diag.Title = GetWindowTitleSafe(hFg);
      diag.WindowClass = GetWindowClassSafe(hFg);

      uint pid = 0;
      uint tid = GetWindowThreadProcessId(hFg, out pid);
      if (pid != 0) {
        try {
          using (Process proc = Process.GetProcessById((int)pid)) {
            diag.ProcessName = proc.ProcessName ?? "";
          }
        } catch {
          diag.ProcessName = "";
        }
      }

      if (IsKnownEditClassName(diag.WindowClass)) {
        diag.IsEditable = true;
      }

      try {
        GUITHREADINFO gti = new GUITHREADINFO();
        gti.cbSize = Marshal.SizeOf(typeof(GUITHREADINFO));
        if (tid != 0 && GetGUIThreadInfo(tid, ref gti)) {
          // GUI_CARETBLINKING = 0x00000001
          if ((gti.flags & 0x00000001) != 0 || gti.hwndCaret != IntPtr.Zero) {
            diag.IsEditable = true;
          } else if (gti.hwndFocus != IntPtr.Zero) {
            string focusCls = GetWindowClassSafe(gti.hwndFocus);
            if (IsKnownEditClassName(focusCls)) {
              diag.IsEditable = true;
            }
          }
        }
      } catch {
      }

      return diag;
    }
  }

  public static string[] ListVisibleWindowTitles(int maxTitles = 9) {
    if (maxTitles <= 0) return new string[0];
    List<string> titles = new List<string>(maxTitles);
    HashSet<string> seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

    try {
      IntPtr hFg = GetForegroundWindow();
      if (hFg != IntPtr.Zero && IsWindowVisible(hFg) && !IsWindowCloaked(hFg)) {
        string fgTitle = GetWindowTitleSafe(hFg);
        if (IsUserFacingTitle(fgTitle)) {
          string trimmed = fgTitle.Length > 72 ? fgTitle.Substring(0, 72) : fgTitle;
          titles.Add(trimmed);
          seen.Add(trimmed);
        }
      }

      EnumWindows(delegate(IntPtr hWnd, IntPtr lParam) {
        if (titles.Count >= maxTitles) return false;
        if (!IsWindowVisible(hWnd)) return true;
        if (IsWindowCloaked(hWnd)) return true;
        string t = GetWindowTitleSafe(hWnd);
        if (!IsUserFacingTitle(t)) return true;
        string trimmed = t.Length > 72 ? t.Substring(0, 72) : t;
        if (seen.Add(trimmed)) {
          titles.Add(trimmed);
        }
        return true;
      }, IntPtr.Zero);
    } catch {
    }

    return titles.ToArray();
  }

  private static bool IsUserFacingTitle(string t) {
    if (string.IsNullOrEmpty(t) || t.Length < 2) return false;
    if (string.Equals(t, "Program Manager", StringComparison.OrdinalIgnoreCase)) return false;
    if (string.Equals(t, "SkydiveHotkeySink", StringComparison.OrdinalIgnoreCase)) return false;
    if (string.Equals(t, "Skydive Desktop Agent", StringComparison.OrdinalIgnoreCase)) return false;
    if (string.Equals(t, "SkydiveHudPill", StringComparison.OrdinalIgnoreCase)) return false;
    if (string.Equals(t, "SkydiveCanvasOverlay", StringComparison.OrdinalIgnoreCase)) return false;
    if (string.Equals(t, "Default IME", StringComparison.OrdinalIgnoreCase)) return false;
    if (string.Equals(t, "MSCTFIME UI", StringComparison.OrdinalIgnoreCase)) return false;
    return true;
  }

  // ---- 256x160 BT.601 Luma + 64-bit Fast Hash ----
  public static unsafe SkydiveFrameSig ComputeFrameSignature256x160(byte[] bgr, int w, int h) {
    SkydiveFrameSig sig = new SkydiveFrameSig();
    sig.Width = w;
    sig.Height = h;
    sig.TimestampTicks = DateTime.UtcNow.Ticks;
    if (bgr == null || w <= 0 || h <= 0 || bgr.Length < w * h * 3) {
      return sig;
    }
    ulong hash;
    ComputeFrameSignature256x160Into(bgr, w, h, w * 3, sig.Luma256x160, out hash);
    sig.Hash64 = hash;
    return sig;
  }

  public static unsafe void ComputeFrameSignature256x160Into(
    byte[] bgr,
    int w,
    int h,
    int stride,
    byte[] lumaOut,
    out ulong hash64
  ) {
    hash64 = 0UL;
    if (bgr == null || lumaOut == null || lumaOut.Length < SIG_LEN || w <= 0 || h <= 0 || stride < w * 3) {
      return;
    }
    if (bgr.Length < stride * h) return;

    fixed (byte* srcBase = bgr)
    fixed (byte* dstLuma = lumaOut) {
      int outIdx = 0;
      for (int gy = 0; gy < SIG_H; gy++) {
        int py = (int)(((long)gy * (long)h + (long)(h >> 1)) / (long)SIG_H);
        if (py >= h) py = h - 1;
        byte* row = srcBase + (py * stride);
        for (int gx = 0; gx < SIG_W; gx++) {
          int px = (int)(((long)gx * (long)w + (long)(w >> 1)) / (long)SIG_W);
          if (px >= w) px = w - 1;
          byte* p = row + (px * 3);
          int b = p[0];
          int g = p[1];
          int r = p[2];
          dstLuma[outIdx++] = (byte)((77 * r + 150 * g + 29 * b + 128) >> 8);
        }
      }

      // Fast 64-bit hash over 40,960 bytes (5,120 ulong words) with SplitMix64 avalanche
      ulong h64 = 14695981039346656037UL;
      ulong* words = (ulong*)dstLuma;
      const int wordCount = SIG_LEN >> 3;
      for (int i = 0; i < wordCount; i++) {
        h64 ^= words[i];
        h64 *= 1099511628211UL;
        h64 ^= (h64 >> 33);
      }
      h64 ^= (h64 >> 33);
      h64 *= 0xFF51AFD7ED558CCDUL;
      h64 ^= (h64 >> 33);
      h64 *= 0xC4CEB9FE1A85EC53UL;
      h64 ^= (h64 >> 33);
      hash64 = h64;
    }
  }

  // ---- Anti-Flicker ROI Comparator (RGB <= 3 noise, Geometric Caret Detector) ----
  public static unsafe SkydiveRoiCompareResult CompareRoiAntiFlicker(
    byte[] beforeBgr,
    byte[] afterBgr,
    int w,
    int h,
    int rx,
    int ry,
    int rw,
    int rh
  ) {
    SkydiveRoiCompareResult res = new SkydiveRoiCompareResult();
    if (beforeBgr == null || afterBgr == null || w <= 0 || h <= 0) {
      res.Status = "inconclusive";
      return res;
    }
    int minBytes = w * h * 3;
    if (beforeBgr.Length < minBytes || afterBgr.Length < minBytes) {
      res.Status = "inconclusive";
      return res;
    }

    if (rw <= 0 || rh <= 0) {
      rx = 0;
      ry = 0;
      rw = w;
      rh = h;
    }
    int x0 = Math.Max(0, rx);
    int y0 = Math.Max(0, ry);
    int x1 = Math.Min(w, rx + rw);
    int y1 = Math.Min(h, ry + rh);
    if (x1 <= x0 || y1 <= y0) {
      res.Status = "inconclusive";
      return res;
    }

    int stride = w * 3;
    int changed = 0;
    int minX = int.MaxValue;
    int minY = int.MaxValue;
    int maxX = -1;
    int maxY = -1;
    long fullAbsSum = 0;
    long fullSamples = 0;

    fixed (byte* pBefore = beforeBgr)
    fixed (byte* pAfter = afterBgr) {
      // Compute full-frame MAD (stride-2 subsampling for <0.5ms latency on 4K)
      for (int y = 0; y < h; y += 2) {
        byte* rb = pBefore + (y * stride);
        byte* ra = pAfter + (y * stride);
        for (int x = 0; x < w; x += 2) {
          int off = x * 3;
          int db = rb[off] - ra[off];
          int dg = rb[off + 1] - ra[off + 1];
          int dr = rb[off + 2] - ra[off + 2];
          fullAbsSum += (db < 0 ? -db : db) + (dg < 0 ? -dg : dg) + (dr < 0 ? -dr : dr);
          fullSamples += 3;
        }
      }

      // Scan ROI at full 1:1 pixel accuracy
      for (int y = y0; y < y1; y++) {
        byte* rb = pBefore + (y * stride);
        byte* ra = pAfter + (y * stride);
        for (int x = x0; x < x1; x++) {
          int off = x * 3;
          int db = rb[off] - ra[off]; if (db < 0) db = -db;
          int dg = rb[off + 1] - ra[off + 1]; if (dg < 0) dg = -dg;
          int dr = rb[off + 2] - ra[off + 2]; if (dr < 0) dr = -dr;
          if (db > 3 || dg > 3 || dr > 3) {
            changed++;
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
          }
        }
      }

      res.FullFrameMad = fullSamples > 0 ? ((double)fullAbsSum / (double)fullSamples) : 0.0;
      res.ChangedPixels = changed;

      if (changed == 0) {
        res.Status = "unchanged";
        res.DirtyX = 0;
        res.DirtyY = 0;
        res.DirtyW = 0;
        res.DirtyH = 0;
        return res;
      }

      int bw = maxX - minX + 1;
      int bh = maxY - minY + 1;
      res.DirtyX = minX;
      res.DirtyY = minY;
      res.DirtyW = bw;
      res.DirtyH = bh;

      // Geometric blinking-caret detector:
      // w <= 4, 8 <= h <= 48, h >= 4*w, zero blank cols, every row >= ceil(w/2) changed pixels, density >= 75%
      if (bw <= 4 && bh >= 8 && bh <= 48 && bh >= 4 * bw && (changed * 100 >= bw * bh * 75)) {
        int* colCounts = stackalloc int[4];
        for (int c = 0; c < 4; c++) colCounts[c] = 0;
        int minRowHits = (bw + 1) >> 1; // ceil(w / 2)
        bool rowsOk = true;

        for (int y = minY; y <= maxY; y++) {
          byte* rb = pBefore + (y * stride);
          byte* ra = pAfter + (y * stride);
          int rowHits = 0;
          for (int x = minX; x <= maxX; x++) {
            int off = x * 3;
            int db = rb[off] - ra[off]; if (db < 0) db = -db;
            int dg = rb[off + 1] - ra[off + 1]; if (dg < 0) dg = -dg;
            int dr = rb[off + 2] - ra[off + 2]; if (dr < 0) dr = -dr;
            if (db > 3 || dg > 3 || dr > 3) {
              rowHits++;
              colCounts[x - minX]++;
            }
          }
          if (rowHits < minRowHits) {
            rowsOk = false;
            break;
          }
        }

        if (rowsOk) {
          bool colsOk = true;
          for (int c = 0; c < bw; c++) {
            if (colCounts[c] == 0) {
              colsOk = false;
              break;
            }
          }
          if (colsOk) {
            res.Status = "cursor_flicker_only";
            return res;
          }
        }
      }

      res.Status = "meaningful_change";
      return res;
    }
  }

  // ---- TOCTOU Anti-Drift Recheck (ignores at most one <= 2x48 caret rect) ----
  public static unsafe bool RecheckNoDrift(
    byte[] beforeBgr,
    byte[] afterBgr,
    int w,
    int h,
    int maxChannelDrift = 8
  ) {
    return RecheckNoDriftRoi(beforeBgr, afterBgr, w, h, 0, 0, w, h, maxChannelDrift);
  }

  public static unsafe bool RecheckNoDriftRoi(
    byte[] beforeBgr,
    byte[] afterBgr,
    int w,
    int h,
    int rx,
    int ry,
    int rw,
    int rh,
    int maxChannelDrift = 8
  ) {
    if (beforeBgr == null || afterBgr == null || w <= 0 || h <= 0) return false;
    int minBytes = w * h * 3;
    if (beforeBgr.Length < minBytes || afterBgr.Length < minBytes) return false;

    int x0 = Math.Max(0, rx);
    int y0 = Math.Max(0, ry);
    int x1 = Math.Min(w, rx + rw);
    int y1 = Math.Min(h, ry + rh);
    if (x1 <= x0 || y1 <= y0) return false;

    int thresh = Math.Max(0, maxChannelDrift);
    int stride = w * 3;
    int minX = int.MaxValue;
    int minY = int.MaxValue;
    int maxX = -1;
    int maxY = -1;
    int drifted = 0;

    fixed (byte* pBefore = beforeBgr)
    fixed (byte* pAfter = afterBgr) {
      for (int y = y0; y < y1; y++) {
        byte* rb = pBefore + (y * stride);
        byte* ra = pAfter + (y * stride);
        for (int x = x0; x < x1; x++) {
          int off = x * 3;
          int db = rb[off] - ra[off]; if (db < 0) db = -db;
          int dg = rb[off + 1] - ra[off + 1]; if (dg < 0) dg = -dg;
          int dr = rb[off + 2] - ra[off + 2]; if (dr < 0) dr = -dr;
          if (db > thresh || dg > thresh || dr > thresh) {
            drifted++;
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
            if ((maxX - minX + 1) > 2 || (maxY - minY + 1) > 48) {
              return false;
            }
          }
        }
      }
    }

    if (drifted == 0) return true;
    int bw = maxX - minX + 1;
    int bh = maxY - minY + 1;
    return bw <= 2 && bh <= 48;
  }

  // ---- Bounded CacheRequest + ControlViewWalker BFS UIA Marks (Zero COM ThreadPool Leak) ----
  private static string ShortControlTypeName(ControlType ct) {
    if (ct == null) return "Control";
    string p = ct.ProgrammaticName ?? "Control";
    int dot = p.LastIndexOf('.');
    return dot >= 0 ? p.Substring(dot + 1) : p;
  }

  private static bool IsInteractiveControlType(ControlType ct) {
    if (ct == null) return false;
    return ct == ControlType.Button ||
           ct == ControlType.Edit ||
           ct == ControlType.Document ||
           ct == ControlType.Hyperlink ||
           ct == ControlType.TabItem ||
           ct == ControlType.MenuItem ||
           ct == ControlType.ComboBox ||
           ct == ControlType.CheckBox ||
           ct == ControlType.RadioButton ||
           ct == ControlType.ListItem ||
           ct == ControlType.TreeItem ||
           ct == ControlType.SplitButton ||
           ct == ControlType.Slider;
  }

  private static bool IsEditableControlType(ControlType ct) {
    if (ct == null) return false;
    return ct == ControlType.Edit ||
           ct == ControlType.Document ||
           ct == ControlType.ComboBox;
  }

  public static SkydiveUiMark[] CollectForegroundUiMarks(
    IntPtr hwnd,
    int budgetMs = 40,
    int maxDepth = 6,
    int maxNodes = 140
  ) {
    using (new PhysicalPixelsScope()) {
      IntPtr targetHwnd = hwnd != IntPtr.Zero ? hwnd : GetForegroundWindow();
      if (targetHwnd == IntPtr.Zero) return new SkydiveUiMark[0];

      int effectiveBudget = Math.Max(10, budgetMs);
      int effectiveDepth = Math.Max(1, maxDepth);
      int effectiveMaxNodes = Math.Max(16, maxNodes);
      const int maxMarks = 32;

      Rectangle monBounds = ResolveMonitorBoundsForWindow(targetHwnd);
      int sw = Math.Max(1, monBounds.Width);
      int sh = Math.Max(1, monBounds.Height);

      List<SkydiveUiMark> marks = new List<SkydiveUiMark>(maxMarks);
      Stopwatch swTimer = Stopwatch.StartNew();

      try {
        CacheRequest cr = new CacheRequest();
        cr.TreeScope = TreeScope.Element;
        cr.TreeFilter = Automation.ControlViewCondition;
        cr.AutomationElementMode = AutomationElementMode.Full;
        cr.Add(AutomationElement.ControlTypeProperty);
        cr.Add(AutomationElement.NameProperty);
        cr.Add(AutomationElement.AutomationIdProperty);
        cr.Add(AutomationElement.BoundingRectangleProperty);
        cr.Add(AutomationElement.IsOffscreenProperty);
        cr.Add(AutomationElement.IsEnabledProperty);

        TreeWalker walker = TreeWalker.ControlViewWalker;
        Queue<UiaQueueEntry> queue = new Queue<UiaQueueEntry>(64);

        // Popup / context-menu fallback first (GW_ENABLEDPOPUP)
        IntPtr popupHwnd = GetWindow(targetHwnd, GW_ENABLEDPOPUP);
        if (popupHwnd != IntPtr.Zero && popupHwnd != targetHwnd &&
            IsWindowVisible(popupHwnd) && !IsWindowCloaked(popupHwnd)) {
          try {
            AutomationElement popupRoot = AutomationElement.FromHandle(popupHwnd);
            if (popupRoot != null) {
              UiaQueueEntry pe = new UiaQueueEntry();
              pe.Element = popupRoot;
              pe.Depth = 0;
              queue.Enqueue(pe);
            }
          } catch {
          }
        }

        try {
          AutomationElement root = AutomationElement.FromHandle(targetHwnd);
          if (root != null) {
            UiaQueueEntry re = new UiaQueueEntry();
            re.Element = root;
            re.Depth = 0;
            queue.Enqueue(re);
          }
        } catch {
          if (queue.Count == 0) return new SkydiveUiMark[0];
        }

        int visited = 0;

        while (queue.Count > 0 && visited < effectiveMaxNodes && marks.Count < maxMarks) {
          if (swTimer.ElapsedMilliseconds >= effectiveBudget) break;

          UiaQueueEntry cur = queue.Dequeue();
          if (cur.Element == null) continue;
          if (cur.Depth >= effectiveDepth) continue;

          AutomationElement child = null;
          try {
            child = walker.GetFirstChild(cur.Element, cr);
          } catch {
            child = null;
          }

          while (child != null && visited < effectiveMaxNodes && marks.Count < maxMarks) {
            if (swTimer.ElapsedMilliseconds >= effectiveBudget) break;
            visited++;

            try {
              bool isOffscreen = true;
              bool isEnabled = false;
              ControlType ct = null;
              System.Windows.Rect wr = System.Windows.Rect.Empty;

              try { isOffscreen = child.Cached.IsOffscreen; } catch { }
              try { isEnabled = child.Cached.IsEnabled; } catch { }
              try { ct = child.Cached.ControlType; } catch { }
              try { wr = child.Cached.BoundingRectangle; } catch { }

              if (!isOffscreen && isEnabled && !wr.IsEmpty &&
                  !double.IsInfinity(wr.Width) && !double.IsNaN(wr.Width) &&
                  !double.IsInfinity(wr.Height) && !double.IsNaN(wr.Height) &&
                  wr.Width >= 10.0 && wr.Height >= 10.0) {

                if (IsInteractiveControlType(ct)) {
                  int rw = (int)Math.Round(wr.Width);
                  int rh = (int)Math.Round(wr.Height);
                  bool editable = IsEditableControlType(ct);
                  bool sizeOk = (rh <= 260 || editable) && (rw <= (sw * 92) / 100 || editable);

                  if (sizeOk) {
                    int cx = (int)Math.Round(wr.Left + wr.Width * 0.5);
                    int cy = (int)Math.Round(wr.Top + wr.Height * 0.5);
                    if (cx >= monBounds.Left && cx < monBounds.Right &&
                        cy >= monBounds.Top && cy < monBounds.Bottom) {
                      bool dup = false;
                      for (int k = 0; k < marks.Count; k++) {
                        int existingCx = marks[k].X + (marks[k].W >> 1);
                        int existingCy = marks[k].Y + (marks[k].H >> 1);
                        int dx = existingCx - cx;
                        int dy = existingCy - cy;
                        if (dx * dx + dy * dy <= 196) {
                          dup = true;
                          break;
                        }
                      }

                      if (!dup) {
                        string nm = "";
                        try { nm = (child.Cached.Name ?? "").Trim(); } catch { }
                        if (string.IsNullOrEmpty(nm)) {
                          try { nm = (child.Cached.AutomationId ?? "").Trim(); } catch { }
                        }
                        if (nm.Length > 68) nm = nm.Substring(0, 68);

                        SkydiveUiMark mk = new SkydiveUiMark();
                        mk.Id = marks.Count + 1;
                        mk.Name = nm;
                        mk.ControlType = ShortControlTypeName(ct);
                        mk.X = (int)Math.Round(wr.Left);
                        mk.Y = (int)Math.Round(wr.Top);
                        mk.W = rw;
                        mk.H = rh;
                        mk.NormX = Math.Max(0, Math.Min(1000, (int)Math.Round(((double)(cx - monBounds.Left) / (double)Math.Max(1, sw - 1)) * 1000.0)));
                        mk.NormY = Math.Max(0, Math.Min(1000, (int)Math.Round(((double)(cy - monBounds.Top) / (double)Math.Max(1, sh - 1)) * 1000.0)));
                        mk.IsEditable = editable;
                        marks.Add(mk);
                      }
                    }
                  }
                }

                if (cur.Depth + 1 < effectiveDepth) {
                  UiaQueueEntry nextEntry = new UiaQueueEntry();
                  nextEntry.Element = child;
                  nextEntry.Depth = cur.Depth + 1;
                  queue.Enqueue(nextEntry);
                }
              }
            } catch {
            }

            try {
              child = walker.GetNextSibling(child, cr);
            } catch {
              child = null;
            }
          }
        }
      } catch {
      }

      return marks.ToArray();
    }
  }

  // ---- 24 FPS Background Ring Capture ----
  public void StartVideoStream(int fps = 24) {
    if (Interlocked.CompareExchange(ref _disposed, 0, 0) != 0) return;
    lock (_ringLock) {
      if (Interlocked.CompareExchange(ref _videoRunning, 1, 0) != 0 &&
          _videoThread != null && _videoThread.IsAlive) {
        return;
      }
      int clampedFps = Math.Max(4, Math.Min(60, fps));
      double intervalMs = 1000.0 / (double)clampedFps;

      _videoThread = new Thread(delegate() {
        using (new PhysicalPixelsScope()) {
          Stopwatch frameSw = new Stopwatch();
          while (Interlocked.CompareExchange(ref _videoRunning, 0, 0) != 0) {
            frameSw.Restart();
            try {
              IntPtr hFg = GetForegroundWindow();
              Rectangle bounds = ResolveMonitorBoundsForWindow(hFg);
              int sw = Math.Max(320, bounds.Width);
              int sh = Math.Max(240, bounds.Height);
              int stride = sw * 3;
              int totalBytes = stride * sh;

              RawRingSlot slot = _workSlot;
              if (slot == null) {
                slot = new RawRingSlot();
                _workSlot = slot;
              }
              if (slot.RawBgr == null || slot.RawBgr.Length != totalBytes) {
                slot.RawBgr = new byte[totalBytes];
              }
              if (slot.Luma256x160 == null || slot.Luma256x160.Length != SIG_LEN) {
                slot.Luma256x160 = new byte[SIG_LEN];
              }

              if (_bgCapturer.CaptureBgr24(bounds.Left, bounds.Top, sw, sh, slot.RawBgr, stride)) {
                ulong hash;
                ComputeFrameSignature256x160Into(slot.RawBgr, sw, sh, stride, slot.Luma256x160, out hash);

                POINT curPt;
                int relX = sw >> 1;
                int relY = sh >> 1;
                if (GetCursorPos(out curPt)) {
                  relX = Math.Max(0, Math.Min(sw - 1, curPt.X - bounds.Left));
                  relY = Math.Max(0, Math.Min(sh - 1, curPt.Y - bounds.Top));
                }

                slot.Width = sw;
                slot.Height = sh;
                slot.MonitorX = bounds.Left;
                slot.MonitorY = bounds.Top;
                slot.CursorX = relX;
                slot.CursorY = relY;
                slot.ForegroundHwnd = hFg;
                slot.ForegroundTitle = GetWindowTitleSafe(hFg);
                slot.Hash64 = hash;
                slot.CapturedAtMs = GetUnixTimeMs();
                slot.StopwatchTicks = Stopwatch.GetTimestamp();

                lock (_ringLock) {
                  int writeIdx = (_ringCount == 0) ? 0 : ((_ringHead + 1) & (RING_SIZE - 1));
                  RawRingSlot evicted = _ringSlots[writeIdx];
                  _ringSlots[writeIdx] = slot;
                  _workSlot = evicted != null ? evicted : new RawRingSlot();
                  _ringHead = writeIdx;
                  if (_ringCount < RING_SIZE) _ringCount++;
                }
              }
            } catch {
            }

            double spentMs = frameSw.Elapsed.TotalMilliseconds;
            int sleepMs = (int)Math.Floor(intervalMs - spentMs);
            if (sleepMs < 4) sleepMs = 4;
            Thread.Sleep(sleepMs);
          }
        }
      });
      _videoThread.IsBackground = true;
      _videoThread.Name = "Skydive24FpsRing";
      _videoThread.Start();
    }
  }

  public void StopVideoStream() {
    Interlocked.Exchange(ref _videoRunning, 0);
    Thread t = null;
    lock (_ringLock) {
      t = _videoThread;
      _videoThread = null;
    }
    if (t != null && t.IsAlive && t != Thread.CurrentThread) {
      try { t.Join(500); } catch { }
    }
    lock (_ringLock) {
      _ringCount = 0;
    }
  }

  public bool CaptureRawBgr(out byte[] rawBgr, out int w, out int h, out int monX, out int monY) {
    rawBgr = null;
    w = 0;
    h = 0;
    monX = 0;
    monY = 0;
    if (Interlocked.CompareExchange(ref _disposed, 0, 0) != 0) return false;

    using (new PhysicalPixelsScope()) {
      IntPtr hFg = GetForegroundWindow();
      Rectangle bounds = ResolveMonitorBoundsForWindow(hFg);
      int sw = Math.Max(320, bounds.Width);
      int sh = Math.Max(240, bounds.Height);
      byte[] buf = new byte[sw * sh * 3];
      if (!_fgCapturer.CaptureBgr24(bounds.Left, bounds.Top, sw, sh, buf, sw * 3)) {
        return false;
      }
      rawBgr = buf;
      w = sw;
      h = sh;
      monX = bounds.Left;
      monY = bounds.Top;
      return true;
    }
  }

  public bool TryGetLatestRingRawBgr(out byte[] rawBgr, out int w, out int h, out int monX, out int monY, int maxAgeMs = 120) {
    rawBgr = null;
    w = 0;
    h = 0;
    monX = 0;
    monY = 0;
    long nowTicks = Stopwatch.GetTimestamp();
    lock (_ringLock) {
      if (_ringCount <= 0) return false;
      RawRingSlot slot = _ringSlots[_ringHead];
      if (slot == null || slot.RawBgr == null || slot.Width <= 0 || slot.Height <= 0) return false;
      double ageMs = ((double)(nowTicks - slot.StopwatchTicks) * 1000.0) / (double)Stopwatch.Frequency;
      if (ageMs > maxAgeMs) return false;
      rawBgr = new byte[slot.RawBgr.Length];
      Buffer.BlockCopy(slot.RawBgr, 0, rawBgr, 0, slot.RawBgr.Length);
      w = slot.Width;
      h = slot.Height;
      monX = slot.MonitorX;
      monY = slot.MonitorY;
      return true;
    }
  }

  private static double ComputeLumaMad(byte[] a, byte[] b) {
    if (a == null || b == null || a.Length == 0 || a.Length != b.Length) return 255.0;
    long sum = 0;
    for (int i = 0; i < a.Length; i++) {
      int d = (int)a[i] - (int)b[i];
      sum += d < 0 ? -d : d;
    }
    return (double)sum / (double)a.Length;
  }

  private static void ComputeLumaDirtyRect(
    byte[] prevLuma,
    byte[] curLuma,
    int imgW,
    int imgH,
    out int dirtyX,
    out int dirtyY,
    out int dirtyW,
    out int dirtyH
  ) {
    dirtyX = 0;
    dirtyY = 0;
    dirtyW = 0;
    dirtyH = 0;
    if (prevLuma == null || curLuma == null || prevLuma.Length != SIG_LEN || curLuma.Length != SIG_LEN) {
      dirtyW = imgW;
      dirtyH = imgH;
      return;
    }
    int minGx = SIG_W;
    int minGy = SIG_H;
    int maxGx = -1;
    int maxGy = -1;
    for (int gy = 0; gy < SIG_H; gy++) {
      int rowOff = gy * SIG_W;
      for (int gx = 0; gx < SIG_W; gx++) {
        int d = (int)curLuma[rowOff + gx] - (int)prevLuma[rowOff + gx];
        if (d < 0) d = -d;
        if (d > 4) {
          if (gx < minGx) minGx = gx;
          if (gx > maxGx) maxGx = gx;
          if (gy < minGy) minGy = gy;
          if (gy > maxGy) maxGy = gy;
        }
      }
    }
    if (maxGx < minGx || maxGy < minGy) return;

    int x0 = (minGx * imgW) / SIG_W;
    int y0 = (minGy * imgH) / SIG_H;
    int x1 = Math.Min(imgW, ((maxGx + 1) * imgW + SIG_W - 1) / SIG_W);
    int y1 = Math.Min(imgH, ((maxGy + 1) * imgH + SIG_H - 1) / SIG_H);
    dirtyX = x0;
    dirtyY = y0;
    dirtyW = Math.Max(0, x1 - x0);
    dirtyH = Math.Max(0, y1 - y0);
  }

  private static Bitmap CreateBitmapFromBgr24(byte[] rawBgr, int w, int h) {
    Bitmap bmp = new Bitmap(w, h, PixelFormat.Format24bppRgb);
    BitmapData bd = bmp.LockBits(new Rectangle(0, 0, w, h), ImageLockMode.WriteOnly, PixelFormat.Format24bppRgb);
    try {
      int srcStride = w * 3;
      int dstStride = bd.Stride;
      long scan0 = bd.Scan0.ToInt64();
      for (int y = 0; y < h; y++) {
        IntPtr dstRow = new IntPtr(scan0 + (long)y * (long)dstStride);
        Marshal.Copy(rawBgr, y * srcStride, dstRow, srcStride);
      }
    } finally {
      bmp.UnlockBits(bd);
    }
    return bmp;
  }

  private static string EncodeBitmapToJpegDataUrl(Bitmap bmp, long jpegQuality) {
    using (MemoryStream ms = new MemoryStream(64 * 1024)) {
      ImageCodecInfo codec = GetJpegCodec();
      if (codec != null) {
        using (EncoderParameters ep = new EncoderParameters(1)) {
          ep.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, jpegQuality);
          bmp.Save(ms, codec, ep);
        }
      } else {
        bmp.Save(ms, ImageFormat.Jpeg);
      }
      return "data:image/jpeg;base64," + Convert.ToBase64String(ms.ToArray());
    }
  }

  private static void DrawCursorCrosshair(Graphics g, int cx, int cy, int limW, int limH) {
    if (cx < 0 || cx >= limW || cy < 0 || cy >= limH) return;
    g.SmoothingMode = SmoothingMode.AntiAlias;
    using (Pen whitePen = new Pen(Color.White, 3.0f)) {
      g.DrawEllipse(whitePen, cx - 10, cy - 10, 20, 20);
    }
    using (Pen redPen = new Pen(Color.FromArgb(239, 68, 68), 2.0f)) {
      g.DrawEllipse(redPen, cx - 8, cy - 8, 16, 16);
      g.DrawLine(redPen, cx - 13, cy, cx + 13, cy);
      g.DrawLine(redPen, cx, cy - 13, cx, cy + 13);
    }
    using (SolidBrush redBrush = new SolidBrush(Color.FromArgb(239, 68, 68))) {
      g.FillEllipse(redBrush, cx - 2, cy - 2, 5, 5);
    }
  }

  private static void DrawUiMarkTags(Graphics g, SkydiveUiMark[] marks, int dstW, int dstH) {
    if (marks == null || marks.Length == 0) return;
    g.SmoothingMode = SmoothingMode.AntiAlias;
    using (Font tagFont = new Font("Segoe UI", 8.0f, FontStyle.Bold, GraphicsUnit.Pixel))
    using (SolidBrush bgBrush = new SolidBrush(Color.FromArgb(235, 250, 204, 21)))
    using (SolidBrush fgBrush = new SolidBrush(Color.FromArgb(15, 23, 42)))
    using (Pen borderPen = new Pen(Color.FromArgb(15, 23, 42), 1.2f)) {
      for (int i = 0; i < marks.Length; i++) {
        SkydiveUiMark mk = marks[i];
        int mx = (mk.NormX * dstW) / 1000;
        int my = (mk.NormY * dstH) / 1000;
        string lbl = "#" + mk.Id.ToString();
        int bw = lbl.Length >= 3 ? 23 : 18;
        int bh = 13;
        int bx = Math.Max(1, Math.Min(dstW - bw - 2, mx - (bw >> 1)));
        int by = Math.Max(1, Math.Min(dstH - bh - 2, my - bh - 3));
        Rectangle tagRect = new Rectangle(bx, by, bw, bh);
        g.FillRectangle(bgBrush, tagRect);
        g.DrawRectangle(borderPen, tagRect);
        g.DrawString(lbl, tagFont, fgBrush, bx + 1, by + 1);
      }
    }
  }

  public SkydiveScreenFrame ConsumePrewarmedOrCapture(
    bool includeMarks,
    bool includeFocusCrop,
    int maxAgeMs = 120
  ) {
    using (new PhysicalPixelsScope()) {
      SkydiveScreenFrame frame = new SkydiveScreenFrame();
      SkydiveFocusDiag focus = GetForegroundWindowMeta();
      frame.Focus = focus;

      byte[] rawBgr = null;
      byte[] curLuma = null;
      ulong sigHash = 0UL;
      int w = 0;
      int h = 0;
      int monX = focus.MonitorX;
      int monY = focus.MonitorY;
      int curX = 0;
      int curY = 0;
      long capturedAtMs = GetUnixTimeMs();
      bool fromRing = false;

      byte[] deltaRawBgr = null;
      int deltaW = 0;
      int deltaH = 0;
      int deltaCurX = 0;
      int deltaCurY = 0;

      long nowTicks = Stopwatch.GetTimestamp();
      lock (_ringLock) {
        if (_ringCount > 0) {
          RawRingSlot latest = _ringSlots[_ringHead];
          if (latest != null && latest.RawBgr != null && latest.Width > 0 && latest.Height > 0) {
            double ageMs = ((double)(nowTicks - latest.StopwatchTicks) * 1000.0) / (double)Stopwatch.Frequency;
            if (ageMs <= maxAgeMs) {
              rawBgr = new byte[latest.RawBgr.Length];
              Buffer.BlockCopy(latest.RawBgr, 0, rawBgr, 0, latest.RawBgr.Length);
              curLuma = new byte[SIG_LEN];
              Buffer.BlockCopy(latest.Luma256x160, 0, curLuma, 0, SIG_LEN);
              sigHash = latest.Hash64;
              w = latest.Width;
              h = latest.Height;
              monX = latest.MonitorX;
              monY = latest.MonitorY;
              curX = latest.CursorX;
              curY = latest.CursorY;
              capturedAtMs = latest.CapturedAtMs;
              fromRing = true;

              if (_ringCount >= 3) {
                int backSteps = Math.Min(5, _ringCount - 1);
                int olderIdx = (_ringHead - backSteps + RING_SIZE) & (RING_SIZE - 1);
                RawRingSlot older = _ringSlots[olderIdx];
                if (older != null && older.RawBgr != null && older.Width == w && older.Height == h &&
                    ComputeLumaMad(older.Luma256x160, latest.Luma256x160) >= 3.0) {
                  deltaRawBgr = new byte[older.RawBgr.Length];
                  Buffer.BlockCopy(older.RawBgr, 0, deltaRawBgr, 0, older.RawBgr.Length);
                  deltaW = older.Width;
                  deltaH = older.Height;
                  deltaCurX = older.CursorX;
                  deltaCurY = older.CursorY;
                }
              }
            }
          }
        }
      }

      if (!fromRing) {
        Rectangle monBounds = new Rectangle(focus.MonitorX, focus.MonitorY, Math.Max(320, focus.MonitorW), Math.Max(240, focus.MonitorH));
        w = monBounds.Width;
        h = monBounds.Height;
        monX = monBounds.Left;
        monY = monBounds.Top;
        rawBgr = new byte[w * h * 3];
        bool ok = _fgCapturer.CaptureBgr24(monX, monY, w, h, rawBgr, w * 3);
        if (!ok) {
          frame.ObservationId = Interlocked.Increment(ref _observationSeq);
          frame.CapturedAtMs = GetUnixTimeMs();
          return frame;
        }
        curLuma = new byte[SIG_LEN];
        ComputeFrameSignature256x160Into(rawBgr, w, h, w * 3, curLuma, out sigHash);
        POINT pt;
        if (GetCursorPos(out pt)) {
          curX = Math.Max(0, Math.Min(w - 1, pt.X - monX));
          curY = Math.Max(0, Math.Min(h - 1, pt.Y - monY));
        } else {
          curX = w >> 1;
          curY = h >> 1;
        }
        capturedAtMs = GetUnixTimeMs();
      }

      int dirtyX, dirtyY, dirtyW, dirtyH;
      lock (_obsLock) {
        if (_lastObservedLuma != null && _lastObservedW == w && _lastObservedH == h) {
          ComputeLumaDirtyRect(_lastObservedLuma, curLuma, w, h, out dirtyX, out dirtyY, out dirtyW, out dirtyH);
        } else {
          dirtyX = 0;
          dirtyY = 0;
          dirtyW = w;
          dirtyH = h;
        }
        _lastObservedLuma = curLuma;
        _lastObservedW = w;
        _lastObservedH = h;
      }

      SkydiveUiMark[] marks = includeMarks
        ? CollectForegroundUiMarks(focus.Hwnd, 40, 6, 140)
        : new SkydiveUiMark[0];

      int dstW = w > 1152 ? 1152 : w;
      int dstH = Math.Max(180, (int)Math.Round(((double)h * (double)dstW) / (double)w));

      using (Bitmap nativeBmp = CreateBitmapFromBgr24(rawBgr, w, h)) {
        // Optional Focus Crop 1:1 from native resolution BEFORE downscaling
        if (includeFocusCrop) {
          try {
            Rectangle cropRect = Rectangle.Empty;
            string cropLabel = "";
            if (focus.Hwnd != IntPtr.Zero) {
              RECT wr;
              if (GetWindowRect(focus.Hwnd, out wr)) {
                Rectangle winRel = new Rectangle(wr.Left - monX, wr.Top - monY, wr.Right - wr.Left, wr.Bottom - wr.Top);
                winRel.Intersect(new Rectangle(0, 0, w, h));
                if (winRel.Width >= 200 && winRel.Height >= 140 &&
                    ((long)winRel.Width * (long)winRel.Height) < ((long)w * (long)h * 78L) / 100L) {
                  cropRect = winRel;
                  int nx0 = (cropRect.Left * 1000) / w;
                  int ny0 = (cropRect.Top * 1000) / h;
                  int nx1 = (cropRect.Right * 1000) / w;
                  int ny1 = (cropRect.Bottom * 1000) / h;
                  string shortTitle = focus.Title.Length > 48 ? focus.Title.Substring(0, 48) : focus.Title;
                  cropLabel = string.Format("Active window '{0}' [x:{1}..{2}, y:{3}..{4}]", shortTitle, nx0, nx1, ny0, ny1);
                }
              }
            }
            if (cropRect.IsEmpty && w > 1366) {
              int cw = Math.Min(840, w);
              int ch = Math.Min(480, h);
              int cx0 = Math.Max(0, Math.Min(w - cw, curX - (cw >> 1)));
              int cy0 = Math.Max(0, Math.Min(h - ch, curY - (ch >> 1)));
              cropRect = new Rectangle(cx0, cy0, cw, ch);
              cropLabel = string.Format(
                "Focus crop 1:1 around cursor [x:{0}..{1}, y:{2}..{3}]",
                (cx0 * 1000) / w, ((cx0 + cw) * 1000) / w,
                (cy0 * 1000) / h, ((cy0 + ch) * 1000) / h
              );
            }
            if (!cropRect.IsEmpty && cropRect.Width >= 120 && cropRect.Height >= 100) {
              int outCw = cropRect.Width > 920 ? 920 : cropRect.Width;
              int outCh = Math.Max(100, (int)Math.Round(((double)cropRect.Height * (double)outCw) / (double)cropRect.Width));
              using (Bitmap cropBmp = new Bitmap(outCw, outCh, PixelFormat.Format24bppRgb)) {
                using (Graphics gCrop = Graphics.FromImage(cropBmp)) {
                  gCrop.InterpolationMode = InterpolationMode.HighQualityBilinear;
                  gCrop.DrawImage(nativeBmp, new Rectangle(0, 0, outCw, outCh), cropRect, GraphicsUnit.Pixel);
                  if (curX >= cropRect.Left && curX < cropRect.Right && curY >= cropRect.Top && curY < cropRect.Bottom) {
                    int relCx = ((curX - cropRect.Left) * outCw) / Math.Max(1, cropRect.Width);
                    int relCy = ((curY - cropRect.Top) * outCh) / Math.Max(1, cropRect.Height);
                    DrawCursorCrosshair(gCrop, relCx, relCy, outCw, outCh);
                  }
                }
                frame.FocusCropDataUrl = EncodeBitmapToJpegDataUrl(cropBmp, 76L);
                frame.FocusCropLabel = cropLabel;
              }
            }
          } catch {
          }
        }

        // Main Frame (lazy JPEG Q=64 + cursor crosshair + [#ID] UIA tags)
        using (Bitmap scaled = new Bitmap(dstW, dstH, PixelFormat.Format24bppRgb)) {
          using (Graphics gScaled = Graphics.FromImage(scaled)) {
            gScaled.InterpolationMode = InterpolationMode.Bilinear;
            gScaled.CompositingQuality = CompositingQuality.HighSpeed;
            gScaled.PixelOffsetMode = PixelOffsetMode.HighSpeed;
            gScaled.DrawImage(nativeBmp, 0, 0, dstW, dstH);

            int scX = (curX * dstW) / Math.Max(1, w);
            int scY = (curY * dstH) / Math.Max(1, h);
            DrawCursorCrosshair(gScaled, scX, scY, dstW, dstH);

            if (includeMarks && marks.Length > 0) {
              DrawUiMarkTags(gScaled, marks, dstW, dstH);
            }
          }
          frame.FrameDataUrl = EncodeBitmapToJpegDataUrl(scaled, 64L);
        }
      }

      // Optional Motion Delta Frame (lazy JPEG Q=58)
      if (deltaRawBgr != null && deltaW > 0 && deltaH > 0) {
        try {
          using (Bitmap deltaNative = CreateBitmapFromBgr24(deltaRawBgr, deltaW, deltaH))
          using (Bitmap deltaScaled = new Bitmap(dstW, dstH, PixelFormat.Format24bppRgb)) {
            using (Graphics gDelta = Graphics.FromImage(deltaScaled)) {
              gDelta.InterpolationMode = InterpolationMode.Bilinear;
              gDelta.CompositingQuality = CompositingQuality.HighSpeed;
              gDelta.PixelOffsetMode = PixelOffsetMode.HighSpeed;
              gDelta.DrawImage(deltaNative, 0, 0, dstW, dstH);
              int dscX = (deltaCurX * dstW) / Math.Max(1, deltaW);
              int dscY = (deltaCurY * dstH) / Math.Max(1, deltaH);
              DrawCursorCrosshair(gDelta, dscX, dscY, dstW, dstH);
            }
            frame.MotionDeltaDataUrl = EncodeBitmapToJpegDataUrl(deltaScaled, 58L);
          }
        } catch {
        }
      }

      frame.ObservationId = Interlocked.Increment(ref _observationSeq);
      frame.SigHash64 = sigHash;
      frame.DirtyX = dirtyX;
      frame.DirtyY = dirtyY;
      frame.DirtyW = dirtyW;
      frame.DirtyH = dirtyH;
      frame.Marks = marks;
      frame.CapturedAtMs = capturedAtMs;
      frame.FromRing = fromRing;
      frame.RawBgr = rawBgr;
      frame.RawW = w;
      frame.RawH = h;
      return frame;
    }
  }

  public void Dispose() {
    if (Interlocked.Exchange(ref _disposed, 1) != 0) return;
    StopVideoStream();
    try { _bgCapturer.Dispose(); } catch { }
    try { _fgCapturer.Dispose(); } catch { }
    GC.SuppressFinalize(this);
  }
}

// ============================================================================
// 6. SkydiveInputEngine - SendInput, 60Hz Glide, LL Hook, Async Plan, Launcher
// ============================================================================
public sealed class SkydiveInputEngine : IDisposable {
  public const uint SKYDIVE_MARKER = 0x534B5944u;

  private const uint INPUT_MOUSE = 0u;
  private const uint INPUT_KEYBOARD = 1u;

  private const uint MOUSEEVENTF_MOVE = 0x0001u;
  private const uint MOUSEEVENTF_LEFTDOWN = 0x0002u;
  private const uint MOUSEEVENTF_LEFTUP = 0x0004u;
  private const uint MOUSEEVENTF_RIGHTDOWN = 0x0008u;
  private const uint MOUSEEVENTF_RIGHTUP = 0x0010u;
  private const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020u;
  private const uint MOUSEEVENTF_MIDDLEUP = 0x0040u;
  private const uint MOUSEEVENTF_WHEEL = 0x0800u;
  private const uint MOUSEEVENTF_VIRTUALDESK = 0x4000u;
  private const uint MOUSEEVENTF_ABSOLUTE = 0x8000u;

  private const uint KEYEVENTF_EXTENDEDKEY = 0x0001u;
  private const uint KEYEVENTF_KEYUP = 0x0002u;
  private const uint KEYEVENTF_UNICODE = 0x0004u;
  private const uint MAPVK_VK_TO_VSC_EX = 4u;

  private const int SM_XVIRTUALSCREEN = 76;
  private const int SM_YVIRTUALSCREEN = 77;
  private const int SM_CXVIRTUALSCREEN = 78;
  private const int SM_CYVIRTUALSCREEN = 79;

  private const int WH_KEYBOARD_LL = 13;
  private const int WH_MOUSE_LL = 14;
  private const uint LLMHF_INJECTED = 0x00000001u;
  private const uint LLMHF_LOWER_IL_INJECTED = 0x00000002u;
  private const uint LLKHF_LOWER_IL_INJECTED = 0x00000002u;
  private const uint LLKHF_INJECTED = 0x00000010u;

  private const int WM_KEYDOWN = 0x0100;
  private const int WM_KEYUP = 0x0101;
  private const int WM_SYSKEYDOWN = 0x0104;
  private const int WM_SYSKEYUP = 0x0105;
  private const int WM_MOUSEMOVE = 0x0200;
  private const int WM_LBUTTONDOWN = 0x0201;
  private const int WM_RBUTTONDOWN = 0x0204;
  private const int WM_MBUTTONDOWN = 0x0207;
  private const int WM_MOUSEWHEEL = 0x020A;
  private const int WM_MOUSEHWHEEL = 0x020E;
  private const uint WM_QUIT = 0x0012u;

  private const int SW_SHOW = 5;
  private const int SW_RESTORE = 9;
  private const int ASFW_ANY = -1;
  private const uint DOUBLE_ESC_WINDOW_MS = 350u;
  private const int MOUSE_DEADBAND_SQ = 36; // > 6px

  [StructLayout(LayoutKind.Sequential)]
  private struct INPUT {
    public uint type;
    public InputUnion U;
  }

  [StructLayout(LayoutKind.Explicit)]
  private struct InputUnion {
    [FieldOffset(0)] public MOUSEINPUT mi;
    [FieldOffset(0)] public KEYBDINPUT ki;
    [FieldOffset(0)] public HARDWAREINPUT hi;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct MOUSEINPUT {
    public int dx;
    public int dy;
    public uint mouseData;
    public uint dwFlags;
    public uint time;
    public UIntPtr dwExtraInfo;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct KEYBDINPUT {
    public ushort wVk;
    public ushort wScan;
    public uint dwFlags;
    public uint time;
    public UIntPtr dwExtraInfo;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct HARDWAREINPUT {
    public uint uMsg;
    public ushort wParamL;
    public ushort wParamH;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct POINT {
    public int X;
    public int Y;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct MSG {
    public IntPtr hwnd;
    public uint message;
    public UIntPtr wParam;
    public IntPtr lParam;
    public uint time;
    public POINT pt;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct MSLLHOOKSTRUCT {
    public POINT pt;
    public uint mouseData;
    public uint flags;
    public uint time;
    public UIntPtr dwExtraInfo;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct KBDLLHOOKSTRUCT {
    public uint vkCode;
    public uint scanCode;
    public uint flags;
    public uint time;
    public UIntPtr dwExtraInfo;
  }

  private delegate IntPtr LowLevelHookProc(int nCode, IntPtr wParam, IntPtr lParam);
  private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

  [DllImport("user32.dll", SetLastError = true)]
  private static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

  [DllImport("user32.dll")]
  private static extern bool GetCursorPos(out POINT lpPoint);

  [DllImport("user32.dll")]
  private static extern int GetSystemMetrics(int nIndex);

  [DllImport("user32.dll")]
  private static extern IntPtr GetForegroundWindow();

  [DllImport("user32.dll")]
  private static extern bool SetForegroundWindow(IntPtr hWnd);

  [DllImport("user32.dll")]
  private static extern bool AllowSetForegroundWindow(int dwProcessId);

  [DllImport("user32.dll")]
  private static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);

  [DllImport("user32.dll")]
  private static extern bool IsIconic(IntPtr hWnd);

  [DllImport("user32.dll")]
  private static extern bool IsWindowVisible(IntPtr hWnd);

  [DllImport("user32.dll")]
  private static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

  [DllImport("user32.dll")]
  private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

  [DllImport("user32.dll")]
  private static extern IntPtr GetKeyboardLayout(uint idThread);

  [DllImport("user32.dll")]
  private static extern uint MapVirtualKeyEx(uint uCode, uint uMapType, IntPtr dwhkl);

  [DllImport("user32.dll")]
  private static extern short GetAsyncKeyState(int vKey);

  [DllImport("user32.dll", SetLastError = true)]
  private static extern IntPtr SetWindowsHookEx(int idHook, LowLevelHookProc lpfn, IntPtr hMod, uint dwThreadId);

  [DllImport("user32.dll", SetLastError = true)]
  private static extern bool UnhookWindowsHookEx(IntPtr hhk);

  [DllImport("user32.dll")]
  private static extern IntPtr CallNextHookEx(IntPtr hhk, int nCode, IntPtr wParam, IntPtr lParam);

  [DllImport("user32.dll")]
  private static extern int GetMessage(out MSG lpMsg, IntPtr hWnd, uint wMsgFilterMin, uint wMsgFilterMax);

  [DllImport("user32.dll")]
  private static extern bool TranslateMessage(ref MSG lpMsg);

  [DllImport("user32.dll")]
  private static extern IntPtr DispatchMessage(ref MSG lpMsg);

  [DllImport("user32.dll", SetLastError = true)]
  private static extern bool PostThreadMessage(uint idThread, uint Msg, UIntPtr wParam, IntPtr lParam);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
  private static extern IntPtr GetModuleHandle(string lpModuleName);

  [DllImport("kernel32.dll")]
  private static extern uint GetCurrentThreadId();

  [DllImport("kernel32.dll")]
  private static extern uint GetTickCount();

  private struct HeldInput {
    public bool IsMouse;
    public uint MouseUpFlag;
    public ushort Vk;
    public ushort Scan;
    public bool Extended;
  }

  private static readonly Mutex _clipboardMutex = new Mutex(false);
  private static readonly object _startAppsCacheLock = new object();
  private static readonly Dictionary<string, string> _startAppsCache = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);

  private readonly object _heldLock = new object();
  private readonly List<HeldInput> _heldInputs = new List<HeldInput>();
  private readonly object _planLock = new object();

  private readonly object _hookLock = new object();
  private Thread _hookThread = null;
  private uint _hookThreadId = 0;
  private IntPtr _mouseHook = IntPtr.Zero;
  private IntPtr _kbdHook = IntPtr.Zero;
  private LowLevelHookProc _mouseProc = null;
  private LowLevelHookProc _kbdProc = null;
  private int _hookRunning = 0;
  private int _disposed = 0;

  // Hook state (accessed on hook thread only)
  private bool _hasLastMouse = false;
  private int _lastMouseX = 0;
  private int _lastMouseY = 0;
  private bool _escHeld = false;
  private bool _hasLastEsc = false;
  private uint _lastEscTimestamp = 0;

  public event Action OnPhysicalCtrlEnter;

  public bool IsHookActive {
    get { return Interlocked.CompareExchange(ref _hookRunning, 0, 0) != 0; }
  }

  private static long GetUnixTimeMs() {
    return (DateTime.UtcNow.Ticks - 621355968000000000L) / 10000L;
  }

  private static bool IsEpochValid(long expectedEpoch) {
    return expectedEpoch == 0 || SkydiveExecutionState.CurrentEpoch == expectedEpoch;
  }

  // ---- 16-Bit Virtual Desktop Pixel-Center Math ----
  private static void ComputeVirtualDesktopAbs(int screenX, int screenY, out int absX, out int absY) {
    int vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
    int vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
    int vw = Math.Max(1, GetSystemMetrics(SM_CXVIRTUALSCREEN));
    int vh = Math.Max(1, GetSystemMetrics(SM_CYVIRTUALSCREEN));

    double nx = (((double)(screenX - vx) + 0.5) * 65536.0) / (double)vw;
    double ny = (((double)(screenY - vy) + 0.5) * 65536.0) / (double)vh;

    int ax = (int)Math.Floor(nx);
    int ay = (int)Math.Floor(ny);
    if (ax < 0) ax = 0; else if (ax > 65535) ax = 65535;
    if (ay < 0) ay = 0; else if (ay > 65535) ay = 65535;
    absX = ax;
    absY = ay;
  }

  private static void SendRawInputs(INPUT[] inputs) {
    if (inputs == null || inputs.Length == 0) return;
    SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT)));
  }

  public void SendAbsoluteMove(int screenX, int screenY) {
    using (new PhysicalPixelsScope()) {
      int absX, absY;
      ComputeVirtualDesktopAbs(screenX, screenY, out absX, out absY);
      INPUT[] arr = new INPUT[1];
      arr[0].type = INPUT_MOUSE;
      arr[0].U.mi.dx = absX;
      arr[0].U.mi.dy = absY;
      arr[0].U.mi.mouseData = 0u;
      arr[0].U.mi.dwFlags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
      arr[0].U.mi.time = 0u;
      arr[0].U.mi.dwExtraInfo = new UIntPtr(SKYDIVE_MARKER);
      SendRawInputs(arr);
    }
  }

  private static void ResolveMouseButtonFlags(string button, out uint downFlag, out uint upFlag) {
    string btn = (button ?? "left").Trim().ToLowerInvariant();
    if (btn == "right") {
      downFlag = MOUSEEVENTF_RIGHTDOWN;
      upFlag = MOUSEEVENTF_RIGHTUP;
    } else if (btn == "middle") {
      downFlag = MOUSEEVENTF_MIDDLEDOWN;
      upFlag = MOUSEEVENTF_MIDDLEUP;
    } else {
      downFlag = MOUSEEVENTF_LEFTDOWN;
      upFlag = MOUSEEVENTF_LEFTUP;
    }
  }

  private void PushHeldMouse(uint upFlag) {
    lock (_heldLock) {
      HeldInput h = new HeldInput();
      h.IsMouse = true;
      h.MouseUpFlag = upFlag;
      _heldInputs.Add(h);
    }
  }

  private void RemoveHeldMouse(uint upFlag) {
    lock (_heldLock) {
      for (int i = _heldInputs.Count - 1; i >= 0; i--) {
        if (_heldInputs[i].IsMouse && _heldInputs[i].MouseUpFlag == upFlag) {
          _heldInputs.RemoveAt(i);
          break;
        }
      }
    }
  }

  private void PushHeldKey(ushort vk, ushort scan, bool ext) {
    lock (_heldLock) {
      HeldInput h = new HeldInput();
      h.IsMouse = false;
      h.Vk = vk;
      h.Scan = scan;
      h.Extended = ext;
      _heldInputs.Add(h);
    }
  }

  private void RemoveHeldKey(ushort vk) {
    lock (_heldLock) {
      for (int i = _heldInputs.Count - 1; i >= 0; i--) {
        if (!_heldInputs[i].IsMouse && _heldInputs[i].Vk == vk) {
          _heldInputs.RemoveAt(i);
          break;
        }
      }
    }
  }

  public void ReleaseAllInputs() {
    List<HeldInput> toRelease = null;
    lock (_heldLock) {
      if (_heldInputs.Count == 0) return;
      toRelease = new List<HeldInput>(_heldInputs.Count);
      for (int i = _heldInputs.Count - 1; i >= 0; i--) {
        toRelease.Add(_heldInputs[i]); // Strict LIFO order
      }
      _heldInputs.Clear();
    }

    INPUT[] batch = new INPUT[toRelease.Count];
    for (int i = 0; i < toRelease.Count; i++) {
      HeldInput item = toRelease[i];
      if (item.IsMouse) {
        batch[i].type = INPUT_MOUSE;
        batch[i].U.mi.dwFlags = item.MouseUpFlag;
        batch[i].U.mi.dwExtraInfo = new UIntPtr(SKYDIVE_MARKER);
      } else {
        batch[i].type = INPUT_KEYBOARD;
        batch[i].U.ki.wVk = item.Vk;
        batch[i].U.ki.wScan = item.Scan;
        batch[i].U.ki.dwFlags = KEYEVENTF_KEYUP | (item.Extended ? KEYEVENTF_EXTENDEDKEY : 0u);
        batch[i].U.ki.dwExtraInfo = new UIntPtr(SKYDIVE_MARKER);
      }
    }
    SendRawInputs(batch);
  }

  public void SendMouseDown(string button = "left") {
    uint downFlag, upFlag;
    ResolveMouseButtonFlags(button, out downFlag, out upFlag);
    PushHeldMouse(upFlag);
    INPUT[] arr = new INPUT[1];
    arr[0].type = INPUT_MOUSE;
    arr[0].U.mi.dwFlags = downFlag;
    arr[0].U.mi.time = GetTickCount();
    arr[0].U.mi.dwExtraInfo = new UIntPtr(SKYDIVE_MARKER);
    SendRawInputs(arr);
  }

  public void SendMouseUp(string button = "left") {
    uint downFlag, upFlag;
    ResolveMouseButtonFlags(button, out downFlag, out upFlag);
    INPUT[] arr = new INPUT[1];
    arr[0].type = INPUT_MOUSE;
    arr[0].U.mi.dwFlags = upFlag;
    arr[0].U.mi.time = GetTickCount();
    arr[0].U.mi.dwExtraInfo = new UIntPtr(SKYDIVE_MARKER);
    SendRawInputs(arr);
    RemoveHeldMouse(upFlag);
  }

  public bool ClickAt(int targetX, int targetY, string button = "left", int clicks = 1, string pacing = "standard", long expectedEpoch = 0) {
    if (!GlideTo(targetX, targetY, pacing, expectedEpoch)) return false;
    uint downFlag, upFlag;
    ResolveMouseButtonFlags(button, out downFlag, out upFlag);
    int count = Math.Max(1, Math.Min(3, clicks));
    uint baseTime = GetTickCount();

    for (int i = 0; i < count; i++) {
      if (!IsEpochValid(expectedEpoch)) return false;
      uint tDown = unchecked(baseTime + (uint)(i * 60));
      uint tUp = unchecked(tDown + 10u);

      PushHeldMouse(upFlag);
      INPUT[] downIn = new INPUT[1];
      downIn[0].type = INPUT_MOUSE;
      downIn[0].U.mi.dwFlags = downFlag;
      downIn[0].U.mi.time = tDown;
      downIn[0].U.mi.dwExtraInfo = new UIntPtr(SKYDIVE_MARKER);
      SendRawInputs(downIn);

      Thread.Sleep(16);
      if (!IsEpochValid(expectedEpoch)) {
        ReleaseAllInputs();
        return false;
      }

      INPUT[] upIn = new INPUT[1];
      upIn[0].type = INPUT_MOUSE;
      upIn[0].U.mi.dwFlags = upFlag;
      upIn[0].U.mi.time = tUp;
      upIn[0].U.mi.dwExtraInfo = new UIntPtr(SKYDIVE_MARKER);
      SendRawInputs(upIn);
      RemoveHeldMouse(upFlag);

      if (i + 1 < count) {
        Thread.Sleep(35);
      }
    }
    return true;
  }

  public void SendMouseWheel(int deltaNotches) {
    int notches = Math.Max(-30, Math.Min(30, deltaNotches));
    if (notches == 0) notches = -4;
    INPUT[] arr = new INPUT[1];
    arr[0].type = INPUT_MOUSE;
    arr[0].U.mi.dwFlags = MOUSEEVENTF_WHEEL;
    arr[0].U.mi.mouseData = unchecked((uint)(notches * 120));
    arr[0].U.mi.time = GetTickCount();
    arr[0].U.mi.dwExtraInfo = new UIntPtr(SKYDIVE_MARKER);
    SendRawInputs(arr);
  }

  // ---- Foreground Keyboard Layout Scancode + Win11 KEYEVENTF_EXTENDEDKEY Fix ----
  private static void ResolveScancodeAndExtended(ushort vk, out ushort scan, out bool extended) {
    IntPtr hFg = GetForegroundWindow();
    uint dummyPid = 0;
    uint fgTid = hFg != IntPtr.Zero ? GetWindowThreadProcessId(hFg, out dummyPid) : 0;
    IntPtr hkl = GetKeyboardLayout(fgTid);
    uint mapped = MapVirtualKeyEx((uint)vk, MAPVK_VK_TO_VSC_EX, hkl);
    scan = (ushort)(mapped & 0xFFu);

    uint prefix = (mapped >> 8) & 0xFFu;
    extended = (vk >= 0x21 && vk <= 0x28) ||
               vk == 0x2C || vk == 0x2D || vk == 0x2E ||
               vk == 0x5B || vk == 0x5C || vk == 0x5D ||
               vk == 0xA3 || vk == 0xA5 ||
               (vk >= 0xAD && vk <= 0xB3) ||
               prefix == 0xE0u || prefix == 0xE1u;
  }

  public void SendKeyDown(ushort vk) {
    ushort scan;
    bool ext;
    ResolveScancodeAndExtended(vk, out scan, out ext);
    PushHeldKey(vk, scan, ext);
    INPUT[] arr = new INPUT[1];
    arr[0].type = INPUT_KEYBOARD;
    arr[0].U.ki.wVk = vk;
    arr[0].U.ki.wScan = scan;
    arr[0].U.ki.dwFlags = ext ? KEYEVENTF_EXTENDEDKEY : 0u;
    arr[0].U.ki.dwExtraInfo = new UIntPtr(SKYDIVE_MARKER);
    SendRawInputs(arr);
  }

  public void SendKeyUp(ushort vk) {
    ushort scan;
    bool ext;
    ResolveScancodeAndExtended(vk, out scan, out ext);
    INPUT[] arr = new INPUT[1];
    arr[0].type = INPUT_KEYBOARD;
    arr[0].U.ki.wVk = vk;
    arr[0].U.ki.wScan = scan;
    arr[0].U.ki.dwFlags = KEYEVENTF_KEYUP | (ext ? KEYEVENTF_EXTENDEDKEY : 0u);
    arr[0].U.ki.dwExtraInfo = new UIntPtr(SKYDIVE_MARKER);
    SendRawInputs(arr);
    RemoveHeldKey(vk);
  }

  private static ushort ResolveVirtualKeyToken(string token) {
    if (string.IsNullOrEmpty(token)) return 0;
    string t = token.Trim().ToLowerInvariant();
    switch (t) {
      case "enter": case "return": return 0x0D;
      case "esc": case "escape": return 0x1B;
      case "tab": return 0x09;
      case "space": case "spacebar": return 0x20;
      case "backspace": case "bksp": return 0x08;
      case "delete": case "del": return 0x2E;
      case "insert": case "ins": return 0x2D;
      case "up": case "arrowup": return 0x26;
      case "down": case "arrowdown": return 0x28;
      case "left": case "arrowleft": return 0x25;
      case "right": case "arrowright": return 0x27;
      case "home": return 0x24;
      case "end": return 0x23;
      case "pageup": case "pgup": return 0x21;
      case "pagedown": case "pgdn": return 0x22;
      case "win": case "lwin": case "windows": case "meta": case "cmd": return 0x5B;
      case "rwin": return 0x5C;
      case "ralt": case "altgr": return 0xA5;
      case "printscreen": case "prtsc": return 0x2C;
      case "volume_mute": case "volumemute": case "mute": return 0xAD;
      case "volume_down": case "volumedown": return 0xAE;
      case "volume_up": case "volumeup": return 0xAF;
      case "media_next": case "medianext": return 0xB0;
      case "media_prev": case "mediaprev": return 0xB1;
      case "media_stop": case "mediastop": return 0xB2;
      case "media_play_pause": case "mediaplaypause": case "playpause": return 0xB3;
      case "f1": return 0x70;
      case "f2": return 0x71;
      case "f3": return 0x72;
      case "f4": return 0x73;
      case "f5": return 0x74;
      case "f6": return 0x75;
      case "f7": return 0x76;
      case "f8": return 0x77;
      case "f9": return 0x78;
      case "f10": return 0x79;
      case "f11": return 0x7A;
      case "f12": return 0x7B;
      case "-": case "minus": return 0xBD;
      case "=": case "plus": return 0xBB;
      case "[": return 0xDB;
      case "]": return 0xDD;
      case "\\": return 0xDC;
      case ";": return 0xBA;
      case "'": return 0xDE;
      case ",": return 0xBC;
      case ".": return 0xBE;
      case "/": return 0xBF;
      case "`": case "~": return 0xC0;
    }
    if (t.Length == 1) {
      char ch = t[0];
      if (ch >= 'a' && ch <= 'z') return (ushort)('A' + (ch - 'a'));
      if (ch >= '0' && ch <= '9') return (ushort)ch;
    }
    return 0;
  }

  public bool SendKeyChord(string chord, long expectedEpoch = 0) {
    if (string.IsNullOrWhiteSpace(chord)) return false;
    if (!IsEpochValid(expectedEpoch)) return false;

    string[] parts = chord.Split(new char[] { '+' }, StringSplitOptions.RemoveEmptyEntries);
    List<ushort> mods = new List<ushort>();
    ushort mainVk = 0;

    for (int i = 0; i < parts.Length; i++) {
      string p = parts[i].Trim().ToLowerInvariant();
      if (p == "ctrl" || p == "control") { mods.Add(0x11); }
      else if (p == "shift") { mods.Add(0x10); }
      else if (p == "alt" || p == "menu") { mods.Add(0x12); }
      else if (p == "ralt" || p == "altgr") { mods.Add(0xA5); }
      else if (p == "win" || p == "lwin" || p == "windows" || p == "meta" || p == "cmd") { mods.Add(0x5B); }
      else {
        ushort vk = ResolveVirtualKeyToken(p);
        if (vk != 0) mainVk = vk;
      }
    }

    if (mods.Count == 0 && mainVk == 0) return false;

    try {
      for (int i = 0; i < mods.Count; i++) {
        if (!IsEpochValid(expectedEpoch)) { ReleaseAllInputs(); return false; }
        SendKeyDown(mods[i]);
      }
      if (mainVk != 0) {
        if (!IsEpochValid(expectedEpoch)) { ReleaseAllInputs(); return false; }
        SendKeyDown(mainVk);
        Thread.Sleep(24);
        SendKeyUp(mainVk);
      } else {
        Thread.Sleep(24);
      }
      for (int i = mods.Count - 1; i >= 0; i--) {
        SendKeyUp(mods[i]);
      }
      return true;
    } catch {
      ReleaseAllInputs();
      return false;
    }
  }

  // ---- SendUnicodeText (KEYEVENTF_UNICODE 15ms/char <= 40 chars; STA Mutex Clipboard > 40 chars) ----
  public bool SendUnicodeText(string text, long expectedEpoch = 0) {
    if (string.IsNullOrEmpty(text)) return true;
    if (!IsEpochValid(expectedEpoch)) return false;

    if (text.Length <= 40) {
      for (int i = 0; i < text.Length; i++) {
        if (!IsEpochValid(expectedEpoch)) return false;
        char ch = text[i];
        if (ch == '\r') {
          if (i + 1 < text.Length && text[i + 1] == '\n') i++;
          SendKeyDown(0x0D);
          Thread.Sleep(12);
          SendKeyUp(0x0D);
          Thread.Sleep(15);
          continue;
        }
        if (ch == '\n') {
          SendKeyDown(0x0D);
          Thread.Sleep(12);
          SendKeyUp(0x0D);
          Thread.Sleep(15);
          continue;
        }
        if (ch == '\t') {
          SendKeyDown(0x09);
          Thread.Sleep(12);
          SendKeyUp(0x09);
          Thread.Sleep(15);
          continue;
        }

        if (char.IsHighSurrogate(ch) && i + 1 < text.Length && char.IsLowSurrogate(text[i + 1])) {
          char low = text[i + 1];
          i++;
          INPUT[] pair = new INPUT[4];
          pair[0].type = INPUT_KEYBOARD;
          pair[0].U.ki.wScan = (ushort)ch;
          pair[0].U.ki.dwFlags = KEYEVENTF_UNICODE;
          pair[0].U.ki.dwExtraInfo = new UIntPtr(SKYDIVE_MARKER);

          pair[1].type = INPUT_KEYBOARD;
          pair[1].U.ki.wScan = (ushort)low;
          pair[1].U.ki.dwFlags = KEYEVENTF_UNICODE;
          pair[1].U.ki.dwExtraInfo = new UIntPtr(SKYDIVE_MARKER);

          pair[2].type = INPUT_KEYBOARD;
          pair[2].U.ki.wScan = (ushort)ch;
          pair[2].U.ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
          pair[2].U.ki.dwExtraInfo = new UIntPtr(SKYDIVE_MARKER);

          pair[3].type = INPUT_KEYBOARD;
          pair[3].U.ki.wScan = (ushort)low;
          pair[3].U.ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
          pair[3].U.ki.dwExtraInfo = new UIntPtr(SKYDIVE_MARKER);

          SendRawInputs(pair);
        } else {
          INPUT[] pair = new INPUT[2];
          pair[0].type = INPUT_KEYBOARD;
          pair[0].U.ki.wScan = (ushort)ch;
          pair[0].U.ki.dwFlags = KEYEVENTF_UNICODE;
          pair[0].U.ki.dwExtraInfo = new UIntPtr(SKYDIVE_MARKER);

          pair[1].type = INPUT_KEYBOARD;
          pair[1].U.ki.wScan = (ushort)ch;
          pair[1].U.ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
          pair[1].U.ki.dwExtraInfo = new UIntPtr(SKYDIVE_MARKER);

          SendRawInputs(pair);
        }

        if (i + 1 < text.Length) {
          Thread.Sleep(15);
        }
      }
      return true;
    }

    // Long text (> 40 chars): STA mutex clipboard paste with save/restore
    bool acquired = false;
    try {
      acquired = _clipboardMutex.WaitOne(2000);
      if (!acquired) return false;
      if (!IsEpochValid(expectedEpoch)) return false;

      string savedText = null;
      bool hadSavedText = false;
      bool setOk = RunOnStaThread(delegate() {
        for (int attempt = 0; attempt < 3; attempt++) {
          try {
            if (Clipboard.ContainsText(TextDataFormat.UnicodeText)) {
              savedText = Clipboard.GetText(TextDataFormat.UnicodeText);
              hadSavedText = true;
            }
            Clipboard.SetText(text, TextDataFormat.UnicodeText);
            return;
          } catch {
            Thread.Sleep(20);
          }
        }
      });

      if (!setOk || !IsEpochValid(expectedEpoch)) return false;
      bool pasted = SendKeyChord("ctrl+v", expectedEpoch);
      if (pasted) {
        Thread.Sleep(110);
      }

      if (hadSavedText && savedText != null) {
        RunOnStaThread(delegate() {
          for (int attempt = 0; attempt < 3; attempt++) {
            try {
              Clipboard.SetText(savedText, TextDataFormat.UnicodeText);
              return;
            } catch {
              Thread.Sleep(20);
            }
          }
        });
      }
      return pasted;
    } catch {
      return false;
    } finally {
      if (acquired) {
        try { _clipboardMutex.ReleaseMutex(); } catch { }
      }
    }
  }

  private static bool RunOnStaThread(Action work) {
    bool completed = false;
    Thread t = new Thread(delegate() {
      try {
        work();
        completed = true;
      } catch {
        completed = false;
      }
    });
    t.SetApartmentState(ApartmentState.STA);
    t.IsBackground = true;
    t.Start();
    if (!t.Join(1800)) return false;
    return completed;
  }

  // ---- 60Hz Stopwatch-Anchored Glide + Calm 300ms/3px Guard ----
  public bool GlideTo(int targetX, int targetY, string pacing = "standard", long expectedEpoch = 0) {
    using (new PhysicalPixelsScope()) {
      if (!IsEpochValid(expectedEpoch)) return false;

      POINT startPt;
      if (!GetCursorPos(out startPt)) {
        startPt.X = targetX;
        startPt.Y = targetY;
      }

      string mode = (pacing ?? "standard").Trim().ToLowerInvariant();
      bool isCalm = mode == "calm";
      bool isFast = mode == "fast";

      double dx = (double)(targetX - startPt.X);
      double dy = (double)(targetY - startPt.Y);
      double dist = Math.Sqrt(dx * dx + dy * dy);

      if (dist >= 1.0) {
        double baseMs = 90.0 + 0.20 * dist;
        if (baseMs < 90.0) baseMs = 90.0;
        else if (baseMs > 220.0) baseMs = 220.0;

        double mult = isFast ? 0.33 : (isCalm ? 1.5 : 1.0);
        double totalMs = baseMs * mult;
        int steps = Math.Max(1, (int)Math.Ceiling(totalMs / 16.6667));

        Stopwatch sw = Stopwatch.StartNew();
        for (int i = 1; i <= steps; i++) {
          if (!IsEpochValid(expectedEpoch)) return false;

          double t = (double)i / (double)steps;
          double eased;
          if (isCalm) {
            eased = t * t * (3.0 - 2.0 * t); // Smoothstep
          } else {
            double inv = 1.0 - t;
            eased = 1.0 - inv * inv; // Ease-Out Quad
          }

          int ix = (i == steps) ? targetX : (int)Math.Round((double)startPt.X + dx * eased);
          int iy = (i == steps) ? targetY : (int)Math.Round((double)startPt.Y + dy * eased);
          SendAbsoluteMove(ix, iy);

          double dueMs = (totalMs * (double)i) / (double)steps;
          while (sw.Elapsed.TotalMilliseconds < dueMs) {
            if (!IsEpochValid(expectedEpoch)) return false;
            int rem = (int)(dueMs - sw.Elapsed.TotalMilliseconds);
            if (rem >= 2) {
              Thread.Sleep(Math.Min(rem, 16));
            } else {
              Thread.Yield();
            }
          }
        }
      } else {
        SendAbsoluteMove(targetX, targetY);
      }

      if (isCalm) {
        Stopwatch dwellSw = Stopwatch.StartNew();
        while (dwellSw.ElapsedMilliseconds < 300) {
          if (!IsEpochValid(expectedEpoch)) return false;
          POINT curPt;
          if (GetCursorPos(out curPt)) {
            int driftX = curPt.X - targetX;
            int driftY = curPt.Y - targetY;
            if ((driftX * driftX + driftY * driftY) >= 9) { // >= 3px drift
              return false;
            }
          }
          Thread.Sleep(16);
        }
      }

      return IsEpochValid(expectedEpoch);
    }
  }

  // ---- Low-Level Physical Takeover Hook (WH_MOUSE_LL + WH_KEYBOARD_LL) ----
  public bool StartPhysicalTakeoverHook() {
    if (Interlocked.CompareExchange(ref _disposed, 0, 0) != 0) return false;
    lock (_hookLock) {
      if (Interlocked.CompareExchange(ref _hookRunning, 1, 0) != 0 &&
          _hookThread != null && _hookThread.IsAlive) {
        return true;
      }

      ManualResetEvent ready = new ManualResetEvent(false);
      bool installedOk = false;

      _mouseProc = new LowLevelHookProc(MouseHookCallback);
      _kbdProc = new LowLevelHookProc(KeyboardHookCallback);

      _hookThread = new Thread(delegate() {
        using (new PhysicalPixelsScope()) {
          _hookThreadId = GetCurrentThreadId();
          IntPtr hMod = GetModuleHandle(null);
          _mouseHook = SetWindowsHookEx(WH_MOUSE_LL, _mouseProc, hMod, 0u);
          _kbdHook = SetWindowsHookEx(WH_KEYBOARD_LL, _kbdProc, hMod, 0u);
          installedOk = (_mouseHook != IntPtr.Zero && _kbdHook != IntPtr.Zero);
          ready.Set();

          if (installedOk) {
            MSG msg;
            while (GetMessage(out msg, IntPtr.Zero, 0u, 0u) > 0) {
              TranslateMessage(ref msg);
              DispatchMessage(ref msg);
            }
          }

          if (_mouseHook != IntPtr.Zero) {
            UnhookWindowsHookEx(_mouseHook);
            _mouseHook = IntPtr.Zero;
          }
          if (_kbdHook != IntPtr.Zero) {
            UnhookWindowsHookEx(_kbdHook);
            _kbdHook = IntPtr.Zero;
          }
          _hookThreadId = 0;
          Interlocked.Exchange(ref _hookRunning, 0);
        }
      });

      _hookThread.IsBackground = true;
      _hookThread.Name = "SkydiveInputHook";
      _hookThread.Start();

      ready.WaitOne(1500);
      ready.Dispose();
      if (!installedOk) {
        StopPhysicalTakeoverHook();
      }
      return installedOk;
    }
  }

  public void StopPhysicalTakeoverHook() {
    Thread t = null;
    uint tid = 0;
    lock (_hookLock) {
      t = _hookThread;
      tid = _hookThreadId;
      _hookThread = null;
    }
    if (tid != 0) {
      try { PostThreadMessage(tid, WM_QUIT, UIntPtr.Zero, IntPtr.Zero); } catch { }
    }
    if (t != null && t.IsAlive && t != Thread.CurrentThread) {
      try { t.Join(1000); } catch { }
    }
    Interlocked.Exchange(ref _hookRunning, 0);
  }

  private void TriggerPhysicalTakeover(string reason) {
    SkydiveExecutionState.BumpEpoch(reason);
    ReleaseAllInputs();
  }

  private IntPtr MouseHookCallback(int nCode, IntPtr wParam, IntPtr lParam) {
    if (nCode >= 0 && lParam != IntPtr.Zero) {
      try {
        MSLLHOOKSTRUCT info = (MSLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(MSLLHOOKSTRUCT));
        bool isSynthetic = ((info.flags & (LLMHF_INJECTED | LLMHF_LOWER_IL_INJECTED)) != 0u) ||
                           (info.dwExtraInfo.ToUInt64() == (ulong)SKYDIVE_MARKER);

        int prevX = _lastMouseX;
        int prevY = _lastMouseY;
        bool hadPrev = _hasLastMouse;
        // Always update coordinates on both synthetic and physical events to prevent false delta jumps
        _lastMouseX = info.pt.X;
        _lastMouseY = info.pt.Y;
        _hasLastMouse = true;

        if (!isSynthetic && SkydiveExecutionState.IsRunning) {
          int msg = wParam.ToInt32();
          if (msg == WM_MOUSEMOVE) {
            if (hadPrev) {
              int dx = info.pt.X - prevX;
              int dy = info.pt.Y - prevY;
              if ((dx * dx + dy * dy) > MOUSE_DEADBAND_SQ) {
                TriggerPhysicalTakeover("mouse_takeover");
              }
            }
          } else if (msg == WM_LBUTTONDOWN || msg == WM_RBUTTONDOWN || msg == WM_MBUTTONDOWN ||
                     msg == WM_MOUSEWHEEL || msg == WM_MOUSEHWHEEL) {
            TriggerPhysicalTakeover("mouse_click_takeover");
          }
        }
      } catch {
      }
    }
    return CallNextHookEx(_mouseHook, nCode, wParam, lParam);
  }

  private IntPtr KeyboardHookCallback(int nCode, IntPtr wParam, IntPtr lParam) {
    if (nCode >= 0 && lParam != IntPtr.Zero) {
      try {
        KBDLLHOOKSTRUCT info = (KBDLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(KBDLLHOOKSTRUCT));
        bool isSynthetic = ((info.flags & (LLKHF_INJECTED | LLKHF_LOWER_IL_INJECTED)) != 0u) ||
                           (info.dwExtraInfo.ToUInt64() == (ulong)SKYDIVE_MARKER);

        if (!isSynthetic) {
          int msg = wParam.ToInt32();
          bool isDown = (msg == WM_KEYDOWN || msg == WM_SYSKEYDOWN);
          bool isUp = (msg == WM_KEYUP || msg == WM_SYSKEYUP);

          if (info.vkCode == 0x1Bu) { // VK_ESCAPE
            if (isUp) {
              _escHeld = false;
            } else if (isDown && !_escHeld) {
              _escHeld = true;
              uint nowTs = info.time;
              uint delta = unchecked(nowTs - _lastEscTimestamp);
              if (_hasLastEsc && delta <= DOUBLE_ESC_WINDOW_MS) {
                _hasLastEsc = false;
                TriggerPhysicalTakeover("terminate");
              } else {
                _hasLastEsc = true;
                _lastEscTimestamp = nowTs;
                TriggerPhysicalTakeover("pause");
              }
            }
          } else if (isDown) {
            // Physical Ctrl+Enter approval signal for HUD safety confirm card
            if (info.vkCode == 0x0Du && ((GetAsyncKeyState(0x11) & 0x8000) != 0)) {
              Action approve = OnPhysicalCtrlEnter;
              if (approve != null) {
                Action capApprove = approve;
                SkydiveExecutionState.DispatchToUi(delegate() {
                  capApprove();
                });
              }
            } else if (SkydiveExecutionState.IsRunning) {
              TriggerPhysicalTakeover("keyboard_takeover");
            }
          }
        }
      } catch {
      }
    }
    return CallNextHookEx(_kbdHook, nCode, wParam, lParam);
  }

  // ---- Off-UI-Thread Action Plan Executor with 120ms Drift Fence & ROI Verification ----
  public void ExecuteActionPlanAsync(
    SkydiveActionItem[] actions,
    long expectedEpoch,
    SkydiveVisionEngine vision,
    Action<SkydiveActionExecResult> onDone
  ) {
    ThreadPool.QueueUserWorkItem(delegate(object state) {
      SkydiveActionExecResult result = ExecuteActionPlanSyncInternal(actions, expectedEpoch, vision);
      if (onDone != null) {
        Action<SkydiveActionExecResult> capDone = onDone;
        SkydiveActionExecResult capRes = result;
        SkydiveExecutionState.DispatchToUi(delegate() {
          capDone(capRes);
        });
      }
    });
  }

  private SkydiveActionExecResult ExecuteActionPlanSyncInternal(
    SkydiveActionItem[] actions,
    long expectedEpoch,
    SkydiveVisionEngine vision
  ) {
    SkydiveActionExecResult res = new SkydiveActionExecResult();
    if (actions == null || actions.Length == 0) {
      res.Ok = true;
      res.EpochAtEnd = SkydiveExecutionState.CurrentEpoch;
      return res;
    }

    if (actions.Length != 1) {
      foreach (SkydiveActionItem candidate in actions) {
        if (candidate != null && String.Equals((candidate.Kind ?? "").Trim(), "rotate_display", StringComparison.OrdinalIgnoreCase)) {
          res.Aborted = true;
          res.Error = "invalid_display_rotation_batch";
          res.EpochAtEnd = SkydiveExecutionState.CurrentEpoch;
          return res;
        }
      }
    }

    lock (_planLock) {
      using (new PhysicalPixelsScope()) {
        if (!IsEpochValid(expectedEpoch)) {
          res.Aborted = true;
          res.Error = "epoch_mismatch";
          res.EpochAtEnd = SkydiveExecutionState.CurrentEpoch;
          return res;
        }

        SkydiveExecutionState.SetRunning(true);
        try {
          for (int i = 0; i < actions.Length; i++) {
            if (!IsEpochValid(expectedEpoch)) {
              res.Aborted = true;
              res.Error = "interrupted:" + SkydiveExecutionState.LastInterruptReason;
              break;
            }

            SkydiveActionItem item = actions[i];
            if (item == null) continue;
            string kind = (item.Kind ?? "").Trim().ToLowerInvariant();
            string pacing = string.IsNullOrEmpty(item.Pacing) ? "standard" : item.Pacing;

            // 120ms trajectory drift fence on timed actions
            if (item.TimestampMs > 0) {
              long ageMs = GetUnixTimeMs() - item.TimestampMs;
              if (ageMs > 120L) {
                if (kind == "move" && i + 1 < actions.Length &&
                    actions[i + 1] != null &&
                    string.Equals(actions[i + 1].Kind, "move", StringComparison.OrdinalIgnoreCase)) {
                  continue; // Coalesce expired intermediate move
                }
                res.Aborted = true;
                res.Error = "expired_trajectory_input";
                break;
              }
            }

            bool needsRoiCheck = (vision != null) &&
              (kind == "click" || kind == "double_click" || kind == "right_click" ||
               kind == "middle_click" || kind == "drag" || kind == "type" ||
               kind == "text" || kind == "open" || kind == "launch");

            byte[] beforeBgr = null;
            int bw = 0, bh = 0, bMonX = 0, bMonY = 0;
            IntPtr fgBefore = GetForegroundWindow();
            if (needsRoiCheck) {
              if (!vision.TryGetLatestRingRawBgr(out beforeBgr, out bw, out bh, out bMonX, out bMonY, 120)) {
                vision.CaptureRawBgr(out beforeBgr, out bw, out bh, out bMonX, out bMonY);
              }
            }

            bool stepOk = false;
            int roiCenterX = item.X;
            int roiCenterY = item.Y;
            bool useLocalRoi = false;

            if (kind == "move") {
              stepOk = GlideTo(item.X, item.Y, pacing, expectedEpoch);
            } else if (kind == "click") {
              useLocalRoi = true;
              int clicks = item.Num > 0 ? item.Num : 1;
              string btn = string.IsNullOrEmpty(item.Arg) ? "left" : item.Arg;
              stepOk = ClickAt(item.X, item.Y, btn, clicks, pacing, expectedEpoch);
            } else if (kind == "double_click") {
              useLocalRoi = true;
              stepOk = ClickAt(item.X, item.Y, "left", 2, pacing, expectedEpoch);
            } else if (kind == "right_click") {
              useLocalRoi = true;
              stepOk = ClickAt(item.X, item.Y, "right", 1, pacing, expectedEpoch);
            } else if (kind == "middle_click") {
              useLocalRoi = true;
              stepOk = ClickAt(item.X, item.Y, "middle", 1, pacing, expectedEpoch);
            } else if (kind == "drag") {
              useLocalRoi = true;
              roiCenterX = item.ToX;
              roiCenterY = item.ToY;
              if (GlideTo(item.X, item.Y, pacing, expectedEpoch)) {
                SendMouseDown("left");
                Thread.Sleep(25);
                if (IsEpochValid(expectedEpoch) && GlideTo(item.ToX, item.ToY, pacing, expectedEpoch)) {
                  Thread.Sleep(25);
                  SendMouseUp("left");
                  stepOk = true;
                } else {
                  ReleaseAllInputs();
                  stepOk = false;
                }
              }
            } else if (kind == "scroll") {
              if (item.X != 0 || item.Y != 0) {
                stepOk = GlideTo(item.X, item.Y, pacing, expectedEpoch);
              } else {
                stepOk = IsEpochValid(expectedEpoch);
              }
              if (stepOk) {
                SendMouseWheel(item.Num != 0 ? item.Num : -4);
              }
            } else if (kind == "type" || kind == "text") {
              stepOk = SendUnicodeText(item.Arg, expectedEpoch);
            } else if (kind == "key" || kind == "hotkey" || kind == "press") {
              stepOk = SendKeyChord(item.Arg, expectedEpoch);
            } else if (kind == "wait") {
              int waitMs = Math.Max(0, Math.Min(10000, item.Num));
              Stopwatch wsw = Stopwatch.StartNew();
              stepOk = true;
              while (wsw.ElapsedMilliseconds < waitMs) {
                if (!IsEpochValid(expectedEpoch)) {
                  stepOk = false;
                  break;
                }
                Thread.Sleep(16);
              }
            } else if (kind == "rotate_display") {
              stepOk = new SkydiveDisplayRotation().Apply(item.Arg, item.Num, expectedEpoch, res);
            } else if (kind == "open" || kind == "launch") {
              stepOk = ResolveAndLaunchApp(item.Arg);
            } else {
              res.Aborted = true;
              res.Error = "unknown_action_kind:" + kind;
              break;
            }

            if (!stepOk || !IsEpochValid(expectedEpoch)) {
              res.Aborted = true;
              if (string.IsNullOrEmpty(res.Error)) {
                res.Error = !IsEpochValid(expectedEpoch)
                  ? ("interrupted:" + SkydiveExecutionState.LastInterruptReason)
                  : ("action_failed:" + kind);
              }
              break;
            }

            res.ExecutedCount++;

            if (needsRoiCheck) {
              // Brief settle before post-capture verification
              Thread.Sleep(35);
              if (!IsEpochValid(expectedEpoch)) {
                res.Aborted = true;
                res.Error = "interrupted:" + SkydiveExecutionState.LastInterruptReason;
                break;
              }

              byte[] afterBgr;
              int aw, ah, aMonX, aMonY;
              bool capOk = vision.CaptureRawBgr(out afterBgr, out aw, out ah, out aMonX, out aMonY);
              if (!capOk || afterBgr == null) {
                res.AppliedUnverified = true;
                res.LastRoiStatus = "inconclusive";
                res.Aborted = true;
                res.Error = "post_capture_failed_applied_unverified";
                break;
              }

              if (beforeBgr != null && bw == aw && bh == ah) {
                int rx = 0, ry = 0, rw = aw, rh = ah;
                if (useLocalRoi) {
                  int relCx = roiCenterX - aMonX;
                  int relCy = roiCenterY - aMonY;
                  rw = Math.Min(160, aw);
                  rh = Math.Min(120, ah);
                  rx = Math.Max(0, Math.Min(aw - rw, relCx - (rw >> 1)));
                  ry = Math.Max(0, Math.Min(ah - rh, relCy - (rh >> 1)));
                }
                SkydiveRoiCompareResult cmp = SkydiveVisionEngine.CompareRoiAntiFlicker(
                  beforeBgr, afterBgr, aw, ah, rx, ry, rw, rh
                );
                res.LastRoiStatus = cmp.Status;

                // Abort tail if a multi-step click produced zero screen/focus effect
                IntPtr fgAfter = GetForegroundWindow();
                if (i + 1 < actions.Length &&
                    useLocalRoi &&
                    cmp.Status == "unchanged" &&
                    cmp.FullFrameMad < 0.05 &&
                    fgAfter == fgBefore) {
                  res.Aborted = true;
                  res.Error = "roi_unchanged_tail_aborted";
                  break;
                }
              } else {
                res.LastRoiStatus = "meaningful_change";
              }
            }
          }
        } finally {
          ReleaseAllInputs();
          SkydiveExecutionState.SetRunning(false);
        }

        res.EpochAtEnd = SkydiveExecutionState.CurrentEpoch;
        res.Ok = !res.Aborted && !res.AppliedUnverified && string.IsNullOrEmpty(res.Error);
        return res;
      }
    }
  }

  // ---- Safe 3-Tier App/URL Launcher + DWMWA_CLOAKED Filter + Strict Focus Verification ----
  // Only these fixed Settings pages are available to voice actions.
  internal static bool IsVoiceSettingsPage(string target) {
    switch (target) {
      case "ms-settings:":
      case "ms-settings:sound":
      case "ms-settings:bluetooth":
      case "ms-settings:network-wifi":
      case "ms-settings:display":
      case "ms-settings:privacy-microphone":
        return true;
      default:
        return false;
    }
  }

  public bool ResolveAndLaunchApp(string target) {
    return ResolveAndLaunchApp(target, false);
  }

  public bool ResolveAndLaunchApp(string target, bool allowUnc) {
    if (string.IsNullOrWhiteSpace(target)) return false;
    string t = target.Trim();

    // Reject control characters and leading '-' (flag injection)
    if (t[0] == '-') return false;
    for (int i = 0; i < t.Length; i++) {
      if (char.IsControl(t[i])) return false;
    }

    // Reject UNC paths unless explicitly allowed
    if (!allowUnc && (t.StartsWith("\\\\") || t.StartsWith("//"))) {
      return false;
    }

    if (IsVoiceSettingsPage(t)) {
      try {
        using (Process settings = Process.Start(new ProcessStartInfo { FileName = t, UseShellExecute = true })) { }
      } catch { return false; }
      for (int attempt = 0; attempt < 12; attempt++) {
        Thread.Sleep(100);
        IntPtr window = FindMatchingVisibleWindow("SystemSettings", null);
        if (window != IntPtr.Zero && FocusAndVerifyWindow(window)) return true;
      }
      return false;
    }

    // Check explicit URI scheme or bare web domain
    bool hasScheme = t.IndexOf("://", StringComparison.Ordinal) >= 0;
    bool looksLikeDomain = !hasScheme &&
                           !t.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) &&
                           t.IndexOf('\\') < 0 && t.IndexOf(' ') < 0 &&
                           (t.StartsWith("www.", StringComparison.OrdinalIgnoreCase) ||
                            t.EndsWith(".com", StringComparison.OrdinalIgnoreCase) ||
                            t.EndsWith(".vn", StringComparison.OrdinalIgnoreCase) ||
                            t.EndsWith(".org", StringComparison.OrdinalIgnoreCase) ||
                            t.EndsWith(".net", StringComparison.OrdinalIgnoreCase) ||
                            t.EndsWith(".io", StringComparison.OrdinalIgnoreCase) ||
                            t.EndsWith(".ai", StringComparison.OrdinalIgnoreCase) ||
                            t.IndexOf(".com/", StringComparison.OrdinalIgnoreCase) > 0 ||
                            t.IndexOf(".vn/", StringComparison.OrdinalIgnoreCase) > 0);

    if (hasScheme || looksLikeDomain) {
      string urlStr = hasScheme ? t : ("https://" + t);
      Uri parsedUri;
      if (!Uri.TryCreate(urlStr, UriKind.Absolute, out parsedUri)) return false;
      if (parsedUri.Scheme != Uri.UriSchemeHttp && parsedUri.Scheme != Uri.UriSchemeHttps) {
        return false; // Reject non-http(s) schemes (file://, javascript:, ms-msdt:, etc.)
      }

      try {
        try { AllowSetForegroundWindow(ASFW_ANY); } catch { }
        ProcessStartInfo psi = new ProcessStartInfo();
        psi.FileName = parsedUri.AbsoluteUri;
        psi.UseShellExecute = true;
        psi.WindowStyle = ProcessWindowStyle.Normal;
        Process.Start(psi);
      } catch {
        return false;
      }

      // Focus and strictly verify visible uncloaked browser window
      for (int attempt = 0; attempt < 10; attempt++) {
        Thread.Sleep(120);
        IntPtr hBr = FindVisibleUncloakedBrowserWindow();
        if (hBr != IntPtr.Zero && FocusAndVerifyWindow(hBr)) {
          return true;
        }
      }
      return false;
    }

    // Reject arbitrary non-http(s) URI schemes with colon (except drive letter C:\...)
    int colonIdx = t.IndexOf(':');
    if (colonIdx >= 0 && !(colonIdx == 1 && char.IsLetter(t[0]) && t.Length >= 3 && (t[2] == '\\' || t[2] == '/'))) {
      return false;
    }

    // Tier 1: Absolute path or PATH resolution
    string resolvedPath = ResolveFromPath(t);
    // Tier 2: Registry App Paths
    if (string.IsNullOrEmpty(resolvedPath)) {
      resolvedPath = ResolveFromRegistryAppPaths(t);
    }

    IntPtr prevFg = GetForegroundWindow();
    Process startedProc = null;
    string expectedProcStem = Path.GetFileNameWithoutExtension(
      !string.IsNullOrEmpty(resolvedPath) ? resolvedPath : t
    );

    if (!string.IsNullOrEmpty(resolvedPath)) {
      try {
        try { AllowSetForegroundWindow(ASFW_ANY); } catch { }
        ProcessStartInfo psi = new ProcessStartInfo();
        psi.FileName = resolvedPath;
        psi.UseShellExecute = false;
        psi.WindowStyle = ProcessWindowStyle.Normal;
        startedProc = Process.Start(psi);
      } catch {
        return false;
      }
    } else {
      // Tier 3: Get-StartApps via -NoProfile -NonInteractive with $env:SKYDIVE_TARGET
      string appId = ResolveFromStartApps(t);
      if (string.IsNullOrEmpty(appId)) return false;
      try {
        try { AllowSetForegroundWindow(ASFW_ANY); } catch { }
        ProcessStartInfo psi = new ProcessStartInfo();
        psi.FileName = "shell:AppsFolder\\" + appId;
        psi.UseShellExecute = true;
        psi.WindowStyle = ProcessWindowStyle.Normal;
        startedProc = Process.Start(psi);
      } catch {
        return false;
      }
    }

    // Wait for window to surface, focus it, and strictly verify GetForegroundWindow() == targetHwnd
    IntPtr targetHwnd = IntPtr.Zero;
    for (int waitIter = 0; waitIter < 12; waitIter++) {
      Thread.Sleep(100);
      if (startedProc != null) {
        try {
          startedProc.Refresh();
          if (startedProc.MainWindowHandle != IntPtr.Zero &&
              IsWindowVisible(startedProc.MainWindowHandle) &&
              !SkydiveVisionEngine.IsWindowCloaked(startedProc.MainWindowHandle)) {
            targetHwnd = startedProc.MainWindowHandle;
          }
        } catch {
        }
      }

      if (targetHwnd == IntPtr.Zero) {
        IntPtr curFg = GetForegroundWindow();
        if (curFg != IntPtr.Zero && curFg != prevFg &&
            IsWindowVisible(curFg) && !SkydiveVisionEngine.IsWindowCloaked(curFg)) {
          targetHwnd = curFg;
        }
      }

      if (targetHwnd == IntPtr.Zero) {
        targetHwnd = FindMatchingVisibleWindow(expectedProcStem, t);
      }

      if (targetHwnd != IntPtr.Zero) {
        if (FocusAndVerifyWindow(targetHwnd)) {
          return true;
        }
      }
    }

    return targetHwnd != IntPtr.Zero && GetForegroundWindow() == targetHwnd;
  }

  private static string ResolveFromPath(string target) {
    try {
      if (Path.IsPathRooted(target)) {
        if (File.Exists(target)) return Path.GetFullPath(target);
        if (!target.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) && File.Exists(target + ".exe")) {
          return Path.GetFullPath(target + ".exe");
        }
        return null;
      }

      string[] candidates = target.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)
        ? new string[] { target }
        : new string[] { target + ".exe", target };

      string pathEnv = Environment.GetEnvironmentVariable("PATH") ?? "";
      string[] dirs = pathEnv.Split(new char[] { ';' }, StringSplitOptions.RemoveEmptyEntries);
      for (int i = 0; i < dirs.Length; i++) {
        string dir = dirs[i].Trim().Trim('"');
        if (string.IsNullOrEmpty(dir)) continue;
        for (int c = 0; c < candidates.Length; c++) {
          try {
            string full = Path.Combine(dir, candidates[c]);
            if (File.Exists(full)) return full;
          } catch {
          }
        }
      }
    } catch {
    }
    return null;
  }

  private static string ResolveFromRegistryAppPaths(string target) {
    string[] names = target.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)
      ? new string[] { target }
      : new string[] { target + ".exe", target };

    RegistryKey[] roots = new RegistryKey[] { Registry.CurrentUser, Registry.LocalMachine };
    for (int r = 0; r < roots.Length; r++) {
      for (int n = 0; n < names.Length; n++) {
        string subPath = @"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\" + names[n];
        try {
          using (RegistryKey key = roots[r].OpenSubKey(subPath, false)) {
            if (key == null) continue;
            object val = key.GetValue(null);
            string exePath = val as string;
            if (!string.IsNullOrEmpty(exePath)) {
              exePath = Environment.ExpandEnvironmentVariables(exePath.Trim().Trim('"'));
              if (File.Exists(exePath)) return exePath;
            }
          }
        } catch {
        }
      }
    }
    return null;
  }

  private static string ResolveFromStartApps(string target) {
    lock (_startAppsCacheLock) {
      string cached;
      if (_startAppsCache.TryGetValue(target, out cached)) {
        return cached;
      }
    }

    string appId = null;
    try {
      string psExe = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.System),
        @"WindowsPowerShell\v1.0\powershell.exe"
      );
      if (!File.Exists(psExe)) psExe = "powershell.exe";

      ProcessStartInfo psi = new ProcessStartInfo();
      psi.FileName = psExe;
      // Constant command string: target is passed ONLY via $env:SKYDIVE_TARGET (never interpolated!)
      psi.Arguments = "-NoProfile -NonInteractive -Command \"$t = $env:SKYDIVE_TARGET; $m = Get-StartApps | Where-Object { $_.Name -ieq $t -or $_.Name -ilike ('*' + $t + '*') } | Select-Object -First 1; if ($m) { [Console]::Out.Write($m.AppID) }\"";
      psi.UseShellExecute = false;
      psi.CreateNoWindow = true;
      psi.RedirectStandardOutput = true;
      psi.RedirectStandardError = true;
      psi.EnvironmentVariables["SKYDIVE_TARGET"] = target;
      psi.EnvironmentVariables["PSModulePath"] = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.System),
        @"WindowsPowerShell\v1.0\Modules"
      );

      using (Process p = Process.Start(psi)) {
        if (p != null) {
          string output = p.StandardOutput.ReadToEnd();
          if (p.WaitForExit(3500) && !string.IsNullOrWhiteSpace(output)) {
            string trimmed = output.Trim();
            bool valid = trimmed.Length > 0 && trimmed.Length <= 260;
            for (int i = 0; valid && i < trimmed.Length; i++) {
              if (char.IsControl(trimmed[i])) valid = false;
            }
            if (valid) appId = trimmed;
          } else {
            try { if (!p.HasExited) p.Kill(); } catch { }
          }
        }
      }
    } catch {
      appId = null;
    }

    if (!string.IsNullOrEmpty(appId)) {
      lock (_startAppsCacheLock) {
        _startAppsCache[target] = appId;
      }
    }
    return appId;
  }

  private static bool IsBrowserProcessName(string procName) {
    if (string.IsNullOrEmpty(procName)) return false;
    string n = procName.Trim().ToLowerInvariant();
    return n == "chrome" || n == "msedge" || n == "brave" || n == "firefox" ||
           n == "coccoc" || n == "opera" || n == "vivaldi" || n == "arc" || n == "zen";
  }

  private static IntPtr FindVisibleUncloakedBrowserWindow() {
    IntPtr found = IntPtr.Zero;
    try {
      EnumWindows(delegate(IntPtr hWnd, IntPtr lParam) {
        if (!IsWindowVisible(hWnd) || SkydiveVisionEngine.IsWindowCloaked(hWnd)) return true;
        string title = SkydiveVisionEngine.GetWindowTitleSafe(hWnd);
        if (string.IsNullOrEmpty(title)) return true;
        string cls = SkydiveVisionEngine.GetWindowClassSafe(hWnd);
        if (cls != "Chrome_WidgetWin_1" && cls != "MozillaWindowClass") return true;
        uint pid = 0;
        GetWindowThreadProcessId(hWnd, out pid);
        if (pid == 0) return true;
        try {
          using (Process pr = Process.GetProcessById((int)pid)) {
            if (IsBrowserProcessName(pr.ProcessName)) {
              found = hWnd;
              return false;
            }
          }
        } catch {
        }
        return true;
      }, IntPtr.Zero);
    } catch {
    }
    return found;
  }

  private static IntPtr FindMatchingVisibleWindow(string procStem, string targetQuery) {
    IntPtr found = IntPtr.Zero;
    string stemLower = (procStem ?? "").Trim().ToLowerInvariant();
    string queryLower = (targetQuery ?? "").Trim().ToLowerInvariant();
    try {
      EnumWindows(delegate(IntPtr hWnd, IntPtr lParam) {
        if (!IsWindowVisible(hWnd) || SkydiveVisionEngine.IsWindowCloaked(hWnd)) return true;
        string title = SkydiveVisionEngine.GetWindowTitleSafe(hWnd);
        if (string.IsNullOrEmpty(title)) return true;

        uint pid = 0;
        GetWindowThreadProcessId(hWnd, out pid);
        if (pid != 0 && !string.IsNullOrEmpty(stemLower)) {
          try {
            using (Process pr = Process.GetProcessById((int)pid)) {
              if (string.Equals(pr.ProcessName, stemLower, StringComparison.OrdinalIgnoreCase)) {
                found = hWnd;
                return false;
              }
            }
          } catch {
          }
        }
        if (!string.IsNullOrEmpty(queryLower) && title.ToLowerInvariant().IndexOf(queryLower, StringComparison.Ordinal) >= 0) {
          found = hWnd;
          return false;
        }
        return true;
      }, IntPtr.Zero);
    } catch {
    }
    return found;
  }

  public static bool FocusAndVerifyWindow(IntPtr targetHwnd) {
    if (targetHwnd == IntPtr.Zero) return false;
    if (SkydiveVisionEngine.IsWindowCloaked(targetHwnd)) return false;

    try { AllowSetForegroundWindow(ASFW_ANY); } catch { }
    if (IsIconic(targetHwnd)) {
      ShowWindowAsync(targetHwnd, SW_RESTORE);
    } else {
      ShowWindowAsync(targetHwnd, SW_SHOW);
    }
    SetForegroundWindow(targetHwnd);

    // Poll every 10ms up to 150ms verifying GetForegroundWindow() == targetHwnd
    for (int i = 0; i < 15; i++) {
      if (GetForegroundWindow() == targetHwnd) return true;
      Thread.Sleep(10);
      if (i == 5) {
        SetForegroundWindow(targetHwnd);
      }
    }
    return GetForegroundWindow() == targetHwnd;
  }

  public void Dispose() {
    if (Interlocked.Exchange(ref _disposed, 1) != 0) return;
    StopPhysicalTakeoverHook();
    ReleaseAllInputs();
    GC.SuppressFinalize(this);
  }
}
