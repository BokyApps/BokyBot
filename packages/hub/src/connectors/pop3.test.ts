import { describe, expect, test } from "bun:test";
import { createFakePop3Server } from "../../testing/connectors/fake-purelymail.ts";
import { createPop3Client, Pop3Error, verifyPop3 } from "./pop3.ts";

describe("Purelymail POP3-over-TLS client", () => {
  test("connects over TLS, verifies STAT/UIDL/RETR with dot-unstuffing, and commits DELE only on QUIT", async () => {
    const server = await createFakePop3Server({
      username: "boss@example.com",
      password: "secret-app-password",
      chunkSize: 13,
    });
    try {
      const rawMsg = Buffer.from(
        "From: alice@example.com\r\nSubject: Dots\r\n\r\n.leading dot\r\n..double dot\r\n.\r\nend\r\n",
        "utf8",
      );
      server.addMessage("uid-1", rawMsg);
      server.addMessage(
        "uid-2",
        "From: bob@example.com\r\nSubject: Two\r\n\r\nSecond\r\n",
      );

      // First session: DELE 1 then close() WITHOUT QUIT -> deletion MUST roll back!
      const c1 = createPop3Client({
        host: "127.0.0.1",
        port: server.port,
        username: "boss@example.com",
        password: "secret-app-password",
        allowPrivate: true,
        allowTestPorts: true,
        rejectUnauthorized: false,
      });
      await c1.connect();
      expect(await c1.stat()).toEqual({ count: 2, octets: expect.any(Number) });
      expect(await c1.uidl()).toEqual([
        { num: 1, uidl: "uid-1" },
        { num: 2, uidl: "uid-2" },
      ]);
      const fetched = await c1.retr(1);
      expect(fetched.toString("utf8")).toBe(rawMsg.toString("utf8"));
      await c1.dele(1);
      c1.close();

      await Bun.sleep(30);
      expect(server.committedDeletes).toEqual([]);
      expect(server.listRemainingUidls()).toEqual(["uid-1", "uid-2"]);

      // Second session: DELE 1 then QUIT -> commits cleanly!
      const c2 = createPop3Client({
        host: "127.0.0.1",
        port: server.port,
        username: "boss@example.com",
        password: "secret-app-password",
        allowPrivate: true,
        allowTestPorts: true,
        rejectUnauthorized: false,
      });
      await c2.connect();
      await c2.dele(1);
      await c2.quit();

      expect(server.committedDeletes).toEqual(["uid-1"]);
      expect(server.listRemainingUidls()).toEqual(["uid-2"]);
    } finally {
      await server.close();
    }
  });

  test("classifies auth failures without leaking the password", async () => {
    const server = await createFakePop3Server({
      username: "boss@example.com",
      password: "right-password",
    });
    const secret = "wrong-secret-xyz";
    try {
      const client = createPop3Client({
        host: "127.0.0.1",
        port: server.port,
        username: "boss@example.com",
        password: secret,
        allowPrivate: true,
        allowTestPorts: true,
        rejectUnauthorized: false,
      });
      let caught: unknown;
      try {
        await client.connect();
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(Pop3Error);
      expect((caught as Pop3Error).kind).toBe("auth");
      expect((caught as Pop3Error).message).not.toContain(secret);
    } finally {
      await server.close();
    }
  });

  test("enforces maxMessageBytes on RETR and aborts oversized messages", async () => {
    const server = await createFakePop3Server({
      username: "boss@example.com",
      password: "pw",
    });
    try {
      server.addMessage(
        "uid-big",
        `From: a@b.com\r\nSubject: Big\r\n\r\n${"X".repeat(4000)}\r\n`,
      );
      const client = createPop3Client({
        host: "127.0.0.1",
        port: server.port,
        username: "boss@example.com",
        password: "pw",
        allowPrivate: true,
        allowTestPorts: true,
        rejectUnauthorized: false,
        maxMessageBytes: 512,
      });
      await client.connect();
      let caught: unknown;
      try {
        await client.retr(1);
      } catch (e) {
        caught = e;
      } finally {
        client.close();
      }
      expect(caught).toBeInstanceOf(Pop3Error);
      expect((caught as Pop3Error).kind).toBe("too_large");
    } finally {
      await server.close();
    }
  });

  test("rejects CR/LF credential injection, plaintext ports, and private IPs by default", async () => {
    expect(() =>
      createPop3Client({
        host: "pop3.purelymail.com",
        port: 995,
        username: "boss@example.com\r\nSTAT",
        password: "pw",
      }),
    ).toThrow(Pop3Error);

    expect(() =>
      createPop3Client({
        host: "pop3.purelymail.com",
        port: 995,
        username: "boss@example.com",
        password: "pw\nQUIT",
      }),
    ).toThrow(Pop3Error);

    expect(() =>
      createPop3Client({
        host: "pop3.purelymail.com",
        port: 110,
        username: "boss@example.com",
        password: "pw",
      }),
    ).toThrow(Pop3Error);

    expect(() =>
      createPop3Client({
        host: "pop3.purelymail.com",
        port: 110,
        username: "boss@example.com",
        password: "pw",
        allowTestPorts: true,
      }),
    ).toThrow(Pop3Error);

    const privateClient = createPop3Client({
      host: "127.0.0.1",
      port: 995,
      username: "boss@example.com",
      password: "pw",
      lookup: async () => ["127.0.0.1"],
    });
    await expect(privateClient.connect()).rejects.toThrow(Pop3Error);
  });

  test("verifyPop3 logs in, runs STAT, and quits cleanly", async () => {
    const server = await createFakePop3Server({
      username: "boss@example.com",
      password: "pw",
    });
    try {
      server.addMessage(
        "uid-1",
        "From: a@b.com\r\nSubject: Hi\r\n\r\nHello\r\n",
      );
      const stat = await verifyPop3({
        host: "127.0.0.1",
        port: server.port,
        username: "boss@example.com",
        password: "pw",
        allowPrivate: true,
        allowTestPorts: true,
        rejectUnauthorized: false,
      });
      expect(stat.count).toBe(1);
      expect(server.commands).toContain("STAT");
      expect(server.commands).toContain("QUIT");
    } finally {
      await server.close();
    }
  });
});
