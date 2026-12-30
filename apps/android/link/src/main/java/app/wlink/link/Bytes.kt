package app.wlink.link

import java.nio.ByteBuffer
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

/** Small byte helpers shared by the protocol code. Plain Java: the same code runs in the JVM unit tests. */
object Bytes {
    val random = SecureRandom()

    fun random(size: Int): ByteArray = ByteArray(size).also { random.nextBytes(it) }

    fun hex(bytes: ByteArray): String = bytes.joinToString("") { "%02x".format(it.toInt() and 0xFF) }

    fun fromHex(text: String): ByteArray {
        require(text.length % 2 == 0) { "odd hex length" }
        return ByteArray(text.length / 2) { text.substring(it * 2, it * 2 + 2).toInt(16).toByte() }
    }

    /** base64url without padding, as W-Link writes it (Node's "base64url"). */
    fun b64url(bytes: ByteArray): String = Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)

    fun fromB64url(text: String): ByteArray = Base64.getUrlDecoder().decode(text)

    fun sha256(vararg parts: ByteArray): ByteArray = MessageDigest.getInstance("SHA-256").run {
        parts.forEach { update(it) }
        digest()
    }

    fun sha512(bytes: ByteArray): ByteArray = MessageDigest.getInstance("SHA-512").digest(bytes)

    fun hmacSha256(key: ByteArray, vararg parts: ByteArray): ByteArray = Mac.getInstance("HmacSHA256").run {
        init(SecretKeySpec(key, "HmacSHA256"))
        parts.forEach { update(it) }
        doFinal()
    }

    /** HKDF-SHA256 (RFC 5869), as Node's hkdfSync('sha256', ikm, salt, info, length). */
    fun hkdf(ikm: ByteArray, salt: String, info: String, length: Int): ByteArray {
        val prk = hmacSha256(salt.toByteArray(Charsets.UTF_8), ikm)
        val out = ByteArray(length)
        var previous = ByteArray(0)
        var written = 0
        var counter = 1
        while (written < length) {
            previous = hmacSha256(prk, previous, info.toByteArray(Charsets.UTF_8), byteArrayOf(counter.toByte()))
            val take = minOf(previous.size, length - written)
            System.arraycopy(previous, 0, out, written, take)
            written += take
            counter++
        }
        return out
    }

    /** Length-prefixed concatenation (4-byte big-endian sizes), as W-Link's lv(). */
    fun lv(vararg parts: Any): ByteArray {
        val encoded = parts.map { if (it is String) it.toByteArray(Charsets.UTF_8) else it as ByteArray }
        val buffer = ByteBuffer.allocate(encoded.sumOf { 4 + it.size })
        encoded.forEach { buffer.putInt(it.size); buffer.put(it) }
        return buffer.array()
    }

    /** Compares two byte arrays in time that does not depend on where they differ. */
    fun equal(a: ByteArray, b: ByteArray): Boolean = MessageDigest.isEqual(a, b)
}
