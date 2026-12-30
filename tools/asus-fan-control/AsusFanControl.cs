/*
 * ASUS Fan Control for the ASUS G551JM (and similar 2014-2015 ASUS laptops with the ATK ACPI interface).
 *
 * What this laptop's BIOS allows (read through \\.\ATKACPI, the ASUS ATK Package driver):
 *   - temperature: device 0x00110011, in tenths of a Kelvin (the sensor the BIOS's own fan control uses);
 *   - fan level:   device 0x00110012, 0 off, 1 low, 2 medium, 3 high (read only: the BIOS refuses writes).
 * Profiles change how much heat the CPU makes, which is what the fans answer to, through a power plan of the
 * app's own ("ASUS Fan Control"): turbo boost, the maximum processor state, and the cooling policy.
 *
 * Fan modes set the fan itself, through ASUS's own fan service (ATK Package's ATKGFNEX: the COM object
 * AGFNEX.ImpAGFNEx, which hands the BIOS's AGFN fan function a real memory buffer). The BIOS function is
 * SFNV(fan, speed 0-255); fan 0 gives every fan back to the BIOS. Fixed speed and the fan curve hand the fan back
 * at 85 °C, and when the app exits.
 *
 *   AsusFanControl.exe                     the window and tray icon
 *   afc.exe --status                       (afc.exe: the same program for the command line)
 *   AsusFanControl.exe --status            temperature, fan level and profile, then exit
 *   AsusFanControl.exe --profile silent|balanced|performance|auto [--target 70]
 *   AsusFanControl.exe --restore           back to the power plan from before, then exit
 *   AsusFanControl.exe --fan auto|0-255 [--hold 10]   sets the fan (and back to auto after --hold seconds)
 *   AsusFanControl.exe --exit              asks the running app to close (fan and power plan back to Windows)
 *   AsusFanControl.exe --uninstall         fan and power plan back to Windows, then removes the app's plan, autostart,
 *                                          shortcuts and settings (the exe's folder stays: delete it yourself)
 */
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Runtime.InteropServices;
using System.Text.RegularExpressions;
using System.Windows.Forms;
using Microsoft.Win32;

[assembly: System.Reflection.AssemblyTitle("ASUS Fan Control")]
[assembly: System.Reflection.AssemblyVersion("1.1.0.0")]

namespace AsusFanControl {
  /// The ASUS ATK ACPI interface (the ATKACPI driver from ASUS's ATK Package).
  sealed class Atk : IDisposable {
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern IntPtr CreateFile(string name, uint access, uint share, IntPtr sa, uint disp, uint flags, IntPtr tmpl);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool DeviceIoControl(IntPtr h, uint code, byte[] inBuf, int inSize, byte[] outBuf, int outSize, out int returned, IntPtr overlapped);
    [DllImport("kernel32.dll")]
    static extern bool CloseHandle(IntPtr h);

    const uint Ioctl = 0x0022240C, DSTS = 0x53545344, INIT = 0x54494E49;
    public const uint Thermal = 0x00110011, FanLevel = 0x00110012;
    readonly IntPtr handle;

    public Atk() {
      handle = CreateFile(@"\\.\ATKACPI", 0xC0000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
      if (handle == new IntPtr(-1))
        throw new InvalidOperationException("The ASUS ATK driver is not available (install ASUS's ATK Package).");
      Call(INIT, 0, 0);
    }

    uint Call(uint method, uint a, uint b) {
      var buf = new byte[16];
      BitConverter.GetBytes(method).CopyTo(buf, 0);
      BitConverter.GetBytes(8u).CopyTo(buf, 4);
      BitConverter.GetBytes(a).CopyTo(buf, 8);
      BitConverter.GetBytes(b).CopyTo(buf, 12);
      var outBuf = new byte[16];
      int got;
      if (!DeviceIoControl(handle, Ioctl, buf, buf.Length, outBuf, outBuf.Length, out got, IntPtr.Zero))
        throw new InvalidOperationException("ATK call failed: " + Marshal.GetLastWin32Error());
      return BitConverter.ToUInt32(outBuf, 0);
    }

    /// The BIOS's thermal sensor, in °C.
    public double Temperature() { return (Call(DSTS, Thermal, 0) & 0xFFFF) / 10.0 - 273.15; }
    /// 0 off, 1 low, 2 medium, 3 high.
    public int Fan() { return (int)(Call(DSTS, FanLevel, 0) & 0xFF); }
    public void Dispose() { CloseHandle(handle); }

    public static string FanName(int level) {
      switch (level) { case 0: return "Off"; case 1: return "Low"; case 2: return "Medium"; case 3: return "High"; default: return "Level " + level; }
    }
  }

  [ComImport, Guid("8b236864-addf-4c82-ba22-f3c1f5728e43"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IImpAGFNEx {
    [PreserveSig] int GENERIC_IDENTIFY(IntPtr data, ref uint result);
    [PreserveSig] int GENERIC_FUNCTION(IntPtr data, ref uint result);
  }

  /// The BIOS's fan functions (AGFN, function group 0x13) through ASUS's own service. Every call runs on a thread
  /// of its own (an STA, as ASUS's object needs) with a time limit: if the service stops answering (it does for a few
  /// minutes after a program using it is killed), callers get an error at once instead of freezing.
  sealed class Agfn : IDisposable {
    readonly System.Collections.Concurrent.BlockingCollection<Action> work = new System.Collections.Concurrent.BlockingCollection<Action>();
    IImpAGFNEx com;
    IntPtr buf;
    volatile bool stuck;

    public Agfn() {
      var thread = new System.Threading.Thread(() => { foreach (var a in work.GetConsumingEnumerable()) a(); }) { IsBackground = true, Name = "ASUS fan service" };
      thread.SetApartmentState(System.Threading.ApartmentState.STA);
      thread.Start();
      Run(() => {
        var type = Type.GetTypeFromCLSID(new Guid("ce040e8e-719a-41cd-99c3-92bda47d732d"), false);
        if (type == null)
          throw new InvalidOperationException("ASUS's fan service (ATK Package, ATKGFNEX) is not installed.");
        com = (IImpAGFNEx)Activator.CreateInstance(type);
        buf = Marshal.AllocHGlobal(256);
        Marshal.Copy(new byte[256], 0, buf, 256);
        uint r = 0;
        com.GENERIC_IDENTIFY(buf, ref r);
        return 0;
      });
    }

    T Run<T>(Func<T> f) {
      if (stuck)
        throw new TimeoutException("ASUS's fan service is not answering.");
      T result = default(T);
      Exception error = null;
      var done = new System.Threading.ManualResetEventSlim();
      work.Add(() => {
        try { result = f(); }
        catch (Exception e) { error = e; }
        finally { done.Set(); stuck = false; }
      });
      if (!done.Wait(4000)) {
        stuck = true;
        throw new TimeoutException("ASUS's fan service is not answering.");
      }
      if (error != null) throw error;
      return result;
    }

    byte[] Call(ushort sfun, params byte[] args) {
      return Run(() => {
        var b = new byte[256];
        BitConverter.GetBytes((ushort)0x13).CopyTo(b, 0);
        BitConverter.GetBytes(sfun).CopyTo(b, 2);
        BitConverter.GetBytes((ushort)(8 + Math.Max(args.Length, 2))).CopyTo(b, 4);
        args.CopyTo(b, 8);
        Marshal.Copy(b, 0, buf, 256);
        uint result = 0;
        int hr = com.GENERIC_FUNCTION(buf, ref result);
        if (hr != 0)
          throw new InvalidOperationException("ASUS fan service error 0x" + hr.ToString("X8"));
        Marshal.Copy(buf, b, 0, 256);
        return b;
      });
    }

    /// Fan 1 at `speed` (0-255).
    public void Set(int speed) { Call(7, 1, (byte)Math.Max(0, Math.Min(255, speed))); }
    /// Every fan back to the BIOS's own control.
    public void Auto() { Call(7, 0, 0); }
    /// The BIOS's fan speed reading (tachometer RPM / 100 + 1), as RPM; 0 when it has none.
    public int Rpm() {
      var b = Call(6, 1, 0, 0, 0, 0);
      int v = (int)BitConverter.ToUInt32(b, 9);
      return v > 0 && v <= 60 ? (v - 1) * 100 : 0;
    }
    public void Dispose() {
      if (!stuck) {
        try { Run(() => { if (com != null) Marshal.ReleaseComObject(com); if (buf != IntPtr.Zero) Marshal.FreeHGlobal(buf); return 0; }); } catch { }
      }
      work.CompleteAdding();
    }
  }

  enum FanMode { Bios, Fixed, Curve }

  /// Fan modes: the BIOS's own control, a fixed speed, or a curve of temperature to speed. Both of ours hand the
  /// fan back to the BIOS at 85 °C (until it is under 78 °C again).
  sealed class FanControl {
    public FanMode Mode = FanMode.Bios;
    public int Fixed = 60;
    /// Curve points: temperature (°C) -> speed (%), in order.
    public int[] CurveT = { 45, 60, 72, 82 }, CurveP = { 20, 35, 60, 100 };
    public int Applied = -1;
    public bool Hot;
    public string Note = "";
    Agfn agfn;
    DateTime sentAt;
    public FanControl(Agfn agfn) { this.agfn = agfn; }
    /// ASUS's fan service answered after all (it was missing or busy at the start).
    public void Connect(Agfn service) { agfn = service; Applied = -1; }

    public int CurvePercent(double t) {
      if (t <= CurveT[0]) return CurveP[0];
      for (int i = 1; i < CurveT.Length; i++)
        if (t <= CurveT[i]) return (int)Math.Round(CurveP[i - 1] + (CurveP[i] - CurveP[i - 1]) * (t - CurveT[i - 1]) / Math.Max(1, CurveT[i] - CurveT[i - 1]));
      return CurveP[CurveP.Length - 1];
    }

    public void Tick(double t) {
      if (agfn == null) { Note = "ASUS's fan service is not available: the BIOS controls the fan."; return; }
      try { TickInner(t); }
      catch (TimeoutException) { Applied = -1; Note = "ASUS's fan service is not answering: the BIOS has the fan for now."; }
    }

    void TickInner(double t) {
      if (Mode == FanMode.Bios) { Release(); Note = "The BIOS controls the fan."; return; }
      if (t >= 85) Hot = true;
      else if (t < 78) Hot = false;
      if (Hot) { Release(); Note = "Over 85 °C: the BIOS has the fan until it is under 78 °C."; return; }
      int pct = Mode == FanMode.Fixed ? Fixed : CurvePercent(t);
      int speed = pct * 255 / 100;
      // Sent when it changes, and every 30 s in case the embedded controller took the fan back.
      if (Applied < 0 || Math.Abs(speed - Applied) >= 8 || (DateTime.Now - sentAt).TotalSeconds > 30) {
        agfn.Set(speed);
        Applied = speed;
        sentAt = DateTime.Now;
      }
      Note = (Mode == FanMode.Fixed ? "Fixed: " : "Curve at " + t.ToString("0") + " °C: ") + pct + "% (" + speed + "/255).";
    }

    public void Release() {
      if (agfn != null && Applied != -1) { try { agfn.Auto(); } catch { } }
      Applied = -1;
    }

    /// After sleep the embedded controller may have taken the fan back: the next tick sends the speed again.
    public void Resend() { Applied = -1; }
  }

  /// The app's own power plan and the settings that decide how much heat the CPU makes.
  static class Power {
    const string Boost = "be337238-0d82-4146-a960-4f3749d470c7"; // Processor performance boost mode: 0 off, 1 on, 2 aggressive
    const string MaxState = "bc5038f7-23e0-4960-96da-33abaf5935ec"; // Maximum processor state, %
    const string Cooling = "94d3a615-a899-4ac5-ae2b-e4d8f634367f"; // System cooling policy: 0 passive, 1 active
    const string Processor = "54533251-82be-4824-96c1-47b60b740d00";
    const string BalancedPlan = "381b4222-f694-41f0-9685-ff5bb260df2e";

    public static string Run(string args) {
      var p = new ProcessStartInfo("powercfg.exe", args) { UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true };
      using (var proc = Process.Start(p)) {
        string text = proc.StandardOutput.ReadToEnd() + proc.StandardError.ReadToEnd();
        proc.WaitForExit();
        if (proc.ExitCode != 0)
          throw new InvalidOperationException("powercfg " + args + ": " + text.Trim());
        return text;
      }
    }

    public static string Active() {
      var m = Regex.Match(Run("/getactivescheme"), "([0-9a-fA-F-]{36})");
      return m.Success ? m.Groups[1].Value.ToLowerInvariant() : BalancedPlan;
    }

    static bool Exists(string guid) { return Run("/list").ToLowerInvariant().Contains(guid); }

    /// The app's own plan (made once from Balanced), so Windows' plans are never changed.
    public static string Plan() {
      string guid = Settings.Get("plan", "");
      if (guid.Length == 36 && Exists(guid))
        return guid;
      var m = Regex.Match(Run("/duplicatescheme " + BalancedPlan), "([0-9a-fA-F-]{36})");
      if (!m.Success)
        throw new InvalidOperationException("Could not make the ASUS Fan Control power plan.");
      guid = m.Groups[1].Value.ToLowerInvariant();
      Run("/changename " + guid + " \"ASUS Fan Control\" \"Made by ASUS Fan Control; delete it with --restore.\"");
      Settings.Set("plan", guid);
      return guid;
    }

    /// Sets the three settings (on AC and battery) and makes the plan active.
    public static void Apply(int boost, int maxPercent, int cooling) {
      string plan = Plan();
      string before = Active();
      if (before != plan && Settings.Get("previous", "") == "")
        Settings.Set("previous", before);
      foreach (string which in new[] { "/setacvalueindex", "/setdcvalueindex" }) {
        Run(which + " " + plan + " " + Processor + " " + Boost + " " + boost);
        Run(which + " " + plan + " " + Processor + " " + MaxState + " " + maxPercent);
        Run(which + " " + plan + " " + Processor + " " + Cooling + " " + cooling);
      }
      Run("/setactive " + plan);
    }

    /// Only the maximum processor state (the Auto profile changes it often).
    public static void SetMax(int maxPercent) {
      string plan = Plan();
      Run("/setacvalueindex " + plan + " " + Processor + " " + MaxState + " " + maxPercent);
      Run("/setdcvalueindex " + plan + " " + Processor + " " + MaxState + " " + maxPercent);
      Run("/setactive " + plan);
    }

    /// Back to Windows' plan, and the app's plan deleted (--uninstall).
    public static void Uninstall() {
      Restore();
      string plan = Settings.Get("plan", "");
      if (plan.Length == 36 && Exists(plan)) {
        if (Active() == plan) Run("/setactive " + BalancedPlan);
        Run("/delete " + plan);
      }
    }

    /// Back to the plan from before the app changed it.
    public static void Restore() {
      string previous = Settings.Get("previous", "");
      Run("/setactive " + (previous.Length == 36 && Exists(previous) ? previous : BalancedPlan));
      Settings.Set("previous", "");
    }
  }

  /// Settings in %LOCALAPPDATA%\AsusFanControl\settings.txt (key=value lines).
  static class Settings {
    static readonly string File_ = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "AsusFanControl", "settings.txt");
    static Dictionary<string, string> Load() {
      var d = new Dictionary<string, string>();
      if (File.Exists(File_))
        foreach (string line in File.ReadAllLines(File_)) {
          int at = line.IndexOf('=');
          if (at > 0) d[line.Substring(0, at)] = line.Substring(at + 1);
        }
      return d;
    }
    public static string Get(string key, string fallback) { string v; return Load().TryGetValue(key, out v) ? v : fallback; }
    /// An integer setting within [min, max]; the fallback when it is missing or damaged.
    public static int Int(string key, int fallback, int min, int max) {
      int v;
      return int.TryParse(Get(key, ""), out v) ? Math.Max(min, Math.Min(max, v)) : fallback;
    }
    public static string Path_ { get { return File_; } }
    public static void Set(string key, string value) {
      var d = Load();
      d[key] = value;
      Directory.CreateDirectory(Path.GetDirectoryName(File_));
      var lines = new List<string>();
      foreach (var kv in d) lines.Add(kv.Key + "=" + kv.Value);
      File.WriteAllLines(File_, lines.ToArray());
    }
  }

  enum Profile { Silent, Balanced, Performance, Auto }

  /// Profiles, and the Auto profile's controller: it lowers the processor limit while the laptop runs hotter than
  /// the target, and raises it again once there is room, so the fans stay calmer without the BIOS losing control.
  sealed class Controller {
    public Profile Profile { get; private set; }
    /// False after "Windows plan": no profile is applied until one is picked again.
    public bool Active;
    public int Target = 75;
    public int Limit = 100;
    public string Note = "";

    public static Profile Parse(string name) { return (Profile)Enum.Parse(typeof(Profile), name, true); }

    public void Use(Profile profile) {
      Profile = profile;
      Active = true;
      switch (profile) {
        case Profile.Silent: Power.Apply(0, 80, 0); Limit = 80; Note = "Turbo off, CPU limited to 80%, passive cooling: the coolest and quietest."; break;
        case Profile.Balanced: Power.Apply(1, 100, 1); Limit = 100; Note = "Windows' defaults: turbo on, full speed, active cooling."; break;
        case Profile.Performance: Power.Apply(2, 100, 1); Limit = 100; Note = "Aggressive turbo, active cooling: fastest, loudest."; break;
        case Profile.Auto: Power.Apply(1, 100, 1); Limit = 100; Note = "Keeps the temperature near " + Target + " °C by limiting the CPU only when needed."; break;
      }
      Settings.Set("profile", profile.ToString());
      Settings.Set("target", Target.ToString());
    }

    /// Called every few seconds with the temperature; only the Auto profile acts.
    public void Tick(double temp) {
      if (!Active || Profile != Profile.Auto)
        return;
      int next = Limit;
      if (temp > Target + 2) next = Math.Max(50, Limit - (temp > Target + 8 ? 10 : 5));
      else if (temp < Target - 4) next = Math.Min(100, Limit + 5);
      if (next != Limit) {
        Limit = next;
        Power.SetMax(Limit);
      }
      Note = "Target " + Target + " °C: CPU limit now " + Limit + "%.";
    }
  }

  sealed class MainForm : Form {
    readonly Atk atk;
    readonly Controller control = new Controller();
    readonly NotifyIcon tray = new NotifyIcon();
    readonly Label tempLabel = new Label(), fanLabel = new Label(), noteLabel = new Label(), statusLabel = new Label();
    readonly Panel graph = new Panel();
    readonly List<double> temps = new List<double>();
    readonly Dictionary<Profile, RadioButton> radios = new Dictionary<Profile, RadioButton>();
    readonly TrackBar target = new TrackBar();
    readonly Label targetLabel = new Label();
    readonly CheckBox startup = new CheckBox();
    readonly Timer timer = new Timer();
    Agfn agfn;
    readonly FanControl fan;
    DateTime nextServiceTry;
    readonly Dictionary<FanMode, RadioButton> fanRadios = new Dictionary<FanMode, RadioButton>();
    readonly TrackBar fixedSpeed = new TrackBar();
    readonly Label fixedLabel = new Label(), fanNote = new Label();
    readonly NumericUpDown[] curveT = new NumericUpDown[4], curveP = new NumericUpDown[4];
    readonly List<int> fanPct = new List<int>();
    bool quitting, toldTray;
    /// A second start of the app asks this one to show itself (see Program.Main).
    public static readonly int ShowMessage = RegisterWindowMessage("AsusFanControl.Show");
    /// `afc.exe --exit` (the installer, the uninstaller) asks the running app to close properly with this.
    public static readonly int ExitMessage = RegisterWindowMessage("AsusFanControl.Exit");
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int RegisterWindowMessage(string name);

    public MainForm(Atk atk) {
      this.atk = atk;
      // AFC_NO_FAN_SERVICE (tests): behave as when ASUS's fan service is missing or not answering.
      try { agfn = Environment.GetEnvironmentVariable("AFC_NO_FAN_SERVICE") == null ? new Agfn() : null; } catch { agfn = null; }
      fan = new FanControl(agfn);
      Text = "ASUS Fan Control";
      // Laid out at 96 DPI; Windows' scaling is applied when the window is made (the process is DPI aware).
      AutoScaleDimensions = new SizeF(96f, 96f);
      AutoScaleMode = AutoScaleMode.Dpi;
      Font = new Font("Segoe UI", 9.5f);
      ClientSize = new Size(460, 660);
      FormBorderStyle = FormBorderStyle.FixedSingle;
      MaximizeBox = false;
      BackColor = Color.FromArgb(24, 26, 31);
      ForeColor = Color.Gainsboro;
      Icon = MakeIcon(null);

      tempLabel.SetBounds(16, 12, 200, 48);
      tempLabel.Font = new Font("Segoe UI Semibold", 26f);
      fanLabel.SetBounds(230, 22, 214, 34);
      fanLabel.Font = new Font("Segoe UI", 14f);
      fanLabel.TextAlign = ContentAlignment.MiddleRight;
      graph.SetBounds(16, 66, 428, 120);
      graph.BackColor = Color.FromArgb(16, 18, 22);
      graph.Paint += DrawGraph;
      Controls.AddRange(new Control[] { tempLabel, fanLabel, graph });

      var group = new GroupBox { Text = "Profile", ForeColor = Color.Gainsboro };
      group.SetBounds(16, 196, 428, 150);
      int y = 22;
      foreach (Profile p in Enum.GetValues(typeof(Profile))) {
        var r = new RadioButton { Text = p.ToString(), Tag = p, AutoSize = true, Location = new Point(14, y) };
        r.CheckedChanged += (s, e) => { if (r.Checked) Use((Profile)r.Tag); };
        radios[p] = r;
        group.Controls.Add(r);
        y += 26;
      }
      target.AutoSize = false;
      target.SetRange(60, 90);
      target.TickFrequency = 5;
      target.SetBounds(130, 100, 200, 30);
      target.ValueChanged += (s, e) => {
        control.Target = target.Value;
        targetLabel.Text = "Auto target " + target.Value + " °C";
        Settings.Set("target", target.Value.ToString());
      };
      targetLabel.SetBounds(130, 76, 260, 22);
      group.Controls.Add(target);
      group.Controls.Add(targetLabel);
      Controls.Add(group);

      var fanGroup = new GroupBox { Text = "Fan", ForeColor = Color.Gainsboro };
      fanGroup.SetBounds(16, 352, 428, 178);
      int fy = 22;
      foreach (FanMode m in Enum.GetValues(typeof(FanMode))) {
        var r = new RadioButton { Text = m == FanMode.Bios ? "BIOS (automatic)" : m == FanMode.Fixed ? "Fixed speed" : "Fan curve", Tag = m, AutoSize = true, Location = new Point(14, fy), Enabled = agfn != null || m == FanMode.Bios };
        r.CheckedChanged += (s, e) => {
          if (!r.Checked) return;
          fan.Mode = (FanMode)r.Tag;
          // Without ASUS's service only BIOS can be picked: that fallback is not saved over the user's choice.
          if (agfn != null) Settings.Set("fanMode", fan.Mode.ToString());
          ApplyFan();
        };
        fanRadios[m] = r;
        fanGroup.Controls.Add(r);
        fy += 26;
      }
      fixedSpeed.AutoSize = false;
      fixedSpeed.SetRange(0, 100);
      fixedSpeed.TickFrequency = 10;
      fixedSpeed.SetBounds(170, 44, 240, 30);
      fixedLabel.SetBounds(170, 22, 240, 22);
      fixedSpeed.ValueChanged += (s, e) => {
        fan.Fixed = fixedSpeed.Value;
        fixedLabel.Text = "Fixed speed " + fixedSpeed.Value + "%";
        Settings.Set("fanFixed", fixedSpeed.Value.ToString());
        if (fan.Mode == FanMode.Fixed) ApplyFan();
      };
      fanGroup.Controls.Add(fixedSpeed);
      fanGroup.Controls.Add(fixedLabel);
      var curveLabel = new Label { Text = "Curve: °C → % at four points", AutoSize = true, Location = new Point(14, 102) };
      fanGroup.Controls.Add(curveLabel);
      int[] savedT = Ints(Settings.Get("curveT", ""), new[] { 45, 60, 72, 82 }, 30, 95), savedP = Ints(Settings.Get("curveP", ""), new[] { 20, 35, 60, 100 }, 0, 100);
      for (int i = 0; i < 4; i++) {
        curveT[i] = new NumericUpDown { Minimum = 30, Maximum = 95, Value = savedT[i], Width = 46, Location = new Point(14 + i * 102, 124) };
        curveP[i] = new NumericUpDown { Minimum = 0, Maximum = 100, Value = savedP[i], Width = 46, Location = new Point(62 + i * 102, 124) };
        curveT[i].ValueChanged += (s, e) => SaveCurve();
        curveP[i].ValueChanged += (s, e) => SaveCurve();
        fanGroup.Controls.Add(curveT[i]);
        fanGroup.Controls.Add(curveP[i]);
      }
      fanNote.SetBounds(14, 152, 400, 20);
      fanNote.ForeColor = Color.Silver;
      fanGroup.Controls.Add(fanNote);
      Controls.Add(fanGroup);

      noteLabel.SetBounds(16, 540, 428, 40);
      noteLabel.ForeColor = Color.Silver;
      statusLabel.SetBounds(16, 582, 428, 22);
      statusLabel.ForeColor = Color.Gray;
      startup.Text = "Start with Windows (in the tray)";
      startup.SetBounds(16, 610, 260, 24);
      startup.Checked = Registry.GetValue(@"HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Run", "AsusFanControl", null) != null;
      startup.CheckedChanged += (s, e) => {
        using (var run = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Run", true)) {
          if (startup.Checked) run.SetValue("AsusFanControl", "\"" + Application.ExecutablePath + "\" --tray");
          else run.DeleteValue("AsusFanControl", false);
        }
      };
      var restore = new Button { Text = "Windows plan", FlatStyle = FlatStyle.Flat };
      restore.SetBounds(304, 608, 140, 28);
      restore.Click += (s, e) => {
        try { Power.Restore(); } catch (Exception re) { statusLabel.Text = re.Message; return; }
        control.Active = false;
        foreach (var r in radios.Values) r.Checked = false;
        noteLabel.Text = "No profile: Windows' own power plan is on.";
        statusLabel.Text = "Back on your previous power plan (until you pick a profile).";
      };
      Controls.AddRange(new Control[] { noteLabel, statusLabel, startup, restore });

      var menu = new ContextMenuStrip();
      menu.Items.Add("Open", null, (s, e) => ShowWindow());
      foreach (Profile p in Enum.GetValues(typeof(Profile))) {
        Profile q = p;
        menu.Items.Add(p.ToString(), null, (s, e) => radios[q].Checked = true);
      }
      menu.Items.Add(new ToolStripSeparator());
      menu.Items.Add("Fan: back to BIOS (automatic)", null, (s, e) => fanRadios[FanMode.Bios].Checked = true);
      menu.Items.Add("Exit (fan and power plan back to Windows)", null, (s, e) => { quitting = true; Close(); });
      tray.ContextMenuStrip = menu;
      tray.DoubleClick += (s, e) => ShowWindow();
      tray.Visible = true;

      control.Target = Settings.Int("target", 75, 60, 90);
      target.Value = Math.Max(60, Math.Min(90, control.Target));
      targetLabel.Text = "Auto target " + target.Value + " °C";
      Profile saved;
      try { saved = Controller.Parse(Settings.Get("profile", "Balanced")); } catch { saved = Profile.Balanced; }
      radios[saved].Checked = true;
      fixedSpeed.Value = Settings.Int("fanFixed", 60, 0, 100);
      fan.Fixed = fixedSpeed.Value;
      fixedLabel.Text = "Fixed speed " + fixedSpeed.Value + "%";
      SaveCurve();
      fanRadios[agfn == null ? FanMode.Bios : SavedFanMode()].Checked = true;
      if (agfn == null) fanNote.Text = "ASUS's fan service (ATK Package) is not available: the BIOS controls the fan.";

      Microsoft.Win32.SystemEvents.PowerModeChanged += OnPower;
      timer.Interval = 2000;
      timer.Tick += (s, e) => Sample();
      timer.Start();
      Sample();
    }

    void OnPower(object sender, Microsoft.Win32.PowerModeChangedEventArgs e) {
      if (e.Mode == Microsoft.Win32.PowerModes.Resume)
        BeginInvoke((Action)(() => { fan.Resend(); Sample(); }));
    }

    static FanMode SavedFanMode() {
      try { return (FanMode)Enum.Parse(typeof(FanMode), Settings.Get("fanMode", "Bios")); } catch { return FanMode.Bios; }
    }

    /// Without ASUS's fan service, tries again every 30 s; once it answers, the fan controls and saved mode come back.
    void RetryService() {
      if (agfn != null || DateTime.Now < nextServiceTry || Environment.GetEnvironmentVariable("AFC_NO_FAN_SERVICE") != null)
        return;
      nextServiceTry = DateTime.Now.AddSeconds(30);
      try { agfn = new Agfn(); } catch { return; }
      fan.Connect(agfn);
      foreach (var r in fanRadios.Values) r.Enabled = true;
      fanRadios[SavedFanMode()].Checked = true;
      ApplyFan();
      statusLabel.Text = "ASUS's fan service is answering: fan control is back.";
    }

    void ApplyFan() {
      try { fan.Tick(atk.Temperature()); } catch (Exception fe) { fan.Note = fe.Message; }
      fanNote.Text = fan.Note;
    }

    static int[] Ints(string text, int[] fallback, int min, int max) {
      var parts = text.Split(',');
      if (parts.Length != fallback.Length) return fallback;
      var out_ = new int[parts.Length];
      for (int i = 0; i < parts.Length; i++) {
        int v;
        if (!int.TryParse(parts[i], out v)) return fallback;
        out_[i] = Math.Max(min, Math.Min(max, v));
      }
      return out_;
    }

    protected override void WndProc(ref Message m) {
      if (m.Msg == ShowMessage) { ShowWindow(); return; }
      if (m.Msg == ExitMessage) { quitting = true; Close(); return; }
      base.WndProc(ref m);
    }

    void SaveCurve() {
      for (int i = 0; i < 4; i++) { fan.CurveT[i] = (int)curveT[i].Value; fan.CurveP[i] = (int)curveP[i].Value; }
      Array.Sort(fan.CurveT, fan.CurveP);
      Settings.Set("curveT", string.Join(",", Array.ConvertAll(fan.CurveT, x => x.ToString())));
      Settings.Set("curveP", string.Join(",", Array.ConvertAll(fan.CurveP, x => x.ToString())));
    }

    void Use(Profile p) {
      try {
        control.Use(p);
        statusLabel.Text = "Profile " + p + " is on.";
      }
      catch (Exception e) { statusLabel.Text = e.Message; }
      noteLabel.Text = control.Note;
    }

    void Sample() {
      try {
        RetryService();
        double t = atk.Temperature();
        int f = atk.Fan();
        control.Tick(t);
        try { fan.Tick(t); } catch (Exception fe) { fan.Note = fe.Message; }
        fanNote.Text = fan.Note;
        bool manual = fan.Applied >= 0;
        temps.Add(t);
        // The bars: the BIOS's level (0-3) as a share, or the speed the app set.
        fanPct.Add(manual ? fan.Applied * 100 / 255 : f * 100 / 3);
        if (temps.Count > 60) { temps.RemoveAt(0); fanPct.RemoveAt(0); }
        // The BIOS's speed reading stops while the fan is manual: shown only under the BIOS's control.
        int rpm = 0;
        if (agfn != null && !manual) { try { rpm = agfn.Rpm(); } catch { } }
        tempLabel.Text = t.ToString("0") + " °C";
        tempLabel.ForeColor = t >= 85 ? Color.OrangeRed : t >= 75 ? Color.Orange : Color.FromArgb(120, 210, 255);
        fanLabel.Text = "Fan: " + (manual ? fan.Applied * 100 / 255 + "% (set)" : Atk.FanName(f) + (rpm > 0 ? " · " + rpm + " rpm" : ""));
        noteLabel.Text = control.Note;
        var old = tray.Icon;
        tray.Icon = MakeIcon(((int)Math.Round(t)).ToString());
        if (old != null) DestroyIcon(old.Handle);
        string tip = "ASUS Fan Control: " + t.ToString("0") + " °C, fan " + (manual ? fan.Applied * 100 / 255 + "%" : Atk.FanName(f));
        tray.Text = tip.Length > 63 ? tip.Substring(0, 63) : tip;
        graph.Invalidate();
      }
      catch (Exception e) { statusLabel.Text = e.Message; }
    }

    void DrawGraph(object sender, PaintEventArgs e) {
      var g = e.Graphics;
      g.SmoothingMode = SmoothingMode.AntiAlias;
      int w = graph.Width, h = graph.Height;
      using (var grid = new Pen(Color.FromArgb(40, 44, 52)))
        for (int c = 40; c <= 100; c += 20) {
          float gy = h - (float)(c - 30) / 70 * h;
          g.DrawLine(grid, 0, gy, w, gy);
          g.DrawString(c + "°", Font, Brushes.DimGray, 2, gy + 1);
        }
      if (temps.Count < 2) return;
      float dx = (float)w / 59;
      for (int i = 0; i < fanPct.Count; i++) {
        float bh = fanPct[i] / 100f * (h / 2f);
        using (var b = new SolidBrush(Color.FromArgb(50, 120, 210, 255)))
          g.FillRectangle(b, i * dx, h - bh, dx, bh);
      }
      var pts = new PointF[temps.Count];
      for (int i = 0; i < temps.Count; i++)
        pts[i] = new PointF(i * dx, h - (float)(Math.Max(30, Math.Min(100, temps[i])) - 30) / 70 * h);
      using (var pen = new Pen(Color.FromArgb(120, 210, 255), 2))
        g.DrawLines(pen, pts);
      using (var small = new Font(Font.FontFamily, 8f)) {
        string legend = "temperature (line) · fan (bars) · 2 min";
        g.DrawString(legend, small, Brushes.DimGray, w - g.MeasureString(legend, small).Width - 4, h - 18);
      }
    }

    [DllImport("user32.dll")] static extern bool DestroyIcon(IntPtr h);

    /// The tray icon: the temperature as a number, or a fan symbol.
    static Icon MakeIcon(string text) {
      using (var bmp = new Bitmap(32, 32)) {
        using (var g = Graphics.FromImage(bmp)) {
          g.Clear(Color.Transparent);
          g.SmoothingMode = SmoothingMode.AntiAlias;
          g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.AntiAliasGridFit;
          if (text == null) {
            using (var b = new SolidBrush(Color.FromArgb(120, 210, 255)))
              for (int k = 0; k < 3; k++) g.FillPie(b, 2, 2, 28, 28, k * 120, 60);
          }
          else {
            using (var bg = new SolidBrush(Color.FromArgb(24, 26, 31))) g.FillEllipse(bg, 0, 0, 32, 32);
            using (var f = new Font("Segoe UI Semibold", text.Length > 2 ? 13f : 18f, GraphicsUnit.Pixel))
            using (var b = new SolidBrush(Color.White)) {
              var size = g.MeasureString(text, f);
              g.DrawString(text, f, b, (32 - size.Width) / 2, (32 - size.Height) / 2);
            }
          }
        }
        return Icon.FromHandle(bmp.GetHicon());
      }
    }

    void ShowWindow() { Show(); WindowState = FormWindowState.Normal; Activate(); }

    protected override void OnResize(EventArgs e) {
      base.OnResize(e);
      if (WindowState == FormWindowState.Minimized) Hide();
    }

    protected override void OnFormClosing(FormClosingEventArgs e) {
      // Closing the window keeps it in the tray; Exit (tray menu) or Windows shutting down ends it.
      if (!quitting && e.CloseReason == CloseReason.UserClosing) {
        e.Cancel = true;
        Hide();
        if (!toldTray) {
          toldTray = true;
          tray.ShowBalloonTip(4000, "ASUS Fan Control is still running", "It keeps your fan and profile settings from the tray. Right-click its icon to exit.", ToolTipIcon.Info);
        }
        return;
      }
      timer.Stop();
      Microsoft.Win32.SystemEvents.PowerModeChanged -= OnPower;
      fan.Release();
      try { Power.Restore(); } catch { }
      tray.Visible = false;
      base.OnFormClosing(e);
    }
  }

  static class Program {
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
    /// Held for the app's whole life (a static field, so it is never collected): one copy at a time.
    static System.Threading.Mutex single;
    [DllImport("user32.dll")] static extern bool PostMessage(IntPtr hwnd, int msg, IntPtr w, IntPtr l);

    [STAThread]
    static int Main(string[] args) {
      try {
        if (Array.IndexOf(args, "--status") >= 0) {
          using (var atk = new Atk())
            Console.WriteLine("temperature " + atk.Temperature().ToString("0.0") + " C, fan " + Atk.FanName(atk.Fan()) + " (" + atk.Fan() + "), power plan " + Power.Active() + (Power.Active() == Settings.Get("plan", "") ? " (ASUS Fan Control, " + Settings.Get("profile", "?") + ")" : ""));
          return 0;
        }
        int at = Array.IndexOf(args, "--profile");
        if (at >= 0 && at + 1 < args.Length) {
          var c = new Controller();
          int t = Array.IndexOf(args, "--target");
          if (t >= 0 && t + 1 < args.Length) c.Target = int.Parse(args[t + 1]);
          c.Use(Controller.Parse(args[at + 1]));
          Console.WriteLine("profile " + c.Profile + ": " + c.Note);
          return 0;
        }
        int fa = Array.IndexOf(args, "--fan");
        if (fa >= 0 && fa + 1 < args.Length) {
          using (var agfn = new Agfn()) {
            if (args[fa + 1] == "auto") { agfn.Auto(); Console.WriteLine("fan: back to the BIOS"); return 0; }
            int speed = int.Parse(args[fa + 1]);
            int hold = Array.IndexOf(args, "--hold");
            int seconds = hold >= 0 && hold + 1 < args.Length ? int.Parse(args[hold + 1]) : 10;
            agfn.Set(speed);
            Console.WriteLine("fan: " + speed + "/255 for " + seconds + " s");
            try {
              for (int i = 0; i < seconds; i++) {
                System.Threading.Thread.Sleep(1000);
                using (var atk = new Atk()) Console.WriteLine("  " + (i + 1) + " s: " + atk.Temperature().ToString("0") + " C, " + agfn.Rpm() + " rpm");
              }
            }
            finally { agfn.Auto(); Console.WriteLine("fan: back to the BIOS"); }
          }
          return 0;
        }
        if (Array.IndexOf(args, "--exit") >= 0 || Array.IndexOf(args, "--uninstall") >= 0) {
          // The running window closes itself properly: fan and power plan back, its link to ASUS's service released.
          PostMessage((IntPtr)0xFFFF, MainForm.ExitMessage, IntPtr.Zero, IntPtr.Zero);
          // Wait for the window app to end. Not counting this process itself: started as AsusFanControl.exe --exit, it
          // has the same name, so it used to wait the full 10 s and report "did not close" even when the window closed.
          int self = System.Diagnostics.Process.GetCurrentProcess().Id;
          Func<bool> windowRunning = () => {
            foreach (var p in System.Diagnostics.Process.GetProcessesByName("AsusFanControl"))
              if (p.Id != self) return true;
            return false;
          };
          var until = DateTime.Now.AddSeconds(10);
          while (DateTime.Now < until && windowRunning())
            System.Threading.Thread.Sleep(200);
          bool closed = !windowRunning();
          if (Array.IndexOf(args, "--exit") >= 0) {
            Console.WriteLine(closed ? "ASUS Fan Control closed" : "ASUS Fan Control did not close");
            return closed ? 0 : 1;
          }
        }
        if (Array.IndexOf(args, "--uninstall") >= 0) {
          try { using (var a = new Agfn()) a.Auto(); } catch { }
          Power.Uninstall();
          using (var run = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Run", true))
            if (run != null) run.DeleteValue("AsusFanControl", false);
          foreach (var folder in new[] { Environment.GetFolderPath(Environment.SpecialFolder.Programs), Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory) }) {
            string link = Path.Combine(folder, "ASUS Fan Control.lnk");
            if (File.Exists(link)) File.Delete(link);
          }
          if (File.Exists(Settings.Path_)) File.Delete(Settings.Path_);
          Console.WriteLine("uninstalled: fan and power plan are Windows' again; delete " + AppDomain.CurrentDomain.BaseDirectory + " to finish");
          return 0;
        }
        if (Array.IndexOf(args, "--restore") >= 0) {
          Power.Restore();
          Console.WriteLine("back on " + Power.Active());
          return 0;
        }
        // One copy at a time: a second start shows the running one.
        bool first;
        single = new System.Threading.Mutex(true, @"Local\AsusFanControl", out first);
        if (!first) {
          PostMessage((IntPtr)0xFFFF, MainForm.ShowMessage, IntPtr.Zero, IntPtr.Zero);
          return 0;
        }
        SetProcessDPIAware();
        Application.EnableVisualStyles();
        // A crash must not leave the fan at a fixed speed: errors in the window's own code, and everywhere else.
        Application.SetUnhandledExceptionMode(UnhandledExceptionMode.CatchException);
        Application.ThreadException += (s, e) => {
          try { using (var a = new Agfn()) a.Auto(); } catch { }
          MessageBox.Show("Something went wrong, so the fan is back under the BIOS's control.\n\n" + e.Exception.Message, "ASUS Fan Control", MessageBoxButtons.OK, MessageBoxIcon.Warning);
        };
        AppDomain.CurrentDomain.UnhandledException += (s, e) => { try { using (var a = new Agfn()) a.Auto(); } catch { } };
        using (var atk = new Atk()) {
          var form = new MainForm(atk);
          if (Array.IndexOf(args, "--tray") >= 0) {
            form.WindowState = FormWindowState.Minimized;
            form.ShowInTaskbar = true;
          }
          Application.Run(form);
        }
        return 0;
      }
      catch (Exception e) {
        try { File.AppendAllText(Path.Combine(Path.GetDirectoryName(Settings.Path_), "error.log"), DateTime.Now.ToString("s") + " " + e + Environment.NewLine); } catch { }
        if (Environment.UserInteractive && args.Length == 0 || Array.IndexOf(args, "--tray") >= 0)
          MessageBox.Show(e.Message, "ASUS Fan Control", MessageBoxButtons.OK, MessageBoxIcon.Error);
        Console.Error.WriteLine(e.Message);
        return 1;
      }
    }
  }
}
