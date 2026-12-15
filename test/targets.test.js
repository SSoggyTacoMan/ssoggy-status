import { test } from "node:test";
import assert from "node:assert/strict";
import {
  MAX_TARGETS,
  isInternalHost,
  isValidHost,
  validateTarget,
  validateConfig,
  redirectDecision,
  whyText,
  shortErr,
} from "../lib.js";

const base = { id: "site", name: "Website", group: "Web" };

test("default-style http, tcp and mc targets validate", () => {
  assert.equal(validateTarget({ ...base, type: "http", url: "https://example.com/" }).ok, true);
  assert.equal(validateTarget({ ...base, type: "http", url: "http://example.com/", okUpTo: 499 }).ok, true);
  assert.equal(validateTarget({ id: "game", name: "Game", group: "Game", type: "tcp", host: "mc.example.com", port: 25565 }).ok, true);
  assert.equal(validateTarget({ id: "mc", name: "MC", group: "Game", type: "mc", host: "mc.example.com", port: 25565 }).ok, true);
  assert.equal(validateTarget({ ...base, url: "https://example.com/" }).ok, true, "type defaults to http");
  assert.equal(validateTarget({ id: "v6", name: "V6", group: "G", type: "tcp", host: "2001:db8::1", port: 443 }).ok, true);
});

test("unknown types, bad ids, names, groups and ports are refused", () => {
  assert.equal(validateTarget({ ...base, type: "udp", url: "https://example.com/" }).ok, false);
  assert.equal(validateTarget({ ...base, type: "http" }).ok, false);
  assert.equal(validateTarget({ ...base, id: "Bad ID", type: "http", url: "https://example.com/" }).ok, false);
  assert.equal(validateTarget({ ...base, id: "", type: "http", url: "https://example.com/" }).ok, false);
  assert.equal(validateTarget({ ...base, name: " ", type: "http", url: "https://example.com/" }).ok, false);
  assert.equal(validateTarget({ ...base, group: "", type: "http", url: "https://example.com/" }).ok, false);
  assert.equal(validateTarget({ ...base, type: "http", url: "https://example.com/", okUpTo: 99 }).ok, false);
  assert.equal(validateTarget({ ...base, type: "http", url: "https://example.com/", okUpTo: 600 }).ok, false);
  assert.equal(validateTarget({ ...base, type: "http", url: "https://example.com/", okUpTo: "499" }).ok, false);
  for (const port of [0, -1, 65536, "25565", 25565.5, null, undefined]) {
    assert.equal(validateTarget({ id: "g", name: "G", group: "Game", type: "tcp", host: "mc.example.com", port }).ok, false, `port ${port}`);
  }
});

test("URL scheme, credentials and host checks refuse abuse", () => {
  assert.equal(validateTarget({ ...base, type: "http", url: "javascript:alert(1)" }).ok, false);
  assert.equal(validateTarget({ ...base, type: "http", url: "ftp://example.com/" }).ok, false);
  assert.equal(validateTarget({ ...base, type: "http", url: "https://user:pass@example.com/" }).ok, false);
  assert.equal(validateTarget({ ...base, type: "http", url: "not a url" }).ok, false);
  assert.equal(validateTarget({ ...base, type: "http", url: "https://example.com/" + "a".repeat(2100) }).ok, false);
  for (const host of ["127.0.0.1", "localhost", "10.0.0.1", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "0.0.0.0", "100.64.0.1", "224.0.0.1", "2130706433", "[::1]", "::1", "::", "fc00::1", "fd12:3456::1", "fe80::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:10.0.0.1", "metadata.google.internal", "box.local"]) {
    assert.equal(isInternalHost(host), true, host);
    const v = validateTarget({ ...base, type: "http", url: `http://${host}/` });
    assert.equal(v.ok, false, `http ${host}`);
  }
  assert.equal(validateTarget({ ...base, type: "tcp", host: "127.0.0.1", port: 80 }).ok, false);
  assert.equal(validateTarget({ ...base, type: "mc", host: "10.0.0.2", port: 25565 }).ok, false);
  assert.equal(validateTarget({ ...base, type: "tcp", host: "http://example.com", port: 80 }).ok, false);
  assert.equal(validateTarget({ ...base, type: "tcp", host: "bad host!", port: 80 }).ok, false);
  for (const host of ["example.com", "sub.example.com", "192.0.2.8", "2001:db8::1", "::ffff:192.0.2.8"]) {
    assert.equal(isInternalHost(host), false, host);
    assert.equal(isValidHost(host), true, host);
  }
  assert.equal(isValidHost("-bad.example.com"), false);
  assert.equal(isValidHost("999.1.1.1"), false);
});

test("HTTP URLs accept bracketed non-internal IPv6 and still reject internal IPv6", () => {
  assert.equal(validateTarget({ ...base, url: "https://[2001:db8::1]:8443/" }).ok, true);
  for (const host of ["::1", "fd12:3456::1", "::ffff:10.0.0.1"]) {
    const result = validateTarget({ ...base, url: `https://[${host}]/` });
    assert.deepEqual(result, { ok: false, errors: ["url host must not be an internal or private address"] });
  }
});

test("redirect policy: manual by default, cross-host needs explicit opt-in, internal always refused", () => {
  const same = redirectDecision("https://example.com/a", "/b", {});
  assert.equal(same.follow, true);
  assert.equal(same.url.href, "https://example.com/b");
  assert.equal(redirectDecision("http://example.com/", "https://example.com/x", {}).follow, true);

  const cross = redirectDecision("https://example.com/", "https://other.example.org/x", {});
  assert.deepEqual(cross, { follow: false, error: "redirect blocked" });
  const crossOptIn = redirectDecision("https://example.com/", "https://other.example.org/x", { allowCrossHostRedirects: true });
  assert.equal(crossOptIn.follow, true);
  assert.equal(crossOptIn.url.href, "https://other.example.org/x");
  const internalOptIn = redirectDecision("https://example.com/", "http://127.0.0.1/admin", { allowCrossHostRedirects: true });
  assert.equal(internalOptIn.follow, false);
  assert.equal(redirectDecision("https://example.com/", "file:///etc/passwd", { allowCrossHostRedirects: true }).follow, false);
  assert.equal(redirectDecision("https://example.com/", "https://user:pw@other.example.org/", { allowCrossHostRedirects: true }).follow, false);
  assert.equal(redirectDecision("https://example.com/", "", { allowCrossHostRedirects: true }).follow, false);
  assert.equal(redirectDecision("https://example.com/", "http://[::1]/", { allowCrossHostRedirects: true }).follow, false);
  assert.equal(validateTarget({ ...base, type: "http", url: "https://example.com/", allowCrossHostRedirects: true }).ok, false);
  assert.equal(validateTarget({ ...base, type: "http", url: "https://example.com/", followRedirects: true, allowCrossHostRedirects: true }).ok, true);
});

test("validateConfig catches missing groups, duplicates, empty config and too many targets", () => {
  const targets = [
    { id: "site", name: "Website", group: "Web", type: "http", url: "https://example.com/" },
    { id: "game", name: "Game", group: "Game", type: "tcp", host: "mc.example.com", port: 25565 },
  ];
  assert.deepEqual(validateConfig(targets, ["Web", "Game"]), { ok: true, errors: [], validTargets: targets });

  const missingGroup = validateConfig(targets, ["Game"]);
  assert.equal(missingGroup.ok, false);
  assert.match(missingGroup.errors.join(" "), /group "Web" is not listed in GROUPS/);
  assert.equal(missingGroup.validTargets.length, 1);

  const dup = validateConfig([targets[0], { ...targets[0], url: "https://example.org/" }], ["Web"]);
  assert.equal(dup.ok, false);
  assert.match(dup.errors.join(" "), /duplicate id/);

  assert.equal(validateConfig([], []).ok, false);
  assert.equal(validateConfig(targets, ["Web", "Web"]).ok, false);

  const many = Array.from({ length: MAX_TARGETS + 1 }, (_, i) => ({
    id: "t" + i,
    name: "T" + i,
    group: "Web",
    type: "http",
    url: "https://example.com/",
  }));
  const atLimit = many.slice(0, MAX_TARGETS);
  assert.deepEqual(validateConfig(atLimit, ["Web"]), { ok: true, errors: [], validTargets: atLimit });
  const over = validateConfig(many, ["Web"]);
  assert.deepEqual(over.validTargets, atLimit);
  assert.equal(over.ok, false);
  assert.match(over.errors.join(" "), new RegExp(`at most ${MAX_TARGETS}`));
});

test("config charges all possible HTTP redirect hops against its check budget", () => {
  const redirecting = Array.from({ length: 13 }, (_, i) => ({
    ...base, id: "redirect" + i, url: "https://example.com/", followRedirects: true,
  }));
  const ordinary = { ...base, url: "https://example.org/" };
  const tcp = { ...base, id: "tcp", type: "tcp", host: "mc.example.com", port: 25565, followRedirects: true };
  const atBudget = [...redirecting.slice(0, 12), ordinary, tcp];
  assert.deepEqual(validateConfig(atBudget, ["Web"]), { ok: true, errors: [], validTargets: atBudget });
  const over = validateConfig([...redirecting, ordinary, tcp], ["Web"]);
  assert.equal(over.ok, false);
  assert.match(over.errors.join(" "), /50 request check budget/);
  assert.deepEqual(over.validTargets, atBudget);
});

test("shortErr maps errors to a fixed vocabulary and never echoes raw messages", () => {
  assert.equal(shortErr(new Error("The operation was aborted")), "timeout");
  assert.equal(shortErr(Object.assign(new Error("x"), { name: "TimeoutError" })), "timeout");
  assert.equal(shortErr(new Error("DNS resolution failed: no such host")), "DNS error");
  assert.equal(shortErr(new Error("TLS handshake failed: certificate")), "TLS error");
  assert.equal(shortErr(new Error("connect ECONNREFUSED")), "connection refused");
  const raw = shortErr(new Error("PTERO_KEY=supersecret failed at 10.0.0.5"));
  assert.equal(raw, "unknown error");
  assert.equal(raw.includes("supersecret"), false);
  assert.equal(shortErr(undefined), "unknown error");
});

test("whyText handles tcp, mc, blocked and redirect notes", () => {
  assert.match(
    whyText({ type: "tcp", port: 25565 }, { ok: true, ms: 12 }),
    /Port 25565 is accepting connections in 12 ms/,
  );
  assert.match(whyText({ type: "tcp", port: 25565 }, { ok: false, note: "timeout" }), /No TCP connection within 5s/);
  assert.match(whyText({ type: "mc" }, { ok: true, players: { online: 2, max: 10 }, version: "1.20", ms: 4 }), /2\/10 players, 1.20/);
  assert.match(whyText({ type: "http" }, { ok: false, note: "blocked target" }), /internal or private address/);
  assert.match(whyText({ type: "http" }, { ok: false, note: "redirect blocked" }), /allowCrossHostRedirects/);
  assert.match(whyText({ type: "http" }, { ok: false, note: "too many redirects" }), /more than 3/);
});
