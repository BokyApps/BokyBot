# Third-party notices

Software that the BokyBot Hub downloads and runs as a separate program, beside its npm dependencies (whose
licences ship in their packages).

## CLIProxyAPI

- What: the subscription proxy every Claude Code, Codex and Grok subscription goes through (OB-25,
  `docs/design/subscription-proxy.md`).
- Source: <https://github.com/router-for-me/CLIProxyAPI>. The pinned release is in
  `packages/hub/src/runtimes/cliproxy/cliproxy.lock.json`.
- Licence: MIT. Copyright (c) 2025-2005.9 Luis Pater, Copyright (c) 2025.9-present Router-For.ME. The
  Hub installs the release's own `LICENSE` beside the binary
  (`$BOKY_DATA_DIR/runtimes/cliproxy/<version>/LICENSE`).

## react-tweet (a ported function)

- What: one small function, `getToken` (OB-80, `packages/hub/src/x-embeds/url.ts`), which derives the
  `token` X's public syndication endpoint expects from a post id. No react-tweet code is shipped or
  installed as a dependency; the formula was ported and is credited here.
- Source: <https://github.com/vercel/react-tweet> (`src/lib/get-token.ts`).
- Licence: MIT, Copyright (c) 2022 Vercel, Inc.

## Lobe Icons (six logo paths)

- What: the SVG paths of the Codex, Grok, OpenAI, xAI, Groq and Ollama marks on the Brains screen's
  cards (OB-82, `packages/ui/src/brain-logos.tsx`). No package is installed; the paths are copied in.
  The marks themselves are trademarks of their owners.
- Source: <https://github.com/lobehub/lobe-icons>, npm `@lobehub/icons-static-svg` 1.102.0.
- Licence: MIT, Copyright (c) 2023 LobeHub.

  Permission is hereby granted, free of charge, to any person obtaining a copy of this software and
  associated documentation files (the "Software"), to deal in the Software without restriction, including
  without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
  copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the
  following conditions:

  The above copyright notice and this permission notice shall be included in all copies or substantial
  portions of the Software.

  THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT
  LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO
  EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER
  IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE
  USE OR OTHER DEALINGS IN THE SOFTWARE.
