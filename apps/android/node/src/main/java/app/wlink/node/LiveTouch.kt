package app.wlink.node

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.graphics.Path
import android.os.Handler
import android.os.HandlerThread

/**
 * A mouse on another PC as a finger on this screen, as it moves: one long gesture sent in short pieces, each
 * continuing the last (StrokeDescription.continueStroke). Android takes one piece at a time, so the newest position
 * waits until the piece before it is done. Positions are 0 to 1 across and down the screen.
 */
class LiveTouch(private val screen: ScreenState) {
    private val worker = HandlerThread("live-touch").apply { start() }
    private val handler = Handler(worker.looper)

    private var stroke: GestureDescription.StrokeDescription? = null
    /** Where the finger is, and where it should go next. */
    private var x = 0f
    private var y = 0f
    private var toX = 0f
    private var toY = 0f
    private var held = false
    private var lifting = false
    private var running = false
    /** What to do once the finger is up: a tap can follow another before Android finished the first. */
    private val next = ArrayDeque<() -> Unit>()

    private fun px(n: Double) = (n * screen.size().x).toFloat().coerceIn(0f, screen.size().x - 1f)
    private fun py(n: Double) = (n * screen.size().y).toFloat().coerceIn(0f, screen.size().y - 1f)

    fun down(nx: Double, ny: Double) = later {
        whenFree {
            held = true; lifting = false; stroke = null
            x = px(nx); y = py(ny); toX = x; toY = y
            piece()
        }
    }

    fun move(nx: Double, ny: Double) = later {
        if (held && !lifting) { toX = px(nx); toY = py(ny); if (!running) piece() }
    }

    fun up(nx: Double, ny: Double) = later {
        // The press itself may still be waiting for the gesture before it.
        val lift = { if (held) { toX = px(nx); toY = py(ny); lifting = true; if (!running) piece() } }
        if (next.isEmpty()) lift() else next.addLast(lift)
    }

    fun longPress(nx: Double, ny: Double) = later { whenFree { single(px(nx), py(ny), px(nx), py(ny), 700) } }

    private var wheelX = 0.0
    private var wheelY = 0.0
    private var wheelQueued = false

    /** Wheel steps as short swipes; steps that come during a swipe are added up for the next one. */
    fun wheel(dx: Double, dy: Double, nx: Double, ny: Double) = later {
        wheelX += dx; wheelY += dy
        if (wheelQueued) return@later
        wheelQueued = true
        whenFree {
            wheelQueued = false
            val size = screen.size()
            val stepX = (wheelX.coerceIn(-5.0, 5.0) * size.x / 8).toFloat()
            val stepY = (wheelY.coerceIn(-5.0, 5.0) * size.y / 8).toFloat()
            wheelX = 0.0; wheelY = 0.0
            // Scrolling up moves the finger down; scrolling right moves it left. Clear of the edges' system gestures.
            val x1 = px(nx).coerceIn(size.x * 0.1f, size.x * 0.9f)
            val y1 = py(ny).coerceIn(size.y * 0.15f, size.y * 0.85f)
            single(x1, y1, (x1 - stepX).coerceIn(1f, size.x - 2f), (y1 + stepY).coerceIn(size.y * 0.05f, size.y * 0.95f), 180)
        }
    }

    /** Lifts the finger wherever it is (the PC's window lost the focus). */
    fun cancel() = later { if (held) { lifting = true; if (!running) piece() } }

    fun stop() {
        cancel()
        handler.postDelayed({ worker.quitSafely() }, 500)
    }

    private fun later(run: () -> Unit) { handler.post { runCatching(run) } }

    private fun whenFree(run: () -> Unit) { if (held || running) next.addLast(run) else run() }

    private fun single(x1: Float, y1: Float, x2: Float, y2: Float, ms: Long) {
        running = true
        send(GestureDescription.StrokeDescription(Path().apply { moveTo(x1, y1); lineTo(x2, y2) }, 0, ms)) { finished() }
    }

    private fun finished() {
        running = false; held = false; lifting = false; stroke = null
        while (!held && !running && next.isNotEmpty()) next.removeFirst()()
    }

    /** The next piece: from where the finger is to where it should be, keeping it down unless it is lifted. */
    private fun piece() {
        running = true
        val last = lifting
        val path = Path().apply { moveTo(x, y); lineTo(toX, toY) }
        val current = stroke
        val part = if (current == null) GestureDescription.StrokeDescription(path, 0, 20, !last) else current.continueStroke(path, 0, 20, !last)
        x = toX; y = toY
        stroke = part
        send(part) { ok ->
            running = false
            when {
                // Android canceled it (another gesture, or a touch on the device): the finger is up.
                !ok || last -> finished()
                lifting || toX != x || toY != y -> piece()
                // Held still: nothing to send until it moves or lifts.
            }
        }
    }

    private fun send(stroke: GestureDescription.StrokeDescription, then: (Boolean) -> Unit) {
        val sent = runCatching {
            ScreenService.instance!!.dispatchGesture(GestureDescription.Builder().addStroke(stroke).build(), object : AccessibilityService.GestureResultCallback() {
                override fun onCompleted(g: GestureDescription?) = then(true)
                override fun onCancelled(g: GestureDescription?) = then(false)
            }, handler)
        }.getOrDefault(false)
        if (!sent) handler.post { then(false) }
    }
}
