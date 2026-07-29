import assert from "node:assert/strict";
import test from "node:test";

import {
  isProtonUrl,
  parseArgs,
  playSentSound,
  SENT_SOUND_PATH,
  assertExactEditorBody,
  failureOutcome,
  normalizeEditorText,
  sentRowMatches,
} from "./protonmail_web.mjs";

test("runtime URL boundary accepts only HTTPS Proton origins", () => {
  assert.equal(isProtonUrl("https://mail.proton.me/u/0/inbox"), true);
  assert.equal(isProtonUrl("https://mail-api.proton.me/"), true);
  assert.equal(isProtonUrl("http://mail.proton.me/"), false);
  assert.equal(isProtonUrl("https://proton.me.example.test/"), false);
  assert.equal(isProtonUrl("https://example.test/"), false);
});

test("send arguments deduplicate recipients without prompting", () => {
  const parsed = parseArgs([
    "send",
    "--to",
    "Person@example.com",
    "--to",
    "person@example.com",
    "--subject",
    "Subject",
    "--body",
    "Body",
  ]);
  assert.equal(parsed.command, "send");
  assert.deepEqual(parsed.options.to, ["Person@example.com"]);
  assert.equal(parsed.options.subject, "Subject");
  assert.equal(parsed.options.body, "Body");
});

test("send requires an exact message", () => {
  assert.throws(() => parseArgs(["send", "--to", "person@example.com"]), /--subject/);
  assert.throws(() => parseArgs(["send", "--subject", "x", "--body", "y"]), /--to/);
});

test("successful sends invoke the built-in macOS sent sound", async () => {
  const calls = [];
  const played = await playSentSound(async (...args) => {
    calls.push(args);
  });
  assert.equal(played, true);
  assert.deepEqual(calls, [
    ["/usr/bin/afplay", [SENT_SOUND_PATH], { timeout: 5000 }],
  ]);
});

test("editor text normalization keeps meaningful content", () => {
  assert.equal(normalizeEditorText("  Hello\r\nworld\u00a0  "), "Hello world");
});

test("automatic footer content blocks the send", () => {
  assert.doesNotThrow(() => assertExactEditorBody("This is a test.", "This is a test."));
  assert.throws(
    () =>
      assertExactEditorBody(
        "This is a test.\n\nSent with Proton Mail",
        "This is a test."
      ),
    /automatic footer/
  );
});

test("Sent reconciliation requires exact subject and every recipient", () => {
  assert.equal(
    sentRowMatches(
      "Quick email test",
      "person@example.com Quick email test",
      "Quick email test",
      ["person@example.com"]
    ),
    true
  );
  assert.equal(
    sentRowMatches(
      "Older subject",
      "person@example.com Older subject",
      "Quick email test",
      ["person@example.com"]
    ),
    false
  );
});

test("post-click failures are unknown rather than failed", () => {
  assert.equal(failureOutcome(false), "failed");
  assert.equal(failureOutcome(true), "unknown");
});
