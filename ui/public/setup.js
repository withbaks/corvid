// Generates the workflow files for the Setup tab.
(function () {
  const ACTION = "withbaks/corvid@v1";

  const quote = (value) =>
    `"${String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

  function inputs(s, extra = []) {
    const lines = ["          openai_api_key: ${{ secrets.OPENAI_API_KEY }}"];
    if (s.appToken)
      lines.push(
        "          github_token: ${{ steps.app-token.outputs.token }}",
      );
    if (s.model !== "gpt-5.5")
      lines.push(
        `          review_model: ${s.model}`,
        `          security_model: ${s.model}`,
      );
    if (s.fixModel) lines.push(`          fix_model: ${s.fixModel}`);
    if (s.effort !== "medium")
      lines.push(`          reasoning_effort: ${s.effort}`);
    if (!s.security) lines.push('          run_security: "false"');
    if (s.validator) lines.push('          enable_validator: "true"');
    if (!s.incremental) lines.push('          incremental_review: "false"');
    if (s.verify.trim())
      lines.push(`          verify_command: ${quote(s.verify.trim())}`);
    if (s.prodtruth)
      lines.push(
        "          prodtruth_url: ${{ vars.PRODTRUTH_URL }}",
        "          prodtruth_organization_id: ${{ vars.PRODTRUTH_ORGANIZATION_ID }}",
        "          prodtruth_project_id: ${{ vars.PRODTRUTH_PROJECT_ID }}",
        "          prodtruth_token: ${{ secrets.PRODTRUTH_TOKEN }}",
      );
    if (s.posthog)
      lines.push(
        "          posthog_host: ${{ vars.POSTHOG_HOST }}",
        "          posthog_project_id: ${{ vars.POSTHOG_PROJECT_ID }}",
        "          posthog_api_key: ${{ secrets.POSTHOG_API_KEY }}",
      );
    return [...lines, ...extra].join("\n");
  }

  function appTokenStep(s) {
    if (!s.appToken) return "";
    return `
      - name: Create GitHub App token
        id: app-token
        uses: actions/create-github-app-token@v2
        with:
          app-id: \${{ vars.CORVID_APP_ID }}
          private-key: \${{ secrets.CORVID_APP_PRIVATE_KEY }}
`;
  }

  function mainWorkflow(s) {
    return `name: corvid

on:
  pull_request:
    types: [opened, synchronize, reopened]
  issue_comment:
    types: [created]
  pull_request_review_comment:
    types: [created]

permissions:
  contents: write        # /fix-ci and /resolve push commits
  pull-requests: write
  issues: write
  actions: read          # read failed job logs
  checks: read

concurrency:
  group: corvid-\${{ github.event_name }}-\${{ github.event.pull_request.number || github.event.issue.number || github.run_id }}
  cancel-in-progress: \${{ github.event_name == 'pull_request' }}

jobs:
  corvid:
    # Comment commands only start a run for the owner, members and collaborators.
    # corvid checks write access again before acting; this skips runs for everyone else.
    if: >-
      github.actor != 'github-actions[bot]' &&
      (github.event_name == 'pull_request' ||
       contains(fromJSON('["OWNER","MEMBER","COLLABORATOR"]'), github.event.comment.author_association))
    runs-on: ubuntu-latest
    timeout-minutes: 75
    steps:${appTokenStep(s)}
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0

      - uses: ${ACTION}
        with:
${inputs(s)}
`;
  }

  function autofixWorkflow(s) {
    const watched = s.watch
      .split(",")
      .map((name) => name.trim())
      .filter(Boolean)
      .map(quote)
      .join(", ");
    return `name: corvid auto-fix

on:
  workflow_run:
    workflows: [${watched || '"ci"'}]
    types: [completed]

permissions:
  contents: write
  pull-requests: write
  issues: write
  actions: read
  checks: read

concurrency:
  group: corvid-autofix-\${{ github.event.workflow_run.head_branch }}
  cancel-in-progress: false

jobs:
  fix:
    if: >-
      github.event.workflow_run.conclusion == 'failure' &&
      github.event.workflow_run.event == 'pull_request' &&
      github.event.workflow_run.head_repository.full_name == github.repository
    runs-on: ubuntu-latest
    timeout-minutes: 45
    steps:${appTokenStep(s)}
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0

      - uses: ${ACTION}
        with:
${inputs(s, ['          auto_fix_ci: "true"'])}
`;
  }

  window.corvidSetup = function generate(settings) {
    const files = [
      { name: ".github/workflows/corvid.yml", body: mainWorkflow(settings) },
    ];
    if (settings.autofix)
      files.push({
        name: ".github/workflows/corvid-autofix.yml",
        body: autofixWorkflow(settings),
      });
    return files;
  };
})();
