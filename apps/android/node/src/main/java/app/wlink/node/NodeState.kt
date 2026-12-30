package app.wlink.node

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import app.wlink.link.PairedDevice
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.security.KeyStore
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** The node's switches. Every one starts off (the plan's rule). */
data class Switches(
    /** `via: "claude"` requests need it, as on Windows nodes. */
    val claudeAccess: Boolean = false,
    /** Port forwarding to this device's 127.0.0.1, which is also the ADB bridge (Wireless debugging's port). */
    val forwarding: Boolean = false,
    /** Start the node when the device starts. */
    val startAtBoot: Boolean = false,
    /** Turn Wireless debugging back on when the node starts (needs WRITE_SECURE_SETTINGS, granted once over USB). */
    val keepWireless: Boolean = false,
    /** Files & jobs (a Windows node's CPU/GPU Boost): projects, sync, and shell jobs in the app's workspace. */
    val files: Boolean = false,
    /** Screen access (a Windows node's Desktop access): screenshots, gestures, and the UI tree, via the accessibility service. */
    val screen: Boolean = false,
    /** Paired PCs may send a new version of this app (see Updates). */
    val updates: Boolean = false,
    /** The largest file that may come in or go out, in MB. 0: no limit. Null: the owner was not asked yet (no limit). */
    val maxFileMB: Double? = null,
) {
    val maxFileBytes: Long? get() = maxFileMB?.takeIf { it > 0 }?.let { (it * 1048576).toLong() }

    fun toJson(): JSONObject = JSONObject().put("claudeAccess", claudeAccess).put("forwarding", forwarding)
        .put("startAtBoot", startAtBoot).put("keepWireless", keepWireless).put("files", files).put("screen", screen).put("updates", updates)
        .apply { if (maxFileMB != null) put("maxFileMB", maxFileMB) }

    companion object {
        fun from(o: JSONObject?) = Switches(
            o?.optBoolean("claudeAccess") ?: false, o?.optBoolean("forwarding") ?: false,
            o?.optBoolean("startAtBoot") ?: false, o?.optBoolean("keepWireless") ?: false, o?.optBoolean("files") ?: false, o?.optBoolean("screen") ?: false, o?.optBoolean("updates") ?: false,
            o?.optDouble("maxFileMB")?.takeIf { it.isFinite() && it >= 0 },
        )
    }
}

/**
 * Everything the node keeps: switches (plain), paired devices with their link keys (AES-256-GCM, key in the Android
 * Keystore), an append-only audit log, and the recent log lines for the screen. Listeners hear about every change.
 */
class NodeState(private val context: Context) {
    private val dir = context.filesDir
    private val devicesFile = File(dir, "devices.enc")
    private val switchesFile = File(dir, "switches.json")
    private val auditFile = File(dir, "audit.log")

    @Volatile var switches: Switches = Switches.from(runCatching { JSONObject(switchesFile.readText()) }.getOrNull())
        private set
    private val devices = LinkedHashMap<String, PairedDevice>()
    private val lines = ArrayDeque<String>()
    private val listeners = mutableListOf<() -> Unit>()

    init { loadDevices() }

    fun onChange(listener: () -> Unit) = synchronized(listeners) { listeners += listener }
    fun removeListener(listener: () -> Unit) = synchronized(listeners) { listeners -= listener }
    private fun changed() = synchronized(listeners) { listeners.toList() }.forEach { runCatching { it() } }

    fun setSwitches(s: Switches) {
        switches = s
        switchesFile.writeText(s.toJson().toString())
        audit("switches", "this device", s.toJson().toString())
        changed()
    }

    // ---------------------------------------------------------------- paired devices

    @Synchronized fun device(fingerprint: String): PairedDevice? = devices[fingerprint]
    @Synchronized fun devices(): List<PairedDevice> = devices.values.toList()

    @Synchronized fun addDevice(d: PairedDevice) { devices[d.fingerprint] = d; saveDevices(); changedLater() }

    @Synchronized fun forget(fingerprint: String): PairedDevice? = devices.remove(fingerprint)?.also { saveDevices(); changedLater() }

    private fun changedLater() = Thread { changed() }.start()

    private fun loadDevices() {
        val text = runCatching { decrypt(devicesFile.readBytes()) }.getOrNull() ?: return
        val arr = JSONArray(text)
        for (i in 0 until arr.length()) {
            val o = arr.getJSONObject(i)
            devices[o.getString("fingerprint")] = PairedDevice(o.getString("name"), o.getString("fingerprint"), o.getString("certDer"), o.getString("linkKey"), o.getLong("pairedAt"))
        }
    }

    private fun saveDevices() {
        val arr = JSONArray()
        devices.values.forEach {
            arr.put(JSONObject().put("name", it.name).put("fingerprint", it.fingerprint).put("certDer", it.certDer).put("linkKey", it.linkKey).put("pairedAt", it.pairedAt))
        }
        val tmp = File(dir, "devices.enc.tmp")
        tmp.writeBytes(encrypt(arr.toString()))
        tmp.renameTo(devicesFile)
    }

    // ---------------------------------------------------------------- log + audit

    fun log(line: String) {
        val stamped = "${SimpleDateFormat("HH:mm:ss", Locale.US).format(Date())}  $line"
        synchronized(lines) {
            lines.addFirst(stamped)
            while (lines.size > 200) lines.removeLast()
        }
        changed()
    }

    fun recentLog(): List<String> = synchronized(lines) { lines.toList() }

    /** One JSON line per event, like the Windows node's audit.log. */
    fun audit(action: String, device: String, detail: String = "") {
        val line = JSONObject().put("at", System.currentTimeMillis()).put("action", action).put("device", device).put("detail", detail)
        synchronized(auditFile) {
            // A full log becomes audit.log.1 (replacing the older one): it never takes more than about twice this.
            if (auditFile.length() > MAX_AUDIT) auditFile.renameTo(File(dir, "audit.log.1"))
            auditFile.appendText(line.toString() + "\n")
        }
    }

    // ---------------------------------------------------------------- storage key (Android Keystore)

    private fun key(): SecretKey {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (store.getEntry(KEY_ALIAS, null) as? KeyStore.SecretKeyEntry)?.let { return it.secretKey }
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        generator.init(
            KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build(),
        )
        return generator.generateKey()
    }

    private fun encrypt(text: String): ByteArray {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.ENCRYPT_MODE, key()) }
        return cipher.iv + cipher.doFinal(text.toByteArray(Charsets.UTF_8))
    }

    private fun decrypt(data: ByteArray): String {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, data.copyOfRange(0, 12))) }
        return String(cipher.doFinal(data, 12, data.size - 12), Charsets.UTF_8)
    }

    companion object {
        private const val KEY_ALIAS = "wlink-node-store"
        private const val MAX_AUDIT = 4L * 1048576
        fun describe(name: String, fingerprint: String) = "$name (${fingerprint.take(16).uppercase().chunked(4).joinToString(" ")})"
    }
}
