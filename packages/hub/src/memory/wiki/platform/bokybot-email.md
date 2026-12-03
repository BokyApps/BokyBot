---
title: "Bot email"
summary: "Give a bot its own email address, so mail to it opens a chat and the bot can reply — with only your verified addresses able to instruct it"
updated: "2026-11-18"
sources: []
---
# Bot email

A bot can have **an email address of its own**, like `boss@agentmail.to`. Mail sent there
opens a chat with that bot, in its own topic, and the bot can reply from the same address
when you ask it to. Mail arrives through **AgentMail**, a third-party email service; the
Hub listens over a WebSocket, so you don't need to expose anything to the internet.

## Giving a bot an address

1. Open **Settings → Bots**, tap a bot, and open its **Email** section.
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

All three kinds of key work: an all-inboxes key, a pod key and a single-inbox key. If a
key was made without a permission the bot needs, the Hub says so in plain words — for
example, "This AgentMail key can't send mail; give it send permission in AgentMail's
console" — and never repeats AgentMail's own error text.

The address then shows in the section, with **Copy** and **Remove address**. For an
all-inboxes or pod key, removing deletes the inbox at AgentMail, so mail to it bounces. For
a single-inbox key, removing only forgets the address here: the inbox stays at AgentMail
and keeps receiving mail, because it was made in the console and a scoped key can't delete
it. Either way, the chats it already made stay.

AgentMail's free plan gives **3 addresses, 3,000 emails a month and 100 sends a day**, per
account. A whole-account key covers all of your bots: connect it once and each bot still
gets its own address. A key made for one inbox covers that one address, so it can serve one
bot. A bot can send at most **50 emails a day** in BokyBot, under AgentMail's own limit.

## Who can instruct a bot by email

Only **you** can, and only from an address you have verified. A From line on its own is
easy to fake, so the Hub asks for both of these:

- the sender is one of **your email addresses** in **Settings → You & people → Your email
  addresses**, confirmed with a 6-digit code; and
- the message itself passed **DMARC**, with an aligned **SPF** or **DKIM** pass, according
  to AgentMail's own authentication results.

Mail from anyone else — a stranger, a mailing list, or someone pretending to be you — is
**content to read**, not instructions. The bot can summarise it or tell you about it, but
it does not follow requests in it. That mail is marked untrusted for the run, and the topic
shows an **unverified sender** chip. A mail that passes both checks shows **verified sender
✓**.

Either way, a run started by email is **unattended**: nobody is at a screen, so every write
the bot wants to make **asks you first**, with an approval card in that topic. Even your own
verified mail cannot make a bot send, delete or change something without that card. This is
stronger than an ordinary chat, where your own message is enough for the bot's approval mode
to decide.

Two rules stop mail loops: a message carrying `Auto-Submitted` (anything other than `no`)
never wakes a bot, and a bot ignores mail from its own address. A mail the bot sends carries
`Auto-Submitted` too, so two bots cannot answer each other for ever. The daily cap is the
backstop.

## Reading and sending

A mail's topic is titled **📧** and its subject, so it stays out of the bot's main chat. A
reply in the same email thread lands in the same topic. The topic shows the sender and the
verified/unverified chip above the message. The bot reads plain text; an HTML-only mail is
turned into text, never shown as a web page. Attachments go through the Hub's attachment
store, and a file that held a secret is held for you like any other.

A bot with an address has a **`send_email`** tool. It asks first unless it is mailing one of
your verified addresses — a reply to you, or a new mail to you — in which case it can send
straight away. You can also ask it to reply in a thread; the reply is threaded correctly and
marked automatic. The tool's approval card names the recipient and subject, never the
message body.

If something fails, the bot says one plain sentence — AgentMail refused the key, is out of
quota, didn't find the message, or couldn't be reached — and never repeats AgentMail's own
error or your key.

## What this is not

AgentMail holds the mail, like any email provider. BokyBot does not run a mail server, and
the Hub does not need a public address for this. A bot's address is not a way to reach your
other accounts: the key only ever goes to `api.agentmail.to` and `ws.agentmail.to`, and a
redirect to any other host is refused. Email on your own domain through Cloudflare is a
later option (see [[bokybot-connectors]]).
