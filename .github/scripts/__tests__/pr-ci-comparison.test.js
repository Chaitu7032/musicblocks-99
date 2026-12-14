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

const zlib = require("zlib");

const {
    COMPARISON_MARKER,
    MANIFEST_ARTIFACT_NAME,
    MANIFEST_FILE_NAME,
    sanitizeText,
    normalizeTestFilePath,
    buildJestFailureManifest,
    extractFileFromZipBuffer,
    compareManifests,
    formatFailureComment,
    handlePrCiComparison
} = require("../pr-ci-comparison");

/**
 * Builds a valid ZIP buffer in memory (supporting deflate and streaming data-descriptor
 * local file headers where LFH sizes are 0, matching `actions/upload-artifact` v4).
 */
function buildTestZip(entries, { compressed = true, omitLfhSizes = false } = {}) {
    const localParts = [];
    const centralParts = [];
    let offset = 0;

    for (const { name, content } of entries) {
        const nameBuf = Buffer.from(name, "utf8");
        const rawBuf = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
        const payloadBuf = compressed ? zlib.deflateRawSync(rawBuf) : rawBuf;
        const method = compressed ? 8 : 0;

        const lfh = Buffer.alloc(30);
        lfh.writeUInt32LE(0x04034b50, 0);
        lfh.writeUInt16LE(20, 4);
        lfh.writeUInt16LE(omitLfhSizes ? 0x08 : 0, 6);
        lfh.writeUInt16LE(method, 8);
        lfh.writeUInt32LE(omitLfhSizes ? 0 : payloadBuf.length, 18);
        lfh.writeUInt32LE(omitLfhSizes ? 0 : rawBuf.length, 22);
        lfh.writeUInt16LE(nameBuf.length, 26);

        localParts.push(lfh, nameBuf, payloadBuf);

        const cd = Buffer.alloc(46);
        cd.writeUInt32LE(0x02014b50, 0);
        cd.writeUInt16LE(20, 4);
        cd.writeUInt16LE(20, 6);
        cd.writeUInt16LE(omitLfhSizes ? 0x08 : 0, 8);
        cd.writeUInt16LE(method, 10);
        cd.writeUInt32LE(payloadBuf.length, 20);
        cd.writeUInt32LE(rawBuf.length, 24);
        cd.writeUInt16LE(nameBuf.length, 28);
        cd.writeUInt32LE(offset, 42);

        centralParts.push(cd, nameBuf);
        offset += lfh.length + nameBuf.length + payloadBuf.length;
    }

    const centralDir = Buffer.concat(centralParts);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(entries.length, 8);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(centralDir.length, 12);
    eocd.writeUInt32LE(offset, 16);

    return Buffer.concat([...localParts, centralDir, eocd]);
}

function manifestZip(manifestObj) {
    return buildTestZip([{ name: MANIFEST_FILE_NAME, content: JSON.stringify(manifestObj) }], {
        compressed: true,
        omitLfhSizes: true
    });
}

function createMockCore() {
    return {
        info: jest.fn(),
        warning: jest.fn(),
        error: jest.fn()
    };
}

function createMockContext(runOverrides = {}) {
    return {
        repo: { owner: "sugarlabs", repo: "musicblocks" },
        payload: {
            workflow_run: {
                id: 1000,
                run_number: 88,
                workflow_id: 55,
                event: "pull_request",
                head_branch: "fix-synth",
                head_repository: { full_name: "contributor/musicblocks" },
                head_sha: "prhead1111111111111111111111111111111111",
                conclusion: "failure",
                html_url: "https://github.com/sugarlabs/musicblocks/actions/runs/1000",
                pull_requests: [],
                ...runOverrides
            }
        }
    };
}

function createMockGithub({
    pr = {
        number: 420,
        base: { sha: "base000000000000000000000000000000000000" },
        head: { sha: "prhead1111111111111111111111111111111111" }
    },
    openPrs = [],
    jobs = [],
    masterRuns = [],
    artifactsByRun = {},
    zipByArtifact = {},
    comments = []
} = {}) {
    return {
        paginate: jest.fn(async (endpoint, params = {}) => {
            const perPage = params.per_page || 100;
            const all = [];
            for (let page = 1; ; page++) {
                const res = await endpoint({ ...params, per_page: perPage, page });
                let items = [];
                if (Array.isArray(res && res.data)) {
                    items = res.data;
                } else if (res && res.data && Array.isArray(res.data.jobs)) {
                    items = res.data.jobs;
                } else if (res && res.data && Array.isArray(res.data.artifacts)) {
                    items = res.data.artifacts;
                }
                all.push(...items);
                if (items.length < perPage) {
                    break;
                }
            }
            return all;
        }),
        rest: {
            pulls: {
                get: jest.fn().mockResolvedValue({ data: pr }),
                list: jest.fn().mockImplementation(async ({ page = 1 }) => ({
                    data: page === 1 ? openPrs : []
                }))
            },
            actions: {
                listJobsForWorkflowRun: jest.fn().mockResolvedValue({ data: { jobs } }),
                listWorkflowRuns: jest.fn().mockResolvedValue({
                    data: { workflow_runs: masterRuns }
                }),
                listWorkflowRunArtifacts: jest.fn().mockImplementation(async ({ run_id }) => ({
                    data: { artifacts: artifactsByRun[run_id] || [] }
                })),
                downloadArtifact: jest.fn().mockImplementation(async ({ artifact_id }) => ({
                    data: zipByArtifact[artifact_id]
                }))
            },
            issues: {
                listComments: jest.fn().mockResolvedValue({ data: comments }),
                createComment: jest.fn().mockResolvedValue({ data: { id: 901 } }),
                updateComment: jest.fn().mockResolvedValue({ data: { id: 901 } })
            }
        }
    };
}

describe("pr-ci-comparison", () => {
    describe("normalizeTestFilePath", () => {
        test("strips Linux and Windows workspace prefixes and falls back to repo roots", () => {
            expect(
                normalizeTestFilePath(
                    "/home/runner/work/musicblocks/musicblocks/js/__tests__/midi.test.js",
                    "/home/runner/work/musicblocks/musicblocks"
                )
            ).toBe("js/__tests__/midi.test.js");

            expect(
                normalizeTestFilePath(
                    "D:\\a\\musicblocks\\musicblocks\\planet\\js\\__tests__\\sync.test.js",
                    "D:\\a\\musicblocks\\musicblocks"
                )
            ).toBe("planet/js/__tests__/sync.test.js");

            expect(
                normalizeTestFilePath(
                    "/Users/someone/dev/fork-name/js/__tests__/blocks.test.js",
                    "/home/runner/work/musicblocks/musicblocks"
                )
            ).toBe("js/__tests__/blocks.test.js");
        });
    });

    describe("buildJestFailureManifest", () => {
        test("extracts failed assertions and suite-level crashes while stripping stack traces", () => {
            const manifest = buildJestFailureManifest(
                {
                    numTotalTests: 5,
                    numPassedTests: 3,
                    numFailedTests: 2,
                    testResults: [
                        {
                            name: "/ws/js/__tests__/a.test.js",
                            status: "failed",
                            assertionResults: [
                                {
                                    ancestorTitles: ["A"],
                                    title: "passes",
                                    status: "passed",
                                    failureMessages: []
                                },
                                {
                                    ancestorTitles: ["A", "nested"],
                                    title: "fails here",
                                    status: "failed",
                                    failureMessages: ["Error: huge stack trace\n  at line 1"]
                                }
                            ]
                        },
                        {
                            name: "/ws/js/__tests__/crashed.test.js",
                            status: "failed",
                            assertionResults: []
                        }
                    ]
                },
                { workspaceRoot: "/ws", sha: "abc123" }
            );

            expect(manifest).toEqual({
                schemaVersion: 1,
                sha: "abc123",
                numTotalTests: 5,
                numPassedTests: 3,
                numFailedTests: 2,
                failures: [
                    {
                        id: "js/__tests__/a.test.js :: A > nested > fails here",
                        file: "js/__tests__/a.test.js",
                        title: "A > nested > fails here",
                        kind: "assertion"
                    },
                    {
                        id: "js/__tests__/crashed.test.js :: [suite error]",
                        file: "js/__tests__/crashed.test.js",
                        title: "[suite error]",
                        kind: "suite_error"
                    }
                ]
            });
            expect(JSON.stringify(manifest)).not.toContain("huge stack trace");
        });
    });

    describe("extractFileFromZipBuffer", () => {
        test("extracts compressed, uncompressed, and data-descriptor ZIP entries", () => {
            const stored = buildTestZip([{ name: MANIFEST_FILE_NAME, content: '{"ok":1}' }], {
                compressed: false
            });
            expect(extractFileFromZipBuffer(stored, MANIFEST_FILE_NAME).toString("utf8")).toBe(
                '{"ok":1}'
            );

            const streaming = buildTestZip(
                [{ name: `nested/${MANIFEST_FILE_NAME}`, content: '{"ok":2}' }],
                { compressed: true, omitLfhSizes: true }
            );
            expect(extractFileFromZipBuffer(streaming, MANIFEST_FILE_NAME).toString("utf8")).toBe(
                '{"ok":2}'
            );
        });

        test("throws when target file is missing from ZIP", () => {
            const zip = buildTestZip([{ name: "other.json", content: "{}" }]);
            expect(() => extractFileFromZipBuffer(zip, MANIFEST_FILE_NAME)).toThrow(/not found/);
        });
    });

    describe("compareManifests", () => {
        test("categorizes existing, new, and fixed failures accurately", () => {
            const master = {
                failures: [
                    { id: "a.test.js :: t1", file: "a.test.js", title: "t1" },
                    { id: "a.test.js :: t2", file: "a.test.js", title: "t2" },
                    { id: "b.test.js :: t3", file: "b.test.js", title: "t3" }
                ]
            };
            const pr = {
                failures: [
                    { id: "a.test.js :: t2", file: "a.test.js", title: "t2" },
                    { id: "c.test.js :: t4", file: "c.test.js", title: "t4" }
                ]
            };

            const diff = compareManifests(master, pr);
            expect(diff.existing.map(x => x.id)).toEqual(["a.test.js :: t2"]);
            expect(diff.newFailures.map(x => x.id)).toEqual(["c.test.js :: t4"]);
            expect(diff.fixed.map(x => x.id)).toEqual(["a.test.js :: t1", "b.test.js :: t3"]);
        });
    });

    describe("formatFailureComment & sanitizeText", () => {
        test("truncates long failure lists and escapes HTML markers and backticks", () => {
            expect(sanitizeText("test <!-- pr-ci-comparison:v1 --> `cmd`\nline2")).toBe(
                "test &lt;!-- pr-ci-comparison:v1 --> 'cmd' line2"
            );

            const manyNew = Array.from({ length: 18 }, (_, i) => ({
                id: `js/__tests__/f${String(i).padStart(2, "0")}.test.js :: test <!-- ${i} -->`,
                file: "f.js",
                title: `test ${i}`
            }));

            const body = formatFailureComment({
                prRun: { id: 77, run_number: 10, head_sha: "1234567abcdef" },
                pr: { base: { sha: "base9999" } },
                masterBaseline: {
                    run: { id: 50, head_sha: "base9999" },
                    manifest: { failures: [] },
                    matchType: "pr-base"
                },
                diff: {
                    existing: [
                        { id: "old.test.js :: existing", file: "old.test.js", title: "existing" }
                    ],
                    newFailures: manyNew,
                    fixed: []
                },
                prManifest: { failures: manyNew },
                failedJobs: [{ name: "Jest tests & coverage", conclusion: "failure", htmlUrl: "" }]
            });

            expect(body).toContain(COMPARISON_MARKER);
            expect(body).toContain(
                "Existing failures: **1** | New failures: **18** | Fixed failures: **0**"
            );
            expect(body).toContain("...and 3 more");
            expect(body).toContain("&lt;!-- 0 -->");
            expect(body).not.toContain("<!-- 0 -->");
        });
    });

    describe("handlePrCiComparison", () => {
        test("ignores non-PR runs and cancelled conclusions", async () => {
            const github = createMockGithub();
            const core = createMockCore();

            expect(
                await handlePrCiComparison({
                    github,
                    context: createMockContext({ event: "push" }),
                    core
                })
            ).toEqual({ action: "ignored-non-pr" });

            expect(
                await handlePrCiComparison({
                    github,
                    context: createMockContext({ conclusion: "cancelled" }),
                    core
                })
            ).toEqual({ action: "ignored-conclusion", conclusion: "cancelled" });
            expect(github.rest.issues.createComment).not.toHaveBeenCalled();
        });

        test("skips commenting when PR head has moved past workflow_run.head_sha (stale run guard)", async () => {
            const github = createMockGithub({
                pr: {
                    number: 420,
                    base: { sha: "base000" },
                    head: { sha: "newer_sha_22222222222222222222222222222222" }
                }
            });
            const core = createMockCore();

            const res = await handlePrCiComparison({
                github,
                context: createMockContext({ pull_requests: [{ number: 420 }] }),
                core
            });

            expect(res).toEqual({ action: "skipped-stale-head", prNumber: 420 });
            expect(github.rest.issues.createComment).not.toHaveBeenCalled();
            expect(github.rest.issues.updateComment).not.toHaveBeenCalled();
        });

        test("resolves fork PR by exact head.sha across open PRs and compares against PR base master run", async () => {
            const baseSha = "base000000000000000000000000000000000000";
            const prSha = "prhead1111111111111111111111111111111111";

            const github = createMockGithub({
                openPrs: [
                    // Another fork also using branch name `fix-synth`, different SHA
                    { number: 419, base: { sha: baseSha }, head: { sha: "other_sha" } },
                    { number: 420, base: { sha: baseSha }, head: { sha: prSha } }
                ],
                jobs: [
                    {
                        name: "Jest tests & coverage",
                        conclusion: "failure",
                        html_url: "https://example.com/job/1"
                    }
                ],
                masterRuns: [
                    // Cancelled latest master run must be ignored
                    { id: 903, conclusion: "cancelled", head_sha: "newer_cancelled" },
                    // Newer master run, not PR base
                    { id: 902, conclusion: "failure", head_sha: "newer_master" },
                    // Exact PR base match
                    { id: 901, conclusion: "failure", head_sha: baseSha }
                ],
                artifactsByRun: {
                    1000: [{ id: 10, name: MANIFEST_ARTIFACT_NAME, expired: false }],
                    901: [{ id: 11, name: MANIFEST_ARTIFACT_NAME, expired: false }]
                },
                zipByArtifact: {
                    10: manifestZip({
                        failures: [
                            { id: "a.test.js :: existing", file: "a.test.js", title: "existing" },
                            { id: "b.test.js :: new bug", file: "b.test.js", title: "new bug" }
                        ]
                    }),
                    11: manifestZip({
                        failures: [
                            { id: "a.test.js :: existing", file: "a.test.js", title: "existing" },
                            {
                                id: "c.test.js :: was broken",
                                file: "c.test.js",
                                title: "was broken"
                            }
                        ]
                    })
                }
            });
            const core = createMockCore();

            const res = await handlePrCiComparison({
                github,
                context: createMockContext({ pull_requests: [] }),
                core
            });

            expect(res).toEqual({
                action: "created-failure-comment",
                prNumber: 420,
                baselineMatchType: "pr-base",
                diffCounts: { existing: 1, newFailures: 1, fixed: 1 }
            });
            const postedBody = github.rest.issues.createComment.mock.calls[0][0].body;
            expect(postedBody).toContain(
                "Existing failures: **1** | New failures: **1** | Fixed failures: **1**"
            );
            expect(postedBody).toContain("(PR base commit)");
            expect(postedBody).toContain("b.test.js :: new bug");
            expect(postedBody).toContain("a.test.js :: existing");
            expect(postedBody).toContain("c.test.js :: was broken");
        });

        test("falls back to latest valid master run if PR base has no manifest", async () => {
            const github = createMockGithub({
                openPrs: [
                    {
                        number: 420,
                        base: { sha: "untested_base_sha" },
                        head: { sha: "prhead1111111111111111111111111111111111" }
                    }
                ],
                masterRuns: [{ id: 902, conclusion: "success", head_sha: "latest_master_sha" }],
                artifactsByRun: {
                    1000: [{ id: 10, name: MANIFEST_ARTIFACT_NAME, expired: false }],
                    902: [{ id: 12, name: MANIFEST_ARTIFACT_NAME, expired: false }]
                },
                zipByArtifact: {
                    10: manifestZip({
                        failures: [{ id: "b.test.js :: new", file: "b.test.js", title: "new" }]
                    }),
                    12: manifestZip({ failures: [] })
                }
            });

            const res = await handlePrCiComparison({
                github,
                context: createMockContext(),
                core: createMockCore()
            });

            expect(res.baselineMatchType).toBe("latest-master");
            const body = github.rest.issues.createComment.mock.calls[0][0].body;
            expect(body).toContain("latest `master` run");
        });

        test("updates existing bot sticky comment (ignoring spoofed user comments) and resolves on green run", async () => {
            const comments = [
                {
                    id: 50,
                    user: { login: "evil-user" },
                    body: `${COMPARISON_MARKER}\nspoofed`
                },
                {
                    id: 51,
                    user: { login: "github-actions[bot]" },
                    body: `${COMPARISON_MARKER}\nold failure`
                }
            ];
            const github = createMockGithub({ comments });

            const res = await handlePrCiComparison({
                github,
                context: createMockContext({
                    conclusion: "success",
                    pull_requests: [{ number: 420 }]
                }),
                core: createMockCore()
            });

            expect(res).toEqual({ action: "updated-resolved-comment", prNumber: 420 });
            expect(github.rest.issues.updateComment).toHaveBeenCalledWith(
                expect.objectContaining({
                    comment_id: 51,
                    body: expect.stringContaining("CI is now passing")
                })
            );
            expect(github.rest.issues.createComment).not.toHaveBeenCalled();
        });

        test("posts jobs-only fallback when PR has no Jest manifest (e.g. lint failed early)", async () => {
            const github = createMockGithub({
                jobs: [
                    {
                        name: "Lint & format-check changed JS files",
                        conclusion: "failure",
                        html_url: "https://example.com/lint"
                    }
                ],
                artifactsByRun: { 1000: [] }
            });

            const res = await handlePrCiComparison({
                github,
                context: createMockContext({ pull_requests: [{ number: 420 }] }),
                core: createMockCore()
            });

            expect(res).toEqual({
                action: "created-failure-comment",
                prNumber: 420,
                baselineMatchType: null,
                diffCounts: null
            });
            const body = github.rest.issues.createComment.mock.calls[0][0].body;
            expect(body).toContain("Jest failure manifest was not produced");
            expect(body).toContain("Lint & format-check changed JS files");
        });

        test("works dynamically on a fork repository and rejects cross-repo mismatches", async () => {
            const github = createMockGithub({
                jobs: [{ name: "Lint", conclusion: "failure", html_url: "" }],
                artifactsByRun: { 1000: [] }
            });
            const forkContext = {
                repo: { owner: "Chaitu7032", repo: "musicblocks-99" },
                payload: {
                    workflow_run: {
                        ...createMockContext({ pull_requests: [{ number: 420 }] }).payload
                            .workflow_run,
                        repository: { full_name: "Chaitu7032/musicblocks-99" }
                    }
                }
            };

            const res = await handlePrCiComparison({
                github,
                context: forkContext,
                core: createMockCore()
            });
            expect(res.action).toBe("created-failure-comment");

            const mismatchContext = {
                repo: { owner: "Chaitu7032", repo: "musicblocks-99" },
                payload: {
                    workflow_run: {
                        ...forkContext.payload.workflow_run,
                        repository: { full_name: "other/repo" }
                    }
                }
            };
            expect(
                await handlePrCiComparison({
                    github,
                    context: mismatchContext,
                    core: createMockCore()
                })
            ).toEqual({ action: "ignored-repository" });
        });

        test("temporary intentional failure for CI comparison test", () => {
            expect(1).toBe(2);
        });
    });
});
