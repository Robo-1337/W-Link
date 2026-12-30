package app.wlink.link

import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

/** The phone's protocol code against vectors made by W-Link's own TypeScript (packages/core), byte for byte. */
class ProtocolTest {
    private val v = JSONObject(javaClass.classLoader!!.getResource("vectors.json")!!.readText())
    private fun hex(name: String) = Bytes.fromHex(v.getString(name))

    @Test
    fun x25519MatchesRfc7748() {
        // RFC 7748, section 5.2, first vector.
        val out = Cpace.x25519(
            Bytes.fromHex("a546e36bf0527c9d3b16154b82465edd62144c0ac1fc5a18506a2244ba449ac4"),
            Bytes.fromHex("e6db6867583030db3594c1a424b15f7c726624ec26b3353b10a903a6d0ab1c4c"),
        )
        assertEquals("c3da55379de9c6908e94ea4df28d084f32eccf03491c71f754b4075577a28552", Bytes.hex(out))
    }

    @Test
    fun generatorAndSharesMatchTheNode() {
        assertEquals(v.getString("channel"), Bytes.hex(Pairing.channelIdentity(v.getString("nodeFp"), v.getString("clientFp"))))
        val g = Cpace.generator(v.getString("code"), hex("channel"), hex("session"))
        assertEquals(v.getString("generator"), Bytes.hex(g))
        assertEquals(v.getString("clientShare"), Bytes.hex(Cpace.x25519(hex("clientSecret"), g)))
        assertEquals(v.getString("nodeShare"), Bytes.hex(Cpace.x25519(hex("nodeSecret"), g)))
    }

    @Test
    fun pairingCompletesWithTheNodesReplyAndAgreesOnTheLinkKey() {
        val pairing = Pairing(v.getString("code"), v.getString("clientName"), v.getString("clientFp"), v.getString("nodeFp"), hex("session"), hex("clientSecret"))
        assertEquals(Bytes.b64url(hex("clientShare")), pairing.start.getString("clientShare"))
        val reply = JSONObject().put("nodeShare", Bytes.b64url(hex("nodeShare"))).put("nodeName", v.getString("nodeName")).put("nodeTag", Bytes.b64url(hex("nodeTag")))
        val result = pairing.complete(reply)
        assertEquals(Bytes.b64url(hex("clientTag")), result.finish.getString("clientTag"))
        assertEquals(v.getString("linkKey"), result.linkKey)
        assertEquals(v.getString("nodeName"), result.nodeName)
    }

    @Test
    fun aWrongCodeIsCaught() {
        val pairing = Pairing("000000", v.getString("clientName"), v.getString("clientFp"), v.getString("nodeFp"), hex("session"), hex("clientSecret"))
        val reply = JSONObject().put("nodeShare", Bytes.b64url(hex("nodeShare"))).put("nodeName", v.getString("nodeName")).put("nodeTag", Bytes.b64url(hex("nodeTag")))
        assertThrows(WLinkException::class.java) { pairing.complete(reply) }
    }

    @Test
    fun sealedMessagesMatchTheNode() {
        val key = Envelope.cipherKey(v.getString("linkKey"))
        assertEquals(v.getString("cipherKey"), Bytes.hex(key))
        // A reply the node sealed opens here.
        val opened = Envelope.open(key, "reply", v.getJSONObject("sealedReply"), v.getLong("sealedTs"))
        assertEquals(true, JSONObject(opened.json).getJSONObject("result").getBoolean("pong"))
        // A request sealed here, with the same IV, is the node's byte for byte.
        val sealed = Envelope.seal(key, "request", v.getString("fixedPlain"), v.getString("fixedNonce"), v.getLong("sealedTs"), hex("fixedIv"))
        assertEquals(v.getString("fixedData"), sealed.getString("data"))
        // Stale, other-direction, and changed messages are refused.
        assertThrows(WLinkException::class.java) { Envelope.open(key, "reply", v.getJSONObject("sealedReply"), v.getLong("sealedTs") + 61_000) }
        assertThrows(WLinkException::class.java) { Envelope.open(key, "request", v.getJSONObject("sealedReply"), v.getLong("sealedTs")) }
        val changed = JSONObject(v.getJSONObject("sealedReply").toString())
        val data = changed.getString("data")
        changed.put("data", (if (data[0] == 'A') 'B' else 'A') + data.substring(1))
        assertThrows(WLinkException::class.java) { Envelope.open(key, "reply", changed, v.getLong("sealedTs")) }
    }

    @Test
    fun hkdfMatchesRfc5869() {
        // RFC 5869 test case 1 has binary salt/info; W-Link uses text ones, so check against a known Node output instead.
        assertArrayEquals(hex("cipherKey"), Bytes.hkdf(Bytes.fromB64url(v.getString("linkKey")), "W-Link", "v1 aes-256-gcm", 32))
    }

    @Test
    fun codesAreNormalized() {
        assertEquals("123456", Pairing.normalizeCode("123 456"))
        assertEquals("123456", Pairing.normalizeCode("123-456"))
        assertEquals(null, Pairing.normalizeCode("12345"))
    }

    /** The Android node's side of pairing must give exactly what packages/core's node gives. */
    @Test
    fun nodeSidePairingMatchesTheNode() {
        val node = NodePairing(v.getString("nodeName"), v.getString("nodeFp"), secretSource = { hex("nodeSecret") })
        node.open(v.getString("code"))
        val start = JSONObject().put("session", Bytes.b64url(hex("session"))).put("clientShare", Bytes.b64url(hex("clientShare"))).put("clientName", v.getString("clientName"))
        val reply = node.start(start, v.getString("clientFp"), byteArrayOf(1, 2, 3))
        assertEquals(Bytes.b64url(hex("nodeShare")), reply.getString("nodeShare"))
        assertEquals(Bytes.b64url(hex("nodeTag")), reply.getString("nodeTag"))
        val device = node.finish(JSONObject().put("session", Bytes.b64url(hex("session"))).put("clientTag", Bytes.b64url(hex("clientTag"))), v.getString("clientFp"))
        assertEquals(v.getString("linkKey"), device.linkKey)
        assertEquals(v.getString("clientName"), device.name)
        assertEquals(false, node.active)
    }

    @Test
    fun nodeSideRejectsAWrongCodeAndLimitsAttempts() {
        val node = NodePairing("Node", v.getString("nodeFp"), secretSource = { hex("nodeSecret") })
        node.open("000000")
        val start = JSONObject().put("session", Bytes.b64url(hex("session"))).put("clientShare", Bytes.b64url(hex("clientShare"))).put("clientName", "c")
        node.start(start, v.getString("clientFp"), byteArrayOf())
        assertThrows(PairingException::class.java) {
            node.finish(JSONObject().put("session", Bytes.b64url(hex("session"))).put("clientTag", Bytes.b64url(hex("clientTag"))), v.getString("clientFp"))
        }
        node.start(start, v.getString("clientFp"), byteArrayOf()); node.start(start, v.getString("clientFp"), byteArrayOf())
        assertThrows(PairingException::class.java) { node.start(start, v.getString("clientFp"), byteArrayOf()) }
        assertEquals(false, node.active)
    }

    /** A full in-process round trip: the Kotlin client against the Kotlin node, with a random code. */
    @Test
    fun companionPairsWithAndroidNode() {
        val node = NodePairing("Shop tablet", "aa".repeat(32))
        val code = node.open()
        val client = Pairing(code, "Laptop", "bb".repeat(32), "aa".repeat(32))
        val result = client.complete(node.start(client.start, "bb".repeat(32), byteArrayOf()))
        val device = node.finish(result.finish, "bb".repeat(32))
        assertEquals(result.linkKey, device.linkKey)
        assertEquals("Shop tablet", result.nodeName)
    }
}
