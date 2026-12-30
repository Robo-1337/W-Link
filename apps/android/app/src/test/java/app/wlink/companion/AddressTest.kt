package app.wlink.companion

import app.wlink.link.*

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class AddressTest {
    @Test
    fun nodeAddressesBecomeHttpsWithTheDefaultPort() {
        assertEquals("https://192.168.1.222:47900", NodeClient.normalizeUrl(" 192.168.1.222 "))
        assertEquals("https://192.168.1.222:5000", NodeClient.normalizeUrl("192.168.1.222:5000"))
        assertEquals("https://desk.local:47900", NodeClient.normalizeUrl("http://desk.local/"))
        assertEquals("https://[fd00::2]:47900", NodeClient.normalizeUrl("[fd00::2]"))
        assertThrows(WLinkException::class.java) { NodeClient.normalizeUrl("") }
        assertThrows(WLinkException::class.java) { NodeClient.normalizeUrl("bad host/with path") }
    }

    @Test
    fun magicPacketsRepeatTheAddressSixteenTimes() {
        val packet = Network.magicPacket("aa:bb:cc:dd:ee:ff")
        assertEquals(102, packet.size)
        assertArrayEquals(ByteArray(6) { 0xFF.toByte() }, packet.copyOfRange(0, 6))
        assertArrayEquals(byteArrayOf(0xAA.toByte(), 0xBB.toByte(), 0xCC.toByte(), 0xDD.toByte(), 0xEE.toByte(), 0xFF.toByte()), packet.copyOfRange(96, 102))
    }
}
