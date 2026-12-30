package app.wlink.companion

import app.wlink.link.*

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.IBinder
import org.json.JSONObject
import java.util.concurrent.ConcurrentHashMap

/**
 * Watches the jobs the phone started (or was asked to watch) until they end, then notifies. It runs only while such
 * a job runs, as a foreground service with its own quiet notification, checks every 5 seconds, and stops itself when
 * nothing is left (or after 6 hours). No background work otherwise.
 */
class JobWatchService : Service() {
    private class Watched(val fingerprint: String, val id: String, val label: String)

    companion object {
        private const val CHANNEL_RUNNING = "watching"
        private const val CHANNEL_DONE = "ended"
        private const val ONGOING_ID = 1
        private val watched = ConcurrentHashMap<String, Watched>()

        fun watch(context: Context, node: Node, id: String, label: String) {
            watched["${node.fingerprint}/$id"] = Watched(node.fingerprint, id, label)
            context.startForegroundService(Intent(context, JobWatchService::class.java))
        }

        fun channels(context: Context) {
            val manager = context.getSystemService(NotificationManager::class.java)
            manager.createNotificationChannel(NotificationChannel(CHANNEL_RUNNING, "Watching jobs", NotificationManager.IMPORTANCE_LOW))
            manager.createNotificationChannel(NotificationChannel(CHANNEL_DONE, "Job ended", NotificationManager.IMPORTANCE_DEFAULT))
        }
    }

    @Volatile private var thread: Thread? = null
    private val started = System.currentTimeMillis()

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        channels(this)
        startForeground(ONGOING_ID, ongoing(), ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
        if (thread?.isAlive != true) thread = Thread(::loop, "wlink-job-watch").apply { isDaemon = true; start() }
        return START_NOT_STICKY
    }

    private fun ongoing(): Notification = Notification.Builder(this, CHANNEL_RUNNING)
        .setSmallIcon(android.R.drawable.stat_notify_sync)
        .setContentTitle("W-Link")
        .setContentText("Watching ${watched.size} job${if (watched.size == 1) "" else "s"} on your nodes")
        .setOngoing(true)
        .build()

    private fun loop() {
        val client = App.client(this)
        val manager = getSystemService(NotificationManager::class.java)
        while (watched.isNotEmpty() && System.currentTimeMillis() - started < 6 * 3_600_000L) {
            for ((fingerprint, group) in watched.values.groupBy { it.fingerprint }) {
                val node = Store.node(this, fingerprint)
                if (node == null) {
                    group.forEach { watched.remove("${it.fingerprint}/${it.id}") }
                    continue
                }
                val jobs = try {
                    (client.call(node, JSONObject().put("cmd", "jobs"), 10_000) as JSONObject).optJSONArray("jobs")
                } catch (e: Exception) {
                    // The node is out of reach for now (asleep, the phone away): keep watching.
                    null
                } ?: continue
                val byId = (0 until jobs.length()).map { jobs.getJSONObject(it) }.associateBy { it.optString("id") }
                for (item in group) {
                    val job = byId[item.id]
                    val state = job?.optString("state")
                    if (job != null && (state == "running" || state == "queued")) continue
                    watched.remove("${item.fingerprint}/${item.id}")
                    if (job != null) notifyEnded(manager, node, job, item)
                }
            }
            manager.notify(ONGOING_ID, ongoing())
            Thread.sleep(5000)
        }
        watched.clear()
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    private fun notifyEnded(manager: NotificationManager, node: Node, job: JSONObject, item: Watched) {
        val ok = job.optString("state") == "done" && job.optInt("exitCode", 0) == 0
        val open = PendingIntent.getActivity(
            this, item.id.hashCode(),
            Intent(this, JobActivity::class.java).putExtra("fp", node.fingerprint).putExtra("id", item.id).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val title = (item.label.ifEmpty { job.optString("label").ifEmpty { job.optString("command") } }).take(60)
        manager.notify(
            item.id.hashCode(),
            Notification.Builder(this, CHANNEL_DONE)
                .setSmallIcon(android.R.drawable.stat_sys_download_done)
                .setContentTitle(if (ok) "Done on ${node.name}" else "${Fleet.stateLabel(job).replaceFirstChar { it.uppercase() }} on ${node.name}")
                .setContentText(title)
                .setContentIntent(open)
                .setAutoCancel(true)
                .build(),
        )
    }
}
