package app.wlink.companion

import app.wlink.link.*

import android.content.Intent
import android.os.Bundle
import android.widget.ArrayAdapter
import android.widget.CheckBox
import android.widget.Spinner
import org.json.JSONObject

/** Starts a command in one of the node's projects; optionally saves it on the phone for one-tap reruns. */
class RunActivity : Screen() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val node = Store.node(this, intent.getStringExtra("fp") ?: "") ?: return finish()
        val projects = Spinner(this)
        val command = field("npm test", code = true).apply { minLines = 2 }
        val label = field("Label (optional)")
        val save = CheckBox(this).apply { text = "Save on this phone"; setTextColor(Colors.TEXT); isChecked = false }
        val status = muted("Loading the node's projects…")
        lateinit var run: android.widget.Button
        run = button("Run on ${node.name}", primary = true) {
            val project = projects.selectedItem as? String
            val text = command.text.toString().trim()
            if (project.isNullOrEmpty() || text.isEmpty()) {
                status.setTextColor(Colors.BAD)
                status.text = "Pick a project and type a command."
                return@button
            }
            confirm("Run on ${node.name}?", "$project: $text") {
                run.isEnabled = false
                background({
                    val request = JSONObject().put("cmd", "job-run").put("project", project).put("command", text)
                    label.text.toString().trim().takeIf { it.isNotEmpty() }?.let { request.put("label", it.take(120)) }
                    App.client(this).call(node, request) as JSONObject
                }) { result ->
                    run.isEnabled = true
                    result.onSuccess { job ->
                        if (save.isChecked) Store.update(this, node.fingerprint) { it.copy(commands = it.commands + SavedCommand(label.text.toString().trim().take(60), project, text)) }
                        JobWatchService.watch(this, node, job.getString("id"), job.optString("label"))
                        startActivity(Intent(this, JobActivity::class.java).putExtra("fp", node.fingerprint).putExtra("id", job.getString("id")))
                        finish()
                    }.onFailure {
                        status.setTextColor(Colors.BAD)
                        status.text = message(it)
                    }
                }
            }
        }
        show(
            header("Run a command", node.name),
            card(
                null,
                label("Project"),
                projects,
                label(if (Fleet.last[node.fingerprint]?.telemetry?.has("android") == true) "Command (runs with sh in the project folder)" else "Command (runs with cmd.exe in the project folder)"),
                command,
                label("Label"),
                label,
                save,
                run,
                status,
            ),
            muted("Jobs from the phone run as on the node's other paired devices: as WLinkDev when the W-Link account is on, and the node may ask its owner first. You get a notification when it ends."),
        )
        background({ (App.client(this).call(node, JSONObject().put("cmd", "projects")) as JSONObject).optJSONArray("projects") }) { result ->
            result.onSuccess { list ->
                // Each project is {name, modified}; newest first, as the node's own list shows them.
                val names = (0 until (list?.length() ?: 0)).map { list!!.get(it) }
                    .map { if (it is JSONObject) it.optString("name") to it.optDouble("modified", 0.0) else it.toString() to 0.0 }
                    .filter { it.first.isNotEmpty() }
                    .sortedByDescending { it.second }
                    .map { it.first }
                projects.adapter = ArrayAdapter(this, android.R.layout.simple_spinner_dropdown_item, names)
                status.text = if (names.isEmpty()) "The node has no projects yet: make one from W-Link Client." else ""
            }.onFailure {
                status.setTextColor(Colors.BAD)
                status.text = message(it)
            }
        }
    }
}
