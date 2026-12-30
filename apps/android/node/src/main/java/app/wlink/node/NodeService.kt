package app.wlink.node

import android.app.ActivityManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.wifi.WifiManager
import android.os.BatteryManager
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.os.SystemClock
import app.wlink.link.Identity
import app.wlink.link.NodePairing
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

/**
 * Runs the node while it is on: the TLS server, discovery, and the ADB bridge, as a foreground service with its
 * notification (Android shows that the device is serving). Keeps Wi-Fi awake so clients can reach it with the screen off.
 */
class NodeService : Service() {
    private var server: NodeServer? = null
    private var discovery: Discovery? = null
    private var wifiLock: WifiManager.WifiLock? = null
    private var multicastLock: WifiManager.MulticastLock? = null
    private var wakeLock: PowerManager.WakeLock? = null
    private val startedAt = System.currentTimeMillis()
    private val stateListener: () -> Unit = { notifyStatus() }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        val manager = getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(NotificationChannel(CHANNEL, "W-Link Node", NotificationManager.IMPORTANCE_LOW).apply {
            description = "Shown while this device is a W-Link node."
        })
        val notification = notification("Starting…")
        if (Build.VERSION.SDK_INT >= 34) startForeground(NOTIFICATION, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
        else startForeground(NOTIFICATION, notification)

        val node = Node.get(this)
        val identity = Identity.get(applicationContext)
        try {
            val s = NodeServer(identity, node.state, node.pairing, ::telemetry, node.workspace, node.jobs)
            s.start()
            server = s
        } catch (e: Exception) {
            node.state.log("Could not listen on port ${NodeServer.DEFAULT_PORT}: ${e.message}")
            stopSelf(); return
        }
        node.server = server
        discovery = Discovery(this, identity.name, identity.fingerprint, NodeServer.DEFAULT_PORT, node.state::log).also { it.start() }
        node.adb.start()
        if (node.state.switches.keepWireless && !node.adb.wirelessDebugging) node.adb.setWireless(true)

        val wifi = applicationContext.getSystemService(WifiManager::class.java)
        @Suppress("DEPRECATION")
        wifiLock = wifi.createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "wlink:node").apply { setReferenceCounted(false); acquire() }
        multicastLock = wifi.createMulticastLock("wlink:discovery").apply { setReferenceCounted(false); acquire() }
        // The CPU stays awake while the node is on, so a request is answered at once with the screen off.
        wakeLock = getSystemService(PowerManager::class.java).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "wlink:node").apply { setReferenceCounted(false); acquire() }
        node.state.onChange(stateListener)
        node.state.audit("start", "this device", "node started, build ${BuildConfig.BUILD_TIME}")
        wasOn(this).writeText("on")
        notifyStatus()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP_ALL -> Node.get(this).stopAll()
        }
        return START_STICKY
    }

    override fun onDestroy() {
        val node = Node.get(this)
        node.state.removeListener(stateListener)
        server?.stop()
        node.server = null
        node.pairing.close()
        discovery?.stop()
        node.adb.stop()
        runCatching { wifiLock?.release() }
        runCatching { multicastLock?.release() }
        runCatching { wakeLock?.release() }
        node.state.log("Node stopped")
        node.state.audit("stop", "this device", "node stopped")
        super.onDestroy()
    }

    private fun notifyStatus() {
        val node = Node.get(this)
        val pairing = node.pairing.status()
        val text = when {
            pairing != null -> "Pairing code ${pairing.first.chunked(3).joinToString(" ")}"
            else -> "${node.state.devices().size} paired · ${Discovery.lanAddresses().firstOrNull() ?: "no network"}:${NodeServer.DEFAULT_PORT}" +
                (if (node.state.switches.forwarding) " · ADB bridge on" else "")
        }
        getSystemService(NotificationManager::class.java).notify(NOTIFICATION, notification(text))
    }

    private fun notification(text: String): Notification {
        val open = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)
        val stopAll = PendingIntent.getService(this, 1, Intent(this, NodeService::class.java).setAction(ACTION_STOP_ALL), PendingIntent.FLAG_IMMUTABLE)
        return Notification.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle("W-Link Node is on")
            .setContentText(text)
            .setContentIntent(open)
            .setOngoing(true)
            .addAction(Notification.Action.Builder(null, "Stop all", stopAll).build())
            .build()
    }

    /** packages/core's Telemetry, filled in for Android, plus an `android` block (device, battery, ADB bridge). */
    private fun telemetry(): JSONObject {
        val node = Node.get(this)
        val memory = ActivityManager.MemoryInfo().also { getSystemService(ActivityManager::class.java).getMemoryInfo(it) }
        val battery = getSystemService(BatteryManager::class.java)
        val identity = Identity.get(applicationContext)
        val model = if (Build.VERSION.SDK_INT >= 31 && Build.SOC_MODEL != Build.UNKNOWN) "${Build.SOC_MANUFACTURER} ${Build.SOC_MODEL}" else Build.HARDWARE
        val storage = filesDir.let { JSONObject().put("freeMB", it.usableSpace / 1048576).put("totalMB", it.totalSpace / 1048576) }
        val s = node.state.switches
        return JSONObject()
            .put("host", identity.name)
            .put("os", "Android ${Build.VERSION.RELEASE} (API ${Build.VERSION.SDK_INT})")
            .put("cpu", JSONObject().put("model", model).put("cores", Runtime.getRuntime().availableProcessors()).put("percent", Cpu.percent()))
            .put("memory", JSONObject().put("usedMB", (memory.totalMem - memory.availMem) / 1048576).put("totalMB", memory.totalMem / 1048576))
            .put("gpus", JSONArray())
            .put("ollama", JSONObject().put("up", false).put("error", "No Ollama on an Android node."))
            .put("uptimeHours", Math.round(SystemClock.elapsedRealtime() / 360_000.0) / 10.0)
            .put("app", JSONObject().put("node", BuildConfig.VERSION_NAME).put("uptimeSeconds", (System.currentTimeMillis() - startedAt) / 1000))
            .put("node", JSONObject()
                .put("shareAi", false).put("boost", s.files).put("claudeAccess", s.claudeAccess).put("askBeforeJobs", false).put("maxFileBytes", s.maxFileBytes ?: JSONObject.NULL)
                .put("activeJobs", node.jobs.active).put("workspace", node.workspace.root.path).put("version", BuildConfig.VERSION_NAME).put("build", BuildConfig.BUILD_TIME)
                .put("allowUpdates", s.updates).put("canUpdate", node.updates.possible).put("startedAt", startedAt)
                .put("live", JSONObject().put("video", true).put("audio", false))
                .apply { node.updates.last?.let { put("lastUpdate", it) } }
                .put("discovery", JSONObject().put("advertising", true).put("queries", 0).put("interfaces", JSONArray(Discovery.lanAddresses()))))
            .put("android", JSONObject()
                .put("sdk", Build.VERSION.SDK_INT).put("release", Build.VERSION.RELEASE)
                .put("manufacturer", Build.MANUFACTURER).put("model", Build.MODEL).put("device", Build.DEVICE)
                .put("abis", JSONArray(Build.SUPPORTED_ABIS.toList()))
                .put("battery", JSONObject().put("percent", battery.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY)).put("charging", battery.isCharging))
                .put("storage", storage)
                .put("addresses", JSONArray(Discovery.lanAddresses()))
                .put("forwarding", s.forwarding)
                .put("adb", node.adb.status()))
    }

    companion object {
        internal const val CHANNEL = "node"
        private const val NOTIFICATION = 1
        const val ACTION_STOP_ALL = "app.wlink.node.STOP_ALL"

        fun start(context: Context) = context.startForegroundService(Intent(context, NodeService::class.java))
        /** By the owner: it stays off, also after an update. */
        fun stop(context: Context): Boolean {
            wasOn(context).delete()
            return context.stopService(Intent(context, NodeService::class.java))
        }
        /** There while the node is on, so an update that ends this process starts it again. */
        fun wasOn(context: Context) = File(context.filesDir, "node-on")
    }
}

/** Starts the node at boot when its "Start at boot" switch is on. */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != Intent.ACTION_BOOT_COMPLETED && intent.action != Intent.ACTION_MY_PACKAGE_REPLACED) return
        // After an update of this app the node comes back if it was on; after a restart of the device, if it should.
        val updated = intent.action == Intent.ACTION_MY_PACKAGE_REPLACED && NodeService.wasOn(context).exists()
        if (updated || Node.get(context).state.switches.startAtBoot) NodeService.start(context)
    }
}

/** The node's long-lived parts, shared by the service and the screen. */
class Node private constructor(context: Context) {
    val state = NodeState(context)
    val android = AndroidActions(context)
    val pairing = NodePairing(Identity.get(context).name, Identity.get(context).fingerprint)
    val adb = AdbBridge(context, state::log)
    /** Projects live in the app's private storage (files/Projects): only this app and paired clients reach them. */
    val workspace = Workspace(java.io.File(context.filesDir, "Projects"))
    val jobs = Jobs(workspace, env = mapOf("HOME" to context.filesDir.path, "TMPDIR" to context.cacheDir.path))
    val updates = Updates(context, state, android)
    val live = LiveHost(context, state)
    @Volatile var server: NodeServer? = null

    /** Changes the switches. One that goes off also ends what it had allowed and is still open. */
    fun setSwitches(next: Switches) {
        val before = state.switches
        state.setSwitches(next)
        if (before.forwarding && !next.forwarding) server?.stopTunnels("forward")
        if (before.claudeAccess && !next.claudeAccess) server?.stopTunnels(via = "claude")
        if (before.files && !next.files) { server?.stopTunnels("stream"); jobs.stopAll() }
        if (before.screen && !next.screen) live.endAll("Screen access was turned off on the node.")
    }

    val running: Boolean get() = server?.running == true

    /** Stop all: closes every tunnel, turns forwarding and AI Access off, and closes pairing. */
    fun stopAll() {
        val views = live.endAll("Stopped on the device (Stop all).")
        val closed = server?.stopTunnels() ?: 0
        val canceled = jobs.stopAll()
        pairing.close()
        setSwitches(state.switches.copy(forwarding = false, claudeAccess = false, files = false, screen = false, updates = false))
        state.log("Stop all: $closed tunnel connection(s) closed, $canceled job(s) canceled; $views live view(s) ended; forwarding, files & jobs, screen access, updates, and AI Access off")
        state.audit("stop-all", "this device", "$closed tunnel connection(s) closed, $canceled job(s) canceled, $views live view(s) ended")
    }

    companion object {
        @Volatile private var instance: Node? = null
        val current: Node? get() = instance
        fun get(context: Context): Node = instance ?: synchronized(this) {
            instance ?: Node(context.applicationContext).also { instance = it }
        }
    }
}

/** CPU busy percent from /proc/stat between two calls (0 where Android does not let apps read it). */
object Cpu {
    private var last: Pair<Long, Long>? = null

    @Synchronized fun percent(): Int = runCatching {
        val parts = File("/proc/stat").useLines { it.first() }.trim().split(Regex("\\s+")).drop(1).map { it.toLong() }
        val idle = parts[3] + parts.getOrElse(4) { 0 }
        val all = parts.sum()
        val previous = last
        last = idle to all
        if (previous == null) 0 else {
            val dAll = all - previous.second
            if (dAll <= 0) 0 else Math.round((1 - (idle - previous.first).toDouble() / dAll) * 100).toInt()
        }
    }.getOrDefault(0)
}
