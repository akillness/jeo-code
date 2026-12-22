import { describe, expect, test } from "bun:test";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
  KIND_CMD_JSON,
  KIND_EVT_DATA,
  KIND_EVT_JSON,
  MAX_FRAME_BYTES,
  PROTOCOL_VERSION,
} from "../src/bot/protocol";

const repoRoot = path.resolve(import.meta.dir, "..");
const wireRsPath = path.join(repoRoot, "native", "jeo-botd", "src", "wire.rs");
const cargoTomlPath = path.join(repoRoot, "native", "jeo-botd", "Cargo.toml");

describe("jeo-botd Rust/TypeScript wire and dependency boundary", () => {
  test("wire.rs constants match src/bot/protocol.ts (when present)", async () => {
    if (!fsSync.existsSync(wireRsPath)) {
      console.log("[skip] native/jeo-botd/src/wire.rs not yet present");
      return;
    }
    const src = await fs.readFile(wireRsPath, "utf8");
    expect(src).toContain(`"${PROTOCOL_VERSION}"`);
    expect(src).toMatch(/MAX_FRAME_BYTES\s*:\s*usize\s*=\s*(?:16\s*\*\s*1024\s*\*\s*1024|16_?777_?216)/);
    expect(MAX_FRAME_BYTES).toBe(16 * 1024 * 1024);
    expect(src).toContain(`KIND_CMD_JSON: u8 = 0x0${KIND_CMD_JSON.toString(16)}`);
    expect(src).toContain(`KIND_EVT_JSON: u8 = 0x${KIND_EVT_JSON.toString(16)}`);
    expect(src).toContain(`KIND_EVT_DATA: u8 = 0x${KIND_EVT_DATA.toString(16)}`);
    expect(src).toContain("checked_add(1)");
    expect(src).toContain("let payload_len = body_len - 1;");
  });

  test("Cargo.toml stays lean without tokio, alacritty_terminal, or openssl (when present)", async () => {
    if (!fsSync.existsSync(cargoTomlPath)) {
      console.log("[skip] native/jeo-botd/Cargo.toml not yet present");
      return;
    }
    const toml = await fs.readFile(cargoTomlPath, "utf8");
    expect(toml).not.toMatch(/^\s*tokio\s*=/m);
    expect(toml).not.toMatch(/^\s*alacritty_terminal\s*=/m);
    expect(toml).not.toMatch(/^\s*openssl(?:-sys)?\s*=/m);
  });
});
