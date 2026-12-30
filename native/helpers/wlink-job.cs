/*
 * The W-Link job launcher: puts itself into a Windows Job Object that ends with it, then runs the job's command line through
 * cmd.exe. Whatever the command starts ends with the job, also when W-Link itself goes away. The command comes in the
 * variable WLINK_JOB_COMMAND, so no quoting can change it.
 */
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;

static class WLinkJob {
  [StructLayout(LayoutKind.Sequential)]
  struct BasicLimits { public long PerProcessUserTimeLimit; public long PerJobUserTimeLimit; public uint LimitFlags; public UIntPtr MinimumWorkingSetSize; public UIntPtr MaximumWorkingSetSize; public uint ActiveProcessLimit; public UIntPtr Affinity; public uint PriorityClass; public uint SchedulingClass; }
  [StructLayout(LayoutKind.Sequential)]
  struct IoCounters { public ulong a, b, c, d, e, f; }
  [StructLayout(LayoutKind.Sequential)]
  struct ExtendedLimits { public BasicLimits Basic; public IoCounters Io; public UIntPtr ProcessMemoryLimit; public UIntPtr JobMemoryLimit; public UIntPtr PeakProcessMemoryUsed; public UIntPtr PeakJobMemoryUsed; }

  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateJobObject(IntPtr attributes, string name);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref ExtendedLimits info, int size);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();

  const uint KillOnJobClose = 0x2000;

  static int Main() {
    string command = Environment.GetEnvironmentVariable("WLINK_JOB_COMMAND");
    if (String.IsNullOrEmpty(command)) { Console.Error.WriteLine("wlink-job: no command"); return 2; }
    Environment.SetEnvironmentVariable("WLINK_JOB_COMMAND", null);

    // Named after the job, so W-Link's sampler can read its CPU time and members (Local: this session only).
    string jobId = Environment.GetEnvironmentVariable("WLINK_JOB_ID");
    IntPtr job = CreateJobObject(IntPtr.Zero, String.IsNullOrEmpty(jobId) ? null : "Local\\wlink-job-" + jobId);
    if (job == IntPtr.Zero) job = CreateJobObject(IntPtr.Zero, null);
    var limits = new ExtendedLimits();
    limits.Basic.LimitFlags = KillOnJobClose;
    if (job == IntPtr.Zero || !SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(typeof(ExtendedLimits))) || !AssignProcessToJobObject(job, GetCurrentProcess())) {
      Console.Error.WriteLine("wlink-job: could not create the Job Object (" + Marshal.GetLastWin32Error() + ")");
      return 3;
    }

    // If W-Link itself goes away, end here: the job closes and takes every child with it.
    string parent = Environment.GetEnvironmentVariable("WLINK_PARENT_PID");
    int parentId;
    if (Int32.TryParse(parent, out parentId)) {
      var watcher = new Thread(() => {
        try { Process.GetProcessById(parentId).WaitForExit(); } catch { }
        Environment.Exit(137);
      });
      watcher.IsBackground = true;
      watcher.Start();
    }

    // Output goes through pipes this launcher copies to its own stdout and stderr, as raw bytes. Relying on handle
    // inheritance loses it when W-Link is a GUI app: cmd.exe then gets a console of its own and writes there.
    var info = new ProcessStartInfo(System.IO.Path.Combine(Environment.SystemDirectory, "cmd.exe"), "/d /s /c \"" + command + "\"");
    info.UseShellExecute = false;
    info.CreateNoWindow = true;
    info.RedirectStandardOutput = true;
    info.RedirectStandardError = true;
    info.RedirectStandardInput = true;
    using (var child = Process.Start(info)) {
      child.StandardInput.Close();
      var stdout = Console.OpenStandardOutput();
      var stderr = Console.OpenStandardError();
      var outCopy = new Thread(() => Pump(child.StandardOutput.BaseStream, stdout));
      var errCopy = new Thread(() => Pump(child.StandardError.BaseStream, stderr));
      outCopy.IsBackground = true;
      errCopy.IsBackground = true;
      outCopy.Start();
      errCopy.Start();
      child.WaitForExit();
      // A background process the command left behind may hold the pipes open; it dies with the job anyway.
      outCopy.Join(3000);
      errCopy.Join(3000);
      return child.ExitCode;
    }
  }

  static void Pump(System.IO.Stream from, System.IO.Stream to) {
    var buffer = new byte[16384];
    try {
      int read;
      while ((read = from.Read(buffer, 0, buffer.Length)) > 0) {
        to.Write(buffer, 0, read);
        to.Flush();
      }
    } catch { }
  }
}
