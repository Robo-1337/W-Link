package app.wlink.node

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ApplicationInfo
import android.content.pm.PackageInstaller
import android.content.pm.PackageManager
import android.os.Build
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * Android-only commands (`android-*`), for developing apps on this device from a paired PC without adb:
 * list apps, install an APK from a project, uninstall, launch, read logcat, and turn Wireless debugging on or off.
 * Installing from this app shows Android's own confirmation the first time (and always for uninstalls): someone at
 * the device confirms. Updates of apps it installed go through without asking on Android 12+.
 */
class AndroidActions(private val context: Context) {
    private val pm = context.packageManager

    fun handle(c: JSONObject, node: Node): Any = when (c.getString("cmd")) {
        "android-apps" -> apps(c.optString("query").lowercase(), c.optBoolean("system"))
        "android-install" -> install(node.workspace.downloadTarget(c.getString("project"), c.getString("path")), c.optInt("waitSeconds", 25).coerceIn(0, 300))
        "android-uninstall" -> uninstall(c.getString("package"), c.optInt("waitSeconds", 25).coerceIn(0, 300))
        "android-launch" -> launch(c.getString("package"), c.optString("activity").ifEmpty { null })
        "android-logcat" -> logcat(c.optString("package").ifEmpty { null }, c.optInt("lines", 300).coerceIn(1, 20_000), c.optString("filter").ifEmpty { null })
        "android-wireless" -> wireless(c.getBoolean("on"), node)
        else -> throw CommandRefused("Unknown or invalid command: ${c.getString("cmd")}")
    }

    private fun apps(query: String, system: Boolean): JSONObject {
        val out = JSONArray()
        @Suppress("DEPRECATION")
        for (p in pm.getInstalledPackages(0).sortedBy { it.packageName }) {
            val app = p.applicationInfo ?: continue
            val isSystem = app.flags and ApplicationInfo.FLAG_SYSTEM != 0
            if (isSystem && !system) continue
            val label = app.loadLabel(pm).toString()
            if (query.isNotEmpty() && !p.packageName.lowercase().contains(query) && !label.lowercase().contains(query)) continue
            out.put(JSONObject().put("package", p.packageName).put("label", label).put("version", p.versionName ?: "")
                .put("versionCode", p.longVersionCode)
                .put("system", isSystem).put("enabled", app.enabled).put("launchable", pm.getLaunchIntentForPackage(p.packageName) != null)
                .put("debuggable", app.flags and ApplicationInfo.FLAG_DEBUGGABLE != 0)
                .put("installer", runCatching { pm.getInstallSourceInfo(p.packageName).installingPackageName }.getOrNull() ?: JSONObject.NULL)
                .put("updated", p.lastUpdateTime))
        }
        return JSONObject().put("apps", out)
    }

    /** Commits a PackageInstaller session and waits for Android's answer, starting its confirmation when it asks for one. */
    private fun session(params: PackageInstaller.SessionParams?, uninstall: String?, waitSeconds: Int, write: (PackageInstaller.Session) -> Unit): JSONObject {
        val installer = pm.packageInstaller
        // Before Android 13 other apps can send to this receiver: the name is one they cannot guess.
        val action = "app.wlink.node.INSTALL_RESULT.${java.util.UUID.randomUUID()}"
        val done = CountDownLatch(1)
        var result = JSONObject().put("status", "waiting")
        val receiver = object : BroadcastReceiver() {
            override fun onReceive(ctx: Context, intent: Intent) {
                val status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)
                val message = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE) ?: ""
                if (status == PackageInstaller.STATUS_PENDING_USER_ACTION) {
                    @Suppress("DEPRECATION")
                    val confirm = intent.getParcelableExtra<Intent>(Intent.EXTRA_INTENT)
                    result = JSONObject().put("status", "confirm-on-device").put("message",
                        if (!pm.canRequestPackageInstalls() && uninstall == null) "Android asks the person at the device to allow W-Link Node to install apps, then to confirm."
                        else "Android asks the person at the device to confirm.")
                    runCatching { context.startActivity(confirm!!.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
                    return
                }
                result = JSONObject().put("status", if (status == PackageInstaller.STATUS_SUCCESS) "done" else "failed").put("message", message).put("code", status)
                done.countDown()
            }
        }
        if (Build.VERSION.SDK_INT >= 33) context.registerReceiver(receiver, IntentFilter(action), Context.RECEIVER_NOT_EXPORTED)
        else context.registerReceiver(receiver, IntentFilter(action))
        try {
            val intent = Intent(action).setPackage(context.packageName)
            val sender = PendingIntent.getBroadcast(context, action.hashCode(), intent, PendingIntent.FLAG_MUTABLE or PendingIntent.FLAG_UPDATE_CURRENT).intentSender
            if (uninstall != null) installer.uninstall(uninstall, sender)
            else {
                val id = installer.createSession(params!!)
                installer.openSession(id).use { s -> write(s); s.commit(sender) }
            }
            done.await(waitSeconds.toLong(), TimeUnit.SECONDS)
        } finally {
            runCatching { context.unregisterReceiver(receiver) }
        }
        return result
    }

    internal fun install(apk: File, waitSeconds: Int): JSONObject {
        @Suppress("DEPRECATION")
        val info = pm.getPackageArchiveInfo(apk.path, 0) ?: throw CommandRefused("\"${apk.name}\" is not an APK Android can read.")
        val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL).apply {
            setAppPackageName(info.packageName)
            if (Build.VERSION.SDK_INT >= 31) setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED)
        }
        val result = session(params, null, waitSeconds) { s ->
            s.openWrite("base.apk", 0, apk.length()).use { out -> apk.inputStream().use { it.copyTo(out) }; s.fsync(out) }
        }
        return result.put("package", info.packageName).put("version", info.versionName ?: "")
    }

    private fun uninstall(pkg: String, waitSeconds: Int): JSONObject {
        if (pkg == context.packageName) throw CommandRefused("W-Link Node does not uninstall itself.")
        runCatching { pm.getPackageInfo(pkg, 0) }.onFailure { throw CommandRefused("$pkg is not installed.") }
        return session(null, pkg, waitSeconds) {}.put("package", pkg)
    }

    private fun launch(pkg: String, activity: String?): JSONObject {
        val intent = if (activity != null) Intent(Intent.ACTION_MAIN).setComponent(ComponentName(pkg, if (activity.startsWith(".")) pkg + activity else activity))
            else pm.getLaunchIntentForPackage(pkg) ?: throw CommandRefused("$pkg has no launcher activity (or is not installed). Give an activity.")
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_RESET_TASK_IF_NEEDED)
        try {
            context.startActivity(intent)
        } catch (e: Exception) {
            throw CommandRefused("Android did not start $pkg: ${e.message}")
        }
        return JSONObject().put("launched", intent.component?.flattenToShortString() ?: pkg)
            .put("note", if (ScreenService.instance == null) "Without the screen access service, Android may block starting apps from the background." else "")
    }

    private fun logcat(pkg: String?, lines: Int, filter: String?): JSONObject {
        val readLogs = context.checkSelfPermission(android.Manifest.permission.READ_LOGS) == PackageManager.PERMISSION_GRANTED
        val args = mutableListOf("logcat", "-d", "-v", "threadtime", "-t", lines.toString())
        if (pkg != null) {
            // By the app's user id: Android hides other apps' processes, so their pids are not visible here.
            val uid = runCatching { pm.getApplicationInfo(pkg, 0).uid }.getOrElse { throw CommandRefused("$pkg is not installed.") }
            args += "--uid=$uid"
        }
        if (filter != null) {
            if (!Regex("^[\\w.:* -]{1,200}$").matches(filter)) throw CommandRefused("A filter looks like \"MyTag:D *:S\".")
            args += filter.split(' ').filter { it.isNotEmpty() }
        }
        val process = ProcessBuilder(args).redirectErrorStream(true).start()
        val text = process.inputStream.bufferedReader().readText()
        process.waitFor(10, TimeUnit.SECONDS)
        return JSONObject().put("text", text.takeLast(4 * 1048576)).put("allApps", readLogs)
            .put("note", if (readLogs) "" else "Only W-Link Node's own log lines: grant READ_LOGS once over USB for every app's (adb shell pm grant ${context.packageName} android.permission.READ_LOGS), or use logcat through the ADB bridge.")
    }

    private fun wireless(on: Boolean, node: Node): JSONObject {
        if (!node.adb.canToggle) throw CommandRefused("W-Link Node cannot switch Wireless debugging: grant it once over USB (adb shell pm grant ${context.packageName} android.permission.WRITE_SECURE_SETTINGS).")
        node.adb.setWireless(on)
        Thread.sleep(2500)
        return node.adb.status().put("note", if (on && node.adb.tlsPort() == null) "Android may be asking the person at the device to allow Wireless debugging on this Wi-Fi network." else "")
    }
}
