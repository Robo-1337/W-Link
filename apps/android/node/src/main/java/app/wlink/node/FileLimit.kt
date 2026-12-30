package app.wlink.node

import java.io.File

/**
 * The largest file this node lets through, when its owner set one (packages/core/src/file-limit.ts). There is none
 * unless they do. A PC's sync knows a refused file by the words "file size limit".
 */
object FileLimit {
    fun text(bytes: Long): String {
        val units = listOf("bytes", "KB", "MB", "GB", "TB")
        var value = bytes.toDouble()
        var unit = 0
        while (value >= 1024 && unit < units.size - 1) { value /= 1024; unit++ }
        return (if (unit > 0 && value < 100) "%.1f".format(java.util.Locale.US, value).removeSuffix(".0") else Math.round(value).toString()) + " " + units[unit]
    }

    fun check(path: String, size: Long, limit: Long?) {
        if (limit != null && size > limit) throw WorkspaceException("\"$path\" is ${text(size)}, over the node's file size limit of ${text(limit)}. It can be changed in W-Link's Settings on the node.")
    }

    /** Refuses a file that the storage has no room for, before any of it is sent. */
    fun checkRoom(folder: File, path: String, size: Long) {
        val free = folder.usableSpace
        if (free in 1 until size) throw WorkspaceException("There is no room for \"$path\": it needs ${text(size)}, and the device has ${text(free)} free.")
    }
}
