package dev.bokybot.app.state

import dev.bokybot.app.protocol.Approval
import dev.bokybot.app.protocol.Bot
import dev.bokybot.app.protocol.Conversation
import dev.bokybot.app.protocol.Message
import dev.bokybot.app.protocol.Run
import dev.bokybot.app.protocol.RunError
import dev.bokybot.app.protocol.Task
import dev.bokybot.app.protocol.TraceStep
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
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

  // ── Mirrored task approvals in a bot's main chat ────────────────────────────────────

  private val mainBoss = Conversation(id = "cnv_m_boss", botId = boss.id, kind = "main", createdAt = 1L)
  private val mainCoder = Conversation(id = "cnv_m_coder", botId = coder.id, kind = "main", createdAt = 2L)
  private val bossTopic = Conversation(id = "cnv_t_boss", botId = boss.id, title = "Planning", kind = "topic", createdAt = 3L)
  private val coderTopic = Conversation(id = "cnv_t_coder", botId = coder.id, title = "Research", kind = "topic", createdAt = 4L)
  private val coderTaskConv = Conversation(id = "cnv_task_c", botId = coder.id, kind = "topic", createdAt = 5L)
  private val coderTask =
    Task(id = "tsk_c", botId = coder.id, conversationId = coderTaskConv.id, title = "Add first-class Wiki access", state = "working")

  private fun approval(
    id: String,
    conversationId: String,
    createdAt: Long,
    status: String = "pending",
    userId: String = "usr_owner",
    deciderId: String? = null,
    runId: String = "run_$id",
  ) = Approval(
    id = id,
    userId = userId,
    deciderId = deciderId,
    runId = runId,
    conversationId = conversationId,
    callId = "call_$id",
    tool = "files_write",
    risk = "write",
    summary = "Write a file",
    argsHash = "hash_$id",
    status = status,
    createdAt = createdAt,
  )

  private fun mirrorState(
    approvals: List<Approval>,
    tasks: List<Task> = listOf(coderTask),
    conversations: List<Conversation> = listOf(mainBoss, mainCoder, bossTopic, coderTopic, coderTaskConv),
    runs: List<Run> = emptyList(),
  ) = HubState(
    bots = listOf(boss, coder),
    conversations = conversations.associateBy { it.id },
    tasks = tasks.associateBy { it.id },
    approvals = approvals.associateBy { it.id },
    runs = runs.associateBy { it.id },
  )

  @Test
  fun `a background task approval shows in its thread and its bot's main chat and draft, never another bot's`() {
    val appr = approval("apr_task", coderTaskConv.id, createdAt = 10L)
    val state = mirrorState(listOf(appr))

    assertEquals(listOf(appr.id), HubSelectors.chatPendingApprovalsFor(state, coderTaskConv.id).map { it.id })
    assertEquals(listOf(appr.id), HubSelectors.chatPendingApprovalsFor(state, mainCoder.id).map { it.id })
    assertEquals(
      listOf(appr.id),
      HubSelectors.chatPendingApprovalsFor(state, null, fallbackBotId = coder.id).map { it.id },
    )
    assertTrue(HubSelectors.chatPendingApprovalsFor(state, mainBoss.id).isEmpty())
    assertTrue(HubSelectors.chatPendingApprovalsFor(state, null, fallbackBotId = boss.id).isEmpty())
    assertTrue(HubSelectors.chatPendingApprovalsFor(state, null).isEmpty())
  }

  @Test
  fun `mirroredApprovalSource is null in the task thread and names the task in the main chat`() {
    val appr = approval("apr_src", coderTaskConv.id, createdAt = 10L)
    val state = mirrorState(listOf(appr))

    assertNull(HubSelectors.mirroredApprovalSource(state, appr, coderTaskConv.id))
    val source = HubSelectors.mirroredApprovalSource(state, appr, mainCoder.id)
    assertNotNull(source)
    assertEquals("From task: Add first-class Wiki access", source!!.label)
    assertEquals(coderTaskConv.id, source.conversationId)
    assertEquals(coder.id, source.botId)
    assertTrue(source.isTask)
    assertEquals(coderTask.id, source.taskId)

    val topicAppr = approval("apr_topic_src", coderTopic.id, createdAt = 11L)
    val topicSource = HubSelectors.mirroredApprovalSource(mirrorState(listOf(topicAppr)), topicAppr, mainCoder.id)
    assertEquals("From thread: Research", topicSource?.label)
    assertEquals(false, topicSource?.isTask)

    val blankTask = coderTask.copy(title = " ")
    val blankSource = HubSelectors.mirroredApprovalSource(mirrorState(listOf(appr), tasks = listOf(blankTask)), appr, mainCoder.id)
    assertEquals("From task: Background task", blankSource?.label)

    val orphanRun = Run(id = "run_orphan", conversationId = "cnv_unknown", botId = coder.id, status = "awaiting_approval")
    val orphan = approval("apr_orphan_src", "cnv_unknown", createdAt = 12L, runId = orphanRun.id)
    val orphanSource =
      HubSelectors.mirroredApprovalSource(mirrorState(listOf(orphan), runs = listOf(orphanRun)), orphan, mainCoder.id)
    assertEquals("From background task", orphanSource?.label)
    assertEquals(coder.id, orphanSource?.botId)
  }

  @Test
  fun `viewing a task thread never duplicates its card or leaks other tasks' approvals, and the main chat lists each once in order`() {
    val otherTaskConv = Conversation(id = "cnv_task_c2", botId = coder.id, kind = "topic")
    val otherTask = Task(id = "tsk_c2", botId = coder.id, conversationId = otherTaskConv.id, title = "Other", state = "working")
    val direct = approval("apr_direct", mainCoder.id, createdAt = 20L)
    val first = approval("apr_b", coderTaskConv.id, createdAt = 10L)
    val sameTime = approval("apr_a", otherTaskConv.id, createdAt = 10L)
    val topic = approval("apr_topic", coderTopic.id, createdAt = 30L)
    val state =
      mirrorState(
        listOf(direct, first, sameTime, topic),
        tasks = listOf(coderTask, otherTask),
        conversations = listOf(mainBoss, mainCoder, bossTopic, coderTopic, coderTaskConv, otherTaskConv),
      )

    assertEquals(listOf(first.id), HubSelectors.chatPendingApprovalsFor(state, coderTaskConv.id).map { it.id })
    assertEquals(listOf(sameTime.id), HubSelectors.chatPendingApprovalsFor(state, otherTaskConv.id).map { it.id })
    assertEquals(
      listOf(sameTime.id, first.id, direct.id, topic.id),
      HubSelectors.chatPendingApprovalsFor(state, mainCoder.id).map { it.id },
    )
    // A topic shows only its own approvals (and those of tasks started from it).
    assertEquals(listOf(topic.id), HubSelectors.chatPendingApprovalsFor(state, coderTopic.id).map { it.id })
    assertEquals(1, HubSelectors.pendingApprovalCountForConversation(state, coderTopic.id))
  }

  @Test
  fun `resolving an approval removes it from the task thread and the main chat at once`() {
    val appr = approval("apr_resolve", coderTaskConv.id, createdAt = 10L)
    for (status in listOf("approved", "denied")) {
      val state = mirrorState(listOf(appr.copy(status = status)))
      assertTrue(HubSelectors.chatPendingApprovalsFor(state, coderTaskConv.id).isEmpty())
      assertTrue(HubSelectors.chatPendingApprovalsFor(state, mainCoder.id).isEmpty())
      assertEquals(0, HubSelectors.pendingApprovalCountForBot(state, coder.id))
    }
  }

  @Test
  fun `OQ-01 cross-user approvals are not mirrored into a bot's main chat`() {
    val crossUser = approval("apr_oq01", coderTaskConv.id, createdAt = 10L, userId = "usr_member", deciderId = "usr_owner")
    val state = mirrorState(listOf(crossUser))
    assertTrue(HubSelectors.chatPendingApprovalsFor(state, mainCoder.id).isEmpty())
    assertTrue(HubSelectors.chatPendingApprovalsFor(state, null, fallbackBotId = coder.id).isEmpty())
    assertEquals(0, HubSelectors.pendingApprovalCountForBot(state, coder.id))
  }

  @Test
  fun `a handed-off task follows its new bot and a topic-started task also shows in its source chat`() {
    // Thread still carries Boss's botId; the task is Coder's now, with no source chat.
    val staleThread = Conversation(id = "cnv_task_h", botId = boss.id, kind = "topic")
    val handedOff =
      Task(id = "tsk_h", botId = coder.id, handedOffFromBotId = boss.id, conversationId = staleThread.id, title = "Handoff", state = "working")
    val appr = approval("apr_handoff", staleThread.id, createdAt = 10L)
    var state =
      mirrorState(
        listOf(appr),
        tasks = listOf(handedOff),
        conversations = listOf(mainBoss, mainCoder, bossTopic, coderTopic, staleThread),
      )
    assertEquals(listOf(appr.id), HubSelectors.chatPendingApprovalsFor(state, mainCoder.id).map { it.id })
    assertTrue(HubSelectors.chatPendingApprovalsFor(state, mainBoss.id).isEmpty())

    // Started from Boss's topic: the topic shows it too, Boss's main chat still does not.
    state = state.copy(tasks = mapOf(handedOff.id to handedOff.copy(sourceConversationId = bossTopic.id)))
    assertEquals(listOf(appr.id), HubSelectors.chatPendingApprovalsFor(state, bossTopic.id).map { it.id })
    assertEquals(listOf(appr.id), HubSelectors.chatPendingApprovalsFor(state, mainCoder.id).map { it.id })
    assertTrue(HubSelectors.chatPendingApprovalsFor(state, mainBoss.id).isEmpty())
  }

  @Test
  fun `topic, unsynced task thread and unknown-conversation run approvals mirror into the bot's main chat`() {
    val unsyncedThread = Conversation(id = "cnv_unsynced_task", botId = coder.id, kind = "topic")
    val run = Run(id = "run_unknown", conversationId = "cnv_not_here", botId = coder.id, status = "awaiting_approval")
    val topicAppr = approval("apr_t", coderTopic.id, createdAt = 1L)
    val unsyncedAppr = approval("apr_u", unsyncedThread.id, createdAt = 2L)
    val orphanAppr = approval("apr_o", "cnv_not_here", createdAt = 3L, runId = run.id)
    val archived = coderTopic.copy(id = "cnv_t_arch", archivedAt = 5L)
    val archivedAppr = approval("apr_arch", archived.id, createdAt = 4L)
    val state =
      mirrorState(
        listOf(topicAppr, unsyncedAppr, orphanAppr, archivedAppr),
        tasks = emptyList(),
        conversations = listOf(mainBoss, mainCoder, coderTopic, unsyncedThread, archived),
        runs = listOf(run),
      )
    assertEquals(
      listOf(topicAppr.id, unsyncedAppr.id, orphanAppr.id),
      HubSelectors.chatPendingApprovalsFor(state, mainCoder.id).map { it.id },
    )
    assertTrue(HubSelectors.chatPendingApprovalsFor(state, mainBoss.id).isEmpty())
  }

  @Test
  fun `pendingApprovalCountForBot counts background task approvals and lifts the bot in botChatGroups`() {
    val appr = approval("apr_count", coderTaskConv.id, createdAt = 10_000L)
    val direct = approval("apr_count_main", mainCoder.id, createdAt = 50L)
    val bossMainRecent = mainBoss.copy(updatedAt = 5_000L)
    val state =
      mirrorState(
        listOf(appr, direct),
        conversations = listOf(bossMainRecent, mainCoder, bossTopic, coderTopic, coderTaskConv),
      )
    assertEquals(2, HubSelectors.pendingApprovalCountForBot(state, coder.id))
    assertEquals(0, HubSelectors.pendingApprovalCountForBot(state, boss.id))
    assertEquals(coder.id, HubSelectors.botChatGroups(state).first().bot.id)

    val resolved = state.copy(approvals = mapOf(appr.id to appr.copy(status = "approved"), direct.id to direct.copy(status = "denied")))
    assertEquals(0, HubSelectors.pendingApprovalCountForBot(resolved, coder.id))
    assertEquals(boss.id, HubSelectors.botChatGroups(resolved).first().bot.id)
  }
}
