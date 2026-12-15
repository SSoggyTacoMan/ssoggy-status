import { test } from "node:test";
import assert from "node:assert/strict";
import {
  varint,
  readVarint,
  mcHandshakePacket,
  parseMc,
  motdText,
  join,
  MAX_MC_PACKET,
} from "../lib.js";

// Byte fixtures captured by hand from the Minecraft status protocol (packet id
// 0x00, VarInt length prefix, then a VarInt string length and UTF-8 JSON).
// Each hex string was built from the JSON shown in the comment next to it.
const fromHex = (h) => Uint8Array.from(Buffer.from(h, "hex"));

// {"version":{"name":"1.20.4","protocol":765},"players":{"max":20,"online":3},"description":{"text":"A §aFake Server"}}
const FIXTURE_MODERN = fromHex(
  "7800767b2276657273696f6e223a7b226e616d65223a22312e32302e34222c2270726f746f636f6c223a3736357d2c22706c6179657273223a7b226d6178223a32302c226f6e6c696e65223a337d2c226465736372697074696f6e223a7b2274657874223a224120c2a76146616b6520536572766572227d7d",
);

// {"version":{"name":"Paper 1.21","protocol":767},"players":{"max":100,"online":0},"description":["Hello ","§bWorld"]}
const FIXTURE_ARRAY_MOTD = fromHex(
  "7700757b2276657273696f6e223a7b226e616d65223a22506170657220312e3231222c2270726f746f636f6c223a3736377d2c22706c6179657273223a7b226d6178223a3130302c226f6e6c696e65223a307d2c226465736372697074696f6e223a5b2248656c6c6f20222c22c2a762576f726c64225d7d",
);

// {"version":{"name":"Test"},"description":"Flat §cMOTD"}
const FIXTURE_NO_PLAYERS = fromHex(
  "3a00387b2276657273696f6e223a7b226e616d65223a2254657374227d2c226465736372697074696f6e223a22466c617420c2a7634d4f5444227d",
);

// Same as FIXTURE_MODERN but with packet id 0x01 instead of 0x00.
const FIXTURE_BAD_PID = fromHex(
  "7801767b2276657273696f6e223a7b226e616d65223a22312e32302e34222c2270726f746f636f6c223a3736357d2c22706c6179657273223a7b226d6178223a32302c226f6e6c696e65223a337d2c226465736372697074696f6e223a7b2274657874223a224120c2a76146616b6520536572766572227d7d",
);

// Packet length 10, packet id 0, string length 8, "not json"
const FIXTURE_BAD_JSON = fromHex("0a00086e6f74206a736f6e");
// Packet length 6, packet id 0, string length 4, "null"
const FIXTURE_NULL_JSON = fromHex("0600046e756c6c");

test("varint encodes and readVarint decodes the protocol values", () => {
  assert.deepEqual([...varint(0)], [0x00]);
  assert.deepEqual([...varint(127)], [0x7f]);
  assert.deepEqual([...varint(128)], [0x80, 0x01]);
  assert.deepEqual([...varint(25565)], [0xdd, 0xc7, 0x01]);
  assert.deepEqual([...varint(767)], [0xff, 0x05]);
  assert.deepEqual(readVarint(Uint8Array.from([0x00]), 0), { value: 0, next: 1 });
  assert.deepEqual(readVarint(Uint8Array.from([0x7f]), 0), { value: 127, next: 1 });
  assert.deepEqual(readVarint(Uint8Array.from([0x80, 0x01]), 0), { value: 128, next: 2 });
  assert.deepEqual(readVarint(Uint8Array.from([0xff, 0x05]), 0), { value: 767, next: 2 });
  assert.equal(readVarint(Uint8Array.from([0x80]), 0), null);
  assert.equal(readVarint(Uint8Array.from([0x80, 0x80, 0x80, 0x80, 0x80, 0x01]), 0), null);
});

test("mcHandshakePacket matches the handshake + status request bytes", () => {
  // "a", port 25565 (0x63DD), protocol 767 (0xFF 0x05):
  // 0x08 = body length, 0x00 packet id, 0xFF 0x05 protocol, 0x01 0x61 host,
  // 0x63 0xDD port, 0x01 next state, then status request 0x01 0x00.
  const expected = Uint8Array.from([0x08, 0x00, 0xff, 0x05, 0x01, 0x61, 0x63, 0xdd, 0x01, 0x01, 0x00]);
  assert.deepEqual([...mcHandshakePacket("a", 25565)], [...expected]);
});

test("parseMc reads the captured modern status response", () => {
  const parsed = parseMc(FIXTURE_MODERN);
  assert.deepEqual(parsed, {
    players: { online: 3, max: 20 },
    version: "1.20.4",
    motd: "A Fake Server",
  });
});

test("parseMc reads array MOTDs and missing player data", () => {
  assert.deepEqual(parseMc(FIXTURE_ARRAY_MOTD), {
    players: { online: 0, max: 100 },
    version: "Paper 1.21",
    motd: "Hello World",
  });
  assert.deepEqual(parseMc(FIXTURE_NO_PLAYERS), {
    players: null,
    version: "Test",
    motd: "Flat MOTD",
  });
});

test("parseMc returns null until every byte of the response has arrived", () => {
  for (let k = 0; k < FIXTURE_MODERN.length; k++) {
    assert.equal(parseMc(FIXTURE_MODERN.slice(0, k)), null, `prefix length ${k}`);
  }
  assert.notEqual(parseMc(FIXTURE_MODERN), null);
  assert.notEqual(parseMc(join(FIXTURE_MODERN, Uint8Array.from([0x01, 0x02]))), null, "trailing bytes ignored");
});

test("parseMc rejects wrong packet id, invalid JSON, null and truncated packets", () => {
  assert.equal(parseMc(FIXTURE_BAD_PID), null);
  assert.equal(parseMc(FIXTURE_BAD_JSON), null);
  assert.equal(parseMc(FIXTURE_NULL_JSON), null);
  assert.equal(parseMc(FIXTURE_MODERN.slice(0, FIXTURE_MODERN.length - 1)), null);
  assert.equal(parseMc(new Uint8Array(0)), null);
  assert.equal(parseMc("not bytes"), null);
  // Declares a JSON string that runs past the declared packet end.
  const overrun = Uint8Array.from([0x05, 0x00, 0x04, 0x7b, 0x7d, 0x20, 0x20]);
  assert.equal(parseMc(overrun), null);
});

test("parseMc accepts the packet size limit and rejects a complete frame one byte over", () => {
  function frame(size) {
    // At these sizes the string length takes three VarInt bytes; the packet ID takes one.
    const json = Buffer.from('{"description":"At the limit"}'.padEnd(size - 4));
    return join(varint(size), join(Uint8Array.of(0), join(varint(json.length), json)));
  }
  assert.deepEqual(parseMc(frame(MAX_MC_PACKET)), {
    players: null,
    version: null,
    motd: "At the limit",
  });
  const huge = frame(MAX_MC_PACKET + 1);
  assert.equal(parseMc(huge), null);
});

test("motdText strips formatting codes and flattens descriptions", () => {
  assert.equal(motdText("§aHello §lWorld§r"), "Hello World");
  assert.equal(motdText(["§bA", { text: "B §cC" }]), "AB C");
  assert.equal(motdText({ text: "A", extra: [{ text: "B" }, "C"] }), "ABC");
  assert.equal(motdText({ extra: ["only extra"] }), "only extra");
  assert.equal(motdText({}), null);
  assert.equal(motdText(null), null);
  assert.equal(motdText(42), null);
  assert.equal(motdText({ text: { nested: true } }), null);
});
