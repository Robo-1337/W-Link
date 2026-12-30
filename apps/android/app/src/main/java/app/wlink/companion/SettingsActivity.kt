package app.wlink.companion

import app.wlink.link.*

import android.os.Bundle
import android.widget.Switch

/** This phone's identity, the WireGuard hookup, and confirmation of node actions. */
class SettingsActivity : Screen() {
    override fun onResume() {
        super.onResume()
        render()
    }

    @Suppress("DEPRECATION")
    private fun toggle(label: String, on: Boolean, change: (Boolean) -> Unit) = Switch(this).apply {
        text = label
        textSize = 15f
        setTextColor(Colors.TEXT)
        isChecked = on
        setPadding(0, dp(10), 0, dp(6))
        setOnCheckedChangeListener { _, checked -> change(checked) }
    }

    private fun render() {
        val identity = Identity.get(this)
        val settings = Store.settings(this)
        val installed = Network.wireguardInstalled(this)
        val allowed = Network.mayControlTunnels(this)
        val tunnel = field("home", settings.wireguardTunnel)
        show(
            header("Settings"),
            card(
                "This phone",
                row("Name", identity.name),
                row("ID", identity.shortFingerprint),
                muted("Its key was made in the phone's Keystore and never leaves it. Paired nodes, and their keys, are stored encrypted on this phone only: never in backups."),
            ),
            card(
                "WireGuard",
                muted("W-Link has no VPN of its own. Away from home, the WireGuard app connects the phone to your home network in the background, and W-Link works through it."),
                row("WireGuard app", if (installed) "installed" else "not installed", if (installed) Colors.GOOD else Colors.WARN),
                if (installed) row("W-Link may turn it on", if (allowed) "yes" else "not yet", if (allowed) Colors.GOOD else Colors.WARN) else null,
                label("Home tunnel's name in WireGuard"),
                tunnel,
                button("Save the tunnel name") {
                    Store.setSettings(this, Store.settings(this).copy(wireguardTunnel = tunnel.text.toString().trim()))
                    toast("Saved.")
                },
                toggle("Turn the tunnel on when no node answers", settings.autoTunnel) {
                    Store.setSettings(this, Store.settings(this).copy(autoTunnel = it))
                },
                if (installed && !allowed) button("Let W-Link turn WireGuard on") { requestPermissions(arrayOf(Network.CONTROL_TUNNELS), 2) } else null,
                if (installed) button("Open WireGuard") { Network.openWireGuard(this) } else null,
                muted("For W-Link to turn the tunnel on: in WireGuard, Settings > Allow remote control apps. On each node, if the VPN gives the phone an address outside the home network (such as 10.6.0.2), add that range in W-Link Node > Settings > Network > VPN networks."),
            ),
            card(
                "Safety",
                toggle("Confirm jobs and node controls with fingerprint or screen lock", settings.confirm) {
                    Store.setSettings(this, Store.settings(this).copy(confirm = it))
                },
                muted("Running a command, stopping jobs, and switching or returning a PC ask first. Screens are hidden from screenshots and the recent-apps view."),
            ),
            card(
                "About",
                row("W-Link for Android", BuildConfig.VERSION_NAME),
                muted("Talks only to nodes it paired with, over TLS 1.3 with the node's key pinned, and seals every message with the pairing's link key."),
            ),
        )
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        render()
    }
}
