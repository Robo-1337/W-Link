/*
 * W-Link's updater: puts a new W-Link Node exe in place while the node is closed, and undoes it when the new one does not
 * start. The node checked the new exe's signature and SHA-256, starts this program, and quits. Then it:
 *
 *   1. waits until the node has ended and its exe is free;
 *   2. checks the new exe's SHA-256 again, keeps the old exe as NAME.previous.exe, and puts the new one in its place;
 *   3. starts it and waits for update-health.json, which the new node writes once it listens;
 *   4. without that, keeps it as NAME.failed.exe, puts the previous exe back, and starts that.
 *
 *   wlink-update.exe mode=update|rollback target=EXE [incoming=EXE sha256=HEX] pid=N data=DIR [seconds=60]
 *
 * Steps go to update.log in the settings folder, the outcome to update-result.json, which the node shows when it starts.
 */
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

static class WLinkUpdate {
  static readonly Dictionary<string, string> Args = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
  static string Arg(string name) { string v; return Args.TryGetValue(name, out v) ? v : null; }
  static string data, mode, health;

  static void Say(string text) {
    try { File.AppendAllText(Path.Combine(data, "update.log"), DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + " " + text + Environment.NewLine, new UTF8Encoding(false)); } catch { }
  }

  static int Finish(bool ok, string text) {
    Say(text);
    long at = (long)(DateTime.UtcNow - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds;
    string file = Path.Combine(data, "update-result.json");
    File.WriteAllText(file + ".tmp", new JavaScriptSerializer().Serialize(new Dictionary<string, object> { { "ok", ok }, { "mode", mode }, { "message", text }, { "at", at } }), new UTF8Encoding(false));
    File.Delete(file);
    File.Move(file + ".tmp", file);
    return ok ? 0 : 1;
  }

  /** Waits until nothing uses the file (the portable exe stays in use until its window program ended). */
  static bool Free(string path, int seconds) {
    var watch = Stopwatch.StartNew();
    for (;;) {
      try { using (File.Open(path, FileMode.Open, FileAccess.ReadWrite, FileShare.None)) return true; }
      catch (FileNotFoundException) { return false; }
      catch { }
      if (watch.Elapsed.TotalSeconds > seconds) return false;
      Thread.Sleep(250);
    }
  }

  /** Moves a file, waiting out a scanner that holds a new file for a moment. */
  static void Move(string from, string to) {
    for (int i = 0; ; i++) {
      try { File.Move(from, to); return; }
      catch (IOException) { if (i >= 40) throw; }
      catch (UnauthorizedAccessException) { if (i >= 40) throw; }
      Thread.Sleep(250);
    }
  }

  static string Sha256(string file) {
    using (var sha = SHA256.Create()) using (var stream = File.OpenRead(file)) return BitConverter.ToString(sha.ComputeHash(stream)).Replace("-", "").ToLowerInvariant();
  }

  static Process Launch(string exe) {
    File.Delete(health);
    return Process.Start(new ProcessStartInfo(exe) { UseShellExecute = false, WorkingDirectory = Path.GetDirectoryName(exe) });
  }

  static bool Healthy(int seconds) {
    var watch = Stopwatch.StartNew();
    while (watch.Elapsed.TotalSeconds < seconds) {
      Thread.Sleep(500);
      if (File.Exists(health)) return true;
    }
    return false;
  }

  static void EndTree(Process process) {
    try {
      using (var kill = Process.Start(new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "taskkill.exe"), "/PID " + process.Id + " /T /F") { UseShellExecute = false, CreateNoWindow = true })) kill.WaitForExit(20000);
      process.WaitForExit(20000);
    } catch { }
  }

  static int Main(string[] argv) {
    foreach (var a in argv) { int eq = a.IndexOf('='); if (eq > 0) Args[a.Substring(0, eq)] = a.Substring(eq + 1); }
    mode = Arg("mode"); data = Arg("data");
    string target = Arg("target"), incoming = Arg("incoming");
    if (data == null || target == null || (mode != "update" && mode != "rollback") || (mode == "update" && (incoming == null || Arg("sha256") == null))) return 2;
    health = Path.Combine(data, "update-health.json");
    int seconds; if (!Int32.TryParse(Arg("seconds"), out seconds) || seconds < 5) seconds = 60;
    try { return Run(target, incoming, seconds); }
    catch (Exception e) { return Finish(false, "The update failed: " + e.Message); }
  }

  static int Run(string target, string incoming, int seconds) {
    string dir = Path.GetDirectoryName(target), name = Path.GetFileNameWithoutExtension(target);
    string previous = Path.Combine(dir, name + ".previous.exe"), failed = Path.Combine(dir, name + ".failed.exe"), swap = Path.Combine(dir, name + ".swap.exe");
    int pid; Int32.TryParse(Arg("pid"), out pid);
    Say(mode + " of " + target + " (node pid " + pid + ")");
    if (pid > 0) { try { using (var node = Process.GetProcessById(pid)) node.WaitForExit(60000); } catch { } }
    if (!Free(target, 60)) return Finish(false, "The node exe stayed in use, so nothing was changed.");

    if (mode == "update") {
      if (!Free(incoming, 30) || Sha256(incoming) != Arg("sha256").ToLowerInvariant()) { Launch(target); return Finish(false, "The new exe changed after it was checked, so nothing was changed."); }
      File.Delete(previous);
      Move(target, previous);
      // From here on a failure must leave the old exe in place.
      try { Move(incoming, target); }
      catch (Exception e) { Move(previous, target); Launch(target); return Finish(false, "The new exe could not be put in place, so nothing was changed: " + e.Message); }
      Say("new exe in place; starting it");
    } else {
      if (!File.Exists(previous)) { Launch(target); return Finish(false, "There is no previous version to go back to."); }
      File.Delete(swap);
      Move(target, swap);
      try { Move(previous, target); }
      catch (Exception e) { Move(swap, target); Launch(target); return Finish(false, "The previous exe could not be put back, so nothing was changed: " + e.Message); }
      Move(swap, previous);
      Say("previous exe in place; starting it");
    }

    Process process = null;
    try { process = Launch(target); }
    catch (Exception e) { Say("the new exe could not be started: " + e.Message); }
    if (process != null && Healthy(seconds)) return Finish(true, mode == "update" ? "Updated: the new version started." : "Rolled back: the previous version started.");
    if (process != null) {
      Say("the new exe did not report back within " + seconds + " seconds; going back");
      EndTree(process);
    }
    if (!Free(target, 30)) return Finish(false, "The new version did not start, and its exe stayed in use, so the previous one could not be put back.");
    File.Delete(failed);
    Move(target, failed);
    Move(previous, target);
    Launch(target);
    return Healthy(seconds) ? Finish(false, "The new version did not start, so the previous one was put back. The failed exe is " + failed + ".")
      : Finish(false, "The new version did not start, and neither did the previous one after it was put back.");
  }
}
