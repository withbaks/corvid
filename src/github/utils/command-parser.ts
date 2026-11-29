/**
 * Command parser for @corvid mentions in GitHub comments and PR bodies.
 *
 * Recognized commands:
 *   - @corvid /review        re-run code review
 *   - @corvid /benchmark     run a fresh code review ignoring prior comments
 *   - @corvid /security      run security review
 *   - @corvid /fix-ci        diagnose failing checks and push a fix
 *   - @corvid /resolve       merge the base branch and resolve conflicts
 *   - @corvid (alone)        respond with help
 *   - @corvid help           respond with help
 *   - @corvid status         respond with most recent run status
 */

import type { GitHubContext } from "../context";

export type CorvidCommand =
  | "review"
  | "benchmark"
  | "security"
  | "fix-ci"
  | "resolve"
  | "help"
  | "status"
  | "default";

export interface ParsedCommand {
  command: CorvidCommand;
  raw: string;
  location: "body" | "comment";
  timestamp?: string | null;
}

/**
 * Parses text to detect @corvid commands.
 * @param text Comment body or PR description.
 * @returns ParsedCommand if found, null otherwise.
 */
export function parseCorvidCommand(text: string): ParsedCommand | null {
  if (!text) {
    return null;
  }

  const reviewMatch = text.match(/@corvid\s+\/review\b/i);
  if (reviewMatch) {
    return {
      command: "review",
      raw: reviewMatch[0],
      location: "body",
    };
  }

  const benchmarkMatch = text.match(/@corvid\s+\/benchmark\b/i);
  if (benchmarkMatch) {
    return {
      command: "benchmark",
      raw: benchmarkMatch[0],
      location: "body",
    };
  }

  const securityMatch = text.match(/@corvid\s+\/security\b/i);
  if (securityMatch) {
    return {
      command: "security",
      raw: securityMatch[0],
      location: "body",
    };
  }

  const fixCiMatch = text.match(/@corvid\s+\/fix-ci(?![\w-])/i);
  if (fixCiMatch) {
    return { command: "fix-ci", raw: fixCiMatch[0], location: "body" };
  }

  const resolveMatch = text.match(/@corvid\s+\/resolve\b/i);
  if (resolveMatch) {
    return { command: "resolve", raw: resolveMatch[0], location: "body" };
  }

  const helpMatch = text.match(/@corvid\s+help\b/i);
  if (helpMatch) {
    return {
      command: "help",
      raw: helpMatch[0],
      location: "body",
    };
  }

  const statusMatch = text.match(/@corvid\s+status\b/i);
  if (statusMatch) {
    return {
      command: "status",
      raw: statusMatch[0],
      location: "body",
    };
  }

  // Bare @corvid mention with no recognized subcommand → default to help.
  const corvidMatch = text.match(/@corvid\b/i);
  if (corvidMatch) {
    return {
      command: "default",
      raw: corvidMatch[0],
      location: "body",
    };
  }

  return null;
}

/**
 * Extracts an corvid command from the GitHub event context.
 * Checks PR body, issue body, comment body, and review comment body in turn.
 */
export function extractCommandFromContext(
  context: GitHubContext,
): ParsedCommand | null {
  if (!context.payload) {
    return null;
  }

  if (
    context.eventName === "pull_request" &&
    "pull_request" in context.payload
  ) {
    const body = context.payload.pull_request.body;
    if (body) {
      const command = parseCorvidCommand(body);
      if (command) {
        return { ...command, location: "body" };
      }
    }
  }

  if (context.eventName === "issues" && "issue" in context.payload) {
    const body = context.payload.issue.body;
    if (body) {
      const command = parseCorvidCommand(body);
      if (command) {
        return { ...command, location: "body" };
      }
    }
  }

  if (context.eventName === "issue_comment" && "comment" in context.payload) {
    const comment = context.payload.comment;
    if (comment.body) {
      const command = parseCorvidCommand(comment.body);
      if (command) {
        return {
          ...command,
          location: "comment",
          timestamp: comment.created_at,
        };
      }
    }
  }

  if (
    context.eventName === "pull_request_review_comment" &&
    "comment" in context.payload
  ) {
    const comment = context.payload.comment;
    if (comment.body) {
      const command = parseCorvidCommand(comment.body);
      if (command) {
        return {
          ...command,
          location: "comment",
          timestamp: comment.created_at,
        };
      }
    }
  }

  if (
    context.eventName === "pull_request_review" &&
    "review" in context.payload
  ) {
    const review = context.payload.review;
    if (review.body) {
      const command = parseCorvidCommand(review.body);
      if (command) {
        return {
          ...command,
          location: "comment",
          timestamp: review.submitted_at,
        };
      }
    }
  }

  return null;
}
