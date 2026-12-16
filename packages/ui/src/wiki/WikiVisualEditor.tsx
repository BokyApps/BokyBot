/**
 * OB-56: the visual half of the wiki page editor. This module is deliberately separate from
 * `WikiBodyEditor` and loaded with `React.lazy`, so TipTap, ProseMirror and marked form their own
 * Vite chunk and never enter the chat's entry bundle. It is also the module that owns the
 * markdown round-trip gate (`inspectMarkdown`), because that check needs the same extensions.
 *
 * Everything the editor shows came from a wiki page, i.e. from a model or the user: no raw HTML
 * (the gate refuses it), no image extension, links validated by the Link extension and again by
 * `parseMarkdownSafe` (INV-21; AGENTS.md §4).
 */
import type { Editor, JSONContent } from "@tiptap/core";
import { EditorContent, useEditor, useEditorState } from "@tiptap/react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { safeHref } from "../shared/links.ts";
import {
  editorExtensions,
  inspectMarkdown,
  parseMarkdownSafe,
} from "./markdown.ts";

export { inspectMarkdown };

export interface WikiVisualEditorProps {
  value: string;
  onChange: (markdown: string) => void;
  label: string;
  disabled: boolean;
  knownSlugs?: ReadonlySet<string>;
}

const TOOL_BUTTON =
  "min-h-11 min-w-11 md:min-h-9 md:min-w-0 shrink-0 rounded-md border border-border px-2 text-xs text-fg aria-pressed:border-accent aria-pressed:bg-surface-2 disabled:opacity-50";

function ToolButton({
  label,
  pressed,
  disabled,
  onClick,
  children,
}: {
  label: string;
  pressed?: boolean;
  disabled: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={pressed}
      disabled={disabled}
      onClick={onClick}
      className={TOOL_BUTTON}
    >
      {children}
    </button>
  );
}

function Toolbar({ editor, disabled }: { editor: Editor; disabled: boolean }) {
  // `useEditorState` re-renders only when one of these booleans changes; the editor is never
  // re-rendered on every transaction.
  const active = useEditorState({
    editor,
    selector: ({ editor }) => ({
      h1: editor.isActive("heading", { level: 1 }),
      h2: editor.isActive("heading", { level: 2 }),
      h3: editor.isActive("heading", { level: 3 }),
      bold: editor.isActive("bold"),
      italic: editor.isActive("italic"),
      strike: editor.isActive("strike"),
      code: editor.isActive("code"),
      codeBlock: editor.isActive("codeBlock"),
      bulletList: editor.isActive("bulletList"),
      orderedList: editor.isActive("orderedList"),
      taskList: editor.isActive("taskList"),
      blockquote: editor.isActive("blockquote"),
      link: editor.isActive("link"),
    }),
  });

  const run = (command: () => boolean) => {
    if (!disabled) command();
  };

  const editLink = () => {
    if (disabled || typeof window === "undefined") return;
    const previous = editor.getAttributes("link").href;
    const raw = window.prompt(
      "Link address (http, https or mailto)",
      typeof previous === "string" ? previous : "https://",
    );
    if (raw === null) return;
    if (!raw.trim()) {
      editor.chain().focus().extendMarkRange("link").unsetLink().run();
      return;
    }
    const href = safeHref(raw);
    // A refused scheme leaves the selection alone: no link is better than a dangerous one.
    if (!href) return;
    editor.chain().focus().extendMarkRange("link").setLink({ href }).run();
  };

  return (
    <div
      role="toolbar"
      aria-label="Formatting"
      className="sticky top-0 z-10 flex min-w-0 items-center gap-1 overflow-x-auto overscroll-x-contain rounded-card md:static md:flex-wrap md:overflow-visible border border-border bg-surface p-1"
    >
      <ToolButton
        label="Heading 1"
        pressed={active.h1}
        disabled={disabled}
        onClick={() =>
          run(editor.chain().focus().toggleHeading({ level: 1 }).run)
        }
      >
        H1
      </ToolButton>
      <ToolButton
        label="Heading 2"
        pressed={active.h2}
        disabled={disabled}
        onClick={() =>
          run(editor.chain().focus().toggleHeading({ level: 2 }).run)
        }
      >
        H2
      </ToolButton>
      <ToolButton
        label="Heading 3"
        pressed={active.h3}
        disabled={disabled}
        onClick={() =>
          run(editor.chain().focus().toggleHeading({ level: 3 }).run)
        }
      >
        H3
      </ToolButton>
      <span className="mx-1 h-5 w-px bg-border" aria-hidden="true" />
      <ToolButton
        label="Bold"
        pressed={active.bold}
        disabled={disabled}
        onClick={() => run(editor.chain().focus().toggleBold().run)}
      >
        B
      </ToolButton>
      <ToolButton
        label="Italic"
        pressed={active.italic}
        disabled={disabled}
        onClick={() => run(editor.chain().focus().toggleItalic().run)}
      >
        I
      </ToolButton>
      <ToolButton
        label="Strikethrough"
        pressed={active.strike}
        disabled={disabled}
        onClick={() => run(editor.chain().focus().toggleStrike().run)}
      >
        S
      </ToolButton>
      <ToolButton
        label="Inline code"
        pressed={active.code}
        disabled={disabled}
        onClick={() => run(editor.chain().focus().toggleCode().run)}
      >
        {"</>"}
      </ToolButton>
      <ToolButton
        label="Code block"
        pressed={active.codeBlock}
        disabled={disabled}
        onClick={() => run(editor.chain().focus().toggleCodeBlock().run)}
      >
        {"{ }"}
      </ToolButton>
      <span className="mx-1 h-5 w-px bg-border" aria-hidden="true" />
      <ToolButton
        label="Bullet list"
        pressed={active.bulletList}
        disabled={disabled}
        onClick={() => run(editor.chain().focus().toggleBulletList().run)}
      >
        List
      </ToolButton>
      <ToolButton
        label="Numbered list"
        pressed={active.orderedList}
        disabled={disabled}
        onClick={() => run(editor.chain().focus().toggleOrderedList().run)}
      >
        1.
      </ToolButton>
      <ToolButton
        label="Task list"
        pressed={active.taskList}
        disabled={disabled}
        onClick={() => run(editor.chain().focus().toggleTaskList().run)}
      >
        Task
      </ToolButton>
      <ToolButton
        label="Quote"
        pressed={active.blockquote}
        disabled={disabled}
        onClick={() => run(editor.chain().focus().toggleBlockquote().run)}
      >
        Quote
      </ToolButton>
      <ToolButton
        label="Horizontal rule"
        disabled={disabled}
        onClick={() => run(editor.chain().focus().setHorizontalRule().run)}
      >
        Rule
      </ToolButton>
      <span className="mx-1 h-5 w-px bg-border" aria-hidden="true" />
      <ToolButton
        label="Link"
        pressed={active.link}
        disabled={disabled}
        onClick={editLink}
      >
        Link
      </ToolButton>
      <ToolButton
        label="Insert table"
        disabled={disabled}
        onClick={() =>
          run(
            editor
              .chain()
              .focus()
              .insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run,
          )
        }
      >
        Table
      </ToolButton>
    </div>
  );
}

function EditorBody({
  initial,
  extensions,
  value,
  onChange,
  label,
  disabled,
}: {
  initial: JSONContent;
  extensions: ReturnType<typeof editorExtensions>;
  value: string;
  onChange: (markdown: string) => void;
  label: string;
  disabled: boolean;
}) {
  const onChangeRef = useRef(onChange);
  // The last markdown this editor emitted. An incoming value equal to it is the parent echoing
  // our own edit, not an external change that should reset the document (and the cursor).
  const lastEmitted = useRef(value);

  const editor = useEditor({
    extensions,
    content: initial,
    editable: !disabled,
    // The Hub's CSP has no `unsafe-inline` for styles (OB-56): the ProseMirror base stylesheet
    // must come from `styles.css`, never a `<style>` element injected at runtime.
    injectCSS: false,
    immediatelyRender: false,
    editorProps: {
      attributes: {
        "aria-label": label,
        "aria-multiline": "true",
        role: "textbox",
        class: "wiki-prose",
      },
    },
    onUpdate: ({ editor }) => {
      const markdown = editor.getMarkdown();
      if (markdown === lastEmitted.current) return;
      lastEmitted.current = markdown;
      onChangeRef.current(markdown);
    },
  });

  onChangeRef.current = onChange;

  useEffect(() => {
    editor?.setEditable(!disabled);
  }, [editor, disabled]);

  // A page can be reopened with a different accessible name without remounting the editor.
  useEffect(() => {
    editor?.setOptions({
      editorProps: {
        attributes: {
          "aria-label": label,
          "aria-multiline": "true",
          role: "textbox",
          class: "wiki-prose",
        },
      },
    });
  }, [editor, label]);

  useEffect(() => {
    if (!editor) return;
    if (value === lastEmitted.current) return;
    const next = parseMarkdownSafe(value);
    // A cosmetic difference (table padding) is not an external edit: keep the live document.
    if (JSON.stringify(next) === JSON.stringify(editor.getJSON())) {
      lastEmitted.current = value;
      return;
    }
    editor.commands.setContent(next, { emitUpdate: false });
    lastEmitted.current = value;
  }, [editor, value]);

  if (!editor) {
    return (
      <div className="wiki-editor" aria-busy="true">
        <p className="p-3 text-sm text-muted">Loading the visual editor…</p>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-2">
      <Toolbar editor={editor} disabled={disabled} />
      <div className="wiki-editor">
        <EditorContent editor={editor} />
      </div>
    </div>
  );
}

export default function WikiVisualEditor({
  value,
  onChange,
  label,
  disabled,
  knownSlugs,
}: WikiVisualEditorProps) {
  // Parse once on mount. Later external values are handled by `EditorBody`'s effect, so a
  // keystroke never re-parses the whole page through marked.
  const [initial] = useState(() => parseMarkdownSafe(value));
  // The vault hands over the page list once, before the editor opens; a set is a new object on
  // every parent render, so building the extensions once keeps the editor from being recreated
  // (and the cursor from jumping) on every keystroke in the surrounding panel.
  const [extensions] = useState(() => editorExtensions(knownSlugs));

  return (
    <EditorBody
      initial={initial}
      extensions={extensions}
      value={value}
      onChange={onChange}
      label={label}
      disabled={disabled}
    />
  );
}
