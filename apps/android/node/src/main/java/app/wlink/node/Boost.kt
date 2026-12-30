package app.wlink.node

import app.wlink.link.PairedDevice
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.Base64

/**
 * The Boost commands (packages/core/src/boost.ts BoostHost.handle) on Android: projects, files, sync, and jobs, with
 * the same requests and answers. `git` is not there (Android has none); the toolchain lists what the device has.
 */
object Boost {
    private val chunkBytes = 2 * 1024 * 1024

    fun handle(server: NodeServer, c: JSONObject, device: PairedDevice, via: String, who: String): Any {
        val ws = server.workspace
        val state = server.nodeState
        val cmd = c.getString("cmd")
        fun project() = c.getString("project")
        fun path() = c.optString("path", "")
        fun audit(detail: String) { if (cmd !in Commands.quiet) state.audit(cmd, who, detail) }
        fun limit(size: Long) = FileLimit.check(path(), size, state.switches.maxFileBytes)
        return when (cmd) {
            "toolchain" -> JSONObject().put("tools", toolchain()).put("workspace", ws.root.path)
            "projects" -> ws.projects()
            "project-create" -> { audit(project()); ws.createProject(project()) }
            "list" -> { audit("${project()}/${path()}"); ws.list(project(), path()) }
            "read" -> { audit("${project()}/${path()}"); ws.read(project(), path(), c.optIntOrNull("offset"), c.optIntOrNull("limit")) }
            "write" -> { limit(c.getString("content").toByteArray().size.toLong()); audit("${project()}/${path()} (${c.getString("content").length} chars)"); ws.write(project(), path(), c.getString("content")) }
            "edit" -> { audit("${project()}/${path()}"); ws.edit(project(), path(), c.getString("oldText"), c.getString("newText"), c.optBoolean("replaceAll")) }
            "search" -> {
                audit("${project()}: ${c.getString("pattern")}")
                ws.search(project(), c.getString("pattern"), c.optStringOrNull("path"), c.optStringOrNull("glob"), c.optBoolean("ignoreCase"), c.optIntOrNull("maxResults"))
            }
            "git" -> throw CommandRefused("git is not available on an Android node. Use git on the PC, and sync the project here.")
            "manifest" -> ws.manifestAt(project(), path())
            "sync-plan" -> {
                val files = c.getJSONArray("files").let { a -> (0 until a.length()).map { a.getJSONObject(it) }.map { Triple(it.getString("path"), it.getLong("size"), it.getString("hash")) } }
                val keep = c.optJSONArray("keep")?.let { a -> (0 until minOf(a.length(), 100)).map { a.getString(it) } } ?: emptyList()
                val plan = ws.syncPlan(project(), files, c.optBoolean("removeMissing", true), keep)
                state.audit(cmd, who, "${project()}: ${files.size} files, ${plan.getJSONArray("need").length()} to send, ${plan.getJSONArray("removed").length()} removed, ${plan.getJSONArray("kept").length()} kept")
                plan
            }
            "file-put" -> {
                val data = Base64.getDecoder().decode(c.getString("data"))
                if (data.size > chunkBytes) throw CommandRefused("A chunk is 2 MB at most.")
                val done = c.optJSONObject("done")
                limit(maxOf(c.getLong("offset") + data.size, done?.getLong("size") ?: 0))
                val result = ws.putChunk(project(), path(), c.getLong("offset"), data, done?.getLong("size"), done?.getString("hash"))
                if (done != null && c.optBoolean("upload")) ws.forgetSynced(project(), path())
                if (done != null) state.audit(cmd, who, "${project()}/${path()} (${done.getLong("size")} bytes)")
                result
            }
            "file-get" -> {
                if (c.getLong("offset") == 0L) state.audit(cmd, who, "${project()}/${path()}")
                ws.getChunk(project(), path(), c.getLong("offset"), c.optInt("length", chunkBytes).coerceIn(1, chunkBytes)).also { limit(it.getLong("size")) }
            }
            "changed" -> ws.changedSince(project(), c.getLong("since"))
            "live-changes" -> {
                val check = c.optJSONArray("check")?.let { a -> (0 until a.length()).map { a.getString(it) } } ?: emptyList()
                ws.liveChanges(project(), c.optStringOrNull("cursor"), check)
            }
            "file-delete" -> { audit("${project()}/${path()}"); ws.removeFile(project(), path(), c.optStringOrNull("expect"), c.optBoolean("folder")) }
            "folder-create" -> { audit("${project()}/${path()}"); ws.createFolder(project(), path()) }
            "job-run" -> {
                val env = c.optJSONObject("env")?.let { e -> e.keys().asSequence().associateWith { e.getString(it) } } ?: emptyMap()
                val job = server.jobs.start(project(), c.getString("command"), c.optStringOrNull("cwd"), c.optStringOrNull("label"), c.optIntOrNull("timeoutSec"),
                    device.name, via, c.optStringOrNull("profile"), env, c.optIntOrNull("sampleMs"))
                state.audit(cmd, who, ("${job.getString("id")} in ${project()}: ${c.getString("command")}" + if (env.isNotEmpty()) " (env ${env.entries.joinToString(" ") { "${it.key}=${it.value}" }})" else "").take(800))
                state.log("Job ${job.getString("id")} for ${device.name}: ${c.getString("command").take(80)}")
                job
            }
            "jobs" -> JSONObject().put("jobs", JSONArray(server.jobs.list()))
            "job-logs" -> server.jobs.logs(c.getString("id"), c.optLong("offset", 0), c.optIntOrNull("max"))
            "job-cancel" -> { audit(c.getString("id")); server.jobs.cancel(c.getString("id")) }
            "job-stats" -> server.jobs.stats(c.getString("id"), c.optInt("from", 0))
            "proc-list" -> { audit(c.optStringOrNull("name") ?: "all"); Procs.list(c.optStringOrNull("name"), c.optInt("max", 300).coerceIn(1, 2000)) }
            "proc-kill" -> Procs.kill(c.optStringOrNull("name"), c.optIntOrNull("pid"), c.optBoolean("tree")).also { audit("${c.optStringOrNull("name") ?: "pid ${c.optInt("pid")}"}: ${it.getJSONArray("killed").length()} ended") }
            "sys-file-get" -> Procs.systemFile(c.getString("path"), c.getLong("offset"), c.optInt("length", chunkBytes).coerceIn(1, chunkBytes)).also { limit(it.getLong("size")) }.also { if (c.getLong("offset") == 0L) audit("${it.getString("path")} (${it.getLong("size")} bytes, read only)") }
            else -> throw CommandRefused("Unknown or invalid command: $cmd")
        }
    }

    /** What a job can use on this device, in toolchain.ts's shape (name, kind, found, version, note). */
    private fun toolchain(): JSONArray {
        fun tool(name: String, kind: String, path: String?, note: String? = null) = JSONObject().put("name", name).put("kind", kind)
            .put("found", path != null && File(path).exists()).apply { if (note != null) put("note", note) }
        val bin = { n: String -> listOf("/system/bin/$n", "/system/xbin/$n").firstOrNull { File(it).exists() } }
        return JSONArray()
            .put(tool("sh", "runtime", bin("sh"), "Android's shell (mksh) with toybox"))
            .put(tool("am / pm / cmd", "runtime", bin("am"), "as this app: only what an app may do"))
            .put(tool("logcat", "runtime", bin("logcat"), "this app's own logs unless READ_LOGS is granted"))
            .put(tool("getprop", "runtime", bin("getprop")))
            .put(JSONObject().put("name", "ADB bridge").put("kind", "build").put("found", true)
                .put("note", "full adb (install, shell as the shell user, logcat) through a W-Link port forward"))
    }

    private fun JSONObject.optIntOrNull(key: String): Int? = if (has(key) && !isNull(key)) getInt(key) else null
    private fun JSONObject.optStringOrNull(key: String): String? = if (has(key) && !isNull(key)) getString(key) else null
}
