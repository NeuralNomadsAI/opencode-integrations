import assert from "node:assert/strict"
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { test } from "node:test"
import {
  type CreateReleaseInput,
  ensureRelease,
  extractExactTagRef,
  parseArgs,
  publishDraftArgs,
  type ReleaseApi,
  type ReleaseAsset,
  type ReleaseRecord,
} from "../publish-release.ts"

const REPO = "NeuralNomadsAI/opencode-integrations"
const SHA = "a".repeat(40)
const OTHER_SHA = "b".repeat(40)
const TAG = "usd-v0.1.4"

function withAssets(names: string[], run: (paths: string[], dir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), "publish-release-test-"))
  try {
    const paths = names.map((name) => {
      const full = join(dir, name)
      writeFileSync(full, `content:${name}`)
      return full
    })
    run(paths, dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function makeAsset(name: string, overrides: Partial<ReleaseAsset> = {}): ReleaseAsset {
  return { id: 1, name, state: "uploaded", size: 42, ...overrides }
}

function makeRelease(overrides: Partial<ReleaseRecord> = {}): ReleaseRecord {
  return {
    id: 10,
    tag_name: TAG,
    target_commitish: SHA,
    draft: false,
    html_url: `https://example.test/releases/${TAG}`,
    assets: [],
    ...overrides,
  }
}

function makeApi(options: {
  releases?: ReleaseRecord[]
  tagCommit?: string | null
  afterCreate?: (input: CreateReleaseInput) => ReleaseRecord[]
}) {
  const calls: string[] = []
  let current = options.releases ?? []
  const api: ReleaseApi = {
    listReleasesByTag(tag) {
      calls.push(`list:${tag}`)
      return current
    },
    getTagCommit(tag) {
      calls.push(`tag:${tag}`)
      return options.tagCommit ?? null
    },
    createRelease(input) {
      calls.push(`create:${input.draft ? "draft" : "published"}:${input.assets.length}`)
      if (options.afterCreate) {
        current = options.afterCreate(input)
      } else {
        current = [
          makeRelease({
            id: 99,
            draft: input.draft,
            target_commitish: input.sha,
            assets: input.assets.map((path, index) =>
              makeAsset(basename(path), { id: index + 1, size: statSync(path).size }),
            ),
          }),
        ]
      }
      return current[0] as ReleaseRecord
    },
    publishDraft(id) {
      calls.push(`publish:${id}`)
      const next = makeRelease({ ...(current[0] as ReleaseRecord), id, draft: false })
      current = [next]
      return next
    },
  }
  return { api, calls }
}

test("parseArgs accepts valid options with zero or more assets and rejects invalid flags", () => {
  assert.deepEqual(parseArgs(["--repo", REPO, "--tag", TAG, "--sha", SHA.toUpperCase()]), {
    repo: REPO,
    tag: TAG,
    sha: SHA,
    assets: [],
  })
  assert.deepEqual(parseArgs(["--repo", REPO, "--tag", TAG, "--sha", SHA, "--asset", "a.bin", "--asset", "b.txt"]), {
    repo: REPO,
    tag: TAG,
    sha: SHA,
    assets: ["a.bin", "b.txt"],
  })
  assert.throws(() => parseArgs(["--repo", REPO, "--tag", TAG, "--sha", SHA, "--unknown"]))
  assert.throws(() => parseArgs(["--repo", "invalid", "--tag", TAG, "--sha", SHA]))
  assert.throws(() => parseArgs(["--repo", REPO, "--tag", TAG, "--sha", "abc"]))
  assert.throws(() => parseArgs(["--repo", REPO, "--tag", "bad tag", "--sha", SHA]))
  assert.throws(() => parseArgs(["--repo", REPO, "--tag", TAG, "--sha", SHA, "--asset"]))
})

test("creates a draft with assets, verifies uploads, then publishes the draft", () => {
  withAssets(["app.exe", "SHA256SUMS.txt"], (assets) => {
    const { api, calls } = makeApi({})
    const result = ensureRelease({ repo: REPO, tag: TAG, sha: SHA, assets }, api)
    assert.deepEqual(result, { action: "created", tag: TAG, url: `https://example.test/releases/${TAG}` })
    assert.deepEqual(calls, [`list:${TAG}`, `tag:${TAG}`, "create:draft:2", `list:${TAG}`, "publish:99"])
  })
})

test("creates a published release directly when there are no assets", () => {
  const { api, calls } = makeApi({})
  const result = ensureRelease({ repo: REPO, tag: TAG, sha: SHA, assets: [] }, api)
  assert.equal(result.action, "created")
  assert.deepEqual(calls, [`list:${TAG}`, `tag:${TAG}`, "create:published:0"])
})

test("fails before publishing if uploaded draft assets are incomplete", () => {
  withAssets(["app.exe", "SHA256SUMS.txt"], (assets) => {
    const { api, calls } = makeApi({
      afterCreate: (input) => [
        makeRelease({
          id: 77,
          draft: true,
          target_commitish: input.sha,
          assets: [makeAsset("app.exe")],
        }),
      ],
    })
    assert.throws(() => ensureRelease({ repo: REPO, tag: TAG, sha: SHA, assets }, api), /do not match expected/)
    assert.ok(!calls.includes("publish:77"))
  })
})

test("reuses an existing published release when commit and exact assets match", () => {
  withAssets(["app.exe", "SHA256SUMS.txt"], (assets) => {
    const { api, calls } = makeApi({
      releases: [makeRelease({ assets: [makeAsset("SHA256SUMS.txt"), makeAsset("app.exe")] })],
      tagCommit: SHA,
    })
    const result = ensureRelease({ repo: REPO, tag: TAG, sha: SHA, assets }, api)
    assert.equal(result.action, "reused")
    assert.deepEqual(calls, [`list:${TAG}`, `tag:${TAG}`])
  })

  const empty = makeApi({ releases: [makeRelease({ assets: [] })], tagCommit: SHA })
  assert.equal(ensureRelease({ repo: REPO, tag: TAG, sha: SHA, assets: [] }, empty.api).action, "reused")
  assert.deepEqual(empty.calls, [`list:${TAG}`, `tag:${TAG}`])
})

test("refuses to reuse, delete, or mutate mismatched or unsafe releases and tags", () => {
  withAssets(["app.exe"], (assets) => {
    const cases: Array<{
      name: string
      releases?: ReleaseRecord[]
      tagCommit?: string | null
      expectedAssets?: string[]
      pattern: RegExp
    }> = [
      {
        name: "draft release",
        releases: [makeRelease({ draft: true, assets: [makeAsset("app.exe")] })],
        tagCommit: SHA,
        pattern: /still a draft/,
      },
      {
        name: "duplicate releases",
        releases: [makeRelease({ id: 1, assets: [makeAsset("app.exe")] }), makeRelease({ id: 2 })],
        tagCommit: SHA,
        pattern: /Multiple releases/,
      },
      {
        name: "missing backing tag",
        releases: [makeRelease({ assets: [makeAsset("app.exe")] })],
        tagCommit: null,
        pattern: /no backing git tag/,
      },
      {
        name: "wrong tag commit",
        releases: [makeRelease({ assets: [makeAsset("app.exe")] })],
        tagCommit: OTHER_SHA,
        pattern: /points to/,
      },
      {
        name: "wrong target_commitish",
        releases: [makeRelease({ target_commitish: OTHER_SHA, assets: [makeAsset("app.exe")] })],
        tagCommit: SHA,
        pattern: /target_commitish/,
      },
      {
        name: "orphan git tag on another commit",
        releases: [],
        tagCommit: OTHER_SHA,
        pattern: /already exists on commit/,
      },
      {
        name: "missing asset",
        releases: [makeRelease({ assets: [] })],
        tagCommit: SHA,
        pattern: /do not match expected/,
      },
      {
        name: "extra asset",
        releases: [makeRelease({ assets: [makeAsset("app.exe"), makeAsset("extra.bin")] })],
        tagCommit: SHA,
        pattern: /do not match expected/,
      },
      {
        name: "unexpected asset on zero-asset integration",
        releases: [makeRelease({ assets: [makeAsset("unexpected.zip")] })],
        tagCommit: SHA,
        expectedAssets: [],
        pattern: /do not match expected/,
      },
      {
        name: "incomplete asset state",
        releases: [makeRelease({ assets: [makeAsset("app.exe", { state: "starter" })] })],
        tagCommit: SHA,
        pattern: /incomplete asset/,
      },
      {
        name: "empty remote asset",
        releases: [makeRelease({ assets: [makeAsset("app.exe", { size: 0 })] })],
        tagCommit: SHA,
        pattern: /incomplete asset/,
      },
    ]

    for (const entry of cases) {
      const { api, calls } = makeApi({ releases: entry.releases, tagCommit: entry.tagCommit })
      assert.throws(
        () => ensureRelease({ repo: REPO, tag: TAG, sha: SHA, assets: entry.expectedAssets ?? assets }, api),
        entry.pattern,
        entry.name,
      )
      assert.deepEqual(calls, [`list:${TAG}`, `tag:${TAG}`], `${entry.name} must not mutate`)
    }
  })
})

test("rejects missing, empty, and duplicate-basename local assets", () => {
  const dirA = mkdtempSync(join(tmpdir(), "publish-asset-a-"))
  const dirB = mkdtempSync(join(tmpdir(), "publish-asset-b-"))
  try {
    const empty = join(dirA, "empty.bin")
    writeFileSync(empty, "")
    const dupA = join(dirA, "dup.bin")
    const dupB = join(dirB, "dup.bin")
    writeFileSync(dupA, "a")
    writeFileSync(dupB, "b")
    const { api } = makeApi({})
    assert.throws(() => ensureRelease({ repo: REPO, tag: TAG, sha: SHA, assets: [join(dirA, "missing.bin")] }, api))
    assert.throws(() => ensureRelease({ repo: REPO, tag: TAG, sha: SHA, assets: [empty] }, api), /non-empty/)
    assert.throws(() => ensureRelease({ repo: REPO, tag: TAG, sha: SHA, assets: [dupA, dupB] }, api), /Duplicate/)
  } finally {
    rmSync(dirA, { recursive: true, force: true })
    rmSync(dirB, { recursive: true, force: true })
  }
})

test("extractExactTagRef handles GitHub prefix-match arrays without failing on sibling tags", () => {
  const exact = { ref: `refs/tags/${TAG}`, object: { type: "commit", sha: SHA } }
  const sibling = { ref: `refs/tags/${TAG}-rc.1`, object: { type: "commit", sha: OTHER_SHA } }
  assert.equal(extractExactTagRef([sibling], TAG), null)
  assert.deepEqual(extractExactTagRef([sibling, exact], TAG), { type: "commit", sha: SHA })
  assert.deepEqual(extractExactTagRef(exact, TAG), { type: "commit", sha: SHA })
  assert.equal(extractExactTagRef(sibling, TAG), null)
})

test("fails before publishing if a draft asset size differs from the local file", () => {
  withAssets(["app.exe"], (assets) => {
    const { api, calls } = makeApi({
      afterCreate: (input) => [
        makeRelease({
          id: 88,
          draft: true,
          target_commitish: input.sha,
          assets: [makeAsset("app.exe", { size: statSync(assets[0] as string).size + 1 })],
        }),
      ],
    })
    assert.throws(() => ensureRelease({ repo: REPO, tag: TAG, sha: SHA, assets }, api), /size .* does not match local/)
    assert.ok(!calls.includes("publish:88"))
  })
})

test("publishDraftArgs keeps published drafts from becoming the latest release", () => {
  assert.deepEqual(publishDraftArgs(REPO, 42), [
    "api",
    "-X",
    "PATCH",
    `repos/${REPO}/releases/42`,
    "-F",
    "draft=false",
    "-f",
    "make_latest=false",
  ])
})
