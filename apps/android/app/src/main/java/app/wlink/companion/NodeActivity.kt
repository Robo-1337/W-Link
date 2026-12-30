package app.wlink.companion

import app.wlink.link.*

import android.app.AlertDialog
import android.content.Intent
import android.os.Bundle
import android.view.Gravity
import android.widget.LinearLayout
import org.json.JSONObject

/** One node: its state, its jobs, saved commands, and the node controls (WLinkDev, stop all, forget). */
class NodeActivity : Screen() {
    private lateinit var fingerprint: String
    private var loading = false
    private var note: String? = null
    private var noteIsError = false
    private var busy: String? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        fingerprint = intent.getStringExtra("fp") ?: return finish()
        every(4000)
    }

    private fun node(): Node? = Store.node(this, fingerprint)

    override fun refresh() {
        val node = node() ?: return finish()
        render(node, Fleet.last[fingerprint])
        if (loading) return
        loading = true
        background({ Fleet.status(this, node) }) {
            loading = false
            node()?.let { current -> render(current, it.getOrNull()) }
        }
    }

    private fun say(text: String, isError: Boolean = false) {
        note = text
        noteIsError = isError
        node()?.let { render(it, Fleet.last[fingerprint]) }
    }

    /** Runs a node action off the screen's thread, showing its outcome under the controls. */
    private fun act(working: String, work: () -> String) {
        busy = working
        say(working)
        background(work) { result ->
            busy = null
            result.fold({ say(it) }, { say(message(it), true) })
            refresh()
        }
    }

    private fun call(node: Node, request: JSONObject): JSONObject? = App.client(this).call(node, request) as? JSONObject

    private fun render(node: Node, status: NodeStatus?) {
        val views = mutableListOf<android.view.View?>(header(node.name, "${node.host} · ${node.id}"))
        views += statusCard(node, status)
        note?.let { views += (if (noteIsError) error(it) else muted(it)).apply { setPadding(0, 0, 0, dp(10)) } }
        if (status?.online == true) {
            views += jobsCard(node, status)
            views += commandsCard(node)
            // The W-Link account and the WLinkDev session exist on Windows nodes only.
            if (status.telemetry?.has("android") != true) views += controlsCard(node, status)
        }
        views += card(
            null,
            button("Forget this node", danger = true) {
                AlertDialog.Builder(this).setTitle("Forget ${node.name}?")
                    .setMessage("The phone and the node both drop the pairing. To use it again, pair with a new code.")
                    .setPositiveButton("Forget") { _, _ ->
                        background({
                            runCatching { call(node, JSONObject().put("cmd", "forget-me")) }
                            // Here, not below: it counts also when this page was left before the node answered.
                            Store.remove(applicationContext, node.fingerprint)
                            Fleet.last.remove(node.fingerprint)
                        }) {
                            finish()
                        }
                    }.setNegativeButton("Cancel", null).show()
            },
        )
        show(*views.toTypedArray())
    }

    private fun statusCard(node: Node, status: NodeStatus?): LinearLayout {
        val t = status?.telemetry
        val info = status?.nodeInfo
        val card = card("Status")
        when {
            status == null -> card.addView(muted("Checking…"))
            t == null -> {
                card.addView(row("State", "offline", Colors.BAD))
                card.addView(error(status.error ?: "It does not answer."))
                if (node.macs.isNotEmpty()) card.addView(button("Wake ${node.name}") { act("Sending the wake-up…") { Fleet.wake(this, node) } })
                else card.addView(muted("The phone learns the node's network address while it is on, to wake it later."))
            }
            else -> {
                card.addView(row("State", when (status.session) { "in" -> "online · WLinkDev session"; "returning" -> "online · returns at next restart"; else -> "online" }, Colors.GOOD))
                t.optJSONObject("cpu")?.let { card.addView(row("CPU", "${it.optInt("percent")}% · ${it.optInt("cores")} threads")) }
                t.optJSONObject("memory")?.let { card.addView(row("Memory", "${NodeStatus.gb(it.optDouble("usedMB"))} of ${NodeStatus.gb(it.optDouble("totalMB"))} GB")) }
                val gpus = t.optJSONArray("gpus")
                for (i in 0 until (gpus?.length() ?: 0)) gpus!!.getJSONObject(i).let {
                    card.addView(row(it.optString("name").removePrefix("NVIDIA ").take(28), "${it.optInt("utilizationPercent")}% · ${it.optInt("temperatureC")}°C · ${NodeStatus.gb(it.optDouble("memoryUsedMB"))}/${NodeStatus.gb(it.optDouble("memoryTotalMB"))} GB"))
                }
                card.addView(row("Up", "%.1f h".format(t.optDouble("uptimeHours"))))
                info?.let {
                    if (!it.optBoolean("boost")) card.addView(muted("CPU/GPU Boost is off on the node: no jobs from here until its owner turns it on (Manual > Jobs)."))
                    it.optJSONObject("account")?.let { account -> card.addView(row("W-Link account", if (account.optBoolean("on")) "on" else "off")) }
                    card.addView(row("Version", "${it.optString("version")} · ${it.optString("build").takeLast(8)}", Colors.MUTED))
                }
            }
        }
        return card
    }

    private fun jobsCard(node: Node, status: NodeStatus): LinearLayout {
        val card = card("Jobs")
        val jobs = status.jobs.sortedByDescending { it.optLong("queuedAt") }.take(12)
        if (jobs.isEmpty()) card.addView(muted("No jobs on the node yet."))
        for (job in jobs) {
            val line = LinearLayout(this).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
                setPadding(0, dp(8), 0, dp(8))
                val words = LinearLayout(this@NodeActivity).apply {
                    orientation = LinearLayout.VERTICAL
                    addView(text(job.optString("label").ifEmpty { job.optString("command") }.take(80), 14f).apply { maxLines = 2 })
                    val who = job.optString("requestedBy") + if (job.optString("via") == "claude") " via AI" else ""
                    addView(muted(listOf(job.optString("project"), who, Fleet.ago(job.optLong("startedAt", job.optLong("queuedAt")))).filter { it.isNotBlank() }.joinToString(" · ")))
                }
                addView(words, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
                addView(pill(Fleet.stateLabel(job), Fleet.stateColor(job.optString("state"))))
                isClickable = true
                setOnClickListener { openJob(node, job) }
            }
            card.addView(line)
        }
        card.addView(button("Run a command…", primary = true) { startActivity(Intent(this, RunActivity::class.java).putExtra("fp", node.fingerprint)) })
        card.addView(button("Send files…") { startActivity(Intent(SendActivity.PICK, null, this, SendActivity::class.java).putExtra("fp", node.fingerprint)) })
        if (status.running.isNotEmpty()) {
            card.addView(button("Stop all jobs (${status.running.size})", danger = true) {
                confirm("Stop all jobs on ${node.name}?", "Every running and queued job there is cancelled.") {
                    act("Stopping all jobs…") { "Stopped ${Fleet.stopAll(this, node)} job(s)." }
                }
            })
        }
        return card
    }

    private fun openJob(node: Node, job: JSONObject) {
        startActivity(Intent(this, JobActivity::class.java).putExtra("fp", node.fingerprint).putExtra("id", job.getString("id")))
    }

    private fun commandsCard(node: Node): LinearLayout? {
        if (node.commands.isEmpty()) return null
        val card = card("Saved commands", muted("Tap to run; hold to remove."))
        for (saved in node.commands) {
            card.addView(button("▶  ${saved.label.ifEmpty { saved.command.take(40) }}") {
                confirm("Run on ${node.name}?", "${saved.project}: ${saved.command}") {
                    act("Starting ${saved.label.ifEmpty { "the command" }}…") {
                        val job = call(node, JSONObject().put("cmd", "job-run").put("project", saved.project).put("command", saved.command).put("label", saved.label.ifEmpty { saved.command.take(120) }))!!
                        JobWatchService.watch(this, node, job.getString("id"), job.optString("label"))
                        main.post { openJob(node, job) }
                        "Started on ${node.name}."
                    }
                }
            }.apply {
                setOnLongClickListener {
                    AlertDialog.Builder(this@NodeActivity).setTitle("Remove this saved command?").setMessage(saved.command)
                        .setPositiveButton("Remove") { _, _ ->
                            Store.update(this@NodeActivity, node.fingerprint) { it.copy(commands = it.commands - saved) }
                            refresh()
                        }.setNegativeButton("Cancel", null).show()
                    true
                }
            })
        }
        return card
    }

    private fun controlsCard(node: Node, status: NodeStatus): LinearLayout {
        val card = card("Node controls")
        val account = status.nodeInfo?.optJSONObject("account")?.optBoolean("on") == true
        when (status.session) {
            "in" -> {
                card.addView(muted("The PC is signed in to WLinkDev, and the node runs there."))
                card.addView(button("Return the PC to its owner…") {
                    confirm("Return ${node.name} to its owner?", "It stops signing in to WLinkDev. The node keeps answering until the PC restarts; then it shows its owner's sign-in screen.") {
                        act("Returning the PC…") { call(node, JSONObject().put("cmd", "session-return").put("signOut", false))!!.optString("message") }
                    }
                })
            }
            "returning" -> {
                card.addView(muted("The PC goes back to its owner at its next restart."))
                card.addView(button("Keep the PC in WLinkDev") {
                    confirm("Keep ${node.name} in WLinkDev?", "It signs in to WLinkDev again at every start.") {
                        act("Keeping the PC in WLinkDev…") { call(node, JSONObject().put("cmd", "session-rearm"))!!.optString("message") }
                    }
                })
            }
            else -> {
                if (account) {
                    card.addView(muted("Switching signs the PC's owner out (their open apps close), and the PC signs in to WLinkDev; the node comes back from there in a minute or two."))
                    card.addView(button("Switch the PC to WLinkDev…") {
                        confirm("Switch ${node.name} to WLinkDev?", "Its owner is signed out now; open apps there close.") {
                            act("Switching…") { call(node, JSONObject().put("cmd", "session-switch"))!!.optString("message") }
                        }
                    })
                } else {
                    card.addView(muted("The W-Link account is off on this node: jobs run as its owner. Turn it on from W-Link Client or the node."))
                }
            }
        }
        busy?.let { card.addView(muted(it)) }
        return card
    }
}
