/**
 * MusicBlocks
 *
 * @copyright 2026 Music Blocks Contributors
 *
 * @license
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
 * GNU Affero General Public License for more details.
 *
 * You should have received a copy of the GNU Affero General Public License
 * along with this program. If not, see <https://www.gnu.org/licenses/>.
 */

const fs = require("fs");
const path = require("path");
const zlib = require("zlib");

const COMPARISON_MARKER = "<!-- pr-ci-comparison:v1 -->";
const TRUSTED_BOT_AUTHOR = "github-actions[bot]";
const MANIFEST_ARTIFACT_NAME = "jest-failure-manifest";
const MANIFEST_FILE_NAME = "jest-failure-manifest.json";
const FAILED_CONCLUSIONS = new Set(["failure", "timed_out", "action_required"]);
const VALID_BASELINE_CONCLUSIONS = new Set(["success", "failure"]);
const MAX_DISPLAY_ITEMS = 15;
const MAX_COMMENT_LENGTH = 60000;
const MAX_MANIFEST_BYTES = 5 * 1024 * 1024;
const KNOWN_ROOT_DIRS = ["js/", "planet/", ".github/", "scripts/", "test/", "cypress/"];

/**
 * Escapes `<` and normalizes whitespace/backticks in untrusted strings so PR-controlled
 * test or job names cannot forge HTML markers or break Markdown formatting.
 *
 * @param {string} value - Raw untrusted string.
 * @returns {string} Sanitized single-line Markdown text.
 */
function sanitizeText(value) {
    if (typeof value !== "string") {
        return "";
    }
    return value
        .replace(/[\r\n]+/g, " ")
        .replace(/</g, "&lt;")
        .replace(/`/g, "'")
        .trim();
}

/**
 * Normalizes a Jest suite file path to a repository-relative POSIX path.
 *
 * @param {string} filePath - Raw `testResults[i].name` path from Jest.
 * @param {string} [workspaceRoot] - Workspace root directory path.
 * @returns {string} Normalized repository-relative path.
 */
function normalizeTestFilePath(filePath, workspaceRoot) {
    if (typeof filePath !== "string" || filePath.trim().length === 0) {
        return "unknown-test-file";
    }

    const posixFile = filePath.replace(/\\/g, "/").trim();
    if (typeof workspaceRoot === "string" && workspaceRoot.trim().length > 0) {
        const posixRoot = workspaceRoot.replace(/\\/g, "/").replace(/\/+$/, "");
        const rel = path.posix.relative(posixRoot, posixFile);
        if (rel && !rel.startsWith("..") && !path.posix.isAbsolute(rel)) {
            return rel;
        }
    }

    for (const rootDir of KNOWN_ROOT_DIRS) {
        const idx = posixFile.indexOf(`/${rootDir}`);
        if (idx !== -1) {
            return posixFile.slice(idx + 1);
        }
        if (posixFile.startsWith(rootDir)) {
            return posixFile;
        }
    }

    return posixFile.replace(/^\.\//, "");
}

/**
 * Compacts raw Jest `--json` output into a small failure manifest with normalized paths.
 * Strips stack traces (`failureMessages`) and passing assertions.
 *
 * @param {Object} jestResults - Parsed JSON output from `jest --json`.
 * @param {Object} [options] - Normalization metadata.
 * @param {string} [options.workspaceRoot] - Runner workspace path.
 * @param {string} [options.sha] - Commit SHA that produced these results.
 * @returns {Object} Compact manifest object.
 */
function buildJestFailureManifest(jestResults, { workspaceRoot, sha } = {}) {
    const rawSuites = Array.isArray(jestResults && jestResults.testResults)
        ? jestResults.testResults
        : [];
    const seen = new Map();

    for (const suite of rawSuites) {
        if (!suite || typeof suite !== "object") {
            continue;
        }
        const file = normalizeTestFilePath(suite.name, workspaceRoot);
        const assertions = Array.isArray(suite.assertionResults) ? suite.assertionResults : [];
        let suiteFailedCount = 0;

        for (const assertion of assertions) {
            if (!assertion || assertion.status !== "failed") {
                continue;
            }
            suiteFailedCount += 1;
            const ancestors = Array.isArray(assertion.ancestorTitles)
                ? assertion.ancestorTitles.filter(Boolean)
                : [];
            const titleParts = [...ancestors, assertion.title].filter(Boolean);
            const title =
                titleParts.length > 0
                    ? titleParts.join(" > ")
                    : assertion.fullName || "(unnamed test)";
            const id = `${file} :: ${title}`;
            if (!seen.has(id)) {
                seen.set(id, { id, file, title, kind: "assertion" });
            }
        }

        if (suite.status === "failed" && suiteFailedCount === 0) {
            const title = "[suite error]";
            const id = `${file} :: ${title}`;
            if (!seen.has(id)) {
                seen.set(id, { id, file, title, kind: "suite_error" });
            }
        }
    }

    const failures = Array.from(seen.values()).sort((a, b) => a.id.localeCompare(b.id));

    return {
        schemaVersion: 1,
        sha: typeof sha === "string" && sha.length > 0 ? sha : null,
        numTotalTests: Number.isFinite(jestResults && jestResults.numTotalTests)
            ? jestResults.numTotalTests
            : 0,
        numPassedTests: Number.isFinite(jestResults && jestResults.numPassedTests)
            ? jestResults.numPassedTests
            : 0,
        numFailedTests: Number.isFinite(jestResults && jestResults.numFailedTests)
            ? jestResults.numFailedTests
            : failures.length,
        failures
    };
}

/**
 * Extracts a single named file from a ZIP archive buffer using the Central Directory.
 * Uses pure Node built-ins (`Buffer` + `node:zlib`) and handles streaming ZIPs where
 * local file headers omit compressed size (data descriptor bit 3).
 *
 * @param {Buffer|ArrayBuffer|Uint8Array} data - Raw ZIP archive bytes.
 * @param {string} targetFileName - Exact or basename-matching entry name to extract.
 * @returns {Buffer} Uncompressed file contents.
 */
function extractFileFromZipBuffer(data, targetFileName) {
    const buf = Buffer.isBuffer(data)
        ? data
        : data instanceof ArrayBuffer
          ? Buffer.from(data)
          : Buffer.from(data.buffer, data.byteOffset, data.byteLength);

    // Find End of Central Directory (EOCD) signature 0x06054b50 from the end of the buffer.
    const minEocdOffset = Math.max(0, buf.length - 65557);
    let eocdOffset = -1;
    for (let i = buf.length - 22; i >= minEocdOffset; i--) {
        if (buf.readUInt32LE(i) === 0x06054b50) {
            eocdOffset = i;
            break;
        }
    }
    if (eocdOffset === -1) {
        throw new Error("Invalid ZIP archive: End of Central Directory not found.");
    }

    const totalEntries = buf.readUInt16LE(eocdOffset + 10);
    const cdOffset = buf.readUInt32LE(eocdOffset + 16);
    let cursor = cdOffset;

    for (let i = 0; i < totalEntries; i++) {
        if (cursor + 46 > buf.length || buf.readUInt32LE(cursor) !== 0x02014b50) {
            throw new Error("Invalid ZIP archive: corrupt Central Directory header.");
        }

        const compressionMethod = buf.readUInt16LE(cursor + 10);
        const compressedSize = buf.readUInt32LE(cursor + 20);
        const uncompressedSize = buf.readUInt32LE(cursor + 24);
        const nameLen = buf.readUInt16LE(cursor + 28);
        const extraLen = buf.readUInt16LE(cursor + 30);
        const commentLen = buf.readUInt16LE(cursor + 32);
        const localHeaderOffset = buf.readUInt32LE(cursor + 42);

        const entryName = buf.toString("utf8", cursor + 46, cursor + 46 + nameLen);
        cursor += 46 + nameLen + extraLen + commentLen;

        if (entryName !== targetFileName && path.posix.basename(entryName) !== targetFileName) {
            continue;
        }

        if (uncompressedSize > MAX_MANIFEST_BYTES) {
            throw new Error(
                `Manifest entry exceeds max allowed size (${uncompressedSize} > ${MAX_MANIFEST_BYTES}).`
            );
        }

        if (
            localHeaderOffset + 30 > buf.length ||
            buf.readUInt32LE(localHeaderOffset) !== 0x04034b50
        ) {
            throw new Error("Invalid ZIP archive: corrupt Local File Header.");
        }

        const lfhNameLen = buf.readUInt16LE(localHeaderOffset + 26);
        const lfhExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
        const dataStart = localHeaderOffset + 30 + lfhNameLen + lfhExtraLen;
        const dataEnd = dataStart + compressedSize;

        if (dataEnd > buf.length) {
            throw new Error("Invalid ZIP archive: entry data extends past EOF.");
        }

        const compressedSlice = buf.subarray(dataStart, dataEnd);
        let out;
        if (compressionMethod === 0) {
            out = Buffer.from(compressedSlice);
        } else if (compressionMethod === 8) {
            out = zlib.inflateRawSync(compressedSlice, { maxOutputLength: MAX_MANIFEST_BYTES });
        } else {
            throw new Error(`Unsupported ZIP compression method: ${compressionMethod}`);
        }
        return out;
    }

    throw new Error(`File '${targetFileName}' not found in artifact ZIP.`);
}

/**
 * Parses and validates a manifest JSON string.
 *
 * @param {string} rawJson - Manifest JSON text.
 * @returns {Object} Validated manifest object.
 */
function parseManifest(rawJson) {
    const parsed = JSON.parse(rawJson);
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.failures)) {
        throw new Error("Invalid jest-failure-manifest format.");
    }
    const failures = [];
    for (const item of parsed.failures) {
        if (!item || typeof item !== "object" || typeof item.id !== "string") {
            continue;
        }
        failures.push({
            id: item.id,
            file: typeof item.file === "string" ? item.file : "unknown-test-file",
            title: typeof item.title === "string" ? item.title : item.id,
            kind: item.kind === "suite_error" ? "suite_error" : "assertion"
        });
    }
    return {
        schemaVersion: Number(parsed.schemaVersion) || 1,
        sha: typeof parsed.sha === "string" ? parsed.sha : null,
        numTotalTests: Number.isFinite(parsed.numTotalTests) ? parsed.numTotalTests : 0,
        numPassedTests: Number.isFinite(parsed.numPassedTests) ? parsed.numPassedTests : 0,
        numFailedTests: Number.isFinite(parsed.numFailedTests)
            ? parsed.numFailedTests
            : failures.length,
        failures
    };
}

/**
 * Compares baseline `master` and PR failure manifests.
 *
 * @param {Object} masterManifest - Baseline manifest from `master`.
 * @param {Object} prManifest - PR manifest.
 * @returns {{existing: Array<Object>, newFailures: Array<Object>, fixed: Array<Object>}} Diff sets.
 */
function compareManifests(masterManifest, prManifest) {
    const masterMap = new Map((masterManifest.failures || []).map(item => [item.id, item]));
    const prMap = new Map((prManifest.failures || []).map(item => [item.id, item]));

    const existing = [];
    const newFailures = [];
    const fixed = [];

    for (const [id, item] of prMap.entries()) {
        if (masterMap.has(id)) {
            existing.push(item);
        } else {
            newFailures.push(item);
        }
    }

    for (const [id, item] of masterMap.entries()) {
        if (!prMap.has(id)) {
            fixed.push(item);
        }
    }

    const byId = (a, b) => a.id.localeCompare(b.id);
    existing.sort(byId);
    newFailures.sort(byId);
    fixed.sort(byId);

    return { existing, newFailures, fixed };
}

/**
 * Formats a collapsible list section for one failure category.
 *
 * @param {string} summaryLabel - Collapsible section summary label.
 * @param {Array<Object>} items - Failures in this category.
 * @param {Object} [options] - Formatting options.
 * @param {boolean} [options.open] - Whether `<details>` starts expanded.
 * @param {number} [options.maxItems] - Maximum items to render before truncating.
 * @returns {string} Markdown `<details>` block (or empty string if no items).
 */
function formatFailureSection(
    summaryLabel,
    items,
    { open = false, maxItems = MAX_DISPLAY_ITEMS } = {}
) {
    if (!Array.isArray(items) || items.length === 0) {
        return "";
    }
    const openAttr = open ? " open" : "";
    const displayed = items.slice(0, maxItems);
    const lines = displayed.map(item => `- \`${sanitizeText(item.id)}\``);
    if (items.length > maxItems) {
        lines.push(`- _...and ${items.length - maxItems} more_`);
    }
    return [
        `<details${openAttr}>`,
        `<summary>${summaryLabel} (${items.length})</summary>`,
        "",
        ...lines,
        "",
        "</details>"
    ].join("\n");
}

/**
 * Formats failed CI jobs as a Markdown bullet list.
 *
 * @param {Array<Object>} failedJobs - Failed jobs from GitHub Actions API.
 * @returns {Array<string>} Markdown lines.
 */
function formatFailedJobsList(failedJobs) {
    if (!Array.isArray(failedJobs) || failedJobs.length === 0) {
        return ["- _None reported (or run failed before jobs started)._"];
    }
    return failedJobs.map(job => {
        const name = sanitizeText(job.name || "Unnamed job") || "Unnamed job";
        const ref = job.htmlUrl ? `[${name}](${job.htmlUrl})` : `**${name}**`;
        const conclusion = job.conclusion ? ` (${sanitizeText(job.conclusion)})` : "";
        return `- ${ref}${conclusion}`;
    });
}

/**
 * Builds the PR comment body when a CI run fails.
 *
 * @param {Object} params - Comparison payload.
 * @returns {string} Markdown comment body.
 */
function formatFailureComment({ prRun, pr, masterBaseline, diff, prManifest, failedJobs }) {
    const prSha = (prRun && prRun.head_sha ? prRun.head_sha : "").slice(0, 7) || "unknown";
    const runRef =
        prRun && prRun.html_url
            ? `[Run #${prRun.run_number || prRun.id}](${prRun.html_url})`
            : `Run #${(prRun && (prRun.run_number || prRun.id)) || "unknown"}`;

    const lines = [
        COMPARISON_MARKER,
        `<!-- run:${String(prRun && prRun.id)} -->`,
        "### CI Failure Comparison (`master` vs PR)",
        ""
    ];

    if (prManifest && masterBaseline && masterBaseline.manifest && diff) {
        const baselineSha = (masterBaseline.run.head_sha || "").slice(0, 7) || "unknown";
        const baselineRef = masterBaseline.run.html_url
            ? `[${baselineSha}](${masterBaseline.run.html_url})`
            : `\`${baselineSha}\``;
        const baseSha = (pr && pr.base && pr.base.sha ? pr.base.sha : "").slice(0, 7);
        const baselineNote =
            masterBaseline.matchType === "pr-base"
                ? `${baselineRef} (PR base commit)`
                : `${baselineRef} (latest \`master\` run; PR base \`${baseSha || "unknown"}\` had no manifest)`;

        lines.push(
            `**Master vs PR (Jest):** Existing failures: **${diff.existing.length}** | New failures: **${diff.newFailures.length}** | Fixed failures: **${diff.fixed.length}**`,
            "",
            `- **PR run:** ${runRef} at \`${prSha}\``,
            `- **Baseline:** \`master\` @ ${baselineNote}`
        );
    } else if (prManifest) {
        lines.push(
            `**PR Jest failures:** **${prManifest.failures.length}** _(no \`master\` baseline manifest available for comparison)_`,
            "",
            `- **PR run:** ${runRef} at \`${prSha}\``
        );
    } else {
        lines.push(
            `_Jest failure manifest was not produced for ${runRef} (\`${prSha}\`); showing failed CI jobs only._`
        );
    }

    lines.push("", "**Failing CI jobs:**", ...formatFailedJobsList(failedJobs));

    if (prManifest && diff) {
        const sections = [
            formatFailureSection("New failures introduced by this PR", diff.newFailures, {
                open: diff.newFailures.length > 0 && diff.newFailures.length <= MAX_DISPLAY_ITEMS
            }),
            formatFailureSection("Already failing on `master`", diff.existing),
            formatFailureSection("Failures fixed by this PR", diff.fixed)
        ].filter(Boolean);

        if (sections.length > 0) {
            lines.push("", ...sections);
        }
    } else if (prManifest && prManifest.failures.length > 0) {
        const section = formatFailureSection("PR Jest failures", prManifest.failures, {
            open: prManifest.failures.length <= MAX_DISPLAY_ITEMS
        });
        if (section) {
            lines.push("", section);
        }
    }

    let body = lines.join("\n");
    if (body.length > MAX_COMMENT_LENGTH) {
        body = `${body.slice(0, MAX_COMMENT_LENGTH - 40)}\n\n_...output truncated due to length._`;
    }
    return body;
}

/**
 * Builds the PR comment body when a previously failing PR turns green.
 *
 * @param {Object} prRun - Passing `workflow_run` payload.
 * @returns {string} Markdown comment body.
 */
function formatSuccessComment(prRun) {
    const prSha = (prRun && prRun.head_sha ? prRun.head_sha : "").slice(0, 7) || "unknown";
    const runRef =
        prRun && prRun.html_url
            ? `[Run #${prRun.run_number || prRun.id}](${prRun.html_url})`
            : `Run #${(prRun && (prRun.run_number || prRun.id)) || "unknown"}`;

    return [
        COMPARISON_MARKER,
        `<!-- run:${String(prRun && prRun.id)} -->`,
        "### CI Status Update",
        "",
        `CI is now passing on commit \`${prSha}\` (${runRef}). Previous failure comparison is resolved.`
    ].join("\n");
}

/**
 * Resolves the pull request associated with a `workflow_run` event, including fork PRs
 * where `workflow_run.pull_requests` is empty.
 *
 * @param {Object} params - API client and run metadata.
 * @returns {Promise<Object|null>} Pull request object or null.
 */
async function resolvePullRequest({ github, owner, repo, workflowRun }) {
    const linked = Array.isArray(workflowRun && workflowRun.pull_requests)
        ? workflowRun.pull_requests
        : [];
    if (linked.length > 0 && Number.isFinite(linked[0].number)) {
        const res = await github.rest.pulls.get({
            owner,
            repo,
            pull_number: linked[0].number
        });
        return res && res.data ? res.data : null;
    }

    const headSha = workflowRun && workflowRun.head_sha;
    if (!headSha) {
        return null;
    }

    const openPrs = await github.paginate(github.rest.pulls.list, {
        owner,
        repo,
        state: "open",
        per_page: 100
    });
    const matched = openPrs.find(pr => pr && pr.head && pr.head.sha === headSha);
    if (!matched) {
        return null;
    }

    if (matched.base && matched.base.sha && matched.head && matched.head.sha) {
        return matched;
    }
    const fullPr = await github.rest.pulls.get({
        owner,
        repo,
        pull_number: matched.number
    });
    return fullPr && fullPr.data ? fullPr.data : matched;
}

/**
 * Lists failed jobs for a workflow run.
 *
 * @param {Object} params - API client and run metadata.
 * @returns {Promise<Array<Object>>} Failed job descriptors.
 */
async function fetchFailedJobs({ github, owner, repo, runId }) {
    const jobs = await github.paginate(github.rest.actions.listJobsForWorkflowRun, {
        owner,
        repo,
        run_id: runId,
        per_page: 100
    });
    return jobs
        .filter(job => job && FAILED_CONCLUSIONS.has(job.conclusion))
        .map(job => ({
            name: job.name || "Unnamed job",
            conclusion: job.conclusion,
            htmlUrl: job.html_url || ""
        }));
}

/**
 * Downloads and parses `jest-failure-manifest.json` from a workflow run's artifacts.
 *
 * @param {Object} params - API client and run metadata.
 * @returns {Promise<Object|null>} Parsed manifest or null if missing/expired.
 */
async function downloadManifestForRun({ github, owner, repo, runId }) {
    const artifacts = await github.paginate(github.rest.actions.listWorkflowRunArtifacts, {
        owner,
        repo,
        run_id: runId,
        per_page: 100
    });
    const artifact = artifacts.find(
        item => item && item.name === MANIFEST_ARTIFACT_NAME && !item.expired
    );
    if (!artifact) {
        return null;
    }

    const res = await github.rest.actions.downloadArtifact({
        owner,
        repo,
        artifact_id: artifact.id,
        archive_format: "zip"
    });
    const rawBuffer = extractFileFromZipBuffer(res.data, MANIFEST_FILE_NAME);
    return parseManifest(rawBuffer.toString("utf8"));
}

/**
 * Finds the best `master` baseline run with an available manifest.
 * Prefers the exact `pr.base.sha` commit run; falls back to the latest valid `master` run.
 *
 * @param {Object} params - API client and lookup parameters.
 * @returns {Promise<{run: Object, manifest: Object, matchType: string}|null>} Baseline data or null.
 */
async function findBaselineMaster({ github, owner, repo, workflowId, baseSha }) {
    const res = await github.rest.actions.listWorkflowRuns({
        owner,
        repo,
        workflow_id: workflowId,
        branch: "master",
        event: "push",
        status: "completed",
        per_page: 30
    });
    const runs = Array.isArray(res && res.data && res.data.workflow_runs)
        ? res.data.workflow_runs
        : [];
    const expectedRepo = `${owner}/${repo}`;
    const validRuns = runs.filter(
        run =>
            run &&
            VALID_BASELINE_CONCLUSIONS.has(run.conclusion) &&
            (!run.head_repository || run.head_repository.full_name === expectedRepo)
    );

    if (baseSha) {
        const baseMatch = validRuns.find(run => run.head_sha === baseSha);
        if (baseMatch) {
            const manifest = await downloadManifestForRun({
                github,
                owner,
                repo,
                runId: baseMatch.id
            });
            if (manifest) {
                return { run: baseMatch, manifest, matchType: "pr-base" };
            }
        }
    }

    for (const run of validRuns) {
        if (baseSha && run.head_sha === baseSha) {
            continue;
        }
        const manifest = await downloadManifestForRun({
            github,
            owner,
            repo,
            runId: run.id
        });
        if (manifest) {
            return { run, manifest, matchType: "latest-master" };
        }
    }

    return null;
}

/**
 * Finds the bot's existing sticky comparison comment on a PR, ignoring non-bot comments.
 *
 * @param {Object} params - API client and PR number.
 * @returns {Promise<Object|null>} Existing comment or null.
 */
async function findTrustedComparisonComment({ github, owner, repo, prNumber }) {
    const comments = await github.paginate(github.rest.issues.listComments, {
        owner,
        repo,
        issue_number: prNumber,
        per_page: 100
    });
    for (let i = comments.length - 1; i >= 0; i--) {
        const comment = comments[i];
        if (
            comment &&
            comment.user &&
            comment.user.login === TRUSTED_BOT_AUTHOR &&
            typeof comment.body === "string" &&
            comment.body.includes(COMPARISON_MARKER)
        ) {
            return comment;
        }
    }
    return null;
}

/**
 * Creates or updates the sticky comparison comment on a PR.
 *
 * @param {Object} params - API client, PR number, existing comment, and body.
 * @returns {Promise<string>} `"created"` or `"updated"`.
 */
async function upsertComparisonComment({ github, owner, repo, prNumber, existingComment, body }) {
    if (existingComment && Number.isFinite(existingComment.id)) {
        await github.rest.issues.updateComment({
            owner,
            repo,
            comment_id: existingComment.id,
            body
        });
        return "updated";
    }
    await github.rest.issues.createComment({
        owner,
        repo,
        issue_number: prNumber,
        body
    });
    return "created";
}

/**
 * Main handler invoked by `.github/workflows/pr-ci-comparison.yml`.
 *
 * @param {Object} params - `actions/github-script` context objects.
 * @returns {Promise<Object>} Outcome summary for workflow logging and tests.
 */
async function handlePrCiComparison({ github, context, core }) {
    const { owner, repo } = context.repo;
    const workflowRun = context.payload && context.payload.workflow_run;

    if (
        workflowRun &&
        workflowRun.repository &&
        workflowRun.repository.full_name &&
        workflowRun.repository.full_name !== `${owner}/${repo}`
    ) {
        return { action: "ignored-repository" };
    }
    if (!workflowRun || workflowRun.event !== "pull_request") {
        return { action: "ignored-non-pr" };
    }

    const conclusion = workflowRun.conclusion;
    const isSuccess = conclusion === "success";
    const isFailure = FAILED_CONCLUSIONS.has(conclusion);
    if (!isSuccess && !isFailure) {
        return { action: "ignored-conclusion", conclusion };
    }

    const pr = await resolvePullRequest({ github, owner, repo, workflowRun });
    if (!pr) {
        core.info(`No open PR found for head SHA ${workflowRun.head_sha || "unknown"}.`);
        return { action: "no-pr-found" };
    }

    if (pr.head && pr.head.sha !== workflowRun.head_sha) {
        core.info(
            `PR #${pr.number} head moved (${workflowRun.head_sha} -> ${pr.head.sha}); skipping stale run.`
        );
        return { action: "skipped-stale-head", prNumber: pr.number };
    }

    const existingComment = await findTrustedComparisonComment({
        github,
        owner,
        repo,
        prNumber: pr.number
    });

    if (isSuccess) {
        if (!existingComment) {
            return { action: "skipped-green-no-comment", prNumber: pr.number };
        }
        const body = formatSuccessComment(workflowRun);
        const op = await upsertComparisonComment({
            github,
            owner,
            repo,
            prNumber: pr.number,
            existingComment,
            body
        });
        return { action: `${op}-resolved-comment`, prNumber: pr.number };
    }

    const [failedJobs, prManifest] = await Promise.all([
        fetchFailedJobs({ github, owner, repo, runId: workflowRun.id }).catch(err => {
            core.warning(`Failed to fetch job statuses: ${err.message}`);
            return [];
        }),
        downloadManifestForRun({ github, owner, repo, runId: workflowRun.id }).catch(err => {
            core.warning(`Failed to download PR manifest: ${err.message}`);
            return null;
        })
    ]);

    let masterBaseline = null;
    if (prManifest) {
        masterBaseline = await findBaselineMaster({
            github,
            owner,
            repo,
            workflowId: workflowRun.workflow_id,
            baseSha: pr.base && pr.base.sha
        }).catch(err => {
            core.warning(`Failed to fetch master baseline manifest: ${err.message}`);
            return null;
        });
    }

    const diff =
        prManifest && masterBaseline ? compareManifests(masterBaseline.manifest, prManifest) : null;

    const body = formatFailureComment({
        prRun: workflowRun,
        pr,
        masterBaseline,
        diff,
        prManifest,
        failedJobs
    });

    const op = await upsertComparisonComment({
        github,
        owner,
        repo,
        prNumber: pr.number,
        existingComment,
        body
    });

    return {
        action: `${op}-failure-comment`,
        prNumber: pr.number,
        baselineMatchType: masterBaseline ? masterBaseline.matchType : null,
        diffCounts: diff
            ? {
                  existing: diff.existing.length,
                  newFailures: diff.newFailures.length,
                  fixed: diff.fixed.length
              }
            : null
    };
}

if (require.main === module) {
    const args = process.argv.slice(2);
    if (args[0] === "--build-manifest") {
        const inputPath = args[1];
        const outputPath = args[2];
        if (!inputPath || !outputPath) {
            console.error(
                "Usage: node pr-ci-comparison.js --build-manifest <jest-json> <output-json>"
            );
            process.exit(1);
        }
        const raw = JSON.parse(fs.readFileSync(inputPath, "utf8"));
        const manifest = buildJestFailureManifest(raw, {
            workspaceRoot: process.env.GITHUB_WORKSPACE || process.cwd(),
            sha: process.env.GITHUB_SHA || null
        });
        fs.writeFileSync(outputPath, JSON.stringify(manifest));
    }
}

module.exports = {
    COMPARISON_MARKER,
    TRUSTED_BOT_AUTHOR,
    MANIFEST_ARTIFACT_NAME,
    MANIFEST_FILE_NAME,
    MAX_DISPLAY_ITEMS,
    sanitizeText,
    normalizeTestFilePath,
    buildJestFailureManifest,
    extractFileFromZipBuffer,
    parseManifest,
    compareManifests,
    formatFailureComment,
    formatSuccessComment,
    resolvePullRequest,
    findBaselineMaster,
    findTrustedComparisonComment,
    handlePrCiComparison
};
