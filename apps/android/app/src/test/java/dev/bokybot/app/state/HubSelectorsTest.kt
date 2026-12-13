package dev.bokybot.app.state

import dev.bokybot.app.protocol.Bot
import dev.bokybot.app.protocol.Conversation
import dev.bokybot.app.protocol.Message
import dev.bokybot.app.protocol.Run
import dev.bokybot.app.protocol.RunError
import dev.bokybot.app.protocol.Task
import dev.bokybot.app.protocol.TraceStep
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class HubSelectorsTest {
  private val boss = Bot(id = "bot_boss", name = "Boss", primary = true)
  private val coder = Bot(id = "bot_coder", name = "Coder")
  private val researcher = Bot(id = "bot_research", name = "Researcher")

  @Test
  fun `chatConversations excludes background task conversations and non-chat kinds`() {
    val mainBoss = Conversation(id = "cnv_main", botId = boss.id, title = "Main", kind = "main", updatedAt = 500L)
    val topicUser = Conversation(id = "cnv_topic", botId = boss.id, title = "Tax prep", kind = "topic", updatedAt = 400L)
    val taskConv = Conversation(id = "cnv_task1", botId = coder.id, title = "Build Android APK", kind = "topic", updatedAt = 900L)
    val routineConv = Conversation(id = "cnv_routine", botId = boss.id, title = "Morning brief", kind = "routine", updatedAt = 800L)
    val archivedTopic = Conversation(id = "cnv_arch", botId = boss.id, title = "Old", kind = "topic", archivedAt = 100L, updatedAt = 700L)

    val task = Task(id = "tsk_1", botId = coder.id, conversationId = taskConv.id, title = "Build Android APK", state = "working", updatedAt = 900L)

    val state =
      HubState(
        bots = listOf(boss, coder),
        conversations = listOf(mainBoss, topicUser, taskConv, routineConv, archivedTopic).associateBy { it.id },
        tasks = mapOf(task.id to task),
      )

    val chatConvs = HubSelectors.chatConversations(state)
    assertEquals(listOf("cnv_main", "cnv_topic"), chatConvs.map { it.id })
    assertTrue(HubSelectors.conversationsForBot(state, coder.id).isEmpty())
    assertEquals(listOf("cnv_topic"), HubSelectors.topicalConversationsForBot(state, boss.id).map { it.id })
  }

  @Test
  fun `botChatGroups groups main and topical threads per bot, orders by activity, and deduplicates group topics in All view`() {
    val bossMain = Conversation(id = "cnv_boss_main", botId = boss.id, kind = "main", updatedAt = 200L)
    val bossTopic = Conversation(id = "cnv_boss_t1", botId = boss.id, title = "Trip plan", kind = "topic", updatedAt = 300L)
    val coderMain = Conversation(id = "cnv_coder_main", botId = coder.id, kind = "main", updatedAt = 100L)
    val coderGroupTopic =
      Conversation(
        id = "cnv_coder_group",
        botId = coder.id,
        title = "UI redesign",
        kind = "topic",
        participantBotIds = listOf(coder.id, boss.id),
        updatedAt = 600L,
      )
    val coderTaskConv = Conversation(id = "cnv_coder_task", botId = coder.id, title = "Diagnose crash", kind = "topic", updatedAt = 999L)
    val task = Task(id = "tsk_diag", botId = coder.id, conversationId = coderTaskConv.id, title = "Diagnose crash", state = "settled", updatedAt = 999L)

    val state =
      HubState(
        bots = listOf(boss, coder, researcher),
        primaryBotId = boss.id,
        conversations =
          listOf(bossMain, bossTopic, coderMain, coderGroupTopic, coderTaskConv).associateBy { it.id },
        tasks = mapOf(task.id to task),
      )

    // In "All" mode: Coder is first (topic updatedAt = 600), Boss second (topic updatedAt = 300), Researcher third (0).
    // Background task conversation (updatedAt = 999) is completely excluded.
    val allGroups = HubSelectors.botChatGroups(state, selectedBotId = null)
    assertEquals(listOf(coder.id, boss.id, researcher.id), allGroups.map { it.bot.id })

    val coderGroup = allGroups[0]
    assertEquals(coderMain.id, coderGroup.mainConversation?.id)
    assertEquals(listOf(coderGroupTopic.id), coderGroup.topics.map { it.id })

    // In "All" mode, multi-bot group topic led by Coder is NOT duplicated under Boss.
    val bossGroup = allGroups[1]
    assertEquals(bossMain.id, bossGroup.mainConversation?.id)
    assertEquals(listOf(bossTopic.id), bossGroup.topics.map { it.id })

    // Bot without main conversation yet still appears cleanly.
    val researcherGroup = allGroups[2]
    assertNull(researcherGroup.mainConversation)
    assertTrue(researcherGroup.topics.isEmpty())

    // In single-bot mode for Boss, group topics where Boss participates ARE included.
    val bossOnly = HubSelectors.botChatGroups(state, selectedBotId = boss.id)
    assertEquals(1, bossOnly.size)
    assertEquals(listOf(coderGroupTopic.id, bossTopic.id), bossOnly.single().topics.map { it.id })
  }

  @Test
  fun `activeToolName and activeRunStatusLabel reflect live trace steps and run status`() {
    val runningRun = Run(id = "run_1", conversationId = "cnv_1", botId = boss.id, status = "running", startedAt = 10L)
    val queuedRun = runningRun.copy(status = "queued")
    val approvalRun = runningRun.copy(status = "awaiting_approval")

    assertEquals("Thinking…", HubSelectors.activeRunStatusLabel(runningRun, emptyList()))
    assertEquals("Queued…", HubSelectors.activeRunStatusLabel(queuedRun, emptyList()))
    assertEquals("Waiting for approval…", HubSelectors.activeRunStatusLabel(approvalRun, emptyList()))

    val stepsWithRunningTool =
      listOf(
        TraceStep(id = "s1", runId = "run_1", conversationId = "cnv_1", index = 0, kind = "tool_call", callId = "c1", tool = "files_read"),
        TraceStep(id = "s2", runId = "run_1", conversationId = "cnv_1", index = 1, kind = "tool_result", callId = "c1", output = "ok"),
        TraceStep(id = "s3", runId = "run_1", conversationId = "cnv_1", index = 2, kind = "tool_call", callId = "c2", tool = "shell"),
      )
    assertEquals("shell", HubSelectors.activeToolName(stepsWithRunningTool))
    assertEquals("Running shell…", HubSelectors.activeRunStatusLabel(runningRun, stepsWithRunningTool))

    val stepsAllDone =
      stepsWithRunningTool +
        TraceStep(id = "s4", runId = "run_1", conversationId = "cnv_1", index = 3, kind = "tool_result", callId = "c2", output = "done")
    assertNull(HubSelectors.activeToolName(stepsAllDone))
    assertEquals("Thinking…", HubSelectors.activeRunStatusLabel(runningRun, stepsAllDone))
  }

  @Test
  fun `shouldShowFailedRunCard handles failed, active, succeeded, and superseded runs`() {
    val failedRun =
      Run(
        id = "run_fail",
        conversationId = "cnv_1",
        botId = boss.id,
        status = "failed",
        error = RunError("provider_error", "Upstream timeout"),
        startedAt = 100L,
        finishedAt = 200L,
      )
    val activeRun =
      Run(
        id = "run_live",
        conversationId = "cnv_1",
        botId = boss.id,
        status = "running",
        startedAt = 300L,
      )
    val userMsg = Message(id = "m1", conversationId = "cnv_1", role = "user", text = "hi", createdAt = 100L)

    // Shows when no active run and latestRun failed.
    assertTrue(HubSelectors.shouldShowFailedRunCard(activeRun = null, latestRun = failedRun, messages = listOf(userMsg)))

    // Hidden while another run is active.
    assertFalse(HubSelectors.shouldShowFailedRunCard(activeRun = activeRun, latestRun = failedRun, messages = listOf(userMsg)))

    // Hidden if latestRun succeeded or was cancelled.
    assertFalse(HubSelectors.shouldShowFailedRunCard(activeRun = null, latestRun = failedRun.copy(status = "succeeded"), messages = listOf(userMsg)))
    assertFalse(HubSelectors.shouldShowFailedRunCard(activeRun = null, latestRun = failedRun.copy(status = "cancelled"), messages = listOf(userMsg)))

    // Hidden if a newer final assistant message succeeded after the failure.
    val newerAssistant =
      Message(
        id = "m2",
        conversationId = "cnv_1",
        role = "assistant",
        text = "Recovered",
        final = true,
        runId = "run_next",
        createdAt = 250L,
      )
    assertFalse(
      HubSelectors.shouldShowFailedRunCard(
        activeRun = null,
        latestRun = failedRun,
        messages = listOf(userMsg, newerAssistant),
      ),
    )
  }
}
