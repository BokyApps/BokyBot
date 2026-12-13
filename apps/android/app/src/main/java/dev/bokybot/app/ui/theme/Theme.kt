package dev.bokybot.app.ui.theme

import android.os.Build
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.dynamicDarkColorScheme
import androidx.compose.material3.dynamicLightColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.sp
import dev.bokybot.app.core.KeyValue

enum class ThemeMode(val key: String, val label: String) {
  SYSTEM("system", "System default"),
  LIGHT("light", "Light"),
  DARK("dark", "Dark"),
  ;

  companion object {
    fun fromKey(raw: String?): ThemeMode =
      entries.firstOrNull { it.key == raw } ?: SYSTEM
  }
}

class ThemePreferenceStore(private val store: KeyValue) {
  companion object {
    private const val KEY = "ui.themeMode"
  }

  fun get(): ThemeMode = ThemeMode.fromKey(store.get(KEY))

  fun set(mode: ThemeMode) {
    store.put(KEY, mode.key)
  }
}

private val LightColorScheme = lightColorScheme(
  primary = Color(0xFF335C9E),
  onPrimary = Color(0xFFFFFFFF),
  primaryContainer = Color(0xFFD9E2FF),
  onPrimaryContainer = Color(0xFF001944),
  secondary = Color(0xFF565E71),
  onSecondary = Color(0xFFFFFFFF),
  secondaryContainer = Color(0xFFDAE2F9),
  onSecondaryContainer = Color(0xFF131C2B),
  tertiary = Color(0xFF146C55),
  onTertiary = Color(0xFFFFFFFF),
  tertiaryContainer = Color(0xFFA6F2D7),
  onTertiaryContainer = Color(0xFF002118),
  error = Color(0xFFBA1A1A),
  onError = Color(0xFFFFFFFF),
  errorContainer = Color(0xFFFFDAD6),
  onErrorContainer = Color(0xFF410002),
  background = Color(0xFFFBF9FE),
  onBackground = Color(0xFF1A1B20),
  surface = Color(0xFFFBF9FE),
  onSurface = Color(0xFF1A1B20),
  surfaceVariant = Color(0xFFE1E2EC),
  onSurfaceVariant = Color(0xFF44474F),
  surfaceContainerLow = Color(0xFFF5F3F8),
  surfaceContainer = Color(0xFFEFEDF2),
  surfaceContainerHigh = Color(0xFFE9E7ED),
  outline = Color(0xFF74777F),
  outlineVariant = Color(0xFFC4C6D0),
)

private val DarkColorScheme = darkColorScheme(
  primary = Color(0xFFAFC6FF),
  onPrimary = Color(0xFF002D6C),
  primaryContainer = Color(0xFF134385),
  onPrimaryContainer = Color(0xFFD9E2FF),
  secondary = Color(0xFFBEC6DC),
  onSecondary = Color(0xFF283041),
  secondaryContainer = Color(0xFF3E4759),
  onSecondaryContainer = Color(0xFFDAE2F9),
  tertiary = Color(0xFF8AD6BB),
  onTertiary = Color(0xFF00382B),
  tertiaryContainer = Color(0xFF00513F),
  onTertiaryContainer = Color(0xFFA6F2D7),
  error = Color(0xFFFFB4AB),
  onError = Color(0xFF690005),
  errorContainer = Color(0xFF93000A),
  onErrorContainer = Color(0xFFFFDAD6),
  background = Color(0xFF121318),
  onBackground = Color(0xFFE3E2E8),
  surface = Color(0xFF121318),
  onSurface = Color(0xFFE3E2E8),
  surfaceVariant = Color(0xFF44474F),
  onSurfaceVariant = Color(0xFFC4C6D0),
  surfaceContainerLow = Color(0xFF1A1B20),
  surfaceContainer = Color(0xFF1E2025),
  surfaceContainerHigh = Color(0xFF292A2F),
  outline = Color(0xFF8E9099),
  outlineVariant = Color(0xFF44474F),
)

private val BokyTypography =
  Typography(
    headlineSmall = TextStyle(
      fontFamily = FontFamily.SansSerif,
      fontWeight = FontWeight.SemiBold,
      fontSize = 22.sp,
      lineHeight = 28.sp,
      letterSpacing = 0.sp,
    ),
    titleLarge = TextStyle(
      fontFamily = FontFamily.SansSerif,
      fontWeight = FontWeight.SemiBold,
      fontSize = 20.sp,
      lineHeight = 26.sp,
      letterSpacing = 0.sp,
    ),
    titleMedium = TextStyle(
      fontFamily = FontFamily.SansSerif,
      fontWeight = FontWeight.SemiBold,
      fontSize = 16.sp,
      lineHeight = 22.sp,
      letterSpacing = 0.1.sp,
    ),
    titleSmall = TextStyle(
      fontFamily = FontFamily.SansSerif,
      fontWeight = FontWeight.SemiBold,
      fontSize = 14.sp,
      lineHeight = 20.sp,
      letterSpacing = 0.1.sp,
    ),
    bodyLarge = TextStyle(
      fontFamily = FontFamily.SansSerif,
      fontWeight = FontWeight.Normal,
      fontSize = 16.sp,
      lineHeight = 23.sp,
      letterSpacing = 0.15.sp,
    ),
    bodyMedium = TextStyle(
      fontFamily = FontFamily.SansSerif,
      fontWeight = FontWeight.Normal,
      fontSize = 15.sp,
      lineHeight = 21.sp,
      letterSpacing = 0.15.sp,
    ),
    bodySmall = TextStyle(
      fontFamily = FontFamily.SansSerif,
      fontWeight = FontWeight.Normal,
      fontSize = 13.sp,
      lineHeight = 18.sp,
      letterSpacing = 0.15.sp,
    ),
    labelLarge = TextStyle(
      fontFamily = FontFamily.SansSerif,
      fontWeight = FontWeight.Medium,
      fontSize = 14.sp,
      lineHeight = 20.sp,
      letterSpacing = 0.1.sp,
    ),
    labelMedium = TextStyle(
      fontFamily = FontFamily.SansSerif,
      fontWeight = FontWeight.Medium,
      fontSize = 12.sp,
      lineHeight = 16.sp,
      letterSpacing = 0.25.sp,
    ),
    labelSmall = TextStyle(
      fontFamily = FontFamily.SansSerif,
      fontWeight = FontWeight.Medium,
      fontSize = 11.sp,
      lineHeight = 15.sp,
      letterSpacing = 0.3.sp,
    ),
  )

@Composable
fun BokyBotTheme(
  themeMode: ThemeMode = ThemeMode.SYSTEM,
  dynamicColor: Boolean = true,
  content: @Composable () -> Unit,
) {
  val darkTheme =
    when (themeMode) {
      ThemeMode.SYSTEM -> isSystemInDarkTheme()
      ThemeMode.LIGHT -> false
      ThemeMode.DARK -> true
    }

  val colorScheme =
    if (dynamicColor && Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      val context = LocalContext.current
      if (darkTheme) dynamicDarkColorScheme(context) else dynamicLightColorScheme(context)
    } else {
      if (darkTheme) DarkColorScheme else LightColorScheme
    }

  MaterialTheme(
    colorScheme = colorScheme,
    typography = BokyTypography,
    content = content,
  )
}
