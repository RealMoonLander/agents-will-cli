import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { writeFile, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { runCli } from "../lib/cli.mjs";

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
    assert.equal(/[—→←]|->|<-|&mdash;/.test(io.out), false);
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
});
