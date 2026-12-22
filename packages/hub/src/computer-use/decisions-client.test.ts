import { expect, test } from "bun:test";
import {
  boxCenterToLogical,
  createDecisionsClient,
  DecisionsApiError,
} from "./decisions-client.ts";
import { decodePngRgba, encodePngRgba } from "./grid-overlay.ts";

function makePng(w: number, h: number): Uint8Array {
  const data = new Uint8Array(w * h * 4);
  data.fill(100);
  return encodePngRgba({ width: w, height: h, data }, { level: 1, rgb: true });
}

test("sends TypeSafe-Danger-Zone-Images header and resizes out-of-bounds PNGs for TypeSafe Jev", async () => {
  let capturedHeaders: Headers | undefined;
  let capturedBody: Record<string, unknown> | undefined;
  const client = createDecisionsClient({
    baseUrl: "https://openrouter.ai/api/v1",
    fetch: async (_url, init) => {
      capturedHeaders = new Headers(init.headers);
      capturedBody = JSON.parse(String(init.body)) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          decisions: {
            present: { type: "noul", noul: 0.92 },
            target_box: {
              type: "box",
              box: { top: 0.2, bottom: 0.4, left: 0.5, right: 0.7 },
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });

  const bigPng = makePng(1734, 1084);
  const res = await client.decide({
    model: "~typesafe/jev-latest",
    contextText: "Find Save",
    imagePng: bigPng,
    questions: {
      present: { type: "noul", instructions: "Is Save visible?" },
      target_box: { type: "box", instructions: "Bounding box of Save" },
    },
  });

  expect(capturedHeaders?.get("TypeSafe-Danger-Zone-Images")).toBe("true");
  const questions = capturedBody?.questions as Record<
    string,
    Record<string, unknown>
  >;
  expect(questions.target_box).toEqual({
    type: "box",
    instructions: "Bounding box of Save",
  });
  expect("criteria" in questions.target_box!).toBe(false);

  // Image in state was proportionally resized into [280, 1568].
  const state = capturedBody?.state as Array<{
    type: string;
    image_url?: { url: string };
  }>;
  const dataUrl = state[1]?.image_url?.url ?? "";
  const b64 = dataUrl.replace("data:image/png;base64,", "");
  const sentImg = decodePngRgba(Buffer.from(b64, "base64"));
  expect(sentImg.width).toBe(1568);
  expect(sentImg.height).toBe(980);

  expect(res.present).toEqual({ type: "noul", noul: 0.92 });
  expect(res.target_box).toEqual({
    type: "box",
    box: { top: 0.2, left: 0.5, bottom: 0.4, right: 0.7 },
  });
  expect(
    boxCenterToLogical(
      { top: 0.2, left: 0.5, bottom: 0.4, right: 0.7 },
      1734,
      1084,
    ),
  ).toEqual({
    x: 1040,
    y: 325,
  });
});

test("parses Gemini Decision 2 choice and alternative { value: { ymin, xmin, ymax, xmax } } box shape", async () => {
  let sawHeader = false;
  const client = createDecisionsClient({
    baseUrl: "https://openrouter.ai/api/v1",
    fetch: async (_url, init) => {
      sawHeader = new Headers(init.headers).has("TypeSafe-Danger-Zone-Images");
      return new Response(
        JSON.stringify({
          answers: {
            pick: {
              type: "choice",
              choice: "e2",
              probabilities: { e1: 0.1, e2: 0.9 },
              confidence: 0.9,
            },
            alt_box: {
              value: { ymin: 0.1, xmin: 0.2, ymax: 0.3, xmax: 0.4 },
            },
          },
        }),
        { status: 200 },
      );
    },
  });

  const res = await client.decide({
    model: "google/gemini-decision-2",
    contextText: "Pick Submit",
    imagePng: makePng(640, 480),
    questions: {
      pick: {
        type: "choice",
        instructions: "Pick Submit",
        criteria: { __none__: "Absent", e1: "Cancel", e2: "Submit" },
      },
      alt_box: { type: "box", instructions: "Box of Submit" },
    },
  });

  expect(sawHeader).toBe(false);
  expect(res.pick).toEqual({
    type: "choice",
    choice: "e2",
    probabilities: { e1: 0.1, e2: 0.9 },
    confidence: 0.9,
  });
  expect(res.alt_box).toEqual({
    type: "box",
    box: { top: 0.1, left: 0.2, bottom: 0.3, right: 0.4 },
  });
});

test("caches supportsBox=false when a model returns HTTP 400 for a box question", async () => {
  const client = createDecisionsClient({
    baseUrl: "https://openrouter.ai/api/v1",
    fetch: async () => new Response("box unsupported", { status: 400 }),
  });

  expect(client.supportsBox("~typesafe/jev-latest")).toBe(true);
  await expect(
    client.decide({
      model: "~typesafe/jev-latest",
      contextText: "Find button",
      questions: {
        target_box: { type: "box", instructions: "button" },
      },
    }),
  ).rejects.toBeInstanceOf(DecisionsApiError);
  expect(client.supportsBox("~typesafe/jev-latest")).toBe(false);
});

test("uses Google Gemini /v1beta/decisions dialect (input + type:image) when targeting generativelanguage.googleapis.com", async () => {
  let capturedUrl = "";
  let capturedHeaders: Record<string, string> = {};
  let capturedBody: Record<string, unknown> = {};
  const client = createDecisionsClient({
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    fetch: async (url, init) => {
      capturedUrl = url;
      capturedHeaders = (init.headers as Record<string, string>) ?? {};
      capturedBody = JSON.parse(String(init.body)) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          answers: {
            present: { type: "noul", noul: 0.96, confidence: 0.96 },
            cell: {
              type: "choice",
              choice: "F4",
              probabilities: { F4: 0.91, NONE: 0.09 },
              confidence: 0.91,
            },
          },
        }),
        { status: 200 },
      );
    },
  });

  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
  const res = await client.decide({
    model: "models/gemini-decision-2",
    contextText: "Locate Stremio search bar",
    imagePng: png,
    questions: {
      present: { type: "noul", instructions: "Is search bar visible?" },
      cell: {
        type: "choice",
        instructions: "Pick grid cell",
        criteria: { NONE: "Absent", F4: "Grid cell F4" },
      },
    },
  });

  expect(capturedUrl).toBe(
    "https://generativelanguage.googleapis.com/v1beta/decisions",
  );
  expect(capturedHeaders["TypeSafe-Danger-Zone-Images"]).toBeUndefined();
  expect(capturedBody.state).toBeUndefined();
  expect(capturedBody.model).toBe("models/gemini-decision-2");
  expect(capturedBody.input).toEqual([
    { type: "text", text: "Locate Stremio search bar" },
    {
      type: "image",
      data: Buffer.from(png).toString("base64"),
      mime_type: "image/png",
    },
  ]);
  expect(res.present).toEqual({ type: "noul", noul: 0.96, confidence: 0.96 });
  expect(res.cell).toEqual({
    type: "choice",
    choice: "F4",
    probabilities: { F4: 0.91, NONE: 0.09 },
    confidence: 0.91,
  });
});
