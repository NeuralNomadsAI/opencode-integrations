import { execFileSync } from "node:child_process"
import { statSync } from "node:fs"
import { basename, resolve } from "node:path"
import { fileURLToPath } from "node:url"

export type ReleaseAsset = {
  id: number
  name: string
  state: string
  size: number
}

export type ReleaseRecord = {
  id: number
  tag_name: string
  target_commitish: string
  draft: boolean
  html_url: string
  assets: ReleaseAsset[]
}

export type CreateReleaseInput = {
  tag: string
  sha: string
  draft: boolean
  assets: string[]
}

export type ReleaseApi = {
  listReleasesByTag(tag: string): ReleaseRecord[]
  getTagCommit(tag: string): string | null
  createRelease(input: CreateReleaseInput): ReleaseRecord
  publishDraft(id: number): ReleaseRecord
}

export type EnsureReleaseOptions = {
  repo: string
  tag: string
  sha: string
  assets: string[]
}

export type EnsureReleaseResult = {
  action: "created" | "reused"
  tag: string
  url: string
}

const REPO_PATTERN = /^[^/\s]+\/[^/\s]+$/
const SHA_PATTERN = /^[0-9a-f]{40}$/

export function parseArgs(argv: string[]): EnsureReleaseOptions {
  let repo = ""
  let tag = ""
  let sha = ""
  const assets: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const value = argv[i + 1]
    if (arg === "--repo" || arg === "--tag" || arg === "--sha" || arg === "--asset") {
      if (value === undefined || value.startsWith("--")) throw new Error(`Missing value for ${arg}`)
      i++
      if (arg === "--repo") repo = value
      else if (arg === "--tag") tag = value
      else if (arg === "--sha") sha = value.toLowerCase()
      else assets.push(value)
    } else {
      throw new Error(`Unknown option: ${arg}`)
    }
  }
  if (!REPO_PATTERN.test(repo)) throw new Error(`Invalid --repo: ${repo}`)
  if (!tag || /\s/.test(tag)) throw new Error(`Invalid --tag: ${tag}`)
  if (!SHA_PATTERN.test(sha)) throw new Error(`Invalid --sha: ${sha}`)
  return { repo, tag, sha, assets }
}

function validateLocalAssets(assets: string[]): Map<string, number> {
  const sizes = new Map<string, number>()
  for (const path of assets) {
    const info = statSync(path)
    if (!info.isFile() || info.size <= 0) throw new Error(`Asset must be a non-empty regular file: ${path}`)
    const name = basename(path)
    if (sizes.has(name)) throw new Error(`Duplicate asset basename: ${name}`)
    sizes.set(name, info.size)
  }
  return sizes
}

function checkAssets(
  actual: ReleaseAsset[],
  expectedSizes: Map<string, number>,
  tag: string,
  label: string,
  matchExactSize: boolean,
) {
  for (const asset of actual) {
    if (asset.state !== "uploaded" || asset.size <= 0) {
      throw new Error(
        `${label} release ${tag} has incomplete asset ${asset.name} (state=${asset.state}, size=${asset.size})`,
      )
    }
  }
  const expectedNames = [...expectedSizes.keys()].sort()
  const actualNames = actual.map((asset) => asset.name).sort()
  if (actualNames.length !== expectedNames.length || actualNames.some((name, index) => name !== expectedNames[index])) {
    throw new Error(
      `${label} release ${tag} assets [${actualNames.join(", ")}] do not match expected [${expectedNames.join(", ")}]`,
    )
  }
  if (matchExactSize) {
    for (const asset of actual) {
      const expected = expectedSizes.get(asset.name)
      if (asset.size !== expected) {
        throw new Error(
          `${label} release ${tag} asset ${asset.name} size ${asset.size} does not match local file size ${expected}`,
        )
      }
    }
  }
}

export function extractExactTagRef(payload: unknown, tag: string): { type: string; sha: string } | null {
  const expectedRef = `refs/tags/${tag}`
  let entry: { ref?: string; object?: { type?: string; sha?: string } } | undefined
  if (Array.isArray(payload)) {
    entry = payload.find(
      (item): item is { ref?: string; object?: { type?: string; sha?: string } } =>
        !!item && typeof item === "object" && (item as { ref?: string }).ref === expectedRef,
    )
    if (!entry) return null
  } else if (payload && typeof payload === "object") {
    const candidate = payload as { ref?: string; object?: { type?: string; sha?: string } }
    if (candidate.ref && candidate.ref !== expectedRef) return null
    entry = candidate
  } else {
    throw new Error(`Tag ref ${tag} returned an unexpected response`)
  }
  if (!entry.object?.sha || !entry.object.type) {
    throw new Error(`Tag ref ${tag} has no target SHA`)
  }
  return { type: entry.object.type, sha: entry.object.sha }
}

export function ensureRelease(options: EnsureReleaseOptions, api: ReleaseApi): EnsureReleaseResult {
  if (!REPO_PATTERN.test(options.repo)) throw new Error(`Invalid repo: ${options.repo}`)
  if (!options.tag || /\s/.test(options.tag)) throw new Error(`Invalid tag: ${options.tag}`)
  const sha = options.sha.toLowerCase()
  if (!SHA_PATTERN.test(sha)) throw new Error(`Invalid commit SHA: ${options.sha}`)

  const expectedSizes = validateLocalAssets(options.assets)
  const matches = api.listReleasesByTag(options.tag)
  const tagCommit = api.getTagCommit(options.tag)

  if (matches.length > 1) {
    throw new Error(`Multiple releases exist for tag ${options.tag}; refusing to delete, mutate, or pick one`)
  }

  if (matches.length === 1) {
    const existing = matches[0] as ReleaseRecord
    if (existing.draft) {
      throw new Error(`Release ${options.tag} is still a draft; refusing to delete, mutate, or reuse it`)
    }
    if (!tagCommit) {
      throw new Error(`Existing release ${options.tag} has no backing git tag`)
    }
    if (tagCommit !== sha) {
      throw new Error(`Existing release ${options.tag} points to ${tagCommit}, expected ${sha}`)
    }
    if (SHA_PATTERN.test(existing.target_commitish.toLowerCase()) && existing.target_commitish.toLowerCase() !== sha) {
      throw new Error(
        `Existing release ${options.tag} target_commitish is ${existing.target_commitish}, expected ${sha}`,
      )
    }
    checkAssets(existing.assets, expectedSizes, options.tag, "Existing", false)
    return { action: "reused", tag: options.tag, url: existing.html_url }
  }

  if (tagCommit !== null && tagCommit !== sha) {
    throw new Error(`Tag ${options.tag} already exists on commit ${tagCommit}, expected ${sha}`)
  }

  if (options.assets.length === 0) {
    const created = api.createRelease({ tag: options.tag, sha, draft: false, assets: [] })
    return { action: "created", tag: options.tag, url: created.html_url }
  }

  api.createRelease({ tag: options.tag, sha, draft: true, assets: options.assets })
  const createdMatches = api.listReleasesByTag(options.tag)
  if (createdMatches.length !== 1) {
    throw new Error(`Expected 1 draft release for ${options.tag} after upload, found ${createdMatches.length}`)
  }
  const draft = createdMatches[0] as ReleaseRecord
  if (!draft.draft) {
    throw new Error(`Expected newly created release ${options.tag} to be a draft before verification`)
  }
  checkAssets(draft.assets, expectedSizes, options.tag, "Draft", true)
  const published = api.publishDraft(draft.id)
  return { action: "created", tag: options.tag, url: published.html_url }
}

function gh(args: string[]): string {
  return execFileSync("gh", args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  })
}

function isNotFound(error: unknown): boolean {
  const err = error as { status?: number; stderr?: string; message?: string }
  const text = `${err.stderr ?? ""}\n${err.message ?? ""}`
  return err.status === 404 || /\bHTTP 404\b|\(404\)|\bNot Found\b/i.test(text)
}

export function publishDraftArgs(repo: string, id: number): string[] {
  // Lowercase -f keeps "false" as the string enum GitHub expects on PATCH release.
  return ["api", "-X", "PATCH", `repos/${repo}/releases/${id}`, "-F", "draft=false", "-f", "make_latest=false"]
}

function createGhApi(repo: string): ReleaseApi {
  return {
    listReleasesByTag(tag) {
      const output = gh([
        "api",
        "--paginate",
        `repos/${repo}/releases?per_page=100`,
        "--jq",
        ".[] | {id, tag_name, target_commitish, draft, html_url, assets: [(.assets // [])[] | {id, name, state, size}]}",
      ])
      return output
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => JSON.parse(line) as ReleaseRecord)
        .filter((release) => release.tag_name === tag)
    },
    getTagCommit(tag) {
      const encodedTag = encodeURIComponent(tag)
      let refText: string
      try {
        refText = gh(["api", `repos/${repo}/git/ref/tags/${encodedTag}`])
      } catch (error) {
        if (isNotFound(error)) return null
        throw error
      }
      const target = extractExactTagRef(JSON.parse(refText), tag)
      if (!target) return null
      if (target.type === "commit") return target.sha.toLowerCase()
      if (target.type === "tag") {
        const tagText = gh(["api", `repos/${repo}/git/tags/${target.sha}`])
        const tagObj = JSON.parse(tagText) as { object?: { type?: string; sha?: string } }
        if (tagObj.object?.type === "commit" && tagObj.object.sha) return tagObj.object.sha.toLowerCase()
      }
      throw new Error(`Tag ${tag} does not resolve to a commit`)
    },
    createRelease({ tag, sha, draft, assets }) {
      const args = [
        "release",
        "create",
        tag,
        "--repo",
        repo,
        "--target",
        sha,
        "--title",
        tag,
        "--generate-notes",
        "--latest=false",
        ...(draft ? ["--draft"] : []),
        ...assets,
      ]
      const url = gh(args).trim()
      return {
        id: 0,
        tag_name: tag,
        target_commitish: sha,
        draft,
        html_url: url,
        assets: [],
      }
    },
    publishDraft(id) {
      const output = gh(publishDraftArgs(repo, id))
      return JSON.parse(output) as ReleaseRecord
    },
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const options = parseArgs(process.argv.slice(2))
    const result = ensureRelease(options, createGhApi(options.repo))
    console.log(`Release ${result.tag} ${result.action}: ${result.url}`)
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  }
}
