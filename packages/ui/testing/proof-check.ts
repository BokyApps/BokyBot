/**
 * The non-visual half of the visual proof (see `proof.tsx`).
 *
 *   bun run --cwd packages/ui proof          # write .proof/*.html
 *   # …screenshot them (the commands are in proof.tsx)…
 *   bun run --cwd packages/ui proof:check
 *
 * It checks what can be checked without eyes: the captured markup says what a screen promises,
 * and the PNGs are neither blank nor identical between themes. It cannot say whether a screen
 * *reads* well — that still needs someone who can see it, and a generated screenshot is not a
 * sign-off (AGENTS.md §6).
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { inflateSync } from "node:zlib";
import { encode, PRESETS } from "../src/bots/pixel-avatar.ts";

const here = import.meta.dir;
const out = join(here, "..", ".proof");

/** U-12: the marker a bot's pixel avatar carries, its preset's code. */
const avatar = (id: string) =>
  `data-avatar="${encode(PRESETS.find((p) => p.id === id)?.s ?? {})}"`;

interface Expectation {
  file: string;
  present: string[];
  absent?: string[];
  /** Exact number of `<img` tags the page must carry, when it matters (U-23 review 10). */
  imgCount?: number;
}

const EXPECTED: readonly Expectation[] = [
  {
    file: "settings-stepup-modal-light.html",
    present: [
      'role="dialog"',
      'aria-modal="true"',
      'aria-labelledby="',
      "Confirm it&#x27;s you",
      "Password",
      "Authenticator code",
      "Use a passkey instead",
      'data-theme="light"',
    ],
  },
  {
    file: "settings-stepup-modal-dark.html",
    present: ['data-theme="dark"', 'role="dialog"', 'aria-modal="true"'],
  },
  {
    file: "settings-capabilities-empty-light.html",
    present: [
      "Capabilities",
      "Not configured",
      "Speech to text source",
      "Video generation source",
      "Test X search",
      "Fake media provider",
      "Your brains",
      "Tavily key",
      "Providers",
      "Add an xAI key to the vault to generate video.",
      // OB-75: a Test with nothing chosen says why it is disabled, and there is no shared
      // test box below Save any more.
      "Choose a source first.",
      "Change test text",
    ],
    absent: ["Test input"],
  },
  {
    // OB-75: a media result and the Hub's fixed error sentence, each under its own row.
    file: "settings-capabilities-test-results-light.html",
    present: [
      "Image generated.",
      'aria-label="Image generation test result"',
      'src="/api/attachments/att_shot00001"',
      "This xAI subscription has no credits left.",
      'role="alert"',
      'data-theme="light"',
    ],
    absent: ["Test input"],
  },
  {
    file: "settings-capabilities-test-results-dark.html",
    present: [
      'data-theme="dark"',
      "Image generated.",
      "no credits left",
      'role="alert"',
    ],
  },
  {
    file: "settings-capabilities-configured-light.html",
    present: [
      "fake-stt",
      "fake-tts",
      "fake-video",
      "gpt-image-2.5",
      "Codex · ChatGPT sub",
      "Grok · SuperGrok sub",
      "Tavily key",
      "Text to speech voice",
      "eve",
    ],
  },
  {
    // OB-78d: each vault key is its own group, its recipes sit inside it, a slot with no
    // recipe offers "Set up …", and the saved recipes show one row per status.
    file: "settings-capabilities-recipes-light.html",
    present: [
      'label="NanoGPT key &quot;Work&quot;"',
      "NanoGPT images",
      "NanoGPT speech",
      "Set up Replicate for video generation…",
      "Ask Boss to add a service…",
      "Built-in services work out of the box; Boss can add more.",
      "Recipes Boss made",
      "Active",
      "Draft",
      "Waiting for you",
      "Stopped working",
      "Ask Boss to fix",
      'aria-label="Delete Tavily search"',
      "Stopped working — ask Boss to fix it.",
      'data-theme="light"',
    ],
    absent: ["Test input"],
  },
  {
    file: "settings-capabilities-recipes-dark.html",
    present: [
      'data-theme="dark"',
      "Recipes Boss made",
      "Set up Replicate for video generation…",
      'label="NanoGPT key &quot;Work&quot;"',
    ],
  },
  {
    file: "settings-reasoning-luna-light.html",
    present: [
      "ChatGPT (Plus / Pro)",
      "gpt-6-luna",
      "Hub default",
      'value="none"',
      'value="minimal"',
      'value="xhigh"',
      'value="max" selected=""',
      "medium (model default)",
    ],
    absent: ['value="off"', "not available on this model"],
  },
  {
    file: "settings-reasoning-unavailable-light.html",
    present: [
      "The saved effort (",
      "max",
      ") is not available on this",
      "high (model default)",
    ],
    absent: ['value="max"'],
  },

  {
    file: "devices-light.html",
    present: [
      "Devices",
      'aria-current="page"',
      "VM",
      "Sarel&#x27;s PC",
      "Sarel&#x27;s laptop",
      "Phone",
      "Online",
      "Offline",
      "2 of 4 online",
      "Linux Ubuntu 24.04",
      "Windows 11 24H2",
      "Online now",
      "2 hours ago",
      "never seen",
      "bash, sh",
      "pwsh, cmd",
      'data-theme="light"',
    ],
  },
  {
    file: "devices-dark.html",
    present: ['data-theme="dark"', "2 of 4 online", "never seen"],
  },
  {
    file: "devices-reconnecting-light.html",
    present: [
      "Lost the Hub",
      "reconnecting",
      "Last known: Online",
      "last known online",
    ],
    absent: ["Online now"],
  },
  {
    file: "devices-empty-light.html",
    present: ["No devices yet"],
    absent: ["online"],
  },
  {
    file: "devices-no-token-light.html",
    present: ["No Hub token for this tab yet"],
  },
  {
    file: "devices-token-in-query-light.html",
    present: ["already leaked", "should be rotated", "#token="],
    absent: ["?token="],
  },
  {
    // DF-52: with pinning as shipped (off while we test), a changed Hub key is re-pinned and
    // the app opens as usual: no warning screen, and the one bot bar is there.
    file: "hub-key-repinned-light.html",
    present: ["No conversations yet.", 'aria-label="Settings"'],
    absent: ["This isn&#x27;t the Hub you were using"],
  },
  {
    // SEC-30 (T3.01): the app's refusal of a Hub whose key changed, when pinning is enforced
    // (DF-53). The whole screen is the warning, so the app's own tab bar must not be in it.
    file: "hub-key-changed-light.html",
    present: [
      "This isn&#x27;t the Hub you were using",
      "The key this app remembered",
      "The key this Hub named",
      `sha256:${"a".repeat(64)}`,
      `sha256:${"b".repeat(64)}`,
      "This is still my Hub",
    ],
    absent: ["Chats", "Devices"],
  },
  {
    file: "chats-conversation-light.html",
    present: [
      "Files on the VM",
      // DF-20/OB-61/OB-86: the chat is Boss's main one, and Boss's row is open with its
      // topical chats under it.
      "Chats with Boss",
      'aria-expanded="true"',
      'aria-current="true"',
      "Copy",
      "<pre",
      "<ol",
      "<ul",
      'href="https://example.com/docs"',
      "bun test",
      // U-23: the answer's screenshot is a typed attachment, fetched by id.
      'src="/api/attachments/att_shot00001"',
      // U-12: the answer carries its bot's pixel avatar (Boss, `preset:boss`), at rest.
      avatar("boss"),
      'data-state="idle"',
      // OB-70: the phone header's one way into the chats list.
      'aria-label="Chats"',
      'data-theme="light"',
    ],
    absent: [
      "Still writing this answer",
      "javascript:",
      // OB-70: the second "← Chats" button is gone, so the brain line has room.
      "Back to conversations",
      // The only image is the typed attachment, never an image lifted out of untrusted text.
      '<img src="data:',
      '<img src="http',
    ],
    imgCount: 1,
  },
  {
    // OB-80: a standalone X link is a card drawn by BokyBot: never a twimg URL, a frame or a
    // script; the deleted post stays the plain link the bot wrote.
    file: "chats-x-post-light.html",
    present: [
      "X post by Sarel",
      "@sarel",
      'aria-label="Verified"',
      "Every chat you have with a bot",
      "13 Nov 2026",
      "56 replies",
      "1.2K likes",
      "Open on X",
      'href="https://x.com/sarel/status/1791000000000000000"',
      'href="https://x.com/sarel/status/1791000000000000001"',
      'data-theme="light"',
    ],
    absent: ["twimg.com", "<iframe", "<video"],
    imgCount: 2,
  },
  {
    file: "chats-x-post-dark.html",
    present: [
      'data-theme="dark"',
      "X post by Sarel",
      "Open on X",
      "https://x.com/sarel/status/1791000000000000001",
    ],
    absent: ["twimg.com", "<iframe", "<video"],
    imgCount: 2,
  },
  {
    // OB-86: the open bot's row expanded: its topical chats under it, capped at five lines.
    file: "chats-topics-light.html",
    present: [
      'data-testid="bot-chats"',
      "Chats with Boss",
      "Build notes",
      "Tax question",
      "+ New topical chat",
      "max-h-[228px]",
      // OB-70: plain words for when a chat goes, in the row's name and tooltip.
      "expires after 1 week idle",
      // OB-66: each topic row carries its trash button beside the pencil.
      'aria-label="Delete Build notes"',
      'aria-label="Delete Tax question"',
      'data-theme="light"',
    ],
    // No second column: the chats live in the bot list.
    absent: [
      "Archived bots",
      "1 week limit",
      "Resize the chats column",
      "Collapse chats",
      ">Main chat<",
    ],
  },
  {
    // OB-66 and OB-70: a topical chat open, with Edit topic and Delete chat in the header's
    // "…" menu, and its row's trash button beside it.
    file: "chats-topic-delete-light.html",
    present: [
      'aria-haspopup="menu"',
      'aria-expanded="true"',
      'role="menu"',
      "Edit topic",
      "Delete chat",
      'aria-label="Delete Tax question"',
      'data-theme="light"',
    ],
    absent: ["Archived bots"],
  },
  {
    // OB-71: the bot list at its widest; its right edge is a separator with its value.
    file: "chats-sidebars-wide-light.html",
    present: [
      'aria-label="Resize the bot list"',
      'aria-valuenow="360"',
      "Resize the bot list",
      "Build notes",
      'data-theme="light"',
    ],
    absent: ["Show bot names"],
  },
  {
    // OB-71/OB-86: the bot list as its icon rail: avatars, and the open bot's chat
    // initials under its avatar, still named.
    file: "chats-sidebars-rail-light.html",
    present: [
      "Show bot names",
      'aria-label="Boss, primary bot',
      'title="Build notes"',
      'aria-label="Build notes, ',
      'aria-label="New topical chat"',
      'data-theme="light"',
    ],
    absent: ["+ New topical chat", "Search bots", "Show chats"],
  },
  {
    // OB-61: the New topical chat form, with the title and expiry the user picks.
    file: "chats-topics-form-light.html",
    present: [
      'aria-label="New topical chat"',
      "Title (optional)",
      "Expires after no activity",
      "1 week",
      "Never",
      "Create chat",
      'data-theme="light"',
    ],
  },
  {
    // OB-86: on a phone the Chats button shows the bot list, the open bot expanded, with
    // one plain way back to the chat.
    file: "chats-topics-mobile-light.html",
    present: [
      "Chats with Boss",
      "‹ Back to chat",
      'aria-label="Bots"',
      'data-theme="light"',
    ],
    absent: ["All bots"],
  },
  {
    file: "chats-conversation-dark.html",
    present: ['data-theme="dark"', "Copy", "Chats with Boss", avatar("boss")],
    absent: ["Still writing this answer"],
  },
  {
    // OB-62: the transcript draws where the bot's context starts fresh and where its brain
    // changed, as labelled separator lines rather than message bubbles.
    file: "chats-context-divider-light.html",
    present: [
      "Fresh context · Boss restarted ·",
      "Boss now uses gpt-6-luna:high ·",
      'aria-label="Fresh context · Boss restarted ·',
      "border-dashed",
      'data-theme="light"',
    ],
  },
  {
    file: "chats-context-divider-dark.html",
    present: [
      'data-theme="dark"',
      "Fresh context · Boss restarted ·",
      "Boss now uses gpt-6-luna:high ·",
    ],
  },
  {
    // OB-48: a draft with two pasted screenshots and a file. The strip sits above the box, each
    // tile has a ✕ named after its file, and the text keeps the `[image-N.png]` references.
    // The two data-URL images are the proof's stand-in for the object URLs a live page makes.
    file: "chats-composer-attachments-light.html",
    present: [
      'aria-label="Attach files"',
      'aria-label="Files to send"',
      'aria-label="Remove image-1.png"',
      'aria-label="Remove image-2.png"',
      'aria-label="Remove notes.txt"',
      "In this screenshot [image-1.png] the app works fine, but in this one [image-2.png]",
      "notes.txt",
      "1.2 KB",
      '<img src="data:image/svg+xml',
      'data-theme="light"',
    ],
    absent: ["Couldn't upload", "Still writing this answer"],
    // The answer's typed attachment plus the two seeded thumbnails.
    imgCount: 3,
  },
  {
    file: "chats-composer-attachments-dark.html",
    present: [
      'data-theme="dark"',
      'aria-label="Files to send"',
      'aria-label="Remove image-1.png"',
      "Attach files",
    ],
  },
  {
    file: "chats-trace-open-light.html",
    present: [
      'role="dialog"',
      "Run succeeded",
      "1,200 in · 180 out tokens",
      "Two devices are involved",
      "files_list",
      "☁",
      "🖥",
      "Show trace",
      // U-23: the tool result's image is rendered inline in the trace, fetched by id.
      'src="/api/attachments/att_shot00001"',
      'data-theme="light"',
    ],
    absent: [
      "Still writing this answer",
      "<details open",
      '<img src="data:',
      '<img src="http',
    ],
    // The conversation's answer and the trace step each show the one typed attachment.
    imgCount: 2,
  },
  {
    file: "chats-run-active-light.html",
    present: [
      "Show what the bot is doing",
      "Thinking",
      // U-12: beside the bubble, the bot's avatar follows the run: this fixture's run has an
      // answer streaming, so it is talking.
      avatar("boss"),
      'data-state="talking"',
      'data-theme="light"',
    ],
    absent: ["Run succeeded", 'role="dialog"'],
  },
  {
    file: "chats-run-active-dark.html",
    present: ['data-theme="dark"', "Thinking", 'data-state="talking"'],
  },
  {
    // U-30: an active browser session's trace: the newest frame and a Stop button, and the
    // note that the screen is untrusted content.
    file: "chats-live-view-light.html",
    present: [
      'role="dialog"',
      'aria-label="Live view"',
      "Stop",
      "untrusted content",
      // The live frame, the answer's image and the trace step's image, each fetched by id.
      'src="/api/attachments/att_shot00001"',
      'data-theme="light"',
    ],
    absent: [
      "Waiting for the first frame",
      '<img src="data:',
      '<img src="http',
    ],
    imgCount: 3,
  },
  {
    file: "chats-live-view-dark.html",
    present: [
      'data-theme="dark"',
      'aria-label="Live view"',
      "Stop",
      "untrusted content",
    ],
  },
  {
    // OB-40: the owner's bots as cards: who each one is, and how to open it.
    file: "settings-bots-light.html",
    present: [
      "Bots",
      "Boss",
      "Coder",
      // The three lines each card carries, with their bold labels.
      "Brain:",
      "Security:",
      "Device Access:",
      "Instructions:",
      "Run the household.",
      "Sandboxed",
      "New bot",
      'aria-label="Configure Boss"',
      // U-12: each bot in the list shows its pixel avatar.
      avatar("boss"),
      avatar("coder"),
      avatar("researcher"),
      'data-theme="light"',
    ],
    absent: ["not picked", "shared with you", "Hub reasoning default"],
  },
  {
    // U-12: the builder, open on Coder: preview, state sheet, drawers and presets.
    file: "settings-bots-builder-light.html",
    present: [
      "Edit Coder",
      avatar("coder"),
      'aria-label="States"',
      'data-state="thinking"',
      'data-state="working"',
      "Headwear",
      "Facial hair",
      'data-state="error"',
      'aria-label="Load preset Boss"',
      'aria-label="Load preset SysAdmin"',
      'data-theme="light"',
    ],
    // U-12: the builder takes no upload and no image; the avatar is parts it draws.
    // The form's one file input is U-38's V2 image section (a preview only: it cannot
    // save yet); the builder's own no-upload rule is pinned by `bots-panel.test.tsx`.
    absent: ["<img"],
  },
  {
    // U-12: every badge state on a bot row, the primary first with its star (OB-86: a row
    // the size of the others, never the old big header), the search
    // button, and Boss's chat as pixel bubbles: its avatar beside each reply (done on the
    // latest), yours beside your message.
    file: "chats-bots-states-light.html",
    present: [
      'aria-label="Bots"',
      'aria-label="Boss, primary bot, Task done: I have successfully completed your task!"',
      'aria-label="Coder, Working: I am working on the build fix now."',
      "★",
      'data-testid="primary-star"',
      'aria-label="Search bots"',
      ...[
        "idle",
        "listening",
        "thinking",
        "talking",
        "working",
        // OB-61: the done badge animated on an "Earlier chats" row that the chats column
        // replaced; the bot row still says "Task done" (asserted above), and the
        // avatar-states proof covers every badge.
        "review",
        "error",
      ].map((st) => `data-state="${st}"`),
      avatar("boss"),
      avatar("coder"),
      "pixel-bubble-bot",
      "pixel-bubble-mine",
      "Tell me more about the plan",
      'data-theme="light"',
    ],
    // OB-86: no big header avatar (the old 96px Boss); the rows' avatars are 64px.
    absent: ["Streaming…", "<img", 'bg-surface-2 size-24"'],
  },
  {
    file: "chats-bots-states-dark.html",
    present: [
      'data-theme="dark"',
      'aria-label="Boss, primary bot, Task done: I have successfully completed your task!"',
      "pixel-bubble-bot",
    ],
  },
  {
    file: "chats-bots-list-light.html",
    present: ['aria-label="Bots"', "Choose a conversation to read it."],
  },
  {
    // U-12: all eight states side by side, stepped by one ticker at 8 fps.
    file: "avatar-states-light.html",
    present: [
      "Avatar states, at 8 fps",
      "Idle",
      "Listening",
      "Thinking",
      "Talking",
      "Working",
      "Task done",
      "Needs review",
      "Blocked",
      "setInterval",
      "prefers-reduced-motion: reduce",
    ],
  },
  {
    file: "avatar-states-dark.html",
    present: ['data-theme="dark"', "Blocked"],
  },
  {
    file: "settings-bots-builder-dark.html",
    present: ['data-theme="dark"', "Edit Coder", 'aria-label="States"'],
  },
  {
    file: "settings-bots-dark.html",
    present: ['data-theme="dark"', "Boss", "New bot"],
  },
  {
    // OB-40: a member sees the same cards, and none of the management.
    file: "settings-bots-member-light.html",
    present: ["Write and review code.", "Brain:", "Instructions:"],
    absent: ["New bot", "Configure", "Delete", "yours"],
  },
  {
    // OB-40/OB-89: the config view, with Brain open on Boss's provider and a level selected.
    file: "settings-bots-edit-light.html",
    present: [
      "Edit Boss",
      "Pick a brain",
      "Model",
      "Reasoning effort",
      "OpenRouter",
      "openai/gpt-5.2",
      'value="high" selected=""',
      "Save",
      "Cancel",
      'data-theme="light"',
    ],
    // The provider list is a select, not a field that could leak a key; no Hub default brain.
    absent: [
      'type="password"',
      'aria-label="Hub reasoning default"',
      "Hub default",
    ],
  },
  {
    file: "settings-bots-edit-dark.html",
    present: ['data-theme="dark"', "Edit Boss", "OpenRouter"],
  },
  {
    file: "chats-bot-switcher-light.html",
    // The open one is marked for a screen reader, not by colour alone: the open
    // conversation's bot is one of the chips, and exactly that one is current.
    present: ['aria-label="Bots"', "Boss", "Coder", 'aria-current="true"'],
    absent: ["New chat with"],
  },
  {
    file: "chats-bot-switcher-dark.html",
    present: ['data-theme="dark"', 'aria-label="Bots"', 'aria-current="true"'],
  },
  {
    // A bot with no conversation yet opens ready to chat, not on a disabled composer.
    file: "chats-bot-new-light.html",
    present: [
      "No messages with",
      "Send one below to start.",
      'aria-current="true"',
    ],
    absent: [
      "Choose a conversation first",
      "Choose a conversation to read it.",
    ],
  },
  {
    file: "chats-bot-new-dark.html",
    present: ['data-theme="dark"', "No messages with"],
  },
  {
    file: "chats-empty-light.html",
    present: ["No conversations yet.", "Choose a conversation to read it."],
    absent: ['aria-label="Messages"'],
  },
  {
    // U-31: a draft is model output about a run that may have read untrusted content, so it
    // is shown as text and never as markup.
    file: "settings-skills-light.html",
    present: ["Skill drafts", "No drafts are waiting", 'data-theme="light"'],
    // Nothing to decide, so no buttons.
    absent: ["Approve and install", "Drop"],
  },
  {
    file: "settings-skills-dark.html",
    present: ['data-theme="dark"', "No drafts are waiting"],
    absent: ["Approve and install"],
  },
  {
    // The waiting list is where a draft is shown as text, never as markup.
    file: "settings-skills-waiting-light.html",
    present: [
      "New skill: disk-check",
      "Refinement: weekly-report",
      "Approve and install",
      "Drop",
      "Report anything over 90%.",
      "oldest first",
      'type="search"',
      // The draft's HTML-looking payload reaches the page escaped, never as a live tag.
      "&lt;img src=x onerror=alert(1)&gt;",
    ],
    absent: ["<code>df -h</code>", "<img"],
  },
  {
    file: "settings-skills-waiting-dark.html",
    present: ['data-theme="dark"', "Refinement: weekly-report"],
  },
  {
    // The flag a tainted draft carries, with what tainted it.
    file: "settings-skills-tainted-light.html",
    present: ["read untrusted content", "web, file"],
  },
  {
    file: "settings-skills-tainted-dark.html",
    present: ['data-theme="dark"', "read untrusted content"],
  },
  {
    file: "registry-loading-light.html",
    present: ["Registry", "Loading the registry…", 'aria-current="page"'],
  },
  {
    file: "registry-light.html",
    present: [
      "Registry",
      "install only what you trust",
      "signed index",
      "git-workflows",
      "research-report-writing",
      "team-playbook",
      "Bundled with the Hub.",
      "https://git.example/team-playbook.git",
      "Installed",
      "Differs from the signed index",
      "Install",
      'data-theme="light"',
    ],
    absent: ["<img"],
  },
  {
    file: "registry-empty-light.html",
    present: ["Registry", "The registry is empty."],
  },
  {
    // OB-44: the profile card and theme control at the top of You & people, inside the one
    // bar's pane, with sign-out still reachable below them.
    file: "settings-people-light.html",
    present: [
      "You &amp; people",
      'aria-label="Profile"',
      "Sarel",
      "Hub owner",
      "Your avatar",
      "Theme",
      "Light",
      "Dark",
      "System",
      "Sign out",
      'data-theme="light"',
    ],
  },
  {
    file: "settings-people-dark.html",
    present: ['data-theme="dark"', 'aria-label="Profile"', "Your avatar"],
  },
  {
    // OB-77: Settings → Brains as a dialog over the open chat, with the × in its corner and
    // the chat still in the page behind the dimmed backdrop.
    file: "settings-over-brains-light.html",
    present: [
      'role="dialog"',
      'aria-modal="true"',
      "Close settings",
      "Brains",
      "Connect what your bots think with",
      "Files on the VM",
      'data-theme="light"',
    ],
  },
  {
    file: "settings-over-brains-dark.html",
    present: ['data-theme="dark"', 'role="dialog"', "Close settings", "Brains"],
  },
  {
    file: "wizard-passkey-light.html",
    present: [
      "Set up BokyBot",
      "Passkey",
      "✓ Admin account",
      "Skip for now",
      'data-theme="light"',
    ],
    // The page carries its own measuring script, so only the markup a screen could inject is checked.
    // W-07: the account is done, so the passkey is never "step 1" and no step is current.
    // W-05 removed "Skip setup": the Hub decides when setup is done.
    absent: ["<img", "Step 1 of 3", 'aria-current="step"', "Skip setup"],
  },
  {
    file: "wizard-brain-light.html",
    present: ["Add an API key", "Step 2 of 3", "Continue"],
    // The key field is empty on the page: nothing typed is ever drawn.
    absent: ["<img", 'value="sk-'],
  },
  {
    // U-37: the brain step with a provider already on the Hub: test it, pick the model, share.
    file: "wizard-brain-setup-light.html",
    present: ["Test it", "Pick a model", 'data-theme="light"'],
    absent: [
      "<img",
      'value="sk-',
      "secretRef",
      "Share with the household",
      "with everyone",
    ],
  },
  {
    file: "wizard-brain-setup-dark.html",
    present: ['data-theme="dark"', "Test it"],
    absent: ["Share with the household"],
  },
  {
    // U-14: the card asks with its three buttons and names the device; the arguments
    // are in the DOM as text, and nothing of them is markup.
    file: "chats-approval-pending-light.html",
    present: [
      'aria-label="Approval needed"',
      'aria-label="Messages"',
      "Write `~/notes.md` with the plan on Sarel&#x27;s PC",
      "files_write",
      "Write",
      "Deny",
      "Approve",
      "Always for this device",
      "on Sarel&#x27;s PC",
      // U-23: the run's screenshot is beside its approval card.
      'src="/api/attachments/att_shot00001"',
      'data-theme="light"',
    ],
    absent: ["No messages yet", '<img src="data:', '<img src="http'],
    imgCount: 1,
  },
  {
    // SEC-30 (T3.09): a destructive approval says on its face that approving it asks the
    // person to confirm it's them, and offers no "always" (a destructive call is approved
    // one at a time).
    file: "chats-approval-destructive-light.html",
    present: [
      'aria-label="Approval needed"',
      "Approving this asks you to confirm it&#x27;s you first",
    ],
    absent: ["Always for this device"],
  },
  {
    // A decided card leaves the chat (OB-24): its outcome is on its call in the trace.
    file: "chats-approval-decided-light.html",
    present: ['aria-label="Messages"', 'data-theme="light"'],
    absent: [
      "Approved.",
      'aria-label="Approval needed"',
      "Always for this device",
      ">Deny<",
      ">Approve<",
    ],
  },
  {
    file: "devices-settings-light.html",
    present: [
      "Approval mode",
      "Smart",
      "YOLO",
      "Commands",
      "Allow",
      "Ask me",
      "Revoke proxy tokens",
      "Sarel&#x27;s PC",
    ],
  },
  {
    file: "devices-settings-dark.html",
    present: ['data-theme="dark"', "Commands", "Approval mode"],
  },
  {
    file: "devices-settings-custom-light.html",
    present: ["Custom", "Commands"],
  },
  {
    // U-32: the owner's provider list, with what each one costs and says.
    file: "settings-providers-light.html",
    present: [
      "Providers",
      "OpenRouter",
      "key stored",
      "2 models",
      "https://openrouter.ai/api/v1",
      // The subscription one says what it spends, and which subscription it is.
      "signed in",
      "Grok (SuperGrok / X Premium)",
      // The owner may share; each button names its provider for a screen reader.
      'aria-label="Test OpenRouter"',
      'aria-label="Remove OpenRouter"',
      "Add provider",
      'data-theme="light"',
    ],
    absent: [
      "secretRef",
      "vault:",
      'type="password"',
      "signing in as",
      "Share with family",
      "spends your plan on everyone",
      "everyone on this Hub",
    ],
  },
  {
    file: "settings-providers-dark.html",
    present: ['data-theme="dark"', "OpenRouter"],
  },
  {
    // A member: their own provider to test and remove, the shared one to test, and no Share
    // anywhere, because the Hub refuses it to anyone but the owner.
    file: "settings-providers-member-light.html",
    present: [
      "Anthropic API",
      'aria-label="Remove Anthropic API"',
      'aria-label="Test OpenRouter"',
    ],
    absent: ["Share", 'aria-label="Remove OpenRouter"'],
  },
  {
    // The add section: both sign-ins the Hub offers, then the key form on a preset that
    // works as it opens (Anthropic), with its fixed address shown, not editable.
    file: "settings-providers-add-light.html",
    present: [
      "Sign in with Grok",
      "Sign in with ChatGPT",
      "<select",
      '<option value="anthropic" selected="">Anthropic API</option>',
      'type="password"',
      'autoComplete="new-password"',
      "Get a key from Anthropic API",
    ],
    // No subscription preset in the key form's picker: it could only ever fail there.
    absent: [
      'value="grok"',
      'value="chatgpt"',
      "secretRef",
      "isn&#x27;t offered on this Hub yet",
    ],
  },
  {
    file: "settings-providers-add-dark.html",
    present: ['data-theme="dark"', "Sign in with ChatGPT"],
  },
  {
    file: "settings-providers-empty-light.html",
    present: ["No providers yet", "Add provider"],
    absent: ["Remove", "Test"],
  },
  {
    // OB-79: one left-aligned column of logo cards, like with like; no runtime group headers
    // and no empty-providers sentence. Every card starts closed. OB-89: no Default chip.
    file: "settings-brains-light.html",
    present: [
      "Brains",
      "max-w-[45rem]",
      "Claude Code – owner@example.com",
      "Claude Code – sarel@bokybot.dev",
      "Codex – sarel@example.com",
      "Grok – default",
      "OpenCode – default",
      "Command Code – default",
      "DeepSeek",
      "Subscription",
      "Ready",
      "2 bots",
      'aria-controls="brain-claude-code-default-panel"',
      'data-theme="light"',
    ],
    absent: [
      'aria-expanded="true"',
      ">Default<",
      "Set as default",
      "2.1.299 · Installed by BokyBot",
      "No providers yet",
      "Trusted but not listed",
    ],
  },
  {
    // OB-79: the same page with one account open, so every action is on screen.
    file: "settings-brains-expanded-light.html",
    present: [
      'aria-expanded="true"',
      'aria-controls="brain-claude-code-a-work-panel"',
      "Installed by BokyBot · 2.1.299",
      "Rename",
      "Use for approvals",
      "Enabled",
      "Update (2.1.299 → 2.1.323)",
      "Sign out",
      "Remove",
      "Turns Claude Code on or off for all its accounts.",
      "Used by 0 bots",
    ],
    // OB-89: no Hub default to set.
    absent: ["Set as default", "Default ✓"],
  },
  {
    file: "settings-brains-dark.html",
    present: ['data-theme="dark"', "Claude Code – owner@example.com"],
  },
  {
    // U-35: the Project Mode dev team. A saved team with every tier picked and the
    // orchestrator; the per-project caps live on each project's screen, not here.
    file: "settings-dev-team-light.html",
    present: [
      "Project Mode",
      "High",
      "Medium",
      "Low",
      "Trivial",
      "Orchestrator",
      "Save dev team",
      '<option value="anthropic/claude-sonnet-4" selected="">',
      '<option value="openai/gpt-5" selected="">',
      'data-theme="light"',
    ],
    absent: ["secretRef", "vault:", "Token cap", "Cards at once"],
  },
  {
    file: "settings-dev-team-no-provider-light.html",
    present: ["No provider is ready to run a project", 'data-theme="light"'],
    absent: ["Orchestrator"],
  },
  {
    // OB-59: Settings → Memory says where what the bots know lives now, and opens it. The
    // U-13 profile editors and SEC-25's pending list are gone with profile memory.
    file: "settings-memory-light.html",
    present: [
      "Knowledge wiki",
      "What bots know about you and your systems now lives in the Wiki.",
      "Open the wiki",
      'data-theme="light"',
    ],
    absent: ["USER.md", "MEMORY.md", "Notes about you", "<textarea", "<img"],
  },
  {
    file: "settings-memory-dark.html",
    present: [
      'data-theme="dark"',
      "What bots know about you and your systems now lives in the Wiki.",
    ],
  },
  // U-40: the card detail. One state per column; the diff and review note carry HTML-looking
  // payloads that must reach the page escaped, never as tags.
  {
    file: "card-detail-blocked-light.html",
    present: [
      'role="dialog"',
      "Build the login form",
      "Blocked",
      "medium tier",
      "Done when",
      "A test proves a wrong password is refused.",
      "Review notes",
      "&lt;b&gt;not markup&lt;/b&gt;",
      "Diff",
      "wrong-password",
      "This card has not run yet.",
      "Not reviewed yet.",
      'data-theme="light"',
    ],
    absent: ["<b>", "<img"],
  },
  {
    file: "card-detail-blocked-dark.html",
    present: ['data-theme="dark"', "Build the login form", "Blocked"],
  },
  {
    file: "card-detail-ready-light.html",
    present: ["Ready", "Build the login form", "This card has not run yet."],
  },
  {
    file: "card-detail-in-progress-light.html",
    present: [
      "In Progress",
      "Run running",
      "Reasoning",
      "Tool call",
      "files_list",
      "Two devices are involved",
      "Not reviewed yet.",
    ],
    absent: ["Run succeeded"],
  },
  {
    file: "card-detail-for-review-light.html",
    present: [
      "For Review",
      "Not passed.",
      "The empty-password path is untested.",
      "Run succeeded",
      "files_list",
    ],
  },
  {
    file: "card-detail-complete-light.html",
    present: ["Complete", "Passed.", "12 tests green."],
  },
  {
    file: "card-detail-complete-dark.html",
    present: ['data-theme="dark"', "Complete", "Passed."],
  },
  // OB-60: the long-term memory browser: the count, search and bot filter, every date
  // group, a Load more, and model-written text (including HTML) shown as characters.
  {
    file: "settings-memory-long-term-light.html",
    present: [
      "Long-term memory",
      "87 memories · stored in Mnemosyne",
      "Search long-term memories",
      "Filter by bot",
      "All bots",
      "Today",
      "Yesterday",
      "This week",
      "This month",
      "Older",
      "Sarel likes rooibos",
      "Homelab is the always-on server",
      "Boss",
      "Household",
      "Load more",
      "&lt;b&gt;not markup&lt;/b&gt;",
      'data-theme="light"',
    ],
    absent: ["<b>not markup</b>", "<script>alert(1)</script>"],
  },
  {
    file: "settings-memory-long-term-dark.html",
    present: [
      'data-theme="dark"',
      "87 memories · stored in Mnemosyne",
      "Load more",
    ],
  },
  // The same screen with the newest row open: the full text, who it was with, the date,
  // the importance and the two actions.
  {
    file: "settings-memory-long-term-expanded-light.html",
    present: [
      "Sarel likes rooibos, not coffee",
      "conversation with the bot Boss",
      "importance 70%",
      ">Edit</button>",
      ">Forget</button>",
    ],
    absent: ["<b>not markup</b>"],
  },
  {
    file: "settings-memory-long-term-expanded-dark.html",
    present: ['data-theme="dark"', "importance 70%", ">Forget</button>"],
  },
  // OB-55: the wiki as a vault. The tree (nested folders, BokyBot last and read-only), a
  // page that uses the note constructs and its backlinks, and the edit form.
  {
    file: "wiki-tree-light.html",
    present: [
      'aria-label="Wiki folders"',
      "Search pages",
      "New page",
      "New folder",
      "Projects",
      "Home server",
      "Money",
      "BokyBot",
      "read-only",
      "Choose a page, or make one with New page.",
      'data-theme="light"',
    ],
    absent: ["<img", "javascript:"],
  },
  {
    file: "wiki-tree-dark.html",
    present: ['data-theme="dark"', "Projects", "BokyBot", "read-only"],
  },
  {
    file: "wiki-page-light.html",
    present: [
      'aria-label="Wiki page"',
      "Home network",
      "Homelab, the router and the Wi-Fi",
      "Updated 2026-11-12",
      "<table",
      "192.168.1.10",
      "<blockquote",
      'type="checkbox"',
      "Moved Homelab to the new shelf",
      'aria-label="printer (create page)"',
      'aria-label="the router notes"',
      "Linked from",
      "Router",
      "Solar",
      "Edit",
      "Delete",
      'data-theme="light"',
    ],
    absent: ["Ships with BokyBot", "<img", "javascript:"],
  },
  {
    file: "wiki-page-dark.html",
    present: ['data-theme="dark"', "Home network", "<table", "Linked from"],
  },
  {
    file: "wiki-edit-light.html",
    present: [
      'aria-label="Edit page"',
      "Title",
      "Summary",
      "Folder",
      "Page",
      "e.g. Projects/Home server",
      // The body editor's Visual surface lazy-loads its TipTap chunk, so a static proof
      // checks the form and the mode toggle; the wiki-page-proof checks the rendered body.
      "Markdown",
      "Save",
      "Cancel",
      'data-theme="light"',
    ],
    absent: ["<img", "javascript:"],
  },
  {
    file: "wiki-edit-dark.html",
    present: ['data-theme="dark"', 'aria-label="Edit page"', "Save"],
  },
  {
    // U-22: the list. One routine with a next run in its own timezone and a last outcome,
    // one paused after a missed run, and the two actions each row offers.
    file: "routines-light.html",
    present: [
      "Routines",
      "Morning VM check",
      "0 7 * * MON-FRI",
      "Africa/Johannesburg",
      "Next run:",
      "Sunday, 4 October 2026 at 06:00",
      "Last run succeeded at 03 Oct 2026, 06:00 GMT+2",
      "Nightly backup check",
      "Paused",
      "was missed (the Hub was down)",
      'data-theme="light"',
    ],
    // A paused row must not offer a next run, and the closed history is not in the markup.
    absent: ["Reading history…"],
  },
  {
    file: "routines-dark.html",
    present: ['data-theme="dark"', "Morning VM check", "Next run:"],
  },
  {
    // The edit form, open on the schedule it already has, with the schema's caps.
    file: "routines-edit-light.html",
    present: [
      "Edit &quot;Morning VM check&quot;",
      "Schedule (cron)",
      "Timezone",
      'maxLength="200"',
      'maxLength="4000"',
      "Running on its schedule",
      'type="checkbox"',
      "Save",
      "Cancel",
    ],
  },
  {
    // The history: newest first, in words, with how long each run took.
    file: "routines-history-light.html",
    present: [
      'aria-label="Past runs"',
      "running",
      "failed",
      "succeeded",
      "took 4 s",
      "took 1 s",
    ],
    absent: ["This routine has not run yet."],
  },
  {
    // The same list in the app shell: the Routines tab is marked current, and a fifth tab
    // fits the phone's bottom bar as well as the desktop's sidebar.
    file: "routines-tab-light.html",
    present: ['aria-current="page"', "Morning VM check", "Next run:"],
  },
  {
    file: "routines-empty-light.html",
    present: ["No routines yet."],
    absent: ["Next run:", "History"],
  },
  {
    // U-34: the held-secret card in the chat, after the answer whose placeholder is a chip.
    // Kind, label, where, when and the expiry; never the value or the bracketed text.
    file: "chats-quarantine-light.html",
    present: [
      // No bot name: the static render never resolves the bot list.
      "A run held back a secret",
      "API key: OpenAI-style key",
      "in ~/projects/app/.env on Sarel&#x27;s PC",
      "Found 12 min ago",
      "Deleted in 23 h unless you keep it",
      "data-quarantine=",
      "select-none",
      "Secret held: OpenAI-style key",
      "Keep…",
      "Discard",
      'data-theme="light"',
    ],
    absent: ["[secret held:"],
  },
  {
    file: "chats-quarantine-dark.html",
    present: ['data-theme="dark"', "held back a secret"],
  },
  {
    // U-34: Settings lists only the holds still waiting — the run's, and a sweep's with no
    // bot (Discard only, and why). A resolved hold is history and is not listed (review #3);
    // each waiting card names the bot whose run found it (review #4). Plus the places.
    file: "settings-quarantine-light.html",
    present: [
      "Held secrets",
      "not a promise that nothing got through",
      "Boss&#x27;s run held back a secret",
      "API key: OpenAI-style key",
      "A run held back a secret",
      "Password: Database password",
      "it can only be discarded",
      "Places that held a secret",
      "even in YOLO",
      "at https://wiki.example.com/setup/postgres",
      "Allow again",
    ],
    absent: [
      "[secret held:",
      "Loading…",
      "Kept. It is now one of your secrets.",
    ],
  },
  {
    file: "settings-quarantine-dark.html",
    present: ['data-theme="dark"', "Held secrets", "Allow again"],
  },
  {
    // U-34: Keep's form: a name, and where the value may be sent, chosen by the owner.
    file: "settings-quarantine-keep-light.html",
    present: [
      "Name it",
      'value="OpenAI-style key"',
      "Where it may be sent",
      "<select",
      "An AI provider",
      "A file on a device",
      "Keep it",
    ],
  },
  {
    file: "settings-quarantine-keep-dark.html",
    present: ['data-theme="dark"', "Where it may be sent"],
  },
  {
    // SV-03: the empty vault says what it is and where items go.
    file: "settings-vault-empty-light.html",
    present: [
      "Your items",
      "Your vault is empty",
      "Danger zone",
      "Emergency Purge",
      "Brains&#x27; keys and sign-ins are not touched",
    ],
    absent: ["hunter2", "correct horse battery staple"],
  },
  {
    // SV-03: one row per type: the service, the sites, the passkey's site, the card digits,
    // the expiry countdown, the revoked badge and the masked value.
    file: "settings-vault-light.html",
    present: [
      "Tavily",
      "Facebook",
      "github.com",
      "Visa •••• 4242",
      "Revoked",
      "expires in 8 min",
      "All bots",
      "Boss",
      "••••••••",
      "API keys",
      "Logins",
      "Passkeys",
      "Cards",
      "Expiring soon",
    ],
    absent: ["hunter2", "correct horse battery staple"],
  },
  {
    file: "settings-vault-dark.html",
    present: ['data-theme="dark"', "Your items", "••••••••"],
  },
  {
    // SV-03: adding a card shows the warning above the form, before any field.
    file: "settings-vault-add-card-light.html",
    present: [
      "Add a card",
      "A bot that can use a card can be tricked into spending.",
      "prepared to lose",
      "Card number",
      "Expiry month",
      "CVC",
      "Bots",
      "Expires",
    ],
  },
  {
    // SV-03: a revealed login shows the values and the live TOTP code with its countdown.
    file: "settings-vault-revealed-light.html",
    present: [
      "Revealed values",
      "sarel@example.com",
      "correct horse battery staple",
      "482913",
      "valid for 20 s",
      "Copy password",
      "disappear after 30 seconds",
    ],
  },
  {
    // SV-03: the purge dialog explains what it deletes, what it leaves, and the typed word.
    file: "settings-vault-purge-light.html",
    present: [
      'role="dialog"',
      "Emergency Purge",
      "every saved chat secret",
      "Brains&#x27; keys and sign-ins are not touched",
      "Type PURGE to confirm",
      "Purge everything",
    ],
  },
  {
    // U-39: the Project Mode board: five columns, overall and per-column progress, the notes
    // and the untrusted-folder warning, with every model string as text.
    file: "projects-light.html",
    present: [
      "Projects",
      "A Todoist clone",
      "Track the household budget",
      "Blocked",
      "Ready",
      "In Progress",
      "For Review",
      "Complete",
      'role="progressbar"',
      "2 of 6 (33%)",
      "Task list view",
      "Routed to the medium tier",
      "Because: a small CRUD change with tests",
      "~/bokybot-projects/prj_todoist1",
      "untrusted",
      "Export",
      'data-theme="light"',
    ],
    absent: ["<img"],
  },
  {
    file: "projects-dark.html",
    present: ['data-theme="dark"', "A Todoist clone", "untrusted"],
  },
  {
    file: "projects-empty-light.html",
    present: ["No projects yet."],
    absent: ['role="progressbar"'],
  },
  {
    // U-41: the controls in the board. Pause and Stop for a running project, the cap it has,
    // each "needs you" kind on its own control (a masked secret field, U-14's approval card),
    // and Export beside the untrusted-folder note. Model text stays text.
    file: "projects-controls-light.html",
    present: [
      'aria-label="Project controls"',
      ">Pause<",
      ">Stop<",
      "Pauses at 250,000 tokens.",
      "Clear cap",
      "Needs you",
      "SQLite or Postgres for a one-page app?",
      'type="password"',
      "Approval needed",
      "Export code",
      "Card folders are untrusted",
      "Add a card",
      'data-theme="light"',
    ],
    absent: ["Approve plan", "<img"],
  },
  {
    file: "projects-controls-dark.html",
    present: ['data-theme="dark"', "Export code", "Needs you"],
  },
  {
    // A plan waiting for the owner: Approve is offered; Pause and Stop are not yet.
    file: "projects-controls-approve-light.html",
    present: ["Approve plan", "No token cap", "Export code"],
    absent: [">Pause<", ">Stop<", "Clear cap"],
  },
  {
    // The sixth tab inside the app shell: it fits the phone's bottom bar and the desktop sidebar.
    file: "projects-tab-light.html",
    present: ['aria-current="page"', "Projects", "A Todoist clone"],
  },
  {
    // U-42: the tier bars count `tierBoard` (2 high, 5 medium, 3 low) and the project's model
    // turns (2 high, 6 medium, 2 low), and the team rows name each model with its provider;
    // medium and the orchestrator are this project's own.
    file: "project-team-light.html",
    present: [
      "Where the work went",
      "2 cards (20%)",
      "5 cards (50%)",
      "3 cards (30%)",
      "Model turns",
      "6 turns (60%)",
      "w-[20%]",
      "w-[50%]",
      "w-[60%]",
      "This project&#x27;s team",
      "OpenRouter · claude-opus",
      "Anthropic API · claude-sonnet-4-5",
      "Anthropic API · claude-opus-4-1",
      "This project",
      "Your team",
      "Use your team&#x27;s model",
      "Save team",
      'data-theme="light"',
    ],
    absent: ["<img", ">Trivial<", "style="],
  },
  {
    file: "project-team-dark.html",
    present: ['data-theme="dark"', "Where the work went", "Save team"],
  },
  {
    // Every slot still matches the owner's team, so no row is the project's own.
    file: "project-team-inherited-light.html",
    present: ["Your team", "OpenRouter · jev"],
    absent: [">This project<", "Use your team&#x27;s model"],
  },
  {
    // RD-05: the hand-off card's ask — the bot's one line as text, the box's owner only.
    file: "desktop-help-light.html",
    present: [
      "Boss",
      "needs you on the desktop",
      "the site wants a 2FA code",
      "Open desktop",
      "only you can open this desktop",
      "min left",
    ],
    absent: ["<img"],
  },
  {
    // RD-05: once the box is open in its own tab, the card offers Done and says closing
    // the tab hands it back.
    file: "desktop-help-opened-light.html",
    present: [
      "Done",
      "The desktop is open in its own tab",
      "closing that tab also hands it back",
    ],
    absent: ["Open desktop"],
  },
  {
    file: "desktop-help-dark.html",
    present: ['data-theme="dark"', "needs you on the desktop"],
  },
];

let failures = 0;
const ok = (message: string) => process.stdout.write(`ok   ${message}\n`);
const bad = (message: string) => {
  failures++;
  process.stdout.write(`FAIL ${message}\n`);
};

for (const expectation of EXPECTED) {
  const path = join(out, expectation.file);
  if (!existsSync(path)) {
    bad(`${expectation.file} is missing — run the proof harness first`);
    continue;
  }
  // <wbr> and nowrap spans only say where a long command may wrap: read the text without them.
  const html = readFileSync(path, "utf8")
    .replaceAll("<wbr/>", "")
    .replace(/<span class="whitespace-nowrap">([^<]*)<\/span>/g, "$1");
  const missing = expectation.present.filter(
    (needle) => !html.includes(needle),
  );
  const extra = (expectation.absent ?? []).filter((needle) =>
    html.includes(needle),
  );
  const images = (html.match(/<img/g) ?? []).length;
  if (missing.length > 0)
    bad(`${expectation.file} is missing ${JSON.stringify(missing)}`);
  else if (extra.length > 0)
    bad(`${expectation.file} should not contain ${JSON.stringify(extra)}`);
  else if (
    expectation.imgCount !== undefined &&
    images !== expectation.imgCount
  )
    bad(
      `${expectation.file} should have ${expectation.imgCount} <img> but has ${images}`,
    );
  else
    ok(
      `${expectation.file} (+${expectation.present.length} -${expectation.absent?.length ?? 0})`,
    );
}

// U-34 review #1: a proof page that scrolls to the bottom must target the message list's
// parent. The first `.overflow-y-auto` in the DOM is the conversation list, which is
// `display:none` on a phone, so scrolling it leaves the card off-screen.
for (const file of readdirSync(out).filter((name) => name.endsWith(".html"))) {
  const html = readFileSync(join(out, file), "utf8");
  if (!html.includes(".scrollTop=e.scrollHeight")) continue;
  if (html.includes('querySelector(".overflow-y-auto")'))
    bad(`${file} scrolls the conversation list, not the message list`);
  else if (!html.includes('[aria-label="Messages"]'))
    bad(`${file} scrolls, but has no message list to scroll`);
  else ok(`${file} scrolls the message list`);
}

/** Enough of a PNG decoder to measure luminance: 8-bit RGB/RGBA, no interlacing. */
function image(file: string): {
  width: number;
  height: number;
  mean: number;
  range: number;
} {
  const buf = readFileSync(join(out, file));
  let pos = 8;
  let width = 0;
  let height = 0;
  let depth = 0;
  let color = 0;
  const idat: Buffer[] = [];
  while (pos < buf.length) {
    const length = buf.readUInt32BE(pos);
    const type = buf.toString("ascii", pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + length);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      depth = data[8] as number;
      color = data[9] as number;
      if (depth !== 8 || (color !== 2 && color !== 6))
        throw new Error(
          `${file}: unsupported PNG (depth ${depth}, colour ${color})`,
        );
    } else if (type === "IDAT") idat.push(Buffer.from(data));
    else if (type === "IEND") break;
    pos += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const channels = color === 6 ? 4 : 3;
  const stride = width * channels;
  const pixels = Buffer.alloc(height * stride);
  let read = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[read++] as number;
    const line = raw.subarray(read, read + stride);
    read += stride;
    const previous =
      y === 0
        ? Buffer.alloc(stride)
        : pixels.subarray((y - 1) * stride, y * stride);
    const current = pixels.subarray(y * stride, (y + 1) * stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? (current[x - channels] as number) : 0;
      const b = previous[x] as number;
      const c = x >= channels ? (previous[x - channels] as number) : 0;
      const v = line[x] as number;
      let value: number;
      if (filter === 0) value = v;
      else if (filter === 1) value = v + a;
      else if (filter === 2) value = v + b;
      else if (filter === 3) value = v + ((a + b) >> 1);
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        value = v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
      } else throw new Error(`${file}: unknown PNG filter ${filter}`);
      current[x] = value & 0xff;
    }
  }
  let sum = 0;
  let min = 255;
  let max = 0;
  let count = 0;
  for (let i = 0; i < pixels.length; i += channels) {
    const r = pixels[i] as number;
    const g = pixels[i + 1] as number;
    const b = pixels[i + 2] as number;
    const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    sum += luminance;
    count++;
    if (luminance < min) min = luminance;
    if (luminance > max) max = luminance;
  }
  return {
    width,
    height,
    mean: Number((sum / count).toFixed(1)),
    range: Number((max - min).toFixed(0)),
  };
}

const shots: Record<string, ReturnType<typeof image>> = {};
for (const file of readdirSync(out).filter((name) => name.endsWith(".png"))) {
  const stats = image(file);
  shots[file] = stats;
  process.stdout.write(
    `     ${file.padEnd(30)} ${stats.width}x${stats.height}  mean=${String(stats.mean).padStart(5)}  range=${String(stats.range).padStart(3)}\n`,
  );
  if (stats.range < 30) bad(`${file} is flat — nothing rendered`);
}

for (const name of Object.keys(shots)) {
  const dark = name.replace("-light-", "-dark-");
  const light = shots[name];
  const other = shots[dark];
  if (light && other && light.mean < other.mean - 60) {
    bad(
      `${name} is not lighter than ${dark}: the theme did not reach the pixels`,
    );
  }
}

process.stdout.write(
  failures === 0
    ? "\nNON-VISUAL PROOF CHECKS PASSED (whether it *reads* well still needs eyes)\n"
    : `\n${failures} CHECK(S) FAILED\n`,
);
if (failures > 0) process.exit(1);
