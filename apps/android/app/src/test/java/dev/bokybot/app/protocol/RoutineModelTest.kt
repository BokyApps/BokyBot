package dev.bokybot.app.protocol

import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RoutineModelTest {
  private val json = RpcFrameCodec.JsonFormat

  @Test
  fun `parses a routine with optional run fields`() {
    val raw =
      buildJsonObject {
        put("id", "rtn_123456")
        put("userId", "usr_123456")
        put("botId", "bot_boss")
        put("conversationId", "cnv_routine")
        put("title", "Morning brief")
        put("prompt", "Summarize overnight")
        put("cron", "0 7 * * MON-FRI")
        put("timezone", "Europe/Amsterdam")
        put("enabled", true)
        put("nextRunAt", 1734083400000L)
        put("lastRunAt", 1733997000000L)
        put("lastRunId", "run_1")
        put("lastStatus", "succeeded")
        put("createdInRunId", "run_0")
        put("tools", kotlinx.serialization.json.JsonArray(emptyList()))
        put("createdAt", 1733997000000L)
        put("updatedAt", 1733997000000L)
      }

    val routine = json.decodeFromJsonElement(Routine.serializer(), raw)

    assertEquals("rtn_123456", routine.id)
    assertEquals("bot_boss", routine.botId)
    assertEquals("cnv_routine", routine.conversationId)
    assertEquals("0 7 * * MON-FRI", routine.cron)
    assertEquals("Europe/Amsterdam", routine.timezone)
    assertTrue(routine.enabled)
    assertEquals(1734083400000L, routine.nextRunAt)
    assertEquals("succeeded", routine.lastStatus)
    assertTrue(routine.tools!!.isEmpty())
  }

  @Test
  fun `parses a paused routine with missing optional fields`() {
    val raw =
      buildJsonObject {
        put("id", "rtn_paused")
        put("userId", "usr_123456")
        put("botId", "bot_boss")
        put("conversationId", "cnv_routine")
        put("title", "Weekly review")
        put("prompt", "Review the week")
        put("cron", "30 18 * * SUN")
        put("timezone", "UTC")
        put("enabled", false)
        put("createdAt", 1000L)
        put("updatedAt", 1000L)
      }

    val routine = json.decodeFromJsonElement(Routine.serializer(), raw)

    assertFalse(routine.enabled)
    assertNull(routine.nextRunAt)
    assertNull(routine.lastRunAt)
    assertNull(routine.lastStatus)
    assertNull(routine.tools)
  }

  @Test
  fun `parses routine list and delete results`() {
    val listRaw =
      buildJsonObject {
        put("routines", kotlinx.serialization.json.JsonArray(emptyList()))
      }
    assertTrue(json.decodeFromJsonElement(RoutineListResult.serializer(), listRaw).routines.isEmpty())

    val deleteRaw = buildJsonObject { put("deleted", true) }
    assertTrue(json.decodeFromJsonElement(RoutineDeleteResult.serializer(), deleteRaw).deleted)
  }
}
