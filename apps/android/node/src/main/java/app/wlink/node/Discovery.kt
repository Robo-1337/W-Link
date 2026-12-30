package app.wlink.node

import android.content.Context
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import org.json.JSONArray
import org.json.JSONObject
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.Inet4Address
import java.net.InetSocketAddress
import java.net.NetworkInterface

/**
 * Lets W-Link Clients find this node (packages/core/src/discovery.ts):
 * - mDNS `_wlink._tcp` through Android's own NsdManager, with the same TXT entries (v, name, fp);
 * - the UDP broadcast fallback on 47901: a `WLINK-DISCOVER 1` probe gets `{wlink:1, name, port, fp, addresses}` back.
 */
class Discovery(private val context: Context, private val name: String, private val fingerprint: String, private val port: Int, private val log: (String) -> Unit) {
    private val nsd = context.getSystemService(NsdManager::class.java)
    private var registration: NsdManager.RegistrationListener? = null
    private var probe: DatagramSocket? = null

    fun start() {
        val info = NsdServiceInfo().apply {
            serviceName = "${label(name)}-${fingerprint.take(8)}"
            serviceType = "_wlink._tcp"
            port = this@Discovery.port
            setAttribute("v", "1")
            setAttribute("name", name)
            setAttribute("fp", fingerprint)
        }
        val listener = object : NsdManager.RegistrationListener {
            override fun onServiceRegistered(info: NsdServiceInfo) = log("Visible on the network as ${info.serviceName}")
            override fun onRegistrationFailed(info: NsdServiceInfo, error: Int) = log("mDNS registration failed ($error); the broadcast fallback still works")
            override fun onServiceUnregistered(info: NsdServiceInfo) = Unit
            override fun onUnregistrationFailed(info: NsdServiceInfo, error: Int) = Unit
        }
        runCatching { nsd.registerService(info, NsdManager.PROTOCOL_DNS_SD, listener); registration = listener }
            .onFailure { log("mDNS unavailable: ${it.message}") }

        val socket = runCatching { DatagramSocket(null).apply { reuseAddress = true; broadcast = true; bind(InetSocketAddress(BROADCAST_PORT)) } }
            .onFailure { log("Discovery broadcast port $BROADCAST_PORT is busy: ${it.message}") }.getOrNull() ?: return
        probe = socket
        Thread({
            val buffer = ByteArray(512)
            while (!socket.isClosed) {
                val packet = DatagramPacket(buffer, buffer.size)
                try { socket.receive(packet) } catch (e: Exception) { break }
                if (String(packet.data, 0, packet.length, Charsets.UTF_8) != PROBE) continue
                val reply = JSONObject().put("wlink", 1).put("name", name).put("port", port).put("fp", fingerprint)
                    .put("addresses", JSONArray(lanAddresses())).toString().toByteArray()
                runCatching { socket.send(DatagramPacket(reply, reply.size, packet.socketAddress)) }
            }
        }, "wlink-discovery").apply { isDaemon = true }.start()
    }

    fun stop() {
        registration?.let { runCatching { nsd.unregisterService(it) } }
        registration = null
        runCatching { probe?.close() }
        probe = null
    }

    companion object {
        const val BROADCAST_PORT = 47901
        private const val PROBE = "WLINK-DISCOVER 1"

        private fun label(text: String) = text.replace(Regex("[^\\w-]+"), "-").trim('-').take(40).ifEmpty { "node" }

        /** This device's private IPv4 addresses (Wi-Fi, Ethernet, USB tethering), not VPN tunnels or Wi-Fi Direct. */
        fun lanAddresses(): List<String> = runCatching {
            NetworkInterface.getNetworkInterfaces().toList()
                .filter { it.isUp && !it.isLoopback && !it.isPointToPoint && !Regex("^(tun|ppp|ipsec|dummy|rmnet|ccmni|p2p)").containsMatchIn(it.name) }
                .flatMap { it.inetAddresses.toList() }.filterIsInstance<Inet4Address>().filter { it.isSiteLocalAddress }.mapNotNull { it.hostAddress }
        }.getOrDefault(emptyList())
    }
}
