package dev.bokybot.app.ui.components

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.Rect
import android.util.LruCache
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.FilterQuality
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import coil3.ImageLoader
import coil3.compose.AsyncImage
import coil3.request.ImageRequest
import java.io.ByteArrayOutputStream
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/**
 * Native 32x32 pixel avatar renderer ported from `packages/ui/src/bots/pixel-avatar.ts`.
 *
 * Supports named presets (`preset:boss`, `preset:coder`, `preset:researcher`, `preset:sysadmin`),
 * encoded builder presets (`preset:px1-<base36>`), and safe fallback (`BASE`), rendering
 * crisp nearest-neighbor Android [Bitmap]s and 96x96 PNG bytes for [BotCache] widgets/shortcuts.
 */
object PixelAvatarRenderer {
  private const val GRID = 32
  private const val DY = 3
  private const val PNG_SIZE = 96

  private val PRESET_KEY_REGEX = Regex("^preset:([a-z0-9-]{1,32})$")
  private val PX1_REGEX = Regex("^px1-([0-9a-z]{1,9})$")

  private val bitmapCache = LruCache<String, Bitmap>(128)

  private data class Parts(
    val robot: Int = 0,
    val skin: String = "honey",
    val hair: String = "crop",
    val hairc: String = "chestnut",
    val eyes: String = "round",
    val eyec: String = "brown",
    val brows: String = "arch",
    val mouth: String = "smile",
    val beard: String = "none",
    val beardc: String = "hair",
    val eyewear: String = "none",
    val hat: String = "none",
    val hatc: String = "red",
    val freckles: Int = 0,
    val blush: Int = 1,
    val starclip: Int = 0,
    val earring: Int = 0,
    val stareye: Int = 0,
    val antenna: Int = 0,
  )

  private class Palette(val key: String, val shades: IntArray)

  private class EyePalette(val key: String, val iris: Int, val glow: IntArray)

  private val SKINS = listOf(
    Palette("porcelain", cols("#7a4232", "#e2a88a", "#f8cbb0", "#ffe3cf")),
    Palette("peach", cols("#76402c", "#dc9a74", "#f3bc93", "#ffd6b4")),
    Palette("honey", cols("#6b3522", "#d08a5c", "#eaa874", "#f9c896")),
    Palette("olive", cols("#5e3420", "#b67a4e", "#cf9866", "#e4b585")),
    Palette("bronze", cols("#4a2616", "#93583a", "#ad724c", "#c58c62")),
    Palette("umber", cols("#331a0e", "#6c3f26", "#855134", "#9e6743")),
    Palette("deep", cols("#22110a", "#4e2c1a", "#633a24", "#7a4c32")),
  )

  private val METAL = cols("#30343c", "#7d8691", "#a8b0b9", "#d6dce2")

  private val HAIRC = listOf(
    Palette("black", cols("#120c0a", "#2a2020", "#3b2f2c", "#5a4a44")),
    Palette("espresso", cols("#1f1009", "#3e2414", "#563420", "#74492c")),
    Palette("chestnut", cols("#2e1709", "#5c3416", "#7c4a22", "#a06836")),
    Palette("auburn", cols("#3a120a", "#7a2e16", "#9c4120", "#c05e30")),
    Palette("ginger", cols("#5a2408", "#b8571c", "#da7a2c", "#f29e4a")),
    Palette("blonde", cols("#6b4a14", "#c99a3a", "#e6be5e", "#f8de90")),
    Palette("silver", cols("#4a4c55", "#9a9ca6", "#c4c6ce", "#ebecf0")),
    Palette("grey", cols("#34343a", "#66666d", "#88888e", "#b0b0b4")),
    Palette("teal", cols("#0b3a40", "#137a7e", "#1fa3a3", "#4fd0c6")),
    Palette("pink", cols("#5e1a3a", "#c8508a", "#ec7cb0", "#ffb0d4")),
    Palette("purple", cols("#2a1448", "#5e3496", "#7e4fc0", "#a87ee0")),
    Palette("blue", cols("#0f2250", "#2c50a8", "#3f6fd0", "#6e9cf0")),
  )

  private val EYEC = listOf(
    EyePalette("brown", col("#6a3a1c"), cols("#0a3a55", "#1f8fd0", "#4fd2ff", "#d8f8ff")),
    EyePalette("hazel", col("#8a6324"), cols("#4a2a05", "#c77a12", "#ffb53a", "#fff0c0")),
    EyePalette("green", col("#3c7a3a"), cols("#0a4020", "#1fae5a", "#5cf08e", "#dcffe6")),
    EyePalette("blue", col("#2d5fae"), cols("#0b2360", "#2b62d8", "#5aa0ff", "#dceaff")),
    EyePalette("grey", col("#5b6876"), cols("#283848", "#7aa0b8", "#c8ecff", "#ffffff")),
    EyePalette("violet", col("#6a3d9e"), cols("#4a0d3a", "#c03aa0", "#ff7ad8", "#ffe0f6")),
  )

  private val HATC = listOf(
    Palette("red", cols("#4e0e0e", "#a5232a", "#cc3a37", "#ea6556")),
    Palette("orange", cols("#5a2a0a", "#c0601c", "#e2832c", "#f6aa52")),
    Palette("yellow", cols("#6a4a06", "#d4a01a", "#f2c83a", "#ffe680")),
    Palette("green", cols("#14330f", "#2f6326", "#3f8030", "#62a548")),
    Palette("teal", cols("#0a3433", "#16706c", "#22928a", "#4cbcae")),
    Palette("blue", cols("#0f2148", "#284c9c", "#3766c2", "#5f8ee0")),
    Palette("navy", cols("#0b0f1c", "#1d2338", "#2b3350", "#435075")),
    Palette("purple", cols("#2a1546", "#593294", "#7646b8", "#9d70d8")),
    Palette("pink", cols("#5a1838", "#c24a82", "#e470a6", "#fca2c8")),
    Palette("grey", cols("#2c2d31", "#5f6168", "#7f8189", "#a6a8ae")),
    Palette("cream", cols("#5a4a32", "#cdb88f", "#e6d6b0", "#fbf1d6")),
  )

  private val STRAW = cols("#5e3f14", "#b78a3a", "#d9ae55", "#f3d684")
  private val RIBBON = cols("#3a1d0e", "#5c2f17", "#7a4222", "#9a5a32")
  private val GOLD = cols("#6a420c", "#c48a1e", "#f0b93a", "#ffe27a")
  private val DARK = cols("#141117", "#2b2730", "#3d3844", "#5d5768")
  private val CYAN = cols("#0f4a66", "#2aa6d6", "#5fd8f5", "#c8fbff")
  private val TEALG = cols("#0b3d3a", "#1c9a8e", "#3fd0c0", "#b8fff4")
  private val CREAM = cols("#5a3b26", "#d9c49c", "#f4e4c4", "#fffaf0")
  private val PUP = col("#24130c")
  private val WH = col("#fffaf0")
  private val TONGUE = col("#d8545a")
  private val INNER = col("#5a1a1a")
  private val TEETH = col("#fff4e6")

  private val HAIR_KEYS = listOf("crop", "sidepart", "messy", "bob", "long", "bun", "mohawk", "afro", "bald")
  private val EYE_KEYS = listOf("round", "wink", "sleepy", "happy", "sparkle", "determined", "glowing", "dot")
  private val BROW_KEYS = listOf("none", "thin", "arch", "thick", "angry", "curious", "bushy")
  private val MOUTH_KEYS = listOf("smile", "grin", "open", "smirk", "neutral", "tongue")
  private val BEARD_KEYS = listOf("none", "mustache", "goatee", "beard", "stubble")
  private val BEARDC_KEYS = listOf("hair") + HAIRC.map { it.key }
  private val WEAR_KEYS = listOf("none", "round", "square", "shades", "mask", "monocle", "patch")
  private val HAT_KEYS = listOf("none", "straw", "beanie", "bandana", "visor", "knit", "cap", "phones", "crown", "party")

  private val BOT_PRESETS = mapOf(
    "boss" to Parts(skin = "bronze", hair = "sidepart", hairc = "black", eyes = "determined", brows = "thick", mouth = "smirk", beard = "stubble", hat = "crown", blush = 0),
    "coder" to Parts(skin = "olive", hair = "messy", hairc = "purple", eyec = "green", mouth = "grin", eyewear = "square", hat = "phones", hatc = "teal"),
    "researcher" to Parts(skin = "porcelain", hair = "bun", hairc = "auburn", eyes = "sparkle", eyec = "blue", brows = "curious", mouth = "open", eyewear = "monocle", freckles = 1),
    "sysadmin" to Parts(skin = "umber", hair = "crop", hairc = "black", eyes = "sleepy", brows = "thick", mouth = "neutral", beard = "beard", hat = "beanie", hatc = "navy", blush = 0),
  )

  private val HEAD = mk(listOf(
    intArrayOf(4, 12, 15), intArrayOf(5, 10, 15), intArrayOf(6, 9, 15),
    intArrayOf(7, 8, 15), intArrayOf(8, 8, 15),
  ) + rowsFrom(9, 20, 7, 15) + listOf(
    intArrayOf(21, 8, 15), intArrayOf(22, 8, 15), intArrayOf(23, 9, 15),
    intArrayOf(24, 10, 15), intArrayOf(25, 12, 15),
  ))
  private val EARS = mk(listOf(
    intArrayOf(15, 6, 7), intArrayOf(16, 5, 7), intArrayOf(17, 5, 7), intArrayOf(18, 6, 7),
  ))
  private val ROBOT = mk(listOf(
    intArrayOf(5, 10, 15), intArrayOf(6, 8, 15),
  ) + rowsFrom(7, 23, 7, 15) + listOf(
    intArrayOf(24, 8, 15), intArrayOf(25, 10, 15),
  ))
  private val BOLTS = mk(listOf(
    intArrayOf(14, 5, 6), intArrayOf(15, 4, 6), intArrayOf(16, 4, 6), intArrayOf(17, 4, 6), intArrayOf(18, 5, 6),
  ))
  private val SOCKETS = mk(listOf(
    intArrayOf(14, 11, 12), intArrayOf(15, 10, 13), intArrayOf(16, 10, 13), intArrayOf(17, 11, 12),
  ))
  private val GRILLE = mk(listOf(
    intArrayOf(20, 12, 15), intArrayOf(21, 12, 15), intArrayOf(22, 12, 15),
  ))

  private val HAIR_CROP_FRONT = mk(listOf(
    intArrayOf(3, 11, 15), intArrayOf(4, 9, 15), intArrayOf(5, 8, 15), intArrayOf(6, 7, 15),
    intArrayOf(7, 6, 15), intArrayOf(8, 6, 15), intArrayOf(9, 6, 15), intArrayOf(10, 6, 15),
    intArrayOf(11, 6, 15), intArrayOf(12, 6, 7, 9, 10, 13, 15), intArrayOf(13, 6, 7), intArrayOf(14, 7, 7),
  ))
  private val HAIR_SIDEPART_FRONT = mk(listOf(
    intArrayOf(3, 11, 20), intArrayOf(4, 9, 22), intArrayOf(5, 8, 23), intArrayOf(6, 7, 24),
    intArrayOf(7, 6, 25), intArrayOf(8, 6, 25), intArrayOf(9, 6, 25), intArrayOf(10, 6, 25),
    intArrayOf(11, 6, 25), intArrayOf(12, 6, 17, 23, 25), intArrayOf(13, 6, 11, 24, 25),
    intArrayOf(14, 6, 8, 24, 24), intArrayOf(15, 7, 7),
  ), mirror = false)
  private val HAIR_MESSY_FRONT = union(
    mk(listOf(
      intArrayOf(1, 10, 10, 14, 15), intArrayOf(2, 9, 11, 13, 15), intArrayOf(3, 9, 15),
      intArrayOf(4, 8, 15), intArrayOf(5, 7, 15), intArrayOf(6, 6, 15), intArrayOf(7, 5, 15),
      intArrayOf(8, 5, 15), intArrayOf(9, 6, 15), intArrayOf(10, 6, 15), intArrayOf(11, 6, 15),
      intArrayOf(12, 6, 8, 10, 12, 15, 15), intArrayOf(13, 6, 7), intArrayOf(14, 7, 7),
    )),
    mk(listOf(intArrayOf(0, 20, 20), intArrayOf(1, 19, 21), intArrayOf(2, 19, 21)), mirror = false),
  )
  private val HAIR_BOB_BACK = mk(listOf(
    intArrayOf(4, 8, 15), intArrayOf(5, 6, 15), intArrayOf(6, 5, 15), intArrayOf(7, 4, 15),
    intArrayOf(8, 4, 15), intArrayOf(9, 3, 15), intArrayOf(10, 3, 15), intArrayOf(11, 3, 15),
    intArrayOf(12, 3, 15), intArrayOf(13, 2, 15), intArrayOf(14, 2, 15), intArrayOf(15, 3, 15),
    intArrayOf(16, 3, 15), intArrayOf(17, 2, 15), intArrayOf(18, 2, 15), intArrayOf(19, 3, 15),
    intArrayOf(20, 3, 8), intArrayOf(21, 2, 8), intArrayOf(22, 3, 7), intArrayOf(23, 4, 6),
  ))
  private val HAIR_BOB_FRONT = mk(listOf(
    intArrayOf(3, 11, 15), intArrayOf(4, 9, 15), intArrayOf(5, 7, 15), intArrayOf(6, 6, 15),
    intArrayOf(7, 5, 15), intArrayOf(8, 5, 15), intArrayOf(9, 4, 15), intArrayOf(10, 4, 15),
    intArrayOf(11, 4, 15), intArrayOf(12, 4, 9, 12, 15), intArrayOf(13, 4, 8), intArrayOf(14, 4, 7),
    intArrayOf(15, 3, 7), intArrayOf(16, 3, 7), intArrayOf(17, 4, 7), intArrayOf(18, 4, 7),
    intArrayOf(19, 3, 7), intArrayOf(20, 3, 6), intArrayOf(21, 4, 6), intArrayOf(22, 4, 5),
  ))
  private val HAIR_LONG_BACK = mk(listOf(
    intArrayOf(4, 8, 15), intArrayOf(5, 6, 15), intArrayOf(6, 5, 15),
  ) + rowsFrom(7, 27, 4, 15) + listOf(intArrayOf(28, 5, 9)))
  private val HAIR_LONG_FRONT = mk(listOf(
    intArrayOf(3, 11, 15), intArrayOf(4, 9, 15), intArrayOf(5, 7, 15), intArrayOf(6, 6, 15),
    intArrayOf(7, 5, 15), intArrayOf(8, 5, 15), intArrayOf(9, 4, 15), intArrayOf(10, 4, 15),
    intArrayOf(11, 4, 15), intArrayOf(12, 4, 13), intArrayOf(13, 4, 10), intArrayOf(14, 4, 8),
  ) + rowsFrom(15, 26, 4, 7) + listOf(intArrayOf(27, 4, 6)))
  private val HAIR_BUN_BACK = mk(listOf(
    intArrayOf(-1, 13, 15), intArrayOf(0, 12, 15), intArrayOf(1, 12, 15), intArrayOf(2, 12, 15), intArrayOf(3, 13, 15),
  ))
  private val HAIR_BUN_FRONT = mk(listOf(
    intArrayOf(3, 10, 15), intArrayOf(4, 9, 15), intArrayOf(5, 8, 15), intArrayOf(6, 7, 15),
    intArrayOf(7, 7, 15), intArrayOf(8, 6, 15), intArrayOf(9, 6, 15), intArrayOf(10, 6, 15),
    intArrayOf(11, 6, 15), intArrayOf(12, 6, 8), intArrayOf(13, 6, 7), intArrayOf(14, 6, 7), intArrayOf(15, 6, 6),
  ))
  private val HAIR_MOHAWK_SHAVE = mk(listOf(
    intArrayOf(5, 10, 12), intArrayOf(6, 9, 12), intArrayOf(7, 8, 12), intArrayOf(8, 8, 12),
    intArrayOf(9, 7, 13), intArrayOf(10, 7, 13), intArrayOf(11, 7, 15),
  ))
  private val HAIR_MOHAWK_FRONT = mk(listOf(
    intArrayOf(-1, 14, 15), intArrayOf(0, 13, 15),
  ) + rowsFrom(1, 8, 13, 15) + listOf(intArrayOf(9, 14, 15), intArrayOf(10, 14, 15)))
  private val HAIR_AFRO_BACK = mk(listOf(
    intArrayOf(-1, 11, 15), intArrayOf(0, 8, 15), intArrayOf(1, 6, 15), intArrayOf(2, 5, 15),
    intArrayOf(3, 4, 15), intArrayOf(4, 3, 15), intArrayOf(5, 3, 15), intArrayOf(6, 2, 15),
    intArrayOf(7, 2, 15), intArrayOf(8, 3, 15), intArrayOf(9, 2, 15), intArrayOf(10, 2, 15),
    intArrayOf(11, 3, 15), intArrayOf(12, 2, 15), intArrayOf(13, 3, 15), intArrayOf(14, 3, 15),
    intArrayOf(15, 4, 15), intArrayOf(16, 4, 15), intArrayOf(17, 5, 15), intArrayOf(18, 7, 15),
  ))
  private val HAIR_AFRO_FRONT = mk(listOf(
    intArrayOf(8, 6, 15), intArrayOf(9, 5, 15), intArrayOf(10, 5, 15), intArrayOf(11, 5, 15),
    intArrayOf(12, 6, 8, 11, 13),
  ))

  private val FH_MUSTACHE = mk(listOf(intArrayOf(20, 12, 15), intArrayOf(21, 11, 13)))
  private val FH_GOATEE_LIP = mk(listOf(intArrayOf(20, 13, 15)))
  private val FH_GOATEE_CHIN = mk(listOf(intArrayOf(23, 14, 15), intArrayOf(24, 13, 15), intArrayOf(25, 14, 15)))
  private val FH_BEARD = mk(listOf(
    intArrayOf(15, 7, 8), intArrayOf(16, 7, 8), intArrayOf(17, 7, 9), intArrayOf(18, 7, 9),
    intArrayOf(19, 7, 10), intArrayOf(20, 7, 15), intArrayOf(21, 7, 13), intArrayOf(22, 8, 13),
    intArrayOf(23, 8, 15), intArrayOf(24, 8, 15), intArrayOf(25, 9, 15), intArrayOf(26, 10, 15), intArrayOf(27, 12, 15),
  ))
  private val FH_STUBBLE = mk(listOf(
    intArrayOf(19, 7, 8), intArrayOf(20, 7, 12), intArrayOf(21, 7, 13), intArrayOf(22, 8, 13),
    intArrayOf(23, 9, 15), intArrayOf(24, 10, 15), intArrayOf(25, 12, 15),
  ))

  private val WEAR_MASK = minus(
    mk(listOf(
      intArrayOf(13, 10, 12), intArrayOf(14, 8, 15), intArrayOf(15, 7, 15),
      intArrayOf(16, 7, 15), intArrayOf(17, 8, 14), intArrayOf(18, 9, 13),
    )),
    mk(listOf(intArrayOf(15, 11, 12), intArrayOf(16, 11, 12), intArrayOf(17, 11, 12))),
  )
  private val WEAR_SHADES = mk(listOf(
    intArrayOf(14, 8, 14), intArrayOf(15, 8, 14), intArrayOf(16, 9, 14), intArrayOf(17, 10, 13),
  ))
  private val WEAR_PATCH = mk(listOf(
    intArrayOf(14, 10, 13), intArrayOf(15, 9, 14), intArrayOf(16, 9, 14),
    intArrayOf(17, 9, 14), intArrayOf(18, 10, 13),
  ), mirror = false)

  private val HM_STRAW_CROWN = mk(listOf(intArrayOf(1, 12, 15)) + rowsFrom(2, 6, 10, 15))
  private val HM_STRAW_BAND = mk(listOf(intArrayOf(5, 10, 15), intArrayOf(6, 10, 15)))
  private val HM_STRAW_BRIM = mk(listOf(intArrayOf(8, 4, 15), intArrayOf(9, 2, 15), intArrayOf(10, 3, 15)))
  private val HM_BEANIE_DOME = mk(listOf(
    intArrayOf(2, 11, 15), intArrayOf(3, 9, 15), intArrayOf(4, 8, 15), intArrayOf(5, 8, 15),
    intArrayOf(6, 7, 15), intArrayOf(7, 7, 15), intArrayOf(8, 7, 15),
  ))
  private val HM_BEANIE_CUFF = mk(listOf(intArrayOf(9, 6, 15), intArrayOf(10, 6, 15), intArrayOf(11, 6, 15)))
  private val HM_KNIT_DOME = mk(listOf(
    intArrayOf(4, 10, 15), intArrayOf(5, 8, 15), intArrayOf(6, 7, 15), intArrayOf(7, 7, 15), intArrayOf(8, 7, 15),
  ))
  private val HM_KNIT_CUFF = mk(listOf(intArrayOf(9, 6, 15), intArrayOf(10, 6, 15)))
  private val HM_BANDANA = mk(listOf(
    intArrayOf(4, 11, 15), intArrayOf(5, 9, 15), intArrayOf(6, 8, 15), intArrayOf(7, 7, 15),
    intArrayOf(8, 7, 15), intArrayOf(9, 7, 15), intArrayOf(10, 7, 15),
  ))
  private val HM_KNOT = mk(listOf(
    intArrayOf(9, 25, 26), intArrayOf(10, 25, 27), intArrayOf(11, 25, 26), intArrayOf(11, 28, 29),
    intArrayOf(12, 28, 30), intArrayOf(13, 29, 30), intArrayOf(12, 25, 25), intArrayOf(13, 25, 26), intArrayOf(14, 26, 26),
  ), mirror = false)
  private val HM_VISOR_BAND = mk(listOf(intArrayOf(7, 7, 15), intArrayOf(8, 7, 15)))
  private val HM_VISOR_BILL = mk(listOf(intArrayOf(10, 4, 15), intArrayOf(11, 5, 15)))
  private val HM_CAP_DOME = minus(
    mk(listOf(
      intArrayOf(3, 11, 15), intArrayOf(4, 9, 15), intArrayOf(5, 8, 15), intArrayOf(6, 8, 15),
      intArrayOf(7, 7, 15), intArrayOf(8, 7, 15), intArrayOf(9, 7, 15),
    )),
    mk(listOf(intArrayOf(7, 14, 15), intArrayOf(8, 13, 15), intArrayOf(9, 12, 15))),
  )
  private val HM_PHONE_BAND = mk(listOf(
    intArrayOf(1, 12, 15), intArrayOf(2, 10, 11), intArrayOf(3, 8, 9), intArrayOf(4, 7, 7),
    intArrayOf(5, 6, 6), intArrayOf(6, 6, 6),
  ) + rowsFrom(7, 12, 5, 5))
  private val HM_PHONE_CUPS = mk(listOf(intArrayOf(13, 3, 6)) + rowsFrom(14, 18, 2, 6) + listOf(intArrayOf(19, 3, 6)))
  private val HM_CROWN = mk(listOf(
    intArrayOf(1, 9, 9, 15, 15), intArrayOf(2, 9, 9, 14, 15), intArrayOf(3, 9, 10, 13, 15),
    intArrayOf(4, 9, 15), intArrayOf(5, 9, 15), intArrayOf(6, 9, 15),
  ))
  private val HM_CONE = mk(listOf(
    intArrayOf(1, 15, 15), intArrayOf(2, 15, 15), intArrayOf(3, 14, 15), intArrayOf(4, 14, 15),
    intArrayOf(5, 13, 15), intArrayOf(6, 13, 15), intArrayOf(7, 12, 15), intArrayOf(8, 12, 15),
  ))
  private val HM_POM = mk(listOf(intArrayOf(-2, 15, 15), intArrayOf(-1, 15, 15)))
  private val HM_STAR_CLIP = shape(listOf("..#..", ".###.", "#####", ".###.", ".#.#."), 20, 5)
  private val HM_STAR_EYE = shape(listOf("..#..", ".###.", "#####", ".###.", ".#.#."), 18, 14)
  private val HM_EARRING = mk(listOf(intArrayOf(19, 25, 25), intArrayOf(20, 25, 25)), mirror = false)
  private val HM_BALL = mk(listOf(intArrayOf(-2, 15, 15), intArrayOf(-1, 15, 15)))

  private val FIELD_LENGTHS = intArrayOf(
    2, SKINS.size, HAIR_KEYS.size, HAIRC.size, EYE_KEYS.size, EYEC.size,
    BROW_KEYS.size, MOUTH_KEYS.size, BEARD_KEYS.size, BEARDC_KEYS.size,
    WEAR_KEYS.size, HAT_KEYS.size, HATC.size, 2, 2, 2, 2, 2, 2,
  )
  private val MAX_CODE = FIELD_LENGTHS.fold(1L) { acc, len -> acc * len }

  fun renderBitmap(avatar: String?, sizePx: Int = PNG_SIZE): Bitmap {
    val key = "${avatar.orEmpty()}:$sizePx"
    bitmapCache.get(key)?.let { return it }
    val parts = avatarParts(avatar)
    val grid = renderGrid(parts)
    val small = Bitmap.createBitmap(grid, GRID, GRID, Bitmap.Config.ARGB_8888)
    val scaled =
      if (sizePx == GRID) {
        small
      } else {
        val out = Bitmap.createBitmap(sizePx, sizePx, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(out)
        val paint = Paint().apply { isFilterBitmap = false }
        canvas.drawBitmap(small, Rect(0, 0, GRID, GRID), Rect(0, 0, sizePx, sizePx), paint)
        small.recycle()
        out
      }
    bitmapCache.put(key, scaled)
    return scaled
  }

  fun renderPngBytes(avatar: String?): ByteArray {
    val bitmap = renderBitmap(avatar, PNG_SIZE)
    val out = ByteArrayOutputStream()
    bitmap.compress(Bitmap.CompressFormat.PNG, 100, out)
    return out.toByteArray()
  }

  private fun avatarParts(avatar: String?): Parts {
    val key = PRESET_KEY_REGEX.matchEntire(avatar.orEmpty())?.groupValues?.getOrNull(1) ?: return Parts()
    BOT_PRESETS[key]?.let { return it }
    decodePx1(key)?.let { return it }
    return Parts()
  }

  private fun decodePx1(code: String): Parts? {
    val digits = PX1_REGEX.matchEntire(code)?.groupValues?.getOrNull(1) ?: return null
    var n = digits.toLongOrNull(36) ?: return null
    if (n >= MAX_CODE) return null
    val idx = IntArray(FIELD_LENGTHS.size)
    for (i in FIELD_LENGTHS.indices) {
      val radix = FIELD_LENGTHS[i]
      idx[i] = (n % radix).toInt()
      n /= radix
    }
    return Parts(
      robot = idx[0],
      skin = SKINS[idx[1]].key,
      hair = HAIR_KEYS[idx[2]],
      hairc = HAIRC[idx[3]].key,
      eyes = EYE_KEYS[idx[4]],
      eyec = EYEC[idx[5]].key,
      brows = BROW_KEYS[idx[6]],
      mouth = MOUTH_KEYS[idx[7]],
      beard = BEARD_KEYS[idx[8]],
      beardc = BEARDC_KEYS[idx[9]],
      eyewear = WEAR_KEYS[idx[10]],
      hat = HAT_KEYS[idx[11]],
      hatc = HATC[idx[12]].key,
      freckles = idx[13],
      blush = idx[14],
      starclip = idx[15],
      earring = idx[16],
      stareye = idx[17],
      antenna = idx[18],
    )
  }

  private fun renderGrid(s: Parts): IntArray {
    val grid = IntArray(GRID * GRID)
    val robot = s.robot != 0
    val sk = if (robot) METAL else (SKINS.firstOrNull { it.key == s.skin } ?: SKINS[0]).shades
    val hc = (HAIRC.firstOrNull { it.key == s.hairc } ?: HAIRC[0]).shades
    val ec = EYEC.firstOrNull { it.key == s.eyec } ?: EYEC[0]
    val hatc = (HATC.firstOrNull { it.key == s.hatc } ?: HATC[0]).shades
    val fc = if (s.beardc == "hair") hc else (HAIRC.firstOrNull { it.key == s.beardc } ?: HAIRC[0]).shades
    val hatCut =
      when (s.hat) {
        "straw", "bandana", "knit", "cap" -> 8
        "beanie" -> 9
        else -> null
      }

    fun cut(mask: Set<Int>): Set<Int> {
      if (hatCut == null) return mask
      return mask.filterTo(HashSet()) { k -> (k / GRID) - DY >= hatCut }
    }

    if (!robot) {
      when (s.hair) {
        "bob" -> paint(grid, cut(HAIR_BOB_BACK), hc, tex = { x, y -> if ((x + (y shr 1)) % 4 == 0 && y > 11) -1 else null })
        "long" -> paint(grid, cut(HAIR_LONG_BACK), hc, tex = { x, y -> if (x % 3 == 0 && y > 14) -1 else null })
        "bun" -> paint(grid, cut(HAIR_BUN_BACK), hc, px = mirrorPts(listOf(Pt(14, 0, -1), Pt(13, 1, -1))))
        "afro" -> paint(grid, cut(HAIR_AFRO_BACK), hc, tex = { x, y ->
          when {
            (x * 7 + y * 3) % 5 == 0 -> -1
            (x * 5 + y * 11) % 9 == 0 -> -2
            else -> null
          }
        })
      }
    }

    if (robot) {
      paint(grid, ROBOT, METAL, px = mirrorPts(listOf(Pt(9, 8, -2), Pt(9, 9, -1))))
      val strip = mix(METAL[1], METAL[2], 0.4)
      for (x in 8..23) put(grid, x, 11, strip)
      paint(grid, BOLTS, METAL, px = mirrorPts(listOf(Pt(5, 16, -2))))
    } else {
      paint(grid, HEAD, sk)
      paint(grid, EARS, sk)
    }

    if (!robot && s.blush != 0) {
      val bc = mix(sk[2], col("#ff5f74"), 0.42)
      for (x in intArrayOf(9, 10, 21, 22)) {
        put(grid, x, 18, bc)
        blend(grid, x, 19, col("#ff5f74"), 0.22)
      }
    }
    if (!robot && s.freckles != 0) {
      val fr = mix(sk[1], sk[0], 0.45)
      for ((x, y) in listOf(11 to 19, 13 to 19, 12 to 20, 8 to 18, 20 to 19, 18 to 19, 19 to 20, 23 to 18)) {
        put(grid, x, y, fr)
      }
    }

    if (robot) drawRobotEyes(grid, s.eyes, ec) else drawHumanEyes(grid, s.eyes, ec)

    if (!robot) {
      drawBrows(grid, s.brows, hc)
      put(grid, 16, 19, sk[1])
      put(grid, 15, 18, mix(sk[2], sk[3], 0.6))
    }

    if (!robot && s.beard == "stubble") {
      for (k in FH_STUBBLE) {
        val x = k % GRID
        val y = k / GRID - DY
        if ((x + y) % 2 == 0) blend(grid, x, y, fc[1], 0.3)
      }
    }

    if (robot) {
      val lit = s.mouth == "grin" || s.mouth == "open"
      paint(grid, GRILLE, cols("#16191e", "#2a2f37", "#3a414b", "#545c68"), tex = { x, _ ->
        if (lit) (if (x % 2 != 0) ec.glow[2] else ec.glow[1]) else (if (x % 2 != 0) -2 else -1)
      })
    } else {
      drawMouth(grid, s.mouth, sk)
    }

    if (!robot) {
      when (s.beard) {
        "mustache" -> paint(grid, FH_MUSTACHE, fc, mode = Mode.OUTER)
        "goatee" -> {
          paint(grid, FH_GOATEE_LIP, fc, mode = Mode.FLAT)
          paint(grid, FH_GOATEE_CHIN, fc, mode = Mode.OUTER)
        }
        "beard" -> paint(grid, FH_BEARD, fc, tex = { x, y ->
          when {
            (x * 3 + y * 2) % 7 == 0 -> -1
            (x + y * 3) % 11 == 0 -> -2
            else -> null
          }
        })
      }
      if (s.hair == "mohawk") {
        for (k in HAIR_MOHAWK_SHAVE) {
          val x = k % GRID
          val y = k / GRID - DY
          if ((x + y) % 2 == 0) blend(grid, x, y, hc[1], 0.35)
        }
      }
      when (s.hair) {
        "crop" -> paint(grid, cut(HAIR_CROP_FRONT), hc, px = mirrorPts(listOf(
          Pt(12, 5, -1), Pt(14, 6, -1), Pt(11, 7, -1), Pt(10, 8, -1), Pt(13, 9, -1), Pt(9, 10, -1), Pt(12, 10, -1),
        )))
        "sidepart" -> paint(grid, cut(HAIR_SIDEPART_FRONT), hc, px = listOf(
          Pt(20, 4, -3), Pt(19, 5, -1), Pt(18, 6, -1), Pt(17, 7, -1), Pt(16, 8, -1),
          Pt(15, 9, -1), Pt(14, 10, -1), Pt(22, 7, -1), Pt(21, 8, -1), Pt(23, 9, -1),
          Pt(11, 7, -1), Pt(10, 8, -1), Pt(9, 9, -1), Pt(13, 6, -1), Pt(12, 7, -2),
        ))
        "messy" -> paint(grid, cut(HAIR_MESSY_FRONT), hc, px = mirrorPts(listOf(
          Pt(12, 4, -1), Pt(11, 6, -1), Pt(13, 7, -1), Pt(9, 8, -1), Pt(12, 9, -1), Pt(8, 10, -1), Pt(14, 10, -1),
        )))
        "bob" -> paint(grid, cut(HAIR_BOB_FRONT), hc, px = mirrorPts(listOf(
          Pt(11, 5, -1), Pt(10, 6, -1), Pt(13, 7, -1), Pt(12, 8, -1), Pt(8, 9, -1), Pt(7, 10, -1),
          Pt(6, 12, -1), Pt(5, 14, -1), Pt(6, 16, -1), Pt(5, 18, -1), Pt(6, 19, -1), Pt(5, 21, -1),
        )))
        "long" -> paint(grid, cut(HAIR_LONG_FRONT), hc, px = mirrorPts(listOf(
          Pt(13, 5, -1), Pt(12, 7, -1), Pt(11, 9, -1), Pt(10, 11, -1), Pt(6, 14, -1),
          Pt(5, 16, -1), Pt(6, 18, -1), Pt(5, 20, -1), Pt(6, 22, -1), Pt(5, 24, -1),
        )))
        "bun" -> paint(grid, cut(HAIR_BUN_FRONT), hc, px = mirrorPts(listOf(
          Pt(13, 4, -1), Pt(12, 5, -1), Pt(11, 6, -1), Pt(10, 7, -1), Pt(9, 8, -1), Pt(14, 6, -1), Pt(13, 8, -1),
        )))
        "mohawk" -> paint(grid, cut(HAIR_MOHAWK_FRONT), hc, px = mirrorPts(listOf(
          Pt(14, 1, -1), Pt(14, 3, -1), Pt(14, 5, -1), Pt(14, 7, -1),
        )))
        "afro" -> paint(grid, cut(HAIR_AFRO_FRONT), hc, top = false, tex = { x, y ->
          when {
            (x * 7 + y * 3) % 5 == 0 -> -1
            (x * 5 + y * 11) % 9 == 0 -> -2
            else -> null
          }
        })
      }
    }

    drawWear(grid, s.eyewear)
    drawHat(grid, s.hat, hatc)

    if (s.starclip != 0) paint(grid, HM_STAR_CLIP, GOLD, mode = Mode.OUTER, px = listOf(Pt(22, 6, -2)))
    if (s.earring != 0) paint(grid, HM_EARRING, TEALG, mode = Mode.OUTER)
    if (s.stareye != 0) paint(grid, HM_STAR_EYE, CYAN, mode = Mode.OUTER, px = listOf(Pt(20, 16, -2), Pt(19, 15, -2)))
    if (s.antenna != 0) {
      var top = 0
      while (top < 28 && grid[kxy(15, top)] == 0 && grid[kxy(16, top)] == 0) top++
      for (y in 1..top) {
        put(grid, 15, y, col("#aab2bb"))
        put(grid, 16, y, col("#5f6771"))
      }
      paint(grid, HM_BALL, ec.glow, mode = Mode.OUTER)
    }

    return grid
  }

  private enum class Mode { AUTO, OUTER, FLAT }

  private data class Pt(val x: Int, val y: Int, val colorOrShade: Int)

  private fun mirrorPts(list: List<Pt>): List<Pt> =
    list + list.map { Pt(31 - it.x, it.y, it.colorOrShade) }

  private fun drawHumanEyes(grid: IntArray, type: String, ec: EyePalette) {
    for ((x0, side) in listOf(11 to -1, 19 to 1)) {
      val t = if (type == "wink") (if (side < 0) "happy" else "round") else type
      if (t == "glowing") {
        val g = ec.glow
        for (dy in -1..3) for (dx in -1..2) blend(grid, x0 + dx, 15 + dy, g[2], 0.28)
        put(grid, x0, 15, g[1]); put(grid, x0 + 1, 15, g[1])
        put(grid, x0, 16, g[3]); put(grid, x0 + 1, 16, g[2])
        put(grid, x0, 17, g[2]); put(grid, x0 + 1, 17, g[1])
        continue
      }
      val inner = if (side < 0) 1 else 0
      val oX = if (side < 0) -1 else 2
      val pts = when (t) {
        "happy" -> listOf(Pt(-1, 2, PUP), Pt(0, 1, PUP), Pt(1, 1, PUP), Pt(2, 2, PUP))
        "sleepy" -> listOf(Pt(0, 1, PUP), Pt(1, 1, PUP), Pt(oX, 1, PUP), Pt(0, 2, ec.iris), Pt(1, 2, ec.iris))
        "sparkle" -> listOf(Pt(0, 0, PUP), Pt(1, 0, PUP), Pt(oX, 0, PUP), Pt(0, 1, WH), Pt(1, 1, ec.iris), Pt(0, 2, ec.iris), Pt(1, 2, WH))
        "determined" -> listOf(Pt(inner, 0, PUP), Pt(0, 1, WH), Pt(1, 1, ec.iris), Pt(0, 2, ec.iris), Pt(1, 2, ec.iris))
        "dot" -> listOf(Pt(inner, 1, PUP), Pt(inner, 2, PUP))
        else -> listOf(Pt(0, 0, PUP), Pt(1, 0, PUP), Pt(0, 1, WH), Pt(1, 1, ec.iris), Pt(0, 2, ec.iris), Pt(1, 2, ec.iris))
      }
      for (p in pts) put(grid, x0 + p.x, 15 + p.y, p.colorOrShade)
    }
  }

  private fun drawRobotEyes(grid: IntArray, type: String, ec: EyePalette) {
    paint(grid, SOCKETS, cols("#0b0d11", "#12151a", "#1b1f26", "#2c323c"), mode = Mode.FLAT)
    val g = ec.glow
    for ((gx, side) in listOf(11 to -1, 19 to 1)) {
      val t = if (type == "wink") (if (side < 0) "happy" else "round") else type
      val inner = if (side < 0) 1 else 0
      val pts = when (t) {
        "happy" -> listOf(Pt(-1, 1, 2), Pt(0, 0, 2), Pt(1, 0, 2), Pt(2, 1, 2))
        "sleepy" -> listOf(Pt(0, 1, 2), Pt(1, 1, 2))
        "determined" -> listOf(Pt(inner, 0, 3), Pt(0, 1, 2), Pt(1, 1, 2))
        "dot" -> listOf(Pt(inner, 0, 3), Pt(inner, 1, 2))
        else -> listOf(Pt(0, 0, 3), Pt(1, 0, 2), Pt(0, 1, 2), Pt(1, 1, 2))
      }
      for (p in pts) put(grid, gx + p.x, 15 + p.y, g[p.colorOrShade])
    }
  }

  private fun drawBrows(grid: IntArray, kind: String, hc: IntArray) {
    fun both(pts: List<Pair<Int, Int>>, c: Int) {
      for ((x, y) in pts) {
        put(grid, x, y, c)
        put(grid, 31 - x, y, c)
      }
    }
    when (kind) {
      "thin" -> both(listOf(11 to 13, 12 to 13), hc[0])
      "arch" -> both(listOf(10 to 14, 11 to 13, 12 to 13), hc[0])
      "thick" -> {
        both(listOf(11 to 12, 12 to 12), hc[1])
        both(listOf(10 to 13, 11 to 13, 12 to 13, 13 to 13), hc[0])
      }
      "angry" -> both(listOf(10 to 12, 11 to 12, 12 to 13, 13 to 13), hc[0])
      "curious" -> {
        for ((x, y) in listOf(10 to 12, 11 to 12, 12 to 12, 9 to 13)) put(grid, x, y, hc[0])
        for ((x, y) in listOf(21 to 14, 20 to 13, 19 to 13)) put(grid, x, y, hc[0])
      }
      "bushy" -> {
        val grey = HAIRC.first { it.key == "grey" }.shades
        both(listOf(11 to 11, 12 to 11), grey[3])
        both(listOf(10 to 12, 11 to 12, 12 to 12, 13 to 12), grey[2])
        both(listOf(9 to 13, 10 to 13, 11 to 13, 12 to 13, 13 to 13), grey[1])
      }
    }
  }

  private fun drawMouth(grid: IntArray, kind: String, sk: IntArray) {
    val ln = mix(sk[0], col("#8a2a2a"), 0.35)
    when (kind) {
      "grin" -> {
        for ((x, y) in listOf(13 to 21, 18 to 21, 14 to 22, 17 to 22, 15 to 23, 16 to 23)) put(grid, x, y, ln)
        for ((x, y) in listOf(14 to 21, 15 to 21, 16 to 21, 17 to 21)) put(grid, x, y, TEETH)
        for ((x, y) in listOf(15 to 22, 16 to 22)) put(grid, x, y, TONGUE)
      }
      "open" -> {
        for ((x, y) in listOf(15 to 21, 16 to 21, 14 to 22, 17 to 22, 15 to 23, 16 to 23)) put(grid, x, y, ln)
        put(grid, 15, 22, INNER)
        put(grid, 16, 22, TONGUE)
      }
      "smirk" -> for ((x, y) in listOf(14 to 22, 15 to 22, 16 to 22, 17 to 22, 18 to 21)) put(grid, x, y, ln)
      "neutral" -> for ((x, y) in listOf(14 to 22, 15 to 22, 16 to 22, 17 to 22)) put(grid, x, y, ln)
      "tongue" -> {
        for ((x, y) in listOf(14 to 21, 15 to 22, 16 to 22, 17 to 21)) put(grid, x, y, ln)
        put(grid, 16, 23, TONGUE)
        put(grid, 17, 23, mix(TONGUE, ln, 0.5))
      }
      else -> for ((x, y) in listOf(14 to 21, 15 to 22, 16 to 22, 17 to 21)) put(grid, x, y, ln)
    }
  }

  private fun drawWear(grid: IntArray, kind: String) {
    val frame = col("#2a1c16")
    fun both(pts: List<Pair<Int, Int>>, c: Int) {
      for ((x, y) in pts) {
        put(grid, x, y, c)
        put(grid, 31 - x, y, c)
      }
    }
    when (kind) {
      "round" -> {
        both(listOf(
          10 to 14, 11 to 14, 12 to 14, 13 to 14, 9 to 15, 9 to 16, 9 to 17,
          14 to 15, 14 to 16, 14 to 17, 10 to 18, 11 to 18, 12 to 18, 13 to 18,
          15 to 15, 7 to 15, 8 to 15,
        ), frame)
        blend(grid, 10, 15, 0xFFFFFFFF.toInt(), 0.55)
        blend(grid, 18, 15, 0xFFFFFFFF.toInt(), 0.55)
      }
      "square" -> {
        both(listOf(
          9 to 14, 10 to 14, 11 to 14, 12 to 14, 13 to 14, 14 to 14,
          9 to 15, 9 to 16, 9 to 17, 14 to 15, 14 to 16, 14 to 17,
          9 to 18, 10 to 18, 11 to 18, 12 to 18, 13 to 18, 14 to 18,
          15 to 15, 7 to 15, 8 to 15,
        ), col("#3b2a22"))
        both(listOf(10 to 14, 11 to 14), col("#6a4c3c"))
        blend(grid, 10, 15, 0xFFFFFFFF.toInt(), 0.5)
        blend(grid, 17, 15, 0xFFFFFFFF.toInt(), 0.5)
      }
      "shades" -> {
        paint(grid, WEAR_SHADES, cols("#0d0b10", "#141118", "#1d1924", "#2f2c40"), mode = Mode.OUTER)
        both(listOf(15 to 14, 7 to 14), col("#0d0b10"))
        for ((x, y) in listOf(9 to 15, 10 to 15, 17 to 15, 18 to 15, 11 to 16, 19 to 16)) put(grid, x, y, col("#8f9bc4"))
      }
      "mask" -> paint(grid, WEAR_MASK, cols("#0b1024", "#1a2246", "#26315e", "#3d4d8c"))
      "monocle" -> {
        for ((x, y) in listOf(
          18 to 14, 19 to 14, 20 to 14, 21 to 14, 17 to 15, 17 to 16, 17 to 17,
          22 to 15, 22 to 16, 22 to 17, 18 to 18, 19 to 18, 20 to 18, 21 to 18,
        )) put(grid, x, y, GOLD[2])
        put(grid, 18, 14, GOLD[3]); put(grid, 17, 15, GOLD[3])
        put(grid, 21, 18, GOLD[1]); put(grid, 22, 17, GOLD[1])
        for ((x, y) in listOf(22 to 19, 23 to 20, 23 to 21, 24 to 22, 24 to 23, 25 to 24)) put(grid, x, y, GOLD[1])
        blend(grid, 18, 15, 0xFFFFFFFF.toInt(), 0.55)
      }
      "patch" -> {
        paint(grid, WEAR_PATCH, cols("#120e0e", "#2a2222", "#3a3030", "#544646"))
        for ((x, y) in listOf(
          14 to 13, 15 to 13, 16 to 12, 17 to 12, 18 to 11, 19 to 11, 20 to 11,
          21 to 10, 22 to 10, 23 to 10, 24 to 9, 25 to 9, 8 to 14, 7 to 14, 6 to 13,
        )) put(grid, x, y, col("#1a1414"))
      }
    }
  }

  private fun drawHat(grid: IntArray, k: String, hc: IntArray) {
    val weave: (Int, Int) -> Int? = { x, y -> if (((x shr 1) + (y shr 1)) % 2 != 0) -2 else null }
    when (k) {
      "straw" -> {
        paint(grid, HM_STRAW_CROWN, STRAW, mode = Mode.OUTER, tex = weave)
        paint(grid, HM_STRAW_BAND, RIBBON, mode = Mode.FLAT)
        paint(grid, HM_STRAW_BRIM, STRAW, mode = Mode.OUTER, tex = weave)
      }
      "beanie" -> {
        paint(grid, HM_BEANIE_DOME, hc, mode = Mode.OUTER, tex = { x, _ -> if (x % 2 == 0) -1 else null })
        paint(grid, HM_BEANIE_CUFF, hc, mode = Mode.OUTER, tex = { x, _ -> if (x % 2 != 0) -1 else null })
      }
      "knit" -> {
        paint(grid, HM_KNIT_DOME, hc, mode = Mode.OUTER, tex = { x, y -> if ((x + y) % 2 == 0 && y % 2 != 0) -1 else null })
        paint(grid, HM_KNIT_CUFF, hc, mode = Mode.OUTER, tex = { x, _ -> if (x % 2 != 0) -1 else null })
      }
      "bandana" -> {
        paint(grid, HM_BANDANA, hc, mode = Mode.OUTER, tex = { x, y ->
          if (y % 3 == 0 && (x + (if (y % 2 != 0) 2 else 0)) % 4 == 0) col("#fbe9d0") else null
        })
        paint(grid, HM_KNOT, hc, mode = Mode.OUTER)
      }
      "visor" -> {
        paint(grid, HM_VISOR_BAND, hc, mode = Mode.OUTER)
        paint(grid, HM_VISOR_BILL, hc, mode = Mode.OUTER)
      }
      "cap" -> {
        paint(grid, HM_CAP_DOME, hc, mode = Mode.OUTER, tex = { x, y ->
          if ((x == 15 || x == 16) && y < 7) -1 else null
        })
        put(grid, 15, 2, hc[1]); put(grid, 16, 2, hc[1])
        put(grid, 15, 1, hc[0]); put(grid, 16, 1, hc[0])
      }
      "phones" -> {
        paint(grid, HM_PHONE_BAND, DARK, mode = Mode.OUTER)
        paint(grid, HM_PHONE_CUPS, hc, mode = Mode.OUTER, tex = { x, _ -> if (x == 6 || x == 25) -1 else null })
      }
      "crown" -> paint(grid, HM_CROWN, GOLD, mode = Mode.OUTER, px = listOf(
        Pt(12, 5, col("#e0384a")), Pt(19, 5, col("#e0384a")),
        Pt(15, 5, col("#4aa8ff")), Pt(16, 5, col("#4aa8ff")),
      ))
      "party" -> {
        paint(grid, HM_CONE, hc, mode = Mode.OUTER, tex = { _, y -> if (y % 3 == 0) col("#fff3d6") else null })
        paint(grid, HM_POM, CREAM, mode = Mode.OUTER)
      }
    }
  }

  private fun paint(
    grid: IntArray,
    mask: Set<Int>,
    mat: IntArray,
    mode: Mode = Mode.AUTO,
    px: List<Pt> = emptyList(),
    tex: ((Int, Int) -> Int?)? = null,
    top: Boolean = true,
  ) {
    if (mask.isEmpty()) return
    fun has(x: Int, y: Int) = ok(x, y) && kxy(x, y) in mask
    var x0 = 99
    var x1 = -99
    var y0 = 99
    var y1 = -99
    val list = ArrayList<Pair<Int, Int>>(mask.size)
    for (k in mask) {
      val x = k % GRID
      val y = k / GRID - DY
      list.add(x to y)
      x0 = min(x0, x); x1 = max(x1, x); y0 = min(y0, y); y1 = max(y1, y)
    }
    val cx = (x0 + x1) / 2.0
    val cy = (y0 + y1) / 2.0
    val pxMap = if (px.isNotEmpty()) px.associate { kxy(it.x, it.y) to it.colorOrShade } else null
    for ((x, y) in list) {
      val l = has(x - 1, y)
      val r = has(x + 1, y)
      val u = has(x, y - 1)
      val d = has(x, y + 1)
      var c =
        if (mode == Mode.AUTO) {
          when {
            !l || !r || !d || (!u && top) -> 0
            !has(x + 2, y) || !has(x, y + 2) || !has(x + 1, y + 1) -> 1
            (!has(x - 2, y) || !has(x, y - 2) || !has(x - 1, y - 1)) && y <= cy && x <= cx + 1 -> 3
            else -> 2
          }
        } else {
          when {
            !d || (!r && x > cx) -> 1
            (!u || (!l && x < cx)) && y <= cy -> 3
            else -> 2
          }
        }
      if (c == 2 && tex != null) {
        val t = tex(x, y)
        if (t == -1) c = 1
        else if (t == -2) c = 3
        else if (t != null) {
          put(grid, x, y, t)
          continue
        }
      }
      val q = pxMap?.get(kxy(x, y))
      if (q != null && (c != 0 || q == -3)) {
        when (q) {
          -3 -> c = 0
          -1 -> c = 1
          -4 -> c = 2
          -2 -> c = 3
          else -> {
            put(grid, x, y, q)
            continue
          }
        }
      }
      put(grid, x, y, mat[c])
    }
    if (mode == Mode.OUTER) {
      for ((x, y) in list) {
        for ((dx, dy) in listOf(1 to 0, -1 to 0, 0 to 1, 0 to -1)) {
          if (!has(x + dx, y + dy)) put(grid, x + dx, y + dy, mat[0])
        }
      }
    }
  }

  private fun kxy(x: Int, y: Int): Int = (y + DY) * GRID + x

  private fun ok(x: Int, y: Int): Boolean = x in 0 until GRID && (y + DY) in 0 until GRID

  private fun put(grid: IntArray, x: Int, y: Int, argb: Int) {
    if (ok(x, y)) grid[kxy(x, y)] = argb
  }

  private fun blend(grid: IntArray, x: Int, y: Int, argb: Int, alpha: Double) {
    if (!ok(x, y)) return
    val k = kxy(x, y)
    val base = grid[k]
    if (base != 0) grid[k] = mix(base, argb, alpha)
    else if (alpha >= 0.5) grid[k] = argb
  }

  private fun mk(spec: List<IntArray>, mirror: Boolean = true): Set<Int> {
    val set = HashSet<Int>()
    for (row in spec) {
      val y = row[0]
      var i = 1
      while (i + 1 < row.size) {
        for (x in row[i]..row[i + 1]) {
          if (ok(x, y)) set.add(kxy(x, y))
          if (mirror && ok(31 - x, y)) set.add(kxy(31 - x, y))
        }
        i += 2
      }
    }
    return set
  }

  private fun rowsFrom(a: Int, b: Int, x0: Int, x1: Int): List<IntArray> =
    (a..b).map { intArrayOf(it, x0, x1) }

  private fun minus(a: Set<Int>, b: Set<Int>): Set<Int> = a.filterTo(HashSet()) { it !in b }

  private fun union(a: Set<Int>, b: Set<Int>): Set<Int> = HashSet<Int>(a.size + b.size).apply {
    addAll(a)
    addAll(b)
  }

  private fun shape(rows: List<String>, ox: Int, oy: Int): Set<Int> {
    val set = HashSet<Int>()
    rows.forEachIndexed { y, row ->
      row.forEachIndexed { x, ch ->
        if (ch != '.' && ok(ox + x, oy + y)) set.add(kxy(ox + x, oy + y))
      }
    }
    return set
  }

  private fun col(hex: String): Int =
    (0xFF shl 24) or hex.removePrefix("#").toInt(16)

  private fun cols(vararg hexes: String): IntArray = IntArray(hexes.size) { col(hexes[it]) }

  private fun mix(a: Int, b: Int, t: Double): Int {
    val ar = (a ushr 16) and 0xFF
    val ag = (a ushr 8) and 0xFF
    val ab = a and 0xFF
    val br = (b ushr 16) and 0xFF
    val bg = (b ushr 8) and 0xFF
    val bb = b and 0xFF
    val r = (ar + (br - ar) * t).roundToInt().coerceIn(0, 255)
    val g = (ag + (bg - ag) * t).roundToInt().coerceIn(0, 255)
    val bl = (ab + (bb - ab) * t).roundToInt().coerceIn(0, 255)
    return (0xFF shl 24) or (r shl 16) or (g shl 8) or bl
  }
}

@Composable
fun BotAvatarView(
  avatar: String?,
  name: String,
  hubOrigin: String? = null,
  imageLoader: ImageLoader? = null,
  size: Dp = 44.dp,
  isRunning: Boolean = false,
  modifier: Modifier = Modifier,
) {
  val remoteUrl =
    remember(avatar, hubOrigin) {
      when {
        avatar == null -> null
        avatar.startsWith("https://") || avatar.startsWith("http://") -> avatar
        avatar.startsWith("/") && hubOrigin != null -> hubOrigin.trimEnd('/') + avatar
        else -> null
      }
    }

  Box(modifier = modifier.size(size)) {
    Box(
      modifier =
        Modifier
          .fillMaxSize()
          .clip(RoundedCornerShape(12.dp))
          .background(MaterialTheme.colorScheme.surfaceContainerHigh),
      contentAlignment = Alignment.Center,
    ) {
      if (remoteUrl != null && imageLoader != null) {
        val context = LocalContext.current
        AsyncImage(
          model = ImageRequest.Builder(context).data(remoteUrl).build(),
          imageLoader = imageLoader,
          contentDescription = name,
          contentScale = ContentScale.Crop,
          modifier = Modifier.fillMaxSize(),
        )
      } else {
        val bitmap = remember(avatar) { PixelAvatarRenderer.renderBitmap(avatar, 96).asImageBitmap() }
        Image(
          bitmap = bitmap,
          contentDescription = name,
          filterQuality = FilterQuality.None,
          contentScale = ContentScale.Crop,
          modifier = Modifier.fillMaxSize(),
        )
      }
    }
    if (isRunning) {
      Box(
        modifier =
          Modifier
            .align(Alignment.BottomEnd)
            .offset(x = 2.dp, y = 2.dp)
            .size(12.dp)
            .clip(CircleShape)
            .background(Color(0xFF22C55E))
            .border(2.dp, MaterialTheme.colorScheme.surface, CircleShape),
      )
    }
  }
}
