package app.wlink.node

import java.io.DataInputStream
import java.io.EOFException
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.io.RandomAccessFile
import java.net.Socket
import java.security.MessageDigest

/**
 * One large file over several connections at once (packages/core/src/file-pieces.ts): each connection has a thread
 * here, and carries pieces of 1 MB. Piece numbers are 4 bytes, the lowest first.
 */
object Pieces {
    const val BYTES = 1024 * 1024
    /** Pieces that may wait for an earlier one: 48 MB of memory at most. */
    const val WINDOW = 48

    fun count(size: Long): Int = ((size + BYTES - 1) / BYTES).toInt()
    fun lengthOf(index: Int, size: Long): Int = minOf(BYTES.toLong(), size - index.toLong() * BYTES).toInt()

    private fun readIndex(input: DataInputStream): Int? = try { Integer.reverseBytes(input.readInt()) } catch (_: EOFException) { null }

    /** Sends the pieces the client asks for, until it hangs up. */
    fun send(file: File, size: Long, input: InputStream, output: OutputStream) {
        val asked = DataInputStream(input)
        val buffer = ByteArray(BYTES)
        RandomAccessFile(file, "r").use { source ->
            while (true) {
                val index = readIndex(asked) ?: return
                if (index !in 0 until count(size)) throw IOException("A piece that is not there.")
                val length = lengthOf(index, size)
                source.seek(index.toLong() * BYTES)
                source.readFully(buffer, 0, length)
                output.write(buffer, 0, length)
                output.flush()
            }
        }
    }

    /** A file that comes in over several connections. */
    class Receiver(val file: File, val partial: File, val size: Long) {
        val sockets = HashSet<Socket>()
        @Volatile var idleSince = System.currentTimeMillis()
        private val out = RandomAccessFile(partial, "rw").apply { setLength(0) }
        private val digest = MessageDigest.getInstance("SHA-256")
        private val early = HashMap<Int, ByteArray>()
        private val free = ArrayDeque<ByteArray>()
        private var dropped = false
        val count = count(size)
        /** Pieces that are stored, all from the start on. */
        var next = 0
            private set
        /** How it ended: null while it goes on, "" when it is stored, else the error. */
        var answer: String? = null
            private set

        @Synchronized private fun buffer(): ByteArray = free.removeLastOrNull() ?: ByteArray(BYTES)
        @Synchronized private fun release(buffer: ByteArray) { if (free.size < WINDOW) free.addLast(buffer) }

        /** Takes a whole piece, stores what is in order now, and at the end calls `finish` with the hash. */
        @Synchronized private fun accept(index: Int, buffer: ByteArray, finish: (String) -> Unit) {
            if (dropped || answer != null || index < next || early.containsKey(index)) { release(buffer); return }
            early[index] = buffer
            try {
                while (true) {
                    val piece = early.remove(next) ?: break
                    val length = lengthOf(next, size)
                    digest.update(piece, 0, length)
                    out.write(piece, 0, length)
                    next++
                    release(piece)
                }
                if (next == count) {
                    out.close()
                    finish(digest.digest().joinToString("") { "%02x".format(it.toInt() and 0xFF) })
                    answer = ""
                    free.clear()
                }
            } catch (e: Exception) {
                answer = e.message ?: e.javaClass.simpleName
                partial.delete()
            }
        }

        /** Takes the pieces of one connection until it ends, or the file does. `say` answers on that connection. */
        fun take(input: InputStream, say: (Int) -> Unit, finish: (String) -> Unit) {
            val source = DataInputStream(input)
            while (true) {
                val index = readIndex(source) ?: return
                if (index !in 0 until count || index >= next + WINDOW) throw IOException("A piece that does not belong here.")
                val buffer = buffer()
                try { source.readFully(buffer, 0, lengthOf(index, size)) } catch (e: IOException) { release(buffer); throw e }
                accept(index, buffer, finish)
                say(index)
                if (answer != null) return
            }
        }

        @Synchronized fun drop() {
            if (dropped || answer == "") return
            dropped = true
            runCatching { out.close() }
            partial.delete()
        }
    }
}
