package app.wlink.node

import android.content.Context
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.os.Build
import app.wlink.link.PairedDevice
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.security.MessageDigest
import java.util.Base64

/**
 * New versions of W-Link Node over the link (packages/core/src/update.ts), behind the **Allow updates** switch: a
 * paired PC sends the APK in chunks, and this app installs it over itself. It must be this very app (the same
 * package), signed with the same key: Android would refuse anything else too, but here it is refused with a reason.
 */
class Updates(private val context: Context, private val state: NodeState, private val actions: AndroidActions) {
    private class Upload(val fingerprint: String, val file: File)

    private val dir = File(context.cacheDir, "updates")
    private val outcomeFile = File(context.filesDir, "update.json")
    private var upload: Upload? = null
    private var busy = false

    /** The last update's outcome, for the PC that sent it. */
    @Volatile var last: JSONObject? = null
        private set

    init {
        // Started again after an update: another build than the one that installed it.
        runCatching { JSONObject(outcomeFile.readText()) }.getOrNull()?.let { saved ->
            if (saved.has("from") && saved.getString("from") != BuildConfig.BUILD_TIME)
                remember(JSONObject().put("ok", true).put("mode", "update").put("message", "Updated: the new version started.").put("at", System.currentTimeMillis()))
            else if (saved.has("ok")) last = saved
        }
        dir.deleteRecursively()
    }

    private fun remember(outcome: JSONObject) {
        last = outcome.takeIf { it.has("ok") }
        runCatching { outcomeFile.writeText(outcome.toString()) }
    }

    /** Why this app cannot replace itself now, or null: Android's "Install unknown apps" for W-Link Node. */
    val possible: Boolean get() = context.packageManager.canRequestPackageInstalls()

    @Synchronized fun handle(c: JSONObject, device: PairedDevice, who: String): JSONObject {
        if (!state.switches.updates) throw CommandRefused("Updates are off on the node. Turn on Allow updates in W-Link Node on the device.")
        if (!possible) throw CommandRefused("Android does not let W-Link Node install apps yet: on the device, Settings > Apps > Special app access > Install unknown apps > W-Link Node.")
        if (busy) throw CommandRefused("An update is being applied. Wait for the node to restart.")
        return when (c.getString("cmd")) {
            "update-put" -> put(c, device, who)
            "update-apply" -> apply(c, device, who)
            else -> throw CommandRefused("An Android node cannot go back to the version before: Android does not install older versions. Send that APK with adb instead.")
        }
    }

    private fun put(c: JSONObject, device: PairedDevice, who: String): JSONObject {
        val data = Base64.getDecoder().decode(c.getString("data"))
        val offset = c.getLong("offset")
        if (offset == 0L) {
            dir.mkdirs()
            upload = Upload(device.fingerprint, File(dir, "incoming.apk").apply { delete() })
            state.audit("update-upload", who, "started")
            state.log("${device.name} sends an update")
        }
        val current = upload?.takeIf { it.fingerprint == device.fingerprint } ?: throw CommandRefused("No update upload is in progress from this device. Start again from the beginning.")
        if (offset != current.file.length()) throw CommandRefused("Update chunk out of order: expected offset ${current.file.length()}, got $offset.")
        if (offset + data.size > MAX_BYTES) throw CommandRefused("The update is larger than the node allows (${MAX_BYTES / 1048576} MB).")
        FileOutputStream(current.file, true).use { it.write(data) }
        return JSONObject().put("received", current.file.length())
    }

    private fun apply(c: JSONObject, device: PairedDevice, who: String): JSONObject {
        val current = upload?.takeIf { it.fingerprint == device.fingerprint } ?: throw CommandRefused("No update was uploaded from this device.")
        val file = current.file
        if (file.length() != c.getLong("size")) throw CommandRefused("The update arrived incomplete: ${file.length()} of ${c.getLong("size")} bytes.")
        if (Workspace.sha256(file) != c.getString("hash")) throw CommandRefused("The update arrived damaged: its SHA-256 does not match. Nothing was changed.")
        val pm = context.packageManager
        @Suppress("DEPRECATION")
        val incoming = pm.getPackageArchiveInfo(file.path, PackageManager.GET_SIGNING_CERTIFICATES)
        @Suppress("DEPRECATION")
        val mine = pm.getPackageInfo(context.packageName, PackageManager.GET_SIGNING_CERTIFICATES)
        refusal(incoming?.packageName, incoming?.let(::signers), incoming?.longVersionCode ?: 0, mine.packageName, signers(mine), mine.longVersionCode)?.let { throw CommandRefused("$it Nothing was changed.") }
        busy = true
        upload = null
        state.audit("update-apply", who, "${c.optString("label")}, ${file.length() / 1024} KB, version ${incoming!!.versionName}")
        state.log("Installing the update from ${device.name}")
        remember(JSONObject().put("from", BuildConfig.BUILD_TIME))
        // After the answer went out: installing ends this process.
        Thread {
            Thread.sleep(1000)
            val result = runCatching { actions.install(file, 120) }.getOrElse { JSONObject().put("status", "failed").put("message", it.message) }
            // Still here: Android did not install it (yet).
            val why = if (result.optString("status") == "confirm-on-device") "Android asks on the device whether to update W-Link Node." else "Android did not install the update: ${result.optString("message")}"
            state.log(why)
            remember(JSONObject().put("ok", false).put("mode", "update").put("message", why).put("at", System.currentTimeMillis()))
            busy = false
        }.start()
        return JSONObject().put("applying", true).put("message", "The device installs the update and starts the node again. It should answer within a minute.")
    }

    private fun signers(info: PackageInfo): Set<String> {
        val signing = info.signingInfo ?: return emptySet()
        val certificates = if (signing.hasMultipleSigners()) signing.apkContentsSigners else signing.signingCertificateHistory
        return (certificates ?: emptyArray()).map { c -> MessageDigest.getInstance("SHA-256").digest(c.toByteArray()).joinToString("") { "%02x".format(it.toInt() and 0xFF) } }.toSet()
    }

    companion object {
        private const val MAX_BYTES = 200L * 1048576

        /** Why an APK is not an update of this app, or null when it is. */
        fun refusal(name: String?, signers: Set<String>?, version: Long, myName: String, mySigners: Set<String>, myVersion: Long): String? = when {
            name == null || signers == null -> "The update is not an APK that Android can read."
            name != myName -> "The update is another app ($name), not $myName."
            signers.isEmpty() || signers.intersect(mySigners).isEmpty() -> "The update is signed with another key than this W-Link Node."
            version < myVersion -> "The update is older than this W-Link Node (version code $version, here $myVersion)."
            else -> null
        }
    }
}
