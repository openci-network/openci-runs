import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPORT = join(import.meta.dir, "report.mjs");
const MARKER = "OPENCI_REPORT:";
const CUT = "\n[... log truncated ...]\n";
const CAP = 8000;

type Status = "passed" | "failed" | "error";

function markerBytes(status: Status, log: string): number {
  const line = JSON.stringify({ status, log });
  return MARKER.length + Buffer.from(line, "utf8").toString("base64").length;
}

function runReport(status: Status, log: string) {
  const dir = mkdtempSync(join(tmpdir(), "openci-report-"));
  try {
    const path = join(dir, "result.json");
    writeFileSync(path, `${JSON.stringify({ status, log })}\n`);
    const proc = Bun.spawnSync([process.execPath, REPORT, path], { stdout: "pipe", stderr: "pipe" });
    const raw = proc.stdout.toString();
    expect(proc.stderr.toString()).toBe("");
    expect(raw.endsWith("\n")).toBe(true);
    const line = raw.trimEnd();
    expect(line.startsWith(MARKER)).toBe(true);
    expect(proc.exitCode).toBe(status === "passed" ? 0 : 1);
    const decoded = JSON.parse(Buffer.from(line.slice(MARKER.length), "base64").toString("utf8")) as {
      status: string;
      log: string;
    };
    return { line, ...decoded };
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
}

test("a fitting report is kept byte-for-byte intact", () => {
  const log = "x".repeat(5960);
  const result = runReport("passed", log);
  expect(Buffer.byteLength(result.line)).toBeLessThanOrEqual(CAP);
  expect(result.status).toBe("passed");
  expect(result.log).toBe(log);
});

test("a fitting report keeps JSON escapes and Unicode intact", () => {
  const pattern = Array.from('한😀"\\\n\t\u0001e\u0301{}[]: ,');
  let log = "";
  for (let i = 0; ; i++) {
    const next = log + pattern[i % pattern.length];
    if (markerBytes("failed", next) > CAP) break;
    log = next;
  }
  expect(markerBytes("failed", log)).toBeGreaterThan(CAP - 27);
  const result = runReport("failed", log);
  expect(Buffer.byteLength(result.line)).toBeLessThanOrEqual(CAP);
  expect(result.status).toBe("failed");
  expect(result.log).toBe(log);
});

test("an over-limit report fits under the cap with a notice and useful tail", () => {
  const head = "build output start\n";
  const tail = "\nFAIL src/example.test.ts: expected 1 to be 2";
  const log = head + '한😀"\\\n'.repeat(4000) + tail;
  expect(markerBytes("failed", log)).toBeGreaterThan(CAP);
  const result = runReport("failed", log);
  expect(Buffer.byteLength(result.line)).toBeLessThanOrEqual(CAP);
  expect(result.status).toBe("failed");
  expect(result.log).toContain(CUT);
  expect(result.log.startsWith(head)).toBe(true);
  expect(result.log.endsWith(tail)).toBe(true);
  expect(result.log.length).toBeGreaterThan(head.length + tail.length + CUT.length);
});
