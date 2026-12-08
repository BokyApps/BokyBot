---
title: "Bot email"
summary: "Give a bot its own email address with Purelymail (custom domains, POP3/IMAP + SMTP) or AgentMail — with only your verified addresses able to instruct it"
updated: "2026-12-08"
sources: []
---
# Bot email

A bot can have **an email address of its own**, such as `boss@yourdomain.com` through
**Purelymail** or `boss@agentmail.to` through **AgentMail**. Mail sent there opens a chat
with that bot in its own topic, and the bot can reply from the same address when you ask
it to. Different bots can use Purelymail or AgentMail independently (one provider per bot).

## Purelymail (SMTP + POP3 or IMAP)

Purelymail lets your bots use your own custom domain or `@purelymail.com` address without
shared third-party domains.

1. Open **Settings → Bots**, tap a bot, and open its **Email** section.
2. Select **Purelymail** and enter the bot's email address. Either pick an active
   Purelymail Admin API key already saved in your [[bokybot-vault]] (bound to
   `purelymail.com`) so the Hub generates, tests, and seals a dedicated app password
   server-side without showing it in the browser, or choose **Paste manually** and enter
   an app password created at `purelymail.com/manage/login` (Account Admin → Users → App
   Passwords).
3. Choose an inbound protocol:
   - **POP3** (default, `pop3.purelymail.com:995` over TLS): recommended to keep
     Purelymail mailbox storage lean — **Delete emails from server after fetching** is on
     by default, and messages are stored locally in the Hub database first before `DELE` +
     `QUIT` commits.
   - **IMAP** (`imap.purelymail.com:993` over TLS): keeps mail in folders (`INBOX` by
     default) and marks read or deletes according to your setting.
4. Choose a poll interval (`30` seconds to `1` hour; default `1` minute), optionally expand
   **Advanced server settings** for custom hosts, SMTP port (`465` TLS or `587` STARTTLS),
   or a shared/catch-all login username, then press **Test connection** or **Save & Connect**.

### Shared and catch-all Purelymail mailboxes

When multiple bots share one Purelymail login (or **Login username** differs from the
bot's email address, such as Purelymail catch-all or `+` subaddressing), the Hub polls
that mailbox sequentially and routes incoming messages by `Delivered-To`, `X-Original-To`,
`To`, and `Cc`. Personal mail in a shared inbox that does not match a configured bot is
**never** deleted or marked read, even when delete-after-fetch is enabled.

## Giving a bot an address with AgentMail

1. Open **Settings → Bots**, tap a bot, and open its **Email** section, then select
   **AgentMail**.
2. Press **Get a free AgentMail key** and make a key at console.agentmail.to.
3. Paste the key and press **Connect AgentMail**. The Hub checks it once and saves it in
   your [[bokybot-vault]]; it never shows it again.
4. Give the bot an address. What you are offered depends on the key you made:
   - **A whole-account key**: pick the name part — it starts as the bot's name, so `Boss`
     becomes `boss` — and press **Create**. If the name is taken, the Hub says so and
     suggests one with a few letters after it. You can also press **Use an inbox you
     already made** and pick one that already exists in AgentMail's console.
   - **A key for one pod**: the address is made inside that pod; pick the name part and
     press **Create the address**.
   - **A key for one inbox** (for example, you made `bokybot@agentmail.to` in the console
     and pasted its key): the section says **This key belongs to
     bokybot@agentmail.to** and offers **Use it for <bot>**. That address can belong to one
     bot only.

AgentMail's free plan gives **3 addresses, 3,000 emails a month and 100 sends a day**, per
account. A bot can send at most **50 emails a day** in BokyBot. Removing an all-inboxes or
pod address deletes it at AgentMail; removing a single-inbox or Purelymail address forgets
credentials locally while leaving the remote mailbox and local chat topics intact.

## Who can instruct a bot by email

Only **you** can, and only from an address you have verified. A From line on its own is
easy to fake, so the Hub asks for both of these:

- the sender is one of **your email addresses** in **Settings → You & people → Your email
  addresses**, confirmed with a 6-digit code (sent via your Purelymail or AgentMail bot
  address); and
- the message itself passed **DMARC**, with an aligned **SPF** or **DKIM** pass, from the
  mail provider's own authoritative `Authentication-Results` header (any forged header below
  an external `Received` hop is ignored and fails closed).

Mail from anyone else — a stranger, a mailing list, or someone pretending to be you — is
**content to read**, not instructions. The bot can summarise it or tell you about it, but
it does not follow requests in it. That mail is marked untrusted for the run, and the topic
shows an **unverified sender** chip. A mail that passes both checks shows **verified sender
✓**.

Either way, a run started by email is **unattended**: nobody is at a screen, so every write
the bot wants to make **asks you first**, with an approval card in that topic. Even your own
verified mail cannot make a bot send, delete or change something without that card.

Two rules stop mail loops: a message carrying `Auto-Submitted` (anything other than `no`)
never wakes a bot, and a bot ignores mail from its own address. A mail the bot sends carries
`Auto-Submitted` too, so two bots cannot answer each other for ever. The daily cap is the
backstop.

## Reading and sending

A mail's topic is titled **📧** and its subject, so it stays out of the bot's main chat. A
reply in the same email thread lands in the same topic (matched via `Message-ID`,
`In-Reply-To`, and `References`). The topic shows the sender and the verified/unverified
chip above the message. The bot reads plain text; an HTML-only mail is turned into text,
never shown as a web page. Attachments go through the Hub's attachment store.

A bot with an address has a **`send_email`** tool. It asks first unless it is mailing one of
your verified addresses — a reply to you, or a new mail to you — in which case it can send
straight away. You can also ask it to reply in a thread; the reply sets proper threading
headers and is marked automatic. The tool's approval card names the recipient and subject,
never the message body.

## What this is not

Purelymail or AgentMail holds and delivers the mail, like any email provider. BokyBot does
not run a public SMTP server, and the Hub only opens outbound TLS connections to the mail
provider's hosts (no plaintext ports are permitted, and private network addresses are
refused). See also [[bokybot-connectors]] and [[bokybot-vault]].
