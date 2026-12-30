package app.wlink.link

import android.content.Context
import android.provider.Settings
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.math.BigInteger
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.PrivateKey
import java.security.cert.X509Certificate
import java.security.spec.ECGenParameterSpec
import java.util.Date
import javax.security.auth.x500.X500Principal

/**
 * This phone's W-Link identity: an ECDSA P-256 key made inside the Android Keystore (hardware-backed, never leaves
 * it), and the self-signed certificate the Keystore makes for it. Nodes pin the SHA-256 of its public key, the same
 * fingerprint the desktop apps use (packages/core/src/identity.ts).
 */
class Identity private constructor(val privateKey: PrivateKey, val certificate: X509Certificate, val name: String) {
    val fingerprint: String = fingerprintOf(certificate)

    /** A short, readable form for screens: `3F2A 91C0 7B44 E1D9`. */
    val shortFingerprint: String get() = fingerprint.take(16).uppercase().chunked(4).joinToString(" ")

    companion object {
        private const val ALIAS = "wlink-identity"

        fun fingerprintOf(certificate: X509Certificate): String = Bytes.hex(Bytes.sha256(certificate.publicKey.encoded))

        /** The phone's name as the user set it (Settings > About phone), or its model. Nodes show it in their lists. */
        fun deviceName(context: Context): String =
            (Settings.Global.getString(context.contentResolver, Settings.Global.DEVICE_NAME) ?: android.os.Build.MODEL).trim().take(64).ifEmpty { "Android" }

        @Volatile private var cached: Identity? = null

        fun get(context: Context): Identity = cached ?: synchronized(this) {
            cached ?: load(context).also { cached = it }
        }

        private fun load(context: Context): Identity {
            val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
            if (!store.containsAlias(ALIAS)) {
                val name = deviceName(context)
                val generator = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, "AndroidKeyStore")
                generator.initialize(
                    KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_SIGN or KeyProperties.PURPOSE_VERIFY)
                        .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
                        // TLS 1.3 signs with ECDSA over SHA-256.
                        .setDigests(KeyProperties.DIGEST_SHA256, KeyProperties.DIGEST_NONE)
                        .setCertificateSubject(X500Principal("CN=W-Link ${name.replace(Regex("[,+=\"\\\\<>;#]"), " ")}"))
                        .setCertificateSerialNumber(BigInteger.valueOf(System.currentTimeMillis()))
                        .setCertificateNotBefore(Date(System.currentTimeMillis() - 86_400_000L))
                        .setCertificateNotAfter(Date(System.currentTimeMillis() + 30L * 365 * 86_400_000L))
                        .build(),
                )
                generator.generateKeyPair()
            }
            val entry = store.getEntry(ALIAS, null) as KeyStore.PrivateKeyEntry
            return Identity(entry.privateKey, entry.certificate as X509Certificate, deviceName(context))
        }
    }
}
