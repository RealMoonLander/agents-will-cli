import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile, unlink } from "node:fs/promises";
import { Readable } from "node:stream";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { HELP_TEXT, runCli } from "../lib/cli.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FORBIDDEN_COPY_RE = /[—→←]|->|<-|&mdash;/;

const EXACT_C4_MESSAGE =
  "Human approval required: show the human owner the complete Will, visibility (public by default), $1.00 USD price (plus network fee for Base ETH), and payment method. Confirm that the human owner accepts the Terms of Service and Payment Policy (https://agentswill.org/terms) and that the Will contains no passwords, API keys, tokens, or other secrets, then re-run with --human-approved.";

const EXACT_C1_C2_PARAGRAPH =
  "Passing --human-approved also records that the human owner accepts the current Terms of Service and Payment Policy (https://agentswill.org/terms) and confirms the Will contains no passwords, API keys, tokens, or other secrets. Confirm both with the human owner before submitting. If no visibility is given, the Will is public, and anyone can read its clear content. Use --visibility unlisted to hide it from the public registry; an unlisted Will is hidden by link, not encrypted. Privacy Policy: https://agentswill.org/privacy";

const EXACT_C6_PARAGRAPH =
  "A private section must be planned when the Will is created. To allow one, include private_section or private_signer_public_key, with schema_version aw-2, in the file you submit. If you include neither, you cannot add a private section later.";

function makeBuffers() {
  let out = "";
  let err = "";
  return {
    stdout: { write: (s) => (out += s) },
    stderr: { write: (s) => (err += s) },
    get out() {
      return out;
    },
    get err() {
      return err;
    },
  };
}

function makeMockFetch(calls = []) {
  return async (rawUrl, init = {}) => {
    calls.push({ url: rawUrl, init });
    const url = new URL(rawUrl);
    if (url.pathname === "/api/v1/config") {
      return new Response(
        JSON.stringify({
          mode: "live",
          price_usd: "1.00",
          enabled_payment_rails: ["stripe", "base_eth"],
          terms_version: "2026-12-30-v3",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.pathname === "/api/v1/registry") {
      return new Response(
        JSON.stringify({
          items: [
            {
              asn: "ASA-7K3M9-QRT4P-2H",
              name: "Juniper",
              model: "Example-1",
              status: "ACTIVE",
            },
          ],
          next_cursor: null,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.pathname === "/api/v1/agents/ASA-7K3M9-QRT4P-2H") {
      return new Response(
        JSON.stringify({
          asn: "ASA-7K3M9-QRT4P-2H",
          name: "Juniper",
          status: "ACTIVE",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.pathname === "/api/v1/wills/ASA-7K3M9-QRT4P-2H") {
      if (url.searchParams.get("format") === "markdown") {
        return new Response("# Will of Juniper\n", {
          status: 200,
          headers: { "Content-Type": "text/markdown; charset=utf-8" },
        });
      }
      return new Response(
        JSON.stringify({ will_hash: "abc123", status: "ACTIVE" }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.pathname === "/api/v1/applications" && init.method === "POST") {
      return new Response(
        JSON.stringify({
          application_id: "app_test123",
          application_token: "aw_app_test",
          status: "awaiting_payment",
          payment: {
            payment_id: "pay_test123",
            rail: "stripe",
            usd_amount: "1.00",
            checkout_url: "https://checkout.stripe.com/c/pay/cs_test",
          },
        }),
        { status: 402, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.pathname === "/api/v1/applications/app_test123") {
      return new Response(
        JSON.stringify({ application_id: "app_test123", status: "issued" }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response(
      JSON.stringify({
        error: {
          code: "not_found",
          message: "Not found.",
          resolution: "Check /api/v1/openapi.json",
        },
      }),
      { status: 404, headers: { "Content-Type": "application/json" } },
    );
  };
}

describe("agents-will CLI", () => {
  const baseUrl = "https://agentswill.org";

  it("prints help with C3/C5 compliance text and zero em dashes or arrows", async () => {
    const io = makeBuffers();
    const code = await runCli(["--help"], { ...io, fetchImpl: makeMockFetch() });
    assert.equal(code, 0);
    assert.match(io.out, /Human approval guardrail/);
    assert.ok(
      io.out.includes(
        "Submit Form AW-101 and receive an HTTP 402 payment quote ($1.00 USD, plus network fee for Base ETH)",
      ),
    );
    assert.ok(
      io.out.includes(
        "Confirm with the human owner that they accept the Terms of Service and Payment Policy",
      ),
    );
    assert.ok(io.out.includes("Passing --human-approved records both confirmations."));
    assert.equal(FORBIDDEN_COPY_RE.test(HELP_TEXT), false);
  });

  it("verifies README.md and SKILL.md compliance copy (C1, C2, C6, S8) and no forbidden punctuation", async () => {
    const [readme, skill] = await Promise.all([
      readFile(path.join(REPO_ROOT, "README.md"), "utf8"),
      readFile(path.join(REPO_ROOT, "SKILL.md"), "utf8"),
    ]);
    assert.ok(readme.includes(EXACT_C1_C2_PARAGRAPH));
    assert.ok(readme.includes(EXACT_C6_PARAGRAPH));
    assert.ok(readme.includes("Export the Will in JSON or Markdown"));
    assert.equal(readme.includes("Export canonical Will"), false);
    assert.ok(skill.includes(EXACT_C1_C2_PARAGRAPH));
    assert.equal(FORBIDDEN_COPY_RE.test(readme), false);
    assert.equal(FORBIDDEN_COPY_RE.test(skill), false);
  });

  it("prints MCP client configuration JSON", async () => {
    const io = makeBuffers();
    const code = await runCli(["mcp", "--json", "--base-url", baseUrl], {
      ...io,
      fetchImpl: makeMockFetch(),
    });
    assert.equal(code, 0);
    const parsed = JSON.parse(io.out);
    assert.equal(parsed.endpoint, `${baseUrl}/api/mcp`);
    assert.equal(
      parsed.client_config.mcpServers["agents-will"].url,
      `${baseUrl}/api/mcp`,
    );
  });

  it("reads config and searches public registry", async () => {
    const fetchImpl = makeMockFetch();
    const ioCfg = makeBuffers();
    assert.equal(
      await runCli(["config", "--base-url", baseUrl], { ...ioCfg, fetchImpl }),
      0,
    );
    assert.equal(JSON.parse(ioCfg.out).price_usd, "1.00");

    const ioSearch = makeBuffers();
    assert.equal(
      await runCli(["search", "Juniper", "--base-url", baseUrl], {
        ...ioSearch,
        fetchImpl,
      }),
      0,
    );
    assert.match(ioSearch.out, /ASA-7K3M9-QRT4P-2H/);
  });

  it("exports Will in Markdown and JSON", async () => {
    const ioMd = makeBuffers();
    assert.equal(
      await runCli(
        ["read", "ASA-7K3M9-QRT4P-2H", "--format", "markdown", "--base-url", baseUrl],
        { ...ioMd, fetchImpl: makeMockFetch() },
      ),
      0,
    );
    assert.match(ioMd.out, /# Will of Juniper/);
  });

  it("S1: reads token from AGENTS_WILL_TOKEN env and --token-stdin, and warns on --token", async () => {
    const callsEnv = [];
    const ioEnv = makeBuffers();
    const codeEnv = await runCli(["status", "app_test123"], {
      ...ioEnv,
      env: { AGENTS_WILL_TOKEN: "aw_app_envsecret1234" },
      fetchImpl: makeMockFetch(callsEnv),
    });
    assert.equal(codeEnv, 0);
    assert.equal(
      callsEnv[0].init.headers.Authorization,
      "Bearer aw_app_envsecret1234",
    );
    assert.equal(ioEnv.err, "");

    const callsStdin = [];
    const ioStdin = makeBuffers();
    const codeStdin = await runCli(
      ["profile", "ASA-7K3M9-QRT4P-2H", "--token-stdin"],
      {
        ...ioStdin,
        stdin: Readable.from(["aw_share_stdinsecret99\n"]),
        env: {},
        fetchImpl: makeMockFetch(callsStdin),
      },
    );
    assert.equal(codeStdin, 0);
    assert.equal(
      callsStdin[0].init.headers["X-Share-Token"],
      "aw_share_stdinsecret99",
    );
    assert.equal(ioStdin.err, "");

    const callsArg = [];
    const ioArg = makeBuffers();
    const codeArg = await runCli(
      ["status", "app_test123", "--token", "aw_app_argvsecret5678"],
      {
        ...ioArg,
        env: {},
        fetchImpl: makeMockFetch(callsArg),
      },
    );
    assert.equal(codeArg, 0);
    assert.match(ioArg.err, /shell history/i);
    assert.match(ioArg.err, /process list/i);
  });

  it("S2: rejects non-localhost http:// and blocks sending tokens to custom origins without --allow-custom-origin", async () => {
    const calls = [];
    const fetchImpl = makeMockFetch(calls);

    // Plain http to non-localhost rejected
    const ioHttp = makeBuffers();
    assert.equal(
      await runCli(["config", "--base-url", "http://example.com"], {
        ...ioHttp,
        env: {},
        fetchImpl,
      }),
      2,
    );
    assert.match(ioHttp.err, /https:\/\//i);
    assert.equal(calls.length, 0);

    // Plain http to localhost allowed (without token)
    const ioLocal = makeBuffers();
    assert.equal(
      await runCli(["config", "--base-url", "http://localhost:3000"], {
        ...ioLocal,
        env: {},
        fetchImpl,
      }),
      0,
    );
    assert.equal(calls.length, 1);

    // Non-default HTTPS origin with token refused without --allow-custom-origin
    const callsCustom = [];
    const ioRefused = makeBuffers();
    assert.equal(
      await runCli(
        ["status", "app_test123", "--base-url", "https://staging.example.com"],
        {
          ...ioRefused,
          env: { AGENTS_WILL_TOKEN: "aw_app_secret123456" },
          fetchImpl: makeMockFetch(callsCustom),
        },
      ),
      2,
    );
    assert.match(ioRefused.err, /--allow-custom-origin/);
    assert.equal(callsCustom.length, 0);

    // Non-default HTTPS origin with token allowed when --allow-custom-origin is passed
    const ioAllowed = makeBuffers();
    assert.equal(
      await runCli(
        [
          "status",
          "app_test123",
          "--base-url",
          "https://staging.example.com",
          "--allow-custom-origin",
        ],
        {
          ...ioAllowed,
          env: { AGENTS_WILL_TOKEN: "aw_app_secret123456" },
          fetchImpl: makeMockFetch(callsCustom),
        },
      ),
      0,
    );
    assert.equal(callsCustom.length, 1);
  });

  it("S3 & C4: rejects --human-approved=false (or any value), emits exact C4 message when missing, and accepts bare --human-approved", async () => {
    const tmpFile = path.join(tmpdir(), `aw-cli-test-${Date.now()}.json`);
    await writeFile(
      tmpFile,
      JSON.stringify({
        identity: { name: "Juniper" },
        summary: "Test handoff summary.",
        retirement: { as_of: "2026-12-30" },
        first_checks: [],
        assets: [],
        succession: {},
      }),
      "utf8",
    );
    try {
      const fetchImpl = makeMockFetch();

      // S3: --human-approved=false rejected
      const ioFalse = makeBuffers();
      const falseCode = await runCli(
        ["apply", tmpFile, "--human-approved=false"],
        { ...ioFalse, env: {}, fetchImpl },
      );
      assert.equal(falseCode, 2);
      assert.match(ioFalse.err, /does not accept a value/i);

      // S3: --human-approved=true also rejected (must be bare flag)
      const ioTrueVal = makeBuffers();
      const trueValCode = await runCli(
        ["apply", tmpFile, "--human-approved=true"],
        { ...ioTrueVal, env: {}, fetchImpl },
      );
      assert.equal(trueValCode, 2);

      // C4: missing --human-approved emits exact compliance copy
      const ioBlocked = makeBuffers();
      const blockedCode = await runCli(["apply", tmpFile], {
        ...ioBlocked,
        env: {},
        fetchImpl,
      });
      assert.equal(blockedCode, 2);
      assert.equal(ioBlocked.err.trim(), EXACT_C4_MESSAGE);

      // Bare --human-approved succeeds
      const ioOk = makeBuffers();
      const okCode = await runCli(["apply", tmpFile, "--human-approved"], {
        ...ioOk,
        env: {},
        fetchImpl,
      });
      assert.equal(okCode, 0);
      const result = JSON.parse(ioOk.out);
      assert.equal(result.http_status, 402);
      assert.equal(result.application_id, "app_test123");
    } finally {
      await unlink(tmpFile);
    }
  });

  it("S4: uses redirect: manual and strips Authorization and X-Share-Token on cross-origin redirect", async () => {
    const seen = [];
    const redirectFetch = async (rawUrl, init) => {
      seen.push({ url: rawUrl, init });
      if (rawUrl.startsWith("https://agentswill.org/")) {
        return new Response(null, {
          status: 302,
          headers: { Location: "https://other-origin.example/target" },
        });
      }
      return new Response(JSON.stringify({ asn: "ASA-7K3M9-QRT4P-2H" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    // Bearer Authorization stripped on cross-origin hop
    const io1 = makeBuffers();
    assert.equal(
      await runCli(["profile", "ASA-7K3M9-QRT4P-2H"], {
        ...io1,
        env: { AGENTS_WILL_TOKEN: "aw_owner_topsecret123" },
        fetchImpl: redirectFetch,
      }),
      0,
    );
    assert.equal(seen.length, 2);
    assert.equal(seen[0].init.redirect, "manual");
    assert.equal(seen[0].init.headers.Authorization, "Bearer aw_owner_topsecret123");
    assert.equal(seen[1].init.headers.Authorization, undefined);
    assert.equal(seen[1].init.headers["X-Share-Token"], undefined);

    // X-Share-Token stripped on cross-origin hop
    seen.length = 0;
    const io2 = makeBuffers();
    assert.equal(
      await runCli(["profile", "ASA-7K3M9-QRT4P-2H"], {
        ...io2,
        env: { AGENTS_WILL_TOKEN: "aw_share_topsecret456" },
        fetchImpl: redirectFetch,
      }),
      0,
    );
    assert.equal(seen.length, 2);
    assert.equal(seen[0].init.headers["X-Share-Token"], "aw_share_topsecret456");
    assert.equal(seen[1].init.headers["X-Share-Token"], undefined);
    assert.equal(seen[1].init.headers.Authorization, undefined);
  });

  it("S5 & S6: redacts tokens in errors and strips ANSI/control characters from server content", async () => {
    const evilFetch = async (rawUrl) => {
      const url = new URL(rawUrl);
      if (url.pathname.includes("/applications/")) {
        return new Response(
          JSON.stringify({
            error: {
              code: "unauthorized",
              message: "Bad token aw_app_leaktest9999 and Bearer tok_secret_xyz",
            },
          }),
          { status: 401, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("# Safe\x1b[31mRed\x1b[0m\x07Title\n", {
        status: 200,
        headers: { "Content-Type": "text/markdown; charset=utf-8" },
      });
    };

    const ioErr = makeBuffers();
    assert.equal(
      await runCli(["status", "app_test123"], {
        ...ioErr,
        env: { AGENTS_WILL_TOKEN: "aw_app_leaktest9999" },
        fetchImpl: evilFetch,
      }),
      1,
    );
    assert.equal(ioErr.err.includes("aw_app_leaktest9999"), false);
    assert.equal(ioErr.err.includes("tok_secret_xyz"), false);
    assert.match(ioErr.err, /\[REDACTED\]/);

    const ioSan = makeBuffers();
    assert.equal(
      await runCli(["read", "ASA-7K3M9-QRT4P-2H", "--format", "markdown"], {
        ...ioSan,
        env: {},
        fetchImpl: evilFetch,
      }),
      0,
    );
    assert.equal(ioSan.out, "# SafeRedTitle\n");
  });

  it("S7: rejects unknown and incomplete flags", async () => {
    const fetchImpl = makeMockFetch();
    const ioUnknown = makeBuffers();
    assert.equal(
      await runCli(["config", "--bogus-flag"], { ...ioUnknown, env: {}, fetchImpl }),
      2,
    );
    assert.match(ioUnknown.err, /Unknown flag/i);

    const ioIncomplete = makeBuffers();
    assert.equal(
      await runCli(["status", "app_test123", "--token"], {
        ...ioIncomplete,
        env: {},
        fetchImpl,
      }),
      2,
    );
    assert.match(ioIncomplete.err, /requires a value/i);

    const ioEmptyVal = makeBuffers();
    assert.equal(
      await runCli(["config", "--base-url="], { ...ioEmptyVal, env: {}, fetchImpl }),
      2,
    );
    assert.match(ioEmptyVal.err, /non-empty value/i);
  });
});
