/**
 * Step 2 of the gallery bot (.github/workflows/gallery-from-issue.yml): opens
 * or updates the pull request for an "Add my city" issue, and tells the
 * submitter how it went in one bot comment on the issue.
 *
 * Runs after every earlier step, pass or fail, and reads how they ended from
 * PREPARE_OUTCOME, TEST_OUTCOME and PUSH_OUTCOME (the workflow's
 * `steps.<id>.outcome`). The comment depends on where things stopped:
 * - problems in the submission (from issue-to-pr.mjs): list them and explain
 *   how to fix them by editing the issue, which re-runs the bot;
 * - the unit tests or the push failed, or the script crashed: say so and
 *   point at the run log for the maintainer;
 * - all passed: open the PR (or update the one already open for this issue)
 *   and link it. If the repository doesn't yet let Actions open pull
 *   requests, say exactly which setting to turn on.
 *
 * The bot keeps a single comment per issue, found again by a hidden HTML
 * marker, and rewrites it on each run so repeated edits don't pile up
 * comments.
 *
 * All GitHub calls go through the `gh` CLI with arguments passed as an array
 * (never through a shell), and text from the issue only reaches GitHub inside
 * a code block or a PR title, so it can't inject markup or mentions.
 *
 * Env: GH_TOKEN, GH_REPO, GITHUB_EVENT_PATH, RUNNER_TEMP, BRANCH, the three
 * outcomes, and the standard GITHUB_SERVER_URL / GITHUB_RUN_ID for the log link.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** Hidden in the rendered comment; lets later runs find and edit it. */
const MARKER = '<!-- gallery-bot -->';
/** The login GITHUB_TOKEN comments under; only its comments are ever edited. */
const BOT_LOGIN = 'github-actions[bot]';
const BASE_BRANCH = 'main';
/** How `gh pr create` fails while "Allow GitHub Actions to create and approve pull requests" is off. */
const PR_NOT_PERMITTED = /not permitted to create or approve pull requests/i;

/**
 * Reads a required environment variable.
 *
 * @param {string} name - Variable name.
 * @returns {string} Its value.
 */
function requireEnv(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

/**
 * Runs `gh` without a shell and returns its output. On failure the error
 * message carries gh's stderr, which is where GitHub's reason ends up.
 *
 * @param {string[]} args - Arguments to gh.
 * @param {string} [input] - Text for gh's stdin (for `--input -`).
 * @returns {string} gh's stdout.
 */
function gh(args, input) {
  try {
    return execFileSync('gh', args, { encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'pipe'] });
  } catch (err) {
    throw new Error(`gh ${args[0]} ${args[1]} failed: ${err.stderr || err.message}`);
  }
}

/**
 * Wraps text in a fenced code block whose fence is longer than any run of
 * backticks inside it, so submitted text can't close the block early and
 * render as markdown (mentions, images, links) in the PR.
 *
 * @param {string} text - Untrusted text.
 * @param {string} lang - Info string for syntax highlighting.
 * @returns {string} The fenced block.
 */
function codeBlock(text, lang) {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return `${fence}${lang}\n${text}\n${fence}`;
}

/**
 * Writes the PR description: who submitted it, the entry exactly as added,
 * what the reviewer still has to judge by hand, and why CI hasn't run.
 *
 * @param {import('../../src/gallery/cities.ts').GalleryCity} entry - The new gallery entry.
 * @param {{ number: number, user: { login: string } }} issue - The triggering issue.
 * @returns {string} Markdown body.
 */
function prBody(entry, issue) {
  return [
    // GitHub logins are letters, digits and hyphens, so this mention is safe to render.
    `Adds a card to Santa's Other Stops, submitted by @${issue.user.login} in #${issue.number}.`,
    '',
    codeBlock(JSON.stringify(entry, null, 2), 'json'),
    '',
    `The thumbnail \`game/public/gallery/${entry.image}\` was made from the issue's screenshot (960×540 centre crop).`,
    '',
    '**Before merging**',
    '- [ ] The play link works.',
    '- [ ] The city is recognisably theirs.',
    "- [ ] It's family-friendly, with no private details.",
    '',
    'Opened by the gallery bot (`.github/workflows/gallery-from-issue.yml`), where the unit tests, gallery check included, already passed.',
    "Pull requests opened by the bot don't start CI on their own; close and reopen this one to run it.",
    '',
    `Closes #${issue.number}`,
  ].join('\n');
}

/**
 * Opens the pull request, or updates the title and body of the one already
 * open for this issue's branch (the force-push has already updated its code).
 *
 * @param {import('../../src/gallery/cities.ts').GalleryCity} entry - The new gallery entry.
 * @param {{ number: number, user: { login: string } }} issue - The triggering issue.
 * @param {string} branch - The pushed branch, gallery/issue-<n>.
 * @returns {string} The PR's URL.
 */
function upsertPullRequest(entry, issue, branch) {
  const title = `gallery: add ${entry.city}`;
  const bodyFile = join(requireEnv('RUNNER_TEMP'), 'gallery-pr-body.md');
  writeFileSync(bodyFile, prBody(entry, issue));

  const [open] = JSON.parse(gh(['pr', 'list', '--head', branch, '--state', 'open', '--json', 'number,url']));
  if (open) {
    gh(['pr', 'edit', String(open.number), '--title', title, '--body-file', bodyFile]);
    return open.url;
  }
  return gh(['pr', 'create', '--base', BASE_BRANCH, '--head', branch, '--title', title, '--body-file', bodyFile]).trim();
}

/**
 * Creates the bot's comment on the issue, or rewrites it if an earlier run
 * already left one.
 *
 * @param {string} repo - owner/name.
 * @param {number} issueNumber - The issue to comment on.
 * @param {string} message - Markdown to show (the marker is added here).
 */
function upsertComment(repo, issueNumber, message) {
  const payload = JSON.stringify({ body: `${MARKER}\n${message}` });
  const ids = gh([
    'api', '--paginate', `repos/${repo}/issues/${issueNumber}/comments`,
    '--jq', `.[] | select(.user.login == "${BOT_LOGIN}" and (.body | contains("${MARKER}"))) | .id`,
  ]).split('\n').filter(Boolean);
  if (ids.length > 0) {
    gh(['api', '--method', 'PATCH', `repos/${repo}/issues/comments/${ids[0]}`, '--input', '-'], payload);
  } else {
    gh(['api', '--method', 'POST', `repos/${repo}/issues/${issueNumber}/comments`, '--input', '-'], payload);
  }
}

/** How to re-run the bot, in words for someone who has never used git. */
const EDIT_STEPS =
  "open the **···** menu at the top of your issue, choose **Edit**, change your answers and save. The bot checks again every time you save, and this comment will update.";

/**
 * Picks the comment for this run and, when everything passed, opens the PR.
 *
 * @returns {number} The process exit code: 1 when the PR could not be opened.
 */
function main() {
  const repo = requireEnv('GH_REPO');
  const branch = requireEnv('BRANCH');
  const { issue } = JSON.parse(readFileSync(requireEnv('GITHUB_EVENT_PATH'), 'utf8'));
  const runUrl = `${requireEnv('GITHUB_SERVER_URL')}/${repo}/actions/runs/${requireEnv('GITHUB_RUN_ID')}`;
  const statePath = join(requireEnv('RUNNER_TEMP'), 'gallery-bot.json');
  const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : null;
  const comment = (message) => upsertComment(repo, issue.number, message);
  const broken = (what) =>
    `Something went wrong on our side while ${what}, so no pull request was opened yet. There's nothing for you to fix; a maintainer will check the [run log](${runUrl}).`;

  if (process.env.PREPARE_OUTCOME !== 'success') {
    if (state?.problems?.length > 0) {
      comment(
        [
          "**Almost there!** Your city can't be added to the gallery yet:",
          '',
          ...state.problems.map((p) => `- ${p}`),
          '',
          `To fix it, ${EDIT_STEPS}`,
        ].join('\n'),
      );
    } else {
      comment(broken('reading your issue'));
    }
    return 0;
  }
  if (process.env.TEST_OUTCOME !== 'success') {
    comment(
      `Your answers looked fine, but the gallery's automatic check failed, so no pull request was opened. A maintainer will look at the [run log](${runUrl}). If the log points at one of your answers, ${EDIT_STEPS}`,
    );
    return 0;
  }
  if (process.env.PUSH_OUTCOME !== 'success') {
    comment(broken('saving your gallery card'));
    return 0;
  }

  let prUrl;
  try {
    prUrl = upsertPullRequest(state.entry, issue, branch);
  } catch (err) {
    console.error(err.message);
    comment(
      PR_NOT_PERMITTED.test(err.message)
        ? [
            "Your gallery card is ready and passed every check, but this repository doesn't allow its bot to open pull requests yet, so none was opened. Your answers are fine; you don't need to change anything.",
            '',
            `**For the maintainer:** turn on *Settings → Actions → General → Workflow permissions → Allow GitHub Actions to create and approve pull requests*, then re-run [this workflow](${runUrl}). The card is already on the \`${branch}\` branch.`,
          ].join('\n')
        : broken('opening the pull request'),
    );
    return 1;
  }

  comment(
    [
      `**Your city is ready for review!** Here's the pull request that adds it to the gallery: ${prUrl}`,
      '',
      "A maintainer will check that the play link works and then merge it. Your card shows up the next time the site deploys, and this issue closes automatically when it's merged.",
      '',
      'Need to change something? Edit this issue and the pull request updates itself.',
    ].join('\n'),
  );
  return 0;
}

process.exitCode = main();
