/*
 * W-Link's process tools: lists processes, ends those the node allows, and samples a job's CPU and memory
 * (see packages/core/src/procs.ts).
 */
using System;
using System.Collections.Generic;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

static class WLinkProcs {
  [DllImport("ntdll.dll")] static extern int NtQuerySystemInformation(int cls, IntPtr buffer, int length, out int needed);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateProcess(IntPtr h, uint code);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr OpenJobObject(uint access, bool inherit, string name);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool QueryInformationJobObject(IntPtr job, int cls, IntPtr info, int length, out int returned);

  class Proc { public int Pid, Ppid, Threads, Session; public long Create, Cpu, Ws, Priv; public string Name; }

  static readonly Dictionary<string, string> Args = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
  static string Arg(string name) { string v; return Args.TryGetValue(name, out v) ? v : null; }
  static string Json(string s) {
    if (s == null) return "null";
    var b = new StringBuilder("\"");
    foreach (char c in s) { if (c == '"' || c == '\\') b.Append('\\').Append(c); else if (c < 0x20) b.AppendFormat("\\u{0:x4}", (int)c); else b.Append(c); }
    return b.Append('"').ToString();
  }
  static string Num(double v) { return v.ToString("0.##", CultureInfo.InvariantCulture); }

  /** Every process, from one SystemProcessInformation snapshot (64-bit layout). */
  static Dictionary<int, Proc> Snapshot() {
    if (IntPtr.Size != 8) throw new Exception("wlink-procs needs 64-bit Windows.");
    int size = 1 << 20;
    for (;;) {
      IntPtr buffer = Marshal.AllocHGlobal(size);
      try {
        int needed;
        int status = NtQuerySystemInformation(5, buffer, size, out needed);
        if (status == unchecked((int)0xC0000004)) { size = Math.Max(size * 2, needed + 65536); continue; }
        if (status != 0) throw new Exception("NtQuerySystemInformation failed: 0x" + status.ToString("X8"));
        var all = new Dictionary<int, Proc>();
        long offset = 0;
        for (;;) {
          IntPtr p = new IntPtr(buffer.ToInt64() + offset);
          var proc = new Proc();
          proc.Threads = Marshal.ReadInt32(p, 4);
          proc.Create = Marshal.ReadInt64(p, 32);
          proc.Cpu = Marshal.ReadInt64(p, 40) + Marshal.ReadInt64(p, 48);
          int nameLength = Marshal.ReadInt16(p, 56) & 0xFFFF;
          IntPtr name = Marshal.ReadIntPtr(p, 64);
          proc.Name = name == IntPtr.Zero ? (offset == 0 ? "Idle" : "System") : Marshal.PtrToStringUni(name, nameLength / 2);
          proc.Pid = (int)Marshal.ReadInt64(p, 80);
          proc.Ppid = (int)Marshal.ReadInt64(p, 88);
          proc.Session = Marshal.ReadInt32(p, 100);
          proc.Ws = Marshal.ReadInt64(p, 144);
          proc.Priv = Marshal.ReadInt64(p, 184);
          all[proc.Pid] = proc;
          int next = Marshal.ReadInt32(p, 0);
          if (next == 0) break;
          offset += next;
        }
        return all;
      } finally { Marshal.FreeHGlobal(buffer); }
    }
  }

  /** ROOT and every process started under it (a child must be younger than its parent: process ids are reused). */
  static List<Proc> Tree(Dictionary<int, Proc> all, int root) {
    var list = new List<Proc>();
    Proc start;
    if (!all.TryGetValue(root, out start)) return list;
    list.Add(start);
    for (int i = 0; i < list.Count; i++)
      foreach (var p in all.Values)
        if (p.Ppid == list[i].Pid && p.Pid != list[i].Pid && p.Create >= list[i].Create && !list.Contains(p)) list.Add(p);
    return list;
  }

  static string Describe(Proc p) {
    return "{\"pid\":" + p.Pid + ",\"ppid\":" + p.Ppid + ",\"name\":" + Json(p.Name) + ",\"cpuMs\":" + (p.Cpu / 10000) + ",\"memoryMB\":" + Num(p.Ws / 1048576.0) +
      ",\"privateMB\":" + Num(p.Priv / 1048576.0) + ",\"threads\":" + p.Threads + ",\"session\":" + p.Session + ",\"started\":" + (p.Create > 0 ? ((p.Create - 116444736000000000L) / 10000).ToString() : "null") + "}";
  }

  static int Main(string[] argv) {
    Console.OutputEncoding = new UTF8Encoding(false);
    for (int i = 1; i < argv.Length; i++) { int eq = argv[i].IndexOf('='); if (eq > 0) Args[argv[i].Substring(0, eq)] = argv[i].Substring(eq + 1); }
    try {
      string op = argv.Length > 0 ? argv[0] : "";
      if (op == "list") {
        var items = new List<string>();
        foreach (var p in Snapshot().Values) if (p.Pid != 0) items.Add(Describe(p));
        Console.Write("{\"ok\":true,\"cores\":" + Environment.ProcessorCount + ",\"processes\":[" + String.Join(",", items) + "]}");
      }
      else if (op == "kill") Console.Write(Kill());
      else if (op == "sample") Sample();
      else throw new Exception("Use list, kill, or sample.");
      return 0;
    } catch (Exception e) {
      Console.Write("{\"ok\":false,\"error\":" + Json(e.Message) + "}");
      return 1;
    }
  }

  static string Kill() {
    var all = Snapshot();
    var targets = new List<Proc>();
    foreach (var part in (Arg("pids") ?? "").Split(new[] { ',' }, StringSplitOptions.RemoveEmptyEntries)) {
      int at = part.IndexOf('@');
      int pid = Int32.Parse(at < 0 ? part : part.Substring(0, at));
      Proc p;
      if (!all.TryGetValue(pid, out p)) continue;
      if (at >= 0 && Int64.Parse(part.Substring(at + 1)) != (p.Create - 116444736000000000L) / 10000) continue;
      if (!targets.Contains(p)) targets.Add(p);
    }
    var killed = new List<string>();
    var failed = new List<string>();
    // Children first, so a parent cannot start new ones while its tree goes.
    for (int i = targets.Count - 1; i >= 0; i--) {
      var p = targets[i];
      IntPtr h = OpenProcess(0x0001, false, p.Pid);
      if (h == IntPtr.Zero) { failed.Add("{\"pid\":" + p.Pid + ",\"name\":" + Json(p.Name) + ",\"error\":" + Json(new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error()).Message) + "}"); continue; }
      bool ok = TerminateProcess(h, 1);
      int error = Marshal.GetLastWin32Error();
      CloseHandle(h);
      if (ok) killed.Add("{\"pid\":" + p.Pid + ",\"name\":" + Json(p.Name) + "}");
      else failed.Add("{\"pid\":" + p.Pid + ",\"name\":" + Json(p.Name) + ",\"error\":" + Json(new System.ComponentModel.Win32Exception(error).Message) + "}");
    }
    return "{\"ok\":true,\"killed\":[" + String.Join(",", killed) + "],\"failed\":[" + String.Join(",", failed) + "]}";
  }

  /** The ids in a Job Object, and its CPU time so far (also of processes that ended), or false when it is gone. */
  static bool JobInfo(IntPtr job, List<int> ids, out long cpu) {
    cpu = 0;
    IntPtr acct = Marshal.AllocHGlobal(64);
    IntPtr list = Marshal.AllocHGlobal(8 + 8 * 8192);
    try {
      int got;
      // JOBOBJECT_BASIC_ACCOUNTING_INFORMATION: exactly its size (48), or Windows answers ERROR_BAD_LENGTH.
      if (!QueryInformationJobObject(job, 1, acct, 48, out got)) return false;
      cpu = Marshal.ReadInt64(acct, 0) + Marshal.ReadInt64(acct, 8);
      if (!QueryInformationJobObject(job, 3, list, 8 + 8 * 8192, out got)) return false;
      int n = Marshal.ReadInt32(list, 4);
      for (int i = 0; i < n; i++) ids.Add((int)Marshal.ReadInt64(list, 8 + 8 * i));
      return true;
    } finally { Marshal.FreeHGlobal(acct); Marshal.FreeHGlobal(list); }
  }

  static void Sample() {
    int interval = Math.Max(100, Int32.Parse(Arg("interval") ?? "1000"));
    int root = Int32.Parse(Arg("pid") ?? "0");
    // The Job Object is opened for each look and closed at once: W-Link's jobs end their processes when the last
    // handle to the job closes (kill on close), and a handle held here would keep a canceled job alive.
    string jobName = Arg("job");
    bool jobFound = false;
    bool stop = false;
    var reader = new Thread(() => { try { while (Console.In.ReadLine() != null) { } } catch { } stop = true; });
    reader.IsBackground = true; reader.Start();
    var clock = System.Diagnostics.Stopwatch.StartNew();
    long lastCpu = -1, lastTicks = 0;
    var seen = new Dictionary<int, long>(); // pid -> CPU time last time (tree mode, so ended processes do not count backwards)
    long endedCpu = 0;
    int cores = Environment.ProcessorCount;
    // The launcher makes its Job Object a moment after it starts: look for up to two seconds.
    for (int tries = 0; jobName != null && !jobFound && !stop && tries < 40; tries++) {
      IntPtr probe = OpenJobObject(0x0004, false, jobName);
      if (probe != IntPtr.Zero) { jobFound = true; CloseHandle(probe); }
      else Thread.Sleep(50);
    }
    Console.Out.Write("{\"start\":true,\"jobObject\":" + (jobFound ? "true" : "false") + ",\"cores\":" + cores + "}\n"); Console.Out.Flush();
    while (!stop) {
      var all = Snapshot();
      var members = new List<Proc>();
      long cpu = 0;
      bool fromJob = false;
      if (jobFound) {
        var ids = new List<int>();
        long jobCpu;
        IntPtr job = OpenJobObject(0x0004, false, jobName); // JOB_OBJECT_QUERY
        if (job != IntPtr.Zero) {
          try {
            if (JobInfo(job, ids, out jobCpu)) {
              fromJob = true;
              cpu = jobCpu;
              foreach (int id in ids) { Proc p; if (all.TryGetValue(id, out p)) members.Add(p); }
            }
          } finally { CloseHandle(job); }
        }
        // The job is gone (it ended): nothing more to see.
        if (!fromJob) break;
      }
      if (!fromJob) {
        members = Tree(all, root);
        var now = new Dictionary<int, long>();
        foreach (var p in members) now[p.Pid] = p.Cpu;
        foreach (var kv in seen) if (!now.ContainsKey(kv.Key)) endedCpu += kv.Value;
        seen = now;
        cpu = endedCpu;
        foreach (var p in members) cpu += p.Cpu;
      }
      long ticks = clock.ElapsedTicks;
      double share = 0;
      if (lastCpu >= 0) {
        double wall100ns = (ticks - lastTicks) * 10000000.0 / System.Diagnostics.Stopwatch.Frequency;
        if (wall100ns > 0) share = Math.Max(0, Math.Min(100, (cpu - lastCpu) / wall100ns / cores * 100));
      }
      lastCpu = cpu; lastTicks = ticks;
      long ws = 0, priv = 0; Proc top = null;
      foreach (var p in members) { ws += p.Ws; priv += p.Priv; if (top == null || p.Ws > top.Ws) top = p; }
      Console.Out.Write("{\"t\":" + clock.ElapsedMilliseconds + ",\"cpu\":" + Num(share) + ",\"cpuMs\":" + (cpu / 10000) + ",\"memoryMB\":" + Num(ws / 1048576.0) + ",\"privateMB\":" + Num(priv / 1048576.0) +
        ",\"procs\":" + members.Count + ",\"top\":" + Json(top == null ? null : top.Name) + "}\n");
      Console.Out.Flush();
      for (int waited = 0; waited < interval && !stop; waited += 20) Thread.Sleep(Math.Min(20, interval - waited));
    }
  }
}
