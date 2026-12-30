package app.wlink.node

import java.io.File
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.io.RandomAccessFile
import java.net.Socket
import java.security.MessageDigest

/**
 * A file that is coming in, over one connection or several in a row: when one breaks, what came is kept for a while,
 * hash included, and the next one goes on there (packages/core/src/file-stream.ts FileReceiver).
 */
class Incoming(val file: File, private val partial: File, val size: Long) {
    private val out = RandomAccessFile(partial, "rw").apply { setLength(0) }
    private val digest = MessageDigest.getInstance("SHA-256")
    var received = 0L
        private set
    var done = false
    /** When its last connection ended. */
    @Volatile var idleSince = System.currentTimeMillis()
    /** Its connection just now: a new one for the same transfer closes it. */
    @Volatile var socket: Socket? = null

    /** Takes bytes until the file is whole (true), or the connection ends before (false: it can be called again). */
    fun take(input: InputStream): Boolean {
        val buffer = ByteArray(256 * 1024)
        while (received < size) {
            val n = try { input.read(buffer, 0, minOf(buffer.size.toLong(), size - received).toInt()) } catch (_: IOException) { -1 }
            if (n < 0) return false
            out.write(buffer, 0, n); digest.update(buffer, 0, n); received += n
        }
        return true
    }

    /** Closes the whole file and gives its SHA-256. */
    fun finish(): String { out.close(); return digest.digest().joinToString("") { "%02x".format(it.toInt() and 0xFF) } }

    fun partialFile() = partial

    fun drop() { runCatching { out.close() }; if (!done) partial.delete() }

    /** Transfers whose connection may come back. */
    class Waiting(private val keepMs: Long = 10 * 60_000) {
        private val entries = HashMap<String, Incoming>()

        @Synchronized fun get(key: String?): Incoming? {
            val now = System.currentTimeMillis()
            entries.entries.removeIf { (_, e) -> (e.socket == null && now - e.idleSince > keepMs).also { if (it) e.drop() } }
            return key?.let { entries[it] }
        }
        @Synchronized fun put(key: String?, entry: Incoming) { if (key != null) entries[key] = entry }
        @Synchronized fun remove(key: String?) { if (key != null) entries.remove(key) }
        @Synchronized fun dropAll() { entries.values.forEach { e -> runCatching { e.socket?.close() }; e.drop() }; entries.clear() }
    }
}

/** The connection's speed alone (packages/core/src/speed-test.ts): random bytes from memory, no files. */
object SpeedTest {
    fun answer(direction: String, ms: Long, input: InputStream, output: OutputStream) {
        val block = ByteArray(256 * 1024).also { java.util.Random().nextBytes(it) }
        if (direction == "get") {
            output.write("{}\n".toByteArray())
            val end = System.nanoTime() + ms * 1_000_000
            while (System.nanoTime() < end) output.write(block)
            output.flush()
            return
        }
        var first = 0L
        var bytes = 0L
        while (true) {
            val n = input.read(block)
            if (n < 0) return
            if (first == 0L) first = System.nanoTime()
            bytes += n
            val passed = (System.nanoTime() - first) / 1_000_000
            if (passed >= ms) {
                output.write("{\"bytes\":$bytes,\"ms\":$passed}\n".toByteArray()); output.flush()
                // The PC sends until it has read the answer, then hangs up. Hanging up here first would reset the
                // connection, and the answer could get lost with it.
                val end = System.nanoTime() + 10_000_000_000
                runCatching { while (System.nanoTime() < end && input.read(block) >= 0) Unit }
                return
            }
        }
    }
}
