package app.wlink.node

import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * Jobs (packages/core/src/jobs.ts) for Android: `sh -c <command>` in a project folder, as this app's own user, in its
 * own session (setsid), so cancel, a timeout, or Stop all ends the job's whole process group. Output (stdout and
 * stderr together) is kept for live logs and written to `<project>/.wlink/jobs/<id>.log`. Two jobs run at a time.
 */
class Jobs(
    private val workspace: Workspace,
    private val env: Map<String, String> = emptyMap(),
    private val killGroup: (Int) -> Unit = { pid -> runCatching { android.system.Os.kill(-pid, android.system.OsConstants.SIGKILL) } },
    private val onChange: () -> Unit = {},
) {
    private class Log {
        private var buffer = ByteArray(64 * 1024)
        private var length = 0
        var dropped = 0L
            private set
        val total get() = dropped + length

        @Synchronized fun append(chunk: ByteArray, n: Int) {
            if (length + n > buffer.size) buffer = buffer.copyOf(minOf(maxOf(buffer.size * 2, length + n), MAX_LOG + n))
            System.arraycopy(chunk, 0, buffer, length, n)
            length += n
            if (length > MAX_LOG) {
                val cut = length - MAX_LOG
                System.arraycopy(buffer, cut, buffer, 0, length - cut)
                length -= cut; dropped += cut
            }
        }

        /** Never cuts a UTF-8 character in half. */
        @Synchronized fun read(offset: Long, max: Int): Triple<String, Long, Long> {
            val start = maxOf(offset, dropped)
            val from = (start - dropped).toInt().coerceAtMost(length)
            var end = minOf(length, from + max)
            while (end < length && end > from && (buffer[end].toInt() and 0xC0) == 0x80) end--
            return Triple(String(buffer, from, end - from, Charsets.UTF_8), dropped + end, start - offset)
        }
    }

    private class Job(val info: JSONObject, val log: Log) {
        @Volatile var process: Process? = null
        @Volatile var pid: Int? = null
        /** Resource samples: t, cpu %, memory MB, private MB (none here), processes, gpu, vram, biggest process. */
        val samples: MutableList<JSONArray> = java.util.Collections.synchronizedList(ArrayList())
        @Volatile var canceled: String? = null
        val ended get() = info.has("endedAt")
        val state: String get() = info.getString("state")
    }

    private val jobs = ConcurrentHashMap<String, Job>()
    private val pool = Executors.newFixedThreadPool(2) { r -> Thread(r, "wlink-job").apply { isDaemon = true } }

    val active: Int get() = jobs.values.count { it.state == "queued" || it.state == "running" }

    fun list(): List<JSONObject> = jobs.values.sortedByDescending { it.info.getLong("queuedAt") }.map { snapshot(it) }

    private fun snapshot(job: Job) = JSONObject(job.info.toString()).put("logBytes", job.log.total)

    fun start(project: String, command: String, cwd: String?, label: String?, timeoutSec: Int?, requestedBy: String, via: String, profile: String?,
              jobEnv: Map<String, String> = emptyMap(), sampleMs: Int? = null): JSONObject {
        if (jobEnv.size > 100) throw WorkspaceException("100 environment variables at most.")
        for ((name, value) in jobEnv) {
            if (!Regex("^[A-Za-z_][\\w.()-]{0,127}$").matches(name)) throw WorkspaceException("\"$name\" is not an environment variable name W-Link passes on.")
            if (name.uppercase().startsWith("WLINK_")) throw WorkspaceException("$name: the WLINK_ variables are set by W-Link.")
            if (value.length > 32_767 || value.contains('\u0000')) throw WorkspaceException("The value of $name is too long or not text.")
        }
        val cmd = command.trim()
        if (cmd.isEmpty()) throw WorkspaceException("The command is empty.")
        if (cmd.length > 8000) throw WorkspaceException("The command is too long (8000 characters at most).")
        val rel = Workspace.normalize(cwd ?: "")
        val dir = workspace.resolve(project, rel)
        if (!dir.isDirectory) throw WorkspaceException("\"${rel.ifEmpty { "." }}\" is not a folder in $project.")
        val id = SimpleDateFormat("yyyyMMddHHmmss", Locale.US).apply { timeZone = TimeZone.getTimeZone("UTC") }.format(Date()) + "-" + Workspace.randomHex(3)
        val info = JSONObject().put("id", id).put("project", project).put("command", cmd).put("cwd", rel)
            .put("requestedBy", requestedBy).put("via", via).put("state", "queued").put("queuedAt", System.currentTimeMillis())
            .put("timeoutSec", timeoutSec ?: DEFAULT_TIMEOUT_SEC).put("logBytes", 0).put("jobObject", false).put("runAs", "this app (Android sandbox)")
        if (label != null) info.put("label", label)
        if (profile != null) info.put("profile", profile)
        if (jobEnv.isNotEmpty()) info.put("env", JSONObject(jobEnv))
        info.put("sampleMs", if (sampleMs == 0) 0 else (sampleMs ?: 1000).coerceIn(100, 60_000))
        val job = Job(info, Log())
        jobs[id] = job
        trim()
        pool.execute { run(job, dir, project) }
        onChange()
        return snapshot(job)
    }

    private fun run(job: Job, dir: File, project: String) {
        if (job.canceled != null) return finish(job, job.canceled!!, null)
        val logFile = File(workspace.resolve(project, ""), "${Workspace.META}/jobs/${job.info.getString("id")}.log").apply { parentFile?.mkdirs() }
        val pidFile = File(logFile.path + ".pid")
        val script = "echo \$\$ > '${pidFile.path}'; ${job.info.getString("command")}"
        val process = try {
            val setsid = listOf("/system/bin/setsid", "/system/xbin/setsid").firstOrNull { File(it).exists() }
            ProcessBuilder(listOfNotNull(setsid, "/system/bin/sh", "-c", script)).directory(dir).redirectErrorStream(true)
                .also { b ->
                    b.environment().putAll(env)
                    job.info.optJSONObject("env")?.let { e -> e.keys().forEach { k -> b.environment()[k] = e.getString(k) } }
                    b.environment()["WLINK_PROJECT"] = project
                    b.environment()["WLINK_JOB_ID"] = job.info.getString("id")
                }.start()
        } catch (e: Exception) {
            val text = "Could not start the job: ${e.message}\n".toByteArray()
            job.log.append(text, text.size)
            return finish(job, "failed", null)
        }
        job.process = process
        job.info.put("state", "running").put("startedAt", System.currentTimeMillis())
        onChange()
        val sampler = job.info.optInt("sampleMs", 0).takeIf { it > 0 }?.let { every -> startSampler(job, every) }
        val timeout = job.info.getInt("timeoutSec")
        val timer = if (timeout > 0) Executors.newSingleThreadScheduledExecutor().also { t ->
            t.schedule({ cancel(job, "timeout") }, timeout.toLong(), TimeUnit.SECONDS)
        } else null
        logFile.outputStream().use { out ->
            val buffer = ByteArray(16 * 1024)
            val input = process.inputStream
            while (true) {
                if (job.pid == null) job.pid = runCatching { pidFile.readText().trim().toInt() }.getOrNull()
                val n = try { input.read(buffer) } catch (e: Exception) { -1 }
                if (n < 0) break
                job.log.append(buffer, n)
                out.write(buffer, 0, n)
            }
        }
        val code = runCatching { process.waitFor() }.getOrDefault(-1)
        timer?.shutdownNow()
        sampler?.shutdownNow()
        pidFile.delete()
        finish(job, job.canceled ?: if (code == 0) "done" else "failed", if (job.canceled != null) null else code)
    }

    private fun finish(job: Job, state: String, code: Int?) {
        job.info.put("state", state).put("exitCode", code ?: JSONObject.NULL).put("endedAt", System.currentTimeMillis())
        onChange()
    }

    private fun cancel(job: Job, why: String) {
        if (job.ended) return
        job.canceled = why
        val pid = job.pid ?: runCatching { File(workspace.resolve(job.info.getString("project"), ""), "${Workspace.META}/jobs/${job.info.getString("id")}.log.pid").readText().trim().toInt() }.getOrNull()
        if (pid != null) killGroup(pid)
        job.process?.destroyForcibly()
        if (job.process == null) finish(job, why, null)
    }

    fun logs(id: String, offset: Long, max: Int?): JSONObject {
        val job = jobs[id] ?: throw WorkspaceException("There is no job $id.")
        val (text, next, skipped) = job.log.read(offset, (max ?: 256 * 1024).coerceIn(1024, 2 * 1048576))
        return JSONObject().put("id", id).put("text", text).put("offset", next).put("state", job.state)
            .put("exitCode", if (job.info.has("exitCode")) job.info.get("exitCode") else JSONObject.NULL)
            .put("done", job.ended && next >= job.log.total).put("skipped", skipped)
    }

    fun cancel(id: String): JSONObject {
        val job = jobs[id] ?: throw WorkspaceException("There is no job $id.")
        cancel(job, "canceled")
        val until = System.currentTimeMillis() + 5000
        while (!job.ended && System.currentTimeMillis() < until) Thread.sleep(50)
        return snapshot(job)
    }

    /**
     * Samples the job's session (setsid: every process it starts has the shell's session id) from /proc: CPU time,
     * including children the shell already waited for, and resident memory. No GPU numbers on Android.
     */
    private fun startSampler(job: Job, every: Int): java.util.concurrent.ScheduledExecutorService {
        val timer = Executors.newSingleThreadScheduledExecutor { r -> Thread(r, "wlink-sample").apply { isDaemon = true } }
        val started = job.info.optLong("startedAt", System.currentTimeMillis())
        val cores = Runtime.getRuntime().availableProcessors()
        var lastCpu = -1L; var lastAt = 0L
        timer.scheduleAtFixedRate({
            val leader = job.pid ?: return@scheduleAtFixedRate
            val members = Procs.all().filter { it.session == leader || it.pid == leader }
            val cpuMs = members.sumOf { if (it.pid == leader) it.cpuMs + it.childCpuMs else it.cpuMs }
            val now = System.currentTimeMillis()
            val share = if (lastCpu >= 0 && now > lastAt) ((cpuMs - lastCpu).toDouble() / (now - lastAt) / cores * 100).coerceIn(0.0, 100.0) else 0.0
            lastCpu = cpuMs; lastAt = now
            val top = members.maxByOrNull { it.rssMB }
            job.samples.add(JSONArray().put(now - started).put(Math.round(share * 100) / 100.0).put(Math.round(members.sumOf { it.rssMB } * 100) / 100.0)
                .put(JSONObject.NULL).put(members.size).put(JSONObject.NULL).put(JSONObject.NULL).put(top?.name ?: JSONObject.NULL).put(cpuMs))
            synchronized(job.samples) { if (job.samples.size > 20_000) { val kept = job.samples.filterIndexed { i, _ -> i % 2 == 0 }; job.samples.clear(); job.samples.addAll(kept) } }
        }, 0, every.toLong(), TimeUnit.MILLISECONDS)
        return timer
    }

    /** The job's samples from `from` on, in jobs.ts's shape, with peaks and averages of all of them. */
    fun stats(id: String, from: Int): JSONObject {
        val job = jobs[id] ?: throw WorkspaceException("There is no job $id.")
        val all = synchronized(job.samples) { job.samples.toList() }
        val rows = JSONArray()
        all.drop(from).forEach { s -> rows.put(JSONArray().apply { for (i in 0 until 8) put(s.get(i)) }) }
        val summary = JSONObject().put("samples", all.size)
        if (all.isNotEmpty()) {
            val busy = all.drop(1).map { it.getDouble(1) }
            summary.put("durationMs", all.last().getLong(0)).put("cpuSeconds", Math.round(all.last().getLong(8) / 100.0) / 10.0)
                .put("memoryPeakMB", all.maxOf { it.getDouble(2) }).put("procsPeak", all.maxOf { it.getInt(4) })
            if (busy.isNotEmpty()) summary.put("cpuPeak", busy.max()).put("cpuAverage", Math.round(busy.average() * 10) / 10.0)
        }
        return JSONObject().put("id", id).put("state", job.state).put("sampleMs", job.info.optInt("sampleMs", 0))
            .put("columns", JSONArray(listOf("t", "cpu", "memoryMB", "privateMB", "procs", "gpu", "vramMB", "top"))).put("samples", rows).put("next", all.size).put("summary", summary)
    }

    /** Stop all: every queued and running job. */
    fun stopAll(): Int {
        val active = jobs.values.filter { !it.ended }
        active.forEach { cancel(it, "canceled") }
        return active.size
    }

    private fun trim() {
        val finished = jobs.values.filter { it.ended }.sortedBy { it.info.getLong("queuedAt") }.toMutableList()
        while (jobs.size > MAX_KEPT && finished.isNotEmpty()) jobs.remove(finished.removeAt(0).info.getString("id"))
    }

    companion object {
        private const val MAX_LOG = 16 * 1048576
        private const val MAX_KEPT = 200
        const val DEFAULT_TIMEOUT_SEC = 4 * 3600
    }
}
