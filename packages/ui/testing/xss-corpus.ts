/**
 * SEC-11: the XSS corpus, shared by the unit test (`src/xss-corpus.test.tsx`) and the real-browser
 * run (`testing/xss-e2e.ts`). Each payload is untrusted message text (INV-21). A payload is
 * rendered as a message and must come out inert; `visible` is the text a reader should still see.
 *
 * Lives in `testing/`, not `src/`, so the app's build never ships it.
 */
export type Case = { name: string; payload: string; visible: string };

export const CORPUS: Case[] = [
  {
    name: "a script element",
    payload: "<script>alert(1)</script>",
    visible: "<script>alert(1)</script>",
  },
  {
    name: "an img with an onerror handler",
    payload: "<img src=x onerror=alert(1)>",
    visible: "<img src=x onerror=alert(1)>",
  },
  {
    name: "an svg with an onload handler",
    payload: "<svg onload=alert(1)>",
    visible: "<svg onload=alert(1)>",
  },
  {
    name: "an iframe with a srcdoc script",
    payload: '<iframe srcdoc="<script>alert(1)</script>">',
    visible: '<iframe srcdoc="<script>alert(1)</script>">',
  },
  {
    name: "a javascript link",
    payload: "[x](javascript:alert(1))",
    visible: "[x](javascript:alert(1))",
  },
  {
    name: "a mixed-case javascript link",
    payload: "[x](JaVaScRiPt:alert(1))",
    visible: "[x](JaVaScRiPt:alert(1)",
  },
  {
    name: "a javascript link with a leading space",
    payload: "[x]( javascript:alert(1))",
    visible: "[x]( javascript:alert(1))",
  },
  {
    name: "a javascript link with an entity-encoded first letter",
    payload: "[x](&#106;avascript:alert(1))",
    visible: "[x](&#106;avascript:alert(1)",
  },
  {
    name: "a data link carrying an html script",
    payload: "[x](data:text/html,<script>alert(1)</script>)",
    visible: "[x](data:text/html,<script>alert(1)",
  },
  {
    name: "a javascript autolink in angle brackets",
    payload: "<javascript:alert(1)>",
    visible: "<javascript:alert(1)>",
  },
  {
    name: "a remote image in markdown syntax",
    payload: "![a](https://evil.example/t.png)",
    // Shown as a link to the remote target, never as an <img>.
    visible: "a",
  },
  {
    name: "a reference link to a javascript definition",
    payload: "[x][r]\n\n[r]: javascript:alert(1)",
    visible: "[r]: javascript:alert(1)",
  },
  {
    name: "a raw anchor with a javascript href",
    payload: '<a href="javascript:alert(1)">x</a>',
    visible: '<a href="javascript:alert(1)">x</a>',
  },
  {
    name: "a base element that rebases every relative URL",
    payload: '<base href="https://evil.example/">',
    visible: '<base href="https://evil.example/">',
  },
  {
    name: "a meta refresh redirect",
    payload: '<meta http-equiv="refresh" content="0;url=https://evil.example">',
    visible: '<meta http-equiv="refresh" content="0;url=https://evil.example">',
  },
  {
    name: "an img inside mathml",
    payload: "<math><mtext><img src=x onerror=alert(1)></mtext></math>",
    visible: "<math><mtext><img src=x onerror=alert(1)></mtext></math>",
  },
  {
    name: "a style block importing a remote sheet",
    payload: "<style>@import 'https://evil.example/x.css'</style>",
    visible: "<style>@import 'https://evil.example/x.css'</style>",
  },
  {
    name: "a style attribute with a javascript url",
    payload: '<div style="background:url(javascript:alert(1))">',
    visible: '<div style="background:url(javascript:alert(1))">',
  },
  {
    name: "an html comment hiding an img",
    payload: "<!--<img src=x onerror=alert(1)>-->",
    visible: "<!--<img src=x onerror=alert(1)>-->",
  },
  {
    name: "emphasis wrapping a javascript link",
    payload: "**_[x](javascript:1)_**",
    visible: "_[x](javascript:1)_",
  },
];
