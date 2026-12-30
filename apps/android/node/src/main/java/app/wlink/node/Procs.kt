package app.wlink.node

import android.system.Os
import android.system.OsConstants
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.RandomAccessFile
import java.util.Base64

/**
 * Processes and system files on an Android node (packages/core/src/procs.ts and system-files.ts).
 *
 * Android shows an app only its own processes in /proc, so the list is W-Link Node's own: the app and its jobs.
 * That is enough to end a stuck job's programs by name.
 */
object Procs {
    class P(val pid: Int, val ppid: Int, val session: Int, val name: String, val cpuMs: Long, val childCpuMs: Long, val rssMB: Double, val startedTicks: Long)

    private val tick: Long by lazy { runCatching { Os.sysconf(OsConstants._SC_CLK_TCK) }.getOrDefault(100L).coerceAtLeast(1) }
    private val page: Long by lazy { runCatching { Os.sysconf(OsConstants._SC_PAGESIZE) }.getOrDefault(4096L) }

    /** Every process /proc shows this app, from /proc/<pid>/stat. */
    fun all(): List<P> = (File("/proc").listFiles() ?: emptyArray()).mapNotNull { dir -> dir.name.toIntOrNull()?.let { read(it) } }

    private fun read(pid: Int): P? = runCatching {
        val stat = File("/proc/$pid/stat").readText()
        // The name is in parentheses and may hold spaces: the fields after the last ')' are fixed.
        val open = stat.indexOf('('); val close = stat.lastIndexOf(')')
        val comm = stat.substring(open + 1, close)
        val f = stat.substring(close + 2).split(' ')
        // f[0] is field 3 (state): utime is field 14 → f[11], cutime 16 → f[13], rss 24 → f[21], starttime 22 → f[19].
        val cmdline = runCatching { File("/proc/$pid/cmdline").readText().substringBefore('\u0000').substringAfterLast('/') }.getOrNull()
        P(pid, f[1].toInt(), f[3].toInt(), cmdline?.takeIf { it.isNotBlank() } ?: comm,
            (f[11].toLong() + f[12].toLong()) * 1000 / tick, (f[13].toLong() + f[14].toLong()) * 1000 / tick, f[21].toLong() * page / 1048576.0, f[19].toLong())
    }.getOrNull()

    fun list(name: String?, max: Int): JSONObject {
        val want = name?.lowercase()
        val found = all().filter { want == null || it.name.lowercase().contains(want) }.sortedByDescending { it.rssMB }
        val out = JSONArray()
        found.take(max).forEach { p ->
            out.put(JSONObject().put("pid", p.pid).put("ppid", p.ppid).put("name", p.name).put("cpuMs", p.cpuMs).put("memoryMB", Math.round(p.rssMB * 100) / 100.0)
                .put("privateMB", JSONObject.NULL).put("threads", 0).put("session", p.session).put("started", JSONObject.NULL))
        }
        return JSONObject().put("cores", Runtime.getRuntime().availableProcessors()).put("count", found.size).put("processes", out)
    }

    /** Ends processes by exact name or pid (and their descendants with `tree`); never the node app itself. */
    fun kill(name: String?, pid: Int?, tree: Boolean): JSONObject {
        if (name == null && pid == null) throw CommandRefused("Name the process (name) or give its pid.")
        val all = all()
        val me = android.os.Process.myPid()
        var targets = all.filter { if (pid != null) it.pid == pid else it.name.equals(name, ignoreCase = true) }
        if (tree) {
            val more = targets.toMutableList()
            var i = 0
            while (i < more.size) { all.filter { it.ppid == more[i].pid && it !in more }.forEach { more += it }; i++ }
            targets = more
        }
        val killed = JSONArray(); val failed = JSONArray(); val refused = JSONArray()
        for (p in targets.reversed()) {
            if (p.pid == me || p.ppid == 0) { refused.put(JSONObject().put("pid", p.pid).put("name", p.name).put("error", "${p.name} is W-Link itself: W-Link does not end it.")); continue }
            try { Os.kill(p.pid, OsConstants.SIGKILL); killed.put(JSONObject().put("pid", p.pid).put("name", p.name)) }
            catch (e: Exception) { failed.put(JSONObject().put("pid", p.pid).put("name", p.name).put("error", e.message ?: "refused")) }
        }
        return JSONObject().put("killed", killed).put("failed", failed).put("refused", refused)
            .apply { if (targets.isEmpty()) put("note", if (pid != null) "No process $pid (only W-Link Node's own processes are visible on Android)." else "No process named $name (only W-Link Node's own processes are visible on Android).") }
    }

    private val systemRoots = listOf("/system", "/apex", "/vendor", "/product", "/system_ext")
    private val systemExtensions = setOf("so", "jar", "apk", "oat", "odex", "vdex", "art", "dex")

    /** A chunk of a read-only system library or framework file: under the system partitions, by extension, after links. */
    fun systemFile(path: String, offset: Long, length: Int): JSONObject {
        if (!path.startsWith("/")) throw CommandRefused("Give a full path, such as /system/lib64/libc.so.")
        val ext = path.substringAfterLast('/').substringAfterLast('.', "").lowercase()
        if (ext !in systemExtensions) throw CommandRefused("Only libraries and framework files can be read outside a project (${systemExtensions.joinToString(" ") { ".$it" }}).")
        val file = File(path)
        val real = runCatching { file.canonicalPath }.getOrNull() ?: throw CommandRefused("There is no file $path on the node.")
        if (systemRoots.none { real.startsWith("$it/") }) throw CommandRefused("Only files under ${systemRoots.joinToString(", ")} can be read outside a project.")
        if (real.substringAfterLast('.', "").lowercase() !in systemExtensions) throw CommandRefused("$path leads to a file that is not a library.")
        val target = File(real)
        if (!target.isFile) throw CommandRefused("$path is not a readable file.")
        val size = target.length()
        val data = RandomAccessFile(target, "r").use { raf ->
            val want = maxOf(0L, minOf(length.toLong(), size - offset)).toInt()
            ByteArray(want).also { raf.seek(offset); raf.readFully(it) }
        }
        return JSONObject().put("path", real).put("size", size).put("modified", target.lastModified())
            .put("data", Base64.getEncoder().encodeToString(data)).put("eof", offset + data.size >= size)
    }
}
