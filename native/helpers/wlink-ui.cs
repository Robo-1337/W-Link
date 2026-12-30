/*
 * W-Link's desktop access without pictures: a window's controls through UI Automation (what screen readers use), acting on
 * one, the text on screen through Windows' own text recognition, and waiting for either (see packages/core/src/ui.ts).
 */
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Automation;
using Windows.Foundation;
using Windows.Graphics.Imaging;
using Windows.Media.Ocr;
using Windows.Storage.Streams;

class UiHelper {
  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(POINT p);
  [DllImport("user32.dll")] static extern bool ScreenToClient(IntPtr h, ref POINT p);
  [DllImport("user32.dll")] static extern bool PostMessageW(IntPtr h, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);
  [DllImport("user32.dll")] static extern IntPtr SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int attr, out RECT value, int size);
  [StructLayout(LayoutKind.Sequential)] struct RECT { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)] struct POINT { public int X, Y; }

  static Dictionary<string, string> Args = new Dictionary<string, string>();
  static string Arg(string name) { string v; return Args.TryGetValue(name, out v) ? v : null; }
  static string Text(string name) { string v = Arg(name + "64"); return v != null ? Encoding.UTF8.GetString(Convert.FromBase64String(v)) : Arg(name); }
  static int IntArg(string name, int fallback) { int n; return Int32.TryParse(Arg(name), out n) ? n : fallback; }
  static JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = int.MaxValue, RecursionLimit = 1000 };

  static IntPtr Hwnd(string text) {
    if (string.IsNullOrEmpty(text)) return IntPtr.Zero;
    long v = text.StartsWith("0x", StringComparison.OrdinalIgnoreCase) ? Convert.ToInt64(text.Substring(2), 16) : Convert.ToInt64(text);
    var h = new IntPtr(v);
    if (!IsWindow(h)) throw new Exception("There is no such window: " + text + ". List the windows again.");
    return h;
  }

  // ---------------- UI Automation ----------------

  static string Short(ControlType t) { return t == null ? "" : t.ProgrammaticName.Replace("ControlType.", ""); }
  static string Id(AutomationElement e) { var r = e.GetRuntimeId(); return r == null ? "" : string.Join(".", r); }

  static readonly HashSet<string> interactiveTypes = new HashSet<string> { "Button", "CheckBox", "ComboBox", "Edit", "Hyperlink", "ListItem", "MenuItem", "RadioButton", "Slider", "Spinner", "SplitButton", "Tab", "TabItem", "TreeItem", "DataItem", "Document", "ScrollBar" };

  static List<string> Actions(AutomationElement e) {
    var list = new List<string>();
    foreach (var p in e.GetSupportedPatterns()) {
      if (p == InvokePattern.Pattern) list.Add("invoke");
      else if (p == TogglePattern.Pattern) list.Add("toggle");
      else if (p == ValuePattern.Pattern) list.Add("set");
      else if (p == ExpandCollapsePattern.Pattern) { list.Add("expand"); list.Add("collapse"); }
      else if (p == SelectionItemPattern.Pattern) list.Add("select");
      else if (p == ScrollItemPattern.Pattern) list.Add("scrollinto");
    }
    return list;
  }

  static Dictionary<string, object> Describe(AutomationElement e, int depth) {
    var c = e.Current;
    var d = new Dictionary<string, object>();
    d["id"] = Id(e);
    if (depth >= 0) d["depth"] = depth;
    d["type"] = Short(c.ControlType);
    if (!string.IsNullOrEmpty(c.Name)) d["name"] = c.Name;
    if (!string.IsNullOrEmpty(c.AutomationId)) d["automationId"] = c.AutomationId;
    if (!string.IsNullOrEmpty(c.ClassName)) d["class"] = c.ClassName;
    var r = c.BoundingRectangle;
    if (!r.IsEmpty && !double.IsInfinity(r.X)) { d["x"] = (int)r.X; d["y"] = (int)r.Y; d["w"] = (int)r.Width; d["h"] = (int)r.Height; }
    if (!c.IsEnabled) d["enabled"] = false;
    if (c.IsOffscreen) d["offscreen"] = true;
    if (c.HasKeyboardFocus) d["focused"] = true;
    object p;
    if (e.TryGetCurrentPattern(ValuePattern.Pattern, out p)) { var v = ((ValuePattern)p).Current; if (!string.IsNullOrEmpty(v.Value)) d["value"] = v.Value.Length > 2000 ? v.Value.Substring(0, 2000) + "…" : v.Value; if (v.IsReadOnly) d["readOnly"] = true; }
    if (e.TryGetCurrentPattern(TogglePattern.Pattern, out p)) d["toggled"] = ((TogglePattern)p).Current.ToggleState.ToString().ToLowerInvariant();
    if (e.TryGetCurrentPattern(SelectionItemPattern.Pattern, out p)) d["selected"] = ((SelectionItemPattern)p).Current.IsSelected;
    if (e.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out p)) d["expanded"] = ((ExpandCollapsePattern)p).Current.ExpandCollapseState.ToString().ToLowerInvariant();
    if (e.TryGetCurrentPattern(RangeValuePattern.Pattern, out p)) d["range"] = new double[] { ((RangeValuePattern)p).Current.Minimum, ((RangeValuePattern)p).Current.Value, ((RangeValuePattern)p).Current.Maximum };
    var actions = Actions(e);
    if (actions.Count > 0) d["actions"] = actions;
    return d;
  }

  static AutomationElement Root(IntPtr h) {
    return h == IntPtr.Zero ? AutomationElement.RootElement : AutomationElement.FromHandle(h);
  }

  static object Tree() {
    var h = Hwnd(Arg("hwnd"));
    if (h == IntPtr.Zero) throw new Exception("Name a window (hwnd) from the window list.");
    int maxDepth = IntArg("depth", 25), max = IntArg("max", 600);
    bool all = Arg("filter") == "all";
    var walker = Arg("view") == "raw" ? TreeWalker.RawViewWalker : TreeWalker.ControlViewWalker;
    var list = new List<object>();
    int seen = 0;
    bool truncated = false;
    Action<AutomationElement, int> visit = null;
    visit = (e, depth) => {
      if (list.Count >= max) { truncated = true; return; }
      seen++;
      Dictionary<string, object> d;
      try { d = Describe(e, depth); } catch (ElementNotAvailableException) { return; }
      string type = (string)d["type"];
      bool keep = all || depth == 0 || d.ContainsKey("actions") || interactiveTypes.Contains(type)
        || ((type == "Text" || type == "Image" || type == "Group" || type == "Pane" || type == "Header" || type == "HeaderItem" || type == "StatusBar") && d.ContainsKey("name"));
      if (keep) list.Add(d);
      if (depth >= maxDepth) return;
      AutomationElement child = null;
      try { child = walker.GetFirstChild(e); } catch (ElementNotAvailableException) { }
      while (child != null) {
        visit(child, depth + 1);
        if (list.Count >= max) { truncated = true; return; }
        try { child = walker.GetNextSibling(child); } catch (ElementNotAvailableException) { child = null; }
      }
    };
    visit(Root(h), 0);
    var reply = new Dictionary<string, object> { { "ok", true }, { "hwnd", Arg("hwnd") }, { "elements", list }, { "visited", seen }, { "truncated", truncated } };
    // A minimized window shows almost nothing to UI Automation: say so, so the caller restores it first.
    if (IsIconic(h)) reply["minimized"] = true;
    return reply;
  }

  /** The control to act on: by runtime ID, or by name / type / automation ID (the index-th match, from 0). */
  static AutomationElement Find(AutomationElement root) {
    string id = Arg("id");
    if (!string.IsNullOrEmpty(id)) {
      var parts = id.Split('.').Select(int.Parse).ToArray();
      var found = root.FindFirst(TreeScope.Subtree, new PropertyCondition(AutomationElement.RuntimeIdProperty, parts));
      if (found == null) throw new Exception("No control with id " + id + " in that window (the window changed; list its controls again).");
      return found;
    }
    string name = Text("name"), type = Arg("type"), aid = Text("automationId");
    if (name == null && type == null && aid == null) throw new Exception("Name the control: id, name, type, or automationId.");
    var conditions = new List<Condition>();
    if (type != null) {
      ControlType match = null;
      foreach (var f in typeof(ControlType).GetFields()) {
        if (f.FieldType == typeof(ControlType) && string.Equals(f.Name, type, StringComparison.OrdinalIgnoreCase)) match = (ControlType)f.GetValue(null);
      }
      if (match == null) throw new Exception("Unknown control type " + type + ". Examples: Button, Edit, CheckBox, ListItem, MenuItem, TabItem, Text.");
      conditions.Add(new PropertyCondition(AutomationElement.ControlTypeProperty, match));
    }
    if (aid != null) conditions.Add(new PropertyCondition(AutomationElement.AutomationIdProperty, aid));
    Condition condition = conditions.Count == 0 ? Condition.TrueCondition : conditions.Count == 1 ? conditions[0] : new AndCondition(conditions.ToArray());
    var all = root.FindAll(TreeScope.Subtree, condition).Cast<AutomationElement>().ToList();
    if (name != null) {
      var exact = all.Where(e => string.Equals(e.Current.Name, name, StringComparison.OrdinalIgnoreCase)).ToList();
      all = exact.Count > 0 ? exact : all.Where(e => (e.Current.Name ?? "").IndexOf(name, StringComparison.OrdinalIgnoreCase) >= 0).ToList();
    }
    int index = IntArg("index", 0);
    if (all.Count <= index) throw new Exception("No such control" + (name != null ? " named \"" + name + "\"" : "") + (type != null ? " of type " + type : "") + " in that window.");
    return all[index];
  }

  static void PostClick(AutomationElement e) {
    var r = e.Current.BoundingRectangle;
    if (r.IsEmpty) throw new Exception("The control has no place on screen to click.");
    var screen = new POINT { X = (int)(r.X + r.Width / 2), Y = (int)(r.Y + r.Height / 2) };
    var target = WindowFromPoint(screen);
    var client = screen;
    ScreenToClient(target, ref client);
    var lp = new IntPtr((client.Y << 16) | (client.X & 0xFFFF));
    PostMessageW(target, 0x0201, new IntPtr(1), lp);
    Thread.Sleep(60);
    PostMessageW(target, 0x0202, IntPtr.Zero, lp);
  }

  static object Act() {
    var h = Hwnd(Arg("hwnd"));
    if (h == IntPtr.Zero) throw new Exception("Name a window (hwnd) from the window list.");
    var e = Find(Root(h));
    string action = (Arg("action") ?? "invoke").ToLowerInvariant();
    object p;
    string how = action;
    switch (action) {
      case "read": break;
      case "invoke": case "click": case "press":
        if (action != "click" && e.TryGetCurrentPattern(InvokePattern.Pattern, out p)) { ((InvokePattern)p).Invoke(); how = "invoke"; }
        else if (action != "click" && e.TryGetCurrentPattern(TogglePattern.Pattern, out p)) { ((TogglePattern)p).Toggle(); how = "toggle"; }
        else if (action != "click" && e.TryGetCurrentPattern(SelectionItemPattern.Pattern, out p)) { ((SelectionItemPattern)p).Select(); how = "select"; }
        else { PostClick(e); how = "posted click"; }
        break;
      case "toggle":
        if (!e.TryGetCurrentPattern(TogglePattern.Pattern, out p)) throw new Exception("That control cannot be toggled.");
        string want = Arg("state");
        var tp = (TogglePattern)p;
        // At most one toggle: some apps (web pages) report the new state a moment later, and toggling again on the old
        // state would undo it. Then wait for the state asked for to show, finding the control again if it was rebuilt.
        if (want == null || !string.Equals(tp.Current.ToggleState.ToString(), want, StringComparison.OrdinalIgnoreCase)) tp.Toggle();
        if (want != null) {
          for (int i = 0; i < 20; i++) {
            Thread.Sleep(100);
            try {
              var now = Arg("id") == null ? Find(Root(h)) : e;
              object q;
              if (now.TryGetCurrentPattern(TogglePattern.Pattern, out q) && string.Equals(((TogglePattern)q).Current.ToggleState.ToString(), want, StringComparison.OrdinalIgnoreCase)) { e = now; break; }
            }
            catch (Exception) { }
          }
        }
        break;
      case "set": case "type":
        string value = Text("value") ?? "";
        if (e.TryGetCurrentPattern(ValuePattern.Pattern, out p) && !((ValuePattern)p).Current.IsReadOnly) ((ValuePattern)p).SetValue(value);
        else throw new Exception("That control does not take text. Use desktop input (type) after focusing it.");
        break;
      case "focus": e.SetFocus(); break;
      case "expand": if (!e.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out p)) throw new Exception("That control does not expand."); ((ExpandCollapsePattern)p).Expand(); break;
      case "collapse": if (!e.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out p)) throw new Exception("That control does not collapse."); ((ExpandCollapsePattern)p).Collapse(); break;
      case "select": if (!e.TryGetCurrentPattern(SelectionItemPattern.Pattern, out p)) throw new Exception("That control cannot be selected."); ((SelectionItemPattern)p).Select(); break;
      case "scrollinto": if (!e.TryGetCurrentPattern(ScrollItemPattern.Pattern, out p)) throw new Exception("That control cannot be scrolled into view."); ((ScrollItemPattern)p).ScrollIntoView(); break;
      default: throw new Exception("Unknown action. Use invoke, click, toggle, set, focus, expand, collapse, select, scrollinto, or read.");
    }
    if (action != "read") Thread.Sleep(150);
    Dictionary<string, object> after;
    try { after = Describe(e, -1); }
    catch (ElementNotAvailableException) {
      // Many apps rebuild a control when it changes (web pages, W-Link's own windows): find it again the same way.
      try { after = Arg("id") == null ? Describe(Find(Root(h)), -1) : new Dictionary<string, object> { { "gone", true } }; }
      catch (Exception) { after = new Dictionary<string, object> { { "gone", true } }; }
    }
    return new Dictionary<string, object> { { "ok", true }, { "action", action }, { "how", how }, { "element", after } };
  }

  // ---------------- OCR ----------------

  static T Wait<T>(IAsyncOperation<T> op) {
    while (op.Status == AsyncStatus.Started) Thread.Sleep(5);
    if (op.Status != AsyncStatus.Completed) throw new Exception("Text recognition failed (" + op.Status + ").");
    return op.GetResults();
  }

  /** The window's (or the whole screen's) pixels, and where they are on screen. */
  static Bitmap Capture(IntPtr h, out int originX, out int originY) {
    if (h == IntPtr.Zero) {
      originX = GetSystemMetrics(76); originY = GetSystemMetrics(77);
      int w = GetSystemMetrics(78), hh = GetSystemMetrics(79);
      var screen = new Bitmap(w, hh, PixelFormat.Format32bppArgb);
      using (var g = Graphics.FromImage(screen)) g.CopyFromScreen(originX, originY, 0, 0, screen.Size);
      return screen;
    }
    RECT r;
    if (DwmGetWindowAttribute(h, 9, out r, Marshal.SizeOf(typeof(RECT))) != 0) GetWindowRect(h, out r);
    RECT full; GetWindowRect(h, out full);
    var bmp = new Bitmap(Math.Max(1, full.Right - full.Left), Math.Max(1, full.Bottom - full.Top), PixelFormat.Format32bppArgb);
    using (var g = Graphics.FromImage(bmp)) { var dc = g.GetHdc(); PrintWindow(h, dc, 2); g.ReleaseHdc(dc); }
    // Crop the invisible resize border (DWM frame bounds), so positions match the window as seen.
    int dx = r.Left - full.Left, dy = r.Top - full.Top, cw = r.Right - r.Left, ch = r.Bottom - r.Top;
    originX = r.Left; originY = r.Top;
    if (dx == 0 && dy == 0 && cw == bmp.Width && ch == bmp.Height) return bmp;
    var cropped = bmp.Clone(new Rectangle(dx, dy, Math.Min(cw, bmp.Width - dx), Math.Min(ch, bmp.Height - dy)), PixelFormat.Format32bppArgb);
    bmp.Dispose();
    return cropped;
  }

  static List<object> Recognize(IntPtr h, out int originX, out int originY) {
    using (var bmp = Capture(h, out originX, out originY)) {
      var engine = OcrEngine.TryCreateFromUserProfileLanguages();
      if (engine == null) throw new Exception("Windows text recognition is not available (no OCR language installed).");
      // OcrEngine.MaxImageDimension is 10000 px; the screen is far below that.
      var data = bmp.LockBits(new Rectangle(0, 0, bmp.Width, bmp.Height), ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
      var bytes = new byte[data.Stride * bmp.Height];
      Marshal.Copy(data.Scan0, bytes, 0, bytes.Length);
      bmp.UnlockBits(data);
      // Windows drawn by the GPU (Electron, browsers, games) come back with alpha 0: transparent reads as black.
      for (int i = 3; i < bytes.Length; i += 4) bytes[i] = 255;
      var writer = new DataWriter();
      writer.WriteBytes(bytes);
      var soft = SoftwareBitmap.CreateCopyFromBuffer(writer.DetachBuffer(), BitmapPixelFormat.Bgra8, bmp.Width, bmp.Height, BitmapAlphaMode.Premultiplied);
      var result = Wait(engine.RecognizeAsync(soft));
      var lines = new List<object>();
      int ox = originX, oy = originY;
      foreach (var line in result.Lines) {
        var words = line.Words.Select(w => new Dictionary<string, object> { { "text", w.Text }, { "x", ox + (int)w.BoundingRect.X }, { "y", oy + (int)w.BoundingRect.Y }, { "w", (int)w.BoundingRect.Width }, { "h", (int)w.BoundingRect.Height } }).ToList();
        int x0 = words.Min(w => (int)w["x"]), y0 = words.Min(w => (int)w["y"]);
        int x1 = words.Max(w => (int)w["x"] + (int)w["w"]), y1 = words.Max(w => (int)w["y"] + (int)w["h"]);
        lines.Add(new Dictionary<string, object> { { "text", line.Text }, { "x", x0 }, { "y", y0 }, { "w", x1 - x0 }, { "h", y1 - y0 }, { "words", words } });
      }
      return lines;
    }
  }

  static object Ocr() {
    int ox, oy;
    var lines = Recognize(Hwnd(Arg("hwnd")), out ox, out oy);
    return new Dictionary<string, object> { { "ok", true }, { "originX", ox }, { "originY", oy }, { "text", string.Join("\n", lines.Select(l => (string)((Dictionary<string, object>)l)["text"])) }, { "lines", lines } };
  }

  // ---------------- Waiting ----------------

  static object FindText(IntPtr h, string text) {
    int ox, oy;
    foreach (Dictionary<string, object> line in Recognize(h, out ox, out oy)) {
      if (((string)line["text"]).IndexOf(text, StringComparison.OrdinalIgnoreCase) >= 0) return line;
    }
    return null;
  }

  static object FindWindowByTitle(string title) {
    foreach (AutomationElement w in AutomationElement.RootElement.FindAll(TreeScope.Children, Condition.TrueCondition)) {
      string name = w.Current.Name ?? "";
      if (name.IndexOf(title, StringComparison.OrdinalIgnoreCase) >= 0 && w.Current.NativeWindowHandle != 0 && IsWindowVisible(new IntPtr(w.Current.NativeWindowHandle)))
        return new Dictionary<string, object> { { "hwnd", "0x" + w.Current.NativeWindowHandle.ToString("X") }, { "title", name } };
    }
    return null;
  }

  static object WaitFor() {
    string kind = (Arg("kind") ?? "").ToLowerInvariant();
    bool gone = Arg("gone") == "1";
    int timeout = IntArg("timeout", 30);
    string text = Text("text"), title = Text("title");
    var started = DateTime.UtcNow;
    while (true) {
      object found = null;
      try {
        if (kind == "window") { if (title == null) throw new Exception("Give the window title (or part of it)."); found = FindWindowByTitle(title); }
        else if (kind == "element") { var h = Hwnd(Arg("hwnd")); found = Describe(Find(Root(h)), -1); }
        else if (kind == "text") { if (text == null) throw new Exception("Give the text to wait for."); found = FindText(Hwnd(Arg("hwnd")), text); }
        else throw new Exception("Wait for a window, element, or text.");
      }
      catch (Exception error) {
        // "Not there yet" is the normal case while waiting; other problems end the wait.
        if (!(error.Message.StartsWith("No such control") || error.Message.StartsWith("No control with id") || error is ElementNotAvailableException)) throw;
      }
      double seconds = (DateTime.UtcNow - started).TotalSeconds;
      if ((found != null) != gone)
        return new Dictionary<string, object> { { "ok", true }, { "met", true }, { "seconds", Math.Round(seconds, 1) }, { "found", found } };
      if (seconds >= timeout)
        return new Dictionary<string, object> { { "ok", true }, { "met", false }, { "seconds", Math.Round(seconds, 1) } };
      Thread.Sleep(kind == "text" ? 500 : 250);
    }
  }

  [STAThread]
  static int Main(string[] argv) {
    try { if (SetProcessDpiAwarenessContext(new IntPtr(-4)) == IntPtr.Zero) SetProcessDPIAware(); } catch { SetProcessDPIAware(); }
    Console.OutputEncoding = new UTF8Encoding(false);
    try {
      foreach (var a in argv.Skip(1)) { int eq = a.IndexOf('='); if (eq > 0) Args[a.Substring(0, eq)] = a.Substring(eq + 1); }
      object reply;
      switch (argv.Length > 0 ? argv[0] : "") {
        case "tree": reply = Tree(); break;
        case "act": reply = Act(); break;
        case "ocr": reply = Ocr(); break;
        case "wait": reply = WaitFor(); break;
        default: throw new Exception("Use tree, act, ocr, or wait.");
      }
      Console.Write(Json.Serialize(reply));
      return 0;
    }
    catch (Exception error) {
      var inner = error is AggregateException && error.InnerException != null ? error.InnerException : error;
      Console.Write(Json.Serialize(new Dictionary<string, object> { { "ok", false }, { "error", inner.Message } }));
      return 1;
    }
  }
}
