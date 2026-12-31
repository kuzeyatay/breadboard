// The daily list of popular and new public skills, made by GitHub Actions
// (.github/workflows/skill-feed.yml) and downloaded by every Breadboard.
//
// The GitSkills dataset is broad but a photograph, and it lacks many of the
// most-installed skills. So this starts from popularity instead of from text:
// it collects every repository that is much installed, much starred, or new and
// rising, and reads all SKILL.md files in each. Repositories are read with git,
// which has no hourly allowance; GraphQL (100 repositories a request) tells
// which ones changed. Nothing from a repository is ever run or checked out.
//
// Usage: node skill-feed.mjs <previous-folder> <output-folder>
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import zlib from "node:zlib";
import { parquetMetadataAsync, parquetRead } from "./skill-search-parquet.mjs";
import { parseManifest } from "../src/lib/skill-search/safety.ts";

const CATALOG = process.env.SKILL_FEED_CATALOG || "https://breadboard-skills-catalog-kuzeyatay.vercel.app/api/v1";
const HOSTILE = new Set(["lxyeternal/malskillbench", "trailofbits/overtly-malicious-skills"]);
const NAME = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/;
const TOPICS = ["claude-skills", "agent-skills", "claude-code-skills", "claude-skill", "agent-skill", "claude-code-skill", "codex-skills", "openclaw-skills", "ai-agent-skills", "skill-md", "skills-sh", "claude-code-plugin", "claude-code-plugins", "claude-code"];
const PROBES = ["SKILL.md", "skills", ".claude/skills", ".agents/skills", ".codex/skills", ".github/skills", "plugins", ".claude-plugin"];
const KEEP_CHANGES = 30;
const HISTORY_DAYS = 8;
const MAX_SKILLS_PER_REPOSITORY = 4000;
const DAY = 86_400_000;

export const today = (now = Date.now()) => new Date(now).toISOString().slice(0, 10);
const scale = (value, top) => Math.min(1, Math.log10(1 + Math.max(0, value)) / top);
export const slug = text => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "");
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

/** Stars a repository gained in about a week. One seen for less than three days
 * has no history, so a young one counts its average week and an old one nothing. */
export function weeklyStars(history, stars, created, now = Date.now()) {
  const oldest = history.find(([day]) => now - Date.parse(day) >= 3 * DAY);
  if (oldest) return Math.max(0, Math.round((stars - oldest[1]) * 7 * DAY / (now - Date.parse(oldest[0]))));
  const age = Math.max(7 * DAY, now - Date.parse(created));
  return age <= 60 * DAY ? Math.round(stars * 7 * DAY / age) : 0;
}

/** How hot a skill is, zero to one. Stars gained lead. Fresh installs help only
 * as far as the repository's stars back them up: install lists attract spam. */
export function hotness({ gained, recentInstalls, stars }) {
  return Math.round(1000 * Math.min(1, 0.7 * scale(gained, 3.3) + 0.3 * scale(recentInstalls, 4) * scale(stars, 3))) / 1000;
}

async function json(url, options = {}, tries = 5) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      const response = await fetch(url, { ...options, signal: AbortSignal.timeout(60_000) });
      if (response.ok) return await response.json();
      const pause = Number(response.headers.get("retry-after")) || 0;
      if (attempt + 1 >= tries || response.status === 404) throw new Error(`HTTP ${response.status}`);
      await wait(Math.min(120, Math.max(pause, 3 * 2 ** attempt)) * 1000);
    } catch (error) {
      if (attempt + 1 >= tries || /HTTP 404/.test(String(error))) throw error;
      await wait(2000 * 2 ** attempt);
    }
  }
}

/** Runs a list through `work`, a few at a time, stopping early at the deadline. */
async function each(items, width, work, deadline = Infinity) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(width, items.length) }, async () => {
    while (next < items.length && Date.now() < deadline) { const index = next++; await work(items[index], index); }
  }));
  return next;
}

// ---- Which repositories --------------------------------------------------

async function rankedSkills() {
  const found = new Map();
  const read = (view, page) => json(`${CATALOG}/skills?view=${view}&page=${page}&per_page=500`);
  const take = (view, body) => {
    for (const skill of body.data ?? []) {
      if (!NAME.test(skill.source)) continue;
      const key = `${skill.source}/${skill.slug}`.toLowerCase();
      const entry = found.get(key) ?? { repo: skill.source, slug: skill.slug, installs: 0, recent: 0 };
      const field = view === "all-time" ? "installs" : "recent";
      entry[field] = Math.max(entry[field], Number(skill.installs) || 0);
      found.set(key, entry);
    }
  };
  const pages = [];
  await Promise.all(["all-time", "trending", "hot"].map(async view => {
    const first = await read(view, 0);
    take(view, first);
    for (let page = 1; page * 500 < Math.min(100_000, Number(first.pagination?.total) || 0); page += 1) pages.push([view, page]);
  }));
  await each(pages, 6, async ([view, page]) => take(view, await read(view, page)));
  return [...found.values()];
}

/** Repositories the GitSkills dataset found skills in, for the first run: they
 * may carry no topic. Afterwards yesterday's list remembers them. */
async function datasetRepositories(leastStars) {
  const response = await fetch("https://huggingface.co/datasets/mvaccargiu/gitskills/resolve/main/data/repos/part-00000.parquet", { signal: AbortSignal.timeout(300_000) });
  if (!response.ok) throw new Error(`The dataset answered HTTP ${response.status}`);
  const bytes = await response.arrayBuffer();
  const file = { byteLength: bytes.byteLength, slice: (start, end) => bytes.slice(start, end) };
  const columns = { full_name: [], stars: [] };
  await parquetRead({
    file, metadata: await parquetMetadataAsync(file), columns: Object.keys(columns), compressors: { ZSTD: input => zlib.zstdDecompressSync(input) },
    onChunk({ columnName, columnData, rowStart }) { for (let i = 0; i < columnData.length; i += 1) columns[columnName][rowStart + i] = columnData[i]; },
  });
  return columns.full_name.filter((name, i) => Number(columns.stars[i]) >= leastStars && NAME.test(name));
}

const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
const FIELDS = `nameWithOwner stargazerCount isFork isPrivate createdAt defaultBranchRef{target{oid}} ${PROBES.map((probe, i) => `p${i}:object(expression:${JSON.stringify(`HEAD:${probe}`)}){oid}`).join(" ")}`;

// GitHub allows about a minute of its own work per minute; five at once fits.
let running = 0;
const line = [];
async function graphql(query) {
  if (running >= 5) await new Promise(resolve => line.push(resolve));
  running += 1;
  try { return await askGitHub(query); } finally { running -= 1; line.shift()?.(); }
}

async function askGitHub(query) {
  for (let attempt = 0; ; attempt += 1) {
    let status = 0, body = null, retryAfter = 0;
    try {
      const response = await fetch("https://api.github.com/graphql", {
        method: "POST", signal: AbortSignal.timeout(60_000), body: JSON.stringify({ query }),
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "User-Agent": "skill-feed" },
      });
      status = response.status;
      retryAfter = Number(response.headers.get("retry-after")) || 0;
      if (response.headers.get("x-ratelimit-remaining") === "0") retryAfter ||= Math.max(1, Number(response.headers.get("x-ratelimit-reset")) - Date.now() / 1000);
      body = await response.json();
    } catch { /* A gateway timeout has no JSON. */ }
    if (status === 401) throw new Error("GitHub refused the token.");
    if (body?.data && !body.errors?.some(error => error.type === "RATE_LIMITED")) return body;
    if (attempt >= 5) return null;
    await wait(Math.min(3600, Math.max(retryAfter, 3 * 2 ** attempt)) * 1000);
  }
}

function describe(node) {
  if (!node || node.isPrivate || !node.defaultBranchRef?.target?.oid || HOSTILE.has(node.nameWithOwner.toLowerCase())) return null;
  const places = PROBES.map((_, i) => node[`p${i}`]?.oid ?? "");
  return {
    repo: node.nameWithOwner, stars: node.stargazerCount, fork: node.isFork, created: node.createdAt.slice(0, 10),
    commit: node.defaultBranchRef.target.oid,
    // The usual places for skills: when these are unchanged, so are the skills.
    places: places.some(Boolean) ? createHash("sha1").update(places.join()).digest("hex").slice(0, 16) : "",
  };
}

/** Everything one GitHub search finds, split by stars where it finds over 1,000. */
async function searchRepositories(terms, low, high, found) {
  const range = high === Infinity ? `stars:>=${low}` : `stars:${low}..${high}`;
  let cursor = null;
  for (let page = 0; page < 20; page += 1) {
    const body = await graphql(`query{search(type:REPOSITORY,first:50,query:${JSON.stringify(`${terms} ${range} sort:stars-desc`)}${cursor ? `,after:${JSON.stringify(cursor)}` : ""}){repositoryCount pageInfo{hasNextPage endCursor} nodes{...on Repository{${FIELDS}}}}}`);
    const search = body?.data?.search;
    if (!search) { console.warn(`Search stopped early: ${terms} ${range}`); return; }
    if (page === 0 && search.repositoryCount > 1000 && low !== high) {
      const middle = high === Infinity ? low * 2 : Math.floor((low + high) / 2);
      await Promise.all([searchRepositories(terms, low, middle, found), searchRepositories(terms, middle + 1, high, found)]);
      return;
    }
    for (const node of search.nodes) { const repo = describe(node); if (repo) found.set(repo.repo.toLowerCase(), repo); }
    if (!search.pageInfo.hasNextPage) return;
    cursor = search.pageInfo.endCursor;
  }
}

async function lookUp(names, found) {
  const missing = new Set(), renamed = new Map();
  const batches = [];
  for (let i = 0; i < names.length; i += 50) batches.push(names.slice(i, i + 50));
  await each(batches, 5, async batch => {
    const body = await graphql(`query{${batch.map((name, i) => { const [owner, repo] = name.split("/"); return `r${i}:repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(repo)}){${FIELDS}}`; }).join(" ")}}`);
    if (!body) return;
    const gone = new Set((body.errors ?? []).filter(error => error.type === "NOT_FOUND").map(error => error.path?.[0]));
    batch.forEach((name, i) => {
      const repo = describe(body.data[`r${i}`]);
      if (repo) { found.set(repo.repo.toLowerCase(), repo); renamed.set(name.toLowerCase(), repo.repo.toLowerCase()); }
      else if (gone.has(`r${i}`)) missing.add(name.toLowerCase());
    });
  });
  return { missing, renamed };
}

// ---- The skills in one repository ----------------------------------------

const environment = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ASKPASS: "", GITHUB_TOKEN: "", GH_TOKEN: "" };
function git(folder, args, input) {
  const child = promisify(execFile)("git", ["-C", folder, ...args], { env: environment, encoding: "buffer", maxBuffer: 256 * 1024 * 1024, timeout: 120_000, killSignal: "SIGKILL", windowsHide: true });
  child.child.stdin.on("error", () => {});
  child.child.stdin.end(input ?? "");
  return child.then(result => result.stdout);
}

function parseBatch(output) {
  const files = new Map();
  for (let at = 0; at < output.length;) {
    const end = output.indexOf(10, at);
    if (end < 0) break;
    const [sha, type, size] = output.toString("utf8", at, end).split(" ");
    at = end + 1;
    if (type !== "blob") continue;
    if (Number(size) <= 400_000) files.set(sha, output.toString("utf8", at, at + Number(size)));
    at += Number(size) + 1;
  }
  return files;
}

/** Of one skill's copies in a repository, the plainest place. */
const plainness = file => (/(?:^|\/)(?:\.|_archive|archive|node_modules|vendor|dist|test|fixture)/i.test(file) ? 1000 : 0) + file.split("/").length * 10 + file.length / 100;

export async function readRepository(repo, old = [], origin = `https://github.com/${repo}.git`) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "skill-feed-"));
  try {
    await git(folder, ["init", "-q", "--bare"]);
    for (const [key, value] of [["remote.origin.url", origin], ["remote.origin.promisor", "true"], ["remote.origin.partialclonefilter", "blob:none"], ["gc.auto", "0"]]) await git(folder, ["config", key, value]);
    await git(folder, ["fetch", "-q", "--depth=1", "--filter=blob:none", "--no-tags", "origin", "HEAD"]);
    const listing = (await git(folder, ["ls-tree", "-r", "-z", "FETCH_HEAD"])).toString("utf8").split("\0");
    const files = listing.flatMap(line => {
      const match = line.match(/^100\d{3} blob ([0-9a-f]{40})\t([\s\S]+)$/);
      return match && /(?:^|\/)SKILL\.md$/i.test(match[2]) && match[2].length <= 300 && !/[\\\u0000-\u001f]/.test(match[2]) ? [{ sha: match[1], path: match[2] }] : [];
    }).sort((a, b) => plainness(a.path) - plainness(b.path)).slice(0, MAX_SKILLS_PER_REPOSITORY);
    const known = new Map(old.map(skill => [skill[1], skill]));
    const wanted = [...new Set(files.map(file => file.sha))].filter(sha => !known.has(sha));
    let texts = new Map();
    if (wanted.length) {
      const list = `${wanted.join("\n")}\n`;
      await git(folder, ["-c", "fetch.negotiationAlgorithm=noop", "fetch", "-q", "--no-tags", "--no-write-fetch-head", "--recurse-submodules=no", "--filter=blob:none", "--stdin", "origin"], list);
      texts = parseBatch(await git(folder, ["cat-file", "--batch"], list));
    }
    const seen = new Set(), skills = [];
    for (const file of files) {
      const before = known.get(file.sha);
      const manifest = before ? { name: before[2], description: before[3] } : parseManifest(texts.get(file.sha) ?? "");
      const name = manifest.name.slice(0, 200), description = manifest.description.slice(0, 500);
      if (!name || description.length < 15) continue;
      const key = `${name}\0${description}`.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      skills.push([file.path, file.sha, name, description]);
    }
    return skills;
  } finally { fs.rmSync(folder, { recursive: true, force: true, maxRetries: 3 }); }
}

/** Finds the skill an install count belongs to: by name, else by folder. */
export function matchSkill(skills, wanted, repo) {
  const target = slug(wanted);
  return skills.find(skill => slug(skill[2]) === target) ??
    skills.find(skill => slug(skill[0].split("/").at(-2) ?? repo.split("/")[1]) === target);
}

// ---- Putting it together --------------------------------------------------

export const readLines = file => fs.existsSync(file) ? zlib.gunzipSync(fs.readFileSync(file)).toString("utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];

export function publish(output, name, lines) {
  const bytes = zlib.gzipSync(lines.map(line => JSON.stringify(line)).join("\n"), { level: 9 });
  fs.writeFileSync(path.join(output, name), bytes);
  return { name, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
}

async function main([previousFolder, output]) {
  if (!token) throw new Error("GITHUB_TOKEN is needed.");
  const started = Date.now(), minutes = Number(process.env.SKILL_FEED_MINUTES) || 240, only = Number(process.env.SKILL_FEED_LIMIT) || Infinity;
  const deadline = started + minutes * 60_000;
  const say = text => console.log(`${Math.round((Date.now() - started) / 1000)}s ${text}`);
  const manifestFile = path.join(previousFolder, "manifest.json");
  const last = fs.existsSync(manifestFile) ? JSON.parse(fs.readFileSync(manifestFile, "utf8")) : null;
  const before = new Map((last ? readLines(path.join(previousFolder, last.full.name)) : []).map(entry => [entry.repo.toLowerCase(), entry]));
  if (last && !before.size) throw new Error("The previous list could not be read; not starting over.");

  const ranked = await rankedSkills();
  say(`${ranked.length} ranked skills`);
  if (ranked.length < 5000) throw new Error("The install ranking came back too short.");
  const found = new Map();
  const quick = only !== Infinity;
  const recently = today(started - 90 * DAY);
  const searches = [
    ...(quick ? TOPICS.slice(0, 1) : TOPICS).map(topic => [`topic:${topic}`, quick ? 2000 : 3]),
    // Popular but new, and popular in general, whatever they call themselves.
    ...(quick ? [] : [[`created:>=${recently}`, 100], ["", 2000]]),
  ];
  await each(searches, 5, ([terms, low]) => searchRepositories(terms, low, Infinity, found));
  say(`${found.size} repositories from GitHub search`);
  const sources = new Set(ranked.map(skill => skill.repo.toLowerCase()));
  const seeds = last ? [] : await datasetRepositories(quick ? 50_000 : 50);
  const unseen = [...new Set([...ranked.map(skill => skill.repo), ...[...before.values()].map(entry => entry.repo), ...seeds].map(name => name.toLowerCase()))].filter(name => !found.has(name));
  const { missing, renamed } = await lookUp(quick ? unseen.slice(0, 200) : unseen, found);
  say(`${found.size} repositories known, ${missing.size} gone`);

  const interest = new Map();
  for (const skill of ranked) {
    const name = renamed.get(skill.repo.toLowerCase()) ?? skill.repo.toLowerCase();
    interest.set(name, (interest.get(name) ?? 0) + skill.installs + 5 * skill.recent);
  }
  const listed = new Set([...sources].map(name => renamed.get(name) ?? name));
  const seeded = new Set(seeds.map(name => renamed.get(name.toLowerCase()) ?? name.toLowerCase()));
  const result = new Map(), queue = [];
  for (const [key, repo] of found) {
    const old = before.get(key);
    const reason = old || listed.has(key) || seeded.has(key) || repo.places;
    if (!reason || (repo.fork && !listed.has(key))) continue;
    const history = [...(old?.history ?? []).filter(([day]) => day !== today(started)), [today(started), repo.stars]].slice(-HISTORY_DAYS);
    const entry = { repo: repo.repo, stars: repo.stars, created: repo.created, commit: repo.commit, places: repo.places, history, read: old?.read ?? "", skills: old?.skills ?? [] };
    // Skills outside the usual places are looked for again once a week.
    const stale = !old || old.places !== repo.places || (old.commit !== repo.commit && (!repo.places || started - Date.parse(old.read) >= 7 * DAY));
    if (stale) queue.push({ key, entry, old, weight: Math.log10(1 + (interest.get(key) ?? 0)) * 2 + Math.log10(1 + repo.stars) + (old ? 0 : 1) });
    else result.set(key, entry);
  }
  // Most wanted first: if time runs out, the tail waits for tomorrow.
  queue.sort((a, b) => b.weight - a.weight);
  const work = queue.slice(0, only);
  say(`${work.length} repositories to read`);
  let failed = 0, done = 0;
  const reached = await each(work, Number(process.env.SKILL_FEED_WIDTH) || 24, async ({ key, entry, old }) => {
    try {
      entry.skills = await readRepository(entry.repo, entry.skills);
      entry.read = today(started);
      result.set(key, entry);
    } catch (error) {
      failed += 1;
      if (failed <= 5) console.warn(`${entry.repo}: ${String(error?.stderr || error?.message || error).trim().slice(0, 200)}`);
      if (old) result.set(key, { ...old, stars: entry.stars, history: entry.history });
    }
    if (++done % 1000 === 0) say(`${done} read, ${failed} failed`);
  }, deadline);
  for (const { key, entry, old } of work.slice(reached)) if (old) result.set(key, { ...old, stars: entry.stars, history: entry.history });
  // A failed lookup is not a disappearance: keep what was known.
  for (const [key, old] of before) if (!result.has(key) && !found.has(key) && !missing.has(key) && !renamed.has(key)) result.set(key, old);
  say(`${done} read, ${failed} failed, ${work.length - reached} left for tomorrow`);
  if (work.length > 200 && failed > done / 3) throw new Error("Too many repositories could not be read.");

  const full = [...result.values()].filter(entry => entry.skills.length).sort((a, b) => a.repo.localeCompare(b.repo));
  const count = full.reduce((sum, entry) => sum + entry.skills.length, 0);
  if (last && count < last.skills * 0.8) throw new Error(`Only ${count} skills, down from ${last.skills}; not publishing.`);

  const installs = new Map();
  let reachable = 0, covered = 0;
  const top = [...ranked].sort((a, b) => b.installs - a.installs).slice(0, 1000), missed = [];
  const topSet = new Set(top);
  for (const skill of ranked) {
    const key = renamed.get(skill.repo.toLowerCase()) ?? skill.repo.toLowerCase();
    const entry = result.get(key), hit = entry && matchSkill(entry.skills, skill.slug, entry.repo);
    if (hit) {
      const counts = installs.get(key) ?? new Map();
      const now = counts.get(hit[0]) ?? [0, 0];
      counts.set(hit[0], [Math.max(now[0], skill.installs), Math.max(now[1], skill.recent)]);
      installs.set(key, counts);
    }
    if (topSet.has(skill) && entry && !missing.has(key)) { reachable += 1; if (hit) covered += 1; else missed.push(`${skill.repo}/${skill.slug}`); }
  }
  const popular = full.map(entry => {
    const key = entry.repo.toLowerCase(), gained = weeklyStars(entry.history, entry.stars, entry.created, started);
    const counts = installs.get(key) ?? new Map();
    const hot = hotness({ gained, recentInstalls: 0, stars: entry.stars });
    return [entry.repo, entry.stars, hot, [...counts].map(([file, [total, recent]]) => [file, total, hotness({ gained, recentInstalls: recent, stars: entry.stars })])];
  });

  // What a Breadboard that already has yesterday's list needs.
  const same = (a, b) => a && a.length === b.length && a.every((skill, i) => skill[0] === b[i][0] && skill[1] === b[i][1]);
  const slim = entry => ({ repo: entry.repo, stars: entry.stars, skills: entry.skills });
  const changed = full.filter(entry => !same(before.get(entry.repo.toLowerCase())?.skills, entry.skills)).map(slim);
  const kept = new Set(full.map(entry => entry.repo.toLowerCase()));
  const gone = [...before.values()].filter(entry => entry.skills.length && !kept.has(entry.repo.toLowerCase())).map(entry => entry.repo);
  const sequence = (last?.sequence ?? 0) + 1;
  fs.mkdirSync(output, { recursive: true });
  const manifest = {
    version: 1, sequence, date: new Date(started).toISOString(), repositories: full.length, skills: count,
    coverage: { reachable, covered, unreachable: top.length - reachable },
    full: publish(output, `full-${sequence}.jsonl.gz`, full),
    popular: publish(output, `popular-${sequence}.jsonl.gz`, popular),
    changes: [...(last?.changes ?? []), { sequence, ...publish(output, `changes-${sequence}.jsonl.gz`, [...changed, ...(gone.length ? [{ gone }] : [])]) }].slice(-KEEP_CHANGES),
  };
  fs.writeFileSync(path.join(output, "manifest.json"), JSON.stringify(manifest, null, 1));
  say(`${full.length} repositories, ${count} skills, ${changed.length} changed, ${gone.length} gone`);
  say(`Top 1,000 by installs: ${covered} of ${reachable} in repositories that still exist are listed. No longer there under that name: ${missed.slice(0, 15).join(", ") || "none"}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main(process.argv.slice(2));
