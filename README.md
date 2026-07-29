# Proton Mail Web Codex Skill

## Purpose and capabilities

This is a simple automatic email tool for **free Proton Mail accounts on
macOS**. This release supports only free Proton Mail accounts and macOS.

After you sign in once through a dedicated Proton browser window, an AI agent
can send emails inside the scope you gave it without asking you to approve
every individual message. It does not require Proton Mail Bridge or a paid
Proton plan.

The skill:

- keeps Proton in a dedicated browser profile;
- types and sends messages through the Proton web interface;
- removes Proton's preloaded composer signature/footer before typing;
- refuses to send if the composer contains anything beyond the requested body;
- supports one or multiple recipients;
- verifies the message in the Sent folder;
- refreshes Sent until a new matching recipient/subject row appears instead
  of depending on Proton's short-lived confirmation banner;
- records a small local send ledger without storing message bodies; and
- plays the built-in macOS Glass sound after a sent message is verified.

The automated session lasts until Proton expires or revokes it. You then run
the setup command once more and sign in again.

## Simple installation instructions

You need a Mac, Codex, Git, and Node.js 20 or newer.

1. Open **Terminal**.
2. Paste these commands one line at a time:

   ```bash
   git clone https://github.com/kilgorekalen/protonmail-web-codex-skill.git ~/.codex/skills/protonmail-web
   cd ~/.codex/skills/protonmail-web
   npm ci
   npm test
   node scripts/protonmail_web.mjs setup
   ```

3. A dedicated Proton window opens. Sign in to your **free Proton Mail
   account** and wait until the Inbox appears.
4. Restart Codex so it discovers the new skill.
5. Tell Codex exactly who to email and what to send. For example:

   ```text
   Use protonmail-web to email person@example.com.
   Subject: Hello
   Body: This is a test.
   ```

6. To check whether the saved Proton session still works:

   ```bash
   node ~/.codex/skills/protonmail-web/scripts/protonmail_web.mjs status
   ```

If Terminal says `node`, `npm`, or `git` is missing, install the current
Node.js LTS package from `nodejs.org` and install Apple's command-line tools
with:

```bash
xcode-select --install
```

## Security warning with the hardened issues that should be implemented before using confidential or sensitive emails in this skill

**Do not use this release for confidential, private, regulated, legally
privileged, financial, medical, security-sensitive, or otherwise sensitive
email.** It is intended for ordinary, low-risk outreach and testing.

Complete and verify all of the following hardening work before using sensitive
messages:

1. Use a current, publisher-signed Chrome build and enforce automatic browser
   and Puppeteer security updates.
2. Remove Chromium's test-only mock Keychain mode, store browser secrets using
   the real macOS Keychain, and recreate the Proton profile afterward.
3. Pass recipients, subjects, and message bodies through protected standard
   input instead of command-line arguments that can appear in process lists.
4. Add an exclusive profile lock and a crash-safe send journal with request
   IDs, idempotency, `unknown` outcomes, and reconciliation before retries.
5. Reject symlinks and unsafe ownership or permissions for the state
   directory, profile, session metadata, and ledger.
6. Enforce the Proton-only network boundary across every tab, popup, frame,
   worker, service worker, cache path, redirect, and newly created browser
   target.
7. Verify Sent messages using recipient, subject, timestamp, newest-message
   position, and Proton's message identity—not subject text alone.
8. Minimize or encrypt ledger metadata, define retention and deletion rules,
   and never place browser profiles, cookies, sessions, ledgers, screenshots,
   or `.env` files in Git.
9. Add recipient and campaign limits, explicit authorization scopes, and an
   emergency stop for unattended sending.
10. Add automated tests for interrupted sends, duplicate prevention,
    concurrent execution, expired sessions, malicious redirects, Unicode,
    selector changes, filesystem attacks, and dependency integrity.

Authentication state is stored locally under:

```text
~/.local/share/codex-protonmail-web/
```

That directory contains the browser session and must remain private and must
never be uploaded to GitHub.
