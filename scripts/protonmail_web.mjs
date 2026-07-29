#!/usr/bin/env node

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const HOME = os.homedir();
const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const STATE_ROOT =
  process.env.PROTONMAIL_WEB_STATE_DIR ||
  path.join(HOME, ".local", "share", "codex-protonmail-web");
const PROFILE_DIR = path.join(STATE_ROOT, "profile");
const LEDGER_PATH = path.join(STATE_ROOT, "send-ledger.jsonl");
const SESSION_PATH = path.join(STATE_ROOT, "session.json");
const DEFAULT_MAIL_URL = "https://mail.proton.me/";
const SETUP_TIMEOUT_MS = 15 * 60 * 1000;
const ACTION_TIMEOUT_MS = 45 * 1000;
const STEP_TIMEOUT_MS = 60 * 1000;
const BASELINE_TIMEOUT_MS = 90 * 1000;
const SEND_BANNER_TIMEOUT_MS = 12 * 1000;
const RECONCILE_TIMEOUT_MS = 2 * 60 * 1000;
const RECONCILE_INTERVAL_MS = 5000;
export const SENT_SOUND_PATH = "/System/Library/Sounds/Glass.aiff";
const execFileAsync = promisify(execFile);

function fail(message, code = 1) {
  const error = new Error(message);
  error.exitCode = code;
  throw error;
}

function progress(message) {
  process.stderr.write(`[protonmail-web] ${message}\n`);
}

export async function playSentSound(run = execFileAsync) {
  try {
    await run("/usr/bin/afplay", [SENT_SOUND_PATH], { timeout: 5000 });
    return true;
  } catch (error) {
    progress(`sent sound skipped: ${error.message}`);
    return false;
  }
}

function randomBetween(minimum, maximum) {
  return Math.floor(Math.random() * (maximum - minimum + 1)) + minimum;
}

async function humanPause(minimum = 500, maximum = 1100) {
  await new Promise((resolve) => setTimeout(resolve, randomBetween(minimum, maximum)));
}

async function humanType(page, value, minimumDelay = 65, maximumDelay = 135) {
  for (const character of value) {
    if (character === "\n") {
      await page.keyboard.press("Enter");
    } else {
      await page.keyboard.type(character);
    }
    await humanPause(minimumDelay, maximumDelay);
  }
}

export function normalizeEditorText(value) {
  return String(value)
    .replace(/\r\n?/g, "\n")
    .replace(/\u00a0/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function assertExactEditorBody(actual, expected) {
  if (normalizeEditorText(actual) !== normalizeEditorText(expected)) {
    fail("Composer contains unexpected text or an automatic footer.");
  }
}

export function sentRowMatches(rowSubject, rowText, subject, recipients) {
  const normalizedRowText = String(rowText).toLowerCase();
  return (
    String(rowSubject).trim() === String(subject).trim() &&
    recipients.every((recipient) => normalizedRowText.includes(recipient.toLowerCase()))
  );
}

export function failureOutcome(sendClicked) {
  return sendClicked ? "unknown" : "failed";
}

async function runStep(name, action, timeoutMs = STEP_TIMEOUT_MS) {
  progress(`${name}: started`);
  let timer;
  try {
    const result = await Promise.race([
      action(),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${name} exceeded ${timeoutMs / 1000}s`)),
          timeoutMs
        );
      }),
    ]);
    progress(`${name}: completed`);
    return result;
  } finally {
    clearTimeout(timer);
  }
}

export function isProtonUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (
    url.protocol === "https:" &&
    (url.hostname === "proton.me" || url.hostname.endsWith(".proton.me"))
  );
}

export function parseArgs(argv) {
  const [command, ...rest] = argv;
  if (!["setup", "status", "send"].includes(command)) {
    fail("Usage: protonmail_web.mjs <setup|status|send> [options]", 2);
  }
  const options = { to: [] };
  for (let index = 0; index < rest.length; index += 1) {
    const option = rest[index];
    if (!["--to", "--subject", "--body"].includes(option)) {
      fail(`Unknown option: ${option}`, 2);
    }
    const value = rest[index + 1];
    if (value === undefined) fail(`Missing value for ${option}`, 2);
    index += 1;
    if (option === "--to") options.to.push(value.trim());
    if (option === "--subject") options.subject = value;
    if (option === "--body") options.body = value;
  }
  if (command === "send") {
    const uniqueRecipients = new Map();
    for (const recipient of options.to.filter(Boolean)) {
      const identity = recipient.toLowerCase();
      if (!uniqueRecipients.has(identity)) uniqueRecipients.set(identity, recipient);
    }
    options.to = [...uniqueRecipients.values()];
    if (!options.to.length) fail("send requires at least one --to", 2);
    if (!options.subject?.trim()) fail("send requires --subject", 2);
    if (!options.body?.trim()) fail("send requires --body", 2);
  }
  return { command, options };
}

function ensurePrivateState() {
  fs.mkdirSync(PROFILE_DIR, { recursive: true, mode: 0o700 });
  fs.chmodSync(STATE_ROOT, 0o700);
  fs.chmodSync(PROFILE_DIR, 0o700);
}

function loadPuppeteer() {
  try {
    const requireFromPackage = createRequire(path.join(PACKAGE_ROOT, "package.json"));
    return requireFromPackage("puppeteer");
  } catch {
    fail("Puppeteer is missing. Run `npm ci` inside the protonmail-web skill directory.");
  }
}

async function configureRuntimeBoundary(page, setupMode) {
  await page.setRequestInterception(true);
  page.on("request", (request) => {
    const value = request.url();
    if (
      isProtonUrl(value) ||
      value === "about:blank" ||
      (setupMode &&
        (() => {
          try {
            const host = new URL(value).hostname;
            return (
              host === "hcaptcha.com" ||
              host.endsWith(".hcaptcha.com") ||
              host === "challenges.cloudflare.com"
            );
          } catch {
            return false;
          }
        })())
    ) {
      request.continue();
    } else {
      request.abort("blockedbyclient");
    }
  });
}

async function launchBrowser({ headless, setupMode = false }) {
  ensurePrivateState();
  const puppeteer = loadPuppeteer();
  const browser = await puppeteer.launch({
    headless,
    slowMo: 35,
    userDataDir: PROFILE_DIR,
    pipe: true,
    defaultViewport: headless ? { width: 1280, height: 900 } : null,
    args: [
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-sync",
      "--disable-background-networking",
      "--disable-component-update",
    ],
  });
  const pages = await browser.pages();
  const page = pages[0] || (await browser.newPage());
  page.setDefaultTimeout(ACTION_TIMEOUT_MS);
  await configureRuntimeBoundary(page, setupMode);
  return { browser, page };
}

async function isAuthenticated(page) {
  if (!isProtonUrl(page.url())) return false;
  return page.evaluate(() => {
    const text = document.body?.innerText || "";
    return (
      /New message/i.test(text) &&
      (/Inbox/i.test(text) || document.querySelector('[data-testid*="compose"]'))
    );
  });
}

async function waitForAuthentication(browser, initialPage) {
  const started = Date.now();
  while (Date.now() - started < SETUP_TIMEOUT_MS) {
    for (const page of await browser.pages()) {
      if (await isAuthenticated(page).catch(() => false)) return page;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  await initialPage.bringToFront().catch(() => {});
  fail("Timed out waiting for the dedicated Proton login.");
}

async function setup() {
  const { browser, page } = await launchBrowser({ headless: false, setupMode: true });
  try {
    await page.goto(DEFAULT_MAIL_URL, { waitUntil: "domcontentloaded" });
    process.stdout.write(
      "Complete the one-time Proton login in the dedicated browser window. Waiting for Inbox...\n"
    );
    const authenticatedPage = await waitForAuthentication(browser, page);
    const state = {
      authenticated_at: new Date().toISOString(),
      origin: new URL(authenticatedPage.url()).origin,
      profile: PROFILE_DIR,
    };
    fs.writeFileSync(SESSION_PATH, `${JSON.stringify(state, null, 2)}\n`, {
      mode: 0o600,
    });
    fs.chmodSync(SESSION_PATH, 0o600);
    process.stdout.write("Dedicated Proton session initialized.\n");
  } finally {
    await browser.close();
  }
}

async function openAuthenticatedInbox(page) {
  await page.goto(DEFAULT_MAIL_URL, { waitUntil: "domcontentloaded" });
  await page
    .waitForFunction(
      () => {
        const text = document.body?.innerText || "";
        return /New message/i.test(text) && /Inbox/i.test(text);
      },
      { timeout: ACTION_TIMEOUT_MS }
    )
    .catch(() => {});
  if (!(await isAuthenticated(page))) {
    fail("Dedicated Proton session expired. Run setup once to renew it.", 3);
  }
}

async function visibleHandle(page, selectors) {
  for (const selector of selectors) {
    const handles = await page.$$(selector);
    for (const handle of handles) {
      const visible = await handle.evaluate((element) => {
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        return (
          rect.width > 0 &&
          rect.height > 0 &&
          style.visibility !== "hidden" &&
          style.display !== "none"
        );
      });
      if (visible) return handle;
      await handle.dispose();
    }
  }
  return null;
}

async function focusAndClick(element) {
  await element.evaluate((node) => {
    node.focus();
    node.click();
  });
}

async function clickCompose(page) {
  await humanPause(600, 1200);
  const clicked = await page.evaluate(() => {
    const element =
      document.querySelector('[data-testid="sidebar:compose"]') ||
      document.querySelector('button[aria-label*="New message" i]') ||
      [...document.querySelectorAll("button,a")].find((item) =>
        /new message|compose/i.test(item.textContent || "")
      );
    if (!element) return false;
    element.click();
    return true;
  });
  if (!clicked) fail("Could not find Proton's New message control.");
  await page.waitForFunction(
    () =>
      document.querySelector('[data-testid="composer:subject"]') ||
      document.querySelector('input[placeholder*="Subject" i]') ||
      document.querySelector('input[aria-label*="Subject" i]'),
    { timeout: ACTION_TIMEOUT_MS }
  );
  await humanPause(700, 1300);
}

async function typeRecipients(page, recipients) {
  const input = await page.waitForFunction(() => {
    const selectors = [
      '[data-testid="composer:to"] input',
      'input[data-testid="composer:to"]',
      'input[placeholder*="Email address" i]',
      'input[aria-label^="To" i]',
    ];
    return selectors.map((selector) => document.querySelector(selector)).find(Boolean) || null;
  });
  const element = input.asElement();
  if (!element) fail("Could not find Proton's recipient field.");
  for (const recipient of recipients) {
    await focusAndClick(element);
    await humanPause(350, 750);
    await humanType(page, recipient, 80, 145);
    await humanPause(450, 850);
    await page.keyboard.press("Enter");
    await humanPause(500, 900);
  }
}

async function fillSubject(page, subject) {
  const element = await visibleHandle(page, [
    '[data-testid="composer:subject"]',
    'input[placeholder*="Subject" i]',
    'input[aria-label*="Subject" i]',
  ]);
  if (!element) fail("Could not find Proton's subject field.");
  await focusAndClick(element);
  await humanPause(350, 700);
  await humanType(page, subject, 75, 135);
  await humanPause(500, 900);
}

async function locateBodyEditor(page) {
  const iframe = await visibleHandle(page, ['iframe[data-testid="rooster-iframe"]']);
  if (iframe) {
    const frame = await iframe.contentFrame();
    if (!frame) fail("Proton's message editor frame is not ready.");
    const editor = await frame.waitForSelector(
      'body[contenteditable="true"], [contenteditable="true"]',
      { visible: true, timeout: ACTION_TIMEOUT_MS }
    );
    if (!editor) fail("Could not find Proton's message editor inside its frame.");
    return editor;
  }

  const element = await visibleHandle(page, [
    '[data-testid="rooster-editor"]',
    '[contenteditable="true"][role="textbox"]',
    '.composer-contenteditable[contenteditable="true"]',
    '[contenteditable="true"]',
  ]);
  if (!element) fail("Could not find Proton's message body.");
  return element;
}

async function readEditorText(editor) {
  return editor.evaluate((element) => element.innerText || element.textContent || "");
}

async function clearEditor(editor) {
  await editor.evaluate((element) => {
    element.focus();
    const document = element.ownerDocument;
    const selection = document.getSelection();
    const range = document.createRange();
    range.selectNodeContents(element);
    selection.removeAllRanges();
    selection.addRange(range);
    document.execCommand("delete", false);
    if ((element.innerText || element.textContent || "").trim()) {
      element.replaceChildren();
    }
    element.dispatchEvent(
      new InputEvent("input", {
        bubbles: true,
        inputType: "deleteContentBackward",
        data: null,
      })
    );
    element.focus();
  });
}

async function verifyExactBody(page, body) {
  const editor = await locateBodyEditor(page);
  assertExactEditorBody(await readEditorText(editor), body);
}

async function fillBody(page, body) {
  const editor = await locateBodyEditor(page);
  await focusAndClick(editor);
  await humanPause(350, 700);
  await clearEditor(editor);
  await humanPause(350, 700);
  assertExactEditorBody(await readEditorText(editor), "");
  await humanType(page, body, 45, 105);
  await humanPause(450, 900);
  await humanPause(900, 1500);
  assertExactEditorBody(await readEditorText(editor), body);
}

async function clickSend(page) {
  const element = await visibleHandle(page, [
    '[data-testid="composer:send-button"]',
    'button[aria-label^="Send" i]',
  ]);
  if (element) {
    await humanPause(1200, 2200);
    await element.evaluate((node) => node.click());
    return;
  }
  const clicked = await page.evaluate(() => {
    const buttons = [...document.querySelectorAll("button")];
    const button = buttons.find((item) => /^send(?:\s|$)/i.test((item.textContent || "").trim()));
    if (!button) return false;
    button.click();
    return true;
  });
  if (!clicked) fail("Could not find Proton's Send button.");
}

function accountPrefixFromPage(page) {
  return page.url().match(/\/u\/\d+/)?.[0] || "/u/0";
}

async function countMatchingSentRows(page, options) {
  return page.evaluate(({ subject, recipients }) => {
    const normalizedRecipients = recipients.map((recipient) => recipient.toLowerCase());
    return [...document.querySelectorAll('[data-testid^="message-item:"]')].filter((row) => {
      const rowSubject =
        row.querySelector('[data-testid="message-row:subject"]')?.textContent?.trim() || "";
      const rowText = (row.innerText || row.textContent || "").toLowerCase();
      return (
        rowSubject === subject.trim() &&
        normalizedRecipients.every((recipient) => rowText.includes(recipient))
      );
    }).length;
  }, { subject: options.subject, recipients: options.to });
}

async function openSentFolder(page, accountPrefix) {
  await page.goto(`https://mail.proton.me${accountPrefix}/sent`, {
    waitUntil: "domcontentloaded",
    timeout: ACTION_TIMEOUT_MS,
  });
  await page
    .waitForFunction(
      () =>
        document.querySelector('[data-testid="sidebar:compose"]') ||
        /Sent/i.test(document.body?.innerText || ""),
      { timeout: ACTION_TIMEOUT_MS }
    )
    .catch(() => {});
}

async function createSentBaseline(browser, sourcePage, options) {
  const page = await browser.newPage();
  try {
    page.setDefaultTimeout(ACTION_TIMEOUT_MS);
    await configureRuntimeBoundary(page, false);
    const accountPrefix = accountPrefixFromPage(sourcePage);
    await openSentFolder(page, accountPrefix);
    const count = await countMatchingSentRows(page, options);
    return { accountPrefix, count };
  } finally {
    await page.close().catch(() => {});
  }
}

async function reconcileSentFolder(page, baseline, options) {
  const deadline = Date.now() + RECONCILE_TIMEOUT_MS;
  let attempt = 0;
  await openSentFolder(page, baseline.accountPrefix);
  while (Date.now() < deadline) {
    attempt += 1;
    if (attempt > 1) {
      const remaining = Math.max(1000, deadline - Date.now());
      await page
        .reload({
          waitUntil: "domcontentloaded",
          timeout: Math.min(ACTION_TIMEOUT_MS, remaining),
        })
        .catch((error) => progress(`Sent refresh ${attempt} did not settle: ${error.message}`));
    }
    const count = await countMatchingSentRows(page, options).catch(() => baseline.count);
    if (count > baseline.count) return { attempt, count };
    progress(`Sent reconciliation attempt ${attempt}: no new matching row yet`);
    await new Promise((resolve) =>
      setTimeout(resolve, Math.min(RECONCILE_INTERVAL_MS, Math.max(0, deadline - Date.now())))
    );
  }
  const error = new Error(
    `Sent-folder reconciliation exceeded ${RECONCILE_TIMEOUT_MS / 1000}s after Send`
  );
  error.uncertain = true;
  throw error;
}

function appendLedger(record) {
  fs.mkdirSync(STATE_ROOT, { recursive: true, mode: 0o700 });
  fs.appendFileSync(LEDGER_PATH, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  fs.chmodSync(LEDGER_PATH, 0o600);
}

async function status() {
  const { browser, page } = await launchBrowser({ headless: true });
  try {
    await openAuthenticatedInbox(page);
    process.stdout.write(`${JSON.stringify({ authenticated: true, profile: PROFILE_DIR })}\n`);
  } finally {
    await browser.close();
  }
}

async function send(options) {
  const record = {
    timestamp: new Date().toISOString(),
    recipients: options.to,
    subject: options.subject,
    outcome: "started",
  };
  const headless = process.env.PROTONMAIL_WEB_HEADFUL !== "1";
  const { browser, page } = await launchBrowser({ headless });
  let sendClicked = false;
  try {
    await runStep("open authenticated inbox", () => openAuthenticatedInbox(page));
    const baseline = await runStep(
      "capture sent baseline",
      () => createSentBaseline(browser, page, options),
      BASELINE_TIMEOUT_MS
    );
    await runStep("open composer", () => clickCompose(page));
    await runStep("fill recipients", () => typeRecipients(page, options.to));
    await runStep("fill subject", () => fillSubject(page, options.subject));
    await runStep("fill body", () => fillBody(page, options.body));
    await runStep("verify exact body", () => verifyExactBody(page, options.body));
    await runStep("send message", async () => {
      if (!isProtonUrl(page.url())) fail("Composer left Proton before Send.");
      await clickSend(page);
      sendClicked = true;
      record.banner_seen = await page
        .waitForFunction(() => /message sent/i.test(document.body?.innerText || ""), {
          timeout: SEND_BANNER_TIMEOUT_MS,
        })
        .then(() => true)
        .catch(() => false);
      if (!record.banner_seen) {
        progress("Send banner was not observed; Sent-folder reconciliation is authoritative");
      }
    });
    const reconciliation = await runStep(
      "reconcile sent folder",
      () => reconcileSentFolder(page, baseline, options),
      RECONCILE_TIMEOUT_MS + 10 * 1000
    );
    record.outcome = "sent";
    record.verification = "new-sent-row";
    record.reconciliation_attempts = reconciliation.attempt;
    appendLedger(record);
    await playSentSound();
    process.stdout.write(`${JSON.stringify(record)}\n`);
  } catch (error) {
    record.outcome = failureOutcome(sendClicked);
    record.error = error.message;
    appendLedger(record);
    throw error;
  } finally {
    await browser.close();
  }
}

export async function main(argv = process.argv.slice(2)) {
  const { command, options } = parseArgs(argv);
  if (command === "setup") await setup();
  if (command === "status") await status();
  if (command === "send") await send(options);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = error.exitCode || 1;
  });
}
