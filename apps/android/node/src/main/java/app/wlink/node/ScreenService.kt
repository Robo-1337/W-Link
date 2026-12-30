package app.wlink.node

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.accessibilityservice.InputMethod
import android.app.Activity
import android.app.KeyguardManager
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Path
import android.graphics.Point
import android.graphics.Rect
import android.hardware.display.DisplayManager
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.os.SystemClock
import android.view.Display
import android.view.KeyEvent
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityNodeInfo.AccessibilityAction
import android.view.accessibility.AccessibilityWindowInfo
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.util.Base64
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlin.math.roundToInt

/**
 * Screen view and control for paired PCs (a Windows node's Desktop access), through an accessibility service the
 * device owner turns on once in Settings > Accessibility. It answers the same commands with the same shapes:
 * `kvm-windows`, `kvm-screenshot` (PNG), `kvm-input` (gestures, text, keys), `ui-tree`, `ui-act`, `ui-wait`, and
 * `ocr` (the screen's text from the accessibility tree: no OCR engine, no Google). Window handles are Android's
 * window ids, in decimal.
 */
class ScreenService : AccessibilityService() {
    override fun onServiceConnected() {
        instance = this
        // Android rebinds the service now and then (uiautomator over USB does): said once, not every time.
        if (!announced) Node.get(this).state.log("Screen access service connected")
        announced = true
        // Before Android 13 the node cache cannot be cleared: only an app's events keep it fresh.
        if (Build.VERSION.SDK_INT < 33) serviceInfo = serviceInfo.apply {
            eventTypes = eventTypes or AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED or AccessibilityEvent.TYPE_WINDOW_CONTENT_CHANGED or
                AccessibilityEvent.TYPE_VIEW_TEXT_CHANGED or AccessibilityEvent.TYPE_VIEW_SCROLLED or AccessibilityEvent.TYPE_VIEW_FOCUSED
        }
    }
    override fun onAccessibilityEvent(event: AccessibilityEvent?) = Unit
    override fun onInterrupt() = Unit
    override fun onDestroy() { if (instance === this) instance = null; super.onDestroy() }

    private val shots = Executors.newSingleThreadExecutor()
    private var lastShot = 0L

    // ---------------------------------------------------------------- the screen

    private val state by lazy { ScreenState(applicationContext) }
    val awake: Boolean get() = state.awake
    val locked: Boolean get() = state.locked
    val hasPin: Boolean get() = state.hasPin
    fun screenSize(): Point = state.size()

    internal fun log(line: String) = Node.get(this).state.log(line)

    /** Turns the screen on, as the power button does. */
    fun wake() {
        if (awake) return
        @Suppress("DEPRECATION")
        val lock = getSystemService(PowerManager::class.java).newWakeLock(PowerManager.SCREEN_BRIGHT_WAKE_LOCK or PowerManager.ACQUIRE_CAUSES_WAKEUP or PowerManager.ON_AFTER_RELEASE, "wlink:wake")
        lock.acquire(3000)
        waitUntil(2000) { awake }
        if (!awake) throw CommandRefused("Android did not turn the screen on.")
    }

    /** Wakes the screen and takes a lock screen without a PIN away: a swipe up, as a person does. */
    fun unlock() {
        wake()
        if (!locked) return
        if (hasPin) throw CommandRefused("The device is locked with a PIN, pattern, or password. W-Link cannot get past it: unlock it on the device.")
        Thread.sleep(300)
        val size = screenSize()
        gesture(stroke(size.x / 2f, size.y * 0.85f, size.x / 2f, size.y * 0.2f, 0, 250))
        if (waitUntil(1500) { !locked }) return
        // A lock screen that wants another swipe: ask Android itself to dismiss it.
        startActivity(Intent(this, UnlockActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_NO_ANIMATION))
        if (!waitUntil(3000) { !locked }) throw CommandRefused("The lock screen did not go away.")
    }

    private fun waitUntil(ms: Long, check: () -> Boolean): Boolean {
        val end = System.currentTimeMillis() + ms
        while (!check()) { if (System.currentTimeMillis() > end) return false; Thread.sleep(50) }
        return true
    }

    private fun needAwake() {
        if (!awake) throw CommandRefused("The device's screen is asleep, so there is nothing to see. Wake it first: the key wake, or unlock to also swipe the lock screen away.")
    }

    // ---------------------------------------------------------------- windows

    private fun allWindows(): List<AccessibilityWindowInfo> {
        // Android answers from a cache that apps' changes do not always reach: read afresh.
        if (Build.VERSION.SDK_INT >= 33) clearCache()
        return windows ?: emptyList()
    }

    private fun window(hwnd: String?): AccessibilityWindowInfo? {
        if (hwnd.isNullOrEmpty()) return null
        val id = hwnd.removePrefix("0x").let { if (hwnd.startsWith("0x")) it.toLong(16) else it.toLong() }.toInt()
        return allWindows().firstOrNull { it.id == id } ?: throw CommandRefused("There is no window $hwnd on the device. List them with wlink_windows.")
    }

    private fun typeName(type: Int) = when (type) {
        AccessibilityWindowInfo.TYPE_APPLICATION -> "Application"
        AccessibilityWindowInfo.TYPE_INPUT_METHOD -> "Keyboard"
        AccessibilityWindowInfo.TYPE_SYSTEM -> "System"
        AccessibilityWindowInfo.TYPE_ACCESSIBILITY_OVERLAY -> "AccessibilityOverlay"
        AccessibilityWindowInfo.TYPE_SPLIT_SCREEN_DIVIDER -> "SplitScreenDivider"
        else -> "Window"
    }

    fun listWindows(): JSONObject {
        val out = JSONArray()
        for (w in allWindows()) {
            val r = Rect().also { w.getBoundsInScreen(it) }
            val root = w.root
            out.put(JSONObject().put("hwnd", w.id.toString()).put("title", w.title?.toString() ?: root?.packageName?.toString() ?: typeName(w.type))
                .put("class", typeName(w.type)).put("process", root?.packageName?.toString() ?: "").put("pid", 0)
                .put("x", r.left).put("y", r.top).put("width", r.width()).put("height", r.height())
                .put("minimized", false).put("foreground", w.isActive || w.isFocused).put("layer", w.layer))
        }
        return JSONObject().put("windows", out)
    }

    // ---------------------------------------------------------------- screenshot

    /**
     * The screen, or one window, as PNG. `region` (pixels from the window's top-left, or the screen's) cuts a part;
     * `zoom` (up to 8) enlarges it with sharp pixels before `maxWidth` caps the width.
     */
    fun screenshot(hwnd: String?, maxWidth: Int, region: Rect? = null, zoom: Double = 1.0): JSONObject {
        needAwake()
        val bitmap = capture()
        val crop = area(hwnd, bitmap, region)
        var image = Bitmap.createBitmap(bitmap, crop.left, crop.top, crop.width(), crop.height())
        var scale = zoom.coerceIn(1.0, 8.0)
        if (image.width * scale > maxWidth) scale = maxWidth.toDouble() / image.width
        if (Math.abs(scale - 1.0) > 1e-9)
            image = Bitmap.createScaledBitmap(image, maxOf(1, (image.width * scale).roundToInt()), maxOf(1, (image.height * scale).roundToInt()), scale < 1.0)
        val png = ByteArrayOutputStream().also { image.compress(Bitmap.CompressFormat.PNG, 100, it) }.toByteArray()
        return JSONObject().put("width", image.width).put("height", image.height).put("originalWidth", crop.width()).put("originalHeight", crop.height())
            .put("scale", Math.round(scale * 10000) / 10000.0).put("originX", crop.left).put("originY", crop.top)
            .apply { if (region != null) put("region", true) }
            .put("png", Base64.getEncoder().encodeToString(png))
    }

    /** The part of a capture to look at: a window (or the whole screen), and in it a region. */
    private fun area(hwnd: String?, bitmap: Bitmap, region: Rect?): Rect {
        val crop = Rect(0, 0, bitmap.width, bitmap.height)
        val target = window(hwnd)
        if (target != null) {
            val r = Rect().also { target.getBoundsInScreen(it) }
            if (!crop.intersect(r)) throw CommandRefused("Window $hwnd is not on screen.")
        }
        if (region != null) {
            val r = Rect(region).apply { offset(crop.left, crop.top) }
            if (!crop.intersect(r)) throw CommandRefused("The region is outside the ${if (target != null) "window" else "screen"}.")
        }
        return crop
    }

    /** The window's (or screen's) top-left corner on screen: points are relative to it. */
    private fun origin(hwnd: String?): Point = window(hwnd)?.let { w -> Rect().also { w.getBoundsInScreen(it) }.let { Point(it.left, it.top) } } ?: Point(0, 0)

    private fun hex(color: Int) = String.format("#%06x", color and 0xFFFFFF)
    private fun distance(a: Int, b: Int) = maxOf(Math.abs(((a shr 16) and 255) - ((b shr 16) and 255)), Math.abs(((a shr 8) and 255) - ((b shr 8) and 255)), Math.abs((a and 255) - (b and 255)))

    /** Colours at points (pixels from the window's top-left, or the screen's), from one capture. */
    fun pixels(hwnd: String?, points: JSONArray): JSONObject {
        needAwake()
        val started = System.currentTimeMillis()
        val bitmap = capture()
        val at = origin(hwnd)
        val out = JSONArray()
        for (i in 0 until points.length()) {
            val p = points.getJSONObject(i)
            val x = p.getDouble("x").roundToInt(); val y = p.getDouble("y").roundToInt()
            val sx = at.x + x; val sy = at.y + y
            out.put(JSONObject().put("x", x).put("y", y).put("color", if (sx in 0 until bitmap.width && sy in 0 until bitmap.height) hex(bitmap.getPixel(sx, sy)) else JSONObject.NULL))
        }
        return JSONObject().put("pixels", out).put("ms", System.currentTimeMillis() - started)
    }

    /** As the Windows helper's wait: a pixel's colour, a region that changes, or one that is still. About 3 looks a second. */
    fun waitScreen(c: JSONObject): JSONObject {
        needAwake()
        val kind = c.getString("kind")
        val hwnd = c.optString("hwnd").ifEmpty { null }
        val timeout = c.optLong("timeoutMs", 30_000).coerceIn(0, 3_600_000)
        val interval = c.optLong("intervalMs", 30).coerceIn(0, 10_000)
        val tolerance = c.optInt("tolerance", if (kind == "pixel") 16 else 24)
        val threshold = c.optDouble("threshold", 0.01)
        val stableMs = c.optLong("stableMs", 500)
        val region = c.optJSONObject("region")?.let { Rect(it.getDouble("x").roundToInt(), it.getDouble("y").roundToInt(), (it.getDouble("x") + it.getDouble("width")).roundToInt(), (it.getDouble("y") + it.getDouble("height")).roundToInt()) }
        val started = System.currentTimeMillis()
        var polls = 0
        fun elapsed() = System.currentTimeMillis() - started
        if (kind == "pixel") {
            if (!c.has("x") || !c.has("y")) throw CommandRefused("kind pixel needs x and y.")
            val want = if (c.has("color")) c.getString("color").removePrefix("#").let { if (it.length == 3) it.map { ch -> "$ch$ch" }.joinToString("") else it }.toInt(16) else null
            val not = c.optBoolean("not")
            var first = 0; var now: Int
            while (true) {
                val bitmap = capture()
                val at = origin(hwnd)
                val sx = at.x + c.getDouble("x").roundToInt(); val sy = at.y + c.getDouble("y").roundToInt()
                if (sx !in 0 until bitmap.width || sy !in 0 until bitmap.height) throw CommandRefused("The point is outside the screen.")
                now = bitmap.getPixel(sx, sy)
                if (polls++ == 0) first = now
                var match = if (want != null) distance(now, want) <= tolerance else distance(now, first) > tolerance
                if (want != null && not) match = !match
                val ms = elapsed()
                if (match || ms >= timeout) return JSONObject().put("met", match).put("ms", ms).put("polls", polls).put("color", hex(now)).put("first", hex(first))
                if (interval > 0) Thread.sleep(interval)
            }
        }
        if (kind != "change" && kind != "stable") throw CommandRefused("kind is pixel, change, or stable.")
        var start: IntArray? = null; var last: IntArray? = null
        var lastChange = 0L; var share = 0.0
        while (true) {
            val bitmap = capture()
            val crop = area(hwnd, bitmap, region)
            val now = IntArray(crop.width() * crop.height()).also { bitmap.getPixels(it, 0, crop.width(), crop.left, crop.top, crop.width(), crop.height()) }
            polls++
            val ms = elapsed()
            var met = false
            if (start == null) { start = now; last = now; lastChange = ms }
            else if (kind == "change") { share = changed(start, now, tolerance); met = share > threshold }
            else {
                val moved = changed(last!!, now, tolerance)
                if (moved > threshold) { lastChange = ms; share = moved }
                met = ms - lastChange >= stableMs
                last = now
            }
            if (met || ms >= timeout) return JSONObject().put("met", met).put("ms", ms).put("polls", polls).put("changed", Math.round(share * 10000) / 10000.0)
                .apply { if (kind == "stable") put("stableSinceMs", lastChange) }
            if (interval > 0) Thread.sleep(interval)
        }
    }

    private fun changed(a: IntArray, b: IntArray, tolerance: Int): Double {
        if (a.size != b.size || a.isEmpty()) return 1.0
        var n = 0
        for (i in a.indices) if (a[i] != b[i] && distance(a[i], b[i]) > tolerance) n++
        return n.toDouble() / a.size
    }

    /** takeScreenshot, at most about 3 a second (Android's own limit), as a software bitmap. */
    internal fun capture(): Bitmap {
        synchronized(this) {
            val wait = 350 - (System.currentTimeMillis() - lastShot)
            if (wait > 0) Thread.sleep(wait)
            lastShot = System.currentTimeMillis()
        }
        var result: Bitmap? = null
        var error: Int? = null
        val done = CountDownLatch(1)
        takeScreenshot(Display.DEFAULT_DISPLAY, shots, object : TakeScreenshotCallback {
            override fun onSuccess(shot: ScreenshotResult) {
                val hardware = Bitmap.wrapHardwareBuffer(shot.hardwareBuffer, shot.colorSpace)
                result = hardware?.copy(Bitmap.Config.ARGB_8888, false)
                shot.hardwareBuffer.close()
                done.countDown()
            }
            override fun onFailure(code: Int) { error = code; done.countDown() }
        })
        if (!done.await(10, TimeUnit.SECONDS)) throw CommandRefused("The screenshot took too long.")
        return result ?: throw CommandRefused("Android refused the screenshot (error ${error ?: "?"}). A secure screen (a lock screen or a protected app) cannot be captured.")
    }

    // ---------------------------------------------------------------- input

    fun input(c: JSONObject): JSONObject {
        val action = c.getString("action")
        val origin = window(c.optString("hwnd").ifEmpty { null })?.let { Rect().also { r -> it.getBoundsInScreen(r) } } ?: Rect()
        val scale = c.optDouble("scale", 1.0).takeIf { it > 0 } ?: 1.0
        fun point(): Pair<Float, Float> {
            if (!c.has("x") || !c.has("y")) {
                if (action == "scroll") return (origin.centerX().takeIf { origin.width() > 0 } ?: (resources.displayMetrics.widthPixels / 2)).toFloat() to
                    (origin.centerY().takeIf { origin.height() > 0 } ?: (resources.displayMetrics.heightPixels / 2)).toFloat()
                throw CommandRefused("$action needs x and y (pixels in the screenshot).")
            }
            return (c.getDouble("x") / scale + origin.left).toFloat() to (c.getDouble("y") / scale + origin.top).toFloat()
        }
        val target = (if (c.has("x") && c.has("y")) point() else null)?.let { "${it.first.roundToInt()},${it.second.roundToInt()}" }
        when (action) {
            "click" -> point().let { (x, y) -> gesture(stroke(x, y, x, y, 0, 60)) }
            "doubleclick" -> point().let { (x, y) -> gesture(stroke(x, y, x, y, 0, 50), stroke(x, y, x, y, 150, 50)) }
            "rightclick" -> point().let { (x, y) -> gesture(stroke(x, y, x, y, 0, 800)) }
            "scroll" -> point().let { (x, y) ->
                // Like a mouse wheel: positive scrolls up (the finger moves down), negative scrolls down.
                val delta = c.optInt("delta", -3).coerceIn(-50, 50)
                val distance = (resources.displayMetrics.heightPixels / 8f) * minOf(kotlin.math.abs(delta), 6)
                val dy = if (delta > 0) distance else -distance
                val y2 = (y + dy).coerceIn(1f, resources.displayMetrics.heightPixels - 1f)
                gesture(stroke(x, y, x, y2, 0, 300))
            }
            "drag" -> {
                if (!c.has("x2") || !c.has("y2")) throw CommandRefused("drag needs x, y (start) and x2, y2 (end).")
                val (x1, y1) = point()
                val x2 = (c.getDouble("x2") / scale + origin.left).toFloat(); val y2 = (c.getDouble("y2") / scale + origin.top).toFloat()
                drag(x1, y1, x2, y2, c.optLong("durationMs", 300).coerceIn(1, 59_000), c.optLong("holdMs", 0).coerceIn(0, 10_000))
            }
            "type" -> typeText(c.optString("text"))
            "key" -> key(c.optString("key").lowercase())
            "restore" -> Unit
            else -> throw CommandRefused("Unknown input action $action.")
        }
        return JSONObject().put("mode", "gesture").put("action", action).apply { if (target != null) put("target", target) }
    }

    /** A swipe from one point to another over `duration` ms; with `hold`, the finger rests at the start first (a long press, then a drag). */
    private fun drag(x1: Float, y1: Float, x2: Float, y2: Float, duration: Long, hold: Long) {
        if (hold <= 0) return gesture(stroke(x1, y1, x2, y2, 0, duration), timeoutMs = duration + 5000)
        val press = GestureDescription.StrokeDescription(Path().apply { moveTo(x1, y1); lineTo(x1 + 0.5f, y1) }, 0, hold, true)
        gesture(press, timeoutMs = hold + 5000)
        gesture(press.continueStroke(Path().apply { moveTo(x1 + 0.5f, y1); lineTo(x2, y2) }, 0, duration, false), timeoutMs = duration + 5000)
    }

    private fun stroke(x1: Float, y1: Float, x2: Float, y2: Float, start: Long, duration: Long): GestureDescription.StrokeDescription {
        val path = Path().apply { moveTo(x1, y1); lineTo(x2, y2) }
        return GestureDescription.StrokeDescription(path, start, duration)
    }

    private fun gesture(vararg strokes: GestureDescription.StrokeDescription, timeoutMs: Long = 5000) {
        val builder = GestureDescription.Builder()
        strokes.forEach { builder.addStroke(it) }
        val done = CountDownLatch(1)
        var ok = false
        val sent = dispatchGesture(builder.build(), object : GestureResultCallback() {
            override fun onCompleted(g: GestureDescription?) { ok = true; done.countDown() }
            override fun onCancelled(g: GestureDescription?) { done.countDown() }
        }, null)
        if (!sent || !done.await(timeoutMs, TimeUnit.MILLISECONDS) || !ok) throw CommandRefused("Android did not perform the gesture.")
    }

    private fun focusedField(): AccessibilityNodeInfo =
        findFocus(AccessibilityNodeInfo.FOCUS_INPUT)?.takeIf { it.isEditable }
            ?: throw CommandRefused("No text field has the focus. Tap one first (click on it, or ui-act focus).")

    /** Android 13+: what a keyboard has, so text goes in at the cursor, in password fields too. Null without a field. */
    private fun connection(): InputMethod.AccessibilityInputConnection? =
        if (Build.VERSION.SDK_INT >= 33) inputMethod?.takeIf { it.currentInputStarted }?.currentInputConnection else null

    fun typeText(text: String) {
        if (text.isEmpty()) return
        connection()?.let { if (Build.VERSION.SDK_INT >= 33) it.commitText(text, 1, null); return }
        edit { t, start, end -> TextEdit.insert(t, start, end, text) }
    }

    /** Changes the focused field's text at its cursor, for Android versions without an input connection. */
    private fun edit(change: (String, Int, Int) -> TextEdit.Result) {
        val field = focusedField().apply { refresh() }
        val current = if (field.isShowingHintText) "" else field.text?.toString() ?: ""
        // A password field only shows dots: setting its text from them would replace the password.
        if (field.isPassword && current.isNotEmpty()) throw CommandRefused("Android does not show what is in a password field, so it can only be filled whole: clear it first, or use ui-act set.")
        val next = change(current, field.textSelectionStart, field.textSelectionEnd)
        setText(field, next.text)
        field.performAction(AccessibilityNodeInfo.ACTION_SET_SELECTION, Bundle().apply {
            putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_START_INT, next.cursor)
            putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_END_INT, next.cursor)
        })
    }

    private val heldKeys = HashSet<String>()
    @Synchronized fun releaseKeys() = heldKeys.clear()

    /** A key of the PC's keyboard, by its place (`KeyboardEvent.code`); `text`: it typed the character `key`. */
    @Synchronized fun physicalKey(code: String, key: String, down: Boolean, text: Boolean) {
        val modifier = code.startsWith("Control") || code.startsWith("Shift") || code.startsWith("Alt") || code.startsWith("Meta")
        if (modifier) { if (down) heldKeys += code else heldKeys -= code }
        if (!down || modifier) return
        if (text) return typeText(key)
        fun held(name: String) = heldKeys.any { it.startsWith(name) }
        if (code == "Escape") return key("back")
        val input = connection()
        if (input != null && Build.VERSION.SDK_INT >= 33) {
            if (held("Control")) {
                val menu = when (key.lowercase()) {
                    "a" -> android.R.id.selectAll; "c" -> android.R.id.copy; "x" -> android.R.id.cut; "v" -> android.R.id.paste
                    "z" -> if (held("Shift")) android.R.id.redo else android.R.id.undo
                    else -> null
                }
                if (menu != null) { input.performContextMenuAction(menu); return }
            }
            if (!held("Control") && editDirectly(input, code, held("Shift"))) return
            val keyCode = KEY_CODES[code] ?: return
            var meta = 0
            if (held("Shift")) meta = meta or KeyEvent.META_SHIFT_ON or KeyEvent.META_SHIFT_LEFT_ON
            if (held("Control")) meta = meta or KeyEvent.META_CTRL_ON or KeyEvent.META_CTRL_LEFT_ON
            val now = SystemClock.uptimeMillis()
            for (action in intArrayOf(KeyEvent.ACTION_DOWN, KeyEvent.ACTION_UP)) input.sendKeyEvent(KeyEvent(now, now, action, keyCode, 0, meta))
            // The app handles a key event later than text that is inserted: what is typed next must not overtake it.
            Thread.sleep(60)
            return
        }
        // No text field: the arrows and Enter move the focus, as a TV's remote does.
        val pad = if (Build.VERSION.SDK_INT >= 33) when (code) {
            "ArrowUp" -> GLOBAL_ACTION_DPAD_UP; "ArrowDown" -> GLOBAL_ACTION_DPAD_DOWN; "ArrowLeft" -> GLOBAL_ACTION_DPAD_LEFT
            "ArrowRight" -> GLOBAL_ACTION_DPAD_RIGHT; "Enter", "NumpadEnter" -> GLOBAL_ACTION_DPAD_CENTER; else -> null
        } else null
        if (pad != null) performGlobalAction(pad)
        else if (findFocus(AccessibilityNodeInfo.FOCUS_INPUT)?.isEditable == true) when (code) {
            "Backspace" -> key("backspace"); "Enter", "NumpadEnter" -> key("enter"); "Delete" -> edit(TextEdit::delete)
        }
    }

    private fun setText(node: AccessibilityNodeInfo, text: String) {
        val args = Bundle().apply { putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text) }
        if (!node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)) throw CommandRefused("The field did not take the text.")
    }

    /**
     * The keys that move the cursor or remove a character, done on the text itself: in order with what is typed, unlike
     * key events. False when the field does not tell its text (a game, a terminal): then a key event does it.
     */
    private fun editDirectly(input: InputMethod.AccessibilityInputConnection, code: String, shift: Boolean): Boolean {
        if (Build.VERSION.SDK_INT < 33 || code !in DIRECT) return false
        val around = input.getSurroundingText(1000, 1000, 0) ?: return false
        if (around.offset < 0) return false
        val text = around.text.toString()
        val anchor = around.selectionStart
        val cursor = around.selectionEnd
        val from = minOf(anchor, cursor)
        val to = maxOf(anchor, cursor)
        if (from < 0 || to > text.length) return false
        fun step(at: Int, by: Int) = if (by < 0 && at == 0 || by > 0 && at == text.length) at else text.offsetByCodePoints(at, by)
        when (code) {
            "Backspace", "Delete" -> {
                if (from != to) input.commitText("", 1, null)
                else if (code == "Backspace") input.deleteSurroundingText(from - step(from, -1), 0)
                else input.deleteSurroundingText(0, step(from, 1) - from)
            }
            else -> {
                val target = when {
                    code == "ArrowLeft" -> if (!shift && from != to) from else step(cursor, -1)
                    code == "ArrowRight" -> if (!shift && from != to) to else step(cursor, 1)
                    code == "Home" -> text.lastIndexOf('\n', cursor - 1) + 1
                    else -> text.indexOf('\n', cursor).let { if (it < 0) text.length else it }
                }
                input.setSelection(around.offset + (if (shift) anchor else target), around.offset + target)
            }
        }
        return true
    }

    fun key(key: String) {
        when (key) {
            "wake" -> return wake()
            "unlock" -> return unlock()
        }
        val global = when (key) {
            "back", "escape", "esc" -> GLOBAL_ACTION_BACK
            "home" -> GLOBAL_ACTION_HOME
            "recents", "apps", "tab" -> GLOBAL_ACTION_RECENTS
            "notifications" -> GLOBAL_ACTION_NOTIFICATIONS
            "quicksettings" -> GLOBAL_ACTION_QUICK_SETTINGS
            "lock", "power" -> GLOBAL_ACTION_LOCK_SCREEN
            "screenshot" -> GLOBAL_ACTION_TAKE_SCREENSHOT
            else -> null
        }
        if (global != null) { if (!performGlobalAction(global)) throw CommandRefused("Android refused the $key key."); return }
        when (key) {
            "enter", "return" -> {
                if (connection() != null) return physicalKey("Enter", "Enter", down = true, text = false)
                val field = focusedField()
                if (!field.performAction(AccessibilityAction.ACTION_IME_ENTER.id)) throw CommandRefused("The field did not take Enter.")
            }
            "backspace" -> if (connection() != null) physicalKey("Backspace", "Backspace", down = true, text = false) else edit(TextEdit::backspace)
            "delete", "del" -> if (connection() != null) physicalKey("Delete", "Delete", down = true, text = false) else edit(TextEdit::delete)
            "space" -> typeText(" ")
            "left", "right", "up", "down" -> physicalKey("Arrow" + key.replaceFirstChar { it.uppercase() }, "", down = true, text = false)
            else -> if (key.length == 1) typeText(key) else throw CommandRefused(
                "Key \"$key\" is not available on Android. Use wake, unlock, back, home, recents, notifications, quicksettings, lock, enter, backspace, delete, the arrows, or a single character.")
        }
    }

    // ---------------------------------------------------------------- UI tree

    private class Found(val node: AccessibilityNodeInfo, val id: String, val depth: Int)

    private fun rootOf(hwnd: String?): List<Pair<String, AccessibilityNodeInfo>> {
        val w = window(hwnd)
        if (w != null) return listOfNotNull(w.root?.let { w.id.toString() to it })
        return allWindows().mapNotNull { win -> win.root?.let { win.id.toString() to it } }
    }

    private fun walk(root: AccessibilityNodeInfo, limit: Int = 5000, visit: (Found) -> Boolean) {
        var count = 0
        fun go(node: AccessibilityNodeInfo, id: String, depth: Int): Boolean {
            if (++count > limit) return false
            if (!visit(Found(node, id, depth))) return false
            for (i in 0 until node.childCount) {
                val child = node.getChild(i) ?: continue
                if (!go(child, "$id.$i", depth + 1)) return false
            }
            return true
        }
        go(root, "0", 0)
    }

    private fun interesting(n: AccessibilityNodeInfo) = n.isClickable || n.isLongClickable || n.isEditable || n.isCheckable || n.isScrollable ||
        !n.text.isNullOrBlank() || !n.contentDescription.isNullOrBlank()

    private fun element(f: Found, withDepth: Boolean = true): JSONObject {
        val n = f.node
        val r = Rect().also { n.getBoundsInScreen(it) }
        val o = JSONObject().put("id", f.id).put("type", n.className?.toString()?.substringAfterLast('.') ?: "View")
        if (withDepth) o.put("depth", f.depth)
        val name = n.text?.toString()?.takeIf { it.isNotBlank() && !n.isEditable } ?: n.contentDescription?.toString()?.takeIf { it.isNotBlank() }
            ?: n.hintText?.toString()?.takeIf { it.isNotBlank() }
        if (name != null) o.put("name", name.take(500))
        n.viewIdResourceName?.let { o.put("automationId", it) }
        o.put("x", r.left).put("y", r.top).put("w", r.width()).put("h", r.height())
        if (!n.isEnabled) o.put("enabled", false)
        if (!n.isVisibleToUser) o.put("offscreen", true)
        if (n.isFocused) o.put("focused", true)
        if (n.isEditable) o.put("value", if (n.isShowingHintText) "" else n.text?.toString() ?: "")
        if (n.isCheckable) o.put("toggled", if (n.isChecked) "on" else "off")
        if (n.isSelected) o.put("selected", true)
        if (n.isPassword) o.put("password", true)
        val actions = JSONArray()
        val ids = n.actionList.map { it.id }.toSet()
        if (n.isClickable || AccessibilityNodeInfo.ACTION_CLICK in ids) actions.put("invoke")
        if (n.isCheckable) actions.put("toggle")
        if (n.isEditable) actions.put("set")
        if (AccessibilityNodeInfo.ACTION_EXPAND in ids) actions.put("expand")
        if (AccessibilityNodeInfo.ACTION_COLLAPSE in ids) actions.put("collapse")
        if (AccessibilityNodeInfo.ACTION_SELECT in ids && n.collectionItemInfo != null) actions.put("select")
        if (n.isScrollable) actions.put("scroll")
        if (n.isLongClickable) actions.put("longpress")
        if (actions.length() > 0) o.put("actions", actions)
        return o
    }

    fun tree(hwnd: String, max: Int, depth: Int?, filter: String): JSONObject {
        val roots = rootOf(hwnd)
        if (roots.isEmpty()) throw CommandRefused("Window $hwnd has no content to read.")
        val out = JSONArray()
        var visited = 0
        var truncated = false
        walk(roots.first().second) { f ->
            visited++
            if (depth != null && f.depth > depth) return@walk true
            if (filter == "all" || interesting(f.node)) {
                if (out.length() >= max) { truncated = true; return@walk false }
                out.put(element(f))
            }
            true
        }
        return JSONObject().put("elements", out).put("visited", visited).put("truncated", truncated)
    }

    /** One control: by `id` (a path from ui-tree), else name (exact, else contained; any case), type, automationId, index. */
    private fun find(c: JSONObject): Found? {
        val id = c.optString("id").ifEmpty { null }
        val name = c.optString("name").ifEmpty { null }?.lowercase()
        val type = c.optString("type").ifEmpty { null }?.lowercase()
        val automationId = c.optString("automationId").ifEmpty { null }
        val index = c.optInt("index", 0)
        for ((_, root) in rootOf(c.optString("hwnd").ifEmpty { null })) {
            if (id != null) {
                var node: AccessibilityNodeInfo? = root
                for (part in id.split('.').drop(1)) node = node?.getChild(part.toIntOrNull() ?: return null)
                if (node != null) return Found(node, id, id.count { it == '.' })
                continue
            }
            val exact = ArrayList<Found>()
            val partial = ArrayList<Found>()
            walk(root) { f ->
                val n = f.node
                val label = listOfNotNull(n.text?.toString(), n.contentDescription?.toString(), n.hintText?.toString()).map { it.lowercase() }
                val typeOk = type == null || n.className?.toString()?.substringAfterLast('.')?.lowercase()?.let { it == type || it.endsWith(type) } == true
                val idOk = automationId == null || n.viewIdResourceName == automationId || n.viewIdResourceName?.endsWith("/$automationId") == true
                if (typeOk && idOk) {
                    if (name == null || label.any { it == name }) exact += f
                    else if (label.any { it.contains(name) }) partial += f
                }
                true
            }
            val list = if (exact.isNotEmpty()) exact else partial
            if (index < list.size) return list[index]
        }
        return null
    }

    fun act(c: JSONObject): JSONObject {
        val action = c.getString("action")
        val f = find(c) ?: throw CommandRefused("No control matches (${listOf("id", "name", "type", "automationId").filter { c.has(it) }.joinToString { "$it ${c.get(it)}" }}).")
        val n = f.node
        // Android acts only on what the user could see: bring an off-screen control into view first.
        if (action in setOf("invoke", "click", "toggle", "select", "set", "focus") && !n.isVisibleToUser) {
            n.performAction(AccessibilityAction.ACTION_SHOW_ON_SCREEN.id)
            Thread.sleep(350)
            n.refresh()
        }
        fun clickable(): AccessibilityNodeInfo {
            var p: AccessibilityNodeInfo? = n
            while (p != null && !p.isClickable) p = p.parent
            return p ?: n
        }
        val how = when (action) {
            "invoke" -> if (clickable().performAction(AccessibilityNodeInfo.ACTION_CLICK)) "click action" else throw CommandRefused("The control did not take the click.")
            "click" -> { val r = Rect().also { n.getBoundsInScreen(it) }; gesture(stroke(r.exactCenterX(), r.exactCenterY(), r.exactCenterX(), r.exactCenterY(), 0, 60)); "tap at its middle" }
            "toggle" -> {
                val want = c.optString("state").ifEmpty { null }
                if (want != null && (n.isChecked == (want == "on"))) "already ${want}"
                else if (clickable().performAction(AccessibilityNodeInfo.ACTION_CLICK)) "click action" else throw CommandRefused("The control did not toggle.")
            }
            "set" -> { if (!n.isEditable) throw CommandRefused("That control is not a text field."); setText(n, c.optString("value")); "set text action" }
            "focus" -> if (n.performAction(AccessibilityNodeInfo.ACTION_FOCUS) || n.performAction(AccessibilityNodeInfo.ACTION_ACCESSIBILITY_FOCUS)) "focus action" else throw CommandRefused("The control did not take the focus.")
            "expand" -> if (n.performAction(AccessibilityNodeInfo.ACTION_EXPAND)) "expand action" else throw CommandRefused("The control did not expand.")
            "collapse" -> if (n.performAction(AccessibilityNodeInfo.ACTION_COLLAPSE)) "collapse action" else throw CommandRefused("The control did not collapse.")
            "select" -> if (n.performAction(AccessibilityNodeInfo.ACTION_SELECT) || clickable().performAction(AccessibilityNodeInfo.ACTION_CLICK)) "select action" else throw CommandRefused("The control was not selected.")
            "scrollinto" -> if (n.performAction(AccessibilityAction.ACTION_SHOW_ON_SCREEN.id)) "show on screen action" else "already on screen"
            "read" -> "read"
            else -> throw CommandRefused("Unknown action $action.")
        }
        // Afterwards: the control as it is now, or `gone` when the app replaced it (re-read the tree then).
        if (action != "read") Thread.sleep(150)
        val alive = action == "read" || runCatching { n.refresh() }.getOrDefault(false)
        val element = if (alive) element(Found(n, f.id, f.depth), false) else JSONObject().put("id", f.id).put("gone", true)
        return JSONObject().put("action", action).put("how", how).put("element", element)
    }

    // ---------------------------------------------------------------- text and waiting

    /** The text on screen with positions: each labeled node is a line; words get proportional boxes. */
    fun text(hwnd: String?): JSONObject {
        val lines = JSONArray()
        val all = StringBuilder()
        for ((_, root) in rootOf(hwnd)) walk(root) { f ->
            val n = f.node
            val t = (n.text ?: n.contentDescription)?.toString()?.trim()
            if (!t.isNullOrEmpty() && n.isVisibleToUser && !n.isPassword) {
                val r = Rect().also { n.getBoundsInScreen(it) }
                val words = JSONArray()
                val parts = t.split(Regex("\\s+"))
                var at = 0
                for (w in parts) {
                    val start = t.indexOf(w, at); at = start + w.length
                    val x0 = r.left + r.width() * start / maxOf(1, t.length)
                    words.put(JSONObject().put("text", w).put("x", x0).put("y", r.top).put("w", r.width() * w.length / maxOf(1, t.length)).put("h", r.height()))
                }
                lines.put(JSONObject().put("text", t).put("x", r.left).put("y", r.top).put("w", r.width()).put("h", r.height()).put("words", words))
                all.append(t).append('\n')
            }
            true
        }
        val origin = window(hwnd)?.let { Rect().also { r -> it.getBoundsInScreen(r) } } ?: Rect()
        return JSONObject().put("text", all.toString()).put("lines", lines).put("originX", origin.left).put("originY", origin.top).put("engine", "accessibility")
    }

    fun waitFor(c: JSONObject): JSONObject {
        val kind = c.getString("kind")
        val gone = c.optBoolean("gone")
        val timeout = c.optInt("timeoutSec", 30).coerceIn(1, 3600)
        val started = System.currentTimeMillis()
        while (true) {
            val found: Any? = when (kind) {
                "window" -> {
                    val title = c.optString("title").lowercase()
                    listWindows().getJSONArray("windows").let { a -> (0 until a.length()).map { a.getJSONObject(it) } }
                        .firstOrNull { it.getString("title").lowercase().contains(title) || it.getString("process").lowercase().contains(title) }
                }
                "element" -> find(c)?.let { element(it, false) }
                "text" -> {
                    val want = c.optString("text").lowercase()
                    text(c.optString("hwnd").ifEmpty { null }).getJSONArray("lines").let { a -> (0 until a.length()).map { a.getJSONObject(it) } }
                        .firstOrNull { it.getString("text").lowercase().contains(want) }?.let { JSONObject().put("text", it.getString("text")).put("x", it.getInt("x")).put("y", it.getInt("y")) }
                }
                else -> throw CommandRefused("Unknown wait kind $kind.")
            }
            val seconds = (System.currentTimeMillis() - started) / 1000.0
            if ((found != null) != gone) return JSONObject().put("met", true).put("seconds", seconds).apply { if (found != null) put("found", found) }
            if (seconds >= timeout) return JSONObject().put("met", false).put("seconds", seconds)
            Thread.sleep(300)
        }
    }

    companion object {
        @Volatile var instance: ScreenService? = null
        private var announced = false
        private val DIRECT = setOf("Backspace", "Delete", "ArrowLeft", "ArrowRight", "Home", "End")
        private val KEY_CODES = mapOf(
            "Enter" to KeyEvent.KEYCODE_ENTER, "NumpadEnter" to KeyEvent.KEYCODE_ENTER, "Backspace" to KeyEvent.KEYCODE_DEL, "Delete" to KeyEvent.KEYCODE_FORWARD_DEL,
            "Tab" to KeyEvent.KEYCODE_TAB, "ArrowLeft" to KeyEvent.KEYCODE_DPAD_LEFT, "ArrowRight" to KeyEvent.KEYCODE_DPAD_RIGHT,
            "ArrowUp" to KeyEvent.KEYCODE_DPAD_UP, "ArrowDown" to KeyEvent.KEYCODE_DPAD_DOWN, "Home" to KeyEvent.KEYCODE_MOVE_HOME,
            "End" to KeyEvent.KEYCODE_MOVE_END, "PageUp" to KeyEvent.KEYCODE_PAGE_UP, "PageDown" to KeyEvent.KEYCODE_PAGE_DOWN, "Insert" to KeyEvent.KEYCODE_INSERT,
        )
    }
}

/** Whether the screen is on, locked, and how large, whichever accessibility service is bound just now. */
class ScreenState(private val context: Context) {
    val awake: Boolean get() = context.getSystemService(PowerManager::class.java).isInteractive
    val locked: Boolean get() = context.getSystemService(KeyguardManager::class.java).isKeyguardLocked
    /** A PIN, pattern, or password protects the lock screen: only a person who knows it gets past. */
    val hasPin: Boolean get() = context.getSystemService(KeyguardManager::class.java).isDeviceSecure

    /** The whole screen's size as it is turned now. */
    fun size(): Point = Point().also {
        @Suppress("DEPRECATION") context.getSystemService(DisplayManager::class.java).getDisplay(Display.DEFAULT_DISPLAY).getRealSize(it)
    }
}

/** Asks Android to take a lock screen without a PIN away, then closes. Nothing to see. */
class UnlockActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setShowWhenLocked(true)
        getSystemService(KeyguardManager::class.java).requestDismissKeyguard(this, null)
        window.decorView.postDelayed({ finish() }, 1500)
    }
}
