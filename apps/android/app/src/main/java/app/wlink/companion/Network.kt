package app.wlink.companion

import app.wlink.link.*

import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress

/**
 * The phone's way home. W-Link does not contain a VPN: the WireGuard app runs the tunnel in the background, and W-Link
 * only sees whether a VPN is up, and can ask WireGuard to bring the home tunnel up (WireGuard's "Allow remote control
 * apps" setting, and its CONTROL_TUNNELS permission).
 */
object Network {
    const val WIREGUARD = "com.wireguard.android"
    const val CONTROL_TUNNELS = "com.wireguard.android.permission.CONTROL_TUNNELS"

    enum class Path { WIFI, VPN, CELLULAR, NONE }

    fun path(context: Context): Path {
        val manager = context.getSystemService(ConnectivityManager::class.java)
        val caps = manager.getNetworkCapabilities(manager.activeNetwork) ?: return Path.NONE
        return when {
            caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN) -> Path.VPN
            caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) || caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> Path.WIFI
            caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> Path.CELLULAR
            else -> Path.NONE
        }
    }

    fun wireguardInstalled(context: Context): Boolean = try {
        context.packageManager.getPackageInfo(WIREGUARD, 0)
        true
    } catch (e: PackageManager.NameNotFoundException) {
        false
    }

    fun mayControlTunnels(context: Context): Boolean = context.checkSelfPermission(CONTROL_TUNNELS) == PackageManager.PERMISSION_GRANTED

    /** Asks WireGuard to bring a tunnel up. WireGuard ignores it unless "Allow remote control apps" is on. */
    fun tunnelUp(context: Context, tunnel: String) {
        context.sendBroadcast(
            Intent("$WIREGUARD.action.SET_TUNNEL_UP").setPackage(WIREGUARD).putExtra("tunnel", tunnel),
            CONTROL_TUNNELS,
        )
    }

    fun openWireGuard(context: Context) {
        context.packageManager.getLaunchIntentForPackage(WIREGUARD)?.let { context.startActivity(it.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
    }

    /** Wake-on-LAN from the phone itself: works on the home Wi-Fi, not through a VPN (broadcasts stay home). */
    fun wakeHere(macs: List<String>, nodeHost: String): Int {
        val targets = mutableSetOf("255.255.255.255")
        Regex("^(\\d+\\.\\d+\\.\\d+)\\.\\d+").find(nodeHost)?.let { targets += "${it.groupValues[1]}.255" }
        var sent = 0
        DatagramSocket().use { socket ->
            socket.broadcast = true
            for (mac in macs) {
                val packet = magicPacket(mac)
                for (target in targets) for (port in listOf(9, 7)) {
                    try {
                        socket.send(DatagramPacket(packet, packet.size, InetAddress.getByName(target), port))
                        sent++
                    } catch (_: Exception) {
                    }
                }
            }
        }
        return sent
    }

    fun magicPacket(mac: String): ByteArray {
        val bytes = mac.split(':', '-').map { it.toInt(16).toByte() }
        require(bytes.size == 6) { "not a MAC address" }
        return ByteArray(6) { 0xFF.toByte() } + (1..16).flatMap { bytes }.toByteArray()
    }

}
