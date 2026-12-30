package app.wlink.companion

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.FilterInputStream
import java.security.MessageDigest
import java.util.Base64
import kotlin.random.Random

class SharingTest {
    @Test
    fun namesFromOtherAppsAreMadeSafe() {
        val cases = mapOf(
            "photo é.jpg" to "photo é.jpg", "../../etc/passwd" to "passwd", "C:\\Windows\\x.dll" to "x.dll", "a:b?.txt" to "a_b_.txt",
            "" to "file", null to "file", ".." to "file", "name. " to "name", ".git" to "_.git", ".WLINK" to "_.WLINK", "con.txt" to "_con.txt",
        )
        for ((given, wanted) in cases) assertEquals(wanted, Sharing.cleanName(given))
        val long = Sharing.cleanName("x".repeat(400) + ".jpeg")
        assertTrue(long.length <= 160 && long.endsWith(".jpeg"))
    }

    @Test
    fun aTakenNameGetsANumber() {
        assertEquals("a.txt", Sharing.freeName("a.txt", emptySet()))
        assertEquals("A (3).txt", Sharing.freeName("A.txt", setOf("a.txt", "a (2).txt")))
        assertEquals(".env (2)", Sharing.freeName(".env", setOf(".env")))
    }

    @Test
    fun aFileGoesInPiecesWithItsHashAtTheEnd() {
        for (size in listOf(0, 1, Sharing.PIECE - 1, Sharing.PIECE, Sharing.PIECE + 1, 2 * Sharing.PIECE)) {
            val data = Random(size).nextBytes(size)
            val got = ByteArrayOutputStream()
            var ended = false
            // A stream that hands out little at a time, as those of other apps do.
            val slow = object : FilterInputStream(data.inputStream()) {
                override fun read(b: ByteArray, off: Int, len: Int) = super.read(b, off, minOf(len, 70_001))
            }
            val sent = Sharing.send(slow, "Files", "x.bin") { request, bytes ->
                assertFalse(ended)
                assertEquals(got.size().toLong(), request.getLong("offset"))
                val piece = Base64.getDecoder().decode(request.getString("data"))
                assertEquals(bytes, piece.size)
                got.write(piece)
                request.optJSONObject("done")?.let {
                    ended = true
                    assertEquals(size.toLong(), it.getLong("size"))
                    assertEquals(MessageDigest.getInstance("SHA-256").digest(data).joinToString("") { b -> "%02x".format(b) }, it.getString("hash"))
                }
            }
            assertTrue(ended)
            assertEquals(size.toLong(), sent)
            assertArrayEquals(data, got.toByteArray())
        }
    }
}
