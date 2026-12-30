package app.wlink.companion

import app.wlink.link.*

import org.json.JSONObject
import java.io.IOException
import java.net.ConnectException
import java.net.Socket
import java.net.SocketTimeoutException
import java.net.URL
import java.net.UnknownHostException
import java.security.Principal
import java.security.PrivateKey
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLEngine
import javax.net.ssl.SSLException
import javax.net.ssl.SSLSocketFactory
import javax.net.ssl.X509ExtendedKeyManager
import javax.net.ssl.X509ExtendedTrustManager

/**
 * The phone's link to nodes: mutual TLS 1.3 with this phone's Keystore key, trusting exactly one node key (its pinned
 * fingerprint), never the system's certificate authorities. Requests and replies are sealed with the link key too.
 */
class NodeClient(private val identity: Identity) {

    /** Presents this phone's Keystore key and certificate to the node. */
    private inner class KeyManager : X509ExtendedKeyManager() {
        override fun getClientAliases(keyType: String?, issuers: Array<out Principal>?) = arrayOf("wlink")
        override fun chooseClientAlias(keyType: Array<out String>?, issuers: Array<out Principal>?, socket: Socket?) = "wlink"
        override fun chooseEngineClientAlias(keyType: Array<out String>?, issuers: Array<out Principal>?, engine: SSLEngine?) = "wlink"
        override fun getServerAliases(keyType: String?, issuers: Array<out Principal>?) = null
        override fun chooseServerAlias(keyType: String?, issuers: Array<out Principal>?, socket: Socket?) = null
        override fun getCertificateChain(alias: String?) = arrayOf(identity.certificate)
        override fun getPrivateKey(alias: String?): PrivateKey = identity.privateKey
    }

    /** Accepts the node only if its key is the pinned one; during pairing (no pin yet) it records what it saw. */
    private class PinTrust(private val expected: String?) : X509ExtendedTrustManager() {
        @Volatile var seen: String? = null
        private fun check(chain: Array<out X509Certificate>?) {
            val leaf = chain?.firstOrNull() ?: throw CertificateException("The node sent no certificate.")
            val fingerprint = Identity.fingerprintOf(leaf)
            seen = fingerprint
            if (expected != null && fingerprint != expected) throw CertificateException(PIN_MISMATCH)
        }
        override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?) = check(chain)
        override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?, socket: Socket?) = check(chain)
        override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?, engine: SSLEngine?) = check(chain)
        override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?) = throw CertificateException("not a server")
        override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?, socket: Socket?) = throw CertificateException("not a server")
        override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?, engine: SSLEngine?) = throw CertificateException("not a server")
        override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
    }

    private val factories = HashMap<String, SSLSocketFactory>()

    private fun factory(trust: PinTrust): SSLSocketFactory =
        SSLContext.getInstance("TLSv1.3").apply { init(arrayOf(KeyManager()), arrayOf(trust), Bytes.random) }.socketFactory

    /** One socket factory per pinned node, so its connections are kept alive and reused. */
    private fun pinnedFactory(fingerprint: String): SSLSocketFactory = synchronized(factories) {
        factories.getOrPut(fingerprint) { factory(PinTrust(fingerprint)) }
    }

    private class Response(val status: Int, val body: String)

    private fun post(url: String, path: String, body: String?, socketFactory: SSLSocketFactory, method: String = "POST", timeoutMs: Int = 20_000): Response {
        val connection = URL(url + path).openConnection() as HttpsURLConnection
        try {
            connection.sslSocketFactory = socketFactory
            // The pinned key replaces host name checks: nodes are reached by IP address, with self-signed certificates.
            connection.hostnameVerifier = javax.net.ssl.HostnameVerifier { _, _ -> true }
            connection.requestMethod = method
            connection.connectTimeout = 8_000
            connection.readTimeout = timeoutMs
            connection.useCaches = false
            if (body != null) {
                connection.doOutput = true
                connection.setRequestProperty("content-type", "application/json")
                connection.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
            }
            val status = connection.responseCode
            val stream = if (status >= 400) connection.errorStream else connection.inputStream
            return Response(status, stream?.use { String(it.readBytes(), Charsets.UTF_8) } ?: "")
        } catch (e: IOException) {
            throw friendly(e, url)
        } finally {
            connection.disconnect()
        }
    }

    /**
     * Pairs with a node, using the 6-digit code it shows (or that W-Link Client shows with "Pair a phone…").
     * The first request only learns the node's key: the key share depends on it.
     */
    fun pair(address: String, codeText: String): Node {
        val url = normalizeUrl(address)
        val code = Pairing.normalizeCode(codeText) ?: throw WLinkException("The code has 6 digits.")
        val trust = PinTrust(null)
        val socketFactory = factory(trust)
        post(url, "/", null, socketFactory, "HEAD", 15_000)
        val nodeFingerprint = trust.seen ?: throw WLinkException("The node did not identify itself.")
        val pairing = Pairing(code, identity.name, identity.fingerprint, nodeFingerprint)
        // From here on, only that node: a different key mid-pairing fails the TLS handshake.
        val pinned = factory(PinTrust(nodeFingerprint))
        val started = post(url, "/v1/pair/start", pairing.start.toString(), pinned, timeoutMs = 15_000)
        val startReply = parseJson(started)
        val result = pairing.complete(startReply)
        parseJson(post(url, "/v1/pair/finish", result.finish.toString(), pinned, timeoutMs = 15_000))
        return Node(name = result.nodeName, url = url, fingerprint = nodeFingerprint, linkKey = result.linkKey, pairedAt = System.currentTimeMillis())
    }

    private fun parseJson(response: Response): JSONObject {
        val parsed = try {
            JSONObject(response.body)
        } catch (e: Exception) {
            throw WLinkException("The node answered with HTTP ${response.status}.")
        }
        if (response.status != 200) throw WLinkException(parsed.optString("error").ifEmpty { "The node answered with HTTP ${response.status}." })
        return parsed
    }

    /**
     * One sealed command, such as `{"cmd":"status"}`. Returns the node's `result`; a refusal (`ok: false`) becomes a
     * WLinkException with the node's own words.
     */
    fun call(node: Node, request: JSONObject, timeoutMs: Int = 20_000): Any? {
        if (!request.has("via")) request.put("via", "app")
        val key = Envelope.cipherKey(node.linkKey)
        val sealed = Envelope.seal(key, "request", request.toString())
        val nonce = sealed.getString("nonce")
        val response = post(node.url, "/v1", sealed.toString(), pinnedFactory(node.fingerprint), timeoutMs = timeoutMs)
        if (response.status == 401) throw WLinkException("${node.name} no longer knows this phone. Pair it again.")
        if (response.status != 200) throw WLinkException("${node.name} answered with HTTP ${response.status}.")
        val opened = Envelope.open(key, "reply", JSONObject(response.body))
        // A reply must answer this request, not an earlier one.
        if (opened.nonce != nonce) throw WLinkException("The node's reply does not match the request.")
        val reply = JSONObject(opened.json)
        if (!reply.optBoolean("ok")) throw WLinkException(reply.optString("error").ifEmpty { "The node refused." })
        return reply.opt("result")
    }

    companion object {
        const val DEFAULT_PORT = 47900
        private const val PIN_MISMATCH = "W-Link: the node's key changed"

        /** "192.168.1.222", "192.168.1.222:5000", or "https://host:port" → "https://host:port". */
        fun normalizeUrl(text: String): String {
            var value = text.trim().removePrefix("https://").removePrefix("http://").trimEnd('/')
            if (value.isEmpty()) throw WLinkException("Enter the node's address, such as 192.168.1.222.")
            if (!Regex("^(\\[[0-9a-fA-F:]+]|[A-Za-z0-9.-]+)(:\\d{1,5})?$").matches(value)) throw WLinkException("That is not an address: $text")
            val hasPort = Regex(":\\d{1,5}$").containsMatchIn(value) && (!value.startsWith("[") || value.contains("]:"))
            if (!hasPort) value += ":$DEFAULT_PORT"
            return "https://$value"
        }

        fun friendly(error: Throwable, url: String): WLinkException {
            val host = url.removePrefix("https://")
            var cause: Throwable? = error
            while (cause != null) {
                if (cause.message?.contains(PIN_MISMATCH) == true)
                    return WLinkException("The node at $host is not the one this phone paired with (its key changed). Pair it again if it was reinstalled.")
                cause = cause.cause
            }
            return when (error) {
                is SocketTimeoutException -> WLinkException("The node at $host does not answer. Is it on, and is this phone on the home network or the VPN?")
                is ConnectException -> WLinkException("Nothing answers at $host. Is W-Link Node running there?")
                is UnknownHostException -> WLinkException("$host is not a known address.")
                is SSLException -> WLinkException("The secure connection to $host failed: ${error.message ?: "TLS error"}")
                else -> WLinkException("The connection to $host failed: ${error.message ?: error.javaClass.simpleName}")
            }
        }
    }
}
