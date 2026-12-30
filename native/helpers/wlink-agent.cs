/*
 * The W-Link agent: runs W-Link Node's jobs as the WLinkDev account, an administrator the node's owner set up for them.
 * A scheduled task starts it as that account. The node talks to it over a named pipe that admits only the owner, SYSTEM, and
 * WLinkDev itself (see packages/core/src/agent.ts for the messages). Each job runs under wlink-job.exe in its own Job Object.
 *
 *   wlink-agent.exe --pipe NAME --launcher wlink-job.exe --allow SID
 */
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

static class WLinkAgent {
  static string launcher;
  static string pipeName = "wlink-agent";
  static readonly List<SecurityIdentifier> allowed = new List<SecurityIdentifier>();

  static int Main(string[] args) {
    for (int i = 0; i + 1 < args.Length; i += 2) {
      if (args[i] == "--pipe") pipeName = args[i + 1];
      else if (args[i] == "--launcher") launcher = args[i + 1];
      else if (args[i] == "--allow") foreach (var sid in args[i + 1].Split(',')) allowed.Add(new SecurityIdentifier(sid.Trim()));
    }
    if (launcher == null || !File.Exists(launcher)) { Console.Error.WriteLine("wlink-agent: --launcher <wlink-job.exe> is required"); return 2; }
    allowed.Add(WindowsIdentity.GetCurrent().User);
    allowed.Add(new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null));
    Console.Error.WriteLine("wlink-agent: serving \\\\.\\pipe\\" + pipeName + " as " + WindowsIdentity.GetCurrent().Name);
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

  static void Serve(NamedPipeServerStream pipe) {
    var json = new JavaScriptSerializer { MaxJsonLength = Int32.MaxValue };
    var jobs = new Dictionary<string, Process>();
    var writeLock = new object();
    Action<Dictionary<string, object>> send = message => {
      var bytes = Encoding.UTF8.GetBytes(json.Serialize(message) + "\n");
      lock (writeLock) { try { pipe.Write(bytes, 0, bytes.Length); pipe.Flush(); } catch { } }
    };
    var reader = new StreamReader(pipe, new UTF8Encoding(false));
    try {
      string line;
      while ((line = reader.ReadLine()) != null) {
        Dictionary<string, object> request;
        try { request = json.Deserialize<Dictionary<string, object>>(line); } catch { continue; }
        string op = request.ContainsKey("op") ? request["op"] as string : null;
        string id = request.ContainsKey("id") ? request["id"] as string : null;
        if (op == "ping") {
          send(new Dictionary<string, object> { { "op", "pong" }, { "user", Environment.UserName }, { "domain", Environment.UserDomainName }, { "elevated", Elevated() }, { "pid", Process.GetCurrentProcess().Id } });
        } else if (op == "run" && id != null) {
          try {
            var info = new ProcessStartInfo(launcher) { UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true, RedirectStandardInput = true };
            info.WorkingDirectory = request["cwd"] as string;
            info.EnvironmentVariables["WLINK_JOB_COMMAND"] = request["command"] as string;
            info.EnvironmentVariables["WLINK_PARENT_PID"] = Process.GetCurrentProcess().Id.ToString();
            var env = request.ContainsKey("env") ? request["env"] as Dictionary<string, object> : null;
            if (env != null) foreach (var pair in env) info.EnvironmentVariables[pair.Key] = Convert.ToString(pair.Value);
            var process = Process.Start(info);
            process.StandardInput.Close();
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
              foreach (var c in copies) c.Join(3000);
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
          // Ending the launcher closes its Job Object, and Windows ends every process in it.
          if (process != null) try { process.Kill(); } catch { }
        }
      }
    } catch { }
    // The node went away: its jobs go too.
    lock (jobs) foreach (var process in jobs.Values) try { process.Kill(); } catch { }
    try { pipe.Dispose(); } catch { }
  }
}
