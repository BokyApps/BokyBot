import { describe, expect, test } from "bun:test";
import { type Attachment, AttachmentId } from "@bokybot/protocol";
import {
  attachmentPath,
  attachmentUrl,
  needsJpegRepair,
  normalizeJpegArrayBuffer,
  readBlobBytes,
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

  test("readBlobBytes falls back to FileReader when blob.arrayBuffer is unavailable", async () => {
    const originalFileReader = globalThis.FileReader;
    const expected = new Uint8Array([9, 8, 7, 6]).buffer;
    const seenBlobs: Blob[] = [];

    class FakeFileReader {
      result: ArrayBuffer | string | null = null;
      error: DOMException | null = null;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;

      readAsArrayBuffer(blob: Blob) {
        seenBlobs.push(blob);
        this.result = expected;
        this.onload?.();
      }
    }

    Object.defineProperty(globalThis, "FileReader", {
      configurable: true,
      writable: true,
      value: FakeFileReader,
    });
    try {
      const legacyBlob = {
        size: 4,
        type: "application/octet-stream",
      } as unknown as Blob;
      const bytes = await readBlobBytes(legacyBlob);
      expect(seenBlobs).toEqual([legacyBlob]);
      expect(bytes).toBe(expected);
    } finally {
      if (originalFileReader === undefined) {
        delete (globalThis as { FileReader?: typeof FileReader }).FileReader;
      } else {
        Object.defineProperty(globalThis, "FileReader", {
          configurable: true,
          writable: true,
          value: originalFileReader,
        });
      }
    }
  });

  test("XHR path materializes Blob into ArrayBuffer, reports progress, and returns Attachment", async () => {
    const originalXhr = globalThis.XMLHttpRequest;
    const sentPayloads: unknown[] = [];
    const opened: { method: string; url: string }[] = [];
    const progress: [number, number][] = [];
    let withCredentialsSeen = false;
    let responseTypeSeen = "";

    class FakeXhr {
      withCredentials = false;
      responseType = "";
      status = 0;
      responseText = "";
      upload = {
        onprogress: null as
          | ((event: {
              lengthComputable: boolean;
              loaded: number;
              total: number;
            }) => void)
          | null,
      };
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      onload: (() => void) | null = null;

      open(method: string, url: string) {
        opened.push({ method, url });
      }

      abort() {
        this.onabort?.();
      }

      send(body: unknown) {
        withCredentialsSeen = this.withCredentials;
        responseTypeSeen = this.responseType;
        sentPayloads.push(body);
        this.upload.onprogress?.({
          lengthComputable: true,
          loaded: 3,
          total: 3,
        });
        this.status = 200;
        this.responseText = JSON.stringify(attachment);
        this.onload?.();
      }
    }

    Object.defineProperty(globalThis, "XMLHttpRequest", {
      configurable: true,
      writable: true,
      value: FakeXhr,
    });
    try {
      const file = new Blob([new Uint8Array([4, 5, 6])], {
        type: "image/png",
      });
      const result = await uploadFile(file, "shot.png", {
        onProgress: (sent, total) => progress.push([sent, total]),
      });
      expect(result).toEqual(attachment);
      expect(opened).toEqual([
        { method: "POST", url: "/api/uploads?name=shot.png" },
      ]);
      expect(withCredentialsSeen).toBe(true);
      expect(responseTypeSeen).toBe("text");
      expect(progress).toEqual([[3, 3]]);
      expect(sentPayloads).toHaveLength(1);
      expect(sentPayloads[0]).not.toBe(file);
      expect(sentPayloads[0]).toBeInstanceOf(ArrayBuffer);
      expect(new Uint8Array(sentPayloads[0] as ArrayBuffer)).toEqual(
        new Uint8Array([4, 5, 6]),
      );
    } finally {
      if (originalXhr === undefined) {
        delete (globalThis as { XMLHttpRequest?: typeof XMLHttpRequest })
          .XMLHttpRequest;
      } else {
        Object.defineProperty(globalThis, "XMLHttpRequest", {
          configurable: true,
          writable: true,
          value: originalXhr,
        });
      }
    }
  });

  test("unreadable Blob rejects with UploadError(0, 'unreadable') before opening XHR", async () => {
    const originalXhr = globalThis.XMLHttpRequest;
    let xhrConstructed = 0;

    class SpyXhr {
      constructor() {
        xhrConstructed += 1;
      }
    }

    Object.defineProperty(globalThis, "XMLHttpRequest", {
      configurable: true,
      writable: true,
      value: SpyXhr,
    });
    try {
      const broken = new Blob([new Uint8Array([1, 2, 3])], {
        type: "image/png",
      });
      Object.defineProperty(broken, "arrayBuffer", {
        configurable: true,
        value: async () => {
          throw new Error("NotReadableError");
        },
      });
      const err = await uploadFile(broken, "broken.png", {
        onProgress: () => {},
      }).catch((e: unknown) => e);
      expect(xhrConstructed).toBe(0);
      expect(err).toBeInstanceOf(UploadError);
      expect((err as UploadError).status).toBe(0);
      expect((err as UploadError).code).toBe("unreadable");
    } finally {
      if (originalXhr === undefined) {
        delete (globalThis as { XMLHttpRequest?: typeof XMLHttpRequest })
          .XMLHttpRequest;
      } else {
        Object.defineProperty(globalThis, "XMLHttpRequest", {
          configurable: true,
          writable: true,
          value: originalXhr,
        });
      }
    }
  });

  test("XHR onerror falls back once to fetch with the materialized ArrayBuffer", async () => {
    const originalXhr = globalThis.XMLHttpRequest;
    const originalFetch = globalThis.fetch;
    const fetchCalls: { url: string; init: RequestInit }[] = [];
    const sentPayloads: unknown[] = [];

    class FailingXhr {
      withCredentials = false;
      responseType = "";
      upload = { onprogress: null };
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      onload: (() => void) | null = null;

      open() {}
      abort() {
        this.onabort?.();
      }
      send(body: unknown) {
        sentPayloads.push(body);
        this.onerror?.();
      }
    }

    Object.defineProperty(globalThis, "XMLHttpRequest", {
      configurable: true,
      writable: true,
      value: FailingXhr,
    });
    Object.defineProperty(globalThis, "fetch", {
      configurable: true,
      writable: true,
      value: async (url: string, init: RequestInit) => {
        fetchCalls.push({ url, init });
        return Response.json(attachment);
      },
    });
    try {
      const file = new Blob([new Uint8Array([10, 20, 30])], {
        type: "image/png",
      });
      const result = await uploadFile(file, "fallback.png", {
        onProgress: () => {},
      });
      expect(result).toEqual(attachment);
      expect(fetchCalls).toHaveLength(1);
      expect(fetchCalls[0]?.url).toBe("/api/uploads?name=fallback.png");
      expect(fetchCalls[0]?.init.method).toBe("POST");
      expect(fetchCalls[0]?.init.credentials).toBe("same-origin");
      expect<unknown>(fetchCalls[0]?.init.body).toBe(sentPayloads[0]);
      expect(fetchCalls[0]?.init.body).toBeInstanceOf(ArrayBuffer);
    } finally {
      if (originalXhr === undefined) {
        delete (globalThis as { XMLHttpRequest?: typeof XMLHttpRequest })
          .XMLHttpRequest;
      } else {
        Object.defineProperty(globalThis, "XMLHttpRequest", {
          configurable: true,
          writable: true,
          value: originalXhr,
        });
      }
      Object.defineProperty(globalThis, "fetch", {
        configurable: true,
        writable: true,
        value: originalFetch,
      });
    }
  });

  test("XHR onerror rejects with disconnected after single fetch fallback failure, and skips fallback on abort or HTTP refusal", async () => {
    const originalXhr = globalThis.XMLHttpRequest;
    const originalFetch = globalThis.fetch;
    let fetchCount = 0;
    let mode: "onerror" | "abort" | "http403" = "onerror";
    const controller = new AbortController();

    class ModeXhr {
      withCredentials = false;
      responseType = "";
      status = 0;
      responseText = "";
      upload = { onprogress: null };
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      onload: (() => void) | null = null;

      open() {}
      abort() {
        this.onabort?.();
      }
      send() {
        if (mode === "abort") {
          controller.abort();
          this.onerror?.();
          return;
        }
        if (mode === "http403") {
          this.status = 403;
          this.responseText = JSON.stringify({ error: "origin" });
          this.onload?.();
          return;
        }
        this.onerror?.();
      }
    }

    Object.defineProperty(globalThis, "XMLHttpRequest", {
      configurable: true,
      writable: true,
      value: ModeXhr,
    });
    Object.defineProperty(globalThis, "fetch", {
      configurable: true,
      writable: true,
      value: async () => {
        fetchCount += 1;
        throw new Error("network down");
      },
    });
    try {
      const err1 = await uploadFile(new Blob(["abc"]), "a.png", {
        onProgress: () => {},
      }).catch((e: unknown) => e);
      expect(fetchCount).toBe(1);
      expect(err1).toBeInstanceOf(UploadError);
      expect((err1 as UploadError).status).toBe(0);
      expect((err1 as UploadError).code).toBe("disconnected");

      fetchCount = 0;
      mode = "http403";
      const err2 = await uploadFile(new Blob(["abc"]), "b.png", {
        onProgress: () => {},
      }).catch((e: unknown) => e);
      expect(fetchCount).toBe(0);
      expect(err2).toBeInstanceOf(UploadError);
      expect((err2 as UploadError).status).toBe(403);
      expect((err2 as UploadError).code).toBe("origin");

      fetchCount = 0;
      mode = "abort";
      const err3 = await uploadFile(new Blob(["abc"]), "c.png", {
        signal: controller.signal,
        onProgress: () => {},
      }).catch((e: unknown) => e);
      expect(fetchCount).toBe(0);
      expect(err3).toBeInstanceOf(UploadError);
      expect((err3 as UploadError).code).toBe("aborted");
    } finally {
      if (originalXhr === undefined) {
        delete (globalThis as { XMLHttpRequest?: typeof XMLHttpRequest })
          .XMLHttpRequest;
      } else {
        Object.defineProperty(globalThis, "XMLHttpRequest", {
          configurable: true,
          writable: true,
          value: originalXhr,
        });
      }
      Object.defineProperty(globalThis, "fetch", {
        configurable: true,
        writable: true,
        value: originalFetch,
      });
    }
  });
});

describe("client-side JPEG EOI repair", () => {
  const VALID_JPEG = new Uint8Array([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x0b,
    0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01, 0x11, 0x00, 0xff, 0xda, 0x00,
    0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0xaa, 0xbb, 0xcc, 0xff, 0xd9,
  ]);
  const PNG_BYTES = new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  ]);

  test("needsJpegRepair detects trailing metadata or missing EOI without false positives", () => {
    expect(needsJpegRepair(VALID_JPEG)).toBe(false);
    const padded = new Uint8Array([...VALID_JPEG, 0x00, 0x00]);
    expect(needsJpegRepair(padded)).toBe(false);
    expect(needsJpegRepair(PNG_BYTES)).toBe(false);
    expect(needsJpegRepair(new Uint8Array([0xff, 0xd8]))).toBe(false);

    const withTrailer = new Uint8Array([...VALID_JPEG, 0x4d, 0x49, 0x55, 0x49]);
    expect(needsJpegRepair(withTrailer)).toBe(true);
    const missingEoi = VALID_JPEG.slice(0, -2);
    expect(needsJpegRepair(missingEoi)).toBe(true);
  });

  test("normalizeJpegArrayBuffer trims trailing metadata losslessly before canvas fallback", async () => {
    const untouched = await normalizeJpegArrayBuffer(
      VALID_JPEG.slice().buffer,
      async () => {
        throw new Error("should not reencode valid JPEG");
      },
    );
    expect(new Uint8Array(untouched)).toEqual(VALID_JPEG);

    let reencodeCalls = 0;
    const withTrailer = new Uint8Array([
      ...VALID_JPEG,
      0x58,
      0x4d,
      0x50,
      0x01,
      0x02,
    ]);
    const trimmedBuf = await normalizeJpegArrayBuffer(
      withTrailer.buffer,
      async () => {
        reencodeCalls++;
        return VALID_JPEG;
      },
    );
    expect(reencodeCalls).toBe(0);
    expect(new Uint8Array(trimmedBuf)).toEqual(VALID_JPEG);
  });

  test("normalizeJpegArrayBuffer invokes reencoder for missing-EOI JPEG and falls back gracefully on failure", async () => {
    const missingEoi = VALID_JPEG.slice(0, -2);
    const repairedBuf = await normalizeJpegArrayBuffer(
      missingEoi.slice().buffer,
      async () => VALID_JPEG,
    );
    expect(new Uint8Array(repairedBuf)).toEqual(VALID_JPEG);

    const fallbackNull = await normalizeJpegArrayBuffer(
      missingEoi.slice().buffer,
      async () => null,
    );
    expect(new Uint8Array(fallbackNull)).toEqual(missingEoi);

    const fallbackInvalid = await normalizeJpegArrayBuffer(
      missingEoi.slice().buffer,
      async () => PNG_BYTES,
    );
    expect(new Uint8Array(fallbackInvalid)).toEqual(missingEoi);

    const fallbackThrow = await normalizeJpegArrayBuffer(
      missingEoi.slice().buffer,
      async () => {
        throw new Error("canvas boom");
      },
    );
    expect(new Uint8Array(fallbackThrow)).toEqual(missingEoi);
  });

  test("uploadFile repairs trailing-metadata and missing-EOI JPEGs before uploading", async () => {
    const uploadedBodies: Uint8Array[] = [];
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      uploadedBodies.push(new Uint8Array(init.body as ArrayBuffer));
      return Response.json({
        id,
        mediaType: "image/jpeg",
        size: VALID_JPEG.byteLength,
        name: "Screenshot-edit.jpg",
      } satisfies Attachment);
    }) as unknown as typeof fetch;

    const trailerJpeg = new Blob(
      [new Uint8Array([...VALID_JPEG, 0x45, 0x44, 0x49, 0x54])],
      { type: "image/jpeg" },
    );
    let reencodeCount = 0;
    await uploadFile(trailerJpeg, "Screenshot-edit.jpg", {
      fetch: fetchImpl,
      reencodeJpeg: async () => {
        reencodeCount++;
        return VALID_JPEG;
      },
    });
    expect(reencodeCount).toBe(0);
    expect(uploadedBodies[0]).toEqual(VALID_JPEG);

    const missingEoiJpeg = new Blob([VALID_JPEG.slice(0, -2)], {
      type: "image/jpeg",
    });
    await uploadFile(missingEoiJpeg, "Screenshot-edit.jpg", {
      fetch: fetchImpl,
      reencodeJpeg: async () => {
        reencodeCount++;
        return VALID_JPEG;
      },
    });
    expect(reencodeCount).toBe(1);
    expect(uploadedBodies[1]).toEqual(VALID_JPEG);
  });
});
