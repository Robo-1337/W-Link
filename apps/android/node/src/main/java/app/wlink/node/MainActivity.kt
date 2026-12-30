package app.wlink.node

import android.app.Activity
import android.app.AlertDialog
import android.content.Intent
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.provider.Settings
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.widget.Button
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.Switch
import android.widget.TextView
import app.wlink.link.Identity
import java.text.DateFormat
import java.util.Date
import java.util.concurrent.Executors

/**
 * The node's one screen, in the companion's style (built in code, no libraries): on/off, pairing, switches, the
 * ADB bridge, paired devices, Stop all, and the log.
 */
class MainActivity : Activity() {
    private val main = Handler(Looper.getMainLooper())
    private val work = Executors.newSingleThreadExecutor()
    private lateinit var body: LinearLayout
    private var visible = false
    private val node by lazy { Node.get(this) }
    private val listener: () -> Unit = { main.post { if (visible) render() } }

    private fun dp(v: Int) = TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v.toFloat(), resources.displayMetrics).toInt()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // The pairing code must not show in Recents or in screenshots of release builds.
        if (!BuildConfig.DEBUG) window.setFlags(WindowManager.LayoutParams.FLAG_SECURE, WindowManager.LayoutParams.FLAG_SECURE)
        body = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(dp(16), dp(12), dp(16), dp(24)) }
        setContentView(ScrollView(this).apply { setBackgroundColor(PAGE); isFillViewport = true; fitsSystemWindows = true; addView(body) })
        if (android.os.Build.VERSION.SDK_INT >= 33 && checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) != android.content.pm.PackageManager.PERMISSION_GRANTED)
            requestPermissions(arrayOf(android.Manifest.permission.POST_NOTIFICATIONS), 1)
    }

    override fun onResume() {
        super.onResume()
        visible = true
        node.state.onChange(listener)
        render()
        tick()
        if (node.state.switches.maxFileMB == null) askFileLimit()
    }

    override fun onPause() {
        super.onPause()
        visible = false
        node.state.removeListener(listener)
    }

    private var asking = false

    /** How large files may be: asked once when the app opens, and with Change. Until then there is no limit. */
    private fun askFileLimit() {
        if (asking) return
        asking = true
        val now = node.state.switches.maxFileMB ?: 0.0
        val field = android.widget.EditText(this).apply {
            inputType = android.text.InputType.TYPE_CLASS_NUMBER or android.text.InputType.TYPE_NUMBER_FLAG_DECIMAL
            hint = "Largest file in MB"
            if (now > 0) setText(java.math.BigDecimal(now).setScale(3, java.math.RoundingMode.HALF_UP).stripTrailingZeros().toPlainString())
        }
        fun save(megabytes: Double) { node.setSwitches(node.state.switches.copy(maxFileMB = megabytes)); render() }
        AlertDialog.Builder(this).setTitle("Largest file")
            .setMessage("How large may files be that go over the network? W-Link has no limit of its own. For a limit, give a number of MB (1024 MB is 1 GB).")
            .setView(LinearLayout(this).apply { setPadding(dp(20), 0, dp(20), 0); addView(field, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)) })
            .setPositiveButton("Set limit") { _, _ -> field.text.toString().replace(',', '.').toDoubleOrNull()?.takeIf { it > 0 && it.isFinite() }?.let(::save) }
            .setNegativeButton("No limit") { _, _ -> save(0.0) }
            .setOnDismissListener { asking = false }
            .show()
    }

    /** Re-renders every 2 s while visible: the pairing countdown, ADB ports, and the server state. */
    private fun tick() {
        main.postDelayed({ if (visible) { render(); tick() } }, 2000)
    }

    private fun render() {
        // The ADB status runs getprop and port probes: off the main thread, then the screen is built.
        work.execute {
            val adb = node.adb
            val facts = AdbFacts(adb.developerOptions, adb.wirelessDebugging, adb.tlsPort(), adb.pairingPort(), adb.tcpPort(), adb.canToggle)
            main.post { if (!isFinishing && !isDestroyed) build(facts) }
        }
    }

    private data class AdbFacts(val developer: Boolean, val wireless: Boolean, val tls: Int?, val pairing: Int?, val tcp: Int?, val canToggle: Boolean)

    private var shown: String? = null
    private var logView: TextView? = null

    /** The log changes often: only its text is replaced, so the rest of the screen (and its UI tree) stays put. */
    private fun showLog() {
        val log = node.state.recentLog().take(30)
        val text = if (log.isEmpty()) "Nothing yet." else log.joinToString("\n")
        logView?.let { if (it.text.toString() != text) it.text = text }
    }

    private fun build(adb: AdbFacts) {
        // Rebuild only when something shown changed (the views are rebuilt whole; keeps the UI idle and the scroll still).
        val pairingNow = node.pairing.status()
        val signature = listOf(adb, node.running, node.state.switches, Discovery.lanAddresses(), pairingNow?.first,
            pairingNow?.let { (it.second - System.currentTimeMillis()) / 1000 }, pairingNow?.third,
            node.state.devices().map { it.fingerprint },
            getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(packageName), ScreenService.instance != null, node.live.list().map { it.id }, node.updates.possible, Projection.granted(this)).toString()
        if (signature == shown) { showLog(); return }
        shown = signature
        val identity = Identity.get(applicationContext)
        val running = node.running
        val s = node.state.switches
        val addresses = Discovery.lanAddresses()
        body.removeAllViews()

        body.addView(title("W-Link Node", "${identity.name} · ${identity.shortFingerprint}"))

        // ---- on / off
        body.addView(card(null,
            LinearLayout(this).apply {
                orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL
                addView(text(if (running) "Node is on" else "Node is off", 18f, if (running) GOOD else MUTED), LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
                addView(Switch(context).apply {
                    isChecked = running
                    setOnCheckedChangeListener { _, on -> if (on) NodeService.start(this@MainActivity) else NodeService.stop(this@MainActivity); main.postDelayed({ render() }, 600) }
                })
            },
            muted(if (addresses.isEmpty()) "No network. Connect Wi-Fi or Ethernet." else addresses.joinToString("\n") { "$it:${NodeServer.DEFAULT_PORT}" }),
        ))

        // ---- pairing
        val pairing = node.pairing.status()
        body.addView(card("Pair a device",
            if (pairing != null) TextView(this).apply {
                text = pairing.first.chunked(3).joinToString(" ")
                textSize = 44f; setTextColor(ACCENT); typeface = Typeface.MONOSPACE; gravity = Gravity.CENTER
                setPadding(0, dp(6), 0, dp(2))
            } else null,
            if (pairing != null) muted("In W-Link on the PC (or the phone companion): Add a node, pick this device, type the code. " +
                "${((pairing.second - System.currentTimeMillis()) / 1000).coerceAtLeast(0)} s left, ${pairing.third} attempt(s).").apply { gravity = Gravity.CENTER }
            else muted(if (running) "Shows a 6-digit code for 2 minutes. Only someone who sees this screen can pair." else "Turn the node on first."),
            if (pairing != null) button("Cancel") { node.pairing.close(); render() }
            else button("Pair a device", primary = true) { if (running) { node.pairing.open(); node.state.log("Pairing opened on this device"); render() } }.apply { isEnabled = running },
        ))

        // ---- ADB bridge
        val adbLines = mutableListOf<View>()
        adbLines += row("Developer options", if (adb.developer) "on" else "off", if (adb.developer) GOOD else WARN)
        adbLines += row("Wireless debugging", when { adb.tls != null -> "on, port ${adb.tls}"; adb.wireless -> "on (port not found yet)"; else -> "off" }, if (adb.tls != null) GOOD else WARN)
        if (adb.pairing != null) adbLines += row("ADB pairing port", adb.pairing.toString(), ACCENT)
        if (adb.tcp != null) adbLines += row("adb tcpip", "port ${adb.tcp}", GOOD)
        adbLines += toggle("Allow port forwarding (ADB bridge)", "Paired PCs can reach this device's adb and other local ports, only through W-Link's pinned encryption.", s.forwarding) {
            node.setSwitches(node.state.switches.copy(forwarding = it))
        }
        adbLines += toggle("Keep Wireless debugging on", if (adb.canToggle) "Turns it back on when the node starts, e.g. after a reboot."
            else "Needs a one-time grant over USB:\nadb shell pm grant ${packageName} android.permission.WRITE_SECURE_SETTINGS", s.keepWireless && adb.canToggle, enabled = adb.canToggle) {
            node.setSwitches(node.state.switches.copy(keepWireless = it))
            if (it && !adb.wireless) node.adb.setWireless(true)
        }
        if (!adb.wireless) adbLines += if (adb.canToggle) button("Turn Wireless debugging on") { node.adb.setWireless(true); main.postDelayed({ render() }, 1500) }
            else button("Open Developer options") { runCatching { startActivity(Intent(Settings.ACTION_APPLICATION_DEVELOPMENT_SETTINGS)) } }
        adbLines += muted("On the PC: pair this node in W-Link, forward its Wireless debugging port (W-Link's port forward, or wlink_forward " +
            "from an AI app), then adb connect 127.0.0.1:<local port>. The first time Android asks to allow Wireless debugging on this " +
            "Wi-Fi network: tick Always allow.").apply { setPadding(0, dp(8), 0, 0) }
        body.addView(card("ADB bridge", *adbLines.toTypedArray()))

        // ---- switches
        body.addView(card("Switches",
            toggle("Files & jobs", "Paired PCs can sync projects here and run shell jobs in them, as this app (Android's sandbox). " +
                "Reported to W-Link as CPU/GPU Boost.", s.files) {
                node.setSwitches(node.state.switches.copy(files = it))
            },
            LinearLayout(this).apply {
                orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL; setPadding(0, dp(8), 0, dp(4))
                addView(LinearLayout(context).apply {
                    orientation = LinearLayout.VERTICAL
                    addView(text("Largest file", 15f))
                    addView(muted(s.maxFileBytes?.let { "Files up to ${FileLimit.text(it)}. Larger ones are left out of a sync." } ?: "No limit."))
                }, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
                addView(flat("Change") { askFileLimit() })
            },
            toggle("Screen access", if (ScreenService.instance != null) "Paired PCs can take screenshots, tap, type, and read app controls (W-Link's desktop tools)."
                else "Also needs Settings > Accessibility > W-Link Node > On.", s.screen) {
                node.setSwitches(node.state.switches.copy(screen = it))
            },
            if (s.screen && ScreenService.instance == null) button("Open Accessibility settings") {
                runCatching { startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS)) }
            } else null,
            if (s.screen && !Projection.granted(this)) muted("The live view is smoother as video. Android asks on this screen each time, unless it is allowed once from a PC:\nadb shell appops set $packageName PROJECT_MEDIA allow").apply { setTextIsSelectable(true) } else null,
            *node.live.list().map { view ->
                LinearLayout(this).apply {
                    orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL
                    addView(text("${view.device.name} is watching this screen", 14f, WARN), LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
                    addView(flat("Disconnect") { node.live.endAll("Disconnected on the device.", view.id); main.postDelayed({ render() }, 400) })
                }
            }.toTypedArray(),
            toggle("Allow updates", if (node.updates.possible) "Paired PCs can install a new version of W-Link Node (this app only, signed with the same key)."
                else "Also needs Android's Install unknown apps for W-Link Node.", s.updates) {
                node.setSwitches(node.state.switches.copy(updates = it))
            },
            if (s.updates && !node.updates.possible) button("Open Install unknown apps") {
                runCatching { startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:$packageName"))) }
            } else null,
            toggle("AI Access", "Lets Claude Code, or another AI app on a paired PC, use this node.", s.claudeAccess) {
                node.setSwitches(node.state.switches.copy(claudeAccess = it))
            },
            toggle("Start at boot", "Turns the node on when the device starts.", s.startAtBoot) {
                node.setSwitches(node.state.switches.copy(startAtBoot = it))
            },
            if (!getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(packageName))
                button("Keep the node awake on battery") {
                    @Suppress("BatteryLife")
                    runCatching { startActivity(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:$packageName"))) }
                } else null,
            button("Stop all", danger = true) { node.stopAll(); render() },
            muted("Stop all closes every tunnel, cancels every job, and ends live views, and turns forwarding, files & jobs, screen access, updates, AI Access, and pairing off."),
        ))

        // ---- devices
        val devices = node.state.devices()
        body.addView(card("Paired devices",
            *(if (devices.isEmpty()) arrayOf(muted("None yet.")) else devices.map { d ->
                LinearLayout(this).apply {
                    orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL; setPadding(0, dp(4), 0, dp(4))
                    addView(LinearLayout(context).apply {
                        orientation = LinearLayout.VERTICAL
                        addView(text(d.name, 15f, TEXT))
                        addView(muted("${d.fingerprint.take(16).uppercase().chunked(4).joinToString(" ")} · ${DateFormat.getDateInstance().format(Date(d.pairedAt))}"))
                    }, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
                    addView(flat("Forget") {
                        AlertDialog.Builder(this@MainActivity).setTitle("Forget ${d.name}?").setMessage("It will need the code to pair again.")
                            .setPositiveButton("Forget") { _, _ ->
                                node.state.forget(d.fingerprint); node.server?.disconnect(d.fingerprint)
                                node.state.audit("forget", NodeState.describe(d.name, d.fingerprint), "on this device"); render()
                            }.setNegativeButton("Cancel", null).show()
                    })
                }
            }.toTypedArray()),
        ))

        // ---- log
        logView = TextView(this).apply { textSize = 12f; setTextColor(MUTED); typeface = Typeface.MONOSPACE; setTextIsSelectable(true) }
        body.addView(card("Log", logView))
        showLog()
        body.addView(muted("W-Link Node ${BuildConfig.VERSION_NAME} · port ${NodeServer.DEFAULT_PORT} · mutual TLS 1.3, pinned").apply { gravity = Gravity.CENTER })
    }

    // ---------------------------------------------------------------- views (the companion's look)

    private fun title(title: String, subtitle: String) = LinearLayout(this).apply {
        orientation = LinearLayout.VERTICAL; setPadding(0, dp(4), 0, dp(12))
        addView(TextView(context).apply { text = title; textSize = 24f; setTextColor(TEXT); typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL) })
        addView(muted(subtitle))
    }

    private fun card(title: String?, vararg children: View?) = LinearLayout(this).apply {
        orientation = LinearLayout.VERTICAL
        background = GradientDrawable().apply { setColor(CARD); cornerRadius = dp(10).toFloat(); setStroke(1, LINE) }
        setPadding(dp(14), dp(12), dp(14), dp(14))
        layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { bottomMargin = dp(12) }
        if (title != null) addView(TextView(context).apply {
            text = title; textSize = 16f; setTextColor(TEXT); typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL); setPadding(0, 0, 0, dp(6))
        })
        children.filterNotNull().forEach { addView(it) }
    }

    private fun text(value: String, size: Float = 15f, color: Int = TEXT) = TextView(this).apply { text = value; textSize = size; setTextColor(color); setLineSpacing(0f, 1.1f) }
    private fun muted(value: String) = text(value, 13f, MUTED)

    private fun row(label: String, value: String, color: Int = TEXT) = LinearLayout(this).apply {
        orientation = LinearLayout.HORIZONTAL; setPadding(0, dp(3), 0, dp(3))
        addView(text(label, 14f, MUTED), LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
        addView(text(value, 14f, color).apply { gravity = Gravity.END }, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1.2f))
    }

    private fun toggle(label: String, detail: String, on: Boolean, enabled: Boolean = true, changed: (Boolean) -> Unit) = LinearLayout(this).apply {
        orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL; setPadding(0, dp(8), 0, dp(4))
        addView(LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            addView(text(label, 15f, if (enabled) TEXT else MUTED))
            addView(muted(detail).apply { setTextIsSelectable(!enabled) })
        }, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
        addView(Switch(context).apply { isChecked = on; isEnabled = enabled; setOnCheckedChangeListener { _, v -> changed(v) } })
    }

    private fun button(label: String, primary: Boolean = false, danger: Boolean = false, action: () -> Unit) = Button(this).apply {
        text = label; isAllCaps = false; textSize = 15f
        setTextColor(if (primary) ON_ACCENT else if (danger) BAD else TEXT)
        background = GradientDrawable().apply { setColor(if (primary) ACCENT else 0xFF353535.toInt()); cornerRadius = dp(8).toFloat(); if (!primary) setStroke(1, LINE) }
        minHeight = dp(44); setPadding(dp(14), 0, dp(14), 0)
        setOnClickListener { action() }
        layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = dp(8) }
    }.also { b -> b.post { b.alpha = if (b.isEnabled) 1f else 0.4f } }

    private fun flat(label: String, action: () -> Unit) = TextView(this).apply {
        text = label; textSize = 15f; setTextColor(ACCENT); setPadding(dp(10), dp(8), dp(10), dp(8)); setOnClickListener { action() }
    }

    companion object {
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
}
