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
import androidx.compose.material.icons.outlined.CheckBox
import androidx.compose.material.icons.outlined.CheckBoxOutlineBlank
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

internal data class TaskListItem(
  val checked: Boolean,
  val blocks: List<MdBlock>,
)

/**
 * Recognizes a GFM task checkbox prefix (`[ ] `, `[x] `, `[X] `) at the start of an unordered
 * list item and strips it so the renderer can display a read-only checkbox cleanly.
 */
internal fun extractTaskListItem(itemBlocks: List<MdBlock>): TaskListItem? {
  val firstBlock = itemBlocks.firstOrNull() as? MdBlock.ParagraphBlock ?: return null
  val firstInline = firstBlock.inlines.firstOrNull() as? MdInline.TextSpan ?: return null
  val text = firstInline.text
  if (text.length < 4 || text[0] != '[' || text[2] != ']') return null
  val marker = text[1]
  if (marker != ' ' && marker != 'x' && marker != 'X') return null
  if (text[3] != ' ' && text[3] != '\t') return null
  var start = 4
  while (start < text.length && (text[start] == ' ' || text[start] == '\t')) {
    start += 1
  }
  val remainder = text.substring(start)
  val updatedInlines =
    buildList {
      if (remainder.isNotEmpty()) add(MdInline.TextSpan(remainder))
      addAll(firstBlock.inlines.drop(1))
    }
  val updatedBlocks =
    buildList {
      add(MdBlock.ParagraphBlock(updatedInlines))
      addAll(itemBlocks.drop(1))
    }
  return TaskListItem(checked = marker != ' ', blocks = updatedBlocks)
}

internal fun buildMarkdownAnnotatedString(
  inlines: List<MdInline>,
  codeBackground: Color,
  linkColor: Color,
  onOpenExternalUrl: (String) -> Unit,
  missingWikiLinkColor: Color = linkColor.copy(alpha = 0.72f),
  knownWikiSlugs: Set<String>? = null,
  onOpenWikiPage: ((slug: String) -> Unit)? = null,
  onCreateWikiPage: ((slug: String, label: String) -> Unit)? = null,
): AnnotatedString =
  buildAnnotatedString {
    appendInlines(
      inlines = inlines,
      codeBackground = codeBackground,
      linkColor = linkColor,
      missingWikiLinkColor = missingWikiLinkColor,
      knownWikiSlugs = knownWikiSlugs,
      onOpenExternalUrl = onOpenExternalUrl,
      onOpenWikiPage = onOpenWikiPage,
      onCreateWikiPage = onCreateWikiPage,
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
  knownWikiSlugs: Set<String>? = null,
  onOpenWikiPage: ((slug: String) -> Unit)? = null,
  onCreateWikiPage: ((slug: String, label: String) -> Unit)? = null,
  missingWikiLinkColor: Color = MaterialTheme.colorScheme.onSurfaceVariant,
) {
  val parseWikiLinks = onOpenWikiPage != null || onCreateWikiPage != null
  val blocks = remember(markdown, parseWikiLinks) { MarkdownParser.parse(markdown, parseWikiLinks = parseWikiLinks) }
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
          missingWikiLinkColor = missingWikiLinkColor,
          codeBackgroundColor = codeBackgroundColor,
          quoteBorderColor = quoteBorderColor,
          dividerColor = dividerColor,
          tableHeaderBackground = tableHeaderBackground,
          knownWikiSlugs = knownWikiSlugs,
          onOpenWikiPage = onOpenWikiPage,
          onCreateWikiPage = onCreateWikiPage,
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
  missingWikiLinkColor: Color,
  codeBackgroundColor: Color,
  quoteBorderColor: Color,
  dividerColor: Color,
  tableHeaderBackground: Color,
  knownWikiSlugs: Set<String>?,
  onOpenWikiPage: ((slug: String) -> Unit)?,
  onCreateWikiPage: ((slug: String, label: String) -> Unit)?,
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
        missingWikiLinkColor = missingWikiLinkColor,
        codeBackgroundColor = codeBackgroundColor,
        knownWikiSlugs = knownWikiSlugs,
        onOpenWikiPage = onOpenWikiPage,
        onCreateWikiPage = onCreateWikiPage,
      )
    }

    is MdBlock.ParagraphBlock -> {
      InlineText(
        inlines = block.inlines,
        onOpenExternalUrl = onOpenExternalUrl,
        style = baseStyle.copy(color = textColor),
        linkColor = linkColor,
        missingWikiLinkColor = missingWikiLinkColor,
        codeBackgroundColor = codeBackgroundColor,
        knownWikiSlugs = knownWikiSlugs,
        onOpenWikiPage = onOpenWikiPage,
        onCreateWikiPage = onCreateWikiPage,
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
              missingWikiLinkColor = missingWikiLinkColor,
              codeBackgroundColor = codeBackgroundColor,
              quoteBorderColor = quoteBorderColor,
              dividerColor = dividerColor,
              tableHeaderBackground = tableHeaderBackground,
              knownWikiSlugs = knownWikiSlugs,
              onOpenWikiPage = onOpenWikiPage,
              onCreateWikiPage = onCreateWikiPage,
            )
          }
        }
      }
    }

    is MdBlock.BulletListBlock -> {
      Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        block.items.forEach { itemBlocks ->
          val task = extractTaskListItem(itemBlocks)
          Row(verticalAlignment = Alignment.Top) {
            if (task != null) {
              Icon(
                imageVector = if (task.checked) Icons.Outlined.CheckBox else Icons.Outlined.CheckBoxOutlineBlank,
                contentDescription = if (task.checked) "Done" else "Not done",
                tint = if (task.checked) MaterialTheme.colorScheme.primary else textColor.copy(alpha = 0.7f),
                modifier = Modifier.padding(top = 2.dp, start = 2.dp, end = 8.dp).size(18.dp),
              )
            } else {
              Text(
                text = "•",
                style = baseStyle.copy(color = textColor, fontWeight = FontWeight.Bold),
                modifier = Modifier.padding(start = 4.dp, end = 8.dp),
              )
            }
            val renderedBlocks = task?.blocks ?: itemBlocks
            val itemTextColor = if (task?.checked == true) textColor.copy(alpha = 0.65f) else textColor
            val itemStyle =
              if (task?.checked == true) baseStyle.copy(textDecoration = TextDecoration.LineThrough)
              else baseStyle
            Column(
              modifier = Modifier.weight(1f, fill = false),
              verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
              renderedBlocks.forEach { inner ->
                RenderBlock(
                  block = inner,
                  onOpenExternalUrl = onOpenExternalUrl,
                  textColor = itemTextColor,
                  baseStyle = itemStyle,
                  linkColor = linkColor,
                  missingWikiLinkColor = missingWikiLinkColor,
                  codeBackgroundColor = codeBackgroundColor,
                  quoteBorderColor = quoteBorderColor,
                  dividerColor = dividerColor,
                  tableHeaderBackground = tableHeaderBackground,
                  knownWikiSlugs = knownWikiSlugs,
                  onOpenWikiPage = onOpenWikiPage,
                  onCreateWikiPage = onCreateWikiPage,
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
                  missingWikiLinkColor = missingWikiLinkColor,
                  codeBackgroundColor = codeBackgroundColor,
                  quoteBorderColor = quoteBorderColor,
                  dividerColor = dividerColor,
                  tableHeaderBackground = tableHeaderBackground,
                  knownWikiSlugs = knownWikiSlugs,
                  onOpenWikiPage = onOpenWikiPage,
                  onCreateWikiPage = onCreateWikiPage,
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
        missingWikiLinkColor = missingWikiLinkColor,
        codeBackgroundColor = codeBackgroundColor,
        borderColor = dividerColor,
        headerBackground = tableHeaderBackground,
        knownWikiSlugs = knownWikiSlugs,
        onOpenWikiPage = onOpenWikiPage,
        onCreateWikiPage = onCreateWikiPage,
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
  missingWikiLinkColor: Color,
  codeBackgroundColor: Color,
  knownWikiSlugs: Set<String>?,
  onOpenWikiPage: ((slug: String) -> Unit)?,
  onCreateWikiPage: ((slug: String, label: String) -> Unit)?,
) {
  val annotated =
    remember(
      inlines,
      codeBackgroundColor,
      linkColor,
      missingWikiLinkColor,
      knownWikiSlugs,
      onOpenExternalUrl,
      onOpenWikiPage,
      onCreateWikiPage,
    ) {
      buildMarkdownAnnotatedString(
        inlines = inlines,
        codeBackground = codeBackgroundColor,
        linkColor = linkColor,
        onOpenExternalUrl = onOpenExternalUrl,
        missingWikiLinkColor = missingWikiLinkColor,
        knownWikiSlugs = knownWikiSlugs,
        onOpenWikiPage = onOpenWikiPage,
        onCreateWikiPage = onCreateWikiPage,
      )
    }
  Text(text = annotated, style = style)
}

private fun AnnotatedString.Builder.appendInlines(
  inlines: List<MdInline>,
  codeBackground: Color,
  linkColor: Color,
  missingWikiLinkColor: Color,
  knownWikiSlugs: Set<String>?,
  onOpenExternalUrl: (String) -> Unit,
  onOpenWikiPage: ((slug: String) -> Unit)?,
  onCreateWikiPage: ((slug: String, label: String) -> Unit)?,
) {
  for (inline in inlines) {
    when (inline) {
      is MdInline.TextSpan -> append(inline.text)
      is MdInline.StrongSpan -> {
        withStyle(SpanStyle(fontWeight = FontWeight.Bold)) {
          appendInlines(
            inlines = inline.children,
            codeBackground = codeBackground,
            linkColor = linkColor,
            missingWikiLinkColor = missingWikiLinkColor,
            knownWikiSlugs = knownWikiSlugs,
            onOpenExternalUrl = onOpenExternalUrl,
            onOpenWikiPage = onOpenWikiPage,
            onCreateWikiPage = onCreateWikiPage,
          )
        }
      }
      is MdInline.EmphasisSpan -> {
        withStyle(SpanStyle(fontStyle = FontStyle.Italic)) {
          appendInlines(
            inlines = inline.children,
            codeBackground = codeBackground,
            linkColor = linkColor,
            missingWikiLinkColor = missingWikiLinkColor,
            knownWikiSlugs = knownWikiSlugs,
            onOpenExternalUrl = onOpenExternalUrl,
            onOpenWikiPage = onOpenWikiPage,
            onCreateWikiPage = onCreateWikiPage,
          )
        }
      }
      is MdInline.StrikethroughSpan -> {
        withStyle(SpanStyle(textDecoration = TextDecoration.LineThrough)) {
          appendInlines(
            inlines = inline.children,
            codeBackground = codeBackground,
            linkColor = linkColor,
            missingWikiLinkColor = missingWikiLinkColor,
            knownWikiSlugs = knownWikiSlugs,
            onOpenExternalUrl = onOpenExternalUrl,
            onOpenWikiPage = onOpenWikiPage,
            onCreateWikiPage = onCreateWikiPage,
          )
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
          appendInlines(
            inlines = inline.children,
            codeBackground = codeBackground,
            linkColor = linkColor,
            missingWikiLinkColor = missingWikiLinkColor,
            knownWikiSlugs = knownWikiSlugs,
            onOpenExternalUrl = onOpenExternalUrl,
            onOpenWikiPage = onOpenWikiPage,
            onCreateWikiPage = onCreateWikiPage,
          )
        }
        pop()
      }
      is MdInline.WikiLinkSpan -> {
        val isKnown = knownWikiSlugs == null || inline.slug in knownWikiSlugs
        when {
          isKnown && onOpenWikiPage != null -> {
            val wikiStyle =
              SpanStyle(
                color = linkColor,
                fontWeight = FontWeight.Medium,
                textDecoration = TextDecoration.Underline,
              )
            val link =
              LinkAnnotation.Clickable(
                tag = "wiki:${inline.slug}",
                styles =
                  TextLinkStyles(
                    style = wikiStyle,
                    focusedStyle = wikiStyle.copy(background = linkColor.copy(alpha = 0.14f)),
                    hoveredStyle = wikiStyle.copy(background = linkColor.copy(alpha = 0.12f)),
                    pressedStyle = wikiStyle.copy(background = linkColor.copy(alpha = 0.20f)),
                  ),
                linkInteractionListener = { onOpenWikiPage(inline.slug) },
              )
            pushLink(link)
            withStyle(wikiStyle) {
              append(inline.label)
            }
            pop()
          }
          !isKnown && onCreateWikiPage != null -> {
            val createStyle =
              SpanStyle(
                color = missingWikiLinkColor,
                fontStyle = FontStyle.Italic,
                textDecoration = TextDecoration.Underline,
              )
            val link =
              LinkAnnotation.Clickable(
                tag = "wiki-create:${inline.slug}",
                styles =
                  TextLinkStyles(
                    style = createStyle,
                    focusedStyle = createStyle.copy(background = missingWikiLinkColor.copy(alpha = 0.14f)),
                    hoveredStyle = createStyle.copy(background = missingWikiLinkColor.copy(alpha = 0.12f)),
                    pressedStyle = createStyle.copy(background = missingWikiLinkColor.copy(alpha = 0.20f)),
                  ),
                linkInteractionListener = { onCreateWikiPage(inline.slug, inline.label) },
              )
            pushLink(link)
            withStyle(createStyle) {
              append(inline.label)
            }
            pop()
          }
          else -> append(inline.label)
        }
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
  missingWikiLinkColor: Color,
  codeBackgroundColor: Color,
  borderColor: Color,
  headerBackground: Color,
  knownWikiSlugs: Set<String>?,
  onOpenWikiPage: ((slug: String) -> Unit)?,
  onCreateWikiPage: ((slug: String, label: String) -> Unit)?,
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
                missingWikiLinkColor = missingWikiLinkColor,
                codeBackgroundColor = codeBackgroundColor,
                knownWikiSlugs = knownWikiSlugs,
                onOpenWikiPage = onOpenWikiPage,
                onCreateWikiPage = onCreateWikiPage,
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
                missingWikiLinkColor = missingWikiLinkColor,
                codeBackgroundColor = codeBackgroundColor,
                knownWikiSlugs = knownWikiSlugs,
                onOpenWikiPage = onOpenWikiPage,
                onCreateWikiPage = onCreateWikiPage,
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
