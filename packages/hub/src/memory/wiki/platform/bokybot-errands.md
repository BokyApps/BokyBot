---
title: "Errands on websites"
summary: "How a bot finds and orders something on a website with you: the desktop box's browser, vault sign-in and cards, and where it stops for your yes"
updated: "2026-11-22"
sources: []
---
# Errands on websites

An **errand** is a job on a website that ends in something real: "find me some Ukrainian
Korivka on Taobao and order it", "book a table for Friday", "pay this bill". A bot runs it in
the browser **inside your desktop box** ([[bokybot-desktop]]), so you and the bot share one
window, one set of logins and one set of cookies, and you can open the desktop and watch or join
in. It is not done by opening an app on a device's screen.

## What the bot does

1. **It gets a box.** If no desktop box is running, the bot starts one. The first start
   downloads the desktop's image, about 3.8 GB; the bot tells you, and checks again rather
   than waiting silently. A device whose own desktop is `none`, like the Hub's own server, can
   still run a box, so "no desktop is signed in" is never the answer.
2. **It searches and picks.** It works the shop in the box's Chromium, then shows you what it
   found — name, price and link — and asks before buying, unless you already said exactly what
   to buy.
3. **It signs in from the vault.** With a saved login ([[bokybot-vault]]) it fills the site's
   login page, and a fresh one-time code if the site asks for one. The password and the code
   go from the vault into the page; the bot never sees them. If no login is saved, it asks you
   to sign in yourself instead of asking for a password in the chat.
4. **It stops for anything only a person can do** — a CAPTCHA, a slider, a code, a password
   only you have. It asks with one short line saying why, and the chat shows an **Open
   desktop** card. You open it, do that step, and press **Done** (or close the tab). The bot
   then reads the page again and carries on.
5. **It gets the delivery address from your wiki.** If it is not there, it asks once and offers
   to save it for next time.
6. **It asks how to pay.** "Use your saved card (•••• last four) or type it yourself?" With the
   saved card, the device fills it into the checkout page and the bot never sees a number. If
   you pick **I'll type it myself**, or the site keeps the card fields in another company's
   frame (Stripe and the like), the bot hands you the page and waits.
7. **It waits for your yes.** It never presses the final **Place order** or **Pay** button
   without your clear yes in the chat. Afterwards it reports the order number and the total.

## What stays yours

- Passwords, one-time codes and card numbers never go into the chat, the bot's trace or the
  bot's memory. The vault checks the live page's address before every fill.
- Only the device's owner can have a bot work the desktop box's browser, and only you can open
  the box. Someone the device is shared with gets the bot's ordinary browser instead.
- A payment with a card saved in the vault asks you first, in every approval mode, and the
  approval card names the shop and the card's last four digits. Approving that card is
  approving that payment. Any other final **Pay** or **Place order** button still waits for your
  yes in the chat.
- Your keystrokes inside the box are never sent to the bot. After you press **Done** it reads
  the page as you left it, so anything the page itself still shows, it can see.

## What to say when someone asks

"I can find something on a shop site and order it for you. I do it in the browser inside your
desktop box, so you can open the desktop and see exactly where I am. I sign in with the login
saved in your vault and fill the card from there, so I never see a password or a card number;
you approve the payment on a card that shows the shop and the card's last four digits. If a
site needs you — a CAPTCHA, a code, a card you'd rather type — I ask, you get an **Open
desktop** card, and I wait until you press Done. I never place the order without your yes."

## Related

- [[bokybot-desktop]]
- [[bokybot-browser]]
- [[bokybot-vault]]
- [[bokybot-approvals-and-sandboxes]]
