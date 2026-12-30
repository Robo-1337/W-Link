/*
 * W-Link's stand-in for an offloaded tool: a copy named after the tool (ffmpeg.exe, say) sits first on the user's PATH and
 * asks W-Link Client on this PC to run the command on the node. When that is not possible it runs the tool installed here
 * (see apps/desktop/src/main/offload.ts).
 */
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Net;
using System.Text;
using System.Web.Script.Serialization;

class WLinkOffload {
  static string Me = Process.GetCurrentProcess().MainModule.FileName;
  static string Tool = Path.GetFileNameWithoutExtension(Me);

  static int Main(string[] args) {
    Console.OutputEncoding = new UTF8Encoding(false);
    string reason = null;
    try {
      var endpoint = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "W-Link", "offload-endpoint.json");
      string dataDir = Environment.GetEnvironmentVariable("WLINK_DATA_DIR");
      if (!string.IsNullOrEmpty(dataDir)) endpoint = Path.Combine(dataDir, "offload-endpoint.json");
      if (!File.Exists(endpoint)) reason = "W-Link Client is not running";
      else return Remote(endpoint, args, ref reason);
    }
    catch (Exception error) { reason = error.Message; }
    return Local(args, reason);
  }

  static int Remote(string endpoint, string[] args, ref string reason) {
    var json = new JavaScriptSerializer();
    var info = json.Deserialize<Dictionary<string, object>>(File.ReadAllText(endpoint));
    var request = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + info["port"] + "/run");
    request.Method = "POST";
    request.ContentType = "application/json";
    request.Headers["x-wlink-token"] = (string)info["token"];
    request.Timeout = System.Threading.Timeout.Infinite;
    request.ReadWriteTimeout = System.Threading.Timeout.Infinite;
    request.AllowReadStreamBuffering = false;
    var body = Encoding.UTF8.GetBytes(json.Serialize(new Dictionary<string, object> { { "tool", Tool }, { "args", args }, { "cwd", Environment.CurrentDirectory } }));
    using (var stream = request.GetRequestStream()) stream.Write(body, 0, body.Length);
    // Ctrl+C: drop the request; the client app then cancels the job on the node.
    Console.CancelKeyPress += (s, e) => { request.Abort(); Environment.Exit(130); };
    using (var response = (HttpWebResponse)request.GetResponse())
    using (var reader = new StreamReader(response.GetResponseStream(), new UTF8Encoding(false))) {
      string line;
      while ((line = reader.ReadLine()) != null) {
        if (line.Length == 0) continue;
        var message = json.Deserialize<Dictionary<string, object>>(line);
        object value;
        if (message.TryGetValue("out", out value)) { Console.Out.Write((string)value); Console.Out.Flush(); }
        else if (message.TryGetValue("status", out value)) { if (Environment.GetEnvironmentVariable("WLINK_VERBOSE") == "1") Console.Error.WriteLine("[W-Link] " + value); }
        else if (message.TryGetValue("exit", out value)) return Convert.ToInt32(value);
        else if (message.TryGetValue("fallback", out value)) { reason = (string)value; return Local(GetArgs(), reason); }
        else if (message.TryGetValue("error", out value)) { Console.Error.WriteLine("W-Link: " + value); return 1; }
      }
    }
    Console.Error.WriteLine("W-Link: the client app stopped answering.");
    return 1;
  }

  static string[] GetArgs() { return Environment.GetCommandLineArgs().Skip(1).ToArray(); }

  /** The tool on this PC: the first match on PATH that is not one of W-Link's stand-ins. */
  static int Local(string[] args, string reason) {
    string mine = Path.GetDirectoryName(Me);
    foreach (var dir in (Environment.GetEnvironmentVariable("PATH") ?? "").Split(';')) {
      if (string.IsNullOrWhiteSpace(dir)) continue;
      string folder;
      try { folder = Path.GetFullPath(dir.Trim().Trim('"')); } catch { continue; }
      if (string.Equals(folder.TrimEnd('\\'), mine.TrimEnd('\\'), StringComparison.OrdinalIgnoreCase)) continue;
      foreach (var ext in new[] { ".exe", ".cmd", ".bat", ".com" }) {
        var candidate = Path.Combine(folder, Tool + ext);
        if (!File.Exists(candidate)) continue;
        if (Environment.GetEnvironmentVariable("WLINK_VERBOSE") == "1") Console.Error.WriteLine("[W-Link] running here: " + reason);
        var start = new ProcessStartInfo(candidate) { UseShellExecute = false, Arguments = string.Join(" ", args.Select(Quote)) };
        if (ext == ".cmd" || ext == ".bat") { start.FileName = Environment.GetEnvironmentVariable("ComSpec") ?? "cmd.exe"; start.Arguments = "/d /s /c \"\"" + candidate + "\" " + start.Arguments + "\""; }
        using (var process = Process.Start(start)) { process.WaitForExit(); return process.ExitCode; }
      }
    }
    Console.Error.WriteLine("W-Link: " + Tool + " could not run on the node (" + reason + "), and it is not installed on this PC.");
    return 9009;
  }

  static string Quote(string arg) {
    if (arg.Length > 0 && arg.IndexOfAny(new[] { ' ', '\t', '"' }) < 0) return arg;
    return "\"" + arg.Replace("\\\"", "\\\\\"").Replace("\"", "\\\"") + "\"";
  }
}
