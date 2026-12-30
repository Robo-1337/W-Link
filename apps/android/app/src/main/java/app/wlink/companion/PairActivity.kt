package app.wlink.companion

import app.wlink.link.*

import android.content.Intent
import android.os.Bundle

/** Pairs the phone with a node: its address and the 6-digit code it shows (or W-Link Client shows). */
class PairActivity : Screen() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val address = field("192.168.1.222")
        val code = field("123 456", numeric = true)
        val status = muted("")
        lateinit var pair: android.widget.Button
        pair = button("Pair", primary = true) {
            pair.isEnabled = false
            status.setTextColor(Colors.MUTED)
            status.text = "Pairing…"
            background({ App.client(this).pair(address.text.toString(), code.text.toString()) }) { result ->
                pair.isEnabled = true
                result.onSuccess { node ->
                    Store.put(this, node)
                    toast("Paired with ${node.name}.")
                    startActivity(Intent(this, NodeActivity::class.java).putExtra("fp", node.fingerprint))
                    finish()
                }.onFailure {
                    status.setTextColor(Colors.BAD)
                    status.text = message(it)
                }
            }
        }
        val identity = Identity.get(this)
        show(
            header("Add a node"),
            card(
                "Pair with a node",
                muted("On the node, press Pair a device. Or, in W-Link Client on your PC, press Pair a phone… on the node's card: it shows the address and the code. The code works for 2 minutes."),
                label("Node address (port optional)"),
                address,
                label("Code"),
                code,
                pair,
                status,
            ),
            card(
                "This phone",
                row("Name", identity.name),
                row("ID", identity.shortFingerprint),
                muted("The node lists this phone under its paired devices with this name and ID."),
            ),
        )
    }
}
