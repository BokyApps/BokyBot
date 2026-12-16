package dev.bokybot.app.state

import dev.bokybot.app.protocol.Approval
import dev.bokybot.app.protocol.Bot
import dev.bokybot.app.protocol.Conversation
import dev.bokybot.app.protocol.HubEvent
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

  // ── Task approvals routed into bot chats (parity with the Hub website) ─────────────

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
  ) = Approval(
    id = id,
    userId = userId,
    deciderId = deciderId,
    runId = "run_$id",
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
  ) = HubState(
    bots = listOf(boss, coder),
    conversations = conversations.associateBy { it.id },
    tasks = tasks.associateBy { it.id },
    approvals = approvals.associateBy { it.id },
  )

  private fun ids(state: HubState, conversationId: String?, fallbackBotId: String? = null) =
    HubSelectors.chatPendingApprovalsFor(state, conversationId, fallbackBotId).map { it.id }

  @Test
  fun `a background task approval shows in its thread and its bot's main chat, never in another bot's`() {
    val appr = approval("apr_task", coderTaskConv.id, createdAt = 10L)
    val state = mirrorState(listOf(appr))

    assertEquals(mainCoder.id, HubSelectors.taskTargetConversationId(state, coderTask.id))
    assertEquals(listOf(appr.id), ids(state, coderTaskConv.id))
    assertEquals(listOf(appr.id), ids(state, mainCoder.id))
    assertTrue(ids(state, mainBoss.id).isEmpty())
    assertTrue(ids(state, bossTopic.id).isEmpty())
    // Coder has a main chat, so the task is not unattached: a draft shows nothing.
    assertTrue(ids(state, null, fallbackBotId = coder.id).isEmpty())
    assertTrue(ids(state, null).isEmpty())
  }

  @Test
  fun `Chats and drafts open the same oldest live main that receives the task card`() {
    val archived = mainCoder.copy(id = "archived", createdAt = 0L, archivedAt = 1L)
    val newer = mainCoder.copy(id = "newer", createdAt = 5L, updatedAt = 100L)
    val tied = mainCoder.copy(id = "zzz", updatedAt = 99L)
    val taskThread = coderTaskConv.copy(kind = "main", createdAt = 0L)
    val card = approval("apr_main", taskThread.id, createdAt = 10L)
    val state =
      mirrorState(
        listOf(card, approval("apr_archived", archived.id, createdAt = 50L)),
        conversations = listOf(archived, newer, tied, taskThread, mainCoder),
      )

    assertEquals(mainCoder.id, HubSelectors.mainConversationForBot(state, coder.id)?.id)
    assertEquals(mainCoder.id, HubSelectors.botChatGroups(state, coder.id).single().mainConversation?.id)
    assertEquals(listOf(card.id), ids(state, mainCoder.id))
    assertTrue(ids(state, newer.id).isEmpty())
    assertTrue(ids(state, tied.id).isEmpty())
    assertEquals(1, HubSelectors.pendingApprovalCountForBot(state, coder.id))
  }

  @Test
  fun `a task started from a chat routes there while that chat is live, else to its bot's main chat`() {
    val fromTopic = coderTask.copy(sourceConversationId = bossTopic.id)
    val appr = approval("apr_src", coderTaskConv.id, createdAt = 10L)
    var state = mirrorState(listOf(appr), tasks = listOf(fromTopic))

    assertEquals(bossTopic.id, HubSelectors.taskTargetConversationId(state, fromTopic.id))
    assertEquals(listOf(appr.id), ids(state, bossTopic.id))
    assertEquals(listOf(appr.id), ids(state, coderTaskConv.id))
    assertTrue(ids(state, mainCoder.id).isEmpty())
    assertTrue(ids(state, mainBoss.id).isEmpty())

    // Archiving the source chat falls back to the assigned bot's main chat.
    state = state.copy(conversations = state.conversations + (bossTopic.id to bossTopic.copy(archivedAt = 20L)))
    assertEquals(mainCoder.id, HubSelectors.taskTargetConversationId(state, fromTopic.id))
    assertEquals(listOf(appr.id), ids(state, mainCoder.id))

    // A source that is another task's thread (or gone) is never a target either.
    val otherTaskConv = Conversation(id = "cnv_task_o", botId = boss.id, kind = "topic")
    val otherTask = Task(id = "tsk_o", botId = boss.id, conversationId = otherTaskConv.id, title = "Other", state = "working")
    val nested = fromTopic.copy(sourceConversationId = otherTaskConv.id)
    state =
      mirrorState(
        listOf(appr),
        tasks = listOf(nested, otherTask),
        conversations = listOf(mainBoss, mainCoder, bossTopic, coderTaskConv, otherTaskConv),
      )
    assertEquals(mainCoder.id, HubSelectors.taskTargetConversationId(state, nested.id))
    state = mirrorState(listOf(appr), tasks = listOf(fromTopic.copy(sourceConversationId = "cnv_deleted")))
    assertEquals(mainCoder.id, HubSelectors.taskTargetConversationId(state, coderTask.id))
  }

  @Test
  fun `a handoff without a source moves the card to the new bot's main chat`() {
    val appr = approval("apr_handoff", coderTaskConv.id, createdAt = 10L)
    var state = mirrorState(listOf(appr))
    assertEquals(listOf(appr.id), ids(state, mainCoder.id))

    state = state.copy(tasks = mapOf(coderTask.id to coderTask.copy(botId = boss.id, handedOffFromBotId = coder.id)))
    assertEquals(mainBoss.id, HubSelectors.taskTargetConversationId(state, coderTask.id))
    assertEquals(listOf(appr.id), ids(state, mainBoss.id))
    assertTrue(ids(state, mainCoder.id).isEmpty())
  }

  @Test
  fun `an unattached task shows in its bot's draft chat until the main chat arrives`() {
    val appr = approval("apr_draft", coderTaskConv.id, createdAt = 10L)
    var state = mirrorState(listOf(appr), conversations = listOf(mainBoss, coderTaskConv))

    assertNull(HubSelectors.taskTargetConversationId(state, coderTask.id))
    assertEquals(listOf(appr.id), ids(state, null, fallbackBotId = coder.id))
    assertTrue(ids(state, null, fallbackBotId = boss.id).isEmpty())
    assertTrue(ids(state, mainBoss.id).isEmpty())
    assertEquals(1, HubSelectors.pendingApprovalCountForBot(state, coder.id))

    state = state.copy(conversations = state.conversations + (mainCoder.id to mainCoder))
    assertEquals(listOf(appr.id), ids(state, mainCoder.id))
    assertTrue(ids(state, null, fallbackBotId = coder.id).isEmpty())
  }

  @Test
  fun `a task thread shows only its own cards once, and a chat merges own and routed cards in order`() {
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

    assertEquals(listOf(first.id), ids(state, coderTaskConv.id))
    assertEquals(listOf(sameTime.id), ids(state, otherTaskConv.id))
    assertEquals(listOf(sameTime.id, first.id, direct.id), ids(state, mainCoder.id))
    // A topic's own approval stays in the topic; it is not routed into the main chat.
    assertEquals(listOf(topic.id), ids(state, coderTopic.id))
  }

  @Test
  fun `OQ-01 cross-user task approvals are never routed into a chat`() {
    val crossUser = approval("apr_oq01", coderTaskConv.id, createdAt = 10L, userId = "usr_member", deciderId = "usr_owner")
    val state = mirrorState(listOf(crossUser))
    assertTrue(ids(state, mainCoder.id).isEmpty())
    assertEquals(0, HubSelectors.pendingApprovalCountForBot(state, coder.id))
  }

  @Test
  fun `reducer transition - a requested task approval shows in the task thread and main chat, and resolving it clears both and the badge`() {
    val appr = approval("apr_reduce", coderTaskConv.id, createdAt = 10L)
    val state =
      HubStateReducer.applyAll(
        HubState(bots = listOf(boss, coder)),
        listOf(
          HubEvent.ConversationCreated(1L, 1L, mainCoder),
          HubEvent.ConversationCreated(2L, 2L, coderTaskConv),
          HubEvent.TaskUpdated(3L, 3L, coderTask),
          HubEvent.ApprovalRequested(4L, 4L, appr),
          HubEvent.ApprovalRequested(5L, 5L, appr),
        ),
      )
    assertEquals(listOf(appr.id), ids(state, coderTaskConv.id))
    assertEquals(listOf(appr.id), ids(state, mainCoder.id))
    assertEquals(1, HubSelectors.pendingApprovalCountForBot(state, coder.id))

    for (status in listOf("approved", "denied")) {
      val resolved =
        HubStateReducer.apply(state, HubEvent.ApprovalResolved(6L, 6L, appr.copy(status = status, decidedAt = 6L)))
      assertTrue(ids(resolved, coderTaskConv.id).isEmpty())
      assertTrue(ids(resolved, mainCoder.id).isEmpty())
      assertEquals(ApprovalBadgeIndex.EMPTY, HubSelectors.approvalBadgeIndex(resolved))
    }
  }

  @Test
  fun `mirroredApprovalSource is null in the card's own thread and names the task elsewhere`() {
    val appr = approval("apr_src_label", coderTaskConv.id, createdAt = 10L)
    val state = mirrorState(listOf(appr))

    assertNull(HubSelectors.mirroredApprovalSource(state, appr, coderTaskConv.id))
    val source = HubSelectors.mirroredApprovalSource(state, appr, mainCoder.id)
    assertNotNull(source)
    assertEquals("From task: Add first-class Wiki access", source!!.label)
    assertEquals(coderTaskConv.id, source.conversationId)
    assertEquals(coder.id, source.botId)
    assertTrue(source.isTask)
    assertEquals(coderTask.id, source.taskId)

    val blank = mirrorState(listOf(appr), tasks = listOf(coderTask.copy(title = " ")))
    assertEquals("From task: Background task", HubSelectors.mirroredApprovalSource(blank, appr, mainCoder.id)?.label)
  }

  @Test
  fun `approvalBadgeIndex matches the visible cards and lifts the bot in botChatGroups`() {
    val fromBossTopic = coderTask.copy(sourceConversationId = bossTopic.id)
    val routed = approval("apr_routed", coderTaskConv.id, createdAt = 9_000L)
    val topicOwn = approval("apr_topic_own", bossTopic.id, createdAt = 50L)
    val coderMainOwn = approval("apr_coder_main", mainCoder.id, createdAt = 40L)
    val state =
      mirrorState(
        listOf(routed, topicOwn, coderMainOwn),
        tasks = listOf(fromBossTopic),
        conversations = listOf(mainBoss.copy(updatedAt = 100L), mainCoder.copy(updatedAt = 5_000L), bossTopic, coderTopic, coderTaskConv),
      )
    val index = HubSelectors.approvalBadgeIndex(state)
    for (conv in HubSelectors.chatConversations(state)) {
      assertEquals(conv.id, ids(state, conv.id).size, index.countForConversation(conv.id))
    }
    // Boss: the routed task card and its topic's own card (both in its topic).
    assertEquals(2, index.countForConversation(bossTopic.id))
    assertEquals(2, index.countForBot(boss.id))
    assertEquals(9_000L, index.latestAtForBot(boss.id))
    assertEquals(1, index.countForBot(coder.id))
    assertEquals(boss.id, HubSelectors.botChatGroups(state).first().bot.id)

    val resolved = state.copy(approvals = state.approvals.mapValues { it.value.copy(status = "approved") })
    assertEquals(ApprovalBadgeIndex.EMPTY, HubSelectors.approvalBadgeIndex(resolved))
    assertEquals(coder.id, HubSelectors.botChatGroups(resolved).first().bot.id)
  }
}
