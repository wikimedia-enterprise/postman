// Compares the collection file with the public Postman collection and, with
// --send, updates the public collection to match the file.
//
//   npm run compare                                   # compare only
//   node scripts/postman-publish.mjs --send           # update, then compare again
//   ... --collection <uid>   another collection, such as a scratch copy for a test run
//   ... --file <path>        another collection file
//
// Reading needs POSTMAN_API_KEY, or POSTMAN_ACCESS_KEY (the collection's
// read-only access key, from Share > Share via API in Postman). --send needs
// POSTMAN_API_KEY.
//
// The file carries no IDs. Before an update, the live IDs of folders, requests
// and saved responses are copied onto a temporary copy of the file, matched by
// folder path and name, so they stay the same and forks keep syncing. Postman
// gives a new ID to anything it can't match, so a renamed item reaches forks
// as removed and re-added.
//
// Exit codes: 0 done, 1 the live collection still differs from the file after
// an update, 2 the script could not run.

import { readFileSync, appendFileSync } from "node:fs";

const PUBLIC_UID = "60342237-46982cbe-403d-45bd-96aa-b85f51274766";
const API = "https://api.postman.com/collections";
const IGNORED = new Set(["id", "_postman_id", "_exporter_id", "uid", "createdAt", "updatedAt", "responseTime"]);

const args = process.argv.slice(2);
const option = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const send = args.includes("--send");
const uid = option("--collection") || PUBLIC_UID;
const file = option("--file") || "wikimedia-enterprise-apis.postman_collection.json";
const apiKey = process.env.POSTMAN_API_KEY;
const accessKey = process.env.POSTMAN_ACCESS_KEY;

const out = [];
const say = (line = "") => {
  out.push(line);
  console.log(line);
};
const flush = () => {
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, out.join("\n") + "\n");
  out.length = 0;
};
const fail = (message) => {
  say(`**Stopped:** ${message}`);
  flush();
  process.exit(2);
};

if (!/^\d+-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(uid)) fail(`--collection takes a collection uid (owner id, hyphen, collection id), not "${uid}".`);
if (!apiKey && !accessKey) fail("set POSTMAN_API_KEY, or POSTMAN_ACCESS_KEY to only compare.");
if (send && !apiKey) fail("--send needs POSTMAN_API_KEY.");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(method, body) {
  const url = apiKey ? `${API}/${uid}` : `${API}/${uid}?access_key=${encodeURIComponent(accessKey)}`;
  const headers = { "content-type": "application/json" };
  if (apiKey) headers["x-api-key"] = apiKey;
  for (let attempt = 1; ; attempt++) {
    let res;
    try {
      res = await fetch(url, { method, headers, body: body ? JSON.stringify(body) : undefined });
    } catch (err) {
      if (attempt < 3) { await sleep(attempt * 5000); continue; }
      throw new Error(`${method} failed: ${err.message}`);
    }
    if (res.headers.get("cf-mitigated") === "challenge") {
      throw new Error(
        `Cloudflare blocked the ${method} with a challenge page (cf-ray ${res.headers.get("cf-ray")}), so it never reached Postman. ` +
          "It has happened before on text with a backtick directly before `curl <url>`: tag such code fences `bash`.",
      );
    }
    const text = await res.text();
    if (res.status >= 500 && attempt < 3) { await sleep(attempt * 5000); continue; }
    if (!res.ok) {
      let hint = "";
      if ((res.status === 401 || res.status === 403) && !apiKey) {
        hint = " Collection access keys expire after 60 days without use: generate a new one (Share > Share via API) and replace POSTMAN_ACCESS_KEY.";
      }
      throw new Error(`${method} ${res.status}: ${text.slice(0, 300)}${hint}`);
    }
    return JSON.parse(text);
  }
}

// Sorted keys, no IDs or timestamps, no nulls: two copies of the same content
// give the same string whatever Postman adds or reorders.
function normal(value) {
  if (Array.isArray(value)) return value.map(normal);
  if (value && typeof value === "object") {
    const o = {};
    for (const k of Object.keys(value).sort()) {
      if (IGNORED.has(k) || value[k] === null || value[k] === undefined) continue;
      o[k] = normal(value[k]);
    }
    return o;
  }
  return value;
}
const same = (a, b) => JSON.stringify(normal(a ?? null)) === JSON.stringify(normal(b ?? null));

// One entry per folder, request and saved response, keyed by folder path and name.
function index(collection, side) {
  const entries = new Map();
  const add = (key, entry) => {
    if (entries.has(key)) fail(`two items in the ${side} are both "${key}", so their IDs can't be matched. Rename one.`);
    entries.set(key, entry);
  };
  const walk = (items, path) => {
    for (const it of items ?? []) {
      const key = `${path}/${it.name}`;
      if (it.item) {
        const { item, ...folder } = it;
        add(key, { kind: "folder", node: it, content: folder });
        walk(it.item, key);
      } else {
        const { response, ...request } = it;
        add(key, { kind: "request", node: it, content: request });
        for (const r of response ?? []) add(`${key} > ${r.name}`, { kind: "example", node: r, content: r });
      }
    }
  };
  walk(collection.item, "");
  return entries;
}

const top = (c) => ({ name: c.info?.name, description: c.info?.description, auth: c.auth, event: c.event, variable: c.variable });
const parent = (key) => key.slice(0, key.lastIndexOf("/"));

function compare(file, live) {
  const a = index(file, "file");
  const b = index(live, "live collection");
  const lines = [];
  for (const part of ["name", "description", "auth", "event", "variable"]) {
    if (!same(top(file)[part], top(live)[part])) {
      const label = { description: "overview", event: "scripts", variable: "variables" }[part] ?? part;
      lines.push(`- Changed: collection ${label}`);
    }
  }
  const added = [...a.keys()].filter((k) => !b.has(k));
  const removed = [...b.keys()].filter((k) => !a.has(k));
  for (const k of added) lines.push(`- Added ${a.get(k).kind}: ${k}`);
  for (const k of removed) lines.push(`- Removed ${b.get(k).kind}: ${k}`);
  for (const [k, entry] of a) {
    if (!b.has(k) || same(entry.content, b.get(k).content)) continue;
    const parts = Object.keys({ ...entry.content, ...b.get(k).content }).filter((p) => !IGNORED.has(p) && !same(entry.content[p], b.get(k).content[p]));
    lines.push(`- Changed ${entry.kind}: ${k} (${parts.join(", ")})`);
  }
  const renames = removed.filter((r) => added.some((n) => parent(n) === parent(r) && a.get(n).kind === b.get(r).kind));
  return { lines, added, removed, renames, a, b };
}

function report(title, diff) {
  say(`### ${title}`);
  say();
  if (diff.lines.length === 0) say("No differences: the live collection matches the file.");
  else for (const l of diff.lines) say(l);
  if (diff.renames.length) {
    say();
    say(`**Check:** ${diff.renames.length} removed item(s) sit next to an added item of the same kind. ` +
      "If that is a rename, the item gets a new ID and reaches forks as removed and re-added.");
  }
  say();
}

try {
  const local = JSON.parse(readFileSync(file, "utf8"));
  const target = uid === PUBLIC_UID ? "the public collection" : `collection ${uid}`;
  const live = (await call("GET")).collection;
  const before = compare(local, live);
  report(`${file} compared with ${target}`, before);

  if (!send) {
    flush();
    process.exit(0);
  }

  let matched = 0;
  for (const [k, entry] of before.a) {
    const id = before.b.get(k)?.node.id;
    if (id) { entry.node.id = id; matched++; }
  }
  delete local.info._postman_id;
  delete local.info._exporter_id;
  say(`Kept ${matched} live IDs; ${before.added.length} new item(s) get new IDs and ${before.removed.length} live item(s) are removed.`);

  await call("PUT", { collection: local });
  const after = compare(local, (await call("GET")).collection);
  report(`After the update: ${target}`, after);
  flush();
  process.exit(after.lines.length ? 1 : 0);
} catch (err) {
  fail(err.message);
}
