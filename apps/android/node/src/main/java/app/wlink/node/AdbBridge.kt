package app.wlink.node

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.provider.Settings
import org.json.JSONObject
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors

/**
 * The ADB bridge: finds this device's own adbd ports so a paired client can forward to them through W-Link's pinned
 * mutual TLS (`/v1/forward`), then run `adb connect 127.0.0.1:<local port>` on the PC.
 *
 * - Wireless debugging (Android 11+): adbd's TLS port, from `service.adb.tls.port` or the `_adb-tls-connect._tcp`
 *   mDNS service it advertises; the pairing port only from `_adb-tls-pairing._tcp`, while the pairing dialog is open.
 * - Classic `adb tcpip`: `service.adb.tcp.port`.
 * - With WRITE_SECURE_SETTINGS (granted once over USB: `adb shell pm grant app.wlink.node android.permission.WRITE_SECURE_SETTINGS`)
 *   the node can turn Wireless debugging on by itself, for example after a reboot.
 */
class AdbBridge(private val context: Context, private val log: (String) -> Unit) {
    private val nsd = context.getSystemService(NsdManager::class.java)
    private val listeners = mutableListOf<NsdManager.DiscoveryListener>()
    private val resolver = Executors.newSingleThreadExecutor { r -> Thread(r, "adb-nsd").apply { isDaemon = true } }
    /** "connect" / "pairing" → port, from mDNS, for this device only. */
    private val advertised = ConcurrentHashMap<String, Int>()

    val canToggle: Boolean
        get() = context.checkSelfPermission(Manifest.permission.WRITE_SECURE_SETTINGS) == PackageManager.PERMISSION_GRANTED

    val developerOptions: Boolean get() = Settings.Global.getInt(context.contentResolver, Settings.Global.DEVELOPMENT_SETTINGS_ENABLED, 0) == 1
    val usbDebugging: Boolean get() = Settings.Global.getInt(context.contentResolver, Settings.Global.ADB_ENABLED, 0) == 1
    val wirelessDebugging: Boolean get() = Settings.Global.getInt(context.contentResolver, ADB_WIFI_ENABLED, 0) == 1

    /** Turns Wireless debugging on or off; false without WRITE_SECURE_SETTINGS. */
    fun setWireless(on: Boolean): Boolean {
        if (!canToggle) return false
        return runCatching {
            if (on) Settings.Global.putInt(context.contentResolver, Settings.Global.ADB_ENABLED, 1)
            Settings.Global.putInt(context.contentResolver, ADB_WIFI_ENABLED, if (on) 1 else 0)
        }.onSuccess { log(if (on) "Asked Android to turn Wireless debugging on (it asks once per Wi-Fi network)" else "Wireless debugging turned off") }.isSuccess
    }

    /** adbd's Wireless debugging port, or null when it is off. */
    fun tlsPort(): Int? = prop("service.adb.tls.port")?.takeIf { it > 0 && listening(it) } ?: advertised["connect"]?.takeIf { listening(it) }

    /** The `adb tcpip` port, or null. */
    fun tcpPort(): Int? = prop("service.adb.tcp.port")?.takeIf { it > 0 && listening(it) }

    fun pairingPort(): Int? = advertised["pairing"]?.takeIf { listening(it) }

    /** The `android.adb` block of the node's status, which `wlink-adb` reads to know what to forward. */
    fun status(): JSONObject = JSONObject()
        .put("developerOptions", developerOptions)
        .put("usbDebugging", usbDebugging)
        .put("wirelessDebugging", wirelessDebugging)
        .put("connectPort", tlsPort() ?: JSONObject.NULL)
        .put("pairingPort", pairingPort() ?: JSONObject.NULL)
        .put("tcpPort", tcpPort() ?: JSONObject.NULL)
        .put("canToggle", canToggle)

    fun start() {
        for ((kind, type) in listOf("connect" to "_adb-tls-connect._tcp", "pairing" to "_adb-tls-pairing._tcp")) {
            val listener = object : NsdManager.DiscoveryListener {
                override fun onDiscoveryStarted(serviceType: String) = Unit
                override fun onDiscoveryStopped(serviceType: String) = Unit
                override fun onStartDiscoveryFailed(serviceType: String, errorCode: Int) = Unit
                override fun onStopDiscoveryFailed(serviceType: String, errorCode: Int) = Unit
                override fun onServiceFound(info: NsdServiceInfo) { resolver.execute { resolve(kind, info) } }
                override fun onServiceLost(info: NsdServiceInfo) { if (kind == "pairing") advertised.remove(kind) }
            }
            runCatching { nsd.discoverServices(type, NsdManager.PROTOCOL_DNS_SD, listener); listeners += listener }
        }
    }

    fun stop() {
        listeners.forEach { runCatching { nsd.stopServiceDiscovery(it) } }
        listeners.clear()
    }

    /** NsdManager resolves one service at a time: this runs on one thread and waits for each. */
    private fun resolve(kind: String, info: NsdServiceInfo) {
        val done = java.util.concurrent.CountDownLatch(1)
        @Suppress("DEPRECATION")
        runCatching {
            nsd.resolveService(info, object : NsdManager.ResolveListener {
                override fun onResolveFailed(info: NsdServiceInfo, errorCode: Int) { done.countDown() }
                override fun onServiceResolved(info: NsdServiceInfo) {
                    val host = info.host?.hostAddress
                    if (host != null && (host in Discovery.lanAddresses() || info.host.isLoopbackAddress)) {
                        if (advertised[kind] != info.port) log("ADB ${if (kind == "pairing") "pairing" else "Wireless debugging"} port ${info.port}")
                        advertised[kind] = info.port
                    }
                    done.countDown()
                }
            })
        }.onFailure { done.countDown() }
        done.await(5, java.util.concurrent.TimeUnit.SECONDS)
    }

    companion object {
        /** Settings.Global.ADB_WIFI_ENABLED, hidden in the SDK. */
        const val ADB_WIFI_ENABLED = "adb_wifi_enabled"

        /** Reads a system property with `getprop` (no hidden APIs). */
        fun prop(name: String): Int? = runCatching {
            val process = ProcessBuilder("getprop", name).redirectErrorStream(true).start()
            process.inputStream.bufferedReader().readText().trim().also { process.waitFor() }.toIntOrNull()
        }.getOrNull()

        fun listening(port: Int): Boolean = runCatching {
            Socket().use { it.connect(InetSocketAddress(LOOPBACK4, port), 300) }
            true
        }.getOrDefault(false)
    }
}
