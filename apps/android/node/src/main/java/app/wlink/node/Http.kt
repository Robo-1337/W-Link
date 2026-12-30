package app.wlink.node

import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream

/**
 * The little HTTP/1.1 the node needs: requests with Content-Length or chunked bodies, keep-alive, and upgrades
 * (tunnels). Pure JVM code, unit-tested. Bodies are capped by the caller.
 */
object Http {
    class Request(val method: String, val path: String, val headers: Map<String, String>, val body: ByteArray) {
        fun header(name: String): String? = headers[name.lowercase()]
        val keepAlive: Boolean get() = header("connection")?.lowercase()?.contains("close") != true
        val isUpgrade: Boolean get() = header("upgrade") != null && header("connection")?.lowercase()?.contains("upgrade") == true
    }

    class TooLarge : IOException("request too large")

    /** Reads one CRLF-terminated line as ISO-8859-1, without the CRLF; null at end of stream before any byte. */
    private fun readLine(input: InputStream, max: Int = 16 * 1024): String? {
        val out = ByteArrayOutputStream()
        while (true) {
            val b = input.read()
            if (b == -1) return if (out.size() == 0) null else throw IOException("connection closed mid-line")
            if (b == '\n'.code) break
            out.write(b)
            if (out.size() > max) throw TooLarge()
        }
        val bytes = out.toByteArray()
        val end = if (bytes.isNotEmpty() && bytes.last() == '\r'.code.toByte()) bytes.size - 1 else bytes.size
        return String(bytes, 0, end, Charsets.ISO_8859_1)
    }

    private fun readExactly(input: InputStream, size: Int): ByteArray {
        val out = ByteArray(size)
        var at = 0
        while (at < size) {
            val n = input.read(out, at, size - at)
            if (n < 0) throw IOException("connection closed mid-body")
            at += n
        }
        return out
    }

    /**
     * Reads the next request, or null when the peer closed the connection cleanly between requests.
     * An upgrade request's body is not read: the stream after its headers belongs to the tunnel.
     */
    fun readRequest(input: InputStream, maxBody: Int): Request? {
        var line = readLine(input) ?: return null
        var stray = 0
        while (line.isEmpty()) { if (++stray > 10) throw IOException("no request"); line = readLine(input) ?: return null } // tolerate stray CRLFs
        val parts = line.split(' ')
        if (parts.size < 3 || !parts[2].startsWith("HTTP/1.")) throw IOException("bad request line")
        val headers = HashMap<String, String>()
        var count = 0
        while (true) {
            val h = readLine(input) ?: throw IOException("connection closed in headers")
            if (h.isEmpty()) break
            if (++count > 100) throw TooLarge()
            val colon = h.indexOf(':')
            if (colon <= 0) continue
            headers[h.substring(0, colon).trim().lowercase()] = h.substring(colon + 1).trim()
        }
        val request = Request(parts[0].uppercase(), parts[1], headers, ByteArray(0))
        if (request.isUpgrade || request.method == "GET" || request.method == "HEAD") return request
        val chunked = headers["transfer-encoding"]?.lowercase()?.contains("chunked") == true
        val body = if (chunked) {
            val out = ByteArrayOutputStream()
            while (true) {
                val size = readLine(input)?.substringBefore(';')?.trim()?.toIntOrNull(16) ?: throw IOException("bad chunk")
                if (size < 0) throw IOException("bad chunk")
                if (size == 0) { while (readLine(input)?.isNotEmpty() == true) Unit; break }
                if (size > maxBody - out.size()) throw TooLarge()
                out.write(readExactly(input, size))
                readLine(input)
            }
            out.toByteArray()
        } else {
            val length = headers["content-length"]?.let { it.toLongOrNull() ?: throw IOException("bad length") } ?: 0L
            if (length < 0) throw IOException("bad length")
            if (length > maxBody) throw TooLarge()
            readExactly(input, length.toInt())
        }
        return Request(request.method, request.path, headers, body)
    }

    private val reasons = mapOf(200 to "OK", 101 to "Switching Protocols", 400 to "Bad Request", 401 to "Unauthorized", 403 to "Forbidden",
        404 to "Not Found", 409 to "Conflict", 413 to "Payload Too Large", 429 to "Too Many Requests", 500 to "Internal Server Error", 502 to "Bad Gateway")

    fun respond(output: OutputStream, status: Int, body: ByteArray = ByteArray(0), contentType: String? = null, keepAlive: Boolean = true, headOnly: Boolean = false) {
        val head = StringBuilder("HTTP/1.1 $status ${reasons[status] ?: "Status"}\r\n")
        if (contentType != null) head.append("content-type: $contentType\r\n")
        head.append("content-length: ${body.size}\r\n")
        head.append(if (keepAlive) "connection: keep-alive\r\nkeep-alive: timeout=120\r\n" else "connection: close\r\n")
        head.append("\r\n")
        output.write(head.toString().toByteArray(Charsets.ISO_8859_1))
        if (!headOnly) output.write(body)
        output.flush()
    }

    fun json(output: OutputStream, status: Int, json: String, keepAlive: Boolean = true) =
        respond(output, status, json.toByteArray(Charsets.UTF_8), "application/json", keepAlive)

    /** A refusal on an upgrade, as the Windows node sends it: plain text, then close. */
    fun refuseUpgrade(output: OutputStream, status: String, why: String = "") {
        output.write("HTTP/1.1 $status\r\nconnection: close\r\ncontent-type: text/plain\r\n\r\n$why".toByteArray(Charsets.UTF_8))
        output.flush()
    }
}
