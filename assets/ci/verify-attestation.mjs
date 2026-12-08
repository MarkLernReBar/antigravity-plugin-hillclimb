#!/usr/bin/env node
/**
 * Zero-dependency CI gate verifying Hill Climb HMAC-SHA256 signed attestations (hc-attest/1).
 *
 * Usage:
 *   node verify-attestation.mjs --attestation <file> --commit <sha> [--key-env HILLCLIMB_ATTEST_KEY] [--require-holdout] [--json]
 *   node verify-attestation.mjs --attestation <file> --verify-tree [--repo <dir>] [--commit <ref>] [--key-env HILLCLIMB_ATTEST_KEY] [--require-holdout] [--json]
 */

import { execFileSync } from "node:child_process";
import { createHmac, timingSafeEqual } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";

function parseArgs(argv) {
  const out = {
    attestation: null,
    commit: null,
    verifyTree: false,
    repo: process.cwd(),
    keyEnv: "HILLCLIMB_ATTEST_KEY",
    requireHoldout: false,
    json: false,
    argErrors: [],
  };
  const VALUE_FLAGS = {
    "--attestation": "attestation",
    "--commit": "commit",
    "--repo": "repo",
    "--key-env": "keyEnv",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    const eqIdx = raw.startsWith("--") ? raw.indexOf("=") : -1;
    const flag = eqIdx > 0 ? raw.slice(0, eqIdx) : raw;
    const inlineVal = eqIdx > 0 ? raw.slice(eqIdx + 1) : null;
    if (flag === "--verify-tree" && inlineVal === null) {
      out.verifyTree = true;
    } else if (flag === "--require-holdout" && inlineVal === null) {
      out.requireHoldout = true;
    } else if (flag === "--json" && inlineVal === null) {
      out.json = true;
    } else if (Object.prototype.hasOwnProperty.call(VALUE_FLAGS, flag)) {
      const val = inlineVal !== null ? inlineVal : argv[i + 1];
      if (inlineVal === null) i += 1;
      if (val === undefined || val === "" || (inlineVal === null && val.startsWith("--"))) {
        out.argErrors.push(`Missing value for ${flag}`);
      } else {
        out[VALUE_FLAGS[flag]] = val;
      }
    } else {
      out.argErrors.push(`Unknown argument: ${raw}`);
    }
  }
  return out;
}

function computeContentTreeSha(repoDir, attestationPath, ref = "HEAD", signedAttestationPath = null) {
  const realRepo = realpathSync(resolve(repoDir));
  const realAtt = realpathSync(resolve(attestationPath));
  const rel = relative(realRepo, realAtt).split(sep).join("/");
  const excludes = new Set();
  if (rel && !rel.startsWith("..") && !rel.startsWith(".git/")) {
    excludes.add(rel);
  }
  if (typeof signedAttestationPath === "string" && signedAttestationPath.trim()) {
    const cleanSigned = signedAttestationPath.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
    if (cleanSigned && !cleanSigned.startsWith("..") && !cleanSigned.startsWith(".git/")) {
      // Only exclude signedAttestationPath when verifying the in-repo file itself,
      // OR when the committed blob at cleanSigned matches the verified attestation bytes
      // (or does not exist in ref). Prevents malicious file injection at doc.attestation_path.
      let allowExclude = rel === cleanSigned;
      if (!allowExclude) {
        try {
          const committedBlob = execFileSync("git", ["show", `${ref}:${cleanSigned}`], {
            cwd: realRepo,
            stdio: ["ignore", "pipe", "pipe"],
          });
          const localBlob = readFileSync(realAtt);
          allowExclude = committedBlob.equals(localBlob);
        } catch {
          // Path not present in ref -> safe to ignore
          allowExclude = true;
        }
      }
      if (allowExclude) {
        excludes.add(cleanSigned);
      }
    }
  }
  const tmp = mkdtempSync(join(tmpdir(), "hc-verify-tree-"));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: join(tmp, "index") };
    execFileSync("git", ["read-tree", ref], { cwd: realRepo, env, stdio: ["ignore", "pipe", "pipe"] });
    for (const ex of excludes) {
      execFileSync("git", ["update-index", "--force-remove", "--", ex], {
        cwd: realRepo,
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
    }
    return execFileSync("git", ["write-tree"], { cwd: realRepo, env, encoding: "utf8" }).trim();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function canonicalValue(val) {
  if (val === null || typeof val !== "object") {
    return JSON.stringify(val);
  }
  if (Array.isArray(val)) {
    return "[" + val.map((item) => canonicalValue(item)).join(",") + "]";
  }
  const keys = Object.keys(val).sort();
  return "{" + keys.map((k) => `${JSON.stringify(k)}:${canonicalValue(val[k])}`).join(",") + "}";
}

function canonicalPayload(doc) {
  const unsigned = {};
  for (const [k, v] of Object.entries(doc)) {
    if (k !== "sig") unsigned[k] = v;
  }
  return canonicalValue(unsigned);
}

function fail(reasons, asJson) {
  if (asJson) {
    console.log(JSON.stringify({ valid: false, reasons }, null, 2));
  } else {
    console.error("Attestation verification FAILED:");
    for (const r of reasons) console.error(`  - ${r}`);
  }
  process.exit(1);
}

const args = parseArgs(process.argv.slice(2));
if (args.argErrors.length > 0) {
  fail(args.argErrors, args.json);
}
if (!args.attestation || (!args.commit && !args.verifyTree)) {
  fail(["--attestation <file> and either --commit <sha> or --verify-tree are required"], args.json);
}

const key = process.env[args.keyEnv];
if (!key || !key.trim()) {
  fail([`Signing key environment variable ${args.keyEnv} is not set`], args.json);
}

const repoCandidate = resolve(args.repo, args.attestation);
const attPath = existsSync(repoCandidate) ? repoCandidate : resolve(args.attestation);

let doc;
try {
  doc = JSON.parse(readFileSync(attPath, "utf8"));
} catch (err) {
  fail([`Failed to read attestation JSON: ${err instanceof Error ? err.message : String(err)}`], args.json);
}

const reasons = [];
if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
  reasons.push("Attestation payload must be a JSON object");
} else {
  if (doc.schema !== "hc-attest/1") {
    reasons.push(`Unsupported attestation schema: ${String(doc.schema)}`);
  }
  if (typeof doc.sig !== "string" || !/^[0-9a-f]{64}$/i.test(doc.sig)) {
    reasons.push("Missing or malformed HMAC-SHA256 signature");
  } else {
    const expected = createHmac("sha256", Buffer.from(key.trim(), "utf8"))
      .update(canonicalPayload(doc), "utf8")
      .digest("hex");
    const gotBuf = Buffer.from(doc.sig.toLowerCase(), "hex");
    const expBuf = Buffer.from(expected, "hex");
    if (gotBuf.length !== expBuf.length || !timingSafeEqual(gotBuf, expBuf)) {
      reasons.push("HMAC-SHA256 signature mismatch (payload tampered or wrong signing key)");
    }
  }
  if (args.verifyTree) {
    if (typeof doc.content_tree_sha !== "string" || !/^[0-9a-f]{40}$/i.test(doc.content_tree_sha)) {
      reasons.push("Attestation missing signed content_tree_sha required for --verify-tree");
    } else {
      try {
        const ref = args.commit || "HEAD";
        const actualTree = computeContentTreeSha(args.repo, attPath, ref, doc.attestation_path ?? null);
        if (typeof doc.attestation_path === "string" && doc.attestation_path.trim()) {
          const absRepo = realpathSync(resolve(args.repo));
          const absAtt = realpathSync(attPath);
          const relAtt = relative(absRepo, absAtt).replace(/\\/g, "/");
          const expectedRel = doc.attestation_path.replace(/\\/g, "/").replace(/^\.\//, "");
          if (relAtt && !relAtt.startsWith("..") && relAtt !== expectedRel) {
            reasons.push(`Attestation path mismatch: signed for ${expectedRel}, verified at ${relAtt}`);
          }
        }
        if (actualTree.toLowerCase() !== doc.content_tree_sha.toLowerCase()) {
          reasons.push(
            `Content tree mismatch: signed content_tree_sha=${doc.content_tree_sha.slice(0, 12)} != actual ${actualTree.slice(0, 12)} (code changed after signing)`,
          );
        }
      } catch (err) {
        reasons.push(`Failed to compute repository content tree: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  } else if (doc.commit_sha !== args.commit) {
    reasons.push(`Commit mismatch: attestation is for ${String(doc.commit_sha)}, expected ${args.commit}`);
  }
  if (doc.strict_audit_clean !== true) {
    reasons.push(`Strict audit not clean (findings=${String(doc.audit_findings_count ?? "unknown")})`);
  }
  if (args.requireHoldout) {
    if (typeof doc.holdout_score !== "number" || !Number.isFinite(doc.holdout_score)) {
      reasons.push("Missing blind holdout score (--require-holdout)");
    }
    if (typeof doc.kept_since_holdout !== "number" || doc.kept_since_holdout !== 0) {
      reasons.push(`Blind holdout is stale (${String(doc.kept_since_holdout)} kept step(s) since last holdout)`);
    }
    if (doc.holdout_target !== null && doc.holdout_target !== undefined && doc.holdout_target_met !== true) {
      reasons.push(`Blind holdout target not met (${String(doc.holdout_score)} vs ${String(doc.holdout_target)})`);
    }
  }
}

if (reasons.length > 0) {
  fail(reasons, args.json);
}

const okReport = {
  valid: true,
  schema: doc.schema,
  climb: doc.climb,
  commit_sha: doc.commit_sha,
  content_tree_sha: doc.content_tree_sha ?? null,
  verified_mode: args.verifyTree ? "content-tree" : "commit",
  best_score: doc.best_score,
  holdout_score: doc.holdout_score ?? null,
  strict_audit_clean: doc.strict_audit_clean,
};
if (args.json) {
  console.log(JSON.stringify(okReport, null, 2));
} else {
  console.log(
    `Attestation VERIFIED (${okReport.verified_mode}): climb=${doc.climb} commit=${String(doc.commit_sha).slice(0, 8)} ` +
      `best=${doc.best_score} holdout=${doc.holdout_score ?? "n/a"} audit=clean`,
  );
}
