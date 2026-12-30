package app.wlink.link

import org.json.JSONObject

/** A device the node pinned after pairing (packages/core/src/pairing.ts PairedDevice). */
class PairedDevice(val name: String, val fingerprint: String, val certDer: String, val linkKey: String, val pairedAt: Long)

/** A pairing failure; the message is safe to show to the user and to send to the client. */
class PairingException(message: String) : Exception(message)

/**
 * The node's side of pairing (packages/core/src/pairing.ts PairingWindow), byte for byte: the node shows a 6-digit
 * code; a client's `start` uses one of the code's 3 attempts; `finish` checks the client's tag and yields the device to
 * pin. The window closes after one success, after the attempts, or after 2 minutes.
 */
class NodePairing(
    private val nodeName: String,
    private val nodeFingerprint: String,
    private val now: () -> Long = { System.currentTimeMillis() },
    private val secretSource: () -> ByteArray = { Bytes.random(32) },
) {
    private class Transcript(val session: ByteArray, val clientShare: ByteArray, val nodeShare: ByteArray, val clientName: String, val clientFingerprint: String)
    private class Pending(val key: ByteArray, val transcript: Transcript, val certDer: String)

    private var code: String? = null
    private var expiresAt = 0L
    private var attempts = 0
    private var maxAttempts = MAX_ATTEMPTS
    private val pending = HashMap<String, Pending>()

    @Synchronized
    fun open(code: String = newCode(), durationMs: Long = WINDOW_MS, attempts: Int = MAX_ATTEMPTS): String {
        this.code = code
        expiresAt = now() + durationMs
        this.attempts = 0
        maxAttempts = attempts
        pending.clear()
        return code
    }

    @Synchronized
    fun close() { code = null; expiresAt = 0; pending.clear() }

    val active: Boolean
        @Synchronized get() {
            if (code != null && now() > expiresAt) close()
            return code != null
        }

    /** What the node screen shows: the code, its expiry, and attempts left. Null when closed. */
    @Synchronized
    fun status(): Triple<String, Long, Int>? = if (!active) null else Triple(code!!, expiresAt, maxAttempts - attempts)

    private fun tag(key: ByteArray, role: String, t: Transcript): ByteArray = Bytes.hmacSha256(
        key,
        "W-Link pairing confirm v1|$role|".toByteArray(),
        t.session, t.clientShare, t.nodeShare,
        "|$nodeFingerprint|${t.clientFingerprint}|$nodeName|${t.clientName}".toByteArray(Charsets.UTF_8),
    )

    /** Step 1: `{session, clientShare, clientName}` → `{nodeShare, nodeName, nodeTag}`. */
    @Synchronized
    fun start(message: JSONObject, clientFingerprint: String, clientCertDer: ByteArray): JSONObject {
        if (!active) throw PairingException("Pairing is not open on the node. Press \"Pair a device\" there first.")
        attempts++
        if (attempts > maxAttempts) {
            close()
            throw PairingException("Too many pairing attempts. Press \"Pair a device\" on the node for a new code.")
        }
        val sessionText = message.getString("session")
        val session = b64url32(sessionText)
        val clientShare = b64url32(message.getString("clientShare"))
        val clientName = message.getString("clientName").trim()
        // Shown in questions and logs: plain text, as pairing.ts.
        if (clientName.isEmpty() || clientName.length > 64 || HIDDEN.containsMatchIn(clientName)) throw PairingException("The pairing request is invalid.")
        val generator = Cpace.generator(code!!, Pairing.channelIdentity(nodeFingerprint, clientFingerprint), session)
        val own = Cpace.keyShare(generator, secretSource())
        val key = try {
            Cpace.sessionKey(own, clientShare, session, clientShare, own.share)
        } catch (e: IllegalArgumentException) {
            throw PairingException("The pairing request is invalid.")
        }
        val t = Transcript(session, clientShare, own.share, clientName, clientFingerprint)
        pending["$sessionText|$clientFingerprint"] = Pending(key, t, Bytes.b64url(clientCertDer))
        return JSONObject().put("nodeShare", Bytes.b64url(own.share)).put("nodeName", nodeName).put("nodeTag", Bytes.b64url(tag(key, "node", t)))
    }

    /** Step 3: `{session, clientTag}` → the device to pin. Closes the window on success. */
    @Synchronized
    fun finish(message: JSONObject, clientFingerprint: String): PairedDevice {
        val id = "${message.getString("session")}|$clientFingerprint"
        val attempt = (if (active) pending[id] else null)
            ?: throw PairingException("This pairing attempt is unknown or has expired. Try again with a new code.")
        pending.remove(id)
        if (!Bytes.equal(tag(attempt.key, "client", attempt.transcript), b64url32(message.getString("clientTag")))) {
            if (attempts >= maxAttempts) close()
            throw PairingException("The code is wrong.")
        }
        close()
        return PairedDevice(
            name = attempt.transcript.clientName,
            fingerprint = clientFingerprint,
            certDer = attempt.certDer,
            linkKey = Bytes.b64url(Bytes.hkdf(attempt.key, "W-Link", "link key v1", 32)),
            pairedAt = now(),
        )
    }

    private fun b64url32(text: String): ByteArray {
        if (!Regex("^[\\w-]{43}$").matches(text)) throw PairingException("The pairing request is invalid.")
        return Bytes.fromB64url(text)
    }

    companion object {
        const val WINDOW_MS = 2 * 60_000L
        const val MAX_ATTEMPTS = 3
        private val HIDDEN = Regex("[\\u0000-\\u001F\\u007F-\\u009F\\u200B-\\u200F\\u2028-\\u202E\\u2060-\\u2069\\uFEFF]")

        fun newCode(): String = (Bytes.random.nextInt(1_000_000)).toString().padStart(6, '0')
    }
}
