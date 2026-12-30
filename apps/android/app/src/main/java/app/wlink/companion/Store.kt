package app.wlink.companion

import app.wlink.link.*

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** A command saved on the phone for one node: run it again with one tap. */
data class SavedCommand(val label: String, val project: String, val command: String) {
    fun toJson(): JSONObject = JSONObject().put("label", label).put("project", project).put("command", command)

    companion object {
        fun from(json: JSONObject) = SavedCommand(json.optString("label"), json.getString("project"), json.getString("command"))
    }
}

/** A paired node, as the phone keeps it. `linkKey` keys the sealed messages; `macs` let the phone wake it. */
data class Node(
    val name: String,
    val url: String,
    val fingerprint: String,
    val linkKey: String,
    val pairedAt: Long,
    val macs: List<String> = emptyList(),
    val commands: List<SavedCommand> = emptyList(),
) {
    val id: String get() = fingerprint.take(16).uppercase().chunked(4).joinToString(" ")
    val host: String get() = url.removePrefix("https://")

    fun toJson(): JSONObject = JSONObject()
        .put("name", name).put("url", url).put("fingerprint", fingerprint).put("linkKey", linkKey).put("pairedAt", pairedAt)
        .put("macs", JSONArray(macs)).put("commands", JSONArray(commands.map { it.toJson() }))

    companion object {
        fun from(json: JSONObject): Node {
            val macs = json.optJSONArray("macs")
            val commands = json.optJSONArray("commands")
            return Node(
                json.getString("name"), json.getString("url"), json.getString("fingerprint"), json.getString("linkKey"), json.optLong("pairedAt"),
                (0 until (macs?.length() ?: 0)).map { macs!!.getString(it) },
                (0 until (commands?.length() ?: 0)).map { SavedCommand.from(commands!!.getJSONObject(it)) },
            )
        }
    }
}

/** The phone's settings. */
data class Settings(
    /** The WireGuard app's tunnel name for the home network, such as "home". Empty: W-Link does not touch WireGuard. */
    val wireguardTunnel: String = "",
    /** Bring that tunnel up when no node answers (needs "Allow remote control apps" in WireGuard). */
    val autoTunnel: Boolean = false,
    /** Ask for the fingerprint, face, or screen lock before running jobs and node controls. */
    val confirm: Boolean = true,
) {
    fun toJson(): JSONObject = JSONObject().put("wireguardTunnel", wireguardTunnel).put("autoTunnel", autoTunnel).put("confirm", confirm)

    companion object {
        fun from(json: JSONObject?) = if (json == null) Settings() else Settings(json.optString("wireguardTunnel"), json.optBoolean("autoTunnel"), json.optBoolean("confirm", true))
    }
}

/**
 * Everything the phone keeps: paired nodes (with their link keys) and settings, in one file in the app's private
 * folder, encrypted with an AES-256-GCM key that lives in the Android Keystore. A copy of the file is useless off
 * this phone, and backups exclude it anyway.
 */
object Store {
    private const val KEY_ALIAS = "wlink-store"
    private const val FILE = "wlink.bin"

    private var nodes: MutableList<Node>? = null
    private var settings: Settings = Settings()

    private fun key(): SecretKey {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (store.getKey(KEY_ALIAS, null) as? SecretKey)?.let { return it }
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

    @Synchronized
    private fun load(context: Context): MutableList<Node> {
        nodes?.let { return it }
        val file = File(context.filesDir, FILE)
        val list = mutableListOf<Node>()
        if (file.exists()) {
            val bytes = file.readBytes()
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, bytes.copyOfRange(0, 12)))
            val json = JSONObject(String(cipher.doFinal(bytes.copyOfRange(12, bytes.size)), Charsets.UTF_8))
            val array = json.optJSONArray("nodes") ?: JSONArray()
            for (i in 0 until array.length()) list += Node.from(array.getJSONObject(i))
            settings = Settings.from(json.optJSONObject("settings"))
        }
        nodes = list
        return list
    }

    @Synchronized
    private fun save(context: Context) {
        val json = JSONObject().put("nodes", JSONArray(load(context).map { it.toJson() })).put("settings", settings.toJson())
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key())
        val sealed = cipher.iv + cipher.doFinal(json.toString().toByteArray(Charsets.UTF_8))
        val file = File(context.filesDir, FILE)
        val temp = File(context.filesDir, "$FILE.tmp")
        temp.writeBytes(sealed)
        if (!temp.renameTo(file)) {
            file.delete()
            temp.renameTo(file)
        }
    }

    @Synchronized fun nodes(context: Context): List<Node> = load(context).toList()

    @Synchronized fun node(context: Context, fingerprint: String): Node? = load(context).firstOrNull { it.fingerprint == fingerprint }

    /** Adds a node, or replaces the one with the same key (paired again). */
    @Synchronized fun put(context: Context, node: Node) {
        val list = load(context)
        val at = list.indexOfFirst { it.fingerprint == node.fingerprint }
        if (at >= 0) list[at] = node else list += node
        save(context)
    }

    @Synchronized fun update(context: Context, fingerprint: String, change: (Node) -> Node) {
        val list = load(context)
        val at = list.indexOfFirst { it.fingerprint == fingerprint }
        if (at < 0) return
        val next = change(list[at])
        if (next != list[at]) {
            list[at] = next
            save(context)
        }
    }

    @Synchronized fun remove(context: Context, fingerprint: String) {
        load(context).removeAll { it.fingerprint == fingerprint }
        save(context)
    }

    @Synchronized fun settings(context: Context): Settings {
        load(context)
        return settings
    }

    @Synchronized fun setSettings(context: Context, next: Settings) {
        load(context)
        settings = next
        save(context)
    }
}
