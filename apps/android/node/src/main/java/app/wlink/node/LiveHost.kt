package app.wlink.node

import android.content.Context
import app.wlink.link.PairedDevice
import org.json.JSONArray
import org.json.JSONObject
import java.io.DataInputStream
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.Socket
import java.nio.ByteBuffer
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger

/**
 * The frames of a live view (packages/core/src/live.ts): 1 byte kind, 4 bytes length, the payload. Pure JVM code,
 * unit-tested against the same layout.
 */
object LiveFrames {
    const val JSON = 1
    const val VIDEO = 2
    private const val MAX_FROM_CLIENT = 256 * 1024

    fun frame(kind: Int, payload: ByteArray): ByteArray =
        ByteBuffer.allocate(5 + payload.size).put(kind.toByte()).putInt(payload.size).put(payload).array()

    fun video(key: Boolean, seq: Int, ageMs: Long, data: ByteArray): ByteArray =
        ByteBuffer.allocate(5 + 7 + data.size).put(VIDEO.toByte()).putInt(7 + data.size).put(if (key) 1 else 0)
            .putInt(seq).putShort(ageMs.coerceIn(0, 65_535).toInt().toShort()).put(data).array()

    /** The next frame, or null at the end of the stream. */
    fun read(input: DataInputStream): Pair<Int, ByteArray>? {
        val kind = input.read()
        if (kind < 0) return null
        val length = input.readInt()
        if (length < 0 || length > MAX_FROM_CLIENT) throw IOException("The live view sent a frame that is too large.")
        return kind to ByteArray(length).also { input.readFully(it) }
    }

    /** `avc1.PPCCLL` from an H.264 parameter set (csd-0): what WebCodecs needs to set its decoder up. */
    fun codecName(sps: ByteArray): String {
        for (i in 0 until sps.size - 4) {
            // After a start code (00 00 01), a parameter set's NAL type is 7.
            if (sps[i] == 0.toByte() && sps[i + 1] == 0.toByte() && sps[i + 2] == 1.toByte() && (sps[i + 3].toInt() and 0x1F) == 7 && i + 6 < sps.size)
                return "avc1.%02x%02x%02x".format(sps[i + 4].toInt() and 0xFF, sps[i + 5].toInt() and 0xFF, sps[i + 6].toInt() and 0xFF)
        }
        return "avc1.42e01f"
    }
}

/** One live view: what a capture and the input need of it. */
class LiveSession(val id: Int, val device: PairedDevice, @Volatile var view: JSONObject, private val socket: Socket, private val output: OutputStream) {
    val since = System.currentTimeMillis()
    val clicks = AtomicInteger()
    val keys = AtomicInteger()
    private val sent = AtomicInteger()
    private val acked = AtomicInteger()
    @Volatile var ended: String? = null
        private set
    /** Told when the client asks for a key frame, acknowledges a picture, or changes its view. */
    @Volatile var onKeyframe: () -> Unit = {}
    @Volatile var onRoom: () -> Unit = {}
    @Volatile var onView: () -> Unit = {}

    val pictures get() = sent.get()
    /** Too many pictures are on their way: skip new ones, so a slow network lowers the rate instead of adding delay. */
    val busy get() = ended != null || sent.get() - acked.get() >= MAX_IN_FLIGHT

    fun acknowledge(seq: Int) {
        acked.updateAndGet { maxOf(it, minOf(seq, sent.get())) }
        onRoom()
    }

    private fun write(frame: ByteArray) {
        if (ended != null) return
        try {
            synchronized(output) { output.write(frame); output.flush() }
        } catch (e: IOException) {
            end("the connection failed", tell = false)
        }
    }

    fun event(event: JSONObject) = write(LiveFrames.frame(LiveFrames.JSON, event.toString().toByteArray()))
    fun picture(codec: String, width: Int, height: Int) = event(JSONObject().put("t", "picture").put("codec", codec).put("width", width).put("height", height))
    fun video(key: Boolean, ageMs: Long, data: ByteArray) = write(LiveFrames.video(key, sent.incrementAndGet(), ageMs, data))

    fun end(reason: String, retry: Boolean = false, tell: Boolean = true) {
        synchronized(this) {
            if (ended != null) return
            ended = reason
        }
        // Not on the caller's thread: it may be the main one (a switch was pressed), where Android refuses the network.
        // Closing wakes the reader, which cleans up.
        Thread({
            runCatching {
                if (tell) {
                    val last = JSONObject().put("t", "end").put("reason", reason).put("retry", retry)
                    synchronized(output) { output.write(LiveFrames.frame(LiveFrames.JSON, last.toString().toByteArray())); output.flush() }
                    Thread.sleep(200)
                }
            }
            runCatching { socket.close() }
        }, "live-end").start()
    }

    companion object {
        const val MAX_IN_FLIGHT = 4
    }
}

/** The Android node's side of the live view: the screen as video to a paired PC, and its touches and keys back. */
class LiveHost(private val context: Context, private val state: NodeState) {
    private val screenState = ScreenState(context)
    /** The bound accessibility service. Android rebinds it now and then, so it is asked for each time. */
    private val service: ScreenService get() = ScreenService.instance ?: throw CommandRefused("Android is restarting W-Link Node's accessibility service. Try again in a moment.")

    private val sessions = ConcurrentHashMap<Int, LiveSession>()
    private val nextId = AtomicInteger(1)

    fun list(): List<LiveSession> = sessions.values.sortedBy { it.id }

    fun refusal(via: String): String? = when {
        via == "claude" -> "The live view is for a person at a paired PC. AI apps use the screen tools (screenshots, taps, keys)."
        !state.switches.screen -> "Screen access is off on the node. Turn it on in W-Link Node on the device."
        ScreenService.instance == null -> "Screen access needs the W-Link Node accessibility service, which is off on the node: on the device, Settings > Accessibility > W-Link Node > On."
        sessions.size >= MAX_SESSIONS -> "$MAX_SESSIONS live views are open on this node already. Close one first."
        else -> null
    }

    fun endAll(reason: String, id: Int? = null): Int {
        val chosen = sessions.values.filter { id == null || it.id == id }
        chosen.forEach { it.end(reason) }
        return chosen.size
    }

    /** Serves one session on this connection's thread, from after the 101 until it ends. */
    fun serve(ask: JSONObject, device: PairedDevice, socket: Socket, input: InputStream, output: OutputStream) {
        val session = LiveSession(nextId.getAndIncrement(), device, ask, socket, output)
        sessions[session.id] = session
        val who = NodeState.describe(device.name, device.fingerprint)
        state.audit("live-start", who, "whole screen")
        state.log("${device.name} watches this screen")
        val touch = LiveTouch(screenState)
        val capture = LiveCapture(context, screenState, session)
        val watch = Thread({ watchState(session) }, "live-state").apply { isDaemon = true; start() }
        var why = "closed by the client"
        try {
            val size = screenState.size()
            session.event(JSONObject().put("t", "info").put("platform", "android").put("audio", false).put("screens", JSONArray().put(
                JSONObject().put("id", "0").put("name", "Screen").put("width", size.x).put("height", size.y).put("primary", true))))
            capture.start()
            val data = DataInputStream(input)
            while (session.ended == null) {
                val (kind, payload) = LiveFrames.read(data) ?: break
                if (kind != LiveFrames.JSON) continue
                // A message this node does not know (a newer client) is skipped, not fatal.
                val message = runCatching { JSONObject(String(payload, Charsets.UTF_8)) }.getOrNull() ?: continue
                try {
                    handle(message, session, touch)
                } catch (e: CommandRefused) {
                    session.event(JSONObject().put("t", "note").put("message", e.message))
                } catch (e: org.json.JSONException) {
                    continue
                }
            }
        } catch (e: IOException) {
            why = "the connection failed"
        } catch (e: Exception) {
            why = e.message ?: e.javaClass.simpleName
            session.end(why, retry = true)
        } finally {
            why = session.ended ?: why
            session.end(why, tell = false)
            sessions.remove(session.id)
            capture.stop()
            touch.stop()
            watch.interrupt()
            val seconds = (System.currentTimeMillis() - session.since) / 1000
            state.audit("live-end", who, "$why after $seconds s: ${session.pictures} pictures, ${session.clicks} taps, ${session.keys} key presses")
            state.log("${device.name} stopped watching ($why)")
        }
    }

    private fun handle(m: JSONObject, session: LiveSession, touch: LiveTouch) {
        when (m.optString("t")) {
            "ack" -> session.acknowledge(m.getInt("seq"))
            "keyframe" -> session.onKeyframe()
            "ping" -> session.event(JSONObject().put("t", "pong").put("at", m.get("at")))
            "view" -> {
                m.keys().forEach { if (it != "t") session.view.put(it, m.get(it)) }
                session.onView()
            }
            "input" -> when (m.optString("k")) {
                "move" -> touch.move(m.getDouble("x"), m.getDouble("y"))
                "button" -> {
                    val down = m.getBoolean("down")
                    if (down) session.clicks.incrementAndGet()
                    when (m.getString("button")) {
                        "left" -> if (down) touch.down(m.getDouble("x"), m.getDouble("y")) else touch.up(m.getDouble("x"), m.getDouble("y"))
                        // As on Android tablets with a mouse: the right button is a long press; middle is Home.
                        "right" -> if (down) touch.longPress(m.getDouble("x"), m.getDouble("y"))
                        "middle" -> if (down) service.key("home")
                        "back" -> if (down) service.key("back")
                    }
                }
                "wheel" -> touch.wheel(m.getDouble("dx"), m.getDouble("dy"), m.getDouble("x"), m.getDouble("y"))
                "text" -> { session.keys.incrementAndGet(); service.typeText(m.getString("text")) }
                "press" -> { session.keys.incrementAndGet(); service.key(m.getString("key").lowercase()) }
                "key" -> {
                    if (m.getBoolean("down")) session.keys.incrementAndGet()
                    service.physicalKey(m.getString("code"), m.optString("key"), m.getBoolean("down"), m.optBoolean("text"))
                }
                "release" -> { touch.cancel(); ScreenService.instance?.releaseKeys() }
            }
        }
    }

    /** Tells the client when the screen sleeps or is locked: the picture alone would just be black. */
    private fun watchState(session: LiveSession) {
        var last = ""
        var told = false
        try {
            while (session.ended == null) {
                val now = JSONObject().put("t", "state")
                if (!screenState.awake) now.put("asleep", true)
                else if (screenState.locked) {
                    if (!screenState.hasPin) now.put("locked", true)
                    // With a PIN the picture stays usable, for a person who knows it.
                    else if (!told) { told = true; session.event(JSONObject().put("t", "note").put("message", "The device is locked with a PIN or pattern. Unlock it on the device, or enter it here if the screen shows it.")) }
                }
                if (now.toString() != last) { last = now.toString(); session.event(now) }
                Thread.sleep(500)
            }
        } catch (_: InterruptedException) {
        }
    }

    companion object {
        const val MAX_SESSIONS = 3
    }
}
