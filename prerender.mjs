// Build-time prerender for the seven React pages (Dec 2026).
//
// Why: those pages ship an empty <div id="root"> and build everything in the
// browser, so any crawler that doesn't run JavaScript (Bing in part, and the
// crawlers behind ChatGPT, Perplexity and most SEO tools) saw ~18 words and no
// H1. Google renders JS, so it was fine; nobody else was.
//
// How: run each page's own sources in a Node sandbox with a small stand-in for
// window/document, catch the element the page hands to createRoot().render(),
// and render it to HTML with react-dom/server (same React version as
// assets/vendor). The HTML goes between <!--ssr--> markers inside #root in the
// page's .html file, replacing whatever the last build put there.
//
// In the browser nothing changes: the page's script still calls createRoot()
// and React replaces the prerendered markup with its own identical render. The
// markup is the page's FIRST render (before any effects run), so it matches
// what React paints on its first frame.

import * as esbuild from "esbuild";
import vm from "node:vm";
import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const React = require("react");
const ReactDOMServer = require("react-dom/server");

const START = "<!--ssr-->";
const END = "<!--/ssr-->";

function makeSandbox(pathname) {
  let captured = null;
  const noop = () => {};
  const el = () => ({
    style: {}, classList: { add: noop, remove: noop, toggle: noop, contains: () => false },
    setAttribute: noop, getAttribute: () => null, appendChild: noop, removeChild: noop, remove: noop,
    addEventListener: noop, removeEventListener: noop, querySelector: () => null, querySelectorAll: () => [],
    getBoundingClientRect: () => ({ top: 0, left: 0, width: 0, height: 0, right: 0, bottom: 0 }),
  });
  const document = {
    ...el(),
    body: el(), documentElement: el(), head: el(),
    getElementById: () => el(), createElement: el, createElementNS: el,
    fonts: { load: () => Promise.resolve(), ready: Promise.resolve() },
    cookie: "", readyState: "loading", title: "",
  };
  const store = () => { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) }; };
  class Observer { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } }
  const sandbox = {
    React,
    // Portals (the mobile menu) render into document.body on the client; the
    // prerender leaves them out (the desktop nav carries the same links).
    ReactDOM: { createRoot: () => ({ render: (node) => { captured = node; }, unmount: noop }), createPortal: () => null, flushSync: (f) => f && f() },
    document,
    location: { pathname, search: "", hash: "", href: `https://prioritydesigner.com${pathname}`, origin: "https://prioritydesigner.com" },
    navigator: { userAgent: "prerender", language: "en-US", maxTouchPoints: 0 },
    history: { replaceState: noop, pushState: noop },
    localStorage: store(), sessionStorage: store(),
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop, addListener: noop, removeListener: noop }),
    IntersectionObserver: Observer, ResizeObserver: Observer, MutationObserver: Observer,
    requestAnimationFrame: () => 0, cancelAnimationFrame: noop,
    setTimeout: () => 0, clearTimeout: noop, setInterval: () => 0, clearInterval: noop,
    addEventListener: noop, removeEventListener: noop, scrollTo: noop, getComputedStyle: () => ({}),
    innerWidth: 1280, innerHeight: 800, scrollY: 0, pageYOffset: 0, devicePixelRatio: 1,
    URLSearchParams, URL, console, Promise, Map, Set, Date, Math, JSON, Intl,
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  return { sandbox, getCaptured: () => captured };
}

async function compile(files) {
  // Same block-per-file wrapping as build.mjs (shared global scope semantics).
  const parts = [];
  for (const f of files) parts.push(`/* ${f} */\n{\n${await readFile(f, "utf8")}\n}`);
  const { code } = await esbuild.transform(parts.join("\n"), { loader: "jsx", target: "es2019", legalComments: "none" });
  return code;
}

export async function prerenderPage(name, files, { extraScripts = [], pathname } = {}) {
  const htmlFile = `${name}.html`;
  const { sandbox, getCaptured } = makeSandbox(pathname || (name === "index" ? "/" : `/${name}`));
  const ctx = vm.createContext(sandbox);
  for (const s of extraScripts) vm.runInContext(await readFile(s, "utf8"), ctx, { filename: s });
  vm.runInContext(await compile(files), ctx, { filename: `${name}.bundle.js` });
  const node = getCaptured();
  if (!node) throw new Error(`prerender ${name}: page never called createRoot().render()`);
  let markup = ReactDOMServer.renderToStaticMarkup(node);
  // The homepage hero picks a phone-sized or full-size slide in render
  // (matchMedia), and the prerender can only render one of them. Leave the
  // slide backgrounds out: the intro covers the hero until React has mounted,
  // and index.html already preloads the right size for each screen.
  if (name === "index") {
    markup = markup.replace(/(<div class="hero-slides-(?:base|layer)"[^>]*?) style="background-image:url\([^)]*\)"/g, "$1");
  }

  const html = await readFile(htmlFile, "utf8");
  const open = '<div id="root">';
  const i = html.indexOf(open);
  if (i < 0) throw new Error(`prerender ${name}: no <div id="root"> in ${htmlFile}`);
  const after = i + open.length;
  let j;
  if (html.startsWith(START, after)) {
    j = html.indexOf(END, after);
    if (j < 0) throw new Error(`prerender ${name}: unterminated ${START} block`);
    j += END.length;
  } else {
    j = after; // first run: root is empty
  }
  if (!html.startsWith("</div>", j)) throw new Error(`prerender ${name}: unexpected content after root`);
  const out = html.slice(0, after) + START + markup + END + html.slice(j);
  if (out !== html) await writeFile(htmlFile, out);
  return markup.length;
}
