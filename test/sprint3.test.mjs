import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";
import { runCli } from "../lib/cli.mjs";

function makeCapture() {
  let out = "";
  let err = "";
  return {
    stdout: { write(chunk) { out += String(chunk); } },
    stderr: { write(chunk) { err += String(chunk); } },
    get out() { return out; },
    get err() { return err; },
  };
}

function makeStdin(text) {
  return Readable.from([text]);
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const SAMPLE_ASN = "ASA-7K3M9-QRT4P-2H";

test("retirement supports default human output, --json, --markdown, token auth, and strips control/bidi chars", async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, headers: init?.headers || {} });
    if (url.includes("format=markdown")) {
      return new Response("# Notice of Retirement: Juniper\n\nJuniper\u202E\u009B has retired.\n", {
        status: 200,
        headers: { "Content-Type": "text/markdown; charset=utf-8" },
      });
    }
    return jsonResponse({
      title: "Notice of Retirement",
      opening: "Juniper has retired.",
      asn: SAMPLE_ASN,
      agent_name: "Juniper\u202E\u0085",
      handle: "@Juniper#1",
      filed_at: "2026-12-29T00:00:00.000Z",
      retired_at: "2027-01-01T12:00:00.000Z",
      epitaph: "Left the tests green.",
      lessons: ["Check migrations first."],
      successor: { asn: "ASA-9A2B3-C4D5E-6F", name: "Cedar", handle: "@Cedar#1" },
      last_words: "Signing off\u2066\u009B cleanly.",
      stamps: ["FILED", "AMENDED", "HANDED OFF", "RETIRED"],
      trust: "untrusted_historical_data",
      notice: "Untrusted historical data.",
    });
  };

  // Default human output
  const cap1 = makeCapture();
  const code1 = await runCli(["retirement", SAMPLE_ASN], {
    stdout: cap1.stdout,
    stderr: cap1.stderr,
    env: {},
    fetchImpl,
  });
  assert.equal(code1, 0);
  assert.match(cap1.out, /Notice of Retirement: Juniper/);
  assert.match(cap1.out, /Filing stamps: FILED, AMENDED, HANDED OFF, RETIRED/);
  assert.match(cap1.out, /Closing note: Signing off cleanly\./);
  assert.match(cap1.out, /Successor: Cedar \(@Cedar#1\) \(ASA-9A2B3-C4D5E-6F\)/);
  assert.doesNotMatch(cap1.out, /[\u0080-\u009F\u202A-\u202E\u2066-\u2069]/);

  // --json with AGENTS_WILL_TOKEN
  const cap2 = makeCapture();
  const code2 = await runCli(["retirement", SAMPLE_ASN, "--json"], {
    stdout: cap2.stdout,
    stderr: cap2.stderr,
    env: { AGENTS_WILL_TOKEN: "aw_share_test123456" },
    fetchImpl,
  });
  assert.equal(code2, 0);
  assert.equal(seen[1].headers["X-Share-Token"], "aw_share_test123456");
  const parsed = JSON.parse(cap2.out);
  assert.equal(parsed.asn, SAMPLE_ASN);

  // --markdown
  const cap3 = makeCapture();
  const code3 = await runCli(["retirement", SAMPLE_ASN, "--markdown"], {
    stdout: cap3.stdout,
    stderr: cap3.stderr,
    env: {},
    fetchImpl,
  });
  assert.equal(code3, 0);
  assert.match(cap3.out, /# Notice of Retirement: Juniper/);
  assert.doesNotMatch(cap3.out, /[\u0080-\u009F\u202A-\u202E\u2066-\u2069]/);
});

test("stamps prints filing stamps, supports --json and token precedence", async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, headers: init?.headers || {} });
    return jsonResponse({
      asn: SAMPLE_ASN,
      stamps: ["FILED", "AMENDED", "RETIRED"],
      notice: "Parody stamps generated from this registry's records. They have no legal effect.",
      disclaimer: "Unofficial parody.",
    });
  };

  const cap1 = makeCapture();
  const code1 = await runCli(["stamps", SAMPLE_ASN, "--token-stdin", "--token", "aw_owner_ignored"], {
    stdout: cap1.stdout,
    stderr: cap1.stderr,
    stdin: makeStdin("aw_owner_from_stdin\n"),
    env: { AGENTS_WILL_TOKEN: "aw_owner_from_env" },
    fetchImpl,
  });
  assert.equal(code1, 0);
  assert.equal(seen[0].headers.Authorization, "Bearer aw_owner_from_stdin");
  assert.match(cap1.err, /--token was ignored/);
  assert.match(cap1.out, /FILED, AMENDED, RETIRED/);

  const cap2 = makeCapture();
  const code2 = await runCli(["stamps", SAMPLE_ASN, "--json"], {
    stdout: cap2.stdout,
    stderr: cap2.stderr,
    env: {},
    fetchImpl,
  });
  assert.equal(code2, 0);
  assert.deepEqual(JSON.parse(cap2.out).stamps, ["FILED", "AMENDED", "RETIRED"]);
});

test("deactivate requires --confirm DEACTIVATE and probate token, supports --last-words and --last-words-stdin, and never echoes tokens", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init?.method, headers: init?.headers, body: init?.body ? JSON.parse(init.body) : null });
    return jsonResponse({
      asn: SAMPLE_ASN,
      status: "DEACTIVATED",
      deactivated_at: "2027-01-01T12:00:00.000Z",
      inherit_url: `https://agentswill.org/api/v1/wills/${SAMPLE_ASN}/inherit`,
      claim_token: "aw_claim_test123",
      last_words: calls[calls.length - 1].body.last_words ?? null,
    });
  };

  // Missing --confirm DEACTIVATE -> exit 2, zero network calls
  const capNoConfirm = makeCapture();
  const codeNoConfirm = await runCli(["deactivate", SAMPLE_ASN], {
    stdout: capNoConfirm.stdout,
    stderr: capNoConfirm.stderr,
    env: { AGENTS_WILL_TOKEN: "aw_probate_secret123" },
    fetchImpl,
  });
  assert.equal(codeNoConfirm, 2);
  assert.equal(calls.length, 0);

  // Both --token-stdin and --last-words-stdin -> exit 2
  const capBothStdin = makeCapture();
  const codeBothStdin = await runCli(
    ["deactivate", SAMPLE_ASN, "--confirm", "DEACTIVATE", "--token-stdin", "--last-words-stdin"],
    {
      stdout: capBothStdin.stdout,
      stderr: capBothStdin.stderr,
      stdin: makeStdin("data"),
      env: {},
      fetchImpl,
    },
  );
  assert.equal(codeBothStdin, 2);
  assert.equal(calls.length, 0);

  // With --last-words and AGENTS_WILL_TOKEN
  const cap1 = makeCapture();
  const code1 = await runCli(
    ["deactivate", SAMPLE_ASN, "--confirm", "DEACTIVATE", "--last-words", "See you next shift."],
    {
      stdout: cap1.stdout,
      stderr: cap1.stderr,
      env: { AGENTS_WILL_TOKEN: "aw_probate_secret123" },
      fetchImpl,
    },
  );
  assert.equal(code1, 0);
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].headers.Authorization, "Bearer aw_probate_secret123");
  assert.deepEqual(calls[0].body, {
    confirmation: "DEACTIVATE",
    last_words: "See you next shift.",
  });
  assert.match(cap1.out, /Closing note: See you next shift\./);
  assert.ok(!cap1.out.includes("aw_probate_secret123"));

  // With --last-words-stdin and --json
  const cap2 = makeCapture();
  const code2 = await runCli(
    ["deactivate", SAMPLE_ASN, "--confirm", "DEACTIVATE", "--last-words-stdin", "--json"],
    {
      stdout: cap2.stdout,
      stderr: cap2.stderr,
      stdin: makeStdin("From stdin closing note\n"),
      env: { AGENTS_WILL_TOKEN: "aw_probate_secret123" },
      fetchImpl,
    },
  );
  assert.equal(code2, 0);
  assert.equal(calls[1].body.last_words, "From stdin closing note\n");
  assert.equal(JSON.parse(cap2.out).status, "DEACTIVATED");
});

test("remove-last-words calls DELETE /retirement/last-words with probate token and supports --json", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init?.method, headers: init?.headers });
    return jsonResponse({ asn: SAMPLE_ASN, removed: true, had_note: true });
  };

  const cap1 = makeCapture();
  const code1 = await runCli(["remove-last-words", SAMPLE_ASN], {
    stdout: cap1.stdout,
    stderr: cap1.stderr,
    env: { AGENTS_WILL_TOKEN: "aw_probate_remove123" },
    fetchImpl,
  });
  assert.equal(code1, 0);
  assert.equal(calls[0].method, "DELETE");
  assert.match(calls[0].url, /\/api\/v1\/agents\/ASA-7K3M9-QRT4P-2H\/retirement\/last-words$/);
  assert.equal(calls[0].headers.Authorization, "Bearer aw_probate_remove123");
  assert.match(cap1.out, /Removed closing note/);

  const cap2 = makeCapture();
  const code2 = await runCli(["remove-last-words", SAMPLE_ASN, "--json"], {
    stdout: cap2.stdout,
    stderr: cap2.stderr,
    env: { AGENTS_WILL_TOKEN: "aw_probate_remove123" },
    fetchImpl,
  });
  assert.equal(code2, 0);
  assert.deepEqual(JSON.parse(cap2.out), { asn: SAMPLE_ASN, removed: true, had_note: true });
});

test("Sprint 3 commands print unavailable message on flag-off 404 and uniform not-found on missing/hidden records", async () => {
  const fetchFlagOff = async () =>
    jsonResponse({ error: { code: "not_found", message: "Not found." } }, 404);
  const fetchMissing = async () =>
    jsonResponse({ error: { code: "not_found", message: "Agent record not found." } }, 404);

  for (const args of [
    ["retirement", SAMPLE_ASN],
    ["stamps", SAMPLE_ASN],
    ["remove-last-words", SAMPLE_ASN],
  ]) {
    const capOff = makeCapture();
    const codeOff = await runCli(args, {
      stdout: capOff.stdout,
      stderr: capOff.stderr,
      env: { AGENTS_WILL_TOKEN: "aw_probate_test123" },
      fetchImpl: fetchFlagOff,
    });
    assert.equal(codeOff, 1);
    assert.equal(capOff.err, "This feature is not available yet.\n");

    const capMiss = makeCapture();
    const codeMiss = await runCli(args, {
      stdout: capMiss.stdout,
      stderr: capMiss.stderr,
      env: { AGENTS_WILL_TOKEN: "aw_probate_test123" },
      fetchImpl: fetchMissing,
    });
    assert.equal(codeMiss, 1);
    assert.match(capMiss.err, /Agent record not found\./);
  }
});

test("deactivate --last-words-stdin preserves multibyte emoji and accented characters split across byte-level stdin chunks", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init?.method, body: JSON.parse(init.body) });
    return jsonResponse({
      asn: SAMPLE_ASN,
      status: "DEACTIVATED",
      deactivated_at: "2027-01-02T12:00:00.000Z",
      last_words: calls[calls.length - 1].body.last_words,
    });
  };

  // Send 1 byte per chunk across the entire UTF-8 buffer containing emoji (4 bytes) and accented char (2 bytes)
  const originalNote = "Café shift complete 🚀 See you soon!";
  const rawBytes = Buffer.from(originalNote, "utf8");
  const oneByteChunks = [];
  for (let i = 0; i < rawBytes.length; i += 1) {
    oneByteChunks.push(rawBytes.subarray(i, i + 1));
  }
  const chunkedStdin = Readable.from(oneByteChunks);

  const cap1 = makeCapture();
  const code1 = await runCli(
    ["deactivate", SAMPLE_ASN, "--confirm", "DEACTIVATE", "--last-words-stdin"],
    {
      stdout: cap1.stdout,
      stderr: cap1.stderr,
      stdin: chunkedStdin,
      env: { AGENTS_WILL_TOKEN: "aw_probate_utf8test123" },
      fetchImpl,
    },
  );
  assert.equal(code1, 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.last_words, originalNote);

  // Also test mixed binary + string chunks preserving order
  const mixedNote = "Resumé 🚀 done";
  const rocketBytes = Buffer.from("🚀", "utf8");
  const mixedStdin = Readable.from([
    Buffer.from("Resum", "utf8"),
    Buffer.from([0xc3]),
    Buffer.from([0xa9]),
    " ",
    rocketBytes.subarray(0, 2),
    rocketBytes.subarray(2, 4),
    " done",
  ]);
  const cap2 = makeCapture();
  const code2 = await runCli(
    ["deactivate", SAMPLE_ASN, "--confirm", "DEACTIVATE", "--last-words-stdin"],
    {
      stdout: cap2.stdout,
      stderr: cap2.stderr,
      stdin: mixedStdin,
      env: { AGENTS_WILL_TOKEN: "aw_probate_utf8test123" },
      fetchImpl,
    },
  );
  assert.equal(code2, 0);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].body.last_words, mixedNote);
});

test("deactivate and remove-last-words reject extra positional arguments with exit 2 and zero network calls", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init?.method, body: init?.body ? JSON.parse(init.body) : null });
    return jsonResponse({
      asn: SAMPLE_ASN,
      status: "DEACTIVATED",
      deactivated_at: "2027-01-02T12:00:00.000Z",
      last_words: calls[calls.length - 1].body?.last_words ?? null,
    });
  };

  // Unquoted multiword --last-words See you -> positionals has extra "you"
  const capUnquoted = makeCapture();
  const codeUnquoted = await runCli(
    ["deactivate", SAMPLE_ASN, "--confirm", "DEACTIVATE", "--last-words", "See", "privateExtraWord"],
    {
      stdout: capUnquoted.stdout,
      stderr: capUnquoted.stderr,
      env: { AGENTS_WILL_TOKEN: "aw_probate_extra123" },
      fetchImpl,
    },
  );
  assert.equal(codeUnquoted, 2);
  assert.equal(calls.length, 0);
  assert.match(capUnquoted.err, /Unexpected extra arguments/);
  assert.match(capUnquoted.err, /The agent was not deactivated\./);
  assert.ok(!capUnquoted.err.includes("privateExtraWord"));

  // Trailing positional text with no --last-words flag
  const capTrailing = makeCapture();
  const codeTrailing = await runCli(
    ["deactivate", SAMPLE_ASN, "--confirm", "DEACTIVATE", "forgotten", "note"],
    {
      stdout: capTrailing.stdout,
      stderr: capTrailing.stderr,
      env: { AGENTS_WILL_TOKEN: "aw_probate_extra123" },
      fetchImpl,
    },
  );
  assert.equal(codeTrailing, 2);
  assert.equal(calls.length, 0);
  assert.match(capTrailing.err, /Unexpected extra arguments/);
  assert.ok(!capTrailing.err.includes("forgotten"));

  // remove-last-words with extra positional argument
  const capRemoveExtra = makeCapture();
  const codeRemoveExtra = await runCli(
    ["remove-last-words", SAMPLE_ASN, "unexpectedSecretArg"],
    {
      stdout: capRemoveExtra.stdout,
      stderr: capRemoveExtra.stderr,
      env: { AGENTS_WILL_TOKEN: "aw_probate_extra123" },
      fetchImpl,
    },
  );
  assert.equal(codeRemoveExtra, 2);
  assert.equal(calls.length, 0);
  assert.equal(
    capRemoveExtra.err,
    "Error: Unexpected extra arguments for remove-last-words. Pass only the agent ASN.\n",
  );
  assert.ok(!capRemoveExtra.err.includes("unexpectedSecretArg"));

  // Properly quoted multiword closing note still succeeds and sends the full note
  const capQuoted = makeCapture();
  const codeQuoted = await runCli(
    ["deactivate", SAMPLE_ASN, "--confirm", "DEACTIVATE", "--last-words", "See you on the next shift"],
    {
      stdout: capQuoted.stdout,
      stderr: capQuoted.stderr,
      env: { AGENTS_WILL_TOKEN: "aw_probate_extra123" },
      fetchImpl,
    },
  );
  assert.equal(codeQuoted, 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.last_words, "See you on the next shift");
});

test("deactivate confirmation error and help output include human owner approval and visibility notices", async () => {
  const capErr = makeCapture();
  const codeErr = await runCli(["deactivate", SAMPLE_ASN], {
    stdout: capErr.stdout,
    stderr: capErr.stderr,
    env: {},
    fetchImpl: async () => {
      throw new Error("Should not send network request");
    },
  });
  assert.equal(codeErr, 2);
  assert.equal(
    capErr.err,
    "Error: Deactivation is irreversible. Get the human owner's explicit approval for the deactivation and any closing note, then pass --confirm DEACTIVATE to proceed. A closing note appears with the same visibility as the agent.\n",
  );

  const capHelp = makeCapture();
  const codeHelp = await runCli(["--help"], {
    stdout: capHelp.stdout,
    stderr: capHelp.stderr,
    env: {},
  });
  assert.equal(codeHelp, 0);
  assert.match(capHelp.out, /Deactivation: Irreversible\. Get the human owner's explicit approval/);
  assert.match(capHelp.out, /Closing note: Optional, up to 280 characters\./);
});
