// Build step for the Priority Designer site.
//
// The site is authored as classic (non-module) .jsx files that share globals
// across <script> tags — exactly how @babel/standalone used to run them in the
// browser. To preserve that semantics WITHOUT shipping Babel or doing runtime
// transpilation, we concatenate each page's sources in their original load
// order into one string, transpile + minify that string once, and emit a
// single classic script per page in dist/. (Do NOT switch to esbuild bundling
// via import/export — the sources rely on shared global scope, not modules.)

import * as esbuild from "esbuild";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { buildBlog } from "./build-blog.mjs";
import { buildMaterials } from "./build-materials.mjs";
import { buildProjects } from "./build-projects.mjs";
import { prerenderPage } from "./prerender.mjs";

const OUT = "dist";
const SITE = "https://prioritydesigner.com";

// Per-page source groupings, mirroring the old `type="text/babel"` tags.
// The dev-only tweaks panel (tweaks-panel.jsx + tweaks.jsx) is intentionally
// dropped from the production index bundle.
const PAGES = {
  index:        ["data.jsx", "usmap.jsx", "sections.jsx", "app.jsx"],
  about:        ["data.jsx", "sections.jsx", "about-app.jsx"],
  blog:         ["data.jsx", "sections.jsx", "blog-app.jsx"],
  contact:      ["data.jsx", "sections.jsx", "contact-app.jsx"],
  discontinued: ["data.jsx", "sections.jsx", "discontinued-app.jsx"],
  portfolio:    ["data.jsx", "sections.jsx", "portfolio-app.jsx"],
  materials:    ["data.jsx", "sections.jsx", "materials-app.jsx"],
};

async function buildPage(name, files) {
  // Each source is wrapped in a bare sloppy-mode block `{ … }`. This replicates
  // exactly how @babel/standalone ran each text/babel script in its own
  // global-eval scope:
  //   • `function`/`var` declarations are hoisted out of the block to the
  //     shared script scope (Annex B.3.3) — so components defined in one file
  //     (e.g. EthosEcho in sections.jsx) stay visible to the others, just like
  //     the old implicit global-leak.
  //   • `const`/`let`/`class` stay block-local — so the repeated
  //     `const { useState, useEffect, useRef } = React;` in multiple files no
  //     longer collide.
  // No source declares "use strict", so sloppy-mode semantics apply.
  const parts = [];
  for (const f of files) {
    const src = await readFile(f, "utf8");
    parts.push(`/* ${f} */\n{\n${src}\n}`);
  }
  const combined = parts.join("\n");
  const result = await esbuild.transform(combined, {
    loader: "jsx",
    minify: true,
    target: "es2019",
    // Classic-script output: no IIFE/module wrapper, so top-level
    // const/function declarations stay visible to the rest of the script
    // (matching the prior cross-script global-sharing behaviour).
    format: undefined,
    legalComments: "none",
  });
  await writeFile(`${OUT}/${name}.js`, result.code);
  return result.code.length;
}

async function buildCss() {
  const css = await readFile("styles.css", "utf8");
  const result = await esbuild.transform(css, {
    loader: "css",
    minify: true,
    legalComments: "none",
  });
  await writeFile(`${OUT}/styles.css`, result.code);
  return result.code.length;
}

// --- sitemap <lastmod> (Dec 2026) -------------------------------------------
// Every URL gets a real last-modified date. sitemap-dates.json (tracked) keeps
// a hash of each page's own content (title, description and body, minus the
// sitewide nav, footer and scripts, so a nav or footer edit doesn't re-date
// every page); when the hash changes, the date becomes today. A page seen for
// the first time is seeded from git: its .html if tracked, otherwise the
// source it's built from. Never stamp everything with the build date: AI and
// search crawlers read lastmod as "this changed", and a false one erodes trust.
const DATES_FILE = "sitemap-dates.json";
const today = () => new Date().toISOString().slice(0, 10);
function gitDate(args) {
  try { return execFileSync("git", ["log", "-1", "--format=%cs", ...args], { encoding: "utf8" }).trim() || null; }
  catch { return null; }
}
async function contentHash(file) {
  let html;
  try { html = await readFile(file, "utf8"); } catch { return null; }
  const title = (html.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || "";
  const desc = (html.match(/<meta name="description" content="([^"]*)"/) || [])[1] || "";
  const body = (html.split(/<body[^>]*>/)[1] || html)
    .replace(/<script[\s\S]*?<\/script>/g, "")
    .replace(/<nav[\s\S]*?<\/nav>/g, "")
    .replace(/<footer[\s\S]*?<\/footer>/g, "")
    .replace(/\s+/g, " ");
  return createHash("sha1").update(`${title}\n${desc}\n${body}`).digest("hex").slice(0, 16);
}
async function lastmods(entries) {
  let store = {};
  try { store = JSON.parse(await readFile(DATES_FILE, "utf8")); } catch {}
  const next = {};
  for (const e of entries) {
    const hash = await contentHash(e.file);
    const prev = store[e.loc];
    let date;
    if (prev && prev.hash === hash) date = prev.date;
    else if (prev) date = today();                       // content changed since last build
    else date = [e.floor, ...e.seed.map(gitDate)].filter(Boolean).sort().pop() || today();
    next[e.loc] = { date, hash };
  }
  await writeFile(DATES_FILE, JSON.stringify(next, null, 2) + "\n");
  return next;
}

// Static sitemap covering the hand-authored pages plus every generated blog
// article, so new articles appear in the sitemap automatically on build.
async function buildSitemap(articles, materials = [], pj = { projects: [], areas: [] }) {
  // Clean (extensionless) URLs: Cloudflare serves these directly and
  // 307-redirects the .html forms to them, so the sitemap lists the canonical
  // served URLs.
  const base = [
    { loc: `${SITE}/`, freq: "monthly", pri: "1.0" },
    { loc: `${SITE}/about`, freq: "monthly", pri: "0.8" },
    { loc: `${SITE}/portfolio`, freq: "monthly", pri: "0.9" },
    { loc: `${SITE}/materials`, freq: "monthly", pri: "0.8" },
    { loc: `${SITE}/discontinued`, freq: "monthly", pri: "0.7" },
    { loc: `${SITE}/blog`, freq: "weekly", pri: "0.8" },
    { loc: `${SITE}/contact`, freq: "monthly", pri: "0.9" },
  ];
  const mats = materials.map((slug) => ({
    loc: `${SITE}/materials/${slug}`, freq: "monthly", pri: "0.8",
  }));
  const areas = pj.areas.map((slug) => ({ loc: `${SITE}/areas/${slug}`, freq: "monthly", pri: "0.8" }));
  const projs = pj.projects.map((slug) => ({ loc: `${SITE}/projects/${slug}`, freq: "yearly", pri: "0.6" }));
  const arts = articles.map((a) => ({
    loc: `${SITE}/blog/${a.slug}`, freq: "yearly", pri: "0.7", lastmod: a.date,
  }));
  // Which file each URL is served from, and what to seed its first date from.
  const pageOf = { "/": "index", "/about": "about", "/portfolio": "portfolio", "/materials": "materials", "/discontinued": "discontinued", "/blog": "blog", "/contact": "contact" };
  const entries = [...base, ...mats, ...areas, ...projs, ...arts].map((u) => {
    const path = u.loc.slice(SITE.length);
    if (pageOf[path]) { const f = `${pageOf[path]}.html`; return { loc: u.loc, file: f, seed: [["--", f]] }; }
    const [, kind, slug] = path.split("/");
    const file = `${kind}/${slug}.html`;
    if (kind === "materials") return { loc: u.loc, file, seed: [["--", "build-materials.mjs"]] };
    if (kind === "areas") return { loc: u.loc, file, seed: [["--", `content/areas/${slug}.md`]] };
    if (kind === "projects") return { loc: u.loc, file, seed: [["-S", slug, "--", "data.jsx"], ["--", `content/projects/${slug}.md`]] };
    return { loc: u.loc, file, seed: [["--", `content/blog/${slug}.md`]], floor: u.lastmod }; // blog: never before its publish date
  });
  const dates = await lastmods(entries);
  for (const u of [...base, ...mats, ...areas, ...projs, ...arts]) u.lastmod = dates[u.loc].date;
  const urls = [...base, ...mats, ...areas, ...projs, ...arts].map((u) =>
    `  <url>\n    <loc>${u.loc}</loc>\n${u.lastmod ? `    <lastmod>${u.lastmod}</lastmod>\n` : ""}    <changefreq>${u.freq}</changefreq>\n    <priority>${u.pri}</priority>\n  </url>`).join("\n");
  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`;
  await writeFile("sitemap.xml", xml);
}

async function buildAll() {
  await mkdir(OUT, { recursive: true });
  const tasks = Object.entries(PAGES).map(async ([name, files]) => {
    const bytes = await buildPage(name, files);
    console.log(`  dist/${name}.js  ${(bytes / 1024).toFixed(1)} KB`);
  });
  tasks.push(
    buildCss().then((b) => console.log(`  dist/styles.css  ${(b / 1024).toFixed(1)} KB`)),
  );
  tasks.push(
    Promise.all([buildBlog(), buildMaterials(), buildProjects()]).then(([articles, materials, pj]) => {
      articles.forEach((a) => console.log(`  blog/${a.slug}.html`));
      materials.forEach((m) => console.log(`  materials/${m}.html`));
      console.log(`  projects/*.html  (${pj.projects.length})  areas: ${pj.areas.join(", ")}`);
      generated = { articles, materials, pj };
    }),
  );
  let generated = null;
  await Promise.all(tasks);
  // Prerender the React pages into their .html so crawlers that don't run
  // JavaScript see the real content (see prerender.mjs). Runs last: the home
  // and blog pages read dist/blog-articles.js, which buildBlog writes.
  for (const [name, files] of Object.entries(PAGES)) {
    const extraScripts = name === "index" || name === "blog" ? [`${OUT}/blog-articles.js`] : [];
    const bytes = await prerenderPage(name, files, { extraScripts });
    console.log(`  ${name}.html prerendered  ${(bytes / 1024).toFixed(1)} KB`);
  }
  // Sitemap last, so lastmod hashes see the final (prerendered) pages.
  const { articles, materials, pj } = generated;
  await buildSitemap(articles, materials, pj);
  console.log(`  sitemap.xml  (${articles.length} articles, ${materials.length} material pages, ${pj.projects.length} projects, ${pj.areas.length} areas)`);
}

const watch = process.argv.includes("--watch");

await buildAll();
console.log("build complete.");

if (watch) {
  const { watch: fsWatch } = await import("node:fs");
  console.log("watching for changes…");
  let timer = null;
  const rebuild = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      buildAll().then(() => console.log("rebuilt.")).catch((e) => console.error(e));
    }, 100);
  };
  for (const f of [...new Set(Object.values(PAGES).flat()), "styles.css", "build-materials.mjs", "build-projects.mjs"]) {
    fsWatch(f, rebuild);
  }
  fsWatch("content/blog", rebuild); // rebuild article pages on content edits
  fsWatch("content/projects", rebuild);
  fsWatch("content/areas", rebuild);
}
