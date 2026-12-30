/*
 * W-Link's desktop access: lists windows, takes screenshots, reads pixels, and sends mouse and keyboard input on the desktop
 * it runs in, for paired PCs while the owner has Desktop access on (see packages/core/src/kvm.ts). One JSON object per run.
 */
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

static class WLinkKvm {
  [StructLayout(LayoutKind.Sequential)] struct RECT { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)] struct POINT { public int X, Y; }
  [StructLayout(LayoutKind.Sequential)] struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)] struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Explicit)] struct InputUnion { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
  [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public InputUnion u; }
  [StructLayout(LayoutKind.Sequential)] struct GUITHREADINFO { public int cbSize; public int flags; public IntPtr hwndActive, hwndFocus, hwndCapture, hwndMenuOwner, hwndMoveSize, hwndCaret; public RECT rcCaret; }
  delegate bool EnumProc(IntPtr hwnd, IntPtr lParam);

  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc proc, IntPtr lParam);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern int GetWindowTextLength(IntPtr h);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, uint flags);
  [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] static extern bool AttachThreadInput(uint attach, uint to, bool on);
  [DllImport("user32.dll")] static extern IntPtr SetFocus(IntPtr h);
  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] static extern bool ShowWindowAsync(IntPtr h, int cmd);
  [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr h, int index);
  [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);
  // The W (Unicode) form: the A form turns characters outside the ANSI code page into question marks.
  [DllImport("user32.dll", EntryPoint = "PostMessageW")] static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] static extern bool ScreenToClient(IntPtr h, ref POINT p);
  [DllImport("user32.dll")] static extern IntPtr ChildWindowFromPointEx(IntPtr parent, POINT p, uint flags);
  [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint thread, ref GUITHREADINFO info);
  [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] static extern uint SendInput(uint n, INPUT[] inputs, int size);
  [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] static extern IntPtr SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("user32.dll")] static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  [StructLayout(LayoutKind.Sequential)] struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(POINT p);
  [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LASTINPUTINFO info);
  [DllImport("kernel32.dll")] static extern uint SetThreadExecutionState(uint state);
  [DllImport("user32.dll")] static extern uint MapVirtualKey(uint code, uint type);
  [DllImport("user32.dll")] static extern uint MapVirtualKeyEx(uint code, uint type, IntPtr layout);
  [DllImport("user32.dll")] static extern IntPtr GetKeyboardLayout(uint thread);
  [DllImport("user32.dll")] static extern short GetKeyState(int vk);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int ToUnicodeEx(uint vk, uint scan, byte[] state, StringBuilder buffer, int size, uint flags, IntPtr layout);
  [DllImport("user32.dll")] static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
  [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desktop);
  [DllImport("user32.dll", CharSet = CharSet.Unicode, EntryPoint = "GetUserObjectInformationW")] static extern bool GetUserObjectInformation(IntPtr h, int index, StringBuilder info, int bytes, out int needed);
  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [DllImport("advapi32.dll")] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
  [DllImport("advapi32.dll")] static extern bool GetTokenInformation(IntPtr token, int kind, out int value, int size, out int needed);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int attr, out int value, int size);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int attr, out RECT value, int size);

  static readonly Dictionary<string, string> Args = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
  static string Arg(string name, string fallback = null) { string v; return Args.TryGetValue(name, out v) ? v : fallback; }
  static int IntArg(string name, int fallback) { string v = Arg(name); int n; return v != null && Int32.TryParse(v, out n) ? n : fallback; }
  static double DoubleArg(string name, double fallback) { string v = Arg(name); double n; return v != null && Double.TryParse(v, System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out n) ? n : fallback; }

  static string Json(string s) {
    if (s == null) return "null";
    var b = new StringBuilder("\"");
    foreach (char c in s) {
      if (c == '"' || c == '\\') b.Append('\\').Append(c);
      else if (c < 0x20) b.AppendFormat("\\u{0:x4}", (int)c);
      else b.Append(c);
    }
    return b.Append('"').ToString();
  }
  static string Hex(IntPtr h) { return "\"0x" + h.ToInt64().ToString("X") + "\""; }
  static IntPtr ParseHwnd(string text) {
    if (String.IsNullOrEmpty(text)) return IntPtr.Zero;
    text = text.Trim();
    long value = text.StartsWith("0x", StringComparison.OrdinalIgnoreCase) ? Convert.ToInt64(text.Substring(2), 16) : Int64.Parse(text);
    return new IntPtr(value);
  }

  static RECT Bounds(IntPtr h) {
    RECT r;
    // The visible frame, without the invisible resize borders of Windows 10/11.
    if (DwmGetWindowAttribute(h, 9, out r, Marshal.SizeOf(typeof(RECT))) == 0) return r;
    GetWindowRect(h, out r);
    return r;
  }

#if ELEVATED
  /**
   * wlink-input.exe: the same live view input, and nothing else, for windows that run as administrator. Windows starts it
   * with administrator rights through a scheduled task that the PC's owner allowed once. Its only argument is a file of the
   * owner's with the name of the pipe where W-Link Node waits, and a secret that shows the node who is calling.
   */
  static int Main(string[] argv) {
    try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch { try { SetProcessDPIAware(); } catch { } }
    try {
      string[] request = File.ReadAllLines(argv[0]);
      string name = request[0], secret = request[1];
      // Only a pipe of W-Link Node on this PC, whatever the file says.
      if (!System.Text.RegularExpressions.Regex.IsMatch(name, "\\Awlink-input-[0-9a-f]{32}\\z")) return 2;
      using (var pipe = new System.IO.Pipes.NamedPipeClientStream(".", name, System.IO.Pipes.PipeDirection.InOut, System.IO.Pipes.PipeOptions.Asynchronous, System.Security.Principal.TokenImpersonationLevel.Identification)) {
        pipe.Connect(5000);
        var utf8 = new UTF8Encoding(false);
        In = new StreamReader(pipe, utf8);
        Output = new StreamWriter(pipe, utf8);
        Emit("{\"hello\":" + Json(secret) + ",\"admin\":" + (SelfElevated ? "true" : "false") + "}");
        if (SelfElevated) Serve();
      }
      return 0;
    } catch { return 1; }
  }
#else
  static int Main(string[] argv) {
    try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch { try { SetProcessDPIAware(); } catch { } }
    Console.OutputEncoding = new UTF8Encoding(false);
    In = Console.In; Output = Console.Out;
    for (int i = 1; i < argv.Length; i++) {
      int eq = argv[i].IndexOf('=');
      if (eq > 0) Args[argv[i].Substring(0, eq).TrimStart('-')] = argv[i].Substring(eq + 1);
    }
    // Text to type comes base64-encoded, so no quoting can change it.
    if (Arg("text64") != null) Args["text"] = Encoding.UTF8.GetString(Convert.FromBase64String(Arg("text64")));
    try {
      string op = argv.Length > 0 ? argv[0] : "";
      if (op == "windows") Console.Write(Windows());
      else if (op == "screenshot") Console.Write(Screenshot());
      else if (op == "input") Console.Write(Input());
      else if (op == "serve") Console.Write(Serve());
      else if (op == "pixel") Console.Write(Pixels());
      else if (op == "wait") Console.Write(WaitScreen());
      else if (op == "topmost") Console.Write(Topmost());
      else if (op == "keeptop") Console.Write(KeepTop());
      else throw new Exception("Unknown operation. Use windows, screenshot, input, pixel, wait, topmost, keeptop, or serve.");
      return 0;
    } catch (Exception e) {
      Console.Write("{\"ok\":false,\"error\":" + Json(e.Message) + "}");
      return 1;
    }
  }
#endif

  static string Windows() {
    var items = new List<string>();
    IntPtr fg = GetForegroundWindow();
    EnumWindows((h, l) => {
      if (!IsWindowVisible(h) || GetWindowTextLength(h) == 0) return true;
      int cloaked;
      if (DwmGetWindowAttribute(h, 14, out cloaked, 4) == 0 && cloaked != 0) return true;
      if ((GetWindowLong(h, -20) & 0x80) != 0) return true; // WS_EX_TOOLWINDOW
      var title = new StringBuilder(512); GetWindowText(h, title, 512);
      var cls = new StringBuilder(256); GetClassName(h, cls, 256);
      uint pid; GetWindowThreadProcessId(h, out pid);
      string process = "";
      try { process = Process.GetProcessById((int)pid).ProcessName; } catch { }
      RECT r = Bounds(h);
      items.Add("{\"hwnd\":" + Hex(h) + ",\"title\":" + Json(title.ToString()) + ",\"class\":" + Json(cls.ToString()) + ",\"process\":" + Json(process) + ",\"pid\":" + pid +
        ",\"x\":" + r.Left + ",\"y\":" + r.Top + ",\"width\":" + (r.Right - r.Left) + ",\"height\":" + (r.Bottom - r.Top) +
        ",\"minimized\":" + (IsIconic(h) ? "true" : "false") + ",\"foreground\":" + (h == fg ? "true" : "false") + "}");
      return true;
    }, IntPtr.Zero);
    return "{\"ok\":true,\"windows\":[" + String.Join(",", items) + "]}";
  }

  /**
   * One picture of a window (PrintWindow: also when covered, also DirectX) or of the desktop, cut so pixel (0,0) is
   * the window's visible top-left corner (or the desktop's). With a region (screen pixels from that corner), only that
   * part: the desktop copies just the region; a window is printed whole and cut.
   */
  static Bitmap Capture(IntPtr h, Rectangle region, out int originX, out int originY) {
    Bitmap full;
    if (h == IntPtr.Zero) {
      originX = GetSystemMetrics(76); originY = GetSystemMetrics(77);
      int w = GetSystemMetrics(78), hgt = GetSystemMetrics(79);
      Rectangle r = region.IsEmpty ? new Rectangle(0, 0, w, hgt) : Rectangle.Intersect(region, new Rectangle(0, 0, w, hgt));
      if (r.Width <= 0 || r.Height <= 0) throw new Exception("The region is outside the desktop.");
      full = new Bitmap(r.Width, r.Height, PixelFormat.Format32bppArgb);
      using (var g = Graphics.FromImage(full)) g.CopyFromScreen(originX + r.X, originY + r.Y, 0, 0, new Size(r.Width, r.Height));
      originX += r.X; originY += r.Y;
      return full;
    }
    full = CaptureWindow(h, out originX, out originY);
    if (region.IsEmpty) return full;
    Rectangle cut = Rectangle.Intersect(region, new Rectangle(0, 0, full.Width, full.Height));
    if (cut.Width <= 0 || cut.Height <= 0) { int fw = full.Width, fh = full.Height; full.Dispose(); throw new Exception("The region is outside the window (" + fw + "x" + fh + ")."); }
    var part = full.Clone(cut, full.PixelFormat);
    full.Dispose();
    originX += cut.X; originY += cut.Y;
    return part;
  }

  static Bitmap CaptureWindow(IntPtr h, out int originX, out int originY) {
    if (!IsWindow(h)) throw new Exception("There is no such window.");
    if (IsIconic(h)) throw new Exception("The window is minimized. Restore it first (input key=restore).");
    RECT wr; GetWindowRect(h, out wr);
    RECT vis = Bounds(h);
    var full = new Bitmap(Math.Max(1, wr.Right - wr.Left), Math.Max(1, wr.Bottom - wr.Top), PixelFormat.Format32bppArgb);
    using (var g = Graphics.FromImage(full)) {
      IntPtr hdc = g.GetHdc();
      bool ok = PrintWindow(h, hdc, 2);
      g.ReleaseHdc(hdc);
      if (!ok) throw new Exception("Windows could not capture this window.");
    }
    int cx = vis.Left - wr.Left, cy = vis.Top - wr.Top;
    int cw = Math.Max(1, vis.Right - vis.Left), ch = Math.Max(1, vis.Bottom - vis.Top);
    if (cx > 0 || cy > 0 || cw < full.Width || ch < full.Height) {
      var cut = full.Clone(new Rectangle(Math.Max(0, cx), Math.Max(0, cy), Math.Min(cw, full.Width - Math.Max(0, cx)), Math.Min(ch, full.Height - Math.Max(0, cy))), full.PixelFormat);
      full.Dispose();
      full = cut;
    }
    originX = vis.Left; originY = vis.Top;
    return full;
  }

  static Rectangle RegionArg() {
    if (Arg("rw") == null || Arg("rh") == null) return Rectangle.Empty;
    return new Rectangle(IntArg("rx", 0), IntArg("ry", 0), Math.Max(1, IntArg("rw", 1)), Math.Max(1, IntArg("rh", 1)));
  }

  static string ColorHex(Color c) { return "#" + c.R.ToString("x2") + c.G.ToString("x2") + c.B.ToString("x2"); }
  static Color ParseColor(string text) {
    text = text.Trim().TrimStart('#');
    if (text.Length != 6) throw new Exception("A colour is #RRGGBB.");
    int v = Convert.ToInt32(text, 16);
    return Color.FromArgb((v >> 16) & 255, (v >> 8) & 255, v & 255);
  }
  static int ColorDistance(Color a, Color b) { return Math.Max(Math.Abs(a.R - b.R), Math.Max(Math.Abs(a.G - b.G), Math.Abs(a.B - b.B))); }

  /** Colours at points (screen pixels from the window's visible top-left, or the desktop's): pts=x,y;x,y. One capture for all. */
  static string Pixels() {
    IntPtr h = ParseHwnd(Arg("hwnd"));
    var points = new List<Point>();
    foreach (var part in (Arg("pts") ?? "").Split(new[] { ';' }, StringSplitOptions.RemoveEmptyEntries)) {
      var xy = part.Split(',');
      points.Add(new Point((int)Math.Round(D(xy[0])), (int)Math.Round(D(xy[1]))));
    }
    if (points.Count == 0) throw new Exception("Give at least one point.");
    var watch = Stopwatch.StartNew();
    int minX = int.MaxValue, minY = int.MaxValue, maxX = int.MinValue, maxY = int.MinValue;
    foreach (var p in points) { minX = Math.Min(minX, p.X); minY = Math.Min(minY, p.Y); maxX = Math.Max(maxX, p.X); maxY = Math.Max(maxY, p.Y); }
    int ox, oy;
    // The desktop: only the box around the points. A window is printed whole (PrintWindow has no region).
    using (var bmp = Capture(h, h == IntPtr.Zero ? new Rectangle(minX, minY, maxX - minX + 1, maxY - minY + 1) : Rectangle.Empty, out ox, out oy)) {
      int dx = h == IntPtr.Zero ? minX : 0, dy = h == IntPtr.Zero ? minY : 0;
      var items = new List<string>();
      foreach (var p in points) {
        int x = p.X - dx, y = p.Y - dy;
        if (x < 0 || y < 0 || x >= bmp.Width || y >= bmp.Height) { items.Add("{\"x\":" + p.X + ",\"y\":" + p.Y + ",\"color\":null}"); continue; }
        items.Add("{\"x\":" + p.X + ",\"y\":" + p.Y + ",\"color\":\"" + ColorHex(bmp.GetPixel(x, y)) + "\"}");
      }
      return "{\"ok\":true,\"pixels\":[" + String.Join(",", items) + "],\"ms\":" + watch.ElapsedMilliseconds + "}";
    }
  }

  /** The pixels of a capture, as 0xRRGGBB, for quick comparisons. */
  static int[] Raw(Bitmap bmp) {
    var data = bmp.LockBits(new Rectangle(0, 0, bmp.Width, bmp.Height), ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
    var pixels = new int[bmp.Width * bmp.Height];
    try {
      for (int y = 0; y < bmp.Height; y++) Marshal.Copy(data.Scan0 + y * data.Stride, pixels, y * bmp.Width, bmp.Width);
    } finally { bmp.UnlockBits(data); }
    return pixels;
  }

  /** The share of pixels (0 to 1) that differ by more than 'tolerance' in some channel. Different sizes: all changed. */
  static double Changed(int[] a, int[] b, int tolerance) {
    if (a.Length != b.Length || a.Length == 0) return 1.0;
    int changed = 0;
    for (int i = 0; i < a.Length; i++) {
      int x = a[i], y = b[i];
      if (x == y) continue;
      int dr = Math.Abs(((x >> 16) & 255) - ((y >> 16) & 255)), dg = Math.Abs(((x >> 8) & 255) - ((y >> 8) & 255)), db = Math.Abs((x & 255) - (y & 255));
      if (dr > tolerance || dg > tolerance || db > tolerance) changed++;
    }
    return (double)changed / a.Length;
  }

  /**
   * Waits on screen content, in this process, until a condition holds or time runs out:
   *  - kind=pixel: the pixel at x,y has colour 'color' (within 'tolerance'), or with not=1 no longer has it; without
   *    a colour, until it differs from what it was at the start.
   *  - kind=change: more than 'threshold' (0 to 1) of the region's pixels differ from the start.
   *  - kind=stable: the region stopped changing for 'stableMs'.
   * Returns met, ms (from the start of the wait), and how many pictures were looked at.
   */
  static string WaitScreen() {
    IntPtr h = ParseHwnd(Arg("hwnd"));
    string kind = (Arg("kind") ?? "pixel").ToLowerInvariant();
    int timeout = Math.Max(0, IntArg("timeout", 30000));
    int interval = Math.Max(0, IntArg("interval", 30));
    int tolerance = Math.Max(0, IntArg("tolerance", kind == "pixel" ? 16 : 24));
    double threshold = DoubleArg("threshold", 0.01);
    int stableMs = Math.Max(1, IntArg("stableMs", 500));
    var watch = Stopwatch.StartNew();
    int polls = 0, ox, oy;
    Rectangle region = RegionArg();
    if (kind == "pixel") {
      int x = (int)Math.Round(DoubleArg("x", -1)), y = (int)Math.Round(DoubleArg("y", -1));
      if (x < 0 || y < 0) throw new Exception("kind pixel needs x and y.");
      bool not = Arg("not") == "1";
      bool hasColor = Arg("color") != null;
      Color want = hasColor ? ParseColor(Arg("color")) : Color.Empty;
      Color first = Color.Empty, now = Color.Empty;
      // The desktop: just that pixel; a window: printed whole each time.
      Rectangle box = h == IntPtr.Zero ? new Rectangle(x, y, 1, 1) : Rectangle.Empty;
      for (;;) {
        using (var bmp = Capture(h, box, out ox, out oy)) {
          int px = h == IntPtr.Zero ? 0 : x, py = h == IntPtr.Zero ? 0 : y;
          if (px >= bmp.Width || py >= bmp.Height) throw new Exception("The point is outside the " + (h == IntPtr.Zero ? "desktop" : "window") + ".");
          now = bmp.GetPixel(px, py);
        }
        polls++;
        if (polls == 1) first = now;
        bool match = hasColor ? ColorDistance(now, want) <= tolerance : ColorDistance(now, first) > tolerance;
        if (hasColor && not) match = !match;
        long ms = watch.ElapsedMilliseconds;
        if (match || ms >= timeout)
          return "{\"ok\":true,\"met\":" + (match ? "true" : "false") + ",\"ms\":" + ms + ",\"polls\":" + polls + ",\"color\":\"" + ColorHex(now) + "\",\"first\":\"" + ColorHex(first) + "\"}";
        if (interval > 0) Thread.Sleep(interval);
      }
    }
    if (kind != "change" && kind != "stable") throw new Exception("kind is pixel, change, or stable.");
    int[] start = null, last = null;
    long lastChange = 0;
    double share = 0;
    for (;;) {
      int[] now;
      using (var bmp = Capture(h, region, out ox, out oy)) now = Raw(bmp);
      polls++;
      long ms = watch.ElapsedMilliseconds;
      bool met = false;
      if (start == null) { start = now; last = now; lastChange = ms; }
      else if (kind == "change") { share = Changed(start, now, tolerance); met = share > threshold; }
      else {
        double moved = Changed(last, now, tolerance);
        if (moved > threshold) { lastChange = ms; share = moved; }
        met = ms - lastChange >= stableMs;
        last = now;
      }
      if (met || ms >= timeout)
        return "{\"ok\":true,\"met\":" + (met ? "true" : "false") + ",\"ms\":" + ms + ",\"polls\":" + polls + ",\"changed\":" + share.ToString("0.####", System.Globalization.CultureInfo.InvariantCulture) +
          (kind == "stable" ? ",\"stableSinceMs\":" + lastChange : "") + "}";
      if (interval > 0) Thread.Sleep(interval);
    }
  }

  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);

  static bool IsTopmost(IntPtr h) { return (GetWindowLong(h, -20) & 0x8) != 0; }
  static void SetTopmost(IntPtr h, bool on) {
    // SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOOWNERZORDER
    SetWindowPos(h, new IntPtr(on ? -1 : -2), 0, 0, 0, 0, 0x0002 | 0x0001 | 0x0010 | 0x0200);
  }

  /** Makes a window always on top (on=1), or an ordinary window again (on=0). */
  static string Topmost() {
    IntPtr h = ParseHwnd(Arg("hwnd"));
    if (h == IntPtr.Zero || !IsWindow(h)) throw new Exception("There is no such window.");
    IntPtr root = GetAncestor(h, 2);
    if (root == IntPtr.Zero) root = h;
    bool on = Arg("on") != "0";
    SetTopmost(root, on);
    if (on && Arg("front") == "1") { try { BringToFront(root); } catch { } }
    return "{\"ok\":true,\"hwnd\":" + Hex(root) + ",\"topmost\":" + (IsTopmost(root) ? "true" : "false") + "}";
  }

  /**
   * For the length of a job: every half second, windows whose title contains 'title64' (and of process 'pid's, when
   * given) are made topmost. When stdin closes (the job ended, or the node went away), they become ordinary again.
   */
  static string KeepTop() {
    string title = Arg("title64") != null ? Encoding.UTF8.GetString(Convert.FromBase64String(Arg("title64"))) : "";
    var kept = new HashSet<IntPtr>();
    bool stop = false;
    var reader = new Thread(() => { try { while (Console.In.ReadLine() != null) { } } catch { } stop = true; });
    reader.IsBackground = true; reader.Start();
    while (!stop) {
      EnumWindows((h, l) => {
        if (!IsWindowVisible(h) || IsIconic(h) || GetWindowTextLength(h) == 0) return true;
        var text = new StringBuilder(512); GetWindowText(h, text, 512);
        if (title.Length > 0 && text.ToString().IndexOf(title, StringComparison.OrdinalIgnoreCase) < 0) return true;
        // A window that is always on top by itself stays as it is, also afterwards.
        if (!IsTopmost(h)) {
          SetTopmost(h, true);
          if (kept.Add(h)) Emit("{\"topmost\":" + Hex(h) + ",\"title\":" + Json(text.ToString()) + "}");
        }
        return true;
      }, IntPtr.Zero);
      for (int i = 0; i < 10 && !stop; i++) Thread.Sleep(50);
    }
    foreach (var h in kept) if (IsWindow(h)) SetTopmost(h, false);
    return "{\"ok\":true,\"released\":" + kept.Count + "}";
  }

  static string Screenshot() {
    IntPtr h = ParseHwnd(Arg("hwnd"));
    int maxWidth = Math.Max(16, IntArg("maxWidth", 1600));
    double zoom = Math.Min(8.0, Math.Max(1.0, DoubleArg("zoom", 1.0)));
    Rectangle region = RegionArg();
    if (!region.IsEmpty) {
      int rox, roy;
      using (var part = Capture(h, region, out rox, out roy)) return Encode(part, maxWidth, zoom, rox, roy, part.Width, part.Height, true);
    }
    int originX, originY;
    using (var full = Capture(h, Rectangle.Empty, out originX, out originY)) return Encode(full, maxWidth, zoom, originX, originY, full.Width, full.Height, false);
  }

  /**
   * PNG of a capture: enlarged by 'zoom' first (sharp pixels, for small details), then made smaller if it is wider than
   * 'maxWidth'. 'scale' is image pixels per screen pixel.
   */
  static string Encode(Bitmap full, int maxWidth, double zoom, int originX, int originY, int originalWidth, int originalHeight, bool isRegion) {
    double scale = zoom;
    if (full.Width * scale > maxWidth) scale = (double)maxWidth / full.Width;
    Bitmap image = full;
    if (Math.Abs(scale - 1.0) > 1e-9) {
      image = new Bitmap(Math.Max(1, (int)Math.Round(full.Width * scale)), Math.Max(1, (int)Math.Round(full.Height * scale)), PixelFormat.Format32bppArgb);
      using (var g = Graphics.FromImage(image)) {
        g.InterpolationMode = scale > 1.0 ? InterpolationMode.NearestNeighbor : InterpolationMode.HighQualityBicubic;
        g.PixelOffsetMode = PixelOffsetMode.Half;
        g.DrawImage(full, 0, 0, image.Width, image.Height);
      }
    }
    try {
      using (var ms = new MemoryStream()) {
        image.Save(ms, ImageFormat.Png);
        return "{\"ok\":true,\"width\":" + image.Width + ",\"height\":" + image.Height + ",\"originalWidth\":" + originalWidth + ",\"originalHeight\":" + originalHeight +
          ",\"scale\":" + scale.ToString("0.######", System.Globalization.CultureInfo.InvariantCulture) + ",\"originX\":" + originX + ",\"originY\":" + originY +
          (isRegion ? ",\"region\":true" : "") + ",\"png\":\"" + Convert.ToBase64String(ms.ToArray()) + "\"}";
      }
    } finally { if (image != full) image.Dispose(); }
  }

  const uint WM_KEYDOWN = 0x100, WM_KEYUP = 0x101, WM_CHAR = 0x102, WM_MOUSEMOVE = 0x200, WM_LBUTTONDOWN = 0x201, WM_LBUTTONUP = 0x202, WM_LBUTTONDBLCLK = 0x203,
    WM_RBUTTONDOWN = 0x204, WM_RBUTTONUP = 0x205, WM_MOUSEWHEEL = 0x20A;

  static readonly Dictionary<string, ushort> Keys = new Dictionary<string, ushort>(StringComparer.OrdinalIgnoreCase) {
    {"enter",0x0D},{"return",0x0D},{"tab",0x09},{"escape",0x1B},{"esc",0x1B},{"backspace",0x08},{"delete",0x2E},{"del",0x2E},{"space",0x20},
    {"left",0x25},{"up",0x26},{"right",0x27},{"down",0x28},{"home",0x24},{"end",0x23},{"pageup",0x21},{"pagedown",0x22},{"insert",0x2D},
    {"f1",0x70},{"f2",0x71},{"f3",0x72},{"f4",0x73},{"f5",0x74},{"f6",0x75},{"f7",0x76},{"f8",0x77},{"f9",0x78},{"f10",0x79},{"f11",0x7A},{"f12",0x7B},
    {"ctrl",0x11},{"control",0x11},{"alt",0x12},{"shift",0x10},{"win",0x5B},{"meta",0x5B},{"menu",0x5D},{"printscreen",0x2C},{"capslock",0x14},
    {"plus",0xBB},{"equals",0xBB},{"=",0xBB},{"minus",0xBD},{"-",0xBD},{"comma",0xBC},{",",0xBC},{"period",0xBE},{".",0xBE},{"slash",0xBF},{"/",0xBF},
    {"semicolon",0xBA},{";",0xBA},{"quote",0xDE},{"'",0xDE},{"backslash",0xDC},{"\\",0xDC},{"[",0xDB},{"]",0xDD},{"backtick",0xC0},{"\u0060",0xC0},
  };

  static ushort KeyCode(string name) {
    ushort vk;
    if (Keys.TryGetValue(name, out vk)) return vk;
    if (name.Length == 1) {
      char c = Char.ToUpperInvariant(name[0]);
      if ((c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')) return (ushort)c;
    }
    throw new Exception("Unknown key \"" + name + "\".");
  }

  static IntPtr LParam(int x, int y) { return new IntPtr((y << 16) | (x & 0xFFFF)); }

  /** The deepest child window of the top-level window at a screen point. */
  static IntPtr ChildAt(IntPtr top, int sx, int sy) {
    IntPtr current = top;
    for (int depth = 0; depth < 32; depth++) {
      var p = new POINT { X = sx, Y = sy };
      ScreenToClient(current, ref p);
      IntPtr child = ChildWindowFromPointEx(current, p, 0x0001 | 0x0004); // skip invisible and transparent
      if (child == IntPtr.Zero || child == current) return current;
      current = child;
    }
    return current;
  }

  static string Input() {
    IntPtr h = ParseHwnd(Arg("hwnd"));
    string action = (Arg("action") ?? "").ToLowerInvariant();
    // A drag is real input unless asked otherwise: games and list views read the real mouse.
    string mode = (Arg("mode") ?? (h == IntPtr.Zero || action == "drag" ? "send" : "post")).ToLowerInvariant();
    double scale = DoubleArg("scale", 1.0);
    if (scale <= 0) scale = 1.0;
    // x and y are pixels in the screenshot the caller got (with its scale), from the window's (or screen's) top-left.
    bool hasPoint = Arg("x") != null && Arg("y") != null;
    int px = (int)Math.Round(DoubleArg("x", 0) / scale), py = (int)Math.Round(DoubleArg("y", 0) / scale);
    int sx, sy, ex = 0, ey = 0;
    int px2 = (int)Math.Round(DoubleArg("x2", 0) / scale), py2 = (int)Math.Round(DoubleArg("y2", 0) / scale);
    if (h != IntPtr.Zero) {
      if (!IsWindow(h)) throw new Exception("There is no such window.");
      if (action == "restore") { ShowWindow(h, 9); return "{\"ok\":true,\"action\":\"restore\"}"; }
      RECT vis = Bounds(h);
      sx = vis.Left + px; sy = vis.Top + py; ex = vis.Left + px2; ey = vis.Top + py2;
    } else {
      sx = GetSystemMetrics(76) + px; sy = GetSystemMetrics(77) + py; ex = GetSystemMetrics(76) + px2; ey = GetSystemMetrics(77) + py2;
    }
    if (action == "drag" && (!hasPoint || Arg("x2") == null || Arg("y2") == null)) throw new Exception("drag needs x, y (start) and x2, y2 (end).");
    int duration = Math.Min(60000, Math.Max(0, IntArg("duration", 300)));
    int hold = Math.Min(10000, Math.Max(0, IntArg("hold", 0)));
    string button = (Arg("button") ?? "left").ToLowerInvariant();

    if (mode == "post") {
      if (h == IntPtr.Zero) throw new Exception("Posted input needs a window (hwnd).");
      IntPtr target;
      if (hasPoint) target = ChildAt(h, sx, sy);
      else {
        uint pid; uint thread = GetWindowThreadProcessId(h, out pid);
        var info = new GUITHREADINFO(); info.cbSize = Marshal.SizeOf(typeof(GUITHREADINFO));
        target = GetGUIThreadInfo(thread, ref info) && info.hwndFocus != IntPtr.Zero ? info.hwndFocus : h;
      }
      var cp = new POINT { X = sx, Y = sy }; ScreenToClient(target, ref cp);
      IntPtr at = LParam(cp.X, cp.Y);
      var targetClass = new StringBuilder(256); GetClassName(target, targetClass, 256);
      if (action == "click" && targetClass.ToString().IndexOf("BUTTON", StringComparison.OrdinalIgnoreCase) >= 0) {
        // Buttons (Win32 and WinForms) check where the real cursor is on release; BM_CLICK presses them without it.
        PostMessage(target, 0x00F5, IntPtr.Zero, IntPtr.Zero);
      } else if (action == "click" || action == "doubleclick" || action == "rightclick") {
        bool right = action == "rightclick";
        PostMessage(target, WM_MOUSEMOVE, IntPtr.Zero, at);
        PostMessage(target, right ? WM_RBUTTONDOWN : WM_LBUTTONDOWN, new IntPtr(right ? 2 : 1), at);
        PostMessage(target, right ? WM_RBUTTONUP : WM_LBUTTONUP, IntPtr.Zero, at);
        if (action == "doubleclick") {
          PostMessage(target, WM_LBUTTONDBLCLK, new IntPtr(1), at);
          PostMessage(target, WM_LBUTTONUP, IntPtr.Zero, at);
        }
      } else if (action == "type") {
        foreach (char c in (Arg("text") ?? "").Replace("\r\n", "\n"))
          PostMessage(target, WM_CHAR, new IntPtr(c == '\n' ? '\r' : c), new IntPtr(1));
      } else if (action == "key") {
        ushort vk = KeyCode(Arg("key") ?? "");
        PostMessage(target, WM_KEYDOWN, new IntPtr(vk), new IntPtr(1));
        if (vk == 0x0D) PostMessage(target, WM_CHAR, new IntPtr(0x0D), new IntPtr(1));
        PostMessage(target, WM_KEYUP, new IntPtr(vk), new IntPtr(unchecked((int)0xC0000001)));
      } else if (action == "scroll") {
        int delta = IntArg("delta", -3) * 120;
        PostMessage(target, WM_MOUSEWHEEL, new IntPtr(delta << 16), LParam(sx, sy));
      } else if (action == "drag") {
        // Button down at the start, moves with the button held, up at the end: all to the control under the start.
        bool right = button == "right";
        uint downMsg = right ? WM_RBUTTONDOWN : WM_LBUTTONDOWN, upMsg = right ? WM_RBUTTONUP : WM_LBUTTONUP;
        IntPtr held = new IntPtr(right ? 2 : 1);
        PostMessage(target, WM_MOUSEMOVE, IntPtr.Zero, at);
        PostMessage(target, downMsg, held, at);
        if (hold > 0) Thread.Sleep(hold);
        int steps = Math.Max(2, Math.Min(240, duration / 10));
        for (int i = 1; i <= steps; i++) {
          var mp = new POINT { X = sx + (ex - sx) * i / steps, Y = sy + (ey - sy) * i / steps }; ScreenToClient(target, ref mp);
          PostMessage(target, WM_MOUSEMOVE, held, LParam(mp.X, mp.Y));
          if (duration > 0) Thread.Sleep(duration / steps);
        }
        var endPoint = new POINT { X = ex, Y = ey }; ScreenToClient(target, ref endPoint);
        PostMessage(target, upMsg, IntPtr.Zero, LParam(endPoint.X, endPoint.Y));
      } else throw new Exception("Unknown action. Use click, doubleclick, rightclick, type, key, scroll, drag, or restore.");
      return "{\"ok\":true,\"mode\":\"post\",\"action\":" + Json(action) + ",\"target\":" + Hex(target) + "}";
    }

    if (mode != "send") throw new Exception("mode is post or send.");
    // Real input goes to whatever is in front: bring the window there and check it really is, or do nothing.
    if (h != IntPtr.Zero) {
      // A control (a text box, say) is not a window that can be in front: bring its top-level window there.
      IntPtr root = GetAncestor(h, 2);
      if (root == IntPtr.Zero) root = h;
      BringToFront(root);
      // Typed keys go to the control with the keyboard focus. When a control was named, give it the focus first.
      if (root != h && (action == "type" || action == "key")) {
        uint pid; uint target = GetWindowThreadProcessId(root, out pid), me = GetCurrentThreadId();
        bool attached = AttachThreadInput(me, target, true);
        SetFocus(h);
        if (attached) AttachThreadInput(me, target, false);
        Thread.Sleep(50);
      }
    }
    if (action == "drag") return Drag(sx, sy, ex, ey, duration, hold, button);
    var inputs = new List<INPUT>();
    POINT saved; GetCursorPos(out saved);
    bool moved = false;
    if (action == "click" || action == "doubleclick" || action == "rightclick" || action == "scroll") {
      SetCursorPos(sx, sy); moved = true;
      Thread.Sleep(30);
      if (action == "scroll") inputs.Add(Mouse(0x0800, (uint)(IntArg("delta", -3) * 120)));
      else {
        uint down = action == "rightclick" ? 0x0008u : 0x0002u, up = action == "rightclick" ? 0x0010u : 0x0004u;
        int times = action == "doubleclick" ? 2 : 1;
        for (int i = 0; i < times; i++) { inputs.Add(Mouse(down, 0)); inputs.Add(Mouse(up, 0)); }
      }
    } else if (action == "type") {
      inputs.AddRange(TextInputs(Arg("text") ?? ""));
    } else if (action == "key") {
      inputs.AddRange(ComboInputs(Arg("key") ?? ""));
    } else throw new Exception("Unknown action. Use click, doubleclick, rightclick, type, key, scroll, drag, or restore.");
    // One event at a time, with a short pause after each mouse button change: games read the mouse once per frame,
    // so a press and release inside one frame is never seen. 60 ms is a quick human click.
    uint sent = 0;
    foreach (var input in inputs) {
      sent += SendInput(1, new[] { input }, Marshal.SizeOf(typeof(INPUT)));
      if (input.type == 0 && (input.u.mi.dwFlags & 0x001E) != 0) Thread.Sleep(60);
    }
    if (moved) { Thread.Sleep(50); SetCursorPos(saved.X, saved.Y); }
    if (sent != inputs.Count) throw new Exception("Windows blocked the input (" + sent + " of " + inputs.Count + " events sent).");
    return "{\"ok\":true,\"mode\":\"send\",\"action\":" + Json(action) + ",\"events\":" + sent + "}";
  }

  /**
   * A real drag: the cursor to the start, button down, (held for 'hold' ms), moved to the end in small steps over
   * 'duration' ms, button up, cursor put back. Moves are absolute SendInput events, which games and raw-input readers see.
   */
  static string Drag(int sx, int sy, int ex, int ey, int duration, int hold, string button) {
    POINT saved; GetCursorPos(out saved);
    uint sent = 0, wanted = 0;
    Func<INPUT, bool> send = input => { wanted++; uint n = SendInput(1, new[] { input }, Marshal.SizeOf(typeof(INPUT))); sent += n; return n == 1; };
    var watch = Stopwatch.StartNew();
    try {
      send(AbsoluteMove(sx, sy));
      Thread.Sleep(40);
      send(ButtonInput(button, true));
      Thread.Sleep(Math.Max(60, hold));
      int steps = Math.Max(2, Math.Min(240, duration / 8));
      long begin = watch.ElapsedMilliseconds;
      for (int i = 1; i <= steps; i++) {
        send(AbsoluteMove(sx + (ex - sx) * i / steps, sy + (ey - sy) * i / steps));
        // On time even when a step was slow: wait until this step's moment.
        long due = begin + (long)duration * i / steps;
        long wait = due - watch.ElapsedMilliseconds;
        if (wait > 0) Thread.Sleep((int)wait);
      }
      Thread.Sleep(60);
    } finally {
      send(ButtonInput(button, false));
      Thread.Sleep(50);
      SetCursorPos(saved.X, saved.Y);
    }
    if (sent != wanted) throw new Exception("Windows blocked the input (" + sent + " of " + wanted + " events sent).");
    return "{\"ok\":true,\"mode\":\"send\",\"action\":\"drag\",\"events\":" + sent + ",\"ms\":" + watch.ElapsedMilliseconds + ",\"from\":[" + sx + "," + sy + "],\"to\":[" + ex + "," + ey + "]}";
  }

  static INPUT AbsoluteMove(int x, int y) {
    int vx = GetSystemMetrics(76), vy = GetSystemMetrics(77), vw = GetSystemMetrics(78), vh = GetSystemMetrics(79);
    var input = Mouse(0x0001 | 0x8000 | 0x4000, 0); // move, absolute, over all monitors
    input.u.mi.dx = (int)Math.Ceiling((x - vx) * 65536.0 / vw);
    input.u.mi.dy = (int)Math.Ceiling((y - vy) * 65536.0 / vh);
    return input;
  }

  static INPUT Mouse(uint flags, uint data) {
    var i = new INPUT { type = 0 };
    i.u.mi = new MOUSEINPUT { dwFlags = flags, mouseData = data };
    return i;
  }
  static INPUT Key(ushort vk, int unicode, bool up) {
    var i = new INPUT { type = 1 };
    // Arrows, Home, Delete and the like are "extended" keys: unmarked, Windows takes them for the numeric keypad's, and
    // with Num Lock on it drops a held Shift (Shift+arrow then moves without selecting).
    bool extended = (vk >= 0x21 && vk <= 0x28) || vk == 0x2C || vk == 0x2D || vk == 0x2E || (vk >= 0x5B && vk <= 0x5D);
    ushort scan = unicode != 0 ? (ushort)unicode : (ushort)MapVirtualKey(vk, 0);
    i.u.ki = new KEYBDINPUT { wVk = vk, wScan = scan, dwFlags = (unicode != 0 ? 0x0004u : 0u) | (extended ? 0x0001u : 0u) | (up ? 0x0002u : 0u) };
    return i;
  }

  static List<INPUT> TextInputs(string text) {
    var inputs = new List<INPUT>();
    foreach (char c in text.Replace("\r\n", "\n")) {
      ushort vk = c == '\n' || c == '\r' ? (ushort)0x0D : c == '\t' ? (ushort)0x09 : (ushort)0;
      inputs.Add(Key(vk, vk == 0 ? c : 0, false)); inputs.Add(Key(vk, vk == 0 ? c : 0, true));
    }
    return inputs;
  }

  /** "ctrl+shift+esc": every key down in order, then up in reverse. "ctrl++" is Ctrl with the plus key. */
  static List<INPUT> ComboInputs(string combo) {
    var codes = new List<ushort>();
    if (combo.EndsWith("++") || combo == "+") combo = combo.Substring(0, combo.Length - 1) + "plus";
    foreach (var part in combo.Split('+')) codes.Add(KeyCode(part.Trim()));
    var inputs = new List<INPUT>();
    foreach (var vk in codes) inputs.Add(Key(vk, 0, false));
    for (int i = codes.Count - 1; i >= 0; i--) inputs.Add(Key(codes[i], 0, true));
    return inputs;
  }

  /** Brings a window to the front and checks that it got there, so input never lands in another one. */
  static void BringToFront(IntPtr h) {
    IntPtr root = GetAncestor(h, 2);
    if (root == IntPtr.Zero) root = h;
    if (IsIconic(root)) ShowWindow(root, 9);
    if (GetForegroundWindow() == root) return;
    // Windows lets a process take the foreground only in some cases. Sharing input with the window in front is one,
    // and sends no keystroke. (Tapping Alt, the usual trick, puts the window that comes to the front into menu
    // mode, and then typed characters are swallowed as menu shortcuts.)
    uint fgPid; uint me0 = GetCurrentThreadId(), fgThread = GetWindowThreadProcessId(GetForegroundWindow(), out fgPid);
    bool shared = fgThread != 0 && fgThread != me0 && AttachThreadInput(me0, fgThread, true);
    BringWindowToTop(root);
    SetForegroundWindow(root);
    if (shared) AttachThreadInput(me0, fgThread, false);
    if (GetForegroundWindow() != root) {
      // Otherwise, being the source of the last input event also allows it. F24 exists on no keyboard and opens no menu.
      keybd_event(0x87, 0, 0, UIntPtr.Zero); keybd_event(0x87, 0, 2, UIntPtr.Zero);
      SetForegroundWindow(root);
    }
    Thread.Sleep(150);
    if (GetForegroundWindow() != root) throw new Exception("The window could not be brought to the front, so no input was sent.");
  }

  // ---------------- serve: one long-running helper for a live view ----------------
  // One command per line on stdin (wlink-input.exe: a pipe), tab-separated; a line of JSON back whenever the desktop's
  // state changes.
  //   area L T W H | window HWND       what the positions (0 to 1) refer to
  //   m X Y | b BUTTON 0/1 X Y | w DX DY X Y
  //   k SCAN EXTENDED 0/1 TEXT64       one physical key, with the character it typed on the other PC (or -)
  //   t TEXT64 | p COMBO | r           text, a key combination, release everything held
  //   f                                take a window that blocks input away from the front

  static TextReader In;
  static TextWriter Output;
  static readonly HashSet<int> HeldKeys = new HashSet<int>();
  static readonly HashSet<int> TypedKeys = new HashSet<int>();
  static readonly HashSet<string> HeldButtons = new HashSet<string>();
  static RECT Area;
  static IntPtr AreaWindow;

  static string Serve() {
    Area = new RECT { Left = GetSystemMetrics(76), Top = GetSystemMetrics(77), Right = GetSystemMetrics(76) + GetSystemMetrics(78), Bottom = GetSystemMetrics(77) + GetSystemMetrics(79) };
    WakeDisplay();
    var watch = new Thread(WatchState); watch.IsBackground = true; watch.Start();
    string line;
    try {
      while ((line = In.ReadLine()) != null) {
        try { Serve(line.Split('\t')); }
        catch (Exception e) { Emit("{\"error\":" + Json(e.Message) + "}"); }
      }
    } finally { ReleaseAll(); }
    return "";
  }

  /**
   * A PC nobody has touched for a while turns its display off, and Windows then draws nothing for a capture to see.
   * Only input wakes it: a mouse move of one pixel and back. It stays on while someone watches.
   */
  static void WakeDisplay() {
    SetThreadExecutionState(0x80000002); // continuous, display required: until this process ends
    var last = new LASTINPUTINFO { cbSize = 8 };
    if (!GetLastInputInfo(ref last) || unchecked((uint)Environment.TickCount - last.dwTime) < 55000) return;
    var there = Mouse(0x0001, 0); there.u.mi.dx = 1; Send(there);
    Thread.Sleep(30);
    var back = Mouse(0x0001, 0); back.u.mi.dx = -1; Send(back);
    Thread.Sleep(1200);
  }

  static readonly object Out = new object();
  static void Emit(string json) { lock (Out) { Output.Write(json + "\n"); Output.Flush(); } }

  static double D(string s) { return Double.Parse(s, System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture); }
  static string Text64(string s) { return s == "-" ? null : Encoding.UTF8.GetString(Convert.FromBase64String(s)); }

  static void Serve(string[] p) {
    switch (p[0]) {
      case "area": AreaWindow = IntPtr.Zero; Area = new RECT { Left = Int32.Parse(p[1]), Top = Int32.Parse(p[2]), Right = Int32.Parse(p[1]) + Int32.Parse(p[3]), Bottom = Int32.Parse(p[2]) + Int32.Parse(p[4]) }; break;
      case "window": AreaWindow = ParseHwnd(p[1]); break;
      case "m": MoveTo(D(p[1]), D(p[2])); break;
      case "b": Button(p[1], p[2] == "1", D(p[3]), D(p[4])); break;
      case "w": {
        MoveTo(D(p[3]), D(p[4]));
        int dx = (int)Math.Round(D(p[1]) * 120), dy = (int)Math.Round(D(p[2]) * 120);
        if (dy != 0) Send(Mouse(0x0800, (uint)dy));
        if (dx != 0) Send(Mouse(0x1000, (uint)dx));
        break;
      }
      case "k": PhysicalKey(Int32.Parse(p[1]), p[2] == "1", p[3] == "1", Text64(p[4])); break;
      case "t": ToFront(); foreach (var input in TextInputs(Text64(p[1]) ?? "")) Send(input); break;
      case "p": ToFront(); foreach (var input in ComboInputs(p[1])) Send(input); break;
      case "r": ReleaseAll(); break;
      case "f": FreeMouse(); break;
    }
  }

  /**
   * While a window with more rights is in front, Windows ignores all input from here: the mouse stands still everywhere.
   * This program may not move that window, but Explorer may, with "Show desktop". The other windows then come back as they
   * were, and that one stays in the taskbar.
   */
  static void FreeMouse() {
    string title = BlockedInFront();
    if (title == null) return;
    ReleaseAll();
    var open = new List<IntPtr>(); // the front one first
    EnumWindows((h, l) => {
      uint pid; GetWindowThreadProcessId(h, out pid);
      if (IsWindowVisible(h) && !IsIconic(h) && !Blocks((int)pid)) open.Add(h);
      return true;
    }, IntPtr.Zero);
    Exception failed = null;
    var thread = new Thread(() => { try { ShowDesktop(); } catch (Exception e) { failed = e; } });
    thread.SetApartmentState(ApartmentState.STA);
    thread.Start();
    thread.Join(5000);
    if (failed != null || !Freed()) {
      Emit("{\"error\":" + Json("\u201C" + title + "\u201D could not be moved out of the way. Someone has to do it at that PC.") + "}");
      return;
    }
    Thread.Sleep(300);
    for (int i = open.Count - 1; i >= 0; i--) if (IsIconic(open[i])) { ShowWindowAsync(open[i], 9); Thread.Sleep(40); }
    Emit("{\"error\":" + Json("The mouse is free. \u201C" + title + "\u201D is in that PC\u2019s taskbar.") + "}");
  }

  static bool Freed() {
    for (int i = 0; i < 20; i++) { if (BlockedInFront() == null) return true; Thread.Sleep(75); }
    return false;
  }

  /** Explorer's "Show desktop". */
  static void ShowDesktop() {
    Type shell = Type.GetTypeFromProgID("Shell.Application");
    object app = Activator.CreateInstance(shell);
    try { shell.InvokeMember("ToggleDesktop", System.Reflection.BindingFlags.InvokeMethod, null, app, null); }
    finally { Marshal.ReleaseComObject(app); }
  }

  static void Send(INPUT input) { SendInput(1, new[] { input }, Marshal.SizeOf(typeof(INPUT))); }

  static void MoveTo(double nx, double ny) {
    RECT r = AreaWindow != IntPtr.Zero ? Bounds(AreaWindow) : Area;
    int x = r.Left + (int)Math.Min(r.Right - r.Left - 1, Math.Floor(nx * (r.Right - r.Left) + 0.01));
    int y = r.Top + (int)Math.Min(r.Bottom - r.Top - 1, Math.Floor(ny * (r.Bottom - r.Top) + 0.01));
    int vx = GetSystemMetrics(76), vy = GetSystemMetrics(77), vw = GetSystemMetrics(78), vh = GetSystemMetrics(79);
    var input = Mouse(0x0001 | 0x8000 | 0x4000, 0); // move, absolute, over all monitors
    input.u.mi.dx = (int)Math.Ceiling((x - vx) * 65536.0 / vw);
    input.u.mi.dy = (int)Math.Ceiling((y - vy) * 65536.0 / vh);
    Send(input);
  }

  static void Button(string name, bool down, double nx, double ny) {
    if (down && HeldButtons.Count == 0) ToFront();
    MoveTo(nx, ny);
    if (down) HeldButtons.Add(name); else HeldButtons.Remove(name);
    Send(ButtonInput(name, down));
    if (down) SayIfElevated();
  }

  /** Windows drops a click on an administrator's window without a word: the person should know why nothing happens. */
  static void SayIfElevated() {
    POINT p; GetCursorPos(out p);
    IntPtr root = GetAncestor(WindowFromPoint(p), 2);
    uint pid; GetWindowThreadProcessId(root, out pid);
    if (root == IntPtr.Zero || pid == 0 || !Blocks((int)pid)) return;
    var title = new StringBuilder(256); GetWindowText(root, title, 256);
    Emit("{\"error\":" + Json("\u201C" + (title.Length > 0 ? title.ToString() : "This window") + "\u201D runs as administrator, and Windows ignores clicks and keys from here for it. Someone has to use it at that PC.") + "}");
  }

  static INPUT ButtonInput(string name, bool down) {
    switch (name) {
      case "right": return Mouse(down ? 0x0008u : 0x0010u, 0);
      case "middle": return Mouse(down ? 0x0020u : 0x0040u, 0);
      case "back": return Mouse(down ? 0x0080u : 0x0100u, 1);
      case "forward": return Mouse(down ? 0x0080u : 0x0100u, 2);
      default: return Mouse(down ? 0x0002u : 0x0004u, 0);
    }
  }

  /** Viewing one window: input is meant for it, so it comes to the front first. */
  static void ToFront() {
    if (AreaWindow == IntPtr.Zero) return;
    if (!IsWindow(AreaWindow)) throw new Exception("That window was closed.");
    BringToFront(AreaWindow);
  }

  static INPUT ScanInput(int scan, bool extended, bool down) {
    var i = new INPUT { type = 1 };
    i.u.ki = new KEYBDINPUT { wScan = (ushort)scan, dwFlags = 0x0008u | (extended ? 0x0001u : 0u) | (down ? 0u : 0x0002u) };
    return i;
  }

  static bool HeldVk(int a, int b) { return HeldKeys.Contains(a) || HeldKeys.Contains(b); }

  /** The character a physical key types here now, with the held modifiers and this PC's keyboard layout. */
  static string Types(int scan, bool extended) {
    uint pid; IntPtr layout = GetKeyboardLayout(GetWindowThreadProcessId(GetForegroundWindow(), out pid));
    uint vk = MapVirtualKeyEx((uint)(scan | (extended ? 0xE000 : 0)), 3, layout);
    if (vk == 0) return null;
    var state = new byte[256];
    bool shift = HeldVk(0x2A, 0x36), ctrl = HeldVk(0x1D, 0xE01D), alt = HeldVk(0x38, 0xE038);
    if (shift) { state[0x10] = 0x80; state[0xA0] = 0x80; }
    if (ctrl || HeldKeys.Contains(0xE038)) state[0x11] = 0x80;
    if (alt) state[0x12] = 0x80;
    if ((GetKeyState(0x14) & 1) != 0) state[0x14] = 1;
    if ((GetKeyState(0x90) & 1) != 0) state[0x90] = 1;
    var buffer = new StringBuilder(8);
    int n = ToUnicodeEx(vk, (uint)scan, state, buffer, 8, 4, layout); // 4: leave dead keys as they are
    return n < 0 ? "dead" : n == 0 ? null : buffer.ToString().Substring(0, Math.Min(n, buffer.Length));
  }

  static void PhysicalKey(int scan, bool extended, bool down, string text) {
    int id = scan | (extended ? 0xE000 : 0);
    if (down && HeldKeys.Count == 0) ToFront();
    if (!down && TypedKeys.Remove(id)) return;
    if (down && text != null) {
      string here = Types(scan, extended);
      // Another layout (or Caps Lock differs): type the character the person meant, not the key's own.
      if (here != text && here != "dead") {
        var modifiers = new List<int>();
        foreach (int m in new[] { 0x1D, 0xE01D, 0x38, 0xE038 }) if (HeldKeys.Contains(m)) modifiers.Add(m);
        foreach (int m in modifiers) Send(ScanInput(m & 0xFF, m > 0xFF, false));
        foreach (var input in TextInputs(text)) Send(input);
        foreach (int m in modifiers) Send(ScanInput(m & 0xFF, m > 0xFF, true));
        TypedKeys.Add(id);
        return;
      }
    }
    if (down) HeldKeys.Add(id); else HeldKeys.Remove(id);
    Send(ScanInput(scan, extended, down));
  }

  static void ReleaseAll() {
    foreach (int id in new List<int>(HeldKeys)) Send(ScanInput(id & 0xFF, id > 0xFF, false));
    HeldKeys.Clear(); TypedKeys.Clear();
    foreach (string name in new List<string>(HeldButtons)) Send(ButtonInput(name, false));
    HeldButtons.Clear();
  }

  static readonly bool SelfElevated = Elevated(Process.GetCurrentProcess().Id);

  /** The title of the window in front, when Windows ignores input from here because of it. */
  static string BlockedInFront() {
    IntPtr fg = GetForegroundWindow();
    uint pid; GetWindowThreadProcessId(fg, out pid);
    if (fg == IntPtr.Zero || pid == 0 || !Blocks((int)pid)) return null;
    var title = new StringBuilder(256); GetWindowText(fg, title, 256);
    return title.Length > 0 ? title.ToString() : "a window";
  }

  /** Tells the node when the PC is locked (or shows an administrator prompt), and when a window in front blocks input. */
  static void WatchState() {
    string last = null;
    for (;;) {
      bool locked = !OnDefaultDesktop();
      string elevated = locked ? null : BlockedInFront();
      string now = "{\"locked\":" + (locked ? "true" : "false") + ",\"elevated\":" + Json(elevated) + "}";
      if (now != last) { last = now; Emit(now); }
      Thread.Sleep(700);
    }
  }

  static bool OnDefaultDesktop() {
    IntPtr desktop = OpenInputDesktop(0, false, 0x0001);
    if (desktop == IntPtr.Zero) return false;
    var name = new StringBuilder(64); int needed;
    bool ok = GetUserObjectInformation(desktop, 2, name, 128, out needed);
    CloseDesktop(desktop);
    return !ok || String.Equals(name.ToString(), "Default", StringComparison.OrdinalIgnoreCase);
  }

  /**
   * Whether Windows keeps input from here away from a process: from a normal program, for every administrator's; from an
   * administrator's, only for Windows' own permission prompt.
   */
  static bool Blocks(int pid) {
    if (!SelfElevated) return Elevated(pid);
    try {
      using (var process = Process.GetProcessById(pid)) {
        string name = process.ProcessName;
        return String.Equals(name, "consent", StringComparison.OrdinalIgnoreCase) || String.Equals(name, "LogonUI", StringComparison.OrdinalIgnoreCase);
      }
    } catch { return false; }
  }

  /** Whether a process runs as administrator. One this process may not ask about does, as seen from here. */
  static bool Elevated(int pid) {
    IntPtr process = OpenProcess(0x1000, false, pid);
    if (process == IntPtr.Zero) return true;
    IntPtr token;
    bool opened = OpenProcessToken(process, 0x0008, out token);
    CloseHandle(process);
    if (!opened) return true;
    int value, size;
    bool ok = GetTokenInformation(token, 20, out value, 4, out size);
    CloseHandle(token);
    return ok && value != 0;
  }
}
