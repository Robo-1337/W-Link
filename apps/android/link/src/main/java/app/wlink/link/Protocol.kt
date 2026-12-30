package app.wlink.link

import org.json.JSONObject
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec
import kotlin.math.abs

/** Raised for anything the node or the user should read as is. */
class WLinkException(message: String) : Exception(message)

/**
 * The client's side of pairing (packages/core/src/pairing.ts): a start message, then the node's reply is checked and
 * turned into the finish message and the link key both sides keep.
 */
class Pairing(
    private val code: String,
    private val clientName: String,
    private val clientFingerprint: String,
    private val nodeFingerprint: String,
    private val session: ByteArray = Bytes.random(32),
    secret: ByteArray = Bytes.random(32),
) {
    private val own = Cpace.keyShare(Cpace.generator(code, channelIdentity(nodeFingerprint, clientFingerprint), session), secret)

    val start: JSONObject
        get() = JSONObject()
            .put("session", Bytes.b64url(session))
            .put("clientShare", Bytes.b64url(own.share))
            .put("clientName", clientName)

    class Result(val finish: JSONObject, val nodeName: String, val linkKey: String)

    /** Checks the node's reply (its tag proves it knew the code) and makes the finish message. */
    fun complete(reply: JSONObject): Result {
        val nodeShare = Bytes.fromB64url(reply.getString("nodeShare"))
        val nodeName = reply.getString("nodeName")
        val key = try {
            Cpace.sessionKey(own, nodeShare, session, own.share, nodeShare)
        } catch (e: IllegalArgumentException) {
            throw WLinkException("The node sent an invalid pairing reply.")
        }
        val nodeTag = tag(key, "node", nodeShare, nodeName)
        if (!Bytes.equal(nodeTag, Bytes.fromB64url(reply.getString("nodeTag"))))
            throw WLinkException("The code is wrong, or something between the phone and the node changed the connection.")
        val finish = JSONObject().put("session", Bytes.b64url(session)).put("clientTag", Bytes.b64url(tag(key, "client", nodeShare, nodeName)))
        return Result(finish, nodeName, Bytes.b64url(Bytes.hkdf(key, "W-Link", "link key v1", 32)))
    }

    private fun tag(key: ByteArray, role: String, nodeShare: ByteArray, nodeName: String): ByteArray = Bytes.hmacSha256(
        key,
        "W-Link pairing confirm v1|$role|".toByteArray(),
        session,
        own.share,
        nodeShare,
        "|$nodeFingerprint|$clientFingerprint|$nodeName|$clientName".toByteArray(Charsets.UTF_8),
    )

    companion object {
        fun channelIdentity(nodeFingerprint: String, clientFingerprint: String): ByteArray =
            "W-Link pairing v1|".toByteArray() + Bytes.fromHex(nodeFingerprint) + Bytes.fromHex(clientFingerprint)

        /** "123456", "123 456", or "123-456": the 6 digits, or null. */
        fun normalizeCode(text: String): String? = text.replace(Regex("[\\s-]"), "").takeIf { Regex("^\\d{6}$").matches(it) }
    }
}

/**
 * The sealed messages inside TLS (packages/core/src/protocol.ts): AES-256-GCM under a key derived from the link key,
 * with the direction, time, and nonce bound in. The node refuses stale and repeated requests.
 */
object Envelope {
    const val VERSION = 1
    const val MAX_SKEW_MS = 60_000L

    fun cipherKey(linkKey: String): ByteArray {
        val raw = Bytes.fromB64url(linkKey)
        if (raw.size != 32) throw WLinkException("The stored link key is damaged. Pair the node again.")
        return Bytes.hkdf(raw, "W-Link", "v1 aes-256-gcm", 32)
    }

    private fun aad(direction: String, ts: Long, nonce: String) = "W-Link/v$VERSION|$direction|$ts|$nonce".toByteArray()

    fun seal(key: ByteArray, direction: String, json: String, nonce: String = Bytes.b64url(Bytes.random(18)), now: Long = System.currentTimeMillis(), iv: ByteArray = Bytes.random(12)): JSONObject {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(128, iv))
        cipher.updateAAD(aad(direction, now, nonce))
        // Java appends the 16-byte tag to the cipher text, as W-Link's format has it.
        val body = cipher.doFinal(json.toByteArray(Charsets.UTF_8))
        return JSONObject().put("v", VERSION).put("ts", now).put("nonce", nonce).put("iv", Bytes.b64url(iv)).put("data", Bytes.b64url(body))
    }

    class Opened(val json: String, val nonce: String, val ts: Long)

    fun open(key: ByteArray, direction: String, envelope: JSONObject, now: Long = System.currentTimeMillis()): Opened {
        try {
            if (envelope.getInt("v") != VERSION) throw WLinkException("The node speaks another protocol version. Update W-Link.")
            val ts = envelope.getLong("ts")
            if (abs(now - ts) > MAX_SKEW_MS) throw WLinkException("The phone's clock and the node's differ by more than a minute. Check both clocks.")
            val nonce = envelope.getString("nonce")
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(128, Bytes.fromB64url(envelope.getString("iv"))))
            cipher.updateAAD(aad(direction, ts, nonce))
            return Opened(String(cipher.doFinal(Bytes.fromB64url(envelope.getString("data"))), Charsets.UTF_8), nonce, ts)
        } catch (e: WLinkException) {
            throw e
        } catch (e: Exception) {
            throw WLinkException("The node's reply is not authentic.")
        }
    }
}
