package app.wlink.node

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.DataInputStream

class LiveTest {
    @Test fun framesHaveTheLayoutOfCore() {
        // encodeVideo({ key: true, seq: 258, ageMs: 300, data: [9, 8] }) in packages/core/src/live.ts
        assertArrayEquals(byteArrayOf(2, 0, 0, 0, 9, 1, 0, 0, 1, 2, 1, 0x2C, 9, 8), LiveFrames.video(true, 258, 300, byteArrayOf(9, 8)))
        val bytes = LiveFrames.frame(LiveFrames.JSON, "{}".toByteArray()) + LiveFrames.frame(7, ByteArray(0))
        val input = DataInputStream(bytes.inputStream())
        assertEquals("{}", LiveFrames.read(input)!!.let { String(it.second) })
        assertEquals(7, LiveFrames.read(input)!!.first)
        assertNull(LiveFrames.read(input))
    }

    @Test(expected = java.io.IOException::class) fun aTooLargeFrameIsRefused() {
        LiveFrames.read(DataInputStream(byteArrayOf(1, 0x7F, 0, 0, 0).inputStream()))
    }

    @Test fun codecNamesComeFromTheParameterSet() {
        assertEquals("avc1.42c01e", LiveFrames.codecName(byteArrayOf(0, 0, 0, 1, 0x67, 0x42, 0xC0.toByte(), 0x1E, 1, 2)))
        assertEquals("avc1.640028", LiveFrames.codecName(byteArrayOf(0, 0, 1, 0x67, 0x64, 0, 0x28, 1)))
    }

    @Test fun textGoesInAtTheCursor() {
        assertEquals(TextEdit.Result("heXllo", 3), TextEdit.insert("hello", 2, 2, "X"))
        assertEquals(TextEdit.Result("hXo", 2), TextEdit.insert("hello", 4, 1, "X"))
        assertEquals(TextEdit.Result("helloX", 6), TextEdit.insert("hello", -1, -1, "X"))
    }

    @Test fun backspaceAndDeleteWorkAtTheCursorAndKeepEmojiWhole() {
        assertEquals(TextEdit.Result("hllo", 1), TextEdit.backspace("hello", 2, 2))
        assertEquals(TextEdit.Result("ho", 1), TextEdit.backspace("hello", 1, 4))
        assertEquals(TextEdit.Result("a", 1), TextEdit.backspace("a\uD83D\uDE00", 3, 3))
        assertEquals(TextEdit.Result("hello", 0), TextEdit.backspace("hello", 0, 0))
        assertEquals(TextEdit.Result("b", 0), TextEdit.delete("\uD83D\uDE00b", 0, 0))
        assertEquals(TextEdit.Result("hello", 5), TextEdit.delete("hello", 5, 5))
    }

    @Test fun onlyThisAppSignedWithThisKeyIsAnUpdate() {
        val mine = setOf("aa")
        assertNull(Updates.refusal("app.wlink.node", mine, 1, "app.wlink.node", mine, 1))
        assertTrue(Updates.refusal("com.evil", mine, 9, "app.wlink.node", mine, 1)!!.contains("another app"))
        assertTrue(Updates.refusal("app.wlink.node", setOf("bb"), 9, "app.wlink.node", mine, 1)!!.contains("another key"))
        assertTrue(Updates.refusal("app.wlink.node", emptySet(), 9, "app.wlink.node", mine, 1)!!.contains("another key"))
        assertTrue(Updates.refusal("app.wlink.node", mine, 1, "app.wlink.node", mine, 2)!!.contains("older"))
        assertTrue(Updates.refusal(null, null, 0, "app.wlink.node", mine, 1)!!.contains("not an APK"))
    }
}
