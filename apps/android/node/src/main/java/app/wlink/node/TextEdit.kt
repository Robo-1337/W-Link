package app.wlink.node

/**
 * Text edits at the cursor, for fields that only take their whole text (Android 11 and 12, where the accessibility
 * service has no input connection). Pure JVM code, unit-tested.
 */
object TextEdit {
    /** The new text and where the cursor goes. */
    data class Result(val text: String, val cursor: Int)

    /** The selection, in order; a field that reports none (-1) has the cursor at its end. */
    private fun selection(text: String, start: Int, end: Int): IntRange {
        if (start < 0 || end < 0) return text.length..text.length
        val a = minOf(start, end).coerceIn(0, text.length)
        return a..maxOf(start, end).coerceIn(a, text.length)
    }

    fun insert(text: String, start: Int, end: Int, what: String): Result {
        val s = selection(text, start, end)
        return Result(text.substring(0, s.first) + what + text.substring(s.last), s.first + what.length)
    }

    /** Backspace: the selection, or the character before the cursor (a whole emoji, not half of it). */
    fun backspace(text: String, start: Int, end: Int): Result {
        val s = selection(text, start, end)
        if (s.first != s.last) return insert(text, s.first, s.last, "")
        if (s.first == 0) return Result(text, 0)
        val from = text.offsetByCodePoints(s.first, -1)
        return Result(text.removeRange(from, s.first), from)
    }

    /** Delete: the selection, or the character after the cursor. */
    fun delete(text: String, start: Int, end: Int): Result {
        val s = selection(text, start, end)
        if (s.first != s.last) return insert(text, s.first, s.last, "")
        if (s.first == text.length) return Result(text, s.first)
        return Result(text.removeRange(s.first, text.offsetByCodePoints(s.first, 1)), s.first)
    }
}
