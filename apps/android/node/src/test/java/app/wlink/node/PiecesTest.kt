package app.wlink.node

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.security.MessageDigest

class PiecesTest {
    private val dir = File(System.getProperty("java.io.tmpdir"), "wlink-pieces-${System.nanoTime()}").apply { mkdirs(); deleteOnExit() }
    private val size = 5L * Pieces.BYTES + 1234
    private val data = ByteArray(size.toInt()).also { java.util.Random(2).nextBytes(it) }
    private val hash = MessageDigest.getInstance("SHA-256").digest(data).joinToString("") { "%02x".format(it.toInt() and 0xFF) }

    private fun number(index: Int) = ByteBuffer.allocate(4).order(ByteOrder.LITTLE_ENDIAN).putInt(index).array()
    private fun piece(index: Int) = number(index) + data.copyOfRange(index * Pieces.BYTES, index * Pieces.BYTES + Pieces.lengthOf(index, size))
    private fun stream(vararg pieces: ByteArray) = ByteArrayInputStream(pieces.fold(ByteArray(0)) { a, b -> a + b })

    @Test fun piecesFromTwoConnectionsInAnyOrderMakeTheFile() {
        val partial = File(dir, "a.wlink-part")
        val receiver = Pieces.Receiver(File(dir, "a"), partial, size)
        var arrived = ""
        // One connection breaks in the middle of piece 2; the other brings it, and piece 1 twice.
        assertThrows(IOException::class.java) { receiver.take(stream(piece(1), piece(3), piece(2).copyOf(1000)), {}, { arrived = it }) }
        assertEquals(0, receiver.next)
        receiver.take(stream(piece(0), piece(1), piece(2)), {}, { arrived = it })
        assertEquals(4, receiver.next)
        receiver.take(stream(piece(5), piece(4)), {}, { arrived = it })
        assertEquals(hash to "", arrived to receiver.answer)
        assertArrayEquals(data, partial.readBytes())
    }

    @Test fun aPieceFarAheadAndAWrongHashAreRefused() {
        val partial = File(dir, "b.wlink-part")
        val receiver = Pieces.Receiver(File(dir, "b"), partial, 100L * Pieces.BYTES)
        assertThrows(IOException::class.java) { receiver.take(stream(number(Pieces.WINDOW)), {}, {}) }
        assertThrows(IOException::class.java) { receiver.take(stream(number(-1)), {}, {}) }
        receiver.drop()
        assertFalse(partial.exists())
        val small = Pieces.Receiver(File(dir, "c"), File(dir, "c.wlink-part"), 10)
        small.take(stream(number(0) + ByteArray(10)), {}, { throw WorkspaceException("damaged") })
        assertEquals("damaged", small.answer)
        assertFalse(File(dir, "c.wlink-part").exists())
    }

    @Test fun sendsWhatIsAskedForInThatOrder() {
        val file = File(dir, "d").apply { writeBytes(data) }
        val out = ByteArrayOutputStream()
        Pieces.send(file, size, stream(number(5), number(0)), out)
        assertArrayEquals(data.copyOfRange(5 * Pieces.BYTES, data.size) + data.copyOfRange(0, Pieces.BYTES), out.toByteArray())
        assertThrows(IOException::class.java) { Pieces.send(file, size, stream(number(6)), out) }
    }
}
