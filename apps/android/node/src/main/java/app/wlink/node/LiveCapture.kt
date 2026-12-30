package app.wlink.node

import android.app.Activity
import android.app.Notification
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.graphics.Bitmap
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaFormat
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.HandlerThread
import android.os.IBinder
import android.os.Looper
import android.view.Surface
import java.io.ByteArrayOutputStream
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.math.roundToInt

/**
 * The right to record this screen as video (MediaProjection). Android asks the person at the device, unless it was
 * granted once over USB or wireless adb: `adb shell appops set app.wlink.node PROJECT_MEDIA allow`. Kept while a live
 * view is open and, before Android 14, half a minute after, so a reconnect does not ask again.
 */
object Projection {
    @Volatile private var current: MediaProjection? = null
    @Volatile private var waiting: CountDownLatch? = null
    /** The person said no: not asked again until the node restarts. */
    @Volatile private var refused = false
    /** Why there is no projection, for the log. */
    @Volatile var why: String? = null
        internal set
    private var users = 0
    private val main = Handler(Looper.getMainLooper())
    private val release = Runnable { stop() }

    /** The projection, asking for it when needed. Null when it was refused or nobody answered in time. */
    @Synchronized fun acquire(context: Context): MediaProjection? {
        main.removeCallbacks(release)
        if (Build.VERSION.SDK_INT >= 34) {
            // Android 14: a projection records once, and a new one ends the one before. A second viewer gets pictures.
            if (users > 0) return null
            if (current != null) stop()
        }
        if (current == null && !refused) {
            val latch = CountDownLatch(1).also { waiting = it }
            runCatching { context.startActivity(Intent(context, ProjectionActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_NO_ANIMATION)) }
            latch.await(if (granted(context)) 8 else 25, TimeUnit.SECONDS)
            waiting = null
        }
        return current?.also { users++ }
    }

    @Synchronized fun done() {
        users = maxOf(0, users - 1)
        if (users == 0) main.postDelayed(release, if (Build.VERSION.SDK_INT >= 34) 0 else 30_000)
    }

    /** Whether Android lets this app record without asking. */
    fun granted(context: Context): Boolean = runCatching {
        val ops = context.getSystemService(android.app.AppOpsManager::class.java)
        ops.unsafeCheckOpNoThrow("android:project_media", android.os.Process.myUid(), context.packageName) == android.app.AppOpsManager.MODE_ALLOWED
    }.getOrDefault(false)

    internal fun answered(projection: MediaProjection?) {
        if (projection == null) refused = true
        current = projection
        projection?.registerCallback(object : MediaProjection.Callback() {
            override fun onStop() { if (current === projection) current = null }
        }, main)
        waiting?.countDown()
    }

    private fun stop() {
        runCatching { current?.stop() }
        current = null
        ProjectionService.stop()
    }
}

/** Asks Android for the right to record the screen; closes at once. Invisible when it was granted before. */
class ProjectionActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val manager = getSystemService(MediaProjectionManager::class.java)
        if (savedInstanceState == null) runCatching { startActivityForResult(manager.createScreenCaptureIntent(), 1) }
            .onFailure { Projection.answered(null); finish() }
    }

    @Deprecated("Deprecated in Java")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        if (resultCode == RESULT_OK && data != null) ProjectionService.start(this, resultCode, data) else Projection.answered(null)
        finish()
        @Suppress("DEPRECATION") overridePendingTransition(0, 0)
    }
}

/** Android records the screen only for an app with a foreground service of that kind: this one, while it does. */
class ProjectionService : Service() {
    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        instance = this
        val notification = Notification.Builder(this, NodeService.CHANNEL).setSmallIcon(R.drawable.ic_notification)
            .setContentTitle("A paired PC watches this screen").setContentText("Turn Screen access off in W-Link Node to stop it.").setOngoing(true).build()
        startForeground(2, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION)
        @Suppress("DEPRECATION") val data = intent?.getParcelableExtra<Intent>("data")
        val projection = runCatching { getSystemService(MediaProjectionManager::class.java).getMediaProjection(intent!!.getIntExtra("result", 0), data!!) }
            .onFailure { Projection.why = it.message ?: it.javaClass.simpleName }.getOrNull()
        Projection.answered(projection)
        if (projection == null) stopSelf()
        return START_NOT_STICKY
    }

    override fun onDestroy() { if (instance === this) instance = null; super.onDestroy() }

    companion object {
        @Volatile private var instance: ProjectionService? = null
        fun start(context: Context, result: Int, data: Intent) {
            context.startForegroundService(Intent(context, ProjectionService::class.java).putExtra("result", result).putExtra("data", data))
        }
        fun stop() { instance?.stopSelf() }
    }
}

/**
 * Pictures of the screen for one live view: H.264 from the device's own encoder when Android lets this app record the
 * screen, else JPEG pictures from the accessibility service, about 3 a second (Android's limit for those).
 */
class LiveCapture(private val context: Context, private val screen: ScreenState, private val session: LiveSession) {
    @Volatile private var stopped = false
    @Volatile private var video: Video? = null
    private var thread: Thread? = null

    fun start() {
        thread = Thread({ run() }, "live-capture").apply { isDaemon = true; start() }
    }

    fun stop() {
        stopped = true
        video?.stop()
        thread?.interrupt()
    }

    private fun log(line: String) = Node.get(context).state.log(line)

    private fun wants(codec: String): Boolean {
        val list = session.view.optJSONArray("codecs") ?: return codec == "h264"
        return (0 until list.length()).any { list.optString(it) == codec }
    }

    private fun run() {
        val projection = if (wants("h264")) runCatching { Projection.acquire(context) }.getOrNull() else null
        try {
            if (projection != null && runVideo(projection)) return
            if (!stopped) runPictures(projection == null)
        } catch (_: InterruptedException) {
        } catch (e: Exception) {
            if (!stopped) session.end("The screen could not be captured: ${e.message ?: e.javaClass.simpleName}", retry = true)
        } finally {
            video?.stop()
            if (projection != null) Projection.done()
        }
    }

    /** Video until the session ends. False when this device's encoder does not work here: then pictures. */
    private fun runVideo(projection: MediaProjection): Boolean {
        var display: VirtualDisplay? = null
        try {
            // One display for the whole session, resized for a new encoder: Android 14 allows only one per projection.
            return encode { surface, w, h ->
                val dpi = context.resources.displayMetrics.densityDpi
                val existing = display
                if (existing == null) display = projection.createVirtualDisplay("W-Link live view", w, h, dpi, DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR, surface, null, null)
                else { existing.surface = null; existing.resize(w, h, dpi); existing.surface = surface }
            }
        } finally {
            runCatching { display?.release() }
        }
    }

    private fun encode(show: (Surface, Int, Int) -> Unit): Boolean {
        var failures = 0
        while (!stopped) {
            // Listening before looking: a change made while the encoder starts counts too.
            val changed = java.util.concurrent.atomic.AtomicBoolean(false)
            session.onView = { changed.set(true) }
            val size = screen.size()
            val view = session.view
            // An encoder that refuses: plainer settings first, then a smaller picture as well.
            val (w, h) = Video.fit(size.x, size.y, minOf(view.optInt("maxWidth", 1920), if (failures >= 2) 1280 else 7680))
            val current = try {
                Video(session, failures > 0, w, h, view.optInt("fps", 30).coerceIn(1, 60), view.optInt("kbps", 6000).coerceIn(200, 20_000), show)
            } catch (e: Exception) {
                log("The video encoder did not start at ${w}x$h: ${(e as? MediaCodec.CodecException)?.diagnosticInfo ?: e.message ?: e.javaClass.simpleName}")
                if (++failures >= 4) return false
                Thread.sleep(300)
                continue
            }
            video = current
            session.onKeyframe = { current.keyframe() }
            session.onRoom = { current.room() }
            // Until the device is turned, the client wants another size or rate, or the encoder gives up.
            while (!stopped && !changed.get() && current.failed == null && screen.size() == size) Thread.sleep(150)
            current.stop()
            if (current.failed != null) { log("The video encoder stopped: ${current.failed}"); if (++failures >= 3) return false }
        }
        return true
    }

    private fun runPictures(tellHow: Boolean) {
        session.onKeyframe = {}
        session.onRoom = {}
        session.onView = {}
        if (tellHow && wants("h264")) log("Live view without video (${Projection.why ?: "Android did not allow it"}). To allow it for good: adb shell appops set ${context.packageName} PROJECT_MEDIA allow")
        var last = ByteArray(0)
        var shape = 0 to 0
        while (!stopped) {
            if (session.busy || !screen.awake) { Thread.sleep(100); continue }
            val started = System.currentTimeMillis()
            val bitmap = try {
                (ScreenService.instance ?: throw CommandRefused("no service")).capture()
            } catch (e: CommandRefused) {
                // A protected screen: nothing to show until it is gone.
                Thread.sleep(700)
                continue
            }
            val (w, h) = Video.fit(bitmap.width, bitmap.height, session.view.optInt("maxWidth", 1920))
            val image = if (w != bitmap.width || h != bitmap.height) Bitmap.createScaledBitmap(bitmap, w, h, true) else bitmap
            val jpeg = ByteArrayOutputStream().also { image.compress(Bitmap.CompressFormat.JPEG, 75, it) }.toByteArray()
            if (shape != w to h) { shape = w to h; session.picture("jpeg", w, h); last = ByteArray(0) }
            // A still screen is sent once.
            if (!jpeg.contentEquals(last)) { last = jpeg; session.video(true, System.currentTimeMillis() - started, jpeg) }
        }
    }
}

/** The device's H.264 encoder, fed by a virtual display that mirrors the screen (`show` points it at the encoder). */
private class Video(private val session: LiveSession, plain: Boolean, width: Int, height: Int, fps: Int, kbps: Int, show: (Surface, Int, Int) -> Unit) {
    private val codec = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_VIDEO_AVC)
    private val worker = HandlerThread("live-encoder").apply { start() }
    private var suspended = false
    @Volatile var failed: String? = null
        private set
    @Volatile private var stopped = false

    init {
        try {
            val limits = codec.codecInfo.getCapabilitiesForType(MediaFormat.MIMETYPE_VIDEO_AVC).videoCapabilities
            val w = width / limits.widthAlignment * limits.widthAlignment
            val h = height / limits.heightAlignment * limits.heightAlignment
            val format = MediaFormat.createVideoFormat(MediaFormat.MIMETYPE_VIDEO_AVC, w, h).apply {
                setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface)
                setInteger(MediaFormat.KEY_BIT_RATE, limits.bitrateRange.clamp(kbps * 1000))
                setInteger(MediaFormat.KEY_FRAME_RATE, fps)
                setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 10)
                if (!plain) {
                    setInteger(MediaFormat.KEY_PRIORITY, 0)
                    setInteger(MediaFormat.KEY_LATENCY, 1)
                    setFloat(MediaFormat.KEY_MAX_FPS_TO_ENCODER, fps.toFloat())
                }
                // A still screen draws nothing: the last picture again now and then, so it also gets sharp.
                setLong(MediaFormat.KEY_REPEAT_PREVIOUS_FRAME_AFTER, 500_000)
            }
            codec.setCallback(object : MediaCodec.Callback() {
                private var headers = ByteArray(0)
                override fun onInputBufferAvailable(c: MediaCodec, index: Int) = Unit
                override fun onError(c: MediaCodec, e: MediaCodec.CodecException) { if (!stopped) failed = e.message ?: "encoder error" }
                override fun onOutputFormatChanged(c: MediaCodec, f: MediaFormat) {
                    headers = listOfNotNull(f.getByteBuffer("csd-0"), f.getByteBuffer("csd-1")).fold(ByteArray(0)) { all, b -> all + ByteArray(b.remaining()).also { b.duplicate().get(it) } }
                    session.picture(LiveFrames.codecName(headers), w, h)
                }
                override fun onOutputBufferAvailable(c: MediaCodec, index: Int, info: MediaCodec.BufferInfo) {
                    try {
                        val config = info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG != 0
                        if (!config && info.size > 0 && !stopped) {
                            val buffer = c.getOutputBuffer(index)!!
                            buffer.position(info.offset).limit(info.offset + info.size)
                            val data = ByteArray(info.size).also { buffer.get(it) }
                            val key = info.flags and MediaCodec.BUFFER_FLAG_KEY_FRAME != 0
                            // A key frame must carry its headers, so a viewer can start there. (Android's own setting for
                            // that, KEY_PREPEND_HEADER_TO_SYNC_FRAMES, makes some encoders refuse to start.)
                            val whole = if (key && !hasHeaders(data)) headers + data else data
                            session.video(key, System.nanoTime() / 1_000_000 - info.presentationTimeUs / 1000, whole)
                            if (session.busy) suspend(true)
                        }
                        c.releaseOutputBuffer(index, false)
                    } catch (e: IllegalStateException) {
                        if (!stopped) failed = e.message ?: "encoder error"
                    }
                }
            }, Handler(worker.looper))
            codec.configure(format, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
            val surface = codec.createInputSurface()
            codec.start()
            show(surface, w, h)
        } catch (e: Exception) {
            stop()
            throw e
        }
    }

    private fun hasHeaders(data: ByteArray): Boolean {
        val at = if (data.size > 4 && data[2] == 1.toByte()) 3 else 4
        return data.size > at && (data[at].toInt() and 0x1F) == 7
    }

    /** While too many pictures are on their way, the encoder drops new ones before it encodes them. */
    @Synchronized private fun suspend(on: Boolean) {
        if (suspended == on || stopped) return
        suspended = on
        runCatching { codec.setParameters(Bundle().apply { putInt(MediaCodec.PARAMETER_KEY_SUSPEND, if (on) 1 else 0) }) }
    }

    fun room() { if (!session.busy) suspend(false) }

    fun keyframe() {
        if (!stopped) runCatching { codec.setParameters(Bundle().apply { putInt(MediaCodec.PARAMETER_KEY_REQUEST_SYNC_FRAME, 0) }) }
    }

    @Synchronized fun stop() {
        if (stopped) return
        stopped = true
        runCatching { codec.stop() }
        runCatching { codec.release() }
        worker.quitSafely()
    }

    companion object {
        /** The picture's size: at most `maxWidth` on the longer side for a wide screen, or its height's share on a tall one; even. */
        fun fit(width: Int, height: Int, maxWidth: Int): Pair<Int, Int> {
            val scale = minOf(1.0, maxWidth.toDouble() / maxOf(width, height))
            fun even(n: Double) = maxOf(2, n.roundToInt() / 2 * 2)
            return even(width * scale) to even(height * scale)
        }
    }
}
