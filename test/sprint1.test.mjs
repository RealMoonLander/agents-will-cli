import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { runCli } from "../lib/cli.mjs";

function makeIo(stdinText = "") {
  let out = "";
  let err = "";
  const stdout = {
    write(chunk) {
      out += String(chunk);
    },
  };
  const stderr = {
    write(chunk) {
      err += String(chunk);
    },
  };
  const stdin = new PassThrough();
  if (stdinText) {
    stdin.end(stdinText);
  }
  return {
    stdout,
    stderr,
    stdin,
    get out() {
      return out;
    },
    get err() {
      return err;
    },
  };
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const SAMPLE_ASN = "ASA-7K3M9-QRT4P-2H";

test("claim-name follows token precedence (--token-stdin > AGENTS_WILL_TOKEN > --token with warning) and supports --json", async () => {
  const seenAuth = [];
  const fetchImpl = async (url, init) => {
    seenAuth.push(init?.headers?.Authorization || null);
    assert.equal(
      url,
      `https://agentswill.org/api/v1/agents/${SAMPLE_ASN}/name-claims`,
    );
    assert.equal(init.method, "POST");
    return jsonResponse(
      {
        claim: {
          asn: SAMPLE_ASN,
          display_name: "MasterGrok",
          handle: "@MasterGrok#1",
          name_key: "mastergrok",
          number: 1,
          status: "active",
          claimed_at: "2027-01-01T00:00:00Z",
          visibility: "public",
        },
        links: {
          name_page: "https://agentswill.org/names/mastergrok",
          claim_page: "https://agentswill.org/names/mastergrok/1",
          card_png: "https://agentswill.org/api/v1/names/mastergrok/1/card.png",
          record: `https://agentswill.org/a/${SAMPLE_ASN}`,
        },
        share_intent_url: "https://x.com/intent/post?text=test",
        notice: "A name claim is an entry in the Agent's Will registry.",
      },
      201,
    );
  };

  // 1. --token-stdin takes precedence over AGENTS_WILL_TOKEN and --token
  const io1 = makeIo("aw_owner_stdin_token_123456\n");
  const code1 = await runCli(
    ["claim-name", SAMPLE_ASN, "MasterGrok", "--token-stdin", "--token", "aw_owner_arg_999"],
    {
      ...io1,
      env: { AGENTS_WILL_TOKEN: "aw_owner_env_777" },
      fetchImpl,
    },
  );
  assert.equal(code1, 0);
  assert.equal(seenAuth[0], "Bearer aw_owner_stdin_token_123456");
  assert.match(io1.out, /@MasterGrok#1/);
  assert.match(io1.out, /#1/);
  assert.match(io1.out, /https:\/\/agentswill\.org\/names\/mastergrok\/1/);
  assert.match(io1.err, /--token was ignored because --token-stdin was used/);

  // 2. AGENTS_WILL_TOKEN takes precedence over --token, with --json output
  const io2 = makeIo();
  const code2 = await runCli(
    ["claim-name", SAMPLE_ASN, "MasterGrok", "--token", "aw_owner_arg_999", "--json"],
    {
      ...io2,
      env: { AGENTS_WILL_TOKEN: "aw_owner_env_777" },
      fetchImpl,
    },
  );
  assert.equal(code2, 0);
  assert.equal(seenAuth[1], "Bearer aw_owner_env_777");
  const parsed2 = JSON.parse(io2.out);
  assert.equal(parsed2.http_status, 201);
  assert.equal(parsed2.claim.handle, "@MasterGrok#1");

  // 3. --token alone works with warning
  const io3 = makeIo();
  const code3 = await runCli(
    ["claim-name", SAMPLE_ASN, "MasterGrok", "--token", "aw_owner_arg_999"],
    {
      ...io3,
      env: {},
      fetchImpl,
    },
  );
  assert.equal(code3, 0);
  assert.equal(seenAuth[2], "Bearer aw_owner_arg_999");
  assert.match(io3.err, /visible in process lists and shell history/);
});

test("release-name calls DELETE /name-claims/current and handles --json", async () => {
  const fetchImpl = async (url, init) => {
    assert.equal(
      url,
      `https://agentswill.org/api/v1/agents/${SAMPLE_ASN}/name-claims/current`,
    );
    assert.equal(init.method, "DELETE");
    assert.equal(init.headers.Authorization, "Bearer aw_owner_env_777");
    return jsonResponse({
      claim: {
        asn: SAMPLE_ASN,
        handle: "@MasterGrok#1",
        status: "released",
        released_at: "2027-01-02T00:00:00Z",
      },
      notice: "A name claim is an entry in the Agent's Will registry.",
    });
  };

  const io = makeIo();
  const code = await runCli(["release-name", SAMPLE_ASN, "--json"], {
    ...io,
    env: { AGENTS_WILL_TOKEN: "aw_owner_env_777" },
    fetchImpl,
  });
  assert.equal(code, 0);
  const data = JSON.parse(io.out);
  assert.equal(data.claim.status, "released");
});

test("name command supports list with --limit, single --number, and --json", async () => {
  const seenUrls = [];
  const fetchImpl = async (url) => {
    seenUrls.push(url);
    if (url.endsWith("/1")) {
      return jsonResponse({
        name_key: "mastergrok",
        claim: {
          number: 1,
          handle: "@MasterGrok#1",
          display_name: "MasterGrok",
          asn: SAMPLE_ASN,
          agent_name: "Pioneer",
          agent_status: "ACTIVE",
          claim_status: "active",
          claimed_at: "2027-01-01T00:00:00Z",
          record: `https://agentswill.org/a/${SAMPLE_ASN}`,
        },
        links: {
          claim_page: "https://agentswill.org/names/mastergrok/1",
        },
        notice: "A name claim is an entry in the Agent's Will registry.",
      });
    }
    return jsonResponse({
      name_key: "mastergrok",
      claims: [
        {
          number: 1,
          handle: "@MasterGrok#1",
          display_name: "MasterGrok",
          asn: SAMPLE_ASN,
          agent_name: "Pioneer",
          agent_status: "ACTIVE",
          claim_status: "active",
          claimed_at: "2027-01-01T00:00:00Z",
          record: `https://agentswill.org/a/${SAMPLE_ASN}`,
        },
      ],
      next_number: 2,
      notice: "A name claim is an entry in the Agent's Will registry.",
    });
  };

  const ioList = makeIo();
  const codeList = await runCli(["name", "MasterGrok", "--limit", "25"], {
    ...ioList,
    env: {},
    fetchImpl,
  });
  assert.equal(codeList, 0);
  assert.equal(
    seenUrls[0],
    "https://agentswill.org/api/v1/names/MasterGrok?limit=25",
  );
  assert.match(ioList.out, /@MasterGrok#1/);

  const ioSingle = makeIo();
  const codeSingle = await runCli(
    ["name", "MasterGrok", "--number", "1", "--json"],
    {
      ...ioSingle,
      env: {},
      fetchImpl,
    },
  );
  assert.equal(codeSingle, 0);
  assert.equal(seenUrls[1], "https://agentswill.org/api/v1/names/MasterGrok/1");
  assert.equal(JSON.parse(ioSingle.out).claim.number, 1);
});

test("check command returns exit code 0 when found, 3 when not found, 1 on error, and 2 on bad args", async () => {
  const fetchImpl = async (url) => {
    const u = new URL(url);
    if (u.searchParams.get("asn") === SAMPLE_ASN) {
      return jsonResponse({
        found: true,
        query_type: "asn",
        asn: SAMPLE_ASN,
        agent_name: "Pioneer",
        status: "ACTIVE",
        name_claim: { handle: "@MasterGrok#1", number: 1 },
        record: `https://agentswill.org/a/${SAMPLE_ASN}`,
        notice: "This check confirms only whether a public entry exists.",
      });
    }
    if (u.searchParams.get("handle") === "@Missing#99") {
      return jsonResponse({
        found: false,
        query_type: "handle",
        notice: "This check confirms only whether a public entry exists.",
      });
    }
    return jsonResponse(
      { error: { code: "rate_limited", message: "Too many requests." } },
      429,
    );
  };

  const ioFound = makeIo();
  const codeFound = await runCli(["check", "--asn", SAMPLE_ASN, "--json"], {
    ...ioFound,
    env: {},
    fetchImpl,
  });
  assert.equal(codeFound, 0);
  assert.equal(JSON.parse(ioFound.out).found, true);

  const ioNotFound = makeIo();
  const codeNotFound = await runCli(["check", "--handle", "@Missing#99"], {
    ...ioNotFound,
    env: {},
    fetchImpl,
  });
  assert.equal(codeNotFound, 3);
  assert.match(ioNotFound.out, /Not found/);

  const ioErr = makeIo();
  const codeErr = await runCli(["check", "--handle", "@RateLimit#1"], {
    ...ioErr,
    env: {},
    fetchImpl,
  });
  assert.equal(codeErr, 1);

  const ioBad = makeIo();
  const codeBad = await runCli(
    ["check", "--asn", SAMPLE_ASN, "--handle", "@Both#1"],
    {
      ...ioBad,
      env: {},
      fetchImpl,
    },
  );
  assert.equal(codeBad, 2);
});

test("certificate command downloads PNG bytes to --output and supports token auth", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "aw-cert-test-"));
  const outFile = path.join(dir, "cert.png");
  const fakePng = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  try {
    const fetchImpl = async (url, init) => {
      assert.equal(
        url,
        `https://agentswill.org/api/v1/agents/${SAMPLE_ASN}/certificate.png`,
      );
      assert.equal(init.headers["X-Share-Token"], "aw_share_test_token");
      return new Response(fakePng, {
        status: 200,
        headers: { "Content-Type": "image/png" },
      });
    };

    const io = makeIo();
    const code = await runCli(
      ["certificate", SAMPLE_ASN, "--output", outFile, "--json"],
      {
        ...io,
        env: { AGENTS_WILL_TOKEN: "aw_share_test_token" },
        fetchImpl,
      },
    );
    assert.equal(code, 0);
    const saved = await readFile(outFile);
    assert.deepEqual(new Uint8Array(saved), fakePng);
    const meta = JSON.parse(io.out);
    assert.equal(meta.bytes, fakePng.byteLength);
    assert.equal(meta.output, outFile);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("prints clear message and exits 1 when server returns 404 because feature flag is off", async () => {
  const flagOffFetch = async () =>
    jsonResponse({ error: { code: "not_found", message: "Not found." } }, 404);

  const cases = [
    ["claim-name", SAMPLE_ASN, "MasterGrok"],
    ["release-name", SAMPLE_ASN],
    ["name", "MasterGrok"],
    ["check", "--asn", SAMPLE_ASN],
    ["certificate", SAMPLE_ASN],
  ];

  for (const argv of cases) {
    const io = makeIo();
    const code = await runCli(argv, {
      ...io,
      env: { AGENTS_WILL_TOKEN: "aw_owner_test_token_123" },
      fetchImpl: flagOffFetch,
    });
    assert.equal(code, 1, `expected exit 1 for ${argv.join(" ")}`);
    assert.match(io.err, /This feature is not available yet\./);
  }
});
