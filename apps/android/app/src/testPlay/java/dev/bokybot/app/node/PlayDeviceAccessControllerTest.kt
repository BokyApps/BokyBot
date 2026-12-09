package dev.bokybot.app.node

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PlayDeviceAccessControllerTest {
  @Test
  fun `play controller stays locked to Level 1 with zero tools and refuses elevated levels`() {
    val controller = PlayDeviceAccessController()
    val snap = controller.state.value
    assertFalse(snap.isSupportedFlavor)
    assertEquals(DeviceAccessLevel.LEVEL_1_NONE, snap.selectedLevel)
    assertEquals(DeviceAccessLevel.LEVEL_1_NONE, snap.effectiveLevel)
    assertTrue(snap.activeTools.isEmpty())
    assertFalse(snap.fgsRunning)

    assertNull(controller.selectLevel(DeviceAccessLevel.LEVEL_1_NONE))
    for (level in listOf(
      DeviceAccessLevel.LEVEL_2_BASIC,
      DeviceAccessLevel.LEVEL_3_SHIZUKU,
      DeviceAccessLevel.LEVEL_4_FULL_ROOT,
    )) {
      val err = controller.selectLevel(level)
      assertNotNull(err)
      assertTrue(err!!.contains("bokybot-foss.apk"))
      assertEquals(DeviceAccessLevel.LEVEL_1_NONE, controller.state.value.selectedLevel)
    }
  }
}
