package app.wlink.companion

import app.wlink.link.*

import android.app.Activity
import android.app.AlertDialog
import android.app.KeyguardManager
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.hardware.biometrics.BiometricManager
import android.hardware.biometrics.BiometricPrompt
import android.os.Bundle
import android.os.CancellationSignal
import android.os.Handler
import android.os.Looper
import android.text.InputType
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import java.util.concurrent.Executors

/** Colors from res/values/colors.xml, as ints (the views are built in code). */
object Colors {
    const val PAGE = 0xFF1C1C1C.toInt()
    const val CARD = 0xFF2B2B2B.toInt()
    const val LINE = 0xFF3A3A3A.toInt()
    const val TEXT = 0xFFFFFFFF.toInt()
    const val MUTED = 0xFFA6A6A6.toInt()
    const val ACCENT = 0xFF4CC2FF.toInt()
    const val ON_ACCENT = 0xFF003A5C.toInt()
    const val GOOD = 0xFF6CCB5F.toInt()
    const val BAD = 0xFFFF99A4.toInt()
    const val WARN = 0xFFFCE100.toInt()
}

/** Everything the screens share: the phone's identity and its link to nodes. */
object App {
    @Volatile private var client: NodeClient? = null
    fun client(activity: android.content.Context): NodeClient = client ?: synchronized(this) {
        client ?: NodeClient(Identity.get(activity.applicationContext)).also { client = it }
    }
    /** Network calls run here, never on the screen's thread. */
    val work = Executors.newFixedThreadPool(6)
}

/**
 * A screen: dark, secure (no screenshots or previews of job output in Recents), built in code from a few helpers.
 * No AndroidX, no layouts: the app stays small and has little to update.
 */
abstract class Screen : Activity() {
    protected val main = Handler(Looper.getMainLooper())
    protected lateinit var body: LinearLayout
    private var visible = false

    protected fun dp(value: Int): Int = TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, value.toFloat(), resources.displayMetrics).toInt()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // No screenshots, screen recording, or Recents previews of node details and job output. (Debug builds allow
        // them, for development screenshots; the release build is the one to use.)
        if (!BuildConfig.DEBUG) window.setFlags(WindowManager.LayoutParams.FLAG_SECURE, WindowManager.LayoutParams.FLAG_SECURE)
        body = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(16), dp(12), dp(16), dp(24))
        }
        val scroll = ScrollView(this).apply {
            setBackgroundColor(Colors.PAGE)
            isFillViewport = true
            addView(body)
            fitsSystemWindows = true
        }
        setContentView(scroll)
    }

    override fun onResume() {
        super.onResume()
        visible = true
        refresh()
    }

    override fun onPause() {
        super.onPause()
        visible = false
    }

    /** Called when the screen shows, and by `every` while it stays visible. */
    open fun refresh() {}

    /** Repeats `refresh` every `ms` while the screen is visible. */
    protected fun every(ms: Long) {
        main.postDelayed(object : Runnable {
            override fun run() {
                if (visible) refresh()
                if (!isFinishing && !isDestroyed) main.postDelayed(this, ms)
            }
        }, ms)
    }

    /** Runs `work` off the screen's thread, then `done` on it (with the result, or the error's message). */
    protected fun <T> background(work: () -> T, done: (Result<T>) -> Unit) {
        App.work.execute {
            val result = runCatching(work)
            main.post { if (!isFinishing && !isDestroyed) done(result) }
        }
    }

    protected fun message(error: Throwable): String = (error as? WLinkException)?.message ?: error.message ?: error.javaClass.simpleName

    protected fun toast(text: String) = Toast.makeText(this, text, Toast.LENGTH_LONG).show()

    // ---- views ----

    protected fun header(title: String, subtitle: String? = null, back: Boolean = true, actions: List<Pair<String, () -> Unit>> = emptyList()): View {
        val row = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(0, dp(4), 0, dp(12))
        }
        if (back) row.addView(flat("‹") { finish() }.apply { textSize = 26f; minWidth = dp(40) })
        val titles = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        titles.addView(TextView(this).apply { text = title; textSize = 24f; setTextColor(Colors.TEXT); typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL) })
        if (subtitle != null) titles.addView(muted(subtitle))
        row.addView(titles, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
        for ((label, action) in actions) row.addView(flat(label, action))
        return row
    }

    protected fun card(title: String?, vararg children: View?): LinearLayout = LinearLayout(this).apply {
        orientation = LinearLayout.VERTICAL
        background = GradientDrawable().apply { setColor(Colors.CARD); cornerRadius = dp(10).toFloat(); setStroke(1, Colors.LINE) }
        setPadding(dp(14), dp(12), dp(14), dp(14))
        layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { bottomMargin = dp(12) }
        if (title != null) addView(TextView(context).apply {
            text = title; textSize = 16f; setTextColor(Colors.TEXT)
            typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
            setPadding(0, 0, 0, dp(6))
        })
        children.filterNotNull().forEach { addView(it) }
    }

    protected fun text(value: String, size: Float = 15f, color: Int = Colors.TEXT): TextView = TextView(this).apply {
        text = value; textSize = size; setTextColor(color); setLineSpacing(0f, 1.1f)
    }

    protected fun muted(value: String): TextView = text(value, 13f, Colors.MUTED)

    protected fun error(value: String): TextView = text(value, 14f, Colors.BAD).apply { setPadding(0, dp(4), 0, dp(4)) }

    protected fun mono(value: String): TextView = text(value, 12f, Colors.TEXT).apply { typeface = Typeface.MONOSPACE; setTextIsSelectable(true) }

    /** A label on the left and a value on the right. */
    protected fun row(label: String, value: String, color: Int = Colors.TEXT): View = LinearLayout(this).apply {
        orientation = LinearLayout.HORIZONTAL
        setPadding(0, dp(3), 0, dp(3))
        addView(text(label, 14f, Colors.MUTED), LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
        addView(text(value, 14f, color).apply { gravity = Gravity.END }, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1.4f))
    }

    protected fun pill(value: String, color: Int): TextView = text(value, 12f, color).apply {
        background = GradientDrawable().apply { setStroke(dp(1), color); cornerRadius = dp(12).toFloat() }
        setPadding(dp(10), dp(3), dp(10), dp(3))
    }

    protected fun button(label: String, primary: Boolean = false, danger: Boolean = false, action: () -> Unit): Button = Button(this).apply {
        text = label
        isAllCaps = false
        textSize = 15f
        setTextColor(if (primary) Colors.ON_ACCENT else if (danger) Colors.BAD else Colors.TEXT)
        background = GradientDrawable().apply {
            setColor(if (primary) Colors.ACCENT else 0xFF353535.toInt())
            cornerRadius = dp(8).toFloat()
            if (!primary) setStroke(1, Colors.LINE)
        }
        minHeight = dp(44)
        setPadding(dp(14), 0, dp(14), 0)
        setOnClickListener { action() }
        layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = dp(8) }
    }

    protected fun flat(label: String, action: () -> Unit): TextView = TextView(this).apply {
        text = label; textSize = 15f; setTextColor(Colors.ACCENT)
        setPadding(dp(10), dp(8), dp(10), dp(8))
        setOnClickListener { action() }
    }

    protected fun field(hint: String, value: String = "", numeric: Boolean = false, code: Boolean = false): EditText = EditText(this).apply {
        setText(value)
        this.hint = hint
        setHintTextColor(0xFF7A7A7A.toInt())
        setTextColor(Colors.TEXT)
        textSize = 16f
        isSingleLine = !code
        inputType = when {
            numeric -> InputType.TYPE_CLASS_NUMBER
            code -> InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_MULTI_LINE or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
            else -> InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS or InputType.TYPE_TEXT_VARIATION_URI
        }
        if (code) typeface = Typeface.MONOSPACE
        background = GradientDrawable().apply { setColor(0xFF232323.toInt()); cornerRadius = dp(6).toFloat(); setStroke(1, Colors.LINE) }
        setPadding(dp(12), dp(10), dp(12), dp(10))
        layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = dp(6) }
    }

    protected fun label(value: String): TextView = muted(value).apply { setPadding(0, dp(10), 0, 0) }

    protected fun show(vararg views: View?) {
        body.removeAllViews()
        views.filterNotNull().forEach { body.addView(it) }
    }

    /**
     * Asks for the fingerprint, face, or screen lock before something that acts on a node (Settings: "Confirm node
     * actions"). Without a screen lock on the phone, a plain dialog asks instead.
     */
    protected fun confirm(title: String, detail: String, action: () -> Unit) {
        val settings = Store.settings(this)
        val keyguard = getSystemService(KeyguardManager::class.java)
        if (!settings.confirm || !keyguard.isDeviceSecure) {
            AlertDialog.Builder(this).setTitle(title).setMessage(detail)
                .setPositiveButton("Continue") { _, _ -> action() }
                .setNegativeButton("Cancel", null).show()
            return
        }
        val prompt = BiometricPrompt.Builder(this)
            .setTitle(title)
            .setDescription(detail)
            .setAllowedAuthenticators(BiometricManager.Authenticators.BIOMETRIC_STRONG or BiometricManager.Authenticators.DEVICE_CREDENTIAL)
            .build()
        prompt.authenticate(CancellationSignal(), mainExecutor, object : BiometricPrompt.AuthenticationCallback() {
            override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult?) = action()
        })
    }
}
