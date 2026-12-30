package app.wlink.node

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files
import java.security.MessageDigest
import java.util.Base64

/** The Android node's workspace against packages/core/src/workspace.ts's behavior. */
class WorkspaceTest {
    private val root = Files.createTempDirectory("wlink-ws").toFile()
    private val ws = Workspace(root).also { it.createProject("app") }

    private fun sha(bytes: ByteArray) = MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it.toInt() and 0xFF) }

    @Test
    fun pathsStayInsideTheProject() {
        assertEquals("a/b.txt", Workspace.normalize("./a\\b.txt/"))
        assertEquals("", Workspace.normalize("."))
        for (bad in listOf("../x", "a/../../x", "/etc/passwd", "C:/x", "a//b"))
            assertThrows(WorkspaceException::class.java) { Workspace.normalize(bad) }
        assertThrows(WorkspaceException::class.java) { ws.resolve("nope", "") }
        assertThrows(WorkspaceException::class.java) { ws.projectDir("../app") }
    }

    @Test
    fun writeReadEditList() {
        assertEquals(13, ws.write("app", "src/Main.kt", "one\ntwo\nthree").getInt("bytes"))
        val read = ws.read("app", "src/Main.kt", 2, 1)
        assertEquals("two", read.getString("content"))
        assertEquals(3, read.getInt("lines"))
        assertTrue(read.getBoolean("truncated"))
        assertEquals(1, ws.edit("app", "src/Main.kt", "two", "2", false).getInt("replacements"))
        assertEquals("one\n2\nthree", File(root, "app/src/Main.kt").readText())
        assertThrows(WorkspaceException::class.java) { ws.edit("app", "src/Main.kt", "missing", "x", false) }
        val list = ws.list("app", "").getJSONArray("entries")
        assertEquals("src", list.getJSONObject(0).getString("name"))
        assertEquals("dir", list.getJSONObject(0).getString("type"))
    }

    @Test
    fun walkHonorsGitignoreAndSkipsMeta() {
        ws.write("app", ".gitignore", "build/\n*.log\n!keep.log\n")
        ws.write("app", "build/out.apk", "x")
        ws.write("app", "a.log", "x")
        ws.write("app", "keep.log", "x")
        ws.write("app", "src/A.kt", "x")
        File(root, "app/.wlink").mkdirs(); File(root, "app/.wlink/synced.json").writeText("[]")
        val paths = ws.walk(ws.resolve("app")).map { it.path }
        assertEquals(listOf(".gitignore", "keep.log", "src/A.kt"), paths)
    }

    @Test
    fun syncKeepsNodeChangedUploadedAndKeptFiles() {
        fun put(path: String, text: String) { val b = text.toByteArray(); ws.putChunk("app", path, 0, b, b.size.toLong(), sha(b)) }
        val files = listOf("main.txt" to "main", "gone.txt" to "gone", "save.json" to "day1", "log.txt" to "log", "up.txt" to "u1")
        val list = files.map { (p, t) -> Triple(p, t.length.toLong(), sha(t.toByteArray())) }
        ws.syncPlan("app", list, true)
        files.forEach { (p, t) -> put(p, t) }
        File(root, "app/save.json").writeText("day2") // the app on the node changed it
        put("up.txt", "u1"); ws.forgetSynced("app", "up.txt") // replaced by an upload
        val plan = ws.syncPlan("app", list.take(1), true, listOf("log.*"))
        assertEquals(listOf("gone.txt"), (0 until plan.getJSONArray("removed").length()).map { plan.getJSONArray("removed").getString(it) })
        assertEquals(listOf("log.txt", "save.json"), (0 until plan.getJSONArray("kept").length()).map { plan.getJSONArray("kept").getString(it) }.sorted())
        assertTrue(File(root, "app/save.json").exists()); assertTrue(File(root, "app/up.txt").exists())
        // Kept and uploaded files are the node's own: a later full sync leaves them too.
        assertEquals(0, ws.syncPlan("app", list.take(1), true).getJSONArray("removed").length())
        assertEquals(setOf("main.txt"), org.json.JSONObject(File(root, "app/.wlink/synced.json").readText()).getJSONObject("files").keys().asSequence().toSet())
    }

    @Test
    fun syncPlanChunksAndRemoval() {
        val content = "hello android node".toByteArray()
        val plan = ws.syncPlan("app", listOf(Triple("res/a.txt", content.size.toLong(), sha(content))), true)
        assertEquals("res/a.txt", plan.getJSONArray("need").getString(0))
        // Two chunks, in order; the last carries size and hash.
        ws.putChunk("app", "res/a.txt", 0, content.copyOfRange(0, 5), null, null)
        assertThrows(WorkspaceException::class.java) { ws.putChunk("app", "res/a.txt", 99, content, null, null) }
        val done = ws.putChunk("app", "res/a.txt", 5, content.copyOfRange(5, content.size), content.size.toLong(), sha(content))
        assertTrue(done.getBoolean("complete"))
        assertEquals(0, ws.syncPlan("app", listOf(Triple("res/a.txt", content.size.toLong(), sha(content))), true).getJSONArray("need").length())
        // A damaged upload is refused and leaves nothing behind.
        assertThrows(WorkspaceException::class.java) { ws.putChunk("app", "res/b.txt", 0, content, content.size.toLong(), "0".repeat(64)) }
        assertFalse(File(root, "app/res/b.txt").exists())
        // A file the client no longer has goes, if an earlier sync brought it; files made on the node stay.
        ws.write("app", "made-here.txt", "x")
        val removed = ws.syncPlan("app", emptyList(), true).getJSONArray("removed")
        assertEquals("res/a.txt", removed.getString(0))
        assertTrue(File(root, "app/made-here.txt").exists())
        val manifest = ws.manifestAt("app", "").getJSONArray("files")
        assertEquals("made-here.txt", manifest.getJSONObject(0).getString("path"))
        val chunk = ws.getChunk("app", "made-here.txt", 0, 1024)
        assertEquals("x", String(Base64.getDecoder().decode(chunk.getString("data"))))
        assertTrue(chunk.getBoolean("eof"))
    }

    @Test
    fun liveChangesAndTrash() {
        ws.write("app", "a.txt", "1")
        val first = ws.liveChanges("app", null, emptyList())
        assertTrue(first.getBoolean("reset"))
        Thread.sleep(20)
        ws.write("app", "b.txt", "2")
        val second = ws.liveChanges("app", first.getString("cursor"), emptyList())
        assertFalse(second.getBoolean("reset"))
        assertEquals("b.txt", second.getJSONArray("files").getJSONObject(0).getString("path"))
        assertTrue(ws.removeFile("app", "a.txt").getBoolean("removed"))
        val third = ws.liveChanges("app", second.getString("cursor"), emptyList())
        val gone = third.getJSONArray("files").getJSONObject(0)
        assertEquals("a.txt", gone.getString("path"))
        assertTrue(gone.getBoolean("deleted"))
        assertTrue(File(root, "app/.wlink/trash").walk().any { it.name == "a.txt" })
        assertTrue(ws.liveChanges("app", "stale:3", emptyList()).getBoolean("reset"))
    }

    @Test
    fun searchAndGlobs() {
        ws.write("app", "src/A.kt", "fun main() {}\nval x = 1")
        ws.write("app", "src/B.java", "class B { void main() {} }")
        val all = ws.search("app", "main", null, null, false, null).getJSONArray("matches")
        assertEquals(2, all.length())
        val kt = ws.search("app", "MAIN", null, "*.kt", true, null).getJSONArray("matches")
        assertEquals(1, kt.length())
        assertEquals("src/A.kt", kt.getJSONObject(0).getString("path"))
        assertTrue(Workspace.globToRegex("src/**/*.kt").matches("src/a/b/C.kt"))
        assertTrue(Workspace.globToRegex("**/*.kt").matches("C.kt"))
        assertFalse(Workspace.globToRegex("*.kt").matches("src/C.kt"))
    }

    @Test
    fun neverWritesIntoGitOrItsOwnFolder() {
        File(root, "app/.git").mkdirs()
        for (bad in listOf(".git/config", ".GIT/config", "sub/.git/hooks/x", ".wlink/synced.json", "./.git/config")) {
            assertThrows(bad, WorkspaceException::class.java) { ws.write("app", bad, "x") }
            assertThrows(bad, WorkspaceException::class.java) { ws.uploadTarget("app", bad) }
            assertThrows(bad, WorkspaceException::class.java) { ws.removeFile("app", bad) }
        }
        ws.write("app", ".gitignore", "x")
    }

    @Test
    fun aFileIgnoredFromNowOnIsNotToldAsDeleted() {
        ws.write("app", "mine.local", "x")
        ws.write("app", "gone.txt", "x")
        val cursor = ws.liveChanges("app", null, emptyList()).getString("cursor")
        ws.write("app", ".gitignore", "*.local\n")
        File(root, "app/gone.txt").delete()
        val files = ws.liveChanges("app", cursor, emptyList()).getJSONArray("files")
        val deleted = (0 until files.length()).map { files.getJSONObject(it) }.filter { it.optBoolean("deleted") }.map { it.getString("path") }
        assertEquals(listOf("gone.txt"), deleted)
    }

    @Test
    fun aDeleteKeepsAFileThatChangedMeanwhile() {
        ws.write("app", "a.txt", "new")
        assertThrows(WorkspaceException::class.java) { ws.removeFile("app", "a.txt", sha("old".toByteArray())) }
        assertTrue(ws.removeFile("app", "a.txt", sha("new".toByteArray())).getBoolean("removed"))
    }

    @Test
    fun manyUploadsAtOnceKeepTheSyncedListWhole() {
        val files = (0 until 40).map { Triple("f$it.txt", 1L, sha("a".toByteArray())) }
        ws.syncPlan("app", files, true)
        (0 until 39).map { i -> Thread { ws.forgetSynced("app", "f$i.txt") }.apply { start() } }.forEach { it.join() }
        assertTrue(File(root, "app/.wlink/synced.json").readText().contains("f39.txt"))
        assertFalse(File(root, "app/.wlink/synced.json").readText().contains("f0.txt"))
    }

    @Test
    fun malformedRequestsAreErrorsNotCrashes() {
        for (text in listOf("POST / HTTP/1.1\r\ncontent-length: -5\r\n\r\n", "POST / HTTP/1.1\r\ncontent-length: x\r\n\r\n", "POST / HTTP/1.1\r\ntransfer-encoding: chunked\r\n\r\nzz\r\n",
            "POST / HTTP/1.1\r\ntransfer-encoding: chunked\r\n\r\n-5\r\n", "POST / HTTP/1.1\r\ntransfer-encoding: chunked\r\n\r\n7fffffff\r\n", "POST / HTTP/1.1\r\ncontent-length: 5000\r\n\r\n", "\r\n".repeat(50)))
            assertThrows(text, java.io.IOException::class.java) { Http.readRequest(text.toByteArray().inputStream(), 4096) }
    }

    @Test
    fun foldersAreMadeAndGoToTheTrashWhole() {
        assertTrue(ws.createFolder("app", "new/inside").getBoolean("created"))
        assertFalse(ws.createFolder("app", "new/inside").getBoolean("created"))
        ws.write("app", "new/inside/x.txt", "x")
        assertThrows(WorkspaceException::class.java) { ws.removeFile("app", "new") }
        assertTrue(ws.removeFile("app", "new", null, true).getBoolean("removed"))
        assertFalse(java.io.File(root, "app/new").exists())
        assertEquals(1, java.io.File(root, "app/.wlink/trash").walk().filter { it.name == "x.txt" }.count())
        for (bad in listOf("", ".wlink", ".git", "../out")) {
            assertThrows(bad, WorkspaceException::class.java) { ws.removeFile("app", bad, null, true) }
            assertThrows(bad, WorkspaceException::class.java) { ws.createFolder("app", bad) }
        }
    }
}
