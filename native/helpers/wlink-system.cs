/*
 * The W-Link system helper: creates and removes the WLinkDev account for W-Link Node without a Windows prompt each time.
 * A scheduled task runs it as SYSTEM; its owner installed it with one administrator approval.
 *
 * What it does is fixed. It runs two scripts, W-Link's own, from a folder that only SYSTEM and administrators can change,
 * and takes one thing from the caller: the workspace folder, which it checks. No other path, no script text, no command
 * line, and no environment variable is accepted: each of them could make SYSTEM run or overwrite something else.
 *
 *   wlink-system.exe --pipe NAME --scripts DIR --allow SID
 *
 * One JSON object per line, both ways:
 *   node -> helper: { op: "ping" } | { op: "run", id, script: "wlinkdev-setup.ps1" | "wlinkdev-remove.ps1", workspace } | { op: "kill", id }
 *   helper -> node: { op: "pong", user, elevated, pid, protocol, version, scripts } | { op: "started", id, pid }
 *                   | { op: "out", id, data (base64) } | { op: "exit", id, code } | { op: "error", id, error }
 */
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

static class WLinkSystem {
  const int Protocol = 2;
  const string SetupScript = "wlinkdev-setup.ps1", RemoveScript = "wlinkdev-remove.ps1";
  static string scriptsDir;
  static string pipeName = "wlink-system";
  static string owner;
  static readonly List<SecurityIdentifier> allowed = new List<SecurityIdentifier>();

  static int Main(string[] args) {
    for (int i = 0; i + 1 < args.Length; i += 2) {
      if (args[i] == "--pipe") pipeName = args[i + 1];
      else if (args[i] == "--scripts") scriptsDir = Path.GetFullPath(args[i + 1]).TrimEnd('\\');
      else if (args[i] == "--allow") { try { allowed.Add(new SecurityIdentifier(args[i + 1].Trim())); owner = allowed[0].Value; } catch { } }
    }
    if (scriptsDir == null || !Directory.Exists(scriptsDir)) { Console.Error.WriteLine("wlink-system: --scripts <dir> is required"); return 2; }
    allowed.Add(new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null));
    allowed.Add(new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null));
    Console.Error.WriteLine("wlink-system: serving \\\\.\\pipe\\" + pipeName + " as " + WindowsIdentity.GetCurrent().Name);
    for (;;) {
      var security = new PipeSecurity();
      // Others may talk to this pipe; only this account may serve it, so nobody can answer in its place. Nobody from the
      // network may open it, whoever they are (Windows offers named pipes over file sharing too).
      foreach (var sid in allowed) security.AddAccessRule(new PipeAccessRule(sid, PipeAccessRights.ReadWrite, AccessControlType.Allow));
      security.AddAccessRule(new PipeAccessRule(WindowsIdentity.GetCurrent().User, PipeAccessRights.FullControl, AccessControlType.Allow));
      security.AddAccessRule(new PipeAccessRule(new SecurityIdentifier(WellKnownSidType.NetworkSid, null), PipeAccessRights.FullControl, AccessControlType.Deny));
      var pipe = new NamedPipeServerStream(pipeName, PipeDirection.InOut, NamedPipeServerStream.MaxAllowedServerInstances, PipeTransmissionMode.Byte, PipeOptions.Asynchronous, 65536, 65536, security);
      pipe.WaitForConnection();
      var thread = new Thread(() => Serve(pipe));
      thread.IsBackground = true;
      thread.Start();
    }
  }

  static bool Elevated() {
    return new WindowsPrincipal(WindowsIdentity.GetCurrent()).IsInRole(WindowsBuiltInRole.Administrator);
  }

  /** What is in the locked folder: each script and program with its SHA-256, so the node can tell an older install. */
  static Dictionary<string, object> Installed() {
    var map = new Dictionary<string, object>();
    try {
      foreach (var path in Directory.GetFiles(scriptsDir)) {
        string name = Path.GetFileName(path);
        if (name.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)) { map[name] = FileVersionInfo.GetVersionInfo(path).ProductVersion; continue; }
        using (var sha = SHA256.Create()) map[name] = BitConverter.ToString(sha.ComputeHash(File.ReadAllBytes(path))).Replace("-", "").ToLowerInvariant();
      }
    } catch { }
    return map;
  }

  /** The folder WLinkDev gets full control of: an ordinary folder on a local drive, never a drive itself or Windows' own. */
  static string CheckWorkspace(string text) {
    if (string.IsNullOrEmpty(text) || text.Length > 240 || text.IndexOfAny(new[] { '"', '\'', '`', '$', ';', '\r', '\n', '*', '?', '<', '>', '|' }) >= 0) throw new Exception("The workspace folder's name cannot be used.");
    if (text.Length < 4 || !char.IsLetter(text[0]) || text[1] != ':' || text[2] != '\\') throw new Exception("The workspace must be a full local path.");
    string full = Path.GetFullPath(text).TrimEnd('\\');
    if (full.Length < 4 || full.IndexOf(':', 2) >= 0) throw new Exception("The workspace cannot be a whole drive.");
    var type = new DriveInfo(full.Substring(0, 1)).DriveType;
    if (type != DriveType.Fixed && type != DriveType.Removable) throw new Exception("The workspace must be on a local drive.");
    foreach (var folder in new[] { Environment.SpecialFolder.Windows, Environment.SpecialFolder.ProgramFiles, Environment.SpecialFolder.ProgramFilesX86, Environment.SpecialFolder.CommonApplicationData }) {
      string bad = Environment.GetFolderPath(folder).TrimEnd('\\');
      if (bad.Length > 0 && (Inside(full, bad) || Inside(bad, full))) throw new Exception("The workspace cannot be " + full + ": that belongs to Windows or its programs.");
    }
    string users = Path.GetDirectoryName(Environment.GetFolderPath(Environment.SpecialFolder.CommonDocuments).TrimEnd('\\').Replace("\\Documents", "").TrimEnd('\\')) ?? "";
    if (users.Length > 3 && (string.Equals(full, users, StringComparison.OrdinalIgnoreCase) || string.Equals(Path.GetDirectoryName(full), users, StringComparison.OrdinalIgnoreCase))) throw new Exception("The workspace cannot be a whole user profile.");
    // A link on the way could lead anywhere.
    for (string probe = full; probe != null && probe.Length > 3; probe = Path.GetDirectoryName(probe))
      if (Directory.Exists(probe) && (File.GetAttributes(probe) & FileAttributes.ReparsePoint) != 0) throw new Exception("The workspace cannot be behind a link (" + probe + ").");
    return full;
  }
  static bool Inside(string path, string folder) { return (path + "\\").StartsWith(folder + "\\", StringComparison.OrdinalIgnoreCase); }

  static ProcessStartInfo Command(Dictionary<string, object> request) {
    string script = request.ContainsKey("script") ? request["script"] as string : null;
    if (script != SetupScript && script != RemoveScript) throw new Exception("Unknown script: " + script);
    if (request.ContainsKey("args") || request.ContainsKey("env")) throw new Exception("This helper takes no arguments or variables. Update W-Link Node.");
    string workspace = CheckWorkspace(request.ContainsKey("workspace") ? request["workspace"] as string : null);
    string file = Path.Combine(scriptsDir, script);
    if (!File.Exists(file)) throw new Exception("The script is missing from the helper's folder: " + script);
    string arguments = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File \"" + file + "\" -Workspace \"" + workspace + "\"";
    if (script == SetupScript) {
      if (owner == null) throw new Exception("The helper does not know whose PC this is. Install it again.");
      arguments += " -OwnerSid " + owner + " -AgentSource \"" + Path.Combine(scriptsDir, "wlink-agent.exe") + "\" -LauncherSource \"" + Path.Combine(scriptsDir, "wlink-job.exe") + "\"";
    }
    string system = Environment.SystemDirectory;
    return new ProcessStartInfo(Path.Combine(system, "WindowsPowerShell\\v1.0\\powershell.exe"), arguments) { UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true, WorkingDirectory = system };
  }

  static void Serve(NamedPipeServerStream pipe) {
    var json = new JavaScriptSerializer();
    var jobs = new Dictionary<string, Process>();
    var writeLock = new object();
    Action<Dictionary<string, object>> send = message => {
      var bytes = Encoding.UTF8.GetBytes(json.Serialize(message) + "\n");
      lock (writeLock) { try { pipe.Write(bytes, 0, bytes.Length); pipe.Flush(); } catch { } }
    };
    var reader = new StreamReader(pipe, new UTF8Encoding(false));
    try {
      string line;
      while ((line = ReadLine(reader)) != null) {
        Dictionary<string, object> request;
        try { request = json.Deserialize<Dictionary<string, object>>(line); } catch { continue; }
        if (request == null) continue;
        string op = request.ContainsKey("op") ? request["op"] as string : null;
        string id = request.ContainsKey("id") ? request["id"] as string : null;
        if (op == "ping") {
          send(new Dictionary<string, object> { { "op", "pong" }, { "user", Environment.UserName }, { "domain", Environment.UserDomainName }, { "elevated", Elevated() }, { "pid", Process.GetCurrentProcess().Id }, { "protocol", Protocol }, { "scripts", Installed() } });
        } else if (op == "run" && id != null) {
          try {
            var process = Process.Start(Command(request));
            lock (jobs) jobs[id] = process;
            send(new Dictionary<string, object> { { "op", "started" }, { "id", id }, { "pid", process.Id } });
            var copies = new List<Thread>();
            foreach (var stream in new Stream[] { process.StandardOutput.BaseStream, process.StandardError.BaseStream }) {
              var from = stream;
              var copy = new Thread(() => {
                var buffer = new byte[16384];
                int read;
                try { while ((read = from.Read(buffer, 0, buffer.Length)) > 0) send(new Dictionary<string, object> { { "op", "out" }, { "id", id }, { "data", Convert.ToBase64String(buffer, 0, read) } }); } catch { }
              });
              copy.IsBackground = true; copy.Start(); copies.Add(copy);
            }
            var waiter = new Thread(() => {
              process.WaitForExit();
              // All of the output first: the script's result is its last line.
              foreach (var c in copies) c.Join(5000);
              lock (jobs) jobs.Remove(id);
              send(new Dictionary<string, object> { { "op", "exit" }, { "id", id }, { "code", process.ExitCode } });
            });
            waiter.IsBackground = true; waiter.Start();
          } catch (Exception e) {
            send(new Dictionary<string, object> { { "op", "error" }, { "id", id }, { "error", e.Message } });
          }
        } else if (op == "kill" && id != null) {
          Process process;
          lock (jobs) jobs.TryGetValue(id, out process);
          if (process != null) try { process.Kill(); } catch { }
        }
      }
    } catch { }
    try { pipe.Dispose(); } catch { }
  }

  /** A line of at most 64 KB: a caller cannot fill this process's memory. */
  static string ReadLine(StreamReader reader) {
    var text = new StringBuilder();
    for (int c; (c = reader.Read()) >= 0;) {
      if (c == '\n') return text.ToString();
      if (text.Length >= 65536) throw new Exception("too long");
      text.Append((char)c);
    }
    return null;
  }
}
