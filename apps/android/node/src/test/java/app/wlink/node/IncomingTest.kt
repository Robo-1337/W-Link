package app.wlink.node

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.security.MessageDigest

class IncomingTest {
    private val dir = File(System.getProperty("java.io.tmpdir"), "wlink-incoming-${System.nanoTime()}").apply { mkdirs(); deleteOnExit() }

    @Test fun aFileGoesOnWhereItsConnectionBroke() {
        val data = ByteArray(3_000_000).also { java.util.Random(1).nextBytes(it) }
        val partial = File(dir, "a.wlink-part")
        val entry = Incoming(File(dir, "a"), partial, data.size.toLong())
        assertFalse(entry.take(ByteArrayInputStream(data, 0, 700_001)))
        assertEquals(700_001L, entry.received)
        // A connection that fails, not only one that ends.
        val source = ByteArrayInputStream(data, 700_001, 1_000_000)
        assertFalse(entry.take(object : InputStream() {
            override fun read() = throw IOException("reset")
            override fun read(b: ByteArray, off: Int, len: Int) = source.read(b, off, len).also { if (it < 0) throw IOException("reset") }
        }))
        assertTrue(entry.take(ByteArrayInputStream(data, 1_700_001, data.size - 1_700_001)))
        val hash = MessageDigest.getInstance("SHA-256").digest(data).joinToString("") { "%02x".format(it.toInt() and 0xFF) }
        assertEquals(hash, entry.finish())
        assertArrayEquals(data, partial.readBytes())
    }

    @Test fun whatNobodyComesBackForIsDropped() {
        val waiting = Incoming.Waiting(keepMs = 0)
        val partial = File(dir, "b.wlink-part")
        waiting.put("k", Incoming(File(dir, "b"), partial, 10).apply { take(ByteArrayInputStream(ByteArray(3))) })
        assertTrue(partial.exists())
        Thread.sleep(5)
        assertNull(waiting.get("k"))
        assertFalse(partial.exists())
        assertNull(waiting.get(null))
    }

    @Test fun theSpeedTestCountsAndAnswers() {
        val out = ByteArrayOutputStream()
        SpeedTest.answer("get", 100, ByteArrayInputStream(ByteArray(0)), out)
        assertTrue(out.size() > 256 * 1024)
        out.reset()
        // The PC goes on sending for a moment after the answer, and must be heard out.
        var after = 0
        SpeedTest.answer("put", 100, object : InputStream() {
            override fun read() = 0
            override fun read(b: ByteArray, off: Int, len: Int) = if (out.size() == 0) len else if (after++ < 5) len else -1
        }, out)
        assertEquals(6, after)
        assertTrue(Regex("^\\{\"bytes\":\\d+,\"ms\":\\d+}\n$").matches(out.toString()))
    }
}
