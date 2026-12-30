package app.wlink.companion

import app.wlink.link.*

import android.os.Bundle
import android.view.Gravity
import android.widget.LinearLayout
import android.widget.TextView
import org.json.JSONObject

/** One job: its output as it comes, cancel, run again, and a notification when it ends. */
class JobActivity : Screen() {
    private lateinit var fingerprint: String
    private lateinit var id: String
    private var job: JSONObject? = null
    private val output = StringBuilder()
    private var offset = 0L
    private var done = false
    private var loading = false
    private var note: String? = null
    private lateinit var log: TextView

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        fingerprint = intent.getStringExtra("fp") ?: return finish()
        id = intent.getStringExtra("id") ?: return finish()
        log = mono("")
        every(1500)
    }

    private fun node(): Node? = Store.node(this, fingerprint)

    override fun refresh() {
        val node = node() ?: return finish()
        render(node)
        if (loading || (done && job != null)) return
        loading = true
        background({
            val client = App.client(this)
            val list = (client.call(node, JSONObject().put("cmd", "jobs")) as JSONObject).optJSONArray("jobs")
            val found = (0 until (list?.length() ?: 0)).map { list!!.getJSONObject(it) }.firstOrNull { it.optString("id") == id }
            val logs = client.call(node, JSONObject().put("cmd", "job-logs").put("id", id).put("offset", offset)) as JSONObject
            found to logs
        }) { result ->
            loading = false
            result.onSuccess { (found, logs) ->
                job = found ?: job
                output.append(logs.optString("text"))
                // Keep the last 200 KB on the phone: enough to read, light to show.
                if (output.length > 200_000) output.delete(0, output.length - 200_000)
                offset = logs.optLong("offset", offset)
                done = logs.optBoolean("done")
            }.onFailure { note = message(it) }
            node()?.let { render(it) }
        }
    }

    private fun render(node: Node) {
        val job = job
        val title = job?.optString("label")?.ifEmpty { job.optString("command") } ?: "Job"
        val running = job != null && (job.optString("state") == "running" || job.optString("state") == "queued")
        val top = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            addView(muted(listOfNotNull(job?.optString("project"), node.name, job?.optString("runAs")?.let { "as $it" }).joinToString(" · ")), LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
            if (job != null) addView(pill(Fleet.stateLabel(job), Fleet.stateColor(job.optString("state"))))
        }
        log.text = output.ifEmpty { if (done) "(no output)" else "Waiting for output…" }
        (log.parent as? android.view.ViewGroup)?.removeView(log)
        val actions = card(
            null,
            if (running) button("Cancel the job", danger = true) {
                confirm("Cancel this job?", title.take(120)) {
                    background({ App.client(this).call(node, JSONObject().put("cmd", "job-cancel").put("id", id)) }) { r ->
                        note = r.fold({ "Cancelled." }, { message(it) })
                        done = false
                        refresh()
                    }
                }
            } else null,
            if (running) button("Notify me when it ends") {
                JobWatchService.watch(this, node, id, title)
                note = "You get a notification when it ends."
                render(node)
            } else null,
            if (job != null && !running) button("Run it again") { runAgain(node, job) } else null,
            if (job != null) button("Save as a command on this phone") {
                val saved = SavedCommand(job.optString("label").take(60), job.optString("project"), job.optString("command"))
                Store.update(this, node.fingerprint) { if (it.commands.any { c -> c.command == saved.command && c.project == saved.project }) it else it.copy(commands = it.commands + saved) }
                note = "Saved: it is on ${node.name}'s page."
                render(node)
            } else null,
        )
        show(
            header(title.take(60)),
            top,
            note?.let { muted(it).apply { setPadding(0, dp(6), 0, 0) } },
            card("Output", log),
            actions,
        )
    }

    private fun runAgain(node: Node, job: JSONObject) {
        confirm("Run it again on ${node.name}?", "${job.optString("project")}: ${job.optString("command").take(200)}") {
            background({
                val request = JSONObject().put("cmd", "job-run").put("project", job.getString("project")).put("command", job.getString("command"))
                job.optString("cwd").takeIf { it.isNotEmpty() }?.let { request.put("cwd", it) }
                job.optString("label").takeIf { it.isNotEmpty() }?.let { request.put("label", it) }
                if (job.optBoolean("onDesktop")) request.put("onDesktop", true)
                App.client(this).call(node, request) as JSONObject
            }) { r ->
                r.onSuccess { started ->
                    JobWatchService.watch(this, node, started.getString("id"), started.optString("label"))
                    id = started.getString("id")
                    this.job = started
                    output.setLength(0)
                    offset = 0
                    done = false
                    note = "Started again."
                    refresh()
                }.onFailure { note = message(it); render(node) }
            }
        }
    }
}
