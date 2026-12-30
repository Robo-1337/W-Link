package app.wlink.companion

import org.json.JSONObject
import java.io.InputStream
import java.security.MessageDigest
import java.util.Base64

/** Sending files from the phone: names a Windows PC takes too, and the file in pieces with its hash at the end. */
object Sharing {
    /** The project that files sent by hand go to, as in W-Link Client's Files page. */
    const val PROJECT = "Files"
    const val PIECE = 2 * 1024 * 1024

    /** A plain file name: another app chose it, so nothing in it may lead out of the folder or upset Windows. */
    fun cleanName(given: String?): String {
        val name = (given ?: "").substringAfterLast('/').substringAfterLast('\\')
            .map { if (it.code < 32 || it in "<>:\"|?*") '_' else it }.joinToString("").trim().trimEnd('.', ' ')
        val safe = name.ifEmpty { "file" }
        val short = if (safe.length <= 150) safe else {
            val ending = safe.substringAfterLast('.', "").take(10)
            safe.take(140).trimEnd('.', ' ') + if (ending.isEmpty()) "" else ".$ending"
        }
        return if (Regex("^(\\.git|\\.wlink|git~\\d+|wlink~\\d+)$", RegexOption.IGNORE_CASE).matches(short) ||
            Regex("^(con|prn|aux|nul|com\\d|lpt\\d)(\\..*)?$", RegexOption.IGNORE_CASE).matches(short)) "_$short" else short
    }

    /** `name`, or "name (2)" and so on: what is there already is never replaced. `taken` holds lower-case names. */
    fun freeName(name: String, taken: Set<String>): String {
        if (name.lowercase() !in taken) return name
        val dot = name.lastIndexOf('.').takeIf { it > 0 } ?: name.length
        return generateSequence(2) { it + 1 }.map { "${name.substring(0, dot)} ($it)${name.substring(dot)}" }.first { it.lowercase() !in taken }
    }

    /** Reads a stream to its end and hands out file-put requests, the last one with the size and hash. Returns the size. */
    fun send(input: InputStream, project: String, path: String, put: (JSONObject, Int) -> Unit): Long {
        val hash = MessageDigest.getInstance("SHA-256")
        fun piece(): ByteArray {
            val buffer = ByteArray(PIECE)
            var filled = 0
            while (filled < PIECE) {
                val n = input.read(buffer, filled, PIECE - filled)
                if (n < 0) break
                filled += n
            }
            return if (filled == PIECE) buffer else buffer.copyOf(filled)
        }
        var offset = 0L
        var current = piece()
        while (true) {
            hash.update(current)
            // One piece ahead: only then is it known which one is the last.
            val next = if (current.size == PIECE) piece() else ByteArray(0)
            val request = JSONObject().put("cmd", "file-put").put("project", project).put("path", path).put("offset", offset)
                .put("data", Base64.getEncoder().encodeToString(current))
            offset += current.size
            if (next.isEmpty()) request.put("upload", true).put("done", JSONObject().put("size", offset).put("hash", hash.digest().joinToString("") { "%02x".format(it) }))
            put(request, current.size)
            if (next.isEmpty()) return offset
            current = next
        }
    }
}
