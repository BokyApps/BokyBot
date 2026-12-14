package dev.bokybot.app.ui.markdown

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay

internal fun resolveMarkdownLinkColor(
  containerColor: Color,
  isUserBubble: Boolean,
): Color {
  val darkContainer = containerColor.luminance() < 0.5f
  return when {
    darkContainer && isUserBubble -> Color(0xFF7CE0FF)
    darkContainer -> Color(0xFF6BB5FF)
    isUserBubble -> Color(0xFF0A47B5)
    else -> Color(0xFF0B57D0)
  }
}

internal fun buildMarkdownAnnotatedString(
  inlines: List<MdInline>,
  codeBackground: Color,
  linkColor: Color,
  onOpenExternalUrl: (String) -> Unit,
): AnnotatedString =
  buildAnnotatedString {
    appendInlines(
      inlines = inlines,
      codeBackground = codeBackground,
      linkColor = linkColor,
      onOpenExternalUrl = onOpenExternalUrl,
    )
  }

@Composable
fun MarkdownText(
  markdown: String,
  onOpenExternalUrl: (String) -> Unit,
  modifier: Modifier = Modifier,
  textColor: Color = MaterialTheme.colorScheme.onSurface,
  baseStyle: TextStyle = MaterialTheme.typography.bodyMedium,
  linkColor: Color = resolveMarkdownLinkColor(MaterialTheme.colorScheme.surfaceContainerLow, isUserBubble = false),
  codeBackgroundColor: Color = MaterialTheme.colorScheme.surfaceContainerHigh,
  quoteBorderColor: Color = linkColor.copy(alpha = 0.65f),
  dividerColor: Color = MaterialTheme.colorScheme.outlineVariant,
  tableHeaderBackground: Color = MaterialTheme.colorScheme.surfaceContainer,
) {
  val blocks = remember(markdown) { MarkdownParser.parse(markdown) }
  if (blocks.isEmpty()) return

  SelectionContainer(modifier = modifier) {
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
      blocks.forEach { block ->
        RenderBlock(
          block = block,
          onOpenExternalUrl = onOpenExternalUrl,
          textColor = textColor,
          baseStyle = baseStyle,
          linkColor = linkColor,
          codeBackgroundColor = codeBackgroundColor,
          quoteBorderColor = quoteBorderColor,
          dividerColor = dividerColor,
          tableHeaderBackground = tableHeaderBackground,
        )
      }
    }
  }
}

@Composable
private fun RenderBlock(
  block: MdBlock,
  onOpenExternalUrl: (String) -> Unit,
  textColor: Color,
  baseStyle: TextStyle,
  linkColor: Color,
  codeBackgroundColor: Color,
  quoteBorderColor: Color,
  dividerColor: Color,
  tableHeaderBackground: Color,
) {
  when (block) {
    is MdBlock.HeadingBlock -> {
      val headingStyle =
        when (block.level) {
          1 -> MaterialTheme.typography.titleLarge.copy(fontWeight = FontWeight.Bold)
          2 -> MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.Bold)
          3 -> MaterialTheme.typography.titleSmall.copy(fontWeight = FontWeight.SemiBold)
          else -> MaterialTheme.typography.bodyLarge.copy(fontWeight = FontWeight.SemiBold)
        }
      InlineText(
        inlines = block.inlines,
        onOpenExternalUrl = onOpenExternalUrl,
        style = headingStyle.copy(color = textColor),
        linkColor = linkColor,
        codeBackgroundColor = codeBackgroundColor,
      )
    }

    is MdBlock.ParagraphBlock -> {
      InlineText(
        inlines = block.inlines,
        onOpenExternalUrl = onOpenExternalUrl,
        style = baseStyle.copy(color = textColor),
        linkColor = linkColor,
        codeBackgroundColor = codeBackgroundColor,
      )
    }

    is MdBlock.CodeBlock -> {
      FencedCodeBlockView(language = block.language, code = block.code)
    }

    is MdBlock.QuoteBlock -> {
      Row(
        modifier =
          Modifier
            .height(IntrinsicSize.Min)
            .padding(vertical = 2.dp),
      ) {
        Box(
          modifier =
            Modifier
              .width(3.dp)
              .fillMaxHeight()
              .background(quoteBorderColor, RoundedCornerShape(2.dp)),
        )
        Spacer(Modifier.width(10.dp))
        Column(
          modifier = Modifier.weight(1f, fill = false),
          verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
          block.blocks.forEach { inner ->
            RenderBlock(
              block = inner,
              onOpenExternalUrl = onOpenExternalUrl,
              textColor = textColor.copy(alpha = 0.85f),
              baseStyle = baseStyle,
              linkColor = linkColor,
              codeBackgroundColor = codeBackgroundColor,
              quoteBorderColor = quoteBorderColor,
              dividerColor = dividerColor,
              tableHeaderBackground = tableHeaderBackground,
            )
          }
        }
      }
    }

    is MdBlock.BulletListBlock -> {
      Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        block.items.forEach { itemBlocks ->
          Row(verticalAlignment = Alignment.Top) {
            Text(
              text = "•",
              style = baseStyle.copy(color = textColor, fontWeight = FontWeight.Bold),
              modifier = Modifier.padding(start = 4.dp, end = 8.dp),
            )
            Column(
              modifier = Modifier.weight(1f, fill = false),
              verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
              itemBlocks.forEach { inner ->
                RenderBlock(
                  block = inner,
                  onOpenExternalUrl = onOpenExternalUrl,
                  textColor = textColor,
                  baseStyle = baseStyle,
                  linkColor = linkColor,
                  codeBackgroundColor = codeBackgroundColor,
                  quoteBorderColor = quoteBorderColor,
                  dividerColor = dividerColor,
                  tableHeaderBackground = tableHeaderBackground,
                )
              }
            }
          }
        }
      }
    }

    is MdBlock.OrderedListBlock -> {
      Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        block.items.forEachIndexed { idx, itemBlocks ->
          Row(verticalAlignment = Alignment.Top) {
            Text(
              text = "${block.startNumber + idx}.",
              style = baseStyle.copy(color = textColor, fontWeight = FontWeight.Medium),
              modifier = Modifier.padding(start = 2.dp, end = 8.dp),
            )
            Column(
              modifier = Modifier.weight(1f, fill = false),
              verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
              itemBlocks.forEach { inner ->
                RenderBlock(
                  block = inner,
                  onOpenExternalUrl = onOpenExternalUrl,
                  textColor = textColor,
                  baseStyle = baseStyle,
                  linkColor = linkColor,
                  codeBackgroundColor = codeBackgroundColor,
                  quoteBorderColor = quoteBorderColor,
                  dividerColor = dividerColor,
                  tableHeaderBackground = tableHeaderBackground,
                )
              }
            }
          }
        }
      }
    }

    is MdBlock.Table -> {
      MarkdownTableView(
        table = block,
        onOpenExternalUrl = onOpenExternalUrl,
        textColor = textColor,
        baseStyle = baseStyle,
        linkColor = linkColor,
        codeBackgroundColor = codeBackgroundColor,
        borderColor = dividerColor,
        headerBackground = tableHeaderBackground,
      )
    }

    MdBlock.ThematicBreakBlock -> {
      HorizontalDivider(
        modifier = Modifier.padding(vertical = 4.dp),
        color = dividerColor,
      )
    }
  }
}

@Composable
private fun InlineText(
  inlines: List<MdInline>,
  onOpenExternalUrl: (String) -> Unit,
  style: TextStyle,
  linkColor: Color,
  codeBackgroundColor: Color,
) {
  val annotated =
    remember(inlines, codeBackgroundColor, linkColor) {
      buildMarkdownAnnotatedString(
        inlines = inlines,
        codeBackground = codeBackgroundColor,
        linkColor = linkColor,
        onOpenExternalUrl = onOpenExternalUrl,
      )
    }
  Text(text = annotated, style = style)
}

private fun AnnotatedString.Builder.appendInlines(
  inlines: List<MdInline>,
  codeBackground: Color,
  linkColor: Color,
  onOpenExternalUrl: (String) -> Unit,
) {
  for (inline in inlines) {
    when (inline) {
      is MdInline.TextSpan -> append(inline.text)
      is MdInline.StrongSpan -> {
        withStyle(SpanStyle(fontWeight = FontWeight.Bold)) {
          appendInlines(inline.children, codeBackground, linkColor, onOpenExternalUrl)
        }
      }
      is MdInline.EmphasisSpan -> {
        withStyle(SpanStyle(fontStyle = FontStyle.Italic)) {
          appendInlines(inline.children, codeBackground, linkColor, onOpenExternalUrl)
        }
      }
      is MdInline.StrikethroughSpan -> {
        withStyle(SpanStyle(textDecoration = TextDecoration.LineThrough)) {
          appendInlines(inline.children, codeBackground, linkColor, onOpenExternalUrl)
        }
      }
      is MdInline.CodeSpan -> {
        withStyle(
          SpanStyle(
            fontFamily = FontFamily.Monospace,
            fontSize = 13.sp,
            background = codeBackground,
          ),
        ) {
          append(" ${inline.code} ")
        }
      }
      is MdInline.LinkSpan -> {
        val linkStyle =
          SpanStyle(
            color = linkColor,
            textDecoration = TextDecoration.Underline,
            fontWeight = FontWeight.Medium,
          )
        val link =
          LinkAnnotation.Clickable(
            tag = "external_url",
            styles =
              TextLinkStyles(
                style = linkStyle,
                focusedStyle = linkStyle.copy(background = linkColor.copy(alpha = 0.14f)),
                hoveredStyle = linkStyle.copy(background = linkColor.copy(alpha = 0.12f)),
                pressedStyle = linkStyle.copy(background = linkColor.copy(alpha = 0.20f)),
              ),
            linkInteractionListener = { onOpenExternalUrl(inline.url) },
          )
        pushLink(link)
        withStyle(linkStyle) {
          appendInlines(inline.children, codeBackground, linkColor, onOpenExternalUrl)
        }
        pop()
      }
      MdInline.HardBreakSpan,
      MdInline.SoftBreakSpan,
      -> append('\n')
    }
  }
}

@Composable
private fun FencedCodeBlockView(
  language: String?,
  code: String,
) {
  @Suppress("DEPRECATION")
  val clipboard = LocalClipboardManager.current
  var copied by remember { mutableStateOf(false) }

  LaunchedEffect(copied) {
    if (copied) {
      delay(1_800L)
      copied = false
    }
  }

  Surface(
    shape = RoundedCornerShape(10.dp),
    color = MaterialTheme.colorScheme.surfaceContainerHigh,
    modifier =
      Modifier
        .fillMaxWidth()
        .border(1.dp, MaterialTheme.colorScheme.outlineVariant, RoundedCornerShape(10.dp)),
  ) {
    Column {
      Row(
        modifier =
          Modifier
            .fillMaxWidth()
            .background(MaterialTheme.colorScheme.surfaceContainer)
            .padding(start = 12.dp, end = 4.dp, top = 2.dp, bottom = 2.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.SpaceBetween,
      ) {
        Text(
          text = language ?: "code",
          style = MaterialTheme.typography.labelSmall.copy(fontFamily = FontFamily.Monospace),
          color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        IconButton(
          onClick = {
            clipboard.setText(AnnotatedString(code))
            copied = true
          },
          modifier = Modifier.size(32.dp),
        ) {
          Icon(
            imageVector = if (copied) Icons.Outlined.Check else Icons.Outlined.ContentCopy,
            contentDescription = if (copied) "Copied" else "Copy code",
            modifier = Modifier.size(16.dp),
            tint = if (copied) MaterialTheme.colorScheme.tertiary else MaterialTheme.colorScheme.onSurfaceVariant,
          )
        }
      }
      Box(
        modifier =
          Modifier
            .fillMaxWidth()
            .horizontalScroll(rememberScrollState())
            .padding(12.dp),
      ) {
        Text(
          text = code,
          style =
            MaterialTheme.typography.bodySmall.copy(
              fontFamily = FontFamily.Monospace,
              lineHeight = 18.sp,
            ),
          color = MaterialTheme.colorScheme.onSurface,
          softWrap = false,
        )
      }
    }
  }
}

@Composable
private fun MarkdownTableView(
  table: MdBlock.Table,
  onOpenExternalUrl: (String) -> Unit,
  textColor: Color,
  baseStyle: TextStyle,
  linkColor: Color,
  codeBackgroundColor: Color,
  borderColor: Color,
  headerBackground: Color,
) {
  val colCount =
    maxOf(
      table.headers.size,
      table.rows.maxOfOrNull { it.size } ?: 0,
    )
  if (colCount == 0) return

  Box(
    modifier =
      Modifier
        .fillMaxWidth()
        .horizontalScroll(rememberScrollState())
        .clip(RoundedCornerShape(8.dp))
        .border(1.dp, borderColor, RoundedCornerShape(8.dp)),
  ) {
    Column {
      if (table.headers.isNotEmpty()) {
        Row(modifier = Modifier.background(headerBackground)) {
          for (c in 0 until colCount) {
            val cell = table.headers.getOrNull(c).orEmpty()
            Box(
              modifier =
                Modifier
                  .width(130.dp)
                  .padding(8.dp),
            ) {
              InlineText(
                inlines = cell,
                onOpenExternalUrl = onOpenExternalUrl,
                style = baseStyle.copy(fontWeight = FontWeight.SemiBold, color = textColor),
                linkColor = linkColor,
                codeBackgroundColor = codeBackgroundColor,
              )
            }
          }
        }
        HorizontalDivider(color = borderColor)
      }
      table.rows.forEachIndexed { rIdx, row ->
        Row {
          for (c in 0 until colCount) {
            val cell = row.getOrNull(c).orEmpty()
            Box(
              modifier =
                Modifier
                  .width(130.dp)
                  .padding(8.dp),
            ) {
              InlineText(
                inlines = cell,
                onOpenExternalUrl = onOpenExternalUrl,
                style = baseStyle.copy(color = textColor),
                linkColor = linkColor,
                codeBackgroundColor = codeBackgroundColor,
              )
            }
          }
        }
        if (rIdx < table.rows.lastIndex) {
          HorizontalDivider(color = borderColor)
        }
      }
    }
  }
}
