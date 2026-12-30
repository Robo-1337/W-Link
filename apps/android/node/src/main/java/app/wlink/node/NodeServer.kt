package app.wlink.node

import app.wlink.link.Bytes
import app.wlink.link.Envelope
import app.wlink.link.Identity
import app.wlink.link.NodePairing
import app.wlink.link.PairingException
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.Inet4Address
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket
import java.security.Principal
import java.security.PrivateKey
import java.security.cert.X509Certificate
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLEngine
import javax.net.ssl.SSLServerSocket
import javax.net.ssl.SSLSocket
import javax.net.ssl.X509ExtendedKeyManager
import javax.net.ssl.X509ExtendedTrustManager

/**
 * The node side of W-Link on Android, the same protocol as packages/core/src/node-server.ts:
 * HTTPS with mutual TLS 1.3 on port 47900; a client whose key is not pinned is dropped right after the handshake
 * unless pairing is open; paired devices send sealed commands to `POST /v1` and open tunnels with `/v1/forward`.
 */
class NodeServer(
    private val identity: Identity,
    private val state: NodeState,
    val pairing: NodePairing,
    private val telemetry: () -> JSONObject,
    internal val workspace: Workspace,
    internal val jobs: Jobs,
    private val port: Int = DEFAULT_PORT,
) {
    private val pool = Executors.newCachedThreadPool { r -> Thread(r, "wlink-conn").apply { isDaemon = true } }
    private var server: SSLServerSocket? = null
    private val sockets = ConcurrentHashMap<String, MutableSet<Socket>>()
    /** Open tunnels and file streams: what kind each is, and who asked for it. */
    private class Tunnel(val kind: String, val via: String)
    private val tunnels = ConcurrentHashMap<Socket, Tunnel>()
    private val replay = ReplayGuard()
    private val pairHits = ConcurrentHashMap<String, MutableList<Long>>()

    val running get() = server?.isClosed == false

    /** Presents this device's Keystore key and certificate as the node's. */
    private inner class KeyManager : X509ExtendedKeyManager() {
        override fun getClientAliases(keyType: String?, issuers: Array<out Principal>?) = null
        override fun chooseClientAlias(keyType: Array<out String>?, issuers: Array<out Principal>?, socket: Socket?) = null
        override fun getServerAliases(keyType: String?, issuers: Array<out Principal>?) = arrayOf("wlink")
        override fun chooseServerAlias(keyType: String?, issuers: Array<out Principal>?, socket: Socket?) = "wlink"
        override fun chooseEngineServerAlias(keyType: String?, issuers: Array<out Principal>?, engine: SSLEngine?) = "wlink"
        override fun getCertificateChain(alias: String?) = arrayOf(identity.certificate)
        override fun getPrivateKey(alias: String?): PrivateKey = identity.privateKey
    }

    /** Takes any client certificate: the pin is checked right after the handshake, against the paired devices. */
    private class AnyClient : X509ExtendedTrustManager() {
        override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?) = Unit
        override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?, socket: Socket?) = Unit
        override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?, engine: SSLEngine?) = Unit
        override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?) = throw java.security.cert.CertificateException("not a client")
        override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?, socket: Socket?) = throw java.security.cert.CertificateException("not a client")
        override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?, engine: SSLEngine?) = throw java.security.cert.CertificateException("not a client")
        override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
    }

    fun start() {
        val context = SSLContext.getInstance("TLSv1.3").apply { init(arrayOf(KeyManager()), arrayOf(AnyClient()), Bytes.random) }
        val socket = context.serverSocketFactory.createServerSocket() as SSLServerSocket
        socket.reuseAddress = true
        socket.enabledProtocols = arrayOf("TLSv1.3")
        socket.needClientAuth = true
        socket.bind(InetSocketAddress(port), 64)
        server = socket
        Thread({ acceptLoop(socket) }, "wlink-accept").apply { isDaemon = true }.start()
        state.log("Listening on port $port")
    }

    private fun acceptLoop(socket: SSLServerSocket) {
        while (!socket.isClosed) {
            val client = try { socket.accept() as SSLSocket } catch (e: IOException) { break }
            pool.execute { serve(client) }
        }
    }

    /** Closes the listener, every connection, and every tunnel. */
    fun stop() {
        runCatching { server?.close() }
        server = null
        stopTunnels()
        incoming.dropAll()
        synchronized(shared) { shared.values.forEach { it.drop() }; shared.clear() }
        val open = sockets.values.flatten()
        sockets.clear()
        close(open)
    }

    /** Closes open tunnels now: all (Stop all), or those of one kind ("forward", "stream") or of AI apps (a switch went off). */
    fun stopTunnels(kind: String? = null, via: String? = null): Int {
        val chosen = tunnels.filterValues { (kind == null || it.kind == kind) && (via == null || it.via == via) }.keys
        chosen.forEach { tunnels.remove(it) }
        close(chosen)
        return chosen.size
    }

    /**
     * Closes connections off the caller's thread. A TLS connection says goodbye as it closes, and Android refuses any
     * network use on the main thread, where the switches, Stop all, and Forget are pressed: it would stay open.
     */
    private fun close(open: Collection<Socket>) {
        if (open.isNotEmpty()) Thread({ open.forEach { runCatching { it.close() } } }, "wlink-close").start()
    }

    fun disconnect(fingerprint: String) {
        sockets.remove(fingerprint)?.let { close(it.toList()) }
    }

    // ---------------------------------------------------------------- connections

    private fun serve(socket: SSLSocket) {
        val address = socket.inetAddress
        if (!allowedSender(address)) {
            state.log("Refused ${address.hostAddress}: not a private network address")
            runCatching { socket.close() }; return
        }
        val fingerprint = try {
            socket.soTimeout = 30_000
            socket.startHandshake()
            val leaf = socket.session.peerCertificates.firstOrNull() as? X509Certificate ?: throw IOException("no certificate")
            Identity.fingerprintOf(leaf)
        } catch (e: Exception) {
            runCatching { socket.close() }; return
        }
        if (state.device(fingerprint) == null && !pairing.active) {
            state.audit("reject", address.hostAddress ?: "?", "unpaired device ${fingerprint.take(16)}")
            runCatching { socket.close() }; return
        }
        sockets.getOrPut(fingerprint) { ConcurrentHashMap.newKeySet() }.add(socket)
        try {
            socket.soTimeout = 125_000 // idle kept-alive connections live 2 minutes, as on Windows nodes
            val input = socket.inputStream.buffered()
            val output = socket.outputStream.buffered()
            while (!socket.isClosed) {
                // A device that is not paired (while pairing is open) has only the small pairing messages to send.
                val request = Http.readRequest(input, if (state.device(fingerprint) != null) MAX_COMMAND_BYTES else MAX_PAIRING_BYTES) ?: break
                if (request.isUpgrade) { upgrade(request, socket, input, output, fingerprint); return }
                if (!handle(request, socket, output, fingerprint)) break
            }
        } catch (e: Http.TooLarge) {
            // dropped below
        } catch (e: IOException) {
            // peer went away
        } catch (e: Exception) {
            // Something malformed that nothing below expected: this connection ends, never the app.
            state.log("Dropped a connection from ${state.device(fingerprint)?.name ?: "an unpaired device"}: ${e.javaClass.simpleName}")
        } catch (e: OutOfMemoryError) {
            state.log("Dropped a request that was too large for this device's memory")
        } finally {
            sockets[fingerprint]?.remove(socket)
            runCatching { socket.close() }
        }
    }

    /** Returns false when the connection should close. */
    private fun handle(request: Http.Request, socket: SSLSocket, output: OutputStream, fingerprint: String): Boolean {
        val headOnly = request.method == "HEAD"
        if (request.method != "POST") { Http.respond(output, 404, keepAlive = request.keepAlive, headOnly = headOnly); return request.keepAlive }
        when (request.path) {
            "/v1/pair/start", "/v1/pair/finish" -> handlePairing(request, socket, output, fingerprint)
            "/v1" -> {
                val device = state.device(fingerprint) ?: run { Http.respond(output, 401, keepAlive = false); return false }
                handleCommand(request, output, device)
                if (closeAfter.remove(fingerprint)) { disconnect(fingerprint); return false }
            }
            else -> Http.respond(output, 404)
        }
        return request.keepAlive
    }

    private val closeAfter = ConcurrentHashMap.newKeySet<String>()

    private fun handlePairing(request: Http.Request, socket: SSLSocket, output: OutputStream, fingerprint: String) {
        val address = socket.inetAddress.hostAddress ?: "?"
        val now = System.currentTimeMillis()
        val hits = pairHits.getOrPut(address) { mutableListOf() }
        synchronized(hits) {
            hits.removeAll { now - it > 60_000 }
            if (hits.size >= 10) return Http.json(output, 429, JSONObject().put("error", "Too many pairing requests. Wait a minute.").toString())
            hits += now
        }
        try {
            val body = JSONObject(String(request.body, Charsets.UTF_8))
            if (request.path.endsWith("start")) {
                val der = (socket.session.peerCertificates.first() as X509Certificate).encoded
                val reply = pairing.start(body, fingerprint, der)
                state.audit("pair-attempt", NodeState.describe(body.optString("clientName"), fingerprint), address)
                state.log("Pairing attempt from ${body.optString("clientName")} at $address")
                Http.json(output, 200, reply.toString())
            } else {
                val device = pairing.finish(body, fingerprint)
                state.addDevice(device)
                state.audit("pair", NodeState.describe(device.name, fingerprint), address)
                state.log("Paired ${device.name}")
                Http.json(output, 200, JSONObject().put("ok", true).put("nodeName", identity.name).toString())
            }
        } catch (e: PairingException) {
            state.audit("pair-failed", "$address (${fingerprint.take(16)})", e.message ?: "")
            Http.json(output, 400, JSONObject().put("error", e.message).toString())
        } catch (e: Exception) {
            Http.json(output, 400, JSONObject().put("error", "The pairing request is invalid.").toString())
        }
    }

    private fun handleCommand(request: Http.Request, output: OutputStream, device: app.wlink.link.PairedDevice) {
        val key = Envelope.cipherKey(device.linkKey)
        val opened = try {
            Envelope.open(key, "request", JSONObject(String(request.body, Charsets.UTF_8)))
        } catch (e: Exception) {
            state.log("Rejected a request from ${device.name}: not authentic")
            return Http.respond(output, 401)
        }
        if (!replay.accept(opened.nonce)) {
            state.audit("reject", NodeState.describe(device.name, device.fingerprint), "replayed request")
            return Http.respond(output, 401)
        }
        val reply = try {
            val command = JSONObject(opened.json)
            JSONObject().put("ok", true).put("result", Commands.dispatch(this, command, device))
        } catch (e: CommandRefused) {
            JSONObject().put("ok", false).put("error", e.message)
        } catch (e: Exception) {
            JSONObject().put("ok", false).put("error", e.message ?: e.javaClass.simpleName)
        }
        Http.json(output, 200, Envelope.seal(key, "reply", reply.toString(), opened.nonce).toString())
    }

    /** Commands.dispatch asks for this after `forget-me`: the reply goes out, then the device's connections close. */
    internal fun closeAfterReply(fingerprint: String) { closeAfter += fingerprint }

    internal val nodeState get() = state
    val nodeName: String get() = identity.name
    internal fun telemetryNow() = telemetry()

    // ---------------------------------------------------------------- tunnels

    private fun upgrade(request: Http.Request, socket: SSLSocket, input: InputStream, output: OutputStream, fingerprint: String) {
        val device = state.device(fingerprint)
        val kind = request.header("upgrade")?.lowercase()
        val known = (request.path == "/v1/forward" && kind == "wlink-tunnel") || (request.path == "/v1/stream" && kind == "wlink-stream") ||
            (request.path == "/v1/live" && kind == "wlink-live") || (request.path == "/v1/reverse" && kind == "wlink-reverse") || (request.path == "/v1/reverse-accept" && kind == "wlink-reverse-accept")
        if (device == null || !known) return Http.refuseUpgrade(output, if (device == null) "401 Unauthorized" else "404 Not Found")
        val opened = try {
            val envelope = JSONObject(String(Bytes.fromB64url(request.header("x-wlink-auth") ?: ""), Charsets.UTF_8))
            Envelope.open(Envelope.cipherKey(device.linkKey), "request", envelope)
        } catch (e: Exception) {
            return Http.refuseUpgrade(output, "401 Unauthorized")
        }
        if (!replay.accept(opened.nonce)) return Http.refuseUpgrade(output, "401 Unauthorized")
        if (request.path == "/v1/live") {
            val ask = JSONObject(opened.json)
            val live = Node.current?.live ?: return Http.refuseUpgrade(output, "403 Forbidden", "The live view is not available on this node.")
            live.refusal(if (ask.optString("via") == "claude") "claude" else "app")?.let { return Http.refuseUpgrade(output, "403 Forbidden", it) }
            output.write("HTTP/1.1 101 Switching Protocols\r\nupgrade: wlink-live\r\nconnection: Upgrade\r\n\r\n".toByteArray()); output.flush()
            socket.soTimeout = 0
            // Touches and pictures go out at once, not gathered into larger packets.
            socket.tcpNoDelay = true
            return live.serve(ask, device, socket, input, output)
        }
        if (request.path == "/v1/stream") return stream(JSONObject(opened.json), device, socket, input, output)
        if (request.path == "/v1/reverse" || request.path == "/v1/reverse-accept") return reverse(request.path, JSONObject(opened.json), device, socket, input, output)
        val ask = JSONObject(opened.json)
        val via = if (ask.optString("via") == "claude") "claude" else "app"
        val targetPort = ask.optInt("port", -1)
        val refusal = when {
            !state.switches.forwarding -> "Port forwarding (and the ADB bridge) is off on this Android node. Turn it on in W-Link Node."
            via == "claude" && !state.switches.claudeAccess -> "AI Access is off on the node. Turn it on in W-Link Node."
            targetPort !in 1..65535 || targetPort == port -> "That port cannot be forwarded."
            else -> null
        }
        if (refusal != null) return Http.refuseUpgrade(output, if (refusal.startsWith("That")) "400 Bad Request" else "403 Forbidden", refusal)
        val upstream = try {
            Socket().apply { connect(InetSocketAddress(LOOPBACK4, targetPort), 5_000) }
        } catch (e: IOException) {
            return Http.refuseUpgrade(output, "502 Bad Gateway", "Nothing answers on 127.0.0.1:$targetPort on the node (${e.message}).")
        }
        state.audit("forward", "${NodeState.describe(device.name, device.fingerprint)}${if (via == "claude") " via AI" else ""}", "127.0.0.1:$targetPort")
        state.log("Forward to 127.0.0.1:$targetPort for ${device.name}${if (via == "claude") " (AI)" else ""}")
        output.write("HTTP/1.1 101 Switching Protocols\r\nupgrade: wlink-tunnel\r\nconnection: Upgrade\r\n\r\n".toByteArray())
        output.flush()
        socket.soTimeout = 0
        val tunnel = Tunnel("forward", via)
        tunnels[socket] = tunnel; tunnels[upstream] = tunnel
        val up = Thread({ pump(input, upstream.getOutputStream(), socket, upstream) }, "tunnel-up").apply { isDaemon = true; start() }
        pump(upstream.getInputStream(), output, socket, upstream)
        up.join(1000)
        tunnels.remove(socket); tunnels.remove(upstream)
    }

    private class PendingReverse(val fingerprint: String, val connection: Socket, val expires: Long)
    private val pendingReverse = ConcurrentHashMap<String, PendingReverse>()

    /**
     * Reverse forwarding (node-server.ts): apps on this device reach a port on the client, like `adb reverse`. The
     * node listens on its own 127.0.0.1 only. The upgrade stays open as the control line: each connection becomes a
     * `{"id":…}` line there, and the client joins it with `/v1/reverse-accept`. Closing the line closes the listener.
     */
    private fun reverse(path: String, ask: JSONObject, device: app.wlink.link.PairedDevice, socket: SSLSocket, input: InputStream, output: OutputStream) {
        val via = if (ask.optString("via") == "claude") "claude" else "app"
        val refusal = when {
            !state.switches.forwarding -> "Port forwarding (and the ADB bridge) is off on this Android node. Turn it on in W-Link Node."
            via == "claude" && !state.switches.claudeAccess -> "AI Access is off on the node. Turn it on in W-Link Node."
            else -> null
        }
        if (refusal != null) return Http.refuseUpgrade(output, "403 Forbidden", refusal)
        if (path == "/v1/reverse-accept") {
            // Only the device it is for takes it: another one asking must not end it.
            val pending = pendingReverse[ask.optString("id")]?.takeIf { it.fingerprint == device.fingerprint && pendingReverse.remove(ask.optString("id"), it) }
            if (pending == null) return Http.refuseUpgrade(output, "404 Not Found", "That connection is gone.")
            output.write("HTTP/1.1 101 Switching Protocols\r\nupgrade: wlink-reverse-accept\r\nconnection: Upgrade\r\n\r\n".toByteArray()); output.flush()
            socket.soTimeout = 0
            val tunnel = Tunnel("forward", via)
            tunnels[socket] = tunnel; tunnels[pending.connection] = tunnel
            val up = Thread({ pump(input, pending.connection.getOutputStream(), socket, pending.connection) }, "reverse-up").apply { isDaemon = true; start() }
            pump(pending.connection.getInputStream(), output, socket, pending.connection)
            up.join(1000)
            tunnels.remove(socket); tunnels.remove(pending.connection)
            return
        }
        val port = ask.optInt("port", -1)
        if (port !in 1024..65535 || port == this.port) return Http.refuseUpgrade(output, "400 Bad Request", "That port cannot be used for a reverse forward (use 1024 to 65535).")
        val listener = try {
            java.net.ServerSocket().apply { reuseAddress = true; bind(InetSocketAddress(LOOPBACK4, port), 50) }
        } catch (e: IOException) {
            return Http.refuseUpgrade(output, "409 Conflict", "127.0.0.1:$port on the node is not free (${e.message}).")
        }
        output.write("HTTP/1.1 101 Switching Protocols\r\nupgrade: wlink-reverse\r\nconnection: Upgrade\r\n\r\n".toByteArray()); output.flush()
        state.audit("reverse-forward", NodeState.describe(device.name, device.fingerprint) + if (via == "claude") " via AI" else "", "node 127.0.0.1:$port -> the client")
        state.log("Reverse forward: device 127.0.0.1:$port -> ${device.name}")
        socket.soTimeout = 0
        tunnels[socket] = Tunnel("forward", via)
        val mine = ConcurrentHashMap.newKeySet<String>()
        Thread({
            while (!listener.isClosed) {
                val connection = try { listener.accept() } catch (e: IOException) { break }
                val id = app.wlink.node.Workspace.randomHex(12)
                mine += id
                pendingReverse[id] = PendingReverse(device.fingerprint, connection, System.currentTimeMillis() + 15_000)
                try { synchronized(output) { output.write("${JSONObject().put("id", id)}\n".toByteArray()); output.flush() } } catch (e: IOException) { runCatching { connection.close(); listener.close() }; break }
                // A connection the client never takes is dropped after 15 s.
                Thread({ Thread.sleep(15_000); pendingReverse.remove(id)?.connection?.close() }, "reverse-timeout").apply { isDaemon = true; start() }
            }
        }, "reverse-accept").apply { isDaemon = true; start() }
        try { while (input.read() >= 0) Unit } catch (_: IOException) {}
        runCatching { listener.close() }
        mine.forEach { pendingReverse.remove(it)?.connection?.close() }
        tunnels.remove(socket)
        state.log("Reverse forward on 127.0.0.1:$port closed")
    }

    /** Uploads whose connection broke, and may come back. */
    private val incoming = Incoming.Waiting()

    /**
     * A streamed file (BoostHost.stream): `get` answers 101, a `{"size":N}` line, then the raw bytes; `put` answers 101,
     * reads exactly `size` raw bytes into the project, checks the hash, then answers one JSON line.
     */
    private fun stream(ask: JSONObject, device: app.wlink.link.PairedDevice, socket: SSLSocket, input: InputStream, output: OutputStream) {
        val via = if (ask.optString("via") == "claude") "claude" else "app"
        val refusal = when {
            !state.switches.files -> "Files & jobs are off on this Android node. Turn them on in W-Link Node."
            via == "claude" && !state.switches.claudeAccess -> "AI Access is off on the node. Turn it on in W-Link Node."
            else -> null
        }
        if (refusal != null) return Http.refuseUpgrade(output, "403 Forbidden", refusal)
        val who = NodeState.describe(device.name, device.fingerprint) + if (via == "claude") " via AI" else ""
        val project = ask.optString("project")
        val path = ask.optString("path")
        val switching = "HTTP/1.1 101 Switching Protocols\r\nupgrade: wlink-stream\r\nconnection: Upgrade\r\n\r\n".toByteArray()
        socket.soTimeout = 120_000
        tunnels[socket] = Tunnel("stream", via)
        try {
            if (ask.optString("op") == "speed") {
                val ms = ask.optLong("ms", 0)
                if (ms !in 100..10_000) return Http.refuseUpgrade(output, "400 Bad Request", "The stream request is invalid.")
                output.write(switching); output.flush()
                SpeedTest.answer(ask.optString("direction"), ms, input, output)
                return
            }
            if (ask.optString("op") == "pieces") return pieces(ask, device, who, project, path, switching, socket, input, output)
            if (ask.optString("op") == "get") {
                val file = workspace.downloadTarget(project, path)
                FileLimit.check(path, file.length(), state.switches.maxFileBytes)
                state.audit("file-get", who, "$project/$path (streamed, ${file.length()} bytes)")
                output.write(switching)
                val size = file.length()
                val from = ask.optLong("offset", 0)
                if (from !in 0..size) return
                output.write("${JSONObject().put("size", size).apply { if (from > 0) put("offset", from) }}\n".toByteArray())
                file.inputStream().use { source ->
                    source.channel.position(from)
                    // The size that was announced, also when the file is still growing.
                    val buffer = ByteArray(256 * 1024)
                    var left = size - from
                    while (left > 0) {
                        val n = source.read(buffer, 0, minOf(buffer.size.toLong(), left).toInt())
                        if (n < 0) break
                        output.write(buffer, 0, n); left -= n
                    }
                }
                output.flush()
                return
            }
            val size = ask.optLong("size", -1)
            if (size < 0) return Http.refuseUpgrade(output, "400 Bad Request", "The stream request is invalid.")
            // The same transfer again, after its connection broke: it goes on where it stopped.
            val resume = ask.optString("resume").takeIf { Regex("^[\\w-]{8,64}$").matches(it) }
            val key = resume?.let { JSONArray(listOf(device.fingerprint, project, path, size, ask.optString("hash"), it)).toString() }
            var entry = incoming.get(key)
            // Its old connection may look alive here still: closed, and its thread lets go of the entry.
            val waitEnd = System.currentTimeMillis() + 10_000
            while (entry?.socket != null && System.currentTimeMillis() < waitEnd) { runCatching { entry?.socket?.close() }; Thread.sleep(20); entry = incoming.get(key) }
            if (ask.optBoolean("cancel")) {
                entry?.drop(); incoming.remove(key)
                output.write(switching); output.flush()
                return
            }
            if (entry == null) {
                FileLimit.check(path, size, state.switches.maxFileBytes)
                val (file, partial) = workspace.uploadTarget(project, path)
                FileLimit.checkRoom(file.parentFile ?: file, path, size)
                entry = Incoming(file, partial, size)
                incoming.put(key, entry)
            }
            entry.socket = socket
            val reply = try {
                output.write((String(switching).removeSuffix("\r\n") + "x-wlink-offset: ${entry.received}\r\n\r\n").toByteArray()); output.flush()
                if (entry.done) JSONObject().put("ok", true)
                else {
                    val whole = try { entry.take(input) } catch (e: IOException) {
                        // The storage is full, or broken: nothing half-written stays.
                        entry.drop(); incoming.remove(key)
                        output.write("${JSONObject().put("ok", false).put("error", "Could not store \"$path\": ${e.message}")}\n".toByteArray()); output.flush()
                        return
                    }
                    if (!whole) {
                        if (key == null) entry.drop()
                        return
                    }
                    val hash = entry.finish()
                    if (hash != ask.optString("hash", "")) {
                        entry.drop(); incoming.remove(key)
                        JSONObject().put("ok", false).put("error", "Upload of \"$path\" arrived damaged (size or hash differs). Send it again.")
                    } else {
                        workspace.commit(entry.partialFile(), entry.file, hash)
                        entry.done = true
                        if (ask.optBoolean("upload")) workspace.forgetSynced(project, path)
                        state.audit("file-put", who, "$project/$path (streamed, $size bytes)")
                        JSONObject().put("ok", true)
                    }
                }
            } finally { entry.idleSince = System.currentTimeMillis(); entry.socket = null }
            output.write("$reply\n".toByteArray()); output.flush()
        } catch (e: WorkspaceException) {
            Http.refuseUpgrade(output, "400 Bad Request", e.message ?: "")
        } catch (_: IOException) {
        } finally {
            tunnels.remove(socket)
            runCatching { socket.close() }
        }
    }

    /** Files that come over several connections, by their transfer. */
    private val shared = HashMap<String, Pieces.Receiver>()
    /** When a file last began to go out over several connections: recorded once, not for each of them. */
    private val lastShared = HashMap<String, Long>()

    /** One of the connections that carry one file together (Pieces). */
    private fun pieces(ask: JSONObject, device: app.wlink.link.PairedDevice, who: String, project: String, path: String, switching: ByteArray, socket: SSLSocket, input: InputStream, output: OutputStream) {
        // A connection can rest while another one is faster.
        socket.soTimeout = 15 * 60_000
        if (ask.optString("direction") == "get") {
            val file = workspace.downloadTarget(project, path)
            val size = file.length()
            FileLimit.check(path, size, state.switches.maxFileBytes)
            val now = System.currentTimeMillis()
            val first = synchronized(lastShared) {
                lastShared.values.removeIf { now - it > 60_000 }
                lastShared.put("${device.fingerprint} $project $path $size ${file.lastModified()}", now) == null
            }
            if (first) state.audit("file-get", who, "$project/$path (streamed over several connections, $size bytes)")
            output.write(switching)
            output.write("${JSONObject().put("size", size).put("modified", file.lastModified())}\n".toByteArray()); output.flush()
            Pieces.send(file, size, input, output)
            return
        }
        val size = ask.optLong("size", 0)
        val hash = ask.optString("hash")
        val resume = ask.optString("resume")
        if (size <= 0 || hash.length != 64 || !Regex("^[\\w-]{8,64}$").matches(resume)) return Http.refuseUpgrade(output, "400 Bad Request", "The stream request is invalid.")
        val key = JSONArray(listOf(device.fingerprint, project, path, size, hash, resume)).toString()
        if (ask.optBoolean("cancel")) {
            synchronized(shared) { shared.remove(key) }?.drop()
            output.write(switching); output.flush()
            return
        }
        val entry = synchronized(shared) {
            val now = System.currentTimeMillis()
            shared.entries.removeIf { (_, e) -> (e.sockets.isEmpty() && now - e.idleSince > 10 * 60_000).also { if (it) e.drop() } }
            val known = shared[key] ?: run {
                FileLimit.check(path, size, state.switches.maxFileBytes)
                val (file, partial) = workspace.uploadTarget(project, path)
                FileLimit.checkRoom(file.parentFile ?: file, path, size)
                Pieces.Receiver(file, partial, size).also { shared[key] = it }
            }
            known.sockets += socket
            known
        }
        try {
            fun say(got: Int?) {
                val said = JSONObject().put("next", entry.next).put("window", Pieces.WINDOW)
                if (got != null) said.put("got", got)
                entry.answer?.let { said.put("ok", it.isEmpty()); if (it.isNotEmpty()) said.put("error", it) }
                output.write("$said\n".toByteArray()); output.flush()
            }
            output.write(switching); say(null)
            entry.take(input, ::say) { arrived ->
                if (arrived != hash) throw WorkspaceException("Upload of \"$path\" arrived damaged (size or hash differs). Send it again.")
                workspace.commit(entry.partial, entry.file, arrived)
                if (ask.optBoolean("upload")) workspace.forgetSynced(project, path)
                state.audit("file-put", who, "$project/$path (streamed over several connections, $size bytes)")
            }
            // The client hangs up once it has read the answer.
            socket.soTimeout = 10_000
            val rest = ByteArray(64 * 1024)
            runCatching { while (input.read(rest) >= 0) Unit }
        } finally {
            synchronized(shared) {
                entry.sockets -= socket; entry.idleSince = System.currentTimeMillis()
                if (entry.answer?.isNotEmpty() == true) shared.remove(key)
            }
        }
    }

    private fun pump(from: InputStream, to: OutputStream, a: Socket, b: Socket) {
        val buffer = ByteArray(64 * 1024)
        try {
            while (true) {
                val n = from.read(buffer)
                if (n < 0) break
                to.write(buffer, 0, n)
                to.flush()
            }
        } catch (_: IOException) {
        } finally {
            runCatching { a.close() }; runCatching { b.close() }
        }
    }

    // ---------------------------------------------------------------- helpers

    /** Loopback and private network addresses only, as the Windows node (isPrivateAddress). */
    private fun allowedSender(address: InetAddress): Boolean {
        if (address.isLoopbackAddress) return true
        val v4 = (address as? Inet4Address)?.address ?: (address.address.takeIf { it.size == 16 && it.take(10).all { b -> b == 0.toByte() } && it[10] == (-1).toByte() && it[11] == (-1).toByte() }?.copyOfRange(12, 16))
            ?: return false
        val a = v4[0].toInt() and 0xFF
        val b = v4[1].toInt() and 0xFF
        return a == 10 || a == 127 || (a == 172 && b in 16..31) || (a == 192 && b == 168)
    }

    /** Remembers request nonces for twice the clock window (protocol.ts ReplayGuard). */
    private class ReplayGuard {
        private val seen = LinkedHashMap<String, Long>()
        @Synchronized fun accept(nonce: String, now: Long = System.currentTimeMillis()): Boolean {
            seen.entries.removeIf { now - it.value > Envelope.MAX_SKEW_MS * 2 }
            if (seen.containsKey(nonce)) return false
            seen[nonce] = now
            return true
        }
    }

    companion object {
        const val DEFAULT_PORT = 47900
        /** Sealed command bodies held in memory: enough for file chunks and edits (the Windows node allows 1 GB). */
        const val MAX_COMMAND_BYTES = 64 * 1024 * 1024
        const val MAX_PAIRING_BYTES = 4 * 1024
    }
}

/** 127.0.0.1 itself: Android's InetAddress.getLoopbackAddress() is ::1, which apps listening on 127.0.0.1 never see. */
internal val LOOPBACK4: InetAddress = InetAddress.getByAddress("localhost", byteArrayOf(127, 0, 0, 1))

/** A refusal the client shows as is. */
class CommandRefused(message: String) : Exception(message)
