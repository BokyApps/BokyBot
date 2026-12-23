import { expect, test } from "bun:test";
import { type Attachment, AttachmentId } from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { renderToStaticMarkup } from "react-dom/server";
import { AttachmentList } from "./AttachmentList.tsx";
import { ChatView, type ChatViewProps } from "./index.ts";

function view(extra: Partial<ChatViewProps> = {}) {
  return renderToStaticMarkup(
    <ChatView
      conversations={[f.conversation]}
      selected={f.conversation}
      messages={[f.userMessage, f.answer]}
      onSelect={() => {}}
      onSend={async () => {}}
      {...extra}
    />,
  );
}

test("voice controls stay hidden without configured slots and a speaker is only offered on final bot replies", () => {
  const absent = view();
  expect(absent).not.toContain("Record voice message");
  expect(absent).not.toContain("Read reply aloud");
  const voice = { botId: f.boss.id, stt: true, tts: true };
  const html = view({
    voice,
    messages: [f.userMessage, f.answer, { ...f.answer, final: false }],
  });
  expect(html).toContain("Record voice message");
  expect(html.match(/Read reply aloud/g)).toHaveLength(1);
  expect(html).not.toContain("<audio");
  expect(view({ voice: { ...voice, tts: false } })).not.toContain(
    "Read reply aloud",
  );
  expect(view({ voice: { ...voice, stt: false } })).not.toContain(
    "Record voice message",
  );
});

test("image, audio and video attachments use session URLs, native controls and escaped names", () => {
  const attachments: Attachment[] = (
    ["image/png", "audio/wav", "video/mp4"] as const
  ).map((mediaType, i) => ({
    id: AttachmentId.parse(`att_media0000${i}`),
    mediaType,
    size: 10,
    name: '<img onerror="attack()">',
  }));
  const html = renderToStaticMarkup(
    <AttachmentList attachments={attachments} />,
  );
  expect(html.match(/<img /g)).toHaveLength(1);
  expect(html.match(/<audio /g)).toHaveLength(1);
  expect(html.match(/<video /g)).toHaveLength(1);
  expect(html.match(/controls=""/g)).toHaveLength(2);
  expect(html).toContain('playsInline=""');
  expect(html).toContain('src="/api/attachments/att_media00000"');
  expect(html).toContain(
    'href="/api/attachments/att_media00000" target="_blank"',
  );
  expect(html).not.toContain('<img onerror="attack()">');
  expect(html).not.toContain("autoplay");
});

test("URL-only media remains an ordinary safe link and text cannot invent an attachment", () => {
  const html = view({
    messages: [
      {
        ...f.answer,
        text: 'https://media.example.test/movie.mp4\n<img src="https://evil.test/x">\ndata:audio/wav;base64,evil',
      },
    ],
  });
  expect(html).toContain('href="https://media.example.test/movie.mp4"');
  expect(html).not.toContain("<video");
  expect(html).not.toContain("<audio");
  expect(html).not.toContain("<img");
});

test("OB-31: a file a bot sent is a card with its name as text, its size and a Download link, never shown in the page", () => {
  const html = renderToStaticMarkup(
    <AttachmentList
      attachments={[
        {
          id: AttachmentId.parse("att_file000000"),
          mediaType: "application/octet-stream",
          size: 2048,
          name: '<img src=x onerror="alert(1)">.html',
        },
        {
          id: AttachmentId.parse("att_file000001"),
          mediaType: "application/zip",
          size: 3_500_000,
          name: "site.zip",
        },
      ]}
    />,
  );
  expect(html).toContain(
    'href="/api/attachments/att_file000000?download=1" download="&lt;img src=x onerror=&quot;alert(1)&quot;&gt;.html"',
  );
  expect(html).toContain('aria-label="Download site.zip"');
  expect(html).toContain('href="/api/attachments/att_file000001?download=1"');
  expect(html).toContain(">2.0 KB<");
  expect(html).toContain(">3.3 MB<");
  // The name stays text, and nothing embeds the file in the page.
  expect(html).not.toMatch(/<img|<iframe|<object|<embed/);
});

test("live-testing fix 2: the file card paints with tokens only, so it reads inside a white bubble and in the dark trace panel", () => {
  const html = renderToStaticMarkup(
    <AttachmentList
      attachments={[
        {
          id: AttachmentId.parse("att_file000000"),
          mediaType: "application/zip",
          size: 2048,
          name: "site.zip",
        },
      ]}
    />,
  );
  // The card: a bordered surface-2 card whose text is the theme's own foreground token
  // (`--text`, pinned light inside `.pixel-bubble`, light-on-dark outside it in the dark
  // theme), never an inherited color that a white bubble leaves dark-on-dark.
  expect(html).toContain("bg-surface-2");
  expect(html).toContain("text-fg");
  // The Download control is a filled, bordered control — not a bare accent link on the
  // card's own background.
  expect(html).toMatch(
    /<a[^>]*class="flex min-h-11 shrink-0 items-center rounded-card border border-border bg-surface px-3 text-sm font-medium text-accent"/,
  );
});

test("OB-31: an image keeps its inline view and gains a Download link", () => {
  const html = renderToStaticMarkup(
    <AttachmentList
      attachments={[
        {
          id: AttachmentId.parse("att_png0000000"),
          mediaType: "image/png",
          size: 100,
          name: "chart.png",
        },
      ]}
    />,
  );
  expect(html.match(/<img /g)).toHaveLength(1);
  expect(html).toContain(
    'href="/api/attachments/att_png0000000?download=1" download="chart.png"',
  );
});

test("native audio voice note allows recording even when STT is off and renders playable audio bubble", () => {
  const html = view({
    voice: {
      botId: f.boss.id,
      stt: false,
      tts: false,
      nativeAudio: true,
      nativeAudioMediaTypes: ["audio/webm", "audio/ogg", "audio/mp4"],
      nativeAudioMaxBytes: 5 * 1024 * 1024,
    },
    messages: [
      {
        ...f.userMessage,
        text: "",
        attachments: [
          {
            id: AttachmentId.parse("att_voice00001"),
            mediaType: "audio/webm",
            size: 4096,
            name: "voice-note-20261223-114205.webm",
          },
        ],
      },
    ],
  });
  expect(html).toContain("Record voice message");
  expect(html).toContain('data-mic-mode="audio"');
  expect(html).toContain('preload="metadata"');
  expect(html).toContain('src="/api/attachments/att_voice00001"');
});
