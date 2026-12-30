package app.wlink.node

import app.wlink.link.PairedDevice
import org.json.JSONArray
import org.json.JSONObject
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress
import java.net.NetworkInterface

/**
 * The sealed commands an Android node answers (N1): the link set of packages/core/src/commands.ts, plus `pair-open`.
 * Everything else gets the same kind of refusal a Windows node gives when a feature is not there.
 */
object Commands {
    /** What this build can do beyond the first release (packages/core/src/commands.ts nodeFeatures): the client checks it. */
    val FEATURES = listOf("screen", "job-env", "job-samples", "sync-keep", "procs", "system-files", "file-pieces")

    private val boost = setOf("toolchain", "projects", "project-create", "list", "read", "write", "edit", "search", "git", "manifest", "sync-plan",
        "file-put", "changed", "live-changes", "file-delete", "folder-create", "file-get", "job-run", "jobs", "job-logs", "job-cancel", "job-stats", "proc-list", "proc-kill", "sys-file-get")
    private val desktop = setOf("kvm-windows", "kvm-screenshot", "kvm-input", "kvm-pixel", "kvm-wait", "kvm-topmost", "ui-tree", "ui-act", "ui-wait", "ocr", "rdp-open", "rdp-close")

    /** Polling commands, kept out of the log and audit (boost.ts `quiet`). */
    val quiet = setOf("android-apps", "android-logcat", "jobs", "job-logs", "job-stats", "toolchain", "projects", "changed", "live-changes", "manifest", "sync-plan", "file-put", "file-get")

    fun dispatch(server: NodeServer, command: JSONObject, device: PairedDevice): Any {
        val state = server.nodeState
        val cmd = command.optString("cmd")
        val via = if (command.optString("via") == "claude") "claude" else "app"
        val who = NodeState.describe(device.name, device.fingerprint) + if (via == "claude") " via AI" else ""
        if (cmd in boost && !state.switches.files) throw CommandRefused("Files & jobs are off on this Android node. Turn them on in W-Link Node.")
        if (cmd in desktop && !state.switches.screen) throw CommandRefused("Desktop access is off on the node. Turn on Screen access in W-Link Node on the device.")
        if (via == "claude" && !state.switches.claudeAccess) throw CommandRefused("AI Access is off on the node. Turn it on in W-Link Node.")
        if (cmd != "status" && cmd != "ping" && cmd !in quiet && cmd !in desktop && cmd != "update-put") state.log("$cmd from ${device.name}${if (via == "claude") " (AI)" else ""}")
        if (cmd in boost) return try {
            Boost.handle(server, command, device, via, who)
        } catch (e: WorkspaceException) {
            throw CommandRefused(e.message ?: "")
        }
        if (cmd.startsWith("android-")) {
            if (cmd == "android-wireless") { if (!state.switches.forwarding) throw CommandRefused("Port forwarding (and the ADB bridge) is off on this Android node. Turn it on in W-Link Node.") }
            else if (!state.switches.files) throw CommandRefused("Files & jobs are off on this Android node. Turn them on in W-Link Node.")
            val result = try { Node.current!!.android.handle(command, Node.current!!) } catch (e: WorkspaceException) { throw CommandRefused(e.message ?: "") }
            if (cmd != "android-apps" && cmd != "android-logcat")
                state.audit(cmd, who, listOf("package", "path", "activity", "on").filter { command.has(it) }.joinToString(" ") { "$it=${command.get(it)}" })
            return result
        }
        if (cmd in desktop) {
            if (cmd == "rdp-open" || cmd == "rdp-close") throw CommandRefused("Windows Remote Desktop does not exist on Android. Use the screen tools (screenshots, taps, the UI tree).")
            if (cmd == "kvm-topmost") throw CommandRefused("Android has no always-on-top for other apps' windows: the app in front is what the screen shows.")
            val screen = ScreenService.instance
                ?: throw CommandRefused("Screen access needs the W-Link Node accessibility service: on the device, Settings > Accessibility > W-Link Node > On.")
            val result = when (cmd) {
                "kvm-windows" -> screen.listWindows()
                "kvm-screenshot" -> screen.screenshot(command.optString("hwnd").ifEmpty { null }, command.optInt("maxWidth", 1280).coerceIn(16, 4096),
                    command.optJSONObject("region")?.let { r -> android.graphics.Rect(r.getDouble("x").toInt(), r.getDouble("y").toInt(), (r.getDouble("x") + r.getDouble("width")).toInt(), (r.getDouble("y") + r.getDouble("height")).toInt()) },
                    command.optDouble("zoom", 1.0))
                "kvm-pixel" -> screen.pixels(command.optString("hwnd").ifEmpty { null }, command.optJSONArray("points") ?: throw CommandRefused("Give points."))
                "kvm-wait" -> screen.waitScreen(command)
                "kvm-input" -> screen.input(command)
                "ui-tree" -> screen.tree(command.getString("hwnd"), command.optInt("max", 600), if (command.has("depth")) command.getInt("depth") else null, command.optString("filter", "interactive"))
                "ui-act" -> screen.act(command)
                "ui-wait" -> screen.waitFor(command)
                else -> screen.text(command.optString("hwnd").ifEmpty { null }) // ocr
            }
            val detail = when (cmd) {
                "kvm-input" -> command.optString("action") + (if (command.optString("action") == "drag") " ${command.optDouble("x")},${command.optDouble("y")} to ${command.optDouble("x2")},${command.optDouble("y2")}" else "") + (if (command.has("key")) " key ${command.optString("key")}" else "") + (if (command.has("text")) " ${command.optString("text").length} chars" else "")
                "ui-act" -> "${command.optString("action")} ${command.optString("id").ifEmpty { command.optString("name") }}"
                else -> command.optString("hwnd").ifEmpty { "whole screen" }
            }
            if (!quietShot(cmd, via, device)) state.audit(cmd, who, detail)
            return result
        }
        return when (cmd) {
            "ping" -> JSONObject().put("pong", true).put("node", server.nodeName).put("at", System.currentTimeMillis()).put("features", JSONArray(FEATURES))
            "status" -> server.telemetryNow()
            "forget-me" -> {
                state.forget(device.fingerprint)
                state.audit("forget", who, "asked by the device")
                state.log("Forgot ${device.name} at its request")
                server.closeAfterReply(device.fingerprint)
                JSONObject().put("forgotten", true)
            }
            "wake" -> {
                val macs = command.optJSONArray("macs") ?: JSONArray()
                val list = (0 until macs.length()).map { macs.getString(it) }
                if (list.isEmpty() || list.size > 8 || list.any { !Regex("^[\\da-fA-F]{2}([:-][\\da-fA-F]{2}){5}$").matches(it) })
                    throw CommandRefused("Unknown or invalid command: wake needs 1 to 8 MAC addresses.")
                val sentTo = wakeOnLan(list)
                state.audit("wake", who, "${list.joinToString(", ")} → ${sentTo.joinToString(", ")}")
                JSONObject().put("sentTo", JSONArray(sentTo))
            }
            "pair-open" -> {
                if (via == "claude") throw CommandRefused("Pairing a new device is for people, not for AI apps.")
                val code = server.pairing.open()
                val expires = server.pairing.status()?.second ?: 0L
                state.audit("pair-open", who, "opened pairing for a new device, asked by the device")
                state.log("Pairing opened by ${device.name}")
                JSONObject().put("code", code).put("expiresAt", expires)
            }
            "update-put", "update-apply", "update-rollback" -> Node.current!!.updates.handle(command, device, who)
            "session-switch", "session-return", "session-rearm", "account-set" ->
                throw CommandRefused("The W-Link account and the WLinkDev session exist on Windows nodes only.")
            else -> throw CommandRefused("Unknown or invalid command: $cmd")
        }
    }

    /** An older W-Link Client's live view asks for a picture every second: one log line a minute is enough. */
    private val shots = java.util.concurrent.ConcurrentHashMap<String, Long>()
    private fun quietShot(cmd: String, via: String, device: PairedDevice): Boolean {
        if (cmd != "kvm-screenshot" || via != "app") return false
        val now = System.currentTimeMillis()
        if (now - (shots[device.fingerprint] ?: 0) < 60_000) return true
        shots[device.fingerprint] = now
        return false
    }

    /** Wake-on-LAN, as packages/core/src/wake.ts: the magic packet to every local broadcast address, ports 9 and 7. */
    private fun wakeOnLan(macs: List<String>): List<String> {
        val targets = linkedSetOf("255.255.255.255")
        runCatching {
            NetworkInterface.getNetworkInterfaces().toList().filter { it.isUp && !it.isLoopback }.forEach { nic ->
                nic.interfaceAddresses.mapNotNull { it.broadcast?.hostAddress }.forEach { targets += it }
            }
        }
        DatagramSocket().use { socket ->
            socket.broadcast = true
            for (mac in macs) {
                val bytes = mac.split(':', '-').map { it.toInt(16).toByte() }.toByteArray()
                val packet = ByteArray(6) { -1 } + (1..16).flatMap { bytes.toList() }.toByteArray()
                for (target in targets) for (port in listOf(9, 7))
                    runCatching { socket.send(DatagramPacket(packet, packet.size, InetAddress.getByName(target), port)) }
            }
        }
        return targets.toList()
    }
}
