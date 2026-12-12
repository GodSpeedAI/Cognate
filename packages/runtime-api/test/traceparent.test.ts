// SEA-Forge#142 (S2): W3C traceparent parsing — valid shape parses to its trace-id part; anything
// malformed or absent yields undefined so callers ignore the field and never fail the request.
import { describe, expect, test } from "bun:test";
import { isTraceId, parseTraceparent, traceIdFromTraceparent } from "../src/index.ts";
import * as packageRoot from "../src/index.ts";

const TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";
const TRACEPARENT = `00-${TRACE_ID}-00f067aa0ba902b7-01`;

describe("package root exports", () => {
  test("additions are additive: pre-existing root exports remain present", () => {
    for (const name of ["ServiceError", "InvocationFailedError", "caseContextIssues", "applyStateUpdate", "foldState", "validateAssignment"] as const) {
      expect(typeof (packageRoot as Record<string, unknown>)[name], name).toBe("function");
    }
    expect(typeof packageRoot.parseTraceparent).toBe("function");
    expect(typeof packageRoot.traceIdFromTraceparent).toBe("function");
    expect(typeof packageRoot.isTraceId).toBe("function");
  });
});

describe("parseTraceparent", () => {
  test("valid W3C form parses and exposes the trace-id part", () => {
    expect(parseTraceparent(TRACEPARENT)).toEqual({ traceparent: TRACEPARENT, traceId: TRACE_ID });
    expect(traceIdFromTraceparent(TRACEPARENT)).toBe(TRACE_ID);
  });

  test("surrounding whitespace is trimmed before validation", () => {
    expect(parseTraceparent(`  ${TRACEPARENT} `)).toEqual({ traceparent: TRACEPARENT, traceId: TRACE_ID });
  });

  test("absent values yield undefined", () => {
    for (const value of [undefined, null, "", "   ", 42, {}, []]) {
      expect(parseTraceparent(value as never)).toBeUndefined();
      expect(traceIdFromTraceparent(value as never)).toBeUndefined();
    }
  });

  test("malformed values yield undefined, never a throw", () => {
    const malformed = [
      "garbage",
      "00-4bf92f3577b34da6a3ce929d0e0e4736", // missing span-id and flags
      "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7", // missing flags
      `${TRACEPARENT}-extra`, // trailing field
      "00-short-00f067aa0ba902b7-01",
      `00-${TRACE_ID}-short-01`,
      `00-${TRACE_ID}-00f067aa0ba902b7-1`,
      `00-${TRACE_ID}-00f067aa0ba902b7-012`,
      `0-${TRACE_ID}-00f067aa0ba902b7-01`, // version must be 2 hex
      `000-${TRACE_ID}-00f067aa0ba902b7-01`,
      `00-${TRACE_ID.toUpperCase()}-00f067aa0ba902b7-01`, // lowercase hex only
      `00-${"g".repeat(32)}-00f067aa0ba902b7-01`, // non-hex trace-id
      `00-${TRACE_ID}-00f067aa0ba902bg-01`, // non-hex span-id
      TRACE_ID, // a bare trace-id is not a traceparent
    ];
    for (const value of malformed) {
      expect(parseTraceparent(value), value).toBeUndefined();
      expect(traceIdFromTraceparent(value), value).toBeUndefined();
    }
  });
});

describe("isTraceId", () => {
  test("accepts exactly 32 lowercase hex characters", () => {
    expect(isTraceId(TRACE_ID)).toBe(true);
    expect(isTraceId("a".repeat(32))).toBe(true);
  });

  test("rejects everything else", () => {
    for (const value of [TRACE_ID.toUpperCase(), "a".repeat(31), "a".repeat(33), "g".repeat(32), "", undefined, null, 42, TRACEPARENT]) {
      expect(isTraceId(value as never)).toBe(false);
    }
  });
});
