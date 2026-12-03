import { describe, expect, test } from "bun:test";
import { type Attachment, AttachmentId } from "@bokybot/protocol";
import {
  attachmentPath,
  attachmentUrl,
  UploadError,
  uploadFile,
} from "./attachments.ts";
import { HubUrlError } from "./errors.ts";

const id = AttachmentId.parse("att_0123456789abcdefghijklmn");

describe("the attachment URL", () => {
  test("is the Hub's own route, relative to the Hub's origin", () => {
    expect(attachmentPath(id)).toBe(`/api/attachments/${id}`);
  });

  test("becomes an absolute https URL for a client that is not the Hub's page", () => {
    expect(attachmentUrl(id, "wss://hub.example/ws/client")).toBe(
      `https://hub.example/api/attachments/${id}`,
    );
    expect(attachmentUrl(id, "ws://localhost:8080/ws/client")).toBe(
      `http://localhost:8080/api/attachments/${id}`,
    );
  });

  test("keeps no query and no fragment, so no token rides along", () => {
    expect(
      attachmentUrl(id, "wss://hub.example/ws/client?token=secret#x"),
    ).toBe(`https://hub.example/api/attachments/${id}`);
  });

  test("refuses a Hub URL that is not a URL", () => {
    expect(() => attachmentUrl(id, "not a url")).toThrow(HubUrlError);
  });
});

describe("OB-47 uploading a file", () => {
  const attachment: Attachment = {
    id,
    mediaType: "image/png",
    size: 12,
    name: "image-1.png",
  };

  test("posts the raw bytes to /api/uploads with the session cookie, and returns the Attachment", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return Response.json(attachment);
    }) as unknown as typeof fetch;
    const file = new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" });
    const result = await uploadFile(file, "my image.png", { fetch: fetchImpl });
    expect(result).toEqual(attachment);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("/api/uploads?name=my%20image.png");
    expect(calls[0]?.init.method).toBe("POST");
    expect(calls[0]?.init.body).toBe(file);
    // The browser sends the HttpOnly session cookie: never a token in a URL or header.
    expect(calls[0]?.init.credentials).toBe("same-origin");
  });

  test("a refusal carries the Hub's status and code, and an invalid answer never passes as one", async () => {
    const tooLarge = (async () =>
      Response.json(
        { error: "too_large" },
        { status: 413 },
      )) as unknown as typeof fetch;
    const refused = await uploadFile(new Blob(["x"]), "x.bin", {
      fetch: tooLarge,
    }).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(UploadError);
    expect((refused as UploadError).status).toBe(413);
    expect((refused as UploadError).code).toBe("too_large");

    const nonsense = (async () =>
      Response.json({ hello: "world" })) as unknown as typeof fetch;
    const bad = await uploadFile(new Blob(["x"]), "x.bin", {
      fetch: nonsense,
    }).catch((e: unknown) => e);
    expect(bad).toBeInstanceOf(UploadError);
    expect((bad as UploadError).code).toBe("bad_response");
  });

  test("an absolute Hub origin is used when the client is not served by the Hub", async () => {
    let seen = "";
    const fetchImpl = (async (url: string) => {
      seen = url;
      return Response.json(attachment);
    }) as unknown as typeof fetch;
    await uploadFile(new Blob(["x"]), "a.png", {
      baseUrl: "https://hub.example/",
      fetch: fetchImpl,
    });
    expect(seen).toBe("https://hub.example/api/uploads?name=a.png");
  });
});
