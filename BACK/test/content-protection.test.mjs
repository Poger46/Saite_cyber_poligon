import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const server = readFileSync(new URL("../src/server.mjs", import.meta.url), "utf8");
const app = readFileSync(new URL("../../FRONT/app.js", import.meta.url), "utf8");
const html = readFileSync(new URL("../../FRONT/index.html", import.meta.url), "utf8");
const css = readFileSync(new URL("../../FRONT/visual-fixes.css", import.meta.url), "utf8");
const robots = readFileSync(new URL("../../FRONT/robots.txt", import.meta.url), "utf8");

test("session tokens are accepted only from the Authorization header", () => {
  assert.match(server, /function bearer\(req\)/);
  assert.doesNotMatch(server, /url\.searchParams\.get\("accessToken"\)/);
});

test("SSE uses a short-lived one-time ticket instead of the access token", () => {
  assert.match(server, /makeEventTicket/);
  assert.match(server, /sharedRequest\('ticket-take'/);
  assert.match(app, /api\("\/events-ticket"/);
  assert.match(app, /\/api\/v1\/events\?ticket=/);
  assert.doesNotMatch(app, /events\?accessToken=/);
});

test("direct Node responses include browser isolation and no-index headers", () => {
  for (const header of ["content-security-policy", "cross-origin-opener-policy", "cross-origin-resource-policy", "x-content-type-options", "x-frame-options", "x-robots-tag"]) assert.match(server, new RegExp(`"${header}"`));
});

test("authenticated UI has a personalized deterrence watermark and copying friction", () => {
  assert.match(html, /id="sessionWatermark"/);
  assert.match(app, /state\.player\.displayName/);
  assert.match(app, /contextmenu/);
  assert.match(css, /\.session-watermark/);
});

test("search engines are instructed not to index or archive the game", () => {
  assert.match(html, /noindex,nofollow,noarchive,nosnippet,noimageindex/);
  assert.match(robots, /Disallow:\s*\//);
});

test("project ownership links to the Poger46 profile", () => {
  assert.match(html, /Проект принадлежит\s*<a[^>]+href="https:\/\/vk\.ru\/poger46"[^>]*>Poger46<\/a>/);
  assert.match(css, /\.project-owner/);
});
