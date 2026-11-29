import { expect, test } from "bun:test";
import { parseCorvidCommand } from "./command-parser";

test("parses benchmark command", () => {
  expect(parseCorvidCommand("@corvid /benchmark")?.command).toBe("benchmark");
});

test("parses review command", () => {
  expect(parseCorvidCommand("@corvid /review")?.command).toBe("review");
});

test("parses bare mention as default", () => {
  expect(parseCorvidCommand("@corvid")?.command).toBe("default");
});

test("parses fix-ci and resolve commands", () => {
  expect(parseCorvidCommand("@corvid /fix-ci please")?.command).toBe("fix-ci");
  expect(parseCorvidCommand("@corvid /resolve")?.command).toBe("resolve");
  expect(parseCorvidCommand("@corvid /fix-cia")?.command).toBe("default");
});
