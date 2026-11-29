(function () {
  const $ = (sel, root = document) => root.querySelector(sel);
  const esc = window.escapeHtml;
  const md = window.renderMarkdown;
  const state = {
    status: { openai: false, model: "", verifyCommand: null },
    repos: [],
    repo: null,
    pulls: [],
    filter: "all",
    pr: null, // detail payload
    files: null, // diff files for the open PR
    runs: [], // runs for the open PR
    activeRun: null, // full run shown in the run panel
    tab: "overview",
    where: localStorage.getItem("corvid.where") || "local",
  };

  async function api(path, options = {}) {
    const response = await fetch(`/api${path}`, {
      ...options,
      headers: {
        "content-type": "application/json",
        ...(options.headers || {}),
      },
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok)
      throw new Error(data.error || `Request failed (${response.status})`);
    return data;
  }
  const post = (path, body = {}) =>
    api(path, { method: "POST", body: JSON.stringify(body) });

  function toast(message, kind = "info") {
    const el = $("#toast");
    el.textContent = message;
    el.className = `show ${kind}`;
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => (el.className = ""), 4500);
  }

  const ago = (iso) => {
    if (!iso) return "";
    const s = (Date.now() - new Date(iso).getTime()) / 1000;
    if (s < 60) return "just now";
    if (s < 3600) return `${Math.floor(s / 60)}m ago`;
    if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
    return `${Math.floor(s / 86400)}d ago`;
  };
  const duration = (from, to) => {
    const s = Math.max(
      0,
      Math.round(((to ? new Date(to) : new Date()) - new Date(from)) / 1000),
    );
    return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
  };
  const money = (n) =>
    n ? `$${n < 0.01 ? n.toFixed(4) : n.toFixed(2)}` : "$0";
  const tokens = (n) =>
    n >= 1000 ? `${(n / 1000).toFixed(n >= 100000 ? 0 : 1)}k` : String(n || 0);
  const skeleton = (n) =>
    Array.from({ length: n }, () => '<li class="skeleton"></li>').join("");

  // ── badges ───────────────────────────────────────────────────────
  const CI = {
    SUCCESS: ["ok", "CI passing"],
    FAILURE: ["bad", "CI failing"],
    ERROR: ["bad", "CI error"],
    PENDING: ["wait", "CI running"],
    EXPECTED: ["wait", "CI expected"],
  };
  const ciBadge = (s) => {
    const [tone, label] = CI[s] || ["none", "No CI"];
    return `<span class="badge ${tone}"><i></i>${label}</span>`;
  };
  const mergeBadge = (m) =>
    m === "CONFLICTING" || m === false
      ? '<span class="badge bad"><i></i>Conflicts</span>'
      : m === "MERGEABLE" || m === true
        ? '<span class="badge ok"><i></i>Mergeable</span>'
        : '<span class="badge none"><i></i>Checking</span>';
  const RUN_LABEL = {
    review: "Review",
    "fix-ci": "Fix CI",
    "fix-prod": "Fix production error",
    resolve: "Resolve conflicts",
    ask: "Question",
  };
  const statusBadge = (run) => {
    const outcome = run.outcome || run.result?.outcome;
    if (run.status === "running")
      return '<span class="badge wait"><i class="pulse"></i>Running</span>';
    if (run.status === "failed")
      return '<span class="badge bad"><i></i>Failed</span>';
    if (run.status === "discarded")
      return '<span class="badge none"><i></i>Discarded</span>';
    if (run.pushed) return '<span class="badge ok"><i></i>Pushed</span>';
    if (outcome === "ready")
      return '<span class="badge brand"><i></i>Ready to push</span>';
    if (outcome === "needs_human")
      return '<span class="badge wait"><i></i>Needs a person</span>';
    if (outcome === "no_change" || outcome === "skipped")
      return '<span class="badge none"><i></i>Nothing to do</span>';
    return '<span class="badge ok"><i></i>Done</span>';
  };

  // ── repositories & PR list ───────────────────────────────────────
  function renderRepos() {
    const q = $("#repo-filter").value.trim().toLowerCase();
    const list = state.repos.filter((r) =>
      r.fullName.toLowerCase().includes(q),
    );
    $("#repo-list").innerHTML =
      list
        .map(
          (
            r,
          ) => `<li><button class="row repo ${state.repo === r.fullName ? "active" : ""}" data-repo="${esc(r.fullName)}">
            <span class="repo-name" title="${esc(r.fullName)}"><strong>${esc(r.name)}</strong><span class="muted small">${esc(r.owner)}</span></span>
            ${r.private ? '<span class="tag">private</span>' : ""}
          </button></li>`,
        )
        .join("") || '<li class="empty small">No repositories match.</li>';
  }

  async function selectRepo(fullName) {
    if (state.repo === fullName && state.pulls.length) return renderPulls();
    state.repo = fullName;
    state.pulls = [];
    state.pr = null;
    renderRepos();
    $("#repo-title").textContent = fullName;
    $("#pr-list").innerHTML = skeleton(5);
    $("#detail").innerHTML =
      '<div class="empty"><p>Select a pull request.</p></div>';
    try {
      state.pulls = await api(`/repos/${fullName}/pulls`);
      renderPulls();
    } catch (error) {
      $("#pr-list").innerHTML =
        `<li class="empty small error">${esc(error.message)}</li>`;
    }
  }

  function matches(pr) {
    if (state.filter === "failing")
      return pr.ci === "FAILURE" || pr.ci === "ERROR";
    if (state.filter === "conflicts") return pr.mergeable === "CONFLICTING";
    if (state.filter === "unreviewed") return !pr.corvid.length;
    return true;
  }

  function renderPulls() {
    const list = state.pulls.filter(matches);
    $("#pr-list").innerHTML =
      list
        .map(
          (
            pr,
          ) => `<li><button class="row pr ${state.pr?.number === pr.number ? "active" : ""}" data-pr="${pr.number}">
            <span class="pr-top"><span class="num">#${pr.number}</span><span class="pr-title">${esc(pr.title)}</span>${pr.draft ? '<span class="tag">draft</span>' : ""}</span>
            <span class="pr-meta">${esc(pr.author)} · ${esc(pr.head)} → ${esc(pr.base)} · ${ago(pr.updatedAt)}</span>
            <span class="pr-badges">${ciBadge(pr.ci)}${mergeBadge(pr.mergeable)}${pr.corvid.length ? '<span class="badge brand"><i></i>Reviewed</span>' : ""}</span>
          </button></li>`,
        )
        .join("") ||
      `<li class="empty small">${state.pulls.length ? "No pull requests match this filter." : "No open pull requests."}</li>`;
  }

  // ── PR detail ────────────────────────────────────────────────────
  async function selectPr(number) {
    state.pr = { number };
    state.files = null;
    state.signals = null;
    state.editingConnections = false;
    state.activeRun = null;
    state.tab = "overview";
    renderPulls();
    $("#detail").innerHTML = `<div class="loading">${skeleton(3)}</div>`;
    try {
      const [owner, repo] = state.repo.split("/");
      const [pr, runs] = await Promise.all([
        api(`/repos/${state.repo}/pulls/${number}`),
        api(`/runs?${new URLSearchParams({ owner, repo, number })}`),
      ]);
      if (state.pr?.number !== number) return;
      state.pr = pr;
      state.runs = runs;
      const latest = runs.find((r) => r.status === "running") || runs[0];
      if (latest) await openRun(latest.id, false);
      renderDetail();
      watchRuns();
    } catch (error) {
      $("#detail").innerHTML =
        `<div class="empty error"><p>${esc(error.message)}</p></div>`;
    }
  }

  const failingCheck = (pr) =>
    pr.checks.some((c) =>
      ["failure", "timed_out", "startup_failure"].includes(c.conclusion),
    );
  const hasConflicts = (pr) =>
    pr.mergeable === false || pr.mergeableState === "dirty";
  const runningType = (type) =>
    state.runs.some((r) => r.type === type && r.status === "running");

  function renderDetail() {
    const pr = state.pr;
    if (!pr?.title) return;
    const failing = failingCheck(pr);
    const conflicts = hasConflicts(pr);
    const local = state.where === "local";
    const localBlocked = local && !state.status.openai;
    const btn = (action, label, { primary, disabled, hint } = {}) =>
      `<button class="btn ${primary ? "primary" : ""}" data-action="${action}" ${disabled ? "disabled" : ""} title="${esc(hint || "")}">${label}</button>`;
    const ciState = failing
      ? "FAILURE"
      : pr.checks.length
        ? pr.checks.every((c) => c.status === "completed")
          ? "SUCCESS"
          : "PENDING"
        : null;
    const count = (n) => (n ? ` <span class="count">${n}</span>` : "");
    const localFindings =
      localReview()?.result.lanes.reduce((n, l) => n + l.findings.length, 0) ||
      0;
    const busy = (type) => local && runningType(type);

    $("#detail").innerHTML = `
      <div class="detail-head">
        <div class="eyebrow"><a href="${esc(pr.url)}" target="_blank" rel="noopener">${esc(state.repo)} #${pr.number} ↗</a></div>
        <h2>${esc(pr.title)}</h2>
        <p class="muted">${esc(pr.author || "")} wants to merge <code>${esc(pr.head)}</code> into <code>${esc(pr.base)}</code>
          · <span class="add">+${pr.additions}</span> <span class="del">−${pr.deletions}</span> in ${pr.changedFiles} files</p>
        <div class="pr-badges">${ciBadge(ciState)}${mergeBadge(conflicts ? false : pr.mergeable)}${pr.fork ? '<span class="badge none"><i></i>From a fork</span>' : ""}</div>
      </div>

      <div class="toolbar">
        <div class="actions">
          ${btn("review", busy("review") ? "Reviewing…" : "Review", { primary: !failing && !conflicts, disabled: localBlocked || busy("review") })}
          ${btn("fix-ci", busy("fix-ci") ? "Fixing…" : "Fix CI", { primary: failing, disabled: localBlocked || !failing || busy("fix-ci") || (!local && pr.fork), hint: failing ? "" : "No failing checks" })}
          ${btn("resolve", busy("resolve") ? "Resolving…" : "Resolve conflicts", { primary: conflicts, disabled: localBlocked || busy("resolve") || (!local && pr.fork) })}
        </div>
        <div class="where" role="radiogroup" aria-label="Where corvid runs">
          <button data-where="local" class="${local ? "active" : ""}" role="radio" aria-checked="${local}" title="Runs on this computer. Results stay here until you push or publish.">This computer</button>
          <button data-where="github" class="${local ? "" : "active"}" role="radio" aria-checked="${!local}" title="Posts an @corvid comment so your GitHub workflow runs it.">GitHub Actions</button>
        </div>
      </div>
      ${
        localBlocked
          ? `<p class="note">To run on this computer, restart the dashboard with <code>OPENAI_API_KEY</code> set (for example in a <code>.env</code> file next to package.json), or switch to GitHub Actions.</p>`
          : local
            ? `<p class="hint">Runs here with <code>${esc(state.status.model)}</code>. ${checksWhere()} Nothing is posted or pushed unless you choose to.</p>`
            : `<p class="hint">Posts an <code>@corvid</code> comment from your account; your repository's corvid workflow does the work.</p>`
      }

      <div id="run-panel">${runPanel()}</div>

      <nav class="subtabs" role="tablist">
        ${["overview", "files", "production", "ask", "history"]
          .map((t) => {
            const label = {
              overview: "Overview",
              files: `Files${count(pr.changedFiles)}`,
              production: `Production${state.signals?.related?.length ? ` <span class="count hot">${state.signals.related.length}</span>` : ""}`,
              ask: "Ask",
              history: `History${count(state.runs.length)}`,
            }[t];
            return `<button role="tab" data-tab-detail="${t}" aria-selected="${state.tab === t}">${label}</button>`;
          })
          .join("")}
        ${localFindings ? `<span class="muted small tab-note">${localFindings} private finding${localFindings > 1 ? "s" : ""} shown in Files</span>` : ""}
      </nav>
      <div id="tab-body">${tabBody()}</div>`;
    if (state.tab === "files") loadFiles();
    if (state.tab === "production") loadSignals();
  }

  /** Where fixes get checked, in words: the sandbox setting and whether Docker is up. */
  function checksWhere() {
    const { sandbox, docker, verifyCommand } = state.status;
    const what = verifyCommand
      ? `<code>${esc(verifyCommand)}</code>`
      : "the repository's own checks";
    if (sandbox === "host")
      return `Fixes are checked with ${what}, run directly on this computer.`;
    if (docker)
      return `Fixes are checked with ${what}, run in a Docker sandbox.`;
    if (sandbox === "docker")
      return `<span class="error">Docker isn't running, and the sandbox is set to docker, so fixes can't be checked. Start Docker.</span>`;
    return `Fixes are checked with ${what}, run directly on this computer. Start Docker to run them in a sandbox.`;
  }

  function tabBody() {
    const pr = state.pr;
    if (state.tab === "files") return `<div id="files">${skeleton(3)}</div>`;
    if (state.tab === "ask") return askTab();
    if (state.tab === "production")
      return `<div id="production">${skeleton(3)}</div>`;
    if (state.tab === "history") return historyList(state.runs, false);
    return `
      <section class="card"><h3>Findings posted on GitHub</h3>${findingsList(pr.findings, true)}</section>
      <div class="grid2">
        <section class="card"><h3>Checks on <code>${esc(pr.headSha.slice(0, 7))}</code></h3>${checksSection(pr.checks)}</section>
        <section class="card"><h3>corvid on GitHub</h3>${
          pr.activity.length
            ? pr.activity
                .slice()
                .reverse()
                .map(
                  (a) =>
                    `<article class="activity"><div class="muted small">${ago(a.updatedAt)} · <a href="${esc(a.url)}" target="_blank" rel="noopener">view</a></div><div class="md">${md(a.body)}</div></article>`,
                )
                .join("")
            : '<p class="muted">No corvid comments yet.</p>'
        }</section>
      </div>
      ${pr.reviews
        .map(
          (
            r,
          ) => `<section class="card"><h3>${esc(r.kind)} review ${r.stale ? '<span class="tag">older commit</span>' : ""}
            <span class="muted small">${ago(r.submittedAt)}</span></h3><div class="md">${md(r.body)}</div></section>`,
        )
        .join("")}`;
  }

  // ── findings ─────────────────────────────────────────────────────
  const SEV_ORDER = { P0: 0, P1: 1, P2: 2, nit: 3, note: 4 };
  function findingsList(findings, fromGithub) {
    if (!findings.length)
      return `<p class="muted">${fromGithub ? "No inline findings in corvid's latest reviews." : "No findings: nothing worth flagging."}</p>`;
    const counts = findings.reduce(
      (acc, f) => ((acc[f.severity] = (acc[f.severity] || 0) + 1), acc),
      {},
    );
    const summary = Object.keys(SEV_ORDER)
      .filter((s) => counts[s])
      .map(
        (s) =>
          `<span class="sev sev-${s.toLowerCase()}">${counts[s]} ${s}</span>`,
      )
      .join("");
    const items = [...findings]
      .sort(
        (a, b) => (SEV_ORDER[a.severity] ?? 5) - (SEV_ORDER[b.severity] ?? 5),
      )
      .map(
        (
          f,
        ) => `<details class="finding" ${f.severity === "P0" || f.severity === "P1" ? "open" : ""}>
          <summary><span class="sev sev-${esc(f.severity.toLowerCase())}">${esc(f.severity)}</span>
            <button class="loc linkish" data-goto="${esc(f.path)}" data-line="${f.line || ""}">${esc(f.path)}${f.line ? `:${f.line}` : ""}</button>
            <span class="muted kind">${esc(f.kind || "")}${f.outdated ? " · outdated" : ""}</span></summary>
          <div class="md">${md(f.body)}</div>
          ${f.url ? `<a class="link" href="${esc(f.url)}" target="_blank" rel="noopener">Open on GitHub ↗</a>` : ""}
        </details>`,
      )
      .join("");
    return `<div class="sev-summary">${summary}</div>${items}`;
  }

  function checksSection(checks) {
    if (!checks.length)
      return '<p class="muted">No checks reported for the head commit.</p>';
    const tone = (c) =>
      c.status !== "completed"
        ? "wait"
        : ["success", "skipped", "neutral"].includes(c.conclusion)
          ? "ok"
          : "bad";
    return `<ul class="checks">${[...checks]
      .sort(
        (a, b) => (tone(a) === "bad" ? -1 : 0) - (tone(b) === "bad" ? -1 : 0),
      )
      .map(
        (c) =>
          `<li><span class="dot ${tone(c)}"></span><a href="${esc(c.url || "#")}" target="_blank" rel="noopener">${esc(c.name)}</a><span class="muted">${esc(c.status === "completed" ? c.conclusion || "" : c.status)}</span></li>`,
      )
      .join("")}</ul>`;
  }

  // ── diff rendering ───────────────────────────────────────────────
  /** Renders a unified diff; `notes` maps "R:<line>" / "L:<line>" to HTML shown under that line. */
  function renderHunks(patch, notes = new Map()) {
    if (!patch)
      return '<p class="muted pad">Diff not available (binary or too large).</p>';
    let oldLine = 0;
    let newLine = 0;
    const rows = [];
    for (const raw of patch.split("\n")) {
      const hunk = raw.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      if (hunk) {
        oldLine = Number(hunk[1]);
        newLine = Number(hunk[2]);
        rows.push(
          `<tr class="hunk"><td></td><td></td><td>${esc(raw)}</td></tr>`,
        );
        continue;
      }
      if (raw.startsWith("\\")) continue;
      let cls = "ctx";
      let o = "";
      let n = "";
      if (raw.startsWith("+")) {
        cls = "add";
        n = newLine++;
      } else if (raw.startsWith("-")) {
        cls = "del";
        o = oldLine++;
      } else {
        o = oldLine++;
        n = newLine++;
      }
      rows.push(
        `<tr class="${cls}" ${n !== "" ? `data-new="${n}"` : ""}><td class="ln">${o}</td><td class="ln">${n}</td><td><code>${esc(raw) || " "}</code></td></tr>`,
      );
      const note =
        (n !== "" && notes.get(`R:${n}`)) ||
        (cls === "del" && notes.get(`L:${o}`));
      if (note)
        rows.push(`<tr class="note-row"><td colspan="3">${note}</td></tr>`);
    }
    return `<div class="diff-wrap"><table class="diff">${rows.join("")}</table></div>`;
  }

  /** Splits a multi-file git diff into per-file patches. */
  function splitPatch(text) {
    return text
      .split(/^diff --git /m)
      .slice(1)
      .map((chunk) => {
        const path =
          chunk.match(/^\+\+\+ b\/(.+)$/m)?.[1] ||
          chunk.match(/^a\/(\S+)/)?.[1] ||
          "file";
        const start = chunk.search(/^@@/m);
        const body = start >= 0 ? chunk.slice(start) : "";
        return {
          path,
          patch: body,
          additions: (body.match(/^\+/gm) || []).length,
          deletions: (body.match(/^-/gm) || []).length,
        };
      });
  }

  // Hunks render when a file is opened, so very large pull requests stay fast.
  const lazyFiles = new Map();
  function fileBlock(file, notes, open, idPrefix = "file") {
    const n = notes.size;
    const id = `${idPrefix}-${file.path}`;
    lazyFiles.set(id, { file, notes });
    return `<details class="file-diff" ${open ? "open" : ""} id="${esc(id)}" data-lazy="${open ? "done" : "pending"}">
      <summary><code>${esc(file.path)}</code>
        ${file.status && file.status !== "modified" ? `<span class="tag">${esc(file.status)}</span>` : ""}
        ${n ? `<span class="badge brand"><i></i>${n} finding${n > 1 ? "s" : ""}</span>` : ""}
        <span class="stat"><span class="add">+${file.additions}</span> <span class="del">−${file.deletions}</span></span></summary>
      ${open ? renderHunks(file.patch, notes) : ""}
    </details>`;
  }

  function hydrate(details) {
    if (details.dataset.lazy !== "pending") return;
    const entry = lazyFiles.get(details.id);
    if (!entry) return;
    details.dataset.lazy = "done";
    details.insertAdjacentHTML(
      "beforeend",
      renderHunks(entry.file.patch, entry.notes),
    );
  }

  /** The review run whose findings are overlaid on the diff: the one open in the panel. */
  function localReview() {
    const run = state.activeRun;
    return run && run.type === "review" && run.status === "done" && run.result
      ? run
      : null;
  }

  function noteHtml(f, local) {
    return `<div class="inline-note ${local ? "local" : ""}"><div class="note-head"><span class="sev sev-${esc(f.severity.toLowerCase())}">${esc(f.severity)}</span>
      <span class="muted small">${local ? `private ${esc(f.kind)} review` : `posted ${esc(f.kind || "")} review`}</span></div><div class="md">${md(f.body)}</div></div>`;
  }

  async function loadFiles() {
    try {
      if (!state.files)
        state.files = await api(
          `/repos/${state.repo}/pulls/${state.pr.number}/files`,
        );
      const notesByFile = new Map();
      const add = (f, local) => {
        if (!notesByFile.has(f.path)) notesByFile.set(f.path, new Map());
        const key = `${f.side === "LEFT" ? "L" : "R"}:${f.line}`;
        const map = notesByFile.get(f.path);
        map.set(key, (map.get(key) || "") + noteHtml(f, local));
      };
      state.pr.findings
        .filter((f) => !f.outdated)
        .forEach((f) => add(f, false));
      localReview()?.result.lanes.forEach((lane) =>
        lane.findings.forEach((f) => add({ ...f, kind: lane.kind }, true)),
      );
      const host = $("#files");
      if (!host) return;
      host.innerHTML = state.files.length
        ? state.files
            .map((file, i) =>
              fileBlock(
                file,
                notesByFile.get(file.path) || new Map(),
                i < 8 || notesByFile.has(file.path),
              ),
            )
            .join("")
        : '<p class="muted">No changed files.</p>';
      if (state.pendingGoto) {
        gotoLine(state.pendingGoto.path, state.pendingGoto.line);
        state.pendingGoto = null;
      }
    } catch (error) {
      const host = $("#files");
      if (host) host.innerHTML = `<p class="error">${esc(error.message)}</p>`;
    }
  }

  function gotoLine(path, line) {
    const block = document.getElementById(`file-${path}`);
    if (!block) return toast(`${path} is not part of this diff.`);
    hydrate(block);
    block.open = true;
    const row = line ? block.querySelector(`tr[data-new="${line}"]`) : null;
    (row || block).scrollIntoView({ behavior: "smooth", block: "center" });
    if (row) {
      row.classList.add("flash");
      setTimeout(() => row.classList.remove("flash"), 1800);
    }
  }

  // ── runs ─────────────────────────────────────────────────────────
  async function openRun(id, rerender = true) {
    try {
      state.activeRun = await api(`/runs/${id}`);
    } catch (error) {
      toast(error.message, "bad");
    }
    if (rerender) renderDetail();
  }

  function runPanel() {
    const run = state.activeRun;
    if (!run) return "";
    const live = run.status === "running";
    const meta = [
      esc(run.model),
      live
        ? `running for ${duration(run.createdAt)}`
        : `${ago(run.finishedAt)}, took ${duration(run.createdAt, run.finishedAt)}`,
      `${tokens(run.usage.totalTokens)} tokens`,
      money(run.usage.cost),
    ].join(" · ");
    let body;
    if (live)
      body = `<pre class="log">${run.logs.slice(-8).map(esc).join("\n") || "Starting…"}</pre>`;
    else if (run.status === "failed")
      body = `<p class="error">${esc(run.error || "Failed")}</p><details><summary class="muted small">Full log</summary><pre class="log">${run.logs.map(esc).join("\n")}</pre></details>`;
    else body = runResult(run);
    return `<section class="card run ${live ? "live" : ""}">
      <div class="run-head"><h3>${statusBadge(run)} ${RUN_LABEL[run.type]}${run.question ? `: <span class="q">${esc(run.question)}</span>` : run.signal ? `: <span class="q">${esc(run.signal.kind)}: ${esc(run.signal.message)}</span>` : ""}</h3>
        <button class="icon-btn" data-close-run title="Hide" aria-label="Hide run">×</button></div>
      <div class="muted small run-meta">${meta}</div>
      ${body}
    </section>`;
  }

  function runResult(run) {
    const r = run.result;
    if (!r) return "";
    if (run.type === "review") {
      const published = new Set((run.published || []).map((p) => p.kind));
      const lanes = r.lanes
        .map(
          (lane) => `<div class="lane">
            <div class="lane-head"><strong>${esc(lane.kind)} review</strong>
              ${lane.coverageComplete ? "" : '<span class="tag">coverage incomplete</span>'}
              <span class="spacer"></span>
              ${published.has(lane.kind) ? '<span class="badge ok"><i></i>Published</span>' : `<button class="btn small" data-publish="${esc(lane.kind)}">Publish to GitHub</button>`}
            </div>
            ${lane.summary ? `<div class="md summary">${md(lane.summary)}</div>` : ""}
            ${findingsList(
              lane.findings.map((f) => ({ ...f, kind: lane.kind })),
              false,
            )}
            ${
              lane.rejected.length
                ? `<details class="rejected"><summary class="muted small">${lane.rejected.length} candidate finding${lane.rejected.length > 1 ? "s" : ""} dropped on a second look</summary><ul>${lane.rejected.map((x) => `<li><code>${esc(x.path)}:${x.line}</code> ${esc(x.reason)}</li>`).join("")}</ul></details>`
                : ""
            }
          </div>`,
        )
        .join("");
      const failures = r.failures
        .map(
          (f) =>
            `<p class="error">${esc(f.kind)} review failed: ${esc(f.error)}</p>`,
        )
        .join("");
      const informed = r.signals
        ? `<p class="hint">${r.signals.related ? `Informed by ${r.signals.related} production error group${r.signals.related > 1 ? "s" : ""} that touch this pull request.` : "No production errors touch this pull request."}${r.signals.errors.length ? ` (${r.signals.errors.map(esc).join("; ")})` : ""}</p>`
        : "";
      return `<p class="hint">Private to you until you publish it.</p>${informed}${lanes}${failures}`;
    }
    if (run.type === "ask") {
      return `<div class="md answer">${md(r.answer)}</div>${
        r.references.length
          ? `<ul class="refs">${r.references.map((ref) => `<li><button class="linkish" data-goto="${esc(ref.path)}" data-line="${ref.line || ""}"><code>${esc(ref.path)}${ref.line ? `:${ref.line}` : ""}</code></button> <span class="muted">${esc(ref.note)}</span></li>`).join("")}</ul>`
          : ""
      }`;
    }
    // fix-ci / resolve
    const ready = r.outcome === "ready";
    const open = !run.pushed && run.status !== "discarded";
    const actions = ready
      ? `<div class="actions">
          ${run.pushed ? `<span class="badge ok"><i></i>Pushed ${esc(run.pushed.sha.slice(0, 7))} to ${esc(r.headRef)}</span>` : ""}
          ${open ? (r.canPush ? `<button class="btn primary" data-push>Push to ${esc(r.headRef)}</button>` : '<span class="muted small">This branch is on a fork, so download the patch and apply it there.</span>') : ""}
          <a class="btn" href="/api/runs/${esc(run.id)}/patch" download>Download patch</a>
          ${open ? '<button class="btn ghost" data-discard>Discard</button>' : ""}
        </div>`
      : "";
    const files = ready ? splitPatch(r.patch || "") : [];
    return `<div class="md">${md(r.summary || r.reason || "")}</div>
      ${ready ? `${open ? '<p class="hint">Preview only: nothing has been pushed.</p>' : ""}${actions}<div class="preview-files">${files.map((f) => fileBlock(f, new Map(), true, "preview")).join("")}</div>` : ""}`;
  }

  function historyList(runs, global) {
    if (!runs.length)
      return `<p class="muted">${global ? "No runs yet. Open a pull request and press Review, Fix CI, Resolve conflicts, or ask a question." : "Nothing has run on this computer for this pull request yet."}</p>`;
    return `<table class="runs"><thead><tr><th>When</th>${global ? "<th>Pull request</th>" : ""}<th>What</th><th>Status</th><th class="num">Tokens</th><th class="num">Cost</th></tr></thead><tbody>${runs
      .map(
        (
          run,
        ) => `<tr data-open-run="${esc(run.id)}" data-run-repo="${esc(`${run.owner}/${run.repo}`)}" data-run-pr="${run.number}" tabindex="0">
          <td>${ago(run.createdAt)}</td>
          ${global ? `<td>${esc(run.owner)}/${esc(run.repo)} #${run.number}<div class="muted small clip">${esc(run.title)}</div></td>` : ""}
          <td>${RUN_LABEL[run.type]}${run.question ? `<div class="muted small clip">${esc(run.question)}</div>` : ""}${run.findings != null ? `<div class="muted small">${run.findings} finding${run.findings === 1 ? "" : "s"}</div>` : ""}</td>
          <td>${statusBadge(run)}</td>
          <td class="num">${tokens(run.usage.totalTokens)}</td>
          <td class="num">${money(run.usage.cost)}</td>
        </tr>`,
      )
      .join("")}</tbody></table>`;
  }

  // ── production signals ───────────────────────────────────────────
  async function loadSignals(fresh = false) {
    const host = () => $("#production");
    try {
      if (!state.signals || fresh) {
        if (host()) host().innerHTML = skeleton(3);
        state.signals = await api(
          `/repos/${state.repo}/pulls/${state.pr.number}/signals${fresh ? "?fresh=1" : ""}`,
        );
        if (state.signals.connected && state.signals.related?.length) {
          // Refresh the tab badge without losing the tab.
          const tab = document.querySelector('[data-tab-detail="production"]');
          if (tab)
            tab.innerHTML = `Production <span class="count hot">${state.signals.related.length}</span>`;
        }
      }
      if (!host()) return;
      if (!state.signals.connected || state.editingConnections) {
        state.connections = await api(`/repos/${state.repo}/connections`);
        host().innerHTML = connectionForm();
        return;
      }
      host().innerHTML = signalsView(state.signals);
    } catch (error) {
      if (host())
        host().innerHTML = `<p class="error">${esc(error.message)}</p>`;
    }
  }

  function connectionForm() {
    const pt = state.connections?.prodtruth || {};
    const ph = state.connections?.posthog || {};
    return `<section class="card">
      <h3>Connect production data for ${esc(state.repo)}</h3>
      <p class="muted small">corvid matches recent production errors to the files and routes this pull request changes, uses them as evidence in reviews, and can fix them. Keys are saved only on this computer, in <code>~/.corvid/connections.json</code>, readable by you alone.</p>
      <form id="connections-form" class="conn-form">
        <fieldset><legend>ProdTruth</legend>
          <label>API URL<input name="ptUrl" placeholder="https://your-prodtruth-api.example.com" value="${esc(pt.url || "")}" /></label>
          <div class="two">
            <label>Team id<input name="ptOrg" value="${esc(pt.organizationId || "")}" /></label>
            <label>Project id<input name="ptProject" value="${esc(pt.projectId || "")}" /></label>
          </div>
          <label>Token <span class="muted small">(a read key, <code>ltr_…</code>, from the project's settings in ProdTruth${pt.token ? `; saved ${esc(pt.token)}, leave blank to keep` : ""})</span><input name="ptToken" type="password" autocomplete="off" /></label>
          ${pt.url ? '<label class="check"><input type="checkbox" name="ptRemove" /> Remove ProdTruth</label>' : ""}
        </fieldset>
        <fieldset><legend>PostHog</legend>
          <label>Host<input name="phHost" list="ph-hosts" placeholder="https://us.posthog.com" value="${esc(ph.host || "")}" /></label>
          <datalist id="ph-hosts"><option value="https://us.posthog.com"></option><option value="https://eu.posthog.com"></option></datalist>
          <label>Project id<input name="phProject" value="${esc(ph.projectId || "")}" /></label>
          <label>Personal API key <span class="muted small">(scope query:read${ph.apiKey ? `; saved ${esc(ph.apiKey)}, leave blank to keep` : ""})</span><input name="phKey" type="password" autocomplete="off" /></label>
          ${ph.host ? '<label class="check"><input type="checkbox" name="phRemove" /> Remove PostHog</label>' : ""}
        </fieldset>
        <div class="actions">
          <button class="btn primary">Save and load errors</button>
          ${state.signals?.connected ? '<button type="button" class="btn ghost" data-cancel-connections>Cancel</button>' : ""}
        </div>
      </form>
    </section>`;
  }

  function signalCard(s, related) {
    const meta = [
      `<strong>${s.count.toLocaleString()}×</strong>`,
      s.users ? `${s.users.toLocaleString()} users` : "",
      `last ${ago(s.lastSeen)}`,
      s.service ? esc(s.service) : "",
      s.route ? `<code>${esc(s.route)}</code>` : "",
      s.statusCode ? `HTTP ${s.statusCode}` : "",
    ]
      .filter(Boolean)
      .join(" · ");
    const inDiff = new Set((state.files || []).map((f) => f.path));
    const frames = s.frames
      .slice(0, 5)
      .map(
        (f) =>
          `<li><code>${esc(f.fn || "?")}</code> <span class="muted">${esc(f.file)}${f.line ? `:${f.line}` : ""}</span></li>`,
      )
      .join("");
    return `<article class="signal ${related ? "related" : ""}">
      <div class="signal-head"><span class="src src-${s.source}">${s.source === "posthog" ? "PostHog" : "ProdTruth"}</span>
        <span class="kind">${esc(s.kind)}</span><span class="spacer"></span><span class="muted small">${meta}</span></div>
      <p class="signal-msg">${esc(s.message)}</p>
      ${related ? `<ul class="reasons">${s.reasons.map((r) => `<li>${esc(r)}</li>`).join("")}</ul>` : ""}
      ${frames ? `<details><summary class="muted small">Stack (${s.frames.length} frames)</summary><ul class="frames">${frames}</ul></details>` : ""}
      <div class="actions">
        <button class="btn small ${related ? "primary" : ""}" data-fix-signal="${esc(s.id)}" ${state.status.openai ? "" : "disabled"}>Fix in this PR</button>
        <button class="btn small" data-ask-signal="${esc(s.id)}" ${state.status.openai ? "" : "disabled"}>Ask why it happens</button>
      </div>
    </article>`;
  }

  function signalsView(report) {
    const h = report.health;
    const health = h
      ? `<div class="health">
          <div><span class="big">${h.errorsLast24h ?? "–"}</span><span class="muted small">errors, 24h</span></div>
          <div><span class="big">${h.errorsLast5m ?? "–"}</span><span class="muted small">errors, last 5 min</span></div>
          <div><span class="big">${h.p95Ms != null ? `${Math.round(h.p95Ms)}ms` : "–"}</span><span class="muted small">p95 latency</span></div>
          ${h.suggestions.length ? `<ul class="suggest">${h.suggestions.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>` : ""}
        </div>`
      : "";
    const problems = report.errors
      .map((e) => `<p class="note">${esc(e.source)}: ${esc(e.message)}</p>`)
      .join("");
    return `<div class="signals-bar"><span class="muted small">Last ${report.windowDays} days · fetched ${ago(report.fetchedAt)}</span><span class="spacer"></span>
        <button class="btn small ghost" data-edit-connections>Connections</button>
        <button class="btn small" data-refresh-signals>Refresh</button></div>
      ${problems}${health}
      <section class="card"><h3>Touching this pull request</h3>${
        report.related.length
          ? report.related.map((s) => signalCard(s, true)).join("")
          : `<p class="muted">No recent production errors pass through the files or routes this pull request changes.</p>`
      }</section>
      ${
        report.other.length
          ? `<section class="card"><details><summary><h3 class="inline">Other recent errors <span class="count">${report.other.length}</span></h3></summary>${report.other
              .slice(0, 25)
              .map((s) => signalCard(s, false))
              .join("")}</details></section>`
          : ""
      }`;
  }

  function findSignal(id) {
    return [
      ...(state.signals?.related || []),
      ...(state.signals?.other || []),
    ].find((s) => s.id === id);
  }

  async function saveConnections(form) {
    const v = (n) => form.elements[n]?.value?.trim() ?? "";
    const checked = (n) => Boolean(form.elements[n]?.checked);
    const body = {};
    if (checked("ptRemove")) body.prodtruth = null;
    else if (v("ptUrl") || v("ptOrg") || v("ptProject") || v("ptToken"))
      body.prodtruth = {
        url: v("ptUrl"),
        organizationId: v("ptOrg"),
        projectId: v("ptProject"),
        token: v("ptToken"),
      };
    if (checked("phRemove")) body.posthog = null;
    else if (v("phProject") || v("phKey"))
      body.posthog = {
        host: v("phHost"),
        projectId: v("phProject"),
        apiKey: v("phKey"),
      };
    try {
      await post(`/repos/${state.repo}/connections`, body);
      state.editingConnections = false;
      toast("Saved. Loading production errors…", "ok");
      loadSignals(true);
    } catch (error) {
      toast(error.message, "bad");
    }
  }

  const ASK_PRESETS = [
    ["Explain this PR", ""],
    [
      "What could break?",
      "What could this change break? Check callers, edge cases and anything that depends on the changed behavior.",
    ],
    [
      "Missing tests?",
      "Which behaviors in this change are not covered by tests? Suggest the most valuable tests to add.",
    ],
    [
      "Safe to merge?",
      "Is this pull request safe to merge as is? Give a clear yes or no and the reasons.",
    ],
  ];

  function askTab() {
    const asks = state.runs.filter((r) => r.type === "ask");
    const off = state.status.openai ? "" : "disabled";
    return `<section class="card">
      <h3>Ask about this pull request</h3>
      <p class="muted small">corvid reads the code and the diff on this computer and answers here. Nothing is posted.</p>
      <div class="presets">${ASK_PRESETS.map(([label], i) => `<button class="chip" data-preset="${i}" ${off}>${label}</button>`).join("")}</div>
      <form id="ask-form" class="ask-form">
        <textarea name="question" rows="3" placeholder="e.g. Why does the retry loop need a lock here?" ${off}></textarea>
        <button class="btn primary" ${off}>Ask</button>
      </form>
      ${state.status.openai ? "" : '<p class="note">Asking needs <code>OPENAI_API_KEY</code> set when the dashboard starts.</p>'}
    </section>
    ${asks.length ? `<section class="card"><h3>Earlier questions</h3>${historyList(asks, false)}</section>` : ""}`;
  }

  async function startRun(type, extra = {}) {
    try {
      const run = await post(
        `/repos/${state.repo}/pulls/${state.pr.number}/runs`,
        { type, ...extra },
      );
      state.runs.unshift(run);
      await openRun(run.id, false);
      renderDetail();
      $("#run-panel")?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      watchRuns();
    } catch (error) {
      toast(error.message, "bad");
    }
  }

  // Polls while anything runs; redraws only the run panel until a run finishes.
  function watchRuns() {
    clearTimeout(watchRuns.timer);
    if (!state.runs.some((r) => r.status === "running")) return;
    watchRuns.timer = setTimeout(async () => {
      const number = state.pr?.number;
      if (!number) return;
      const [owner, repo] = state.repo.split("/");
      try {
        const runs = await api(
          `/runs?${new URLSearchParams({ owner, repo, number })}`,
        );
        if (state.pr?.number !== number) return;
        const finished = runs.filter(
          (r) =>
            r.status !== "running" &&
            state.runs.find((o) => o.id === r.id)?.status === "running",
        );
        state.runs = runs;
        if (state.activeRun)
          state.activeRun = await api(`/runs/${state.activeRun.id}`);
        if (finished.length) {
          finished.forEach((r) =>
            toast(
              `${RUN_LABEL[r.type]} ${r.status === "failed" ? "failed" : "finished"}.`,
              r.status === "failed" ? "bad" : "ok",
            ),
          );
          renderDetail();
        } else {
          const panel = $("#run-panel");
          if (panel) panel.innerHTML = runPanel();
        }
      } catch {
        // transient: try again on the next tick
      }
      watchRuns();
    }, 1500);
  }

  // ── confirm dialog ───────────────────────────────────────────────
  function confirmAction(title, text, okLabel) {
    const dialog = $("#confirm");
    $("#confirm-title").textContent = title;
    $("#confirm-text").textContent = text;
    $("#confirm-ok").textContent = okLabel;
    dialog.returnValue = "";
    dialog.showModal();
    return new Promise((done) =>
      dialog.addEventListener(
        "close",
        () => done(dialog.returnValue === "ok"),
        { once: true },
      ),
    );
  }

  const GITHUB_TEXT = {
    review: "corvid will review the latest commit and post a review.",
    "fix-ci":
      "corvid will read the failed check logs, fix the cause, and push a commit to this branch.",
    resolve:
      "corvid will merge the base branch, resolve conflicts, and push the merge commit.",
  };

  async function runAction(action, button) {
    if (state.where === "local") return startRun(action);
    const ok = await confirmAction(
      `Post "@corvid /${action}"?`,
      `${GITHUB_TEXT[action]} The comment is posted on ${state.repo}#${state.pr.number} from your GitHub account.`,
      "Post comment",
    );
    if (!ok) return;
    button.disabled = true;
    try {
      await post(`/repos/${state.repo}/pulls/${state.pr.number}/command`, {
        command: action,
      });
      toast(
        `Posted @corvid /${action}. Your workflow picks it up shortly.`,
        "ok",
      );
    } catch (error) {
      toast(error.message, "bad");
    } finally {
      button.disabled = false;
    }
  }

  async function pushActive() {
    const run = state.activeRun;
    const r = run.result;
    const ok = await confirmAction(
      `Push to ${r.headRef}?`,
      `This pushes ${r.sha.slice(0, 7)} to ${state.repo}:${r.headRef} from your GitHub account. If the branch moved since the preview, the push is refused.`,
      "Push",
    );
    if (!ok) return;
    try {
      state.activeRun = await post(`/runs/${run.id}/push`);
      toast("Pushed.", "ok");
      renderDetail();
    } catch (error) {
      toast(error.message, "bad");
    }
  }

  async function publishLane(kind) {
    const ok = await confirmAction(
      `Publish the ${kind} review?`,
      `This posts the review and its inline comments on ${state.repo}#${state.pr.number} from your GitHub account.`,
      "Publish",
    );
    if (!ok) return;
    try {
      state.activeRun = await post(`/runs/${state.activeRun.id}/publish`, {
        kind,
      });
      toast("Review published.", "ok");
      renderDetail();
    } catch (error) {
      toast(error.message, "bad");
    }
  }

  // ── runs page ────────────────────────────────────────────────────
  async function renderRunsPage() {
    $("#runs-table").innerHTML = skeleton(4);
    try {
      const runs = await api("/runs");
      const cost = runs.reduce((n, r) => n + (r.usage?.cost || 0), 0);
      $("#runs-table").innerHTML =
        `${runs.length ? `<p class="muted small">${runs.length} run${runs.length > 1 ? "s" : ""} · ${money(cost)} total</p>` : ""}${historyList(runs, true)}`;
    } catch (error) {
      $("#runs-table").innerHTML = `<p class="error">${esc(error.message)}</p>`;
    }
  }

  // ── setup tab ────────────────────────────────────────────────────
  function readSettings() {
    const form = $("#setup-form");
    const v = (name) => form.elements[name];
    return {
      model: v("model").value,
      fixModel: v("fixModel").value,
      effort: v("effort").value,
      security: v("security").checked,
      validator: v("validator").checked,
      incremental: v("incremental").checked,
      verify: v("verify").value,
      autofix: v("autofix").checked,
      watch: v("watch").value,
      appToken: v("appToken").checked,
      prodtruth: v("prodtruth").checked,
      posthog: v("posthog").checked,
    };
  }

  function renderSetup() {
    const settings = readSettings();
    $("#setup-form").elements.watch.closest("label").hidden = !settings.autofix;
    const files = window.corvidSetup(settings);
    const steps = [
      "Add a repository secret named <code>OPENAI_API_KEY</code> (Settings → Secrets and variables → Actions).",
      settings.appToken
        ? "Create a GitHub App with Contents and Pull requests write access, install it on the repo, then add variable <code>CORVID_APP_ID</code> and secret <code>CORVID_APP_PRIVATE_KEY</code>."
        : "Commits from /fix-ci and /resolve use the workflow token, so CI won't re-run on them by itself. Tick the GitHub App option to change that.",
      ...(settings.prodtruth
        ? [
            "For ProdTruth, add variables <code>PRODTRUTH_URL</code>, <code>PRODTRUTH_ORGANIZATION_ID</code> and <code>PRODTRUTH_PROJECT_ID</code>, and a secret <code>PRODTRUTH_TOKEN</code>.",
          ]
        : []),
      ...(settings.posthog
        ? [
            "For PostHog, add variables <code>POSTHOG_HOST</code> and <code>POSTHOG_PROJECT_ID</code>, and a secret <code>POSTHOG_API_KEY</code> (a personal API key with query:read).",
          ]
        : []),
      "Commit the file(s) below. Every new pull request gets reviewed.",
    ];
    $("#setup-output").innerHTML = `
      <ol class="steps">${steps.map((s) => `<li>${s}</li>`).join("")}</ol>
      ${files
        .map(
          (f, i) => `<div class="file">
            <div class="file-head"><code>${esc(f.name)}</code>
              <span><button class="btn small" data-copy="${i}">Copy</button><button class="btn small ghost" data-download="${i}">Download</button></span></div>
            <pre>${esc(f.body)}</pre></div>`,
        )
        .join("")}`;
    $("#setup-output").files = files;
  }

  // ── routing & events ─────────────────────────────────────────────
  function route() {
    const view = location.hash.startsWith("#/setup")
      ? "setup"
      : location.hash.startsWith("#/runs")
        ? "runs"
        : "pulls";
    $("#view-pulls").hidden = view !== "pulls";
    $("#view-setup").hidden = view !== "setup";
    $("#view-runs").hidden = view !== "runs";
    document
      .querySelectorAll(".tabs a")
      .forEach((a) =>
        a.setAttribute("aria-selected", String(a.dataset.tab === view)),
      );
    if (view === "setup") renderSetup();
    if (view === "runs") renderRunsPage();
  }

  async function openRunFromList(el) {
    if (!$("#view-runs").hidden) {
      location.hash = "#/";
      await selectRepo(el.dataset.runRepo);
      await selectPr(Number(el.dataset.runPr));
    }
    await openRun(el.dataset.openRun);
    $("#run-panel")?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }

  document.addEventListener("click", async (event) => {
    const on = (sel) => event.target.closest(sel);
    let el;
    if ((el = on("[data-repo]"))) return selectRepo(el.dataset.repo);
    if ((el = on("[data-pr]"))) return selectPr(Number(el.dataset.pr));
    if ((el = on("[data-action]"))) return runAction(el.dataset.action, el);
    if ((el = on("[data-where]"))) {
      state.where = el.dataset.where;
      localStorage.setItem("corvid.where", state.where);
      return renderDetail();
    }
    if ((el = on("[data-tab-detail]"))) {
      state.tab = el.dataset.tabDetail;
      return renderDetail();
    }
    if ((el = on("[data-open-run]"))) return openRunFromList(el);
    if (on("[data-close-run]")) {
      state.activeRun = null;
      return renderDetail();
    }
    if (on("[data-push]")) return pushActive();
    if ((el = on("[data-publish]"))) return publishLane(el.dataset.publish);
    if (on("[data-discard]")) {
      try {
        state.activeRun = await post(`/runs/${state.activeRun.id}/discard`);
        return renderDetail();
      } catch (error) {
        return toast(error.message, "bad");
      }
    }
    if ((el = on("[data-goto]"))) {
      event.preventDefault();
      state.pendingGoto = {
        path: el.dataset.goto,
        line: Number(el.dataset.line) || 0,
      };
      if (state.tab !== "files") {
        state.tab = "files";
        return renderDetail();
      }
      gotoLine(state.pendingGoto.path, state.pendingGoto.line);
      state.pendingGoto = null;
      return;
    }
    if (on("[data-refresh-signals]")) return loadSignals(true);
    if (on("[data-edit-connections]")) {
      state.editingConnections = true;
      return loadSignals();
    }
    if (on("[data-cancel-connections]")) {
      state.editingConnections = false;
      return loadSignals();
    }
    if ((el = on("[data-fix-signal]"))) {
      const s = findSignal(el.dataset.fixSignal);
      if (!s) return toast("That error is no longer listed. Refresh.");
      return startRun("fix-prod", {
        signal: {
          id: s.id,
          source: s.source,
          kind: s.kind,
          message: s.message,
          count: s.count,
        },
      });
    }
    if ((el = on("[data-ask-signal]"))) {
      const s = findSignal(el.dataset.askSignal);
      if (!s) return;
      const frames = s.frames
        .slice(0, 6)
        .map((f) => `${f.fn || "?"} ${f.file}:${f.line || "?"}`)
        .join("; ");
      return startRun("ask", {
        question: `Production error (${s.source}, ${s.count} times${s.route ? `, route ${s.route}` : ""}): "${s.kind}: ${s.message.slice(0, 400)}".${frames ? ` Stack: ${frames}.` : ""} Why does this happen, does this pull request make it better or worse, and what is the right fix?`,
      });
    }
    if ((el = on("[data-preset]")))
      return startRun("ask", {
        question: ASK_PRESETS[Number(el.dataset.preset)][1],
      });
    if ((el = on("[data-filter]"))) {
      state.filter = el.dataset.filter;
      document
        .querySelectorAll("[data-filter]")
        .forEach((b) => b.classList.toggle("active", b === el));
      return renderPulls();
    }
    if ((el = on("[data-copy]"))) {
      navigator.clipboard.writeText(
        $("#setup-output").files[el.dataset.copy].body,
      );
      return toast("Copied to clipboard.", "ok");
    }
    if ((el = on("[data-download]"))) {
      const file = $("#setup-output").files[el.dataset.download];
      const a = document.createElement("a");
      a.href = URL.createObjectURL(
        new Blob([file.body], { type: "text/yaml" }),
      );
      a.download = file.name.split("/").pop();
      a.click();
      URL.revokeObjectURL(a.href);
    }
  });

  document.addEventListener(
    "toggle",
    (event) => {
      if (event.target.matches?.("details.file-diff") && event.target.open)
        hydrate(event.target);
    },
    true,
  );

  document.addEventListener("keydown", (event) => {
    const row = event.target.closest?.("[data-open-run]");
    if (row && event.key === "Enter") openRunFromList(row);
  });

  document.addEventListener("submit", (event) => {
    if (event.target.id === "connections-form") {
      event.preventDefault();
      return saveConnections(event.target);
    }
    if (event.target.id !== "ask-form") return;
    event.preventDefault();
    const question = event.target.elements.question.value.trim();
    if (!question) return toast("Type a question first.");
    startRun("ask", { question });
  });

  $("#repo-filter").addEventListener("input", renderRepos);
  $("#setup-form").addEventListener("input", renderSetup);
  window.addEventListener("hashchange", route);

  async function boot() {
    route();
    $("#repo-list").innerHTML = skeleton(8);
    try {
      const [user, status] = await Promise.all([api("/me"), api("/status")]);
      state.status = status;
      $("#who").innerHTML =
        `<span class="model-chip" title="Model for runs on this computer">${status.openai ? esc(status.model) : "no OpenAI key"}</span><img src="${esc(user.avatarUrl)}" alt="" width="24" height="24" /><span>${esc(user.login)}</span>`;
      state.repos = await api("/repos");
      renderRepos();
    } catch (error) {
      $("#repo-list").innerHTML = "";
      $("#detail").innerHTML =
        `<div class="empty error"><h3>Not connected to GitHub</h3><p>${esc(error.message)}</p></div>`;
    }
  }
  boot();
})();
