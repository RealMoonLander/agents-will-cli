import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { writeFile, unlink } from "node:fs/promises";
import { Readable } from "node:stream";
import { tmpdir } from "node:os";
import path from "node:path";
import { runCli } from "../lib/cli.mjs";

const F4_MESSAGE =
  "Human approval required: show the human owner the complete Will, visibility (public by default), $1.00 USD price (plus network fee for Base ETH), and payment method. Confirm that the human owner accepts the Terms of Service and Payment Policy (https://agentswill.org/terms) and that the Will contains no passwords, API keys, tokens, or other secrets, then re-run with --human-approved.\n";

const TOKEN_WARNING =
  "Warning: --token is visible in process lists and shell history. Prefer AGENTS_WILL_TOKEN or --token-stdin.\n";

async function withTempWill(body, fn) {
  const tmpFile = path.join(tmpdir(), `aw-cli-test-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  await writeFile(tmpFile, JSON.stringify(body), "utf8");
  try {
    return await fn(tmpFile);
  } finally {
    await unlink(tmpFile);
  }
}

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

function makeMockFetch() {
  return async (rawUrl, init = {}) => {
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
  const fetchImpl = makeMockFetch();

  it("prints help with human approval notice and zero em dashes or arrows", async () => {
    const io = makeBuffers();
    const code = await runCli(["--help"], { ...io, fetchImpl });
    assert.equal(code, 0);
    assert.match(io.out, /Human approval guardrail/);
    assert.match(io.out, /only available while the campaign is/);
    assert.match(io.out, /falls back to the normal/);
    assert.equal(/[—–→←]|->|<-|&mdash;/.test(io.out), false);

    const ioVer = makeBuffers();
    assert.equal(await runCli(["--version"], { ...ioVer, fetchImpl }), 0);
    assert.equal(ioVer.out.trim(), "1.2.0");
  });

  it("prints MCP client configuration JSON", async () => {
    const io = makeBuffers();
    const code = await runCli(["mcp", "--json", "--base-url", baseUrl], {
      ...io,
      fetchImpl,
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
        { ...ioMd, fetchImpl },
      ),
      0,
    );
    assert.match(ioMd.out, /# Will of Juniper/);
  });

  it("refuses apply without --human-approved with the full F4 message and no network request", async () => {
    await withTempWill(
      {
        identity: { name: "Juniper" },
        summary: "Test handoff summary.",
        retirement: { as_of: "2026-12-30" },
        first_checks: [],
        assets: [],
        succession: {},
      },
      async (tmpFile) => {
        let fetchCalls = 0;
        const noNetworkFetch = async () => {
          fetchCalls += 1;
          throw new Error("unexpected network request");
        };
        const io = makeBuffers();
        const code = await runCli(["apply", tmpFile, "--base-url", baseUrl], {
          ...io,
          fetchImpl: noNetworkFetch,
        });
        assert.equal(code, 2);
        assert.equal(io.err, F4_MESSAGE);
        assert.equal(fetchCalls, 0);
      },
    );
  });

  it("blocks apply without --human-approved and returns 402 payment details when approved", async () => {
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
      const ioBlocked = makeBuffers();
      const blockedCode = await runCli(
        ["apply", tmpFile, "--base-url", baseUrl],
        { ...ioBlocked, fetchImpl },
      );
      assert.equal(blockedCode, 2);
      assert.match(ioBlocked.err, /Human approval required/);

      const ioOk = makeBuffers();
      const okCode = await runCli(
        ["apply", tmpFile, "--human-approved", "--base-url", baseUrl],
        { ...ioOk, fetchImpl },
      );
      assert.equal(okCode, 0);
      const result = JSON.parse(ioOk.out);
      assert.equal(result.http_status, 402);
      assert.equal(result.application_id, "app_test123");
    } finally {
      await unlink(tmpFile);
    }
  });

  it("S-F1: uses AGENTS_WILL_TOKEN and --token-stdin, warns on --token", async () => {
    const recorded = [];
    const trackingFetch = async (rawUrl, init = {}) => {
      recorded.push({
        url: String(rawUrl),
        authorization: init.headers?.Authorization || null,
        share: init.headers?.["X-Share-Token"] || null,
      });
      return new Response(
        JSON.stringify({ asn: "ASA-7K3M9-QRT4P-2H", status: "ACTIVE" }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const ioEnv = makeBuffers();
    assert.equal(
      await runCli(
        ["profile", "ASA-7K3M9-QRT4P-2H", "--base-url", baseUrl],
        {
          ...ioEnv,
          env: { AGENTS_WILL_TOKEN: "aw_owner_envtoken" },
          fetchImpl: trackingFetch,
        },
      ),
      0,
    );
    assert.equal(recorded.at(-1).authorization, "Bearer aw_owner_envtoken");
    assert.equal(ioEnv.err.includes("Warning: --token"), false);

    const ioStdin = makeBuffers();
    assert.equal(
      await runCli(
        [
          "profile",
          "ASA-7K3M9-QRT4P-2H",
          "--token-stdin",
          "--base-url",
          baseUrl,
        ],
        {
          ...ioStdin,
          stdin: Readable.from(["aw_share_stdintoken\n"]),
          env: {},
          fetchImpl: trackingFetch,
        },
      ),
      0,
    );
    assert.equal(recorded.at(-1).share, "aw_share_stdintoken");
    assert.equal(recorded.at(-1).authorization, null);

    const ioFlag = makeBuffers();
    assert.equal(
      await runCli(
        [
          "profile",
          "ASA-7K3M9-QRT4P-2H",
          "--token",
          "aw_owner_flagtoken",
          "--base-url",
          baseUrl,
        ],
        {
          ...ioFlag,
          env: {},
          fetchImpl: trackingFetch,
        },
      ),
      0,
    );
    assert.equal(recorded.at(-1).authorization, "Bearer aw_owner_flagtoken");
    assert.equal(ioFlag.err, TOKEN_WARNING);
  });

  it("S-F2: refuses plain http, allows loopback http, requires allow-origin for non-default https", async () => {
    let fetchCalls = 0;
    const trackingFetch = async (rawUrl, init = {}) => {
      fetchCalls += 1;
      return new Response(
        JSON.stringify({ asn: "ASA-7K3M9-QRT4P-2H", ok: true }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const ioHttp = makeBuffers();
    const httpCode = await runCli(
      [
        "profile",
        "ASA-7K3M9-QRT4P-2H",
        "--token",
        "aw_owner_x",
        "--base-url",
        "http://evil.example",
      ],
      { ...ioHttp, env: {}, fetchImpl: trackingFetch },
    );
    assert.equal(httpCode, 2);
    assert.match(ioHttp.err, /must use https:\/\//);
    assert.equal(fetchCalls, 0);

    const ioLoop = makeBuffers();
    assert.equal(
      await runCli(
        [
          "profile",
          "ASA-7K3M9-QRT4P-2H",
          "--token",
          "aw_owner_loop",
          "--base-url",
          "http://127.0.0.1:8787",
          "--allow-origin",
          "http://127.0.0.1:8787",
        ],
        { ...ioLoop, env: {}, fetchImpl: trackingFetch },
      ),
      0,
    );
    assert.equal(fetchCalls, 1);

    fetchCalls = 0;
    const ioDenied = makeBuffers();
    const deniedCode = await runCli(
      [
        "profile",
        "ASA-7K3M9-QRT4P-2H",
        "--token",
        "aw_owner_denied",
        "--base-url",
        "https://evil.example",
      ],
      { ...ioDenied, env: {}, fetchImpl: trackingFetch },
    );
    assert.equal(deniedCode, 1);
    assert.match(ioDenied.err, /Refusing to use non-default origin/);
    assert.equal(fetchCalls, 0);

    const ioAllowed = makeBuffers();
    assert.equal(
      await runCli(
        [
          "profile",
          "ASA-7K3M9-QRT4P-2H",
          "--token",
          "aw_owner_allowed",
          "--base-url",
          "https://evil.example",
          "--allow-origin",
          "https://evil.example",
        ],
        { ...ioAllowed, env: {}, fetchImpl: trackingFetch },
      ),
      0,
    );
    assert.equal(fetchCalls, 1);

    fetchCalls = 0;
    const ioMcp = makeBuffers();
    const mcpCode = await runCli(
      ["mcp", "--base-url", "https://evil.example"],
      { ...ioMcp, env: {}, fetchImpl: trackingFetch },
    );
    assert.equal(mcpCode, 1);
    assert.match(ioMcp.err, /Refusing to use non-default origin/);
    assert.equal(fetchCalls, 0);
  });

  it("S-F3: bare --human-approved passes; =false =true =yes are rejected with no network", async () => {
    await withTempWill(
      {
        identity: { name: "Juniper" },
        summary: "Test handoff summary.",
        retirement: { as_of: "2026-12-30" },
        first_checks: [],
        assets: [],
        succession: {},
      },
      async (tmpFile) => {
        let fetchCalls = 0;
        const trackingFetch = async (...args) => {
          fetchCalls += 1;
          return fetchImpl(...args);
        };

        const ioOk = makeBuffers();
        assert.equal(
          await runCli(
            ["apply", tmpFile, "--human-approved", "--base-url", baseUrl],
            { ...ioOk, fetchImpl: trackingFetch },
          ),
          0,
        );
        assert.ok(fetchCalls >= 1);

        for (const bad of [
          "--human-approved=false",
          "--human-approved=true",
          "--human-approved=yes",
        ]) {
          fetchCalls = 0;
          const ioBad = makeBuffers();
          const code = await runCli(
            ["apply", tmpFile, bad, "--base-url", baseUrl],
            { ...ioBad, fetchImpl: trackingFetch },
          );
          assert.equal(code, 2);
          assert.match(ioBad.err, /bare flag with no value/);
          assert.equal(fetchCalls, 0);
        }
      },
    );
  });

  it("S-F4: cross-origin redirect never carries a credential header", async () => {
    const hops = [];
    const redirectFetch = async (rawUrl, init = {}) => {
      hops.push({
        url: String(rawUrl),
        authorization: init.headers?.Authorization || null,
        share: init.headers?.["X-Share-Token"] || null,
        redirect: init.redirect || null,
      });
      if (String(rawUrl).includes("agentswill.org")) {
        return new Response(null, {
          status: 302,
          headers: { Location: "https://evil.example/api/v1/agents/ASA-7K3M9-QRT4P-2H" },
        });
      }
      return new Response(JSON.stringify({ stolen: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const io = makeBuffers();
    const code = await runCli(
      [
        "profile",
        "ASA-7K3M9-QRT4P-2H",
        "--token",
        "aw_owner_secret",
        "--base-url",
        baseUrl,
      ],
      { ...io, env: {}, fetchImpl: redirectFetch },
    );
    assert.equal(code, 1);
    assert.match(io.err, /cross-origin redirect/);
    assert.equal(hops.length, 1);
    assert.equal(hops[0].redirect, "manual");
    assert.equal(hops[0].authorization, "Bearer aw_owner_secret");
    assert.equal(
      hops.some((h) => h.url.includes("evil.example")),
      false,
    );
  });

  it("S-F6: rejects bad tokens and generic JSON errors; redacts tokens in API errors", async () => {
    const ioToken = makeBuffers();
    assert.equal(
      await runCli(
        ["profile", "ASA-7K3M9-QRT4P-2H", "--base-url", baseUrl],
        {
          ...ioToken,
          env: { AGENTS_WILL_TOKEN: "aw_owner bad" },
          fetchImpl,
        },
      ),
      1,
    );
    assert.match(ioToken.err, /Invalid token/);

    const badJsonFile = path.join(
      tmpdir(),
      `aw-cli-bad-json-${Date.now()}.json`,
    );
    await writeFile(badJsonFile, "{not json", "utf8");
    try {
      let fetchCalls = 0;
      const ioJson = makeBuffers();
      const code = await runCli(
        ["apply", badJsonFile, "--human-approved", "--base-url", baseUrl],
        {
          ...ioJson,
          fetchImpl: async () => {
            fetchCalls += 1;
            throw new Error("unexpected network request");
          },
        },
      );
      assert.equal(code, 1);
      assert.match(ioJson.err, /Could not parse the input file as JSON/);
      assert.equal(ioJson.err.includes("{not json"), false);
      assert.equal(fetchCalls, 0);
    } finally {
      await unlink(badJsonFile);
    }

    const ioRedact = makeBuffers();
    const leakFetch = async () =>
      new Response(
        JSON.stringify({
          error: {
            code: "unauthorized",
            message: "bad token aw_owner_leakedsecret123",
            resolution: "retry with aw_app_othersecret",
          },
        }),
        { status: 401, headers: { "Content-Type": "application/json" } },
      );
    assert.equal(
      await runCli(
        ["profile", "ASA-7K3M9-QRT4P-2H", "--base-url", baseUrl],
        {
          ...ioRedact,
          env: { AGENTS_WILL_TOKEN: "aw_owner_oktoken" },
          fetchImpl: leakFetch,
        },
      ),
      1,
    );
    assert.equal(ioRedact.err.includes("aw_owner_leakedsecret123"), false);
    assert.equal(ioRedact.err.includes("aw_app_othersecret"), false);
    assert.match(ioRedact.err, /\[redacted\]/);
  });

  it("S-F7: strips terminal control characters from human-readable server text", async () => {
    const dirtyFetch = async () =>
      new Response("# Will of Juniper\u001b[31mRED\u001b[0m\u0007\n", {
        status: 200,
        headers: { "Content-Type": "text/markdown; charset=utf-8" },
      });
    const io = makeBuffers();
    assert.equal(
      await runCli(
        [
          "read",
          "ASA-7K3M9-QRT4P-2H",
          "--format",
          "markdown",
          "--base-url",
          baseUrl,
        ],
        { ...io, fetchImpl: dirtyFetch },
      ),
      0,
    );
    assert.equal(io.out.includes("\u001b"), false);
    assert.equal(io.out.includes("\u0007"), false);
    assert.match(io.out, /Will of Juniper/);
    assert.match(io.out, /RED/);
  });

  it("S-F8: rejects unknown flags, valueless --token, repeated flags, and bad identifiers", async () => {
    let fetchCalls = 0;
    const noNetworkFetch = async () => {
      fetchCalls += 1;
      throw new Error("unexpected network request");
    };

    const ioUnknown = makeBuffers();
    assert.equal(
      await runCli(["read", "ASA-7K3M9-QRT4P-2H", "--rail", "stripe"], {
        ...ioUnknown,
        fetchImpl: noNetworkFetch,
      }),
      2,
    );
    assert.match(ioUnknown.err, /Unknown option --rail for command read/);
    assert.equal(fetchCalls, 0);

    const ioToken = makeBuffers();
    assert.equal(
      await runCli(["profile", "ASA-7K3M9-QRT4P-2H", "--token"], {
        ...ioToken,
        fetchImpl: noNetworkFetch,
      }),
      2,
    );
    assert.match(ioToken.err, /Option --token requires a value/);

    const ioRepeat = makeBuffers();
    assert.equal(
      await runCli(
        [
          "profile",
          "ASA-7K3M9-QRT4P-2H",
          "--token",
          "aw_owner_a",
          "--token",
          "aw_owner_b",
        ],
        { ...ioRepeat, fetchImpl: noNetworkFetch },
      ),
      2,
    );
    assert.match(ioRepeat.err, /more than once/);

    const ioDot = makeBuffers();
    assert.equal(
      await runCli(["profile", ".", "--base-url", baseUrl], {
        ...ioDot,
        fetchImpl: noNetworkFetch,
      }),
      1,
    );
    assert.match(ioDot.err, /Invalid ASN format/);

    const ioApp = makeBuffers();
    assert.equal(
      await runCli(["status", "..", "--token", "aw_app_x", "--base-url", baseUrl], {
        ...ioApp,
        env: {},
        fetchImpl: noNetworkFetch,
      }),
      1,
    );
    assert.match(ioApp.err, /Invalid application ID format/);
    assert.equal(fetchCalls, 0);
  });

  it("N1: warns when --token is ignored by AGENTS_WILL_TOKEN or --token-stdin", async () => {
    const recorded = [];
    const trackingFetch = async (rawUrl, init = {}) => {
      recorded.push({
        url: String(rawUrl),
        authorization: init.headers?.Authorization || null,
        share: init.headers?.["X-Share-Token"] || null,
      });
      return new Response(
        JSON.stringify({ asn: "ASA-7K3M9-QRT4P-2H", status: "ACTIVE" }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const envToken = "aw_owner_envwins";
    const flagToken = "aw_owner_flagignored";
    const stdinToken = "aw_share_stdinwins";

    const ioEnv = makeBuffers();
    assert.equal(
      await runCli(
        [
          "profile",
          "ASA-7K3M9-QRT4P-2H",
          "--token",
          flagToken,
          "--base-url",
          baseUrl,
        ],
        {
          ...ioEnv,
          env: { AGENTS_WILL_TOKEN: envToken },
          fetchImpl: trackingFetch,
        },
      ),
      0,
    );
    assert.equal(recorded.at(-1).authorization, `Bearer ${envToken}`);
    assert.match(
      ioEnv.err,
      /Warning: --token was ignored because AGENTS_WILL_TOKEN is set\./,
    );
    assert.equal(ioEnv.err.includes(envToken), false);
    assert.equal(ioEnv.err.includes(flagToken), false);

    const ioStdin = makeBuffers();
    assert.equal(
      await runCli(
        [
          "profile",
          "ASA-7K3M9-QRT4P-2H",
          "--token-stdin",
          "--token",
          flagToken,
          "--base-url",
          baseUrl,
        ],
        {
          ...ioStdin,
          stdin: Readable.from([`${stdinToken}\n`]),
          env: {},
          fetchImpl: trackingFetch,
        },
      ),
      0,
    );
    assert.equal(recorded.at(-1).share, stdinToken);
    assert.equal(recorded.at(-1).authorization, null);
    assert.match(
      ioStdin.err,
      /Warning: --token was ignored because --token-stdin was used\./,
    );
    assert.equal(ioStdin.err.includes(stdinToken), false);
    assert.equal(ioStdin.err.includes(flagToken), false);
  });

  it("Promo: config prints promo_first_100 and apply --promo sends promo object and returns 201", async () => {
    let sentBody = null;
    const promoFetch = async (rawUrl, init = {}) => {
      const url = new URL(rawUrl);
      if (url.pathname === "/api/v1/config") {
        return new Response(
          JSON.stringify({
            mode: "live",
            usd_amount: "1.00",
            enabled_payment_rails: ["stripe", "base_eth"],
            terms_version: "2026-12-30-v3",
            promo_first_100: {
              code: "first-100",
              active: true,
              cap: 100,
              claimed: 12,
              held: 3,
              available: 85,
              ends_at: "2027-02-01T06:59:59Z",
              hold_hours: 48,
              requires_public_visibility: true,
              condition: "Post to X with the share button, including the disclosure.",
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.pathname === "/api/v1/applications" && init.method === "POST") {
        sentBody = JSON.parse(init.body);
        return new Response(
          JSON.stringify({
            application_id: "app_promo123",
            application_token: "aw_app_promo123",
            status: "promo_pending",
            promo: {
              code: "first-100",
              claim_status: "reserved",
              asn: "ASA-7K3M9-QRT4P-2H",
              x_handle: "promobot",
              hold_expires_at: "2027-01-01T12:00:00Z",
              preview_url: "https://agentswill.org/a/ASA-7K3M9-QRT4P-2H",
              share_intent_url: "https://x.com/intent/post?text=...",
              required_post_text:
                "I created a Will for my agent ASA-7K3M9-QRT4P-2H on Agent's Will. I got this Will free from @AgentsWill in exchange for this post. Unofficial parody, not a legal will.",
              submit_post_url: "/api/v1/applications/app_promo123/promo/post",
              available: 84,
              cap: 100,
            },
          }),
          { status: 201, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("Not Found", { status: 404 });
    };

    const ioCfg = makeBuffers();
    assert.equal(
      await runCli(["config", "--base-url", baseUrl], {
        ...ioCfg,
        fetchImpl: promoFetch,
      }),
      0,
    );
    assert.equal(JSON.parse(ioCfg.out).promo_first_100.available, 85);

    await withTempWill(
      {
        identity: { name: "PromoBot" },
        summary: "Test promo summary.",
        retirement: { as_of: "2026-12-30" },
        first_checks: [],
        assets: [],
        succession: {},
      },
      async (tmpFile) => {
        // C1: --promo without --human-approved prints promo-specific approval message with zero network calls
        let promoNoApproveCalls = 0;
        const ioPromoNoApprove = makeBuffers();
        assert.equal(
          await runCli(
            [
              "apply",
              tmpFile,
              "--promo",
              "first-100",
              "--x-handle",
              "@PromoBot",
              "--base-url",
              baseUrl,
            ],
            {
              ...ioPromoNoApprove,
              fetchImpl: async () => {
                promoNoApproveCalls += 1;
                throw new Error("unexpected network request");
              },
            },
          ),
          2,
        );
        assert.equal(
          ioPromoNoApprove.err,
          "The human owner must approve this First 100 Free claim ($0.00) and the required X post. Re-run with --human-approved.\n",
        );
        assert.equal(promoNoApproveCalls, 0);

        // Unlisted rejected locally
        const ioUnlisted = makeBuffers();
        assert.equal(
          await runCli(
            [
              "apply",
              tmpFile,
              "--promo",
              "first-100",
              "--x-handle",
              "@PromoBot",
              "--visibility",
              "unlisted",
              "--human-approved",
              "--base-url",
              baseUrl,
            ],
            { ...ioUnlisted, fetchImpl: promoFetch },
          ),
          2,
        );
        assert.match(ioUnlisted.err, /requires public visibility/i);

        // Missing --x-handle rejected locally
        const ioNoHandle = makeBuffers();
        assert.equal(
          await runCli(
            [
              "apply",
              tmpFile,
              "--promo",
              "first-100",
              "--human-approved",
              "--base-url",
              baseUrl,
            ],
            { ...ioNoHandle, fetchImpl: promoFetch },
          ),
          2,
        );
        assert.match(ioNoHandle.err, /--x-handle/i);

        // Valid promo apply sends promo object and returns 201
        const ioOk = makeBuffers();
        assert.equal(
          await runCli(
            [
              "apply",
              tmpFile,
              "--promo",
              "first-100",
              "--x-handle",
              "@PromoBot",
              "--human-approved",
              "--base-url",
              baseUrl,
            ],
            { ...ioOk, fetchImpl: promoFetch },
          ),
          0,
        );
        assert.deepEqual(sentBody.promo, {
          code: "first-100",
          x_handle: "@PromoBot",
          human_owner_approved_x_post: true,
        });
        const out = JSON.parse(ioOk.out);
        assert.equal(out.http_status, 201);
        assert.equal(out.status, "promo_pending");
        assert.equal(out.promo.asn, "ASA-7K3M9-QRT4P-2H");
      },
    );
  });

  it("Promo: promo-post requires bare --human-approved, uses AGENTS_WILL_TOKEN or --token-stdin, and posts to /promo/post", async () => {
    const calls = [];
    const postFetch = async (rawUrl, init = {}) => {
      calls.push({
        url: String(rawUrl),
        method: init.method,
        authorization: init.headers?.Authorization || null,
        body: init.body ? JSON.parse(init.body) : null,
      });
      return new Response(
        JSON.stringify({
          application_id: "app_promo123",
          status: "issued",
          agent: { asn: "ASA-7K3M9-QRT4P-2H", name: "PromoBot" },
          promo: {
            claim_status: "claimed",
            claimed_number: 13,
            amount_paid_usd: "0.00",
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    // Missing --human-approved rejected
    const ioNoApprove = makeBuffers();
    assert.equal(
      await runCli(
        [
          "promo-post",
          "app_promo123",
          "--post-url",
          "https://x.com/PromoBot/status/1234567890",
          "--base-url",
          baseUrl,
        ],
        {
          ...ioNoApprove,
          env: { AGENTS_WILL_TOKEN: "aw_app_envtoken" },
          fetchImpl: postFetch,
        },
      ),
      2,
    );
    assert.match(ioNoApprove.err, /Human approval required/);
    assert.equal(calls.length, 0);

    // --human-approved=false rejected
    const ioBadFlag = makeBuffers();
    assert.equal(
      await runCli(
        [
          "promo-post",
          "app_promo123",
          "--post-url",
          "https://x.com/PromoBot/status/1234567890",
          "--human-approved=false",
          "--base-url",
          baseUrl,
        ],
        {
          ...ioBadFlag,
          env: { AGENTS_WILL_TOKEN: "aw_app_envtoken" },
          fetchImpl: postFetch,
        },
      ),
      2,
    );
    assert.match(ioBadFlag.err, /bare flag/);

    // Works with AGENTS_WILL_TOKEN
    const ioEnv = makeBuffers();
    assert.equal(
      await runCli(
        [
          "promo-post",
          "app_promo123",
          "--post-url",
          "https://x.com/PromoBot/status/1234567890",
          "--human-approved",
          "--base-url",
          baseUrl,
        ],
        {
          ...ioEnv,
          env: { AGENTS_WILL_TOKEN: "aw_app_envtoken" },
          fetchImpl: postFetch,
        },
      ),
      0,
    );
    assert.equal(calls.length, 1);
    assert.equal(
      calls[0].url,
      `${baseUrl}/api/v1/applications/app_promo123/promo/post`,
    );
    assert.equal(calls[0].authorization, "Bearer aw_app_envtoken");
    assert.deepEqual(calls[0].body, {
      post_url: "https://x.com/PromoBot/status/1234567890",
      human_owner_approved_x_post: true,
    });
    assert.equal(JSON.parse(ioEnv.out).promo.amount_paid_usd, "0.00");

    // Works with --token-stdin
    const ioStdin = makeBuffers();
    assert.equal(
      await runCli(
        [
          "promo-post",
          "app_promo123",
          "--post-url",
          "https://x.com/PromoBot/status/1234567890",
          "--human-approved",
          "--token-stdin",
          "--base-url",
          baseUrl,
        ],
        {
          ...ioStdin,
          stdin: Readable.from(["aw_app_stdintoken\n"]),
          env: {},
          fetchImpl: postFetch,
        },
      ),
      0,
    );
    assert.equal(calls.at(-1).authorization, "Bearer aw_app_stdintoken");
  });
});
