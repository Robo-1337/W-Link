package app.wlink.node

import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.RandomAccessFile
import java.security.MessageDigest

/** A refusal about a path or project, shown to the client as is (workspace.ts WorkspaceError). */
class WorkspaceException(message: String) : Exception(message)

/**
 * The node's projects (packages/core/src/workspace.ts), for Android: one folder per project under `root`, paths
 * relative to a project with forward slashes, never outside it. The same answers as a Windows node, so W-Link's sync,
 * the AI apps' file tools, and live sync work unchanged. Pure JVM code (unit-tested).
 */
class Workspace(val root: File) {
    private class Hashed(val size: Long, val mtime: Long, val hash: String)
    private val hashes = HashMap<String, Hashed>()

    // ---------------------------------------------------------------- paths

    fun projectDir(project: String): File {
        if (!PROJECT.matches(project)) throw WorkspaceException("\"$project\" is not a valid project name. Use letters, digits, dot, dash, and underscore.")
        return File(root, project)
    }

    /** The file for `path` in `project` after every check; the project must exist. Links may not lead outside it. */
    fun resolve(project: String, path: String = ""): File {
        val base = projectDir(project)
        if (!base.isDirectory) throw WorkspaceException("There is no project \"$project\" on the node.")
        val realBase = base.canonicalFile
        val rel = normalize(path)
        val target = if (rel.isEmpty()) realBase else File(realBase, rel)
        // Check the deepest part that exists, through any links.
        var probe: File? = target
        while (probe != null && !probe.exists()) probe = probe.parentFile
        if (probe != null && !inside(realBase, probe.canonicalFile)) throw WorkspaceException("Path \"$path\" leads outside the project through a link.")
        return target
    }

    /** `resolve` for a path about to be written or removed: never in git's folder or W-Link's own, also not through a link. */
    fun resolveForWrite(project: String, path: String, what: String = "write"): Pair<String, File> {
        val rel = normalize(path)
        if (rel.isEmpty() || isReserved(rel)) throw WorkspaceException("Cannot $what \"$path\".")
        val file = resolve(project, rel)
        val base = projectDir(project).canonicalFile
        var probe: File? = file
        while (probe != null && !probe.exists()) probe = probe.parentFile
        if (probe != null && isReserved(probe.canonicalPath.removePrefix(base.path).trimStart('/', '\\').replace('\\', '/'))) throw WorkspaceException("Cannot $what \"$path\".")
        return rel to file
    }

    private fun inside(base: File, f: File) = f.path == base.path || f.path.startsWith(base.path + File.separator)

    // ---------------------------------------------------------------- projects, files

    fun projects(): JSONObject {
        root.mkdirs()
        val list = (root.listFiles() ?: emptyArray()).filter { it.isDirectory && PROJECT.matches(it.name) }.sortedBy { it.name }
            .map { JSONObject().put("name", it.name).put("modified", it.lastModified()) }
        return JSONObject().put("root", root.path).put("projects", JSONArray(list))
    }

    fun createProject(name: String): JSONObject {
        val dir = projectDir(name)
        root.mkdirs()
        val existed = dir.isDirectory
        dir.mkdirs()
        return JSONObject().put("name", name).put("created", !existed)
    }

    fun list(project: String, path: String = ""): JSONObject {
        val dir = resolve(project, path)
        val entries = dir.listFiles() ?: throw WorkspaceException("\"${path.ifEmpty { "." }}\" is not a folder in $project.")
        val out = entries.sortedWith(compareBy<File>({ !it.isDirectory }, { it.name })).map {
            if (it.isDirectory) JSONObject().put("name", it.name).put("type", "dir")
            else JSONObject().put("name", it.name).put("type", "file").put("size", it.length()).put("modified", it.lastModified())
        }
        return JSONObject().put("entries", JSONArray(out))
    }

    fun read(project: String, path: String, offset: Int?, limit: Int?): JSONObject {
        val file = resolve(project, path)
        if (!file.isFile) throw WorkspaceException("\"$path\" is not a file in $project.")
        val text = file.readText(Charsets.UTF_8)
        if (text.contains('\u0000')) throw WorkspaceException("\"$path\" is a binary file. Download it instead.")
        val all = text.split(Regex("\r?\n"))
        val start = maxOf(0, (offset ?: 1) - 1).coerceAtMost(all.size)
        val slice = all.subList(start, if (limit != null) minOf(all.size, start + limit) else all.size)
        return JSONObject().put("content", slice.joinToString("\n")).put("lines", all.size).put("truncated", start + slice.size < all.size)
    }

    fun write(project: String, path: String, content: String): JSONObject {
        if (normalize(path).isEmpty()) throw WorkspaceException("Give a file path.")
        val (rel, file) = resolveForWrite(project, path)
        file.parentFile?.mkdirs()
        val bytes = content.toByteArray(Charsets.UTF_8)
        val temporary = File(file.path + "." + randomHex(4) + ".wlink-tmp")
        temporary.writeBytes(bytes)
        try { replace(temporary, file) } catch (e: Exception) { temporary.delete(); throw WorkspaceException("Could not write \"$rel\".") }
        return JSONObject().put("path", rel).put("bytes", bytes.size)
    }

    fun edit(project: String, path: String, oldText: String, newText: String, replaceAll: Boolean): JSONObject {
        if (oldText.isEmpty()) throw WorkspaceException("The text to replace is empty.")
        val file = resolve(project, path)
        if (!file.isFile) throw WorkspaceException("\"$path\" is not a file in $project.")
        val text = file.readText(Charsets.UTF_8)
        val count = text.split(oldText).size - 1
        if (count == 0) throw WorkspaceException("The text to replace was not found in \"$path\".")
        if (count > 1 && !replaceAll) throw WorkspaceException("The text to replace occurs $count times in \"$path\". Include more context, or replace all.")
        write(project, path, if (replaceAll) text.replace(oldText, newText) else text.replaceFirst(oldText, newText))
        return JSONObject().put("path", normalize(path)).put("replacements", if (replaceAll) count else 1)
    }

    fun search(project: String, pattern: String, path: String?, glob: String?, ignoreCase: Boolean, maxResults: Int?): JSONObject {
        val base = resolve(project, "")
        val dir = resolve(project, path ?: "")
        val regex = try {
            Regex(pattern, if (ignoreCase) setOf(RegexOption.IGNORE_CASE) else emptySet())
        } catch (e: Exception) {
            throw WorkspaceException("The search pattern is not a valid regular expression: ${e.message}")
        }
        val globRegex = glob?.let { globToRegex(it) }
        val max = maxResults ?: 200
        val matches = JSONArray()
        for (f in walk(dir)) {
            if (globRegex != null && !globRegex.matches(f.path) && !globRegex.matches(f.path.substringAfterLast('/'))) continue
            if (f.size > 8 * 1048576) continue
            val file = File(dir, f.path)
            val text = runCatching { file.readText(Charsets.UTF_8) }.getOrDefault("")
            if (text.contains('\u0000')) continue
            text.split(Regex("\r?\n")).forEachIndexed { i, line ->
                if (regex.containsMatchIn(line)) {
                    matches.put(JSONObject().put("path", file.relativeTo(base).path.replace('\\', '/')).put("line", i + 1).put("text", line.take(400)))
                    if (matches.length() >= max) return JSONObject().put("matches", matches).put("truncated", true).put("engine", "built-in")
                }
            }
        }
        return JSONObject().put("matches", matches).put("truncated", false).put("engine", "built-in")
    }

    // ---------------------------------------------------------------- sync

    fun manifestAt(project: String, path: String = ""): JSONObject {
        val rel = normalize(path)
        val target = resolve(project, rel)
        if (!target.exists()) throw WorkspaceException("\"${path.ifEmpty { "." }}\" does not exist in $project.")
        if (target.isFile) {
            val parts = rel.split('/')
            return JSONObject().put("base", parts.dropLast(1).joinToString("/"))
                .put("files", JSONArray().put(hashed(parts.last(), target)))
        }
        val unreadable = ArrayList<String>()
        val files = JSONArray()
        for (entry in walk(target, unreadable)) {
            val file = File(target, entry.path)
            // Gone meanwhile: not listed. There, but not readable: said so, so nobody takes it for deleted.
            try { files.put(hashed(entry.path, file)) } catch (e: java.io.IOException) { if (file.exists()) unreadable += entry.path }
        }
        return JSONObject().put("base", rel).put("files", files).apply { if (unreadable.isNotEmpty()) put("unreadable", JSONArray(unreadable)) }
    }

    private fun hashed(path: String, file: File) = JSONObject().put("path", path).put("size", file.length()).put("hash", hashOf(file))

    /** What the node needs of the client's files; removes files an earlier sync brought that the client no longer has. */
    /**
     * What earlier syncs sent, path to hash then, as workspace.ts. Before 2026-12-22 `.wlink/synced.json` was a list of
     * paths without hashes: then `since` is when it was written.
     */
    private fun readSynced(root: File): Pair<MutableMap<String, String>, Long?> {
        val file = File(root, "$META/synced.json")
        val text = runCatching { file.readText() }.getOrNull() ?: return mutableMapOf<String, String>() to null
        runCatching { JSONArray(text) }.getOrNull()?.let { a -> return (0 until a.length()).associate { a.getString(it) to "" }.toMutableMap() to file.lastModified() }
        val files = runCatching { JSONObject(text).getJSONObject("files") }.getOrNull() ?: return mutableMapOf<String, String>() to null
        return files.keys().asSequence().associateWith { files.getString(it) }.toMutableMap() to null
    }

    private fun writeSynced(root: File, files: Map<String, String>) {
        val file = File(root, "$META/synced.json")
        file.parentFile?.mkdirs()
        val out = JSONObject()
        files.keys.sorted().forEach { out.put(it, files[it]) }
        // In one step, so a crash leaves the old list or the new one.
        val temporary = File(file.path + "." + randomHex(4) + ".wlink-tmp")
        temporary.writeText(JSONObject().put("version", 2).put("files", out).toString())
        replace(temporary, file)
    }

    /** An uploaded file (not synced) is the node's own: a later sync leaves it alone. */
    fun forgetSynced(project: String, path: String) = synchronized(syncedLock) {
        val root = resolve(project, "")
        val (files, _) = readSynced(root)
        if (files.remove(normalize(path)) != null) writeSynced(root, files)
    }

    /** Uploads arrive several at once, and each reads the list of synced files and writes it back. */
    private val syncedLock = Any()

    /**
     * As workspace.ts: the files the node needs, and removal of files an earlier sync sent that the client no longer
     * has, only while they still have the content that sync sent. Changed on the node, replaced by an upload, or
     * matching a `keep` glob: kept, and the node's own from then on.
     */
    fun syncPlan(project: String, files: List<Triple<String, Long, String>>, removeMissing: Boolean, keep: List<String> = emptyList()): JSONObject = synchronized(syncedLock) {
        createProject(project)
        val root = resolve(project, "")
        val local = walk(root).associateBy { it.path }
        val need = JSONArray()
        for ((path, size, hash) in files) {
            val rel = normalize(path)
            if (isReserved(rel)) continue
            val have = local[rel]
            if (have == null || have.size != size || hashOf(File(root, rel)) != hash) need.put(rel)
        }
        val (previous, since) = readSynced(root)
        val incoming = files.associate { normalize(it.first) to it.third }.filterKeys { !isReserved(it) }
        val keepers = keep.map { globToRegex(normalize(it)) }
        val removed = JSONArray()
        val kept = JSONArray()
        val keptSet = HashSet<String>()
        if (removeMissing) for ((rel, sentHash) in previous) {
            val have = local[rel] ?: continue
            if (rel in incoming) continue
            val changedHere = if (sentHash.isNotEmpty()) hashOf(File(root, rel)) != sentHash else since != null && have.mtime > since + 2000
            if (changedHere || keepers.any { it.matches(rel) }) { kept.put(rel); keptSet += rel; continue }
            if (!resolveForWrite(project, rel, "remove").second.delete()) { kept.put(rel); keptSet += rel; continue }
            removed.put(rel)
        }
        val next = if (removeMissing) incoming.toMutableMap() else (previous + incoming).toMutableMap()
        keptSet.forEach { next.remove(it) }
        writeSynced(root, next)
        JSONObject().put("need", need).put("removed", removed).put("unchanged", files.size - need.length()).put("kept", kept)
    }

    /** One chunk of an upload, in order, into `<file>.wlink-part`; the last carries the size and hash to check. */
    fun putChunk(project: String, path: String, offset: Long, data: ByteArray, doneSize: Long?, doneHash: String?): JSONObject {
        val (rel, file) = resolveForWrite(project, path)
        file.parentFile?.mkdirs()
        val partial = File(file.path + ".wlink-part")
        if (offset == 0L) partial.delete()
        RandomAccessFile(partial, "rw").use { raf ->
            if (raf.length() != offset) throw WorkspaceException("Upload of \"$rel\" is out of order (have ${raf.length()} bytes, chunk starts at $offset).")
            raf.seek(offset)
            raf.write(data)
        }
        if (doneSize == null) return JSONObject().put("path", rel).put("written", offset + data.size).put("complete", false)
        if (partial.length() != doneSize || sha256(partial) != doneHash) {
            partial.delete()
            throw WorkspaceException("Upload of \"$rel\" arrived damaged (size or hash differs). Send it again.")
        }
        commit(partial, file, doneHash)
        return JSONObject().put("path", rel).put("written", file.length()).put("complete", true)
    }

    /** Where a streamed upload goes: the checked final file and its temporary file. */
    fun uploadTarget(project: String, path: String): Pair<File, File> {
        val (_, file) = resolveForWrite(project, path)
        file.parentFile?.mkdirs()
        // A name of its own: two uploads of one file at once must not write into each other.
        return file to File(file.path + "." + randomHex(4) + ".wlink-part")
    }

    /** Puts an arrived file in place; with its checked hash, the next sync need not read it again. */
    fun commit(partial: File, file: File, hash: String? = null) {
        try { replace(partial, file) } catch (e: Exception) { partial.delete(); throw WorkspaceException("Could not store \"${file.name}\".") }
        file.setExecutable(true, true)
        if (hash != null) synchronized(this) { hashes[file.path] = Hashed(file.length(), file.lastModified(), hash) }
    }

    /** Moves `from` over `to` in one step where the file system can (readers never see half a file). */
    private fun replace(from: File, to: File) {
        try {
            java.nio.file.Files.move(from.toPath(), to.toPath(), java.nio.file.StandardCopyOption.REPLACE_EXISTING, java.nio.file.StandardCopyOption.ATOMIC_MOVE)
        } catch (e: java.nio.file.AtomicMoveNotSupportedException) {
            java.nio.file.Files.move(from.toPath(), to.toPath(), java.nio.file.StandardCopyOption.REPLACE_EXISTING)
        }
    }

    fun downloadTarget(project: String, path: String): File {
        val file = resolve(project, path)
        if (!file.isFile) throw WorkspaceException("\"$path\" is not a file in $project.")
        return file
    }

    fun getChunk(project: String, path: String, offset: Long, length: Int): JSONObject {
        val file = downloadTarget(project, path)
        val size = file.length()
        val n = maxOf(0L, minOf(length.toLong(), size - offset)).toInt()
        val data = ByteArray(n)
        RandomAccessFile(file, "r").use { it.seek(offset); it.readFully(data) }
        return JSONObject().put("data", java.util.Base64.getEncoder().encodeToString(data)).put("size", size).put("eof", offset + n >= size)
    }

    /** Files changed or created since `since` (ms), ignoring .gitignore: what a job produced. */
    fun changedSince(project: String, since: Long): JSONObject {
        val root = resolve(project, "")
        val out = JSONArray()
        fun visit(dir: File, rel: String) {
            for (entry in dir.listFiles() ?: return) {
                val path = if (rel.isEmpty()) entry.name else "$rel/${entry.name}"
                if (isLink(entry)) continue
                if (entry.isDirectory) { if (!isReserved(entry.name)) visit(entry, path) }
                else if (entry.isFile && !entry.name.endsWith(".wlink-part") && !entry.name.endsWith(".wlink-tmp") && entry.lastModified() >= since - 1000) out.put(hashed(path, entry))
            }
        }
        visit(root, "")
        return JSONObject().put("base", "").put("files", out)
    }

    /** Live sync: removes go to `.wlink/trash`, never straight away. */
    fun createFolder(project: String, path: String): JSONObject {
        val (rel, file) = resolveForWrite(project, path, "create")
        if (file.isFile) throw WorkspaceException("\"$rel\" is a file.")
        val created = file.mkdirs()
        if (!file.isDirectory) throw WorkspaceException("Could not create \"$rel\".")
        return JSONObject().put("path", rel).put("created", created)
    }

    /** Moves a file, or with `folder` a whole folder, to the project's trash. */
    fun removeFile(project: String, path: String, expect: String? = null, folder: Boolean = false): JSONObject {
        val (rel, file) = resolveForWrite(project, path, "remove")
        if (!file.exists()) return JSONObject().put("path", rel).put("removed", false)
        if (!file.isFile && !(folder && file.isDirectory)) throw WorkspaceException("\"$rel\" is not a file.")
        // Changed here since the client last saw it: the change must not go with the delete.
        if (expect != null && file.isFile && hashOf(file) != expect) throw WorkspaceException("\"$rel\" changed on the node meanwhile, so it was not removed.")
        val stamp = java.time.Instant.now().toString().replace(Regex("[:.]"), "-")
        val target = File(resolve(project, ""), "$META/trash/$stamp/$rel")
        target.parentFile?.mkdirs()
        if (!file.renameTo(target)) throw WorkspaceException("Could not remove \"$rel\".")
        return JSONObject().put("path", rel).put("removed", true)
    }

    // ---------------------------------------------------------------- live sync (by snapshots: no watcher to lose)

    private class Live(val epoch: String, var seq: Long, var snapshot: Map<String, Pair<Long, Long>>, var polledAt: Long)
    private val live = HashMap<String, Live>()

    /**
     * What changed since `cursor`. The first call (or a stale cursor) answers `reset`, and the client compares full
     * lists. Each later call compares the project with the snapshot of the previous call.
     */
    @Synchronized
    fun liveChanges(project: String, cursor: String?, check: List<String>): JSONObject {
        val root = resolve(project, "")
        live.entries.removeIf { System.currentTimeMillis() - it.value.polledAt > 5 * 60_000 }
        val unreadable = ArrayList<String>()
        val now = walk(root, unreadable).associate { it.path to (it.size to it.mtime) }
        val state = live[project]
        val parts = (cursor ?: "").split(':')
        if (state == null || parts.size != 2 || parts[0] != state.epoch || parts[1].toLongOrNull() == null) {
            val fresh = Live(randomHex(6), 0, now, System.currentTimeMillis())
            live[project] = fresh
            return JSONObject().put("cursor", "${fresh.epoch}:0").put("reset", true).put("files", JSONArray())
        }
        val out = LinkedHashMap<String, JSONObject>()
        for ((path, meta) in now) if (state.snapshot[path] != meta) out[path] = hashed(path, File(root, path))
        // Not listed any more: deleted only when it is really gone (it may be ignored or unreadable from now on).
        for (path in state.snapshot.keys) if (path !in now && !File(root, path).exists() && unreadable.none { path.startsWith("$it/") }) out[path] = JSONObject().put("path", path).put("deleted", true)
        for (raw in check) {
            val rel = runCatching { normalize(raw) }.getOrNull() ?: continue
            if (rel.isEmpty() || isReserved(rel) || out.containsKey(rel)) continue
            val f = File(root, rel)
            out[rel] = when {
                f.isFile && rel in now -> hashed(rel, f)
                !f.exists() && unreadable.none { rel.startsWith("$it/") } -> JSONObject().put("path", rel).put("deleted", true)
                else -> continue
            }
        }
        state.snapshot = now
        state.polledAt = System.currentTimeMillis()
        if (out.isNotEmpty()) state.seq++
        return JSONObject().put("cursor", "${state.epoch}:${state.seq}").put("reset", false).put("files", JSONArray(out.values))
    }

    // ---------------------------------------------------------------- walking, hashing

    class Entry(val path: String, val size: Long, val mtime: Long)

    /** Every file under `dir`, honoring .gitignore files, never `.git` or `.wlink`, not following links. */
    fun walk(dir: File, unreadable: MutableList<String> = ArrayList()): List<Entry> {
        val out = ArrayList<Entry>()
        val base = dir.canonicalFile
        fun visit(folder: File, matchers: List<(String, Boolean) -> Boolean>) {
            val here = matchers.toMutableList()
            File(folder, ".gitignore").takeIf { it.isFile }?.let { here += GitIgnore.matcher(it.readText(), folder.relativeTo(base).path.replace('\\', '/')) }
            val entries = folder.listFiles()
            if (entries == null) {
                // There, but it cannot be listed: its files are unknown, not gone.
                if (folder == base) throw WorkspaceException("The project folder cannot be read.")
                if (folder.exists()) unreadable += folder.relativeTo(base).path.replace('\\', '/')
                return
            }
            for (entry in entries) {
                val name = entry.name
                if (isReserved(name) || name.endsWith(".wlink-part") || name.endsWith(".wlink-tmp")) continue
                val rel = entry.relativeTo(base).path.replace('\\', '/')
                val isDir = entry.isDirectory
                if (here.any { it(rel, isDir) } || isLink(entry)) continue
                if (isDir) visit(entry, here) else if (entry.isFile) out += Entry(rel, entry.length(), entry.lastModified())
            }
        }
        visit(base, emptyList())
        return out.sortedBy { it.path }
    }

    private fun isLink(f: File) = runCatching { java.nio.file.Files.isSymbolicLink(f.toPath()) }.getOrDefault(false)

    @Synchronized
    private fun hashOf(file: File): String {
        val key = file.path
        val known = hashes[key]
        if (known != null && known.size == file.length() && known.mtime == file.lastModified()) return known.hash
        return sha256(file).also { hashes[key] = Hashed(file.length(), file.lastModified(), it) }
    }

    companion object {
        val PROJECT = Regex("^[\\w][\\w.-]{0,63}$")
        const val META = ".wlink"

        /** A path relative to a project, with forward slashes; never absolute and never `..`. */
        fun normalize(path: String): String {
            val clean = path.replace('\\', '/').replace(Regex("^\\./+"), "").replace(Regex("/+$"), "")
            if (clean.isEmpty() || clean == ".") return ""
            if (clean.startsWith("/") || Regex("^[a-zA-Z]:").containsMatchIn(clean) || clean.split('/').any { it == ".." || it.isEmpty() })
                throw WorkspaceException("Path \"$path\" must stay inside the project.")
            return clean.split('/').filter { it != "." }.joinToString("/")
        }

        private val RESERVED = Regex("^\\.(git|wlink)$", RegexOption.IGNORE_CASE)
        /** Git's folder or W-Link's own, at any depth: paired devices may read there, but never write (workspace.ts). */
        fun isReserved(rel: String): Boolean = rel.split('/').any { RESERVED.matches(it) }

        fun sha256(file: File): String {
            val digest = MessageDigest.getInstance("SHA-256")
            file.inputStream().use { input ->
                val buffer = ByteArray(256 * 1024)
                while (true) { val n = input.read(buffer); if (n < 0) break; digest.update(buffer, 0, n) }
            }
            return digest.digest().joinToString("") { "%02x".format(it.toInt() and 0xFF) }
        }

        fun randomHex(bytes: Int) = ByteArray(bytes).also { java.security.SecureRandom().nextBytes(it) }.joinToString("") { "%02x".format(it.toInt() and 0xFF) }

        /** workspace.ts globToRegex: `*`, `?`, and `**` (which also eats a following `/`). */
        fun globToRegex(glob: String): Regex {
            val out = StringBuilder()
            var i = 0
            while (i < glob.length) {
                val c = glob[i]
                when {
                    c == '*' && glob.getOrNull(i + 1) == '*' -> { out.append(".*"); i++; if (glob.getOrNull(i + 1) == '/') i++ }
                    c == '*' -> out.append("[^/]*")
                    c == '?' -> out.append("[^/]")
                    c in ".+^\${}()|[]\\" -> out.append('\\').append(c)
                    else -> out.append(c)
                }
                i++
            }
            return Regex("^$out$")
        }
    }
}

/** packages/core/src/gitignore.ts: comments, `!`, trailing `/`, anchoring, `*`, `?`, `**`, `[...]`. Last match wins. */
object GitIgnore {
    private class Rule(val regex: Regex, val negate: Boolean, val dirOnly: Boolean)

    private fun patternToRegex(pattern: String, anchored: Boolean): Regex {
        val out = StringBuilder()
        var i = 0
        while (i < pattern.length) {
            val c = pattern[i]
            when {
                c == '*' && pattern.getOrNull(i + 1) == '*' -> {
                    i++
                    if (pattern.getOrNull(i + 1) == '/') { i++; out.append("(?:.*/)?") } else out.append(".*")
                }
                c == '*' -> out.append("[^/]*")
                c == '?' -> out.append("[^/]")
                c == '[' -> {
                    val end = pattern.indexOf(']', i + 1)
                    if (end < 0) out.append("\\[") else {
                        out.append("[").append(pattern.substring(i + 1, end).replace(Regex("^!"), "^").replace("\\", "\\\\")).append("]")
                        i = end
                    }
                }
                c == '\\' && i + 1 < pattern.length -> { i++; out.append(Regex.escape(pattern[i].toString())) }
                c in ".+^\${}()|]\\" -> out.append('\\').append(c)
                else -> out.append(c)
            }
            i++
        }
        return Regex("${if (anchored) "^" else "(?:^|/)"}$out(?:/.*)?$")
    }

    fun matcher(text: String, base: String = ""): (String, Boolean) -> Boolean {
        val rules = ArrayList<Rule>()
        for (raw in text.split(Regex("\r?\n"))) {
            var line = raw.replace(Regex("(?<!\\\\)\\s+$"), "")
            if (line.isEmpty() || line.startsWith("#")) continue
            val negate = line.startsWith("!")
            if (negate) line = line.substring(1)
            val dirOnly = line.endsWith("/")
            if (dirOnly) line = line.dropLast(1)
            val anchored = line.contains('/')
            line = line.removePrefix("/")
            if (line.isNotEmpty()) rules += Rule(patternToRegex(line, anchored), negate, dirOnly)
        }
        val prefix = if (base.isEmpty() || base == ".") "" else "$base/"
        return { path, isDir ->
            if (prefix.isNotEmpty() && !path.startsWith(prefix)) false else {
                val rel = path.substring(prefix.length)
                var ignored = false
                for (rule in rules) {
                    if (rule.dirOnly && !isDir && !rule.regex.containsMatchIn(rel.split('/').dropLast(1).joinToString("/"))) continue
                    if (rule.regex.containsMatchIn(rel)) ignored = !rule.negate
                }
                ignored
            }
        }
    }
}
