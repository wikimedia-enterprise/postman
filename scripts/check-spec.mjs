// Checks the collection against the Wikimedia Enterprise OpenAPI definition:
// every operation is covered, every request is a real operation on the right
// server, every API reference link points at its own operation, and the
// collection's version matches the spec's.
//
//   npm run check                     # the published spec on enterprise.wikimedia.com
//   npm run check -- --spec <file>    # a local wme-api.yaml, such as a release tag's
//
// Exit codes: 0 match, 1 the collection and the spec disagree, 2 the check
// could not run, 3 the spec is a different version from the collection (the
// published spec lags a new release tag until the site ships it).

import { readFileSync } from "node:fs";
import { load as parseYaml } from "js-yaml";

const COLLECTION = "wikimedia-enterprise-apis.postman_collection.json";
const README = "README.md";
const PUBLISHED_SPEC = "https://enterprise.wikimedia.com/docs/api/wme-api.yaml";
const REFERENCE = "https://enterprise.wikimedia.com/docs/api/";
const METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace", "query"];
const ALSO_GET = "Also available as `GET`";

async function loadSpec(source) {
  if (/^https?:\/\//.test(source)) {
    const res = await fetch(source);
    if (!res.ok) throw new Error(`GET ${source}: ${res.status}`);
    return parseYaml(await res.text());
  }
  return parseYaml(readFileSync(source, "utf8"));
}

function specOperations(spec) {
  const ops = [];
  const topServer = spec.servers?.[0]?.url;
  for (const [path, item] of Object.entries(spec.paths ?? {})) {
    for (const method of METHODS) {
      const op = item[method];
      if (!op) continue;
      const server = op.servers?.[0]?.url ?? item.servers?.[0]?.url ?? topServer;
      ops.push({
        key: `${method.toUpperCase()} ${server}${path}`,
        method: method.toUpperCase(),
        server,
        path,
        segments: path.split("/").filter(Boolean),
        tag: op.tags?.[0],
      });
    }
  }
  return ops;
}

function collectionRequests(items, folders = []) {
  const out = [];
  for (const item of items) {
    if (item.item) out.push(...collectionRequests(item.item, [...folders, item.name]));
    else out.push({ name: [...folders, item.name].join(" > "), request: item.request });
  }
  return out;
}

const isParam = (s) => /^\{[^{}]+\}$/.test(s);
const isVariable = (s) => /^\{\{[^{}]+\}\}$/.test(s);

// A spec {param} takes a {{variable}} or a literal value; a spec literal takes
// only itself. Of several matches, the one with the most literal segments wins,
// so /v2/snapshots/wikidata is the Wikidata list, not a snapshot named "wikidata".
function matchOperation(ops, method, server, segments) {
  let best = null;
  let bestLiterals = -1;
  for (const op of ops) {
    if (op.method !== method || op.server !== server || op.segments.length !== segments.length) continue;
    let literals = 0;
    const ok = op.segments.every((s, i) => {
      if (isParam(s)) return true;
      literals++;
      return s === segments[i];
    });
    if (ok && literals > bestLiterals) [best, bestLiterals] = [op, literals];
  }
  return best;
}

function parseArgs(argv) {
  const i = argv.indexOf("--spec");
  if (i === -1) return { spec: PUBLISHED_SPEC };
  if (!argv[i + 1]) throw new Error("--spec needs a file path or URL");
  return { spec: argv[i + 1] };
}

async function main() {
  const { spec: source } = parseArgs(process.argv.slice(2));
  const spec = await loadSpec(source);
  const collection = JSON.parse(readFileSync(COLLECTION, "utf8"));
  const ops = specOperations(spec);
  const problems = [];

  const servers = new Set((spec.servers ?? []).map((s) => s.url));
  const variables = Object.fromEntries((collection.variable ?? []).map((v) => [v.key, v.value]));
  for (const [key, value] of Object.entries(variables)) {
    if (key.endsWith("_server") && !servers.has(value)) {
      problems.push(`Variable ${key} is ${value}, which is not a server in the spec.`);
    }
  }

  const covered = new Set();
  const requests = collectionRequests(collection.item);
  for (const { name, request } of requests) {
    const raw = (typeof request.url === "string" ? request.url : request.url?.raw ?? "").split("?")[0];
    const [, hostVar, rest = ""] = raw.match(/^\{\{(\w+)\}\}(.*)$/) ?? [];
    const server = variables[hostVar];
    if (!server) {
      problems.push(`${name}: the URL ${raw} does not start with a server variable.`);
      continue;
    }
    const segments = rest.split("/").filter(Boolean);
    const op = matchOperation(ops, request.method, server, segments);
    if (!op) {
      const other = ops.filter((o) => o.server === server && matchOperation([o], o.method, server, segments));
      const hint = other.length ? ` The spec has ${other.map((o) => o.method).join(", ")} for that path.` : "";
      problems.push(`${name}: ${request.method} ${raw} is not an operation in the spec.${hint}`);
      continue;
    }
    covered.add(op.key);

    const description = request.description ?? "";
    if (request.method === "POST" && description.includes(ALSO_GET)) {
      const get = ops.find((o) => o.method === "GET" && o.server === op.server && o.path === op.path);
      if (get) covered.add(get.key);
      else problems.push(`${name}: says it is also available as GET, but the spec has no GET ${op.path}.`);
    }

    const expected = `${REFERENCE}#tag/${op.tag}/${op.method}${op.path}`;
    const links = description.match(/https:\/\/enterprise\.wikimedia\.com\/docs\/api\/#[^\s)\]]*/g) ?? [];
    if (!links.length) problems.push(`${name}: no API reference link; expected ${expected}`);
    for (const link of links) {
      if (link !== expected) problems.push(`${name}: API reference link ${link} should be ${expected}`);
    }
  }

  const missing = ops.filter((o) => !covered.has(o.key));
  for (const op of missing) {
    problems.push(`Missing: ${op.method} ${op.path} (${op.server}) has no request.`);
  }

  const specVersion = String(spec.info?.version ?? "");
  const collectionVersion = String(collection.info?.version ?? "").split("+")[0];
  const sameVersion = specVersion === collectionVersion;
  if (sameVersion) {
    const phrase = `version ${specVersion} of the API`;
    if (!collection.info?.description?.includes(phrase)) problems.push(`The collection overview does not say "${phrase}".`);
    if (!readFileSync(README, "utf8").includes(phrase)) problems.push(`${README} does not say "${phrase}".`);
  }

  console.log(`Spec ${specVersion} from ${source}: ${ops.length} operations.`);
  console.log(`Collection ${collection.info?.version}: ${requests.length} requests, ${covered.size} operations covered.`);
  for (const p of problems) console.log(`- ${p}`);

  if (!sameVersion) {
    console.log(`\nThe collection is version ${collectionVersion} but this spec is ${specVersion}. Compare against the matching spec with --spec.`);
    process.exit(3);
  }
  if (problems.length) {
    console.log(`\n${problems.length} problem(s).`);
    process.exit(1);
  }
  console.log("\nThe collection matches the spec.");
}

main().catch((err) => {
  console.error(err.message);
  process.exit(2);
});
