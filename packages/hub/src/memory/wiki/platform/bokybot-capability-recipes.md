---
title: "Capability recipes"
summary: "The bokybot.recipe/1 format, three worked examples and the checklist for setting up a new service for a capability"
updated: "2026-11-14"
sources: []
---
# Capability recipes

A **recipe** is a small JSON document in one fixed format, `bokybot.recipe/1`, that says
how to turn a capability request (an image prompt, text to speak, a recording to
transcribe, a search query) into HTTP calls to one service and how to read the answer.
BokyBot has one engine that runs any recipe, so a new service needs data, not code. This
page is the standard: the schema, three worked examples and the checklist. Read it before
drafting a recipe for a service the Hub does not already know.

The built-in recipes live in `packages/hub/src/capabilities/recipes/builtin/` and are
read-only. A recipe you save lives in the owner's own list, has its own id, and is offered
under a vault key exactly like a built-in one.

## Ask Boss to set it up

In a chat with Boss, say what you want in plain words: "Set up my Replicate key for
video", "Use my Nano-GPT key for images", "This transcription service stopped working —
fix it". Boss reads the service's API docs, drafts a recipe from this page, tests it once
with the key, shows you what came back, fixes it until it passes and saves it. You see a
card before it is saved that names the recipe, the capability, the key and every web
address the key will be sent to.

A recipe never contains a key. The Hub reads the key from the Secret Vault and sends it
only to the recipe's `hosts`, and only when every one of those hosts is already tied to
that key. A new address needs your OK on a first-use card.

## The format

```jsonc
{
  "format": "bokybot.recipe/1",
  "name": "NanoGPT images",               // the dropdown's text after the key's name
  "service": "nanogpt",                   // the vault service id, or "custom"
  "slot": "image",                        // stt | tts | image | video | x_search | web_search
  "hosts": ["nano-gpt.com"],              // every host this recipe calls with the key
  "auth": { "kind": "bearer" },           // bearer | header {name} | query {param} | basic | token
  "models": {                             // optional unless a request uses {{model}}
    "default": "flux-dev",
    "list": { "request": { "method": "GET", "path": "/api/v1/image-models" },
              "ids": "$.data[*].id" }      // or "static": ["flux-dev", "…"]
  },
  "request": {
    "method": "POST",                     // GET or POST
    "path": "/api/v1/images/generations",  // path and query only: no scheme, host, .. or fragment
    "encoding": "json",                   // json | multipart | form | binary | none
    "body": { "model": "{{model}}", "prompt": "{{prompt}}", "n": 1 },
    "headers": { "x-api-version": "2024-01-01" }  // optional, at most 8 constants
  },
  "response": {                           // exactly one success kind
    "image_base64": "$.data[0].b64_json",
    "error": "$.error.message"            // optional; read only to choose a fixed sentence
  },
  "async": {                              // optional: a job that finishes later
    "id": "$.id",
    "poll": { "method": "GET", "path": "/api/v1/jobs/{{job.id}}", "encoding": "none" },
    "done": { "path": "$.status", "equals": ["completed", "succeeded"] },
    "failed": { "path": "$.status", "equals": ["failed", "error"] },
    "every_seconds": 5,
    "max_seconds": 600
  },
  "test": { "prompt": "A red apple on a white table" }
}
```

The allowed values:

- **`slot`** is one of `stt`, `tts`, `image`, `video`, `x_search`, `web_search`.
- **`auth`** is `{"kind": "bearer"}`, `{"kind": "header", "name": "x-api-key"}`,
  `{"kind": "query", "param": "api_key"}`, `{"kind": "basic"}` or `{"kind": "token"}`
  (sends `Authorization: Token <key>`, as Deepgram expects).
- **`encoding`** is `json`, `multipart`, `form`, `binary` or `none`. A `GET` takes `none`; a
  multipart or form body is a flat object of values, and `{{audio}}` is one whole part.
  A `binary` body is exactly `"{{audio}}"`: the raw recording, sent with its own
  content type (Deepgram's `/v1/listen`); its options go in the query.
- **Placeholders** are only these, each with an optional literal default such as
  `{{size|1024x1024}}`: `prompt`, `text`, `query`, `model`, `voice`, `size`, `duration`,
  `language` and `vocabulary` (speech-to-text hints from the person's dictation settings),
  `audio` (a multipart file part or a binary body) and `job.id` (async polls only). A
  value goes in as a JSON string or a URL-encoded path segment, never spliced into raw
  text. `language` and `vocabulary` are optional: without a value or a default the field
  (or query pair) is left out, never sent empty, so write each as a whole body field
  (`"language": "{{language}}"`) or a whole query value (`&language={{language|multi}}`).
- **A JSON path** is `$.a.b[0].c` or `$.a[*].id`: keys, indexes and one wildcard. No
  filters and no scripts.
- **`response`** is exactly one of `image_base64`, `image_url`, `audio_binary` (`true`),
  `audio_base64`, `video_url`, `text`, or `results` with `{from, title?, url?, snippet?}`.
  `image_url` and `video_url` are fetched without the key and stored as attachments.
- **`models`** is `{default?, static?}` or `{default?, list: {request, ids}}`. A live list
  needs the key; the offer shows only the fixed ones until a Test reads the list.
- **Limits**: a request body up to 64 KB plus an upload, an answer up to 8 MiB, 20 result
  rows, three HTTP calls per run plus polls, at most eight hosts and eight constant
  headers, and `max_seconds` at most 900. HTTPS only; a redirect is refused.

Never put a key, a token, a cookie or an `authorization` header in a recipe. The `auth`
object says where the key goes; the Hub adds it.

## Three worked examples

### An OpenAI-compatible image recipe

The cheapest path: most image providers copied OpenAI's route, so often only `hosts`,
`path`, `models` and the response path change.

```json
{
  "format": "bokybot.recipe/1",
  "name": "OpenAI images",
  "service": "openai",
  "slot": "image",
  "hosts": ["api.openai.com"],
  "auth": { "kind": "bearer" },
  "models": {
    "default": "gpt-image-1.5",
    "static": ["gpt-image-1.5", "gpt-image-1"]
  },
  "request": {
    "method": "POST",
    "path": "/v1/images/generations",
    "encoding": "json",
    "body": {
      "model": "{{model}}",
      "prompt": "{{prompt}}",
      "n": 1,
      "size": "{{size|1024x1024}}"
    }
  },
  "response": {
    "image_base64": "$.data[0].b64_json",
    "error": "$.error.message"
  },
  "test": { "prompt": "A red apple on a white table" }
}
```

### An async video recipe

Video jobs usually answer with an id first and finish later. `async.id` reads the id,
`poll` asks again every few seconds, and `done`/`failed` compare a status field (as
text).

```json
{
  "format": "bokybot.recipe/1",
  "name": "NanoGPT video",
  "service": "nanogpt",
  "slot": "video",
  "hosts": ["nano-gpt.com"],
  "auth": { "kind": "bearer" },
  "models": {
    "default": "veo3-1-fast-video",
    "static": ["veo3-1-fast-video", "veo3-1-video"]
  },
  "request": {
    "method": "POST",
    "path": "/api/generate-video",
    "encoding": "json",
    "body": {
      "model": "{{model}}",
      "prompt": "{{prompt}}",
      "duration": "{{duration|8}}",
      "aspect_ratio": "16:9"
    }
  },
  "async": {
    "id": "$.runId",
    "poll": {
      "method": "GET",
      "path": "/api/generate-video/status?runId={{job.id}}&model={{model}}",
      "encoding": "none"
    },
    "done": { "path": "$.data.status", "equals": ["COMPLETED"] },
    "failed": { "path": "$.data.status", "equals": ["FAILED", "CANCELED"] },
    "every_seconds": 3,
    "max_seconds": 600
  },
  "response": {
    "video_url": "$.data.output.video.url",
    "error": "$.data.error"
  },
  "test": { "prompt": "A red apple rolling on a white table" }
}
```

### A multipart transcription recipe

Uploading audio is a multipart form: `file` is the whole `{{audio}}` part, and the answer's
transcript is read from a JSON field.

```json
{
  "format": "bokybot.recipe/1",
  "name": "OpenAI transcription",
  "service": "openai",
  "slot": "stt",
  "hosts": ["api.openai.com"],
  "auth": { "kind": "bearer" },
  "models": {
    "default": "gpt-4o-transcribe",
    "static": ["gpt-4o-transcribe", "gpt-transcribe", "whisper-1"]
  },
  "request": {
    "method": "POST",
    "path": "/v1/audio/transcriptions",
    "encoding": "multipart",
    "body": {
      "model": "{{model}}",
      "file": "{{audio}}",
      "language": "{{language}}",
      "prompt": "{{vocabulary}}"
    }
  },
  "response": {
    "text": "$.text",
    "error": "$.error.message"
  }
}
```

## The checklist

1. **Find the API docs.** Use `web_fetch` on the provider's own API documentation. Read
   the endpoint, the auth convention, the request body and one real response example. Do
   not guess a path or a field name.
2. **Prefer an OpenAI-compatible endpoint.** If the provider says "OpenAI-compatible" or
   documents `/v1/images/generations`, `/v1/audio/speech`, `/v1/audio/transcriptions` or
   `/v1/chat/completions`, start from the matching built-in recipe and change only what
   differs.
3. **Use the provider's API host.** `hosts` is the API's own host (`api.openai.com`,
   `api.elevenlabs.io`), never a website, a dashboard, a CDN or a docs page. The key is
   sent to those hosts and nowhere else.
4. **Pick one slot and one response kind.** The recipe makes one thing: an image, a file,
   text, or results. A service that does several things gets several recipes.
5. **Draft it.** Send the whole document to `recipe_draft`. Fix every schema error it
   returns: they name the field, never a value.
6. **Test it with a key.** `recipe_test` with the key's name. Read the diagnosis: each
   call's HTTP status, which configured response fields were found, the fixed error class
   (auth, quota, bad_request, not_found, server, timeout or shape), and the answer's
   shape (keys and types only). A found field says where the value is; a missing one says
   the path is wrong. Never ask for the key or a response value: the diagnosis never
   carries them.
7. **Fix and test again.** A shape error usually means a path, an encoding or a
   placeholder is wrong; an auth error means the auth kind is wrong; a 404 means the path
   is. A generated image, audio or video is attached to the chat so you can look at it.
8. **Save it.** `recipe_save` publishes it only when the last test passed. If the run read
   the provider's docs (it normally did), a person is asked first on a card naming the
   recipe, its capability, the key and every host; on an untainted chat the save applies.
9. **Say what to try.** The recipe now appears under its key in Settings → Capabilities;
   tell the user which slot to pick and press **Test**.
10. **If it stops working later**, a recipe that fails three times in a row with a shape
    or not-found error is marked **broken** and the owner is told. Draft a new version of
    the same recipe (`recipe_draft` with its `id`), test it, and save; the previous
    version stays in the history.

**Never**: put a key, token, cookie or password in a recipe; name a host that is not the
provider's API; use a placeholder that is not in the list; write `..`, a scheme or a host
in a path; or set an `authorization`, `cookie`, `host` or framing header as a constant.
