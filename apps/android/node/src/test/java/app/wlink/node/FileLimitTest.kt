package app.wlink.node

import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class FileLimitTest {
    private val terabyte = 1L shl 40

    @Test fun noLimitUnlessTheOwnerSetsOne() {
        assertEquals(null, Switches().maxFileBytes)
        assertEquals(null, Switches(maxFileMB = 0.0).maxFileBytes)
        FileLimit.check("big.bin", 5 * terabyte, Switches().maxFileBytes)
        assertEquals(1536L, Switches(maxFileMB = 1536.0 / 1048576).maxFileBytes)
    }

    @Test fun aLimitRefusesLargerFilesInWordsThatASyncKnows() {
        FileLimit.check("a", 1048576, Switches(maxFileMB = 1.0).maxFileBytes)
        val refused = assertThrows(WorkspaceException::class.java) { FileLimit.check("a", 1048577, Switches(maxFileMB = 1.0).maxFileBytes) }
        assertTrue(refused.message!!.contains(" file size limit of 1 MB"))
    }

    @Test fun aFileWithoutRoomIsRefusedAtOnce() {
        FileLimit.checkRoom(File("."), "a", 1)
        assertThrows(WorkspaceException::class.java) { FileLimit.checkRoom(File("."), "a", Long.MAX_VALUE) }
    }
}
