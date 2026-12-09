import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const BOARD_MODAL = "web/src/TownBoardModal.vue";
const TROPHY_MODAL = "web/src/TownTrophyModal.vue";
const CHRONICLE_MODAL = "web/src/TownChronicleModal.vue";
const TAVERN_MODAL = "web/src/TownTavernModal.vue";

function extractScopedCss(path: string, source: string): string {
  const match = source.match(/<style\b[^>]*>([\s\S]*?)<\/style>/);
  assert.ok(match, `${path} must contain a <style> block`);
  return match[1];
}

function getCssRuleBody(path: string, css: string, selector: string): string {
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const withoutMedia = withoutComments.replace(/@media[^{]+\{([\s\S]*?\}\s*)\}/g, "");
  const bodies: string[] = [];
  const ruleRx = /([^{}]+)\{([^{}]*)\}/g;
  for (const match of withoutMedia.matchAll(ruleRx)) {
    const selectors = match[1]
      .split(",")
      .map((s) => s.trim().replace(/\s+/g, " "));
    if (selectors.includes(selector)) {
      bodies.push(match[2]);
    }
  }
  assert.ok(bodies.length > 0, `Expected CSS rule for selector "${selector}" in ${path}`);
  return bodies.join("\n");
}

function assertDecl(path: string, css: string, selector: string, prop: string, valuePattern: RegExp): void {
  const body = getCssRuleBody(path, css, selector);
  const rx = new RegExp(`(?:^|[;\\s])${prop}\\s*:\\s*([^;]+)`, "im");
  const match = body.match(rx);
  assert.ok(match, `${path} selector "${selector}" must declare "${prop}"`);
  assert.match(
    match[1].trim(),
    valuePattern,
    `${path} selector "${selector}" declaration "${prop}: ${match[1].trim()}" did not match ${valuePattern}`,
  );
}

test("TownBoardModal constrains grid tracks and prevents horizontal overflow on scroll body", () => {
  const src = readFileSync(BOARD_MODAL, "utf8");
  const css = extractScopedCss(BOARD_MODAL, src);

  assertDecl(BOARD_MODAL, css, ".town-modal-backdrop", "grid-template-columns", /minmax\(\s*0\s*,\s*1fr\s*\)/);
  assertDecl(BOARD_MODAL, css, ".board-modal", "min-width", /^0$/);
  assertDecl(BOARD_MODAL, css, ".board-modal", "max-width", /^100%$/);
  assertDecl(BOARD_MODAL, css, ".board-modal", "overflow", /^hidden$/);

  // Core regression guard: implicit `auto` grid track + missing overflow-x:hidden stretched the entire body
  // to the unwrapped width of long completed task titles.
  assertDecl(BOARD_MODAL, css, ".board-body", "min-width", /^0$/);
  assertDecl(BOARD_MODAL, css, ".board-body", "overflow-y", /^auto$/);
  assertDecl(BOARD_MODAL, css, ".board-body", "overflow-x", /^hidden$/);
  assertDecl(BOARD_MODAL, css, ".board-body", "grid-template-columns", /minmax\(\s*0\s*,\s*1fr\s*\)/);

  // Every nested single-column CSS grid inside .board-body must also use minmax(0, 1fr) + min-width: 0.
  for (const gridSel of [".glass-composer", ".quest-section", ".done-list"]) {
    assertDecl(BOARD_MODAL, css, gridSel, "grid-template-columns", /minmax\(\s*0\s*,\s*1fr\s*\)/);
    assertDecl(BOARD_MODAL, css, gridSel, "min-width", /^0$/);
  }
});

test("TownBoardModal completed task rows truncate long titles and keep trophy buttons pinned on-screen", () => {
  const src = readFileSync(BOARD_MODAL, "utf8");
  const css = extractScopedCss(BOARD_MODAL, src);

  assertDecl(BOARD_MODAL, css, ".done-row", "min-width", /^0$/);
  assertDecl(BOARD_MODAL, css, ".done-row", "max-width", /^100%$/);
  assertDecl(BOARD_MODAL, css, ".done-row", "overflow", /^hidden$/);

  assertDecl(BOARD_MODAL, css, ".done-main", "flex", /^1(?:\s+1\s+0%?)?$/);
  assertDecl(BOARD_MODAL, css, ".done-main", "min-width", /^0$/);
  assertDecl(BOARD_MODAL, css, ".done-main", "overflow", /^hidden$/);

  assertDecl(BOARD_MODAL, css, ".done-text", "min-width", /^0$/);
  assertDecl(BOARD_MODAL, css, ".done-text", "overflow", /^hidden$/);
  assertDecl(BOARD_MODAL, css, ".done-text", "text-overflow", /^ellipsis$/);
  assertDecl(BOARD_MODAL, css, ".done-text", "white-space", /^nowrap$/);

  assertDecl(BOARD_MODAL, css, ".trophy-claim-btn", "flex", /^none$/);
  assertDecl(BOARD_MODAL, css, ".trophy-claim-btn", "white-space", /^nowrap$/);

  // Hover tooltip preserves full readability when a long branch/task title is ellipsized.
  assert.match(src, /class="done-main"[\s\S]{0,120}:title=/, ".done-main should expose full title tooltip");
});

test("TownBoardModal active task slips wrap unspaced branch/URL tokens and keep pills/actions un-squished", () => {
  const src = readFileSync(BOARD_MODAL, "utf8");
  const css = extractScopedCss(BOARD_MODAL, src);

  assertDecl(BOARD_MODAL, css, ".real-task-grid", "min-width", /^0$/);
  assertDecl(BOARD_MODAL, css, ".real-task-grid", "grid-template-columns", /minmax\(\s*min\(\s*244px\s*,\s*100%\s*\)\s*,\s*1fr\s*\)/);

  assertDecl(BOARD_MODAL, css, ".task-slip", "min-width", /^0$/);
  assertDecl(BOARD_MODAL, css, ".task-slip", "overflow", /^hidden$/);

  assertDecl(BOARD_MODAL, css, ".slip-top", "min-width", /^0$/);
  assertDecl(BOARD_MODAL, css, ".slip-actor", "min-width", /^0$/);
  assertDecl(BOARD_MODAL, css, ".slip-actor", "overflow", /^hidden$/);
  assertDecl(BOARD_MODAL, css, ".slip-actor strong", "text-overflow", /^ellipsis$/);
  assertDecl(BOARD_MODAL, css, ".slip-status", "flex", /^none$/);
  assertDecl(BOARD_MODAL, css, ".slip-status", "white-space", /^nowrap$/);

  assertDecl(BOARD_MODAL, css, ".slip-title", "min-width", /^0$/);
  assertDecl(BOARD_MODAL, css, ".slip-title", "overflow-wrap", /^anywhere$/);
  assertDecl(BOARD_MODAL, css, ".slip-title", "-webkit-line-clamp", /^2$/);
  assertDecl(BOARD_MODAL, css, ".slip-title", "overflow", /^hidden$/);

  assertDecl(BOARD_MODAL, css, ".slip-foot", "min-width", /^0$/);
  assertDecl(BOARD_MODAL, css, ".slip-action", "flex", /^none$/);
  assertDecl(BOARD_MODAL, css, ".slip-action", "white-space", /^nowrap$/);

  assert.match(src, /class="slip-title"\s+:title=/, ".slip-title should expose full title tooltip");
});

test("TownBoardModal header, reactions strip, composer, and empty state stay within dialog bounds", () => {
  const src = readFileSync(BOARD_MODAL, "utf8");
  const css = extractScopedCss(BOARD_MODAL, src);

  assertDecl(BOARD_MODAL, css, ".board-header", "min-width", /^0$/);
  assertDecl(BOARD_MODAL, css, ".board-title", "min-width", /^0$/);
  assertDecl(BOARD_MODAL, css, ".board-title > div", "min-width", /^0$/);
  assertDecl(BOARD_MODAL, css, ".glass-close-btn", "flex", /^none$/);
  assertDecl(BOARD_MODAL, css, ".board-error", "overflow-wrap", /^anywhere$/);

  assertDecl(BOARD_MODAL, css, ".reactions-strip", "min-width", /^0$/);
  assertDecl(BOARD_MODAL, css, ".reactions-strip", "overflow", /^hidden$/);
  assertDecl(BOARD_MODAL, css, ".reactions-head", "min-width", /^0$/);
  assertDecl(BOARD_MODAL, css, ".reactions-head small", "min-width", /^0$/);
  assertDecl(BOARD_MODAL, css, ".reactions-head small", "text-overflow", /^ellipsis$/);
  assertDecl(BOARD_MODAL, css, ".reaction-chip", "max-width", /^100%$/);
  assertDecl(BOARD_MODAL, css, ".reaction-chip", "min-width", /^0$/);
  assertDecl(BOARD_MODAL, css, ".reaction-chip", "overflow", /^hidden$/);
  assertDecl(BOARD_MODAL, css, ".reaction-chip strong", "min-width", /^0$/);
  assertDecl(BOARD_MODAL, css, ".reaction-chip strong", "max-width", /^100%$/);
  assertDecl(BOARD_MODAL, css, ".reaction-chip strong", "overflow", /^hidden$/);
  assertDecl(BOARD_MODAL, css, ".reaction-chip strong", "text-overflow", /^ellipsis$/);
  assertDecl(BOARD_MODAL, css, ".reaction-chip strong", "white-space", /^nowrap$/);
  assertDecl(BOARD_MODAL, css, ".reaction-quote", "overflow-wrap", /^anywhere$/);

  assertDecl(BOARD_MODAL, css, ".glass-composer textarea", "min-width", /^0$/);
  assertDecl(BOARD_MODAL, css, ".glass-composer textarea", "max-width", /^100%$/);
  assertDecl(BOARD_MODAL, css, ".composer-foot", "min-width", /^0$/);
  assertDecl(BOARD_MODAL, css, ".primary-submit-btn", "flex", /^none$/);
  assertDecl(BOARD_MODAL, css, ".primary-submit-btn", "white-space", /^nowrap$/);
  assertDecl(BOARD_MODAL, css, ".chip-btn", "max-width", /^100%$/);
  assertDecl(BOARD_MODAL, css, ".chip-name", "text-overflow", /^ellipsis$/);

  assertDecl(BOARD_MODAL, css, ".board-empty", "min-width", /^0$/);
  assertDecl(BOARD_MODAL, css, ".board-empty", "overflow-wrap", /^anywhere$/);
});

test("TownTrophyModal prevents horizontal blowout in claim form select and trophy shelf grid", () => {
  const src = readFileSync(TROPHY_MODAL, "utf8");
  const css = extractScopedCss(TROPHY_MODAL, src);

  assertDecl(TROPHY_MODAL, css, ".town-modal-backdrop", "grid-template-columns", /minmax\(\s*0\s*,\s*1fr\s*\)/);
  assertDecl(TROPHY_MODAL, css, ".trophy-modal", "min-width", /^0$/);
  assertDecl(TROPHY_MODAL, css, ".trophy-modal", "max-width", /^100%$/);
  assertDecl(TROPHY_MODAL, css, ".trophy-title-wrap", "min-width", /^0$/);
  assertDecl(TROPHY_MODAL, css, ".trophy-title-wrap > div", "min-width", /^0$/);
  assertDecl(TROPHY_MODAL, css, ".glass-icon-btn", "flex", /^none$/);

  assertDecl(TROPHY_MODAL, css, ".claim-panel", "min-width", /^0$/);
  assertDecl(TROPHY_MODAL, css, ".claim-panel", "overflow-x", /^hidden$/);
  assertDecl(TROPHY_MODAL, css, ".claim-grid", "grid-template-columns", /minmax\(\s*0\s*,\s*1fr\s*\)/);
  assertDecl(TROPHY_MODAL, css, ".claim-grid", "min-width", /^0$/);
  assertDecl(TROPHY_MODAL, css, ".claim-field", "min-width", /^0$/);
  assertDecl(TROPHY_MODAL, css, ".claim-field select", "width", /^100%$/);
  assertDecl(TROPHY_MODAL, css, ".claim-field select", "max-width", /^100%$/);
  assertDecl(TROPHY_MODAL, css, ".claim-field select", "min-width", /^0$/);
  assertDecl(TROPHY_MODAL, css, ".icon-picker-grid", "grid-template-columns", /minmax\(\s*min\(\s*76px\s*,\s*100%\s*\)\s*,\s*1fr\s*\)/);

  assertDecl(TROPHY_MODAL, css, ".shelf-scroll", "min-width", /^0$/);
  assertDecl(TROPHY_MODAL, css, ".shelf-scroll", "overflow-y", /^auto$/);
  assertDecl(TROPHY_MODAL, css, ".shelf-scroll", "overflow-x", /^hidden$/);
  assertDecl(TROPHY_MODAL, css, ".shelf-grid", "grid-template-columns", /minmax\(\s*min\(\s*248px\s*,\s*100%\s*\)\s*,\s*1fr\s*\)/);
  assertDecl(TROPHY_MODAL, css, ".shelf-grid", "min-width", /^0$/);
  assertDecl(TROPHY_MODAL, css, ".trophy-card", "min-width", /^0$/);
  assertDecl(TROPHY_MODAL, css, ".trophy-card", "overflow", /^hidden$/);
  assertDecl(TROPHY_MODAL, css, ".trophy-meta", "min-width", /^0$/);
  assertDecl(TROPHY_MODAL, css, ".source-tag", "max-width", /^100%$/);
  assertDecl(TROPHY_MODAL, css, ".source-tag", "min-width", /^0$/);
  assertDecl(TROPHY_MODAL, css, ".source-tag", "overflow-wrap", /^anywhere$/);
  assertDecl(TROPHY_MODAL, css, ".flavor-tag", "max-width", /^100%$/);
  assertDecl(TROPHY_MODAL, css, ".flavor-tag", "min-width", /^0$/);
  assertDecl(TROPHY_MODAL, css, ".flavor-tag", "overflow-wrap", /^anywhere$/);
  assertDecl(TROPHY_MODAL, css, ".trophy-name", "overflow-wrap", /^anywhere$/);
  assertDecl(TROPHY_MODAL, css, ".trophy-sub", "overflow-wrap", /^anywhere$/);
  assertDecl(TROPHY_MODAL, css, ".actor-chip", "max-width", /^100%$/);
  assertDecl(TROPHY_MODAL, css, ".actor-chip", "min-width", /^0$/);
});

test("TownChronicleModal prevents horizontal blowout in recent Moments feed", () => {
  const src = readFileSync(CHRONICLE_MODAL, "utf8");
  const css = extractScopedCss(CHRONICLE_MODAL, src);

  assertDecl(CHRONICLE_MODAL, css, ".town-modal-backdrop", "grid-template-columns", /minmax\(\s*0\s*,\s*1fr\s*\)/);
  assertDecl(CHRONICLE_MODAL, css, ".moments-modal", "min-width", /^0$/);
  assertDecl(CHRONICLE_MODAL, css, ".moments-modal", "max-width", /^100%$/);
  assertDecl(CHRONICLE_MODAL, css, ".moments-modal", "overflow", /^hidden$/);
  assertDecl(CHRONICLE_MODAL, css, ".moments-cover", "min-width", /^0$/);
  assertDecl(CHRONICLE_MODAL, css, ".glass-close-btn", "flex", /^none$/);
  assertDecl(CHRONICLE_MODAL, css, ".cover-brand", "min-width", /^0$/);
  assertDecl(CHRONICLE_MODAL, css, ".cover-date", "min-width", /^0$/);
  assertDecl(CHRONICLE_MODAL, css, ".cover-date", "max-width", /^100%$/);
  assertDecl(CHRONICLE_MODAL, css, ".cover-title-block h1", "overflow-wrap", /^anywhere$/);
  assertDecl(CHRONICLE_MODAL, css, ".cover-sub", "overflow-wrap", /^anywhere$/);

  assertDecl(CHRONICLE_MODAL, css, ".moments-body", "min-width", /^0$/);
  assertDecl(CHRONICLE_MODAL, css, ".moments-body", "overflow-y", /^auto$/);
  assertDecl(CHRONICLE_MODAL, css, ".moments-body", "overflow-x", /^hidden$/);
  assertDecl(CHRONICLE_MODAL, css, ".moments-error", "overflow-wrap", /^anywhere$/);
  assertDecl(CHRONICLE_MODAL, css, ".moments-empty", "grid-template-columns", /minmax\(\s*0\s*,\s*1fr\s*\)/);
  assertDecl(CHRONICLE_MODAL, css, ".moments-empty", "overflow-wrap", /^anywhere$/);
  assertDecl(CHRONICLE_MODAL, css, ".member-focus-card", "min-width", /^0$/);
  assertDecl(CHRONICLE_MODAL, css, ".member-focus-card", "overflow", /^hidden$/);
  assertDecl(CHRONICLE_MODAL, css, ".moment-row", "min-width", /^0$/);
  assertDecl(CHRONICLE_MODAL, css, ".moment-content", "min-width", /^0$/);
  assertDecl(CHRONICLE_MODAL, css, ".moment-text", "overflow-wrap", /^anywhere$/);
  assertDecl(CHRONICLE_MODAL, css, ".moment-task-card", "min-width", /^0$/);
  assertDecl(CHRONICLE_MODAL, css, ".moment-task-card", "max-width", /^100%$/);
  assertDecl(CHRONICLE_MODAL, css, ".moment-task-card", "overflow", /^hidden$/);
  assertDecl(CHRONICLE_MODAL, css, ".task-card-title", "min-width", /^0$/);
  assertDecl(CHRONICLE_MODAL, css, ".task-card-title", "overflow-wrap", /^anywhere$/);
  assertDecl(CHRONICLE_MODAL, css, ".task-card-summary", "min-width", /^0$/);
  assertDecl(CHRONICLE_MODAL, css, ".task-card-summary", "overflow-wrap", /^anywhere$/);
  assertDecl(CHRONICLE_MODAL, css, ".moment-social", "min-width", /^0$/);
});

test("TownTavernModal prevents horizontal overflow on chat log pane and header", () => {
  const src = readFileSync(TAVERN_MODAL, "utf8");
  const css = extractScopedCss(TAVERN_MODAL, src);

  assertDecl(TAVERN_MODAL, css, ".town-modal-backdrop", "grid-template-columns", /minmax\(\s*0\s*,\s*1fr\s*\)/);
  assertDecl(TAVERN_MODAL, css, ".tavern-modal", "min-width", /^0$/);
  assertDecl(TAVERN_MODAL, css, ".tavern-modal", "max-width", /^100%$/);
  assertDecl(TAVERN_MODAL, css, ".tavern-title", "min-width", /^0$/);
  assertDecl(TAVERN_MODAL, css, ".tavern-title > div", "min-width", /^0$/);
  assertDecl(TAVERN_MODAL, css, ".classic-jump-btn", "flex", /^none$/);
  assertDecl(TAVERN_MODAL, css, ".glass-close-btn", "flex", /^none$/);

  assertDecl(TAVERN_MODAL, css, ".tavern-log-pane", "min-width", /^0$/);
  assertDecl(TAVERN_MODAL, css, ".log-scroll", "min-width", /^0$/);
  assertDecl(TAVERN_MODAL, css, ".log-scroll", "overflow-y", /^auto$/);
  assertDecl(TAVERN_MODAL, css, ".log-scroll", "overflow-x", /^hidden$/);
  assertDecl(TAVERN_MODAL, css, ".log-row", "min-width", /^0$/);
  assertDecl(TAVERN_MODAL, css, ".log-notice", "overflow-wrap", /^anywhere$/);
  assertDecl(TAVERN_MODAL, css, ".log-composer textarea", "min-width", /^0$/);
  assertDecl(TAVERN_MODAL, css, ".start-btn", "flex", /^none$/);
});

test("TownNpcDrawer task list prevents horizontal clipping, clamps titles, and keeps timestamps visible", () => {
  const drawerPath = "web/src/TownNpcDrawer.vue";
  const src = readFileSync(drawerPath, "utf8");
  const css = extractScopedCss(drawerPath, src);

  assertDecl(drawerPath, css, ".scroll-pane", "min-width", /^0$/);
  assertDecl(drawerPath, css, ".scroll-pane", "overflow-x", /^hidden$/);
  assertDecl(drawerPath, css, ".drawer-task-list", "grid-template-columns", /minmax\(\s*0\s*,\s*1fr\s*\)/);
  assertDecl(drawerPath, css, ".drawer-task-list", "min-width", /^0$/);
  assertDecl(drawerPath, css, ".drawer-task-card", "grid-template-columns", /minmax\(\s*0\s*,\s*1fr\s*\)/);
  assertDecl(drawerPath, css, ".drawer-task-card", "min-width", /^0$/);
  assertDecl(drawerPath, css, ".drawer-task-card", "max-width", /^100%$/);
  assertDecl(drawerPath, css, ".drawer-task-card", "overflow", /^hidden$/);
  assertDecl(drawerPath, css, ".dt-top", "min-width", /^0$/);
  assertDecl(drawerPath, css, ".dt-top time", "flex", /^none$/);
  assertDecl(drawerPath, css, ".dt-title-btn", "width", /^100%$/);
  assertDecl(drawerPath, css, ".dt-title-btn", "min-width", /^0$/);
  assertDecl(drawerPath, css, ".dt-title-text", "-webkit-line-clamp", /^2$/);
  assertDecl(drawerPath, css, ".dt-title-text", "overflow-wrap", /^anywhere$/);
  assert.match(src, /groupTasksByChain\(/, "TownNpcDrawer tasks tab must group task chains");
  assert.doesNotMatch(src, /task\.updatedAt/, "TownNpcDrawer must sort/format using finishedAt || createdAt instead of nonexistent updatedAt");
});

test("TownBoardModal ended tasks show status/time, group chains, and sort by finishedAt", () => {
  const src = readFileSync(BOARD_MODAL, "utf8");
  const css = extractScopedCss(BOARD_MODAL, src);

  assertDecl(BOARD_MODAL, css, ".done-status", "flex", /^none$/);
  assertDecl(BOARD_MODAL, css, ".done-status", "white-space", /^nowrap$/);
  assertDecl(BOARD_MODAL, css, ".done-time", "flex", /^none$/);
  assertDecl(BOARD_MODAL, css, ".done-time", "white-space", /^nowrap$/);
  assertDecl(BOARD_MODAL, css, ".done-chain-card", "grid-template-columns", /minmax\(\s*0\s*,\s*1fr\s*\)/);
  assertDecl(BOARD_MODAL, css, ".done-chain-card", "min-width", /^0$/);
  assert.match(src, /groupTasksByChain\(/, "TownBoardModal must group ended task chains");
  assert.doesNotMatch(src, /\.updatedAt/, "TownBoardModal must sort/format using finishedAt || createdAt instead of nonexistent updatedAt");
});
