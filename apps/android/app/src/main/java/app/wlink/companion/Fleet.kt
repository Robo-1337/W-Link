package app.wlink.companion

import app.wlink.link.*

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.ConcurrentHashMap
import kotlin.math.roundToInt

/** What the phone knows about one node right now. */
class NodeStatus(val node: Node, val telemetry: JSONObject?, val jobs: List<JSONObject>, val error: String?, val at: Long = System.currentTimeMillis()) {
    val online: Boolean get() = telemetry != null
    val nodeInfo: JSONObject? get() = telemetry?.optJSONObject("node")
    /** "in" (runs in WLinkDev), "returning" (back to its owner at the next restart), or null. */
    val session: String? get() = nodeInfo?.optString("session")?.takeIf { it.isNotEmpty() }
    val running: List<JSONObject> get() = jobs.filter { it.optString("state") == "running" || it.optString("state") == "queued" }

    /** One line for the node list: "CPU 12% · GPU 40% 61°C · RAM 9.1/32 GB · 2 jobs". */
    fun summary(): String {
        val t = telemetry ?: return error ?: "offline"
        val parts = mutableListOf<String>()
        t.optJSONObject("cpu")?.let { parts += "CPU ${it.optInt("percent")}%" }
        val gpus = t.optJSONArray("gpus") ?: JSONArray()
        for (i in 0 until gpus.length()) gpus.getJSONObject(i).let { parts += "GPU ${it.optInt("utilizationPercent")}% ${it.optInt("temperatureC")}°C" }
        t.optJSONObject("memory")?.let { parts += "RAM ${gb(it.optDouble("usedMB"))}/${gb(it.optDouble("totalMB"))} GB" }
        val active = running.size
        if (active > 0) parts += "$active job${if (active == 1) "" else "s"}"
        return parts.joinToString(" · ")
    }

    companion object {
        fun gb(mb: Double): String = if (mb >= 10240) (mb / 1024).roundToInt().toString() else "%.1f".format(mb / 1024)
    }
}

/** The phone's view of its nodes, and the actions that touch more than one call. */
object Fleet {
    val last = ConcurrentHashMap<String, NodeStatus>()

    /** Status and jobs of one node. Learns its network addresses (MACs) while it is on, to wake it later. */
    fun status(context: Context, node: Node): NodeStatus {
        val client = App.client(context)
        val result = try {
            val telemetry = client.call(node, JSONObject().put("cmd", "status"), 12_000) as JSONObject
            val jobs = try {
                val list = (client.call(node, JSONObject().put("cmd", "jobs"), 12_000) as JSONObject).optJSONArray("jobs") ?: JSONArray()
                (0 until list.length()).map { list.getJSONObject(it) }
            } catch (e: WLinkException) {
                // Boost off on the node: no jobs to show, but the node is there.
                emptyList()
            }
            val network = telemetry.optJSONArray("network") ?: JSONArray()
            val macs = (0 until network.length()).map { network.getJSONObject(it).optString("mac") }.filter { it.matches(Regex("^[0-9a-fA-F]{2}([:-][0-9a-fA-F]{2}){5}$")) && it != "00:00:00:00:00:00" }.distinct()
            if (macs.isNotEmpty() && macs != node.macs) Store.update(context, node.fingerprint) { it.copy(macs = macs) }
            NodeStatus(node, telemetry, jobs, null)
        } catch (e: Exception) {
            NodeStatus(node, null, emptyList(), (e as? WLinkException)?.message ?: e.message)
        }
        last[node.fingerprint] = result
        return result
    }

    /**
     * Wakes a sleeping node: from the phone itself when on the home Wi-Fi, and through every other node that answers
     * (a phone on the VPN cannot send the home network's broadcasts; a node can).
     */
    fun wake(context: Context, node: Node): String {
        val macs = Store.node(context, node.fingerprint)?.macs.orEmpty()
        if (macs.isEmpty()) throw WLinkException("${node.name}'s network address (MAC) is not known yet: the phone learns it while the node is on.")
        val ways = mutableListOf<String>()
        if (Network.path(context) == Network.Path.WIFI && Network.wakeHere(macs, node.host) > 0) ways += "this phone"
        for (other in Store.nodes(context).filter { it.fingerprint != node.fingerprint }) {
            try {
                App.client(context).call(other, JSONObject().put("cmd", "wake").put("macs", JSONArray(macs)), 8_000)
                ways += other.name
            } catch (_: Exception) {
            }
        }
        if (ways.isEmpty()) throw WLinkException("No way to reach ${node.name}'s network: the phone is not on the home Wi-Fi, and no other node answers.")
        return "Wake-up sent from ${ways.joinToString(", ")}. A sleeping PC takes up to a minute."
    }

    /** Cancels every running or queued job on a node. */
    fun stopAll(context: Context, node: Node): Int {
        val status = status(context, node)
        var stopped = 0
        for (job in status.running) {
            try {
                App.client(context).call(node, JSONObject().put("cmd", "job-cancel").put("id", job.getString("id")))
                stopped++
            } catch (_: Exception) {
            }
        }
        return stopped
    }

    fun ago(at: Long): String {
        if (at <= 0) return ""
        val seconds = ((System.currentTimeMillis() - at) / 1000).coerceAtLeast(0)
        return when {
            seconds < 60 -> "${seconds}s ago"
            seconds < 3600 -> "${seconds / 60} min ago"
            seconds < 86_400 -> "${seconds / 3600} h ago"
            else -> "${seconds / 86_400} d ago"
        }
    }

    fun stateColor(state: String): Int = when (state) {
        "running" -> Colors.GOOD
        "queued" -> Colors.WARN
        "failed", "timeout" -> Colors.BAD
        else -> Colors.MUTED
    }

    fun stateLabel(job: JSONObject): String = when (val state = job.optString("state")) {
        "timeout" -> "timed out"
        "done", "failed" -> if (job.has("exitCode") && !job.isNull("exitCode")) "$state · exit ${job.optInt("exitCode")}" else state
        else -> state
    }
}
