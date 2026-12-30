package app.wlink.link

import java.math.BigInteger

/**
 * W-Link's pairing key exchange: CPace on X25519 (see packages/core/src/cpace.ts, which this matches byte for byte).
 * The code and both TLS fingerprints become a secret generator point (Elligator2); then X25519 with that generator.
 *
 * X25519 here is RFC 7748's Montgomery ladder over BigInteger. It is not constant-time, which is acceptable for
 * pairing: its secrets are fresh random numbers used for one attempt, on the phone.
 */
object Cpace {
    private val P: BigInteger = BigInteger.ONE.shiftLeft(255).subtract(BigInteger.valueOf(19))
    private val A = BigInteger.valueOf(486662)
    private val A24 = BigInteger.valueOf(121665)
    private val TWO = BigInteger.valueOf(2)

    private fun mod(a: BigInteger): BigInteger = a.mod(P)

    private fun littleEndian(bytes: ByteArray): BigInteger = BigInteger(1, bytes.reversedArray())

    private fun toLittleEndian(value: BigInteger): ByteArray {
        val big = value.toByteArray()
        val out = ByteArray(32)
        // BigInteger.toByteArray is big-endian, sometimes with a leading zero byte.
        for (i in big.indices) {
            val at = big.size - 1 - i
            if (i < 32) out[i] = big[at]
        }
        return out
    }

    private fun isSquare(a: BigInteger): Boolean = a.signum() == 0 || a.modPow(P.subtract(BigInteger.ONE).divide(TWO), P) == BigInteger.ONE

    private fun curveRightSide(u: BigInteger): BigInteger = mod(u.multiply(u).multiply(u).add(A.multiply(u).multiply(u)).add(u))

    /** Elligator2 for Curve25519 (RFC 9380, Z = 2). */
    fun elligator2(r: BigInteger): BigInteger {
        val denominator = mod(BigInteger.ONE.add(TWO.multiply(r).multiply(r)))
        val x1 = if (denominator.signum() == 0) mod(A.negate()) else mod(A.negate().multiply(denominator.modPow(P.subtract(TWO), P)))
        return if (isSquare(curveRightSide(x1))) x1 else mod(x1.negate().subtract(A))
    }

    /** The secret generator for one pairing attempt. */
    fun generator(code: String, channel: ByteArray, session: ByteArray): ByteArray {
        val hash = Bytes.sha512(Bytes.lv("W-Link CPace255 generator v1", code, channel, session)).copyOf(32)
        hash[31] = (hash[31].toInt() and 0x7F).toByte()
        return toLittleEndian(elligator2(mod(littleEndian(hash))))
    }

    /** X25519 (RFC 7748): the scalar is clamped and the point's top bit ignored, as OpenSSL does. */
    fun x25519(scalar: ByteArray, point: ByteArray): ByteArray {
        require(scalar.size == 32 && point.size == 32) { "X25519 takes 32-byte values." }
        val k = scalar.copyOf()
        k[0] = (k[0].toInt() and 248).toByte()
        k[31] = ((k[31].toInt() and 127) or 64).toByte()
        val u = point.copyOf()
        u[31] = (u[31].toInt() and 127).toByte()
        val kn = littleEndian(k)
        val x1 = mod(littleEndian(u))
        var x2 = BigInteger.ONE
        var z2 = BigInteger.ZERO
        var x3 = x1
        var z3 = BigInteger.ONE
        var swap = 0
        for (t in 254 downTo 0) {
            val bit = if (kn.testBit(t)) 1 else 0
            swap = swap xor bit
            if (swap == 1) {
                x2 = x3.also { x3 = x2 }
                z2 = z3.also { z3 = z2 }
            }
            swap = bit
            val a = mod(x2.add(z2))
            val aa = mod(a.multiply(a))
            val b = mod(x2.subtract(z2))
            val bb = mod(b.multiply(b))
            val e = mod(aa.subtract(bb))
            val c = mod(x3.add(z3))
            val d = mod(x3.subtract(z3))
            val da = mod(d.multiply(a))
            val cb = mod(c.multiply(b))
            x3 = mod(da.add(cb).pow(2))
            z3 = mod(x1.multiply(mod(da.subtract(cb).pow(2))))
            x2 = mod(aa.multiply(bb))
            z2 = mod(e.multiply(aa.add(A24.multiply(e))))
        }
        if (swap == 1) {
            x2 = x3
            z2 = z3
        }
        val result = toLittleEndian(mod(x2.multiply(z2.modPow(P.subtract(TWO), P))))
        // A low-order point gives all zeros: the peer's share is not usable.
        if (result.all { it.toInt() == 0 }) throw IllegalArgumentException("The node sent an invalid key share.")
        return result
    }

    class KeyShare(val secret: ByteArray, val share: ByteArray)

    fun keyShare(generator: ByteArray, secret: ByteArray = Bytes.random(32)): KeyShare = KeyShare(secret, x25519(secret, generator))

    fun sessionKey(own: KeyShare, peerShare: ByteArray, session: ByteArray, clientShare: ByteArray, nodeShare: ByteArray): ByteArray {
        val shared = x25519(own.secret, peerShare)
        return Bytes.sha512(Bytes.lv("W-Link CPace255 session key v1", session, shared, clientShare, nodeShare)).copyOf(32)
    }
}
