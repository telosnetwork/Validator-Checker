import { createHash } from "node:crypto";
import validationRefresh from "./validation-refresh.js";

const repository = "telosnetwork/Validator-Checker";
const mainBranchUrl = `https://api.github.com/repos/${repository}/branches/main`;
const feedUrl = "https://validators.telos.net/validation/latest.json";
const refreshAgeMs = 45 * 60 * 1000;
const signingFreeInputs = {
  ".github/workflows/validate.yml": "a24167a1ca380f988188944fda7771f32413eec6900c3cd869f1a95c121255a9",
  "scripts/validate_bps.py": "1e0668378aef16d93006400e42f88e4aa75f866bf3637462111955f14a210b1b",
  "scripts/generate_ifchecker_snapshot.js": "16474f47b8a713f2cd1c170c5ad9cd1bfce63ac27e5a13d2fb11e9d7da601411",
  "ifchecker-api.js": "0e8bf341674d8b25717805d34d325570eda7d9228e1502011c728c3f8ab52688",
};

export const config = { schedule: "3,13,23,33,43,53 * * * *" };

async function readBytes(url, contentType) {
  const response = await fetch(url, {
    redirect: "error",
    signal: AbortSignal.timeout(4500),
    headers: { "cache-control": "no-cache", "user-agent": "TelosValidatorFeedFallback/1.0" },
  });
  if (response.status !== 200 ||
      (contentType && response.headers.get("content-type")?.split(";")[0] !== contentType)) {
    throw new Error("unexpected read response");
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > 1024 * 1024) throw new Error("oversize read response");
  return bytes;
}

async function readMainHead() {
  const branch = JSON.parse(await readBytes(mainBranchUrl, "application/json"));
  const head = branch.commit?.sha;
  if (typeof head !== "string" || !/^[a-f0-9]{40}$/.test(head)) {
    throw new Error("invalid main branch");
  }
  return head;
}

async function checkAndRefresh() {
  const servedFeed = await readBytes(feedUrl, "application/json");
  const { generatedAt, totalProducers, producers } = JSON.parse(servedFeed);
  const age = Date.now() - Date.parse(generatedAt);
  if (typeof generatedAt !== "string" || !Number.isFinite(age) || age < 0 ||
      !Array.isArray(producers) || producers.length === 0 || producers.length !== totalProducers ||
      !producers.some((producer) => typeof producer?.apiVerified === "boolean") ||
      !producers.some((producer) => typeof producer?.apiVerifiedTestNet === "boolean")) {
    return "invalid-publication";
  }
  if (age < refreshAgeMs) return "publication-fresh";

  // The manual handler also supports other deployments. Only this target has reviewed inputs.
  const configuredRepo = process.env.VALIDATION_REPOSITORY || process.env.GITHUB_REPOSITORY || repository;
  if (configuredRepo !== repository || (process.env.VALIDATION_WORKFLOW_ID || "validate.yml") !== "validate.yml" ||
      (process.env.VALIDATION_WORKFLOW_REF || "main") !== "main") {
    return "unexpected-dispatch-target";
  }

  const head = await readMainHead();
  const raw = `https://raw.githubusercontent.com/${repository}/${head}`;
  const repositoryFeed = await readBytes(`${raw}/validation/latest.json`);
  if (!servedFeed.equals(repositoryFeed)) return "publication-differs-from-main";

  // Restoring freshness must use the reviewed workflow_dispatch branch with the benchmark key empty.
  const inputsMatch = await Promise.all(Object.entries(signingFreeInputs).map(async ([path, expected]) =>
    createHash("sha256").update(await readBytes(`${raw}/${path}`)).digest("hex") === expected
  ));
  if (!inputsMatch.every(Boolean)) return "unreviewed-workflow-input";
  if (await readMainHead() !== head) return "main-changed-during-check";

  // Reuse the existing active-run check, cooldown and dispatch credential.
  const result = await validationRefresh.handler({ httpMethod: "POST" });
  if (result.statusCode >= 400) throw new Error("refresh handler rejected request");
  const { message, status } = JSON.parse(result.body);
  if (message === "Validation refresh queued.") return "refresh-requested";
  if (message === "A validation refresh is already running.") return "already-running";
  if (status === "recent") return "recent-success";
  throw new Error("unexpected refresh handler response");
}

export default async function validatorFeedFallback() {
  try {
    console.info("validator-feed-fallback", await checkAndRefresh());
    return new Response(null, { status: 204 });
  } catch {
    console.error("validator-feed-fallback", "refresh-check-failed");
    return new Response(null, { status: 502 });
  }
}
