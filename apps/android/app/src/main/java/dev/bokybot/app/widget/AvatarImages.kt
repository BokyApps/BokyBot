package dev.bokybot.app.widget

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.BitmapShader
import android.graphics.Canvas
import android.graphics.Matrix
import android.graphics.Paint
import android.graphics.Shader
import android.graphics.Typeface
import androidx.core.content.ContextCompat
import dev.bokybot.app.R

/**
 * The avatar bitmaps a widget, a shortcut and the configure activity draw (AA-05).
 *
 * A RemoteViews widget takes a [Bitmap], not a drawable, so the avatar is cropped to a
 * square, masked to a circle here and handed over as pixels. Decoding is bounded: the cache
 * already refuses a PNG whose header is over 256 px ([dev.bokybot.app.core.BotCache]), and
 * [load] still asks [BitmapFactory] for at most about twice [MAX_PX] before scaling down.
 */
internal object AvatarImages {
  /** The design's avatar is 96 px; 192 gives a sharp 3× widget without the decode cost. */
  const val MAX_PX = 192

  /** The safe zone of an adaptive icon: its 108 dp canvas holds a 72 dp image. */
  private const val ADAPTIVE_PX = 108

  fun load(path: String?, maxPx: Int = MAX_PX): Bitmap? {
    if (path == null) return null
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    try {
      BitmapFactory.decodeFile(path, bounds)
    } catch (_: Exception) {
      return null
    }
    if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
    val options =
      BitmapFactory.Options().apply {
        inSampleSize = sampleSize(bounds.outWidth, bounds.outHeight, maxPx)
        inPreferredConfig = Bitmap.Config.ARGB_8888
      }
    return try {
      BitmapFactory.decodeFile(path, options)
    } catch (_: Exception) {
      null
    } catch (_: OutOfMemoryError) {
      null
    }
  }

  /** The power-of-two sample that keeps a decode near [maxPx], never below one. */
  fun sampleSize(width: Int, height: Int, maxPx: Int): Int {
    var sample = 1
    while (width / (sample * 2) >= maxPx && height / (sample * 2) >= maxPx) sample *= 2
    return sample
  }

  /** The avatar as a circle of [sizePx], center-cropped so a wide image is not squashed. */
  fun circle(bitmap: Bitmap, sizePx: Int = MAX_PX): Bitmap {
    val size = maxOf(1, sizePx)
    val output = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888)
    val canvas = Canvas(output)
    val paint = Paint(Paint.ANTI_ALIAS_FLAG)
    val scale = size.toFloat() / minOf(bitmap.width, bitmap.height)
    val matrix =
      Matrix().apply {
        setScale(scale, scale)
        postTranslate((size - bitmap.width * scale) / 2f, (size - bitmap.height * scale) / 2f)
      }
    paint.shader =
      BitmapShader(bitmap, Shader.TileMode.CLAMP, Shader.TileMode.CLAMP).apply {
        setLocalMatrix(matrix)
      }
    canvas.drawCircle(size / 2f, size / 2f, size / 2f, paint)
    return output
  }

  /** The fallback avatar: a filled circle with the bot's first character. */
  fun initial(context: Context, name: String, sizePx: Int = MAX_PX): Bitmap {
    val size = maxOf(1, sizePx)
    val output = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888)
    val canvas = Canvas(output)
    val background =
      Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = ContextCompat.getColor(context, R.color.widget_avatar_background)
      }
    canvas.drawCircle(size / 2f, size / 2f, size / 2f, background)
    val point = name.trim().let { if (it.isEmpty()) 0 else it.codePointAt(0) }
    val text =
      if (point == 0) "?" else String(Character.toChars(point))
    val paint =
      Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = ContextCompat.getColor(context, R.color.widget_avatar_text)
        textSize = size * 0.5f
        textAlign = Paint.Align.CENTER
        typeface = Typeface.DEFAULT_BOLD
      }
    // Centre on the glyph's own box: a full-height baseline sits too low for a circle.
    val metrics = paint.fontMetrics
    canvas.drawText(text, size / 2f, size / 2f - (metrics.ascent + metrics.descent) / 2f, paint)
    return output
  }

  /** The avatar padded into an adaptive icon's safe zone, for a launcher shortcut. */
  fun adaptive(bitmap: Bitmap): Bitmap {
    val output = Bitmap.createBitmap(ADAPTIVE_PX, ADAPTIVE_PX, Bitmap.Config.ARGB_8888)
    val canvas = Canvas(output)
    val inner = (ADAPTIVE_PX * 2) / 3
    val scaled = circle(bitmap, inner)
    val offset = (ADAPTIVE_PX - inner) / 2f
    canvas.drawBitmap(scaled, offset, offset, null)
    scaled.recycle()
    return output
  }
}
