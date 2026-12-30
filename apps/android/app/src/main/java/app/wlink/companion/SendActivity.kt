package app.wlink.companion

import app.wlink.link.*

import android.content.ContentResolver
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.provider.OpenableColumns
import android.view.View
import android.view.WindowManager
import android.widget.ArrayAdapter
import android.widget.Button
import android.widget.ProgressBar
import android.widget.Spinner
import org.json.JSONObject
import java.util.Locale

/**
 * Sends files from the phone to a node: from Android's Share button, or from "Send files…" on a node's page. They go to
 * the project Files there. The person always picks the node and presses Send; another app can only offer files.
 */
class SendActivity : Screen() {
    private class Item(val uri: Uri, val name: String, val size: Long)

    @Volatile private var canceled = false
    private var items = emptyList<Item>()
    private lateinit var send: Button
    private lateinit var cancel: Button
    private lateinit var status: android.widget.TextView
    private lateinit var bar: ProgressBar

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (intent.action == PICK) {
            startActivityForResult(Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("*/*").putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true), 1)
            return
        }
        @Suppress("DEPRECATION")
        val shared = if (intent.action == Intent.ACTION_SEND_MULTIPLE) intent.getParcelableArrayListExtra<Uri>(Intent.EXTRA_STREAM) ?: emptyList<Uri>()
        else listOfNotNull(intent.getParcelableExtra<Uri>(Intent.EXTRA_STREAM))
        open(shared)
    }

    @Deprecated("Deprecated in Java")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        val clip = data?.clipData
        val picked = if (clip != null) (0 until clip.itemCount).map { clip.getItemAt(it).uri } else listOfNotNull(data?.data)
        if (picked.isEmpty()) finish() else open(picked)
    }

    private fun open(uris: List<Uri>) {
        val nodes = Store.nodes(this)
        // Only what another app lends through Android's own way, never a path: a path could name this app's private files.
        val lent = uris.filter { it.scheme == ContentResolver.SCHEME_CONTENT }.take(500)
        if (lent.isEmpty() || nodes.isEmpty()) {
            show(header("Send to a PC"), card(null, text(if (nodes.isEmpty()) "Pair this phone with a W-Link node first: open W-Link and tap Add." else "There is no file in what was shared.")))
            return
        }
        val target = Spinner(this)
        target.adapter = ArrayAdapter(this, android.R.layout.simple_spinner_dropdown_item, nodes.map { it.name })
        nodes.indexOfFirst { it.fingerprint == intent.getStringExtra("fp") }.takeIf { it >= 0 }?.let { target.setSelection(it) }
        status = muted("Looking at the files…")
        bar = ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal).apply { max = 1000; visibility = View.GONE }
        cancel = button("Cancel") { canceled = true; cancel.isEnabled = false }.apply { visibility = View.GONE }
        send = button("Send", primary = true) { start(nodes[target.selectedItemPosition]) }.apply { isEnabled = false }
        show(header("Send to a PC"), card(null, label("To"), target, status, bar, send, cancel), muted("They go to the project Files on that PC. A file that is already there is never replaced: yours arrives under a new name."))
        background({ lent.map { describe(it) } }) { result ->
            result.onSuccess {
                items = it
                val total = it.sumOf { item -> item.size.coerceAtLeast(0) }
                status.text = it.take(4).joinToString("\n") { item -> item.name } + (if (it.size > 4) "\nand ${it.size - 4} more" else "") + if (total > 0) "\n${megabytes(total)}" else ""
                send.isEnabled = true
            }.onFailure { error -> fail(message(error)) }
        }
    }

    private fun describe(uri: Uri): Item {
        var name: String? = null
        var size = -1L
        contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { row ->
            if (row.moveToFirst()) {
                name = row.getString(0)
                if (!row.isNull(1)) size = row.getLong(1)
            }
        }
        return Item(uri, Sharing.cleanName(name ?: uri.lastPathSegment), size)
    }

    private fun start(node: Node) {
        canceled = false
        send.isEnabled = false
        cancel.isEnabled = true
        cancel.visibility = View.VISIBLE
        bar.visibility = View.VISIBLE
        bar.progress = 0
        status.setTextColor(Colors.MUTED)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        val total = items.sumOf { it.size.coerceAtLeast(0) }
        background({
            val client = App.client(this)
            fun call(request: JSONObject): Any? {
                var left = 60
                while (true) {
                    try {
                        return client.call(node, request, 60_000)
                    } catch (e: WLinkException) {
                        // The node asks for a pause: many pieces came quickly.
                        if (e.message?.startsWith("Too many requests") != true || left-- == 0 || canceled) throw e
                        Thread.sleep(1500)
                    }
                }
            }
            call(JSONObject().put("cmd", "project-create").put("project", Sharing.PROJECT))
            val there = (call(JSONObject().put("cmd", "list").put("project", Sharing.PROJECT)) as JSONObject).getJSONArray("entries")
            val taken = (0 until there.length()).mapTo(HashSet()) { there.getJSONObject(it).getString("name").lowercase() }
            var moved = 0L
            for ((i, item) in items.withIndex()) {
                val name = Sharing.freeName(item.name, taken).also { taken.add(it.lowercase()) }
                val input = try {
                    contentResolver.openInputStream(item.uri)
                } catch (_: SecurityException) {
                    throw WLinkException("Android does not let W-Link read ${item.name} any more. Share it again.")
                } ?: throw WLinkException("${item.name} cannot be read.")
                input.use {
                    Sharing.send(it, Sharing.PROJECT, name) { request, bytes ->
                        if (canceled || isDestroyed) throw WLinkException("Canceled.")
                        call(request)
                        moved += bytes
                        main.post {
                            if (total > 0) bar.progress = (moved * 1000 / total).toInt()
                            status.text = "Sending ${i + 1} of ${items.size}: $name\n${megabytes(moved)}${if (total > 0) " of ${megabytes(total)}" else ""}"
                        }
                    }
                }
            }
            moved
        }) { result ->
            window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            cancel.visibility = View.GONE
            bar.visibility = View.GONE
            result.onSuccess {
                status.setTextColor(Colors.GOOD)
                status.text = "Sent ${items.size} ${if (items.size == 1) "file" else "files"} (${megabytes(it)}) to ${node.name}."
                send.visibility = View.GONE
            }.onFailure { fail(message(it)) }
        }
    }

    private fun fail(text: String) {
        status.setTextColor(Colors.BAD)
        status.text = text
        send.isEnabled = items.isNotEmpty()
    }

    override fun onDestroy() {
        canceled = true
        super.onDestroy()
    }

    private fun megabytes(bytes: Long) = if (bytes < 1 shl 20) "${(bytes + 1023) / 1024} KB" else String.format(Locale.ENGLISH, "%.1f MB", bytes / 1048576.0)

    companion object {
        /** Opened from a node's page: the person picks the files here. */
        const val PICK = "app.wlink.companion.PICK"
    }
}
