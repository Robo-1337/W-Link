package app.wlink.companion

import app.wlink.link.*

import android.content.Intent
import android.os.Bundle
import android.view.Gravity
import android.widget.LinearLayout

/** The node list: each node's state at a glance, and the way home (Wi-Fi or the WireGuard tunnel). */
class MainActivity : Screen() {
    private var loading = false
    private var askedTunnel = false
    private var wakeNote: String? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) != android.content.pm.PackageManager.PERMISSION_GRANTED)
            requestPermissions(arrayOf(android.Manifest.permission.POST_NOTIFICATIONS), 1)
        every(5000)
    }

    override fun refresh() {
        render()
        if (loading) return
        val nodes = Store.nodes(this)
        if (nodes.isEmpty()) return
        loading = true
        background({ nodes.map { node -> App.work.submit<NodeStatus> { Fleet.status(this, node) } }.map { it.get() } }) { result ->
            loading = false
            val statuses = result.getOrNull().orEmpty()
            // Nothing answers and the phone is away: ask WireGuard for the home tunnel, once per visit.
            val settings = Store.settings(this)
            if (statuses.isNotEmpty() && statuses.none { it.online } && settings.autoTunnel && settings.wireguardTunnel.isNotEmpty() &&
                Network.path(this) != Network.Path.VPN && Network.mayControlTunnels(this) && !askedTunnel) {
                askedTunnel = true
                Network.tunnelUp(this, settings.wireguardTunnel)
                wakeNote = "No node answered: asked WireGuard to turn on \"${settings.wireguardTunnel}\"."
            }
            render()
        }
    }

    private fun render() {
        val identity = Identity.get(this)
        val nodes = Store.nodes(this)
        val views = mutableListOf<android.view.View?>(
            header("W-Link", "${identity.name} · ${identity.shortFingerprint}", back = false, actions = listOf(
                "Add" to { startActivity(Intent(this, PairActivity::class.java)) },
                "Settings" to { startActivity(Intent(this, SettingsActivity::class.java)) },
            )),
            networkCard(),
        )
        wakeNote?.let { views += muted(it).apply { setPadding(0, 0, 0, dp(10)) } }
        if (nodes.isEmpty()) {
            views += card(
                "No nodes yet",
                muted("Pair this phone with a W-Link node: on the node press Pair a device, or in W-Link Client press Pair a phone… on the node's card. Then tap Add here and type the node's address and code."),
                button("Add a node", primary = true) { startActivity(Intent(this, PairActivity::class.java)) },
            )
        }
        for (node in nodes) views += nodeCard(node, Fleet.last[node.fingerprint])
        show(*views.toTypedArray())
    }

    private fun networkCard() = card(null).apply {
        val settings = Store.settings(this@MainActivity)
        val (label, color) = when (Network.path(this@MainActivity)) {
            Network.Path.WIFI -> "On Wi-Fi" to Colors.GOOD
            Network.Path.VPN -> "Through the VPN" to Colors.GOOD
            Network.Path.CELLULAR -> "Mobile data, no VPN" to Colors.WARN
            Network.Path.NONE -> "No network" to Colors.BAD
        }
        val line = LinearLayout(this@MainActivity).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            addView(text("Network", 14f, Colors.MUTED), LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
            addView(pill(label, color))
        }
        addView(line)
        val path = Network.path(this@MainActivity)
        if (path == Network.Path.CELLULAR || (path == Network.Path.WIFI && Fleet.last.values.isNotEmpty() && Fleet.last.values.none { it.online })) {
            if (!Network.wireguardInstalled(this@MainActivity)) {
                addView(muted("Away from home? Install WireGuard and import your home tunnel; W-Link works through it."))
            } else if (settings.wireguardTunnel.isNotEmpty() && Network.mayControlTunnels(this@MainActivity)) {
                addView(button("Turn on WireGuard (${settings.wireguardTunnel})") {
                    Network.tunnelUp(this@MainActivity, settings.wireguardTunnel)
                    wakeNote = "Asked WireGuard to turn on \"${settings.wireguardTunnel}\"."
                    main.postDelayed({ refresh() }, 2500)
                })
            } else {
                addView(button("Open WireGuard") { Network.openWireGuard(this@MainActivity) })
            }
        }
    }

    private fun nodeCard(node: Node, status: NodeStatus?) = card(null).apply {
        val top = LinearLayout(this@MainActivity).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            addView(text(node.name, 17f), LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
            addView(
                when {
                    status == null -> pill("checking…", Colors.MUTED)
                    status.online && status.session == "returning" -> pill("returning", Colors.WARN)
                    status.online && status.session == "in" -> pill("WLinkDev", Colors.ACCENT)
                    status.online -> pill("online", Colors.GOOD)
                    else -> pill("offline", Colors.BAD)
                },
            )
        }
        addView(top)
        addView(muted(status?.summary() ?: node.host).apply { setPadding(0, dp(4), 0, 0) })
        if (status != null && !status.online && node.macs.isNotEmpty()) {
            addView(button("Wake ${node.name}") {
                background({ Fleet.wake(this@MainActivity, node) }) { result ->
                    wakeNote = result.fold({ it }, { message(it) })
                    render()
                }
            })
        }
        isClickable = true
        setOnClickListener { startActivity(Intent(this@MainActivity, NodeActivity::class.java).putExtra("fp", node.fingerprint)) }
    }
}
