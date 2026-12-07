import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { graphLayout } from "../../FRONT/graph-map.mjs";

const app = readFileSync(new URL("../../FRONT/app.js", import.meta.url), "utf8");
const mapCss = readFileSync(new URL("../../FRONT/map.css", import.meta.url), "utf8");
const visualCss = readFileSync(new URL("../../FRONT/visual-fixes.css", import.meta.url), "utf8");
const html = readFileSync(new URL("../../FRONT/index.html", import.meta.url), "utf8");

test("server map supports left-button pointer dragging", () => {
  assert.match(app, /event\.button !== 0/);
  assert.match(app, /scrollLeft = mapDrag\.left/);
  assert.match(app, /pointerdown/);
  assert.match(app, /pointermove/);
});

test("topology initially exposes the first cluster instead of clipping it", () => {
  assert.match(app, /scroll\.scrollLeft\s*=\s*left\s*\?\?\s*0/);
});

test("system corporations are rendered as separate topology clusters", () => {
  const nodes = [
    { id: 'a-gateway', corporation_id: 'corp-a', owner_type: 'SYSTEM', is_gateway: true },
    { id: 'a-inner', corporation_id: 'corp-a', owner_type: 'SYSTEM' },
    { id: 'b-gateway', corporation_id: 'corp-b', owner_type: 'SYSTEM', is_gateway: true },
    { id: 'b-inner', corporation_id: 'corp-b', owner_type: 'SYSTEM' },
  ];
  const { anchors, placed } = graphLayout(nodes);
  assert.equal(anchors.length, 2);
  assert.equal(placed.size, nodes.length);
  for (const corporationId of ['corp-a', 'corp-b']) {
    const anchor = anchors.find(item => item.key === corporationId);
    assert.ok(anchor);
    assert.deepEqual(anchor.group.map(node => node.id).sort(), nodes.filter(node => node.corporation_id === corporationId).map(node => node.id).sort());
    for (const node of anchor.group) assert.equal(placed.get(node.id).anchor, anchor);
  }
  assert.notDeepEqual([anchors[0].x, anchors[0].y], [anchors[1].x, anchors[1].y]);
  assert.match(app, /graphMarkup/);
});

test("topology section occupies the viewport", () => {
  assert.match(mapCss, /width:\s*100vw/);
  assert.match(mapCss, /min-height:\s*100svh/);
  assert.match(mapCss, /height:\s*calc\(100svh - 190px\)/);
});

test("every attack focuses the created incident", () => {
  assert.match(app, /focusIncident\(started\.id\)/);
  assert.match(app, /scrollIntoView/);
  assert.match(app, /block:\s*"start"/);
});

test("mobile layout prevents global horizontal overflow", () => {
  assert.match(visualCss, /overflow-x:\s*clip/);
  assert.match(visualCss, /\.game-grid\s*\{[\s\S]*grid-template-columns:\s*minmax\(0,\s*1fr\)/);
});

test("authentication controls have persistent labels", () => {
  assert.match(html, /<label class="field"><span>Логин<\/span>/);
  assert.match(html, /<label class="field"><span>Код восстановления<\/span>/);
});

test("player client has no leaderboard tab, view or polling", () => {
  assert.doesNotMatch(html, /data-(?:tab|view)="rating"/);
  assert.doesNotMatch(app, /api\("\/leaderboard"\)|#leaderboard/);
});

test("tab navigation keeps mobile headings below the sticky tab bar", () => {
  assert.match(app, /switchTab\(tab\.dataset\.tab,\s*true,\s*event\.detail===0\)/);
  assert.match(app, /keyboard \|\| matchMedia\('\(prefers-reduced-motion: reduce\)'\)\.matches \? "instant" : "smooth"/);
  assert.match(app, /focusView[\s\S]*scrollIntoView/);
  assert.match(visualCss, /\.tab-view\s*\{[\s\S]*scroll-margin-top:\s*70px/);
});

test("incident technical states are localized", () => {
  assert.match(app, /DEFENDER_ALERTED:\s*"Защитник уведомлён"/);
  assert.match(app, /FIREWALL_RULES:\s*"Настройка межсетевого экрана"/);
});

test("instructions are available as a dedicated authenticated tab", () => {
  assert.match(html, /data-tab="instructions">Инструкции/);
  assert.match(html, /data-view="instructions"/);
  assert.match(app, /"game", "terminal", "corporation", "profile", "lab", "instructions"/);
});

test("instructions cover every implemented minigame and mission type", () => {
  const modes = ["PACKET_ROUTE", "MEMORY_PATCH", "TRAFFIC_INTERCEPT", "FIREWALL_RULES", "EXPLOIT_CHAIN", "MEMORY_RECOVERY", "LOG_ANALYSIS", "CRYPTO_VAULT", "CONTROL_NODES", "DDOS_DEFENSE", "SOCIAL_ENGINEERING", "MALWARE_PROCESS", "TRACE_HUNT", "DATA_EXFILTRATION", "POWER_GRID", "CORPORATE_OPERATION"];
  for (const mode of modes) assert.match(html, new RegExp(mode));
  for (const type of ["Информационный сервер", "Электронный кошелёк", "Засекреченные сведения", "Компоненты", "Исследовательский сервер", "Инфраструктура", "Архив", "Сервер-приманка"]) assert.match(html, new RegExp(type));
});

test("instructions remain usable on mobile screens", () => {
  assert.match(visualCss, /\.instruction-list[\s\S]*grid-template-columns:\s*1fr/);
  assert.match(visualCss, /\.app-tabs[\s\S]*overflow-x:\s*auto/);
});
