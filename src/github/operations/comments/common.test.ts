import { describe, expect, test } from "bun:test";
import {
  createCommentBody,
  createFinishedBody,
  createJobRunLink,
} from "./common";
import { updateCommentBody } from "../comment-logic";

describe("tracking comment", () => {
  test("a finished run links each posted review and stops saying it's working", () => {
    const body = createFinishedBody({
      owner: "o",
      repo: "r",
      prNumber: 7,
      runId: "99",
      lanes: [
        { kind: "code", reviewId: 111, findings: 1, coverageComplete: true },
        {
          kind: "security",
          reviewId: 222,
          findings: 0,
          coverageComplete: false,
        },
      ],
      failures: [],
      durationMs: 125_000,
    });
    expect(body).toContain("_review finished_");
    expect(body).toContain("Reviews posted in 2m 5s.");
    expect(body).toContain(
      "[Code review](https://github.com/o/r/pull/7#pullrequestreview-111): 1 finding",
    );
    expect(body).toContain(
      "[Security review](https://github.com/o/r/pull/7#pullrequestreview-222): no findings (coverage incomplete)",
    );
    expect(body).toContain("actions/runs/99");
    expect(body).not.toContain("Working on this PR");
  });

  test("a partly failed run keeps the successful links and names the failure", () => {
    const body = createFinishedBody({
      owner: "o",
      repo: "r",
      prNumber: 7,
      runId: "99",
      lanes: [
        { kind: "code", reviewId: 111, findings: 3, coverageComplete: true },
      ],
      failures: [
        { kind: "security", message: "execute: provider failure:\n timed out" },
      ],
    });
    expect(body).toContain("_review partly finished_");
    expect(body).toContain("3 findings");
    expect(body).toContain(
      "❌ Security review failed: execute: provider failure: timed out",
    );
  });

  test("a failed run no longer keeps the 'Working on this PR…' line", () => {
    const working = createCommentBody(
      createJobRunLink("o", "r", "99"),
      "",
      "default",
    );
    const failed = updateCommentBody({
      currentBody: working,
      actionFailed: true,
      executionDetails: null,
      jobUrl: "https://github.com/o/r/actions/runs/99",
      errorDetails: "boom",
    });
    expect(failed).toContain("corvid encountered an error");
    expect(failed).not.toContain("Working on this PR");
  });
});
