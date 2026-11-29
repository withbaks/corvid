// Small, safe Markdown renderer for corvid's own comments. Everything is
// HTML-escaped first; only a fixed set of constructs is turned back into tags.
(function () {
  const escape = (text) =>
    text.replace(
      /[&<>"']/g,
      (c) =>
        ({
          "&": "&amp;",
          "<": "&lt;",
          ">": "&gt;",
          '"': "&quot;",
          "'": "&#39;",
        })[c],
    );

  const safeUrl = (url) => (/^https?:\/\//i.test(url) ? url : "#");

  function inline(text) {
    return escape(text)
      .replace(
        /!\[(P0|P1|P2|nit)\]\([^)]*\)/g,
        (_, s) => `<span class="sev sev-${s.toLowerCase()}">${s}</span>`,
      )
      .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
      .replace(/`([^`]+)`/g, "<code>$1</code>")
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
      .replace(/(^|[\s(])_([^_]+)_(?=[\s).,]|$)/g, "$1<em>$2</em>")
      .replace(
        /\[([^\]]+)\]\(([^)\s]+)\)/g,
        (_, label, url) =>
          `<a href="${escape(safeUrl(url.replace(/&amp;/g, "&")))}" target="_blank" rel="noopener">${label}</a>`,
      );
  }

  function render(source) {
    const text = String(source || "")
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(/<details>[\s\S]*?<\/details>/g, "")
      .replace(/<\/?(?:a|img|sub|sup|br|p|div)[^>]*>/gi, "")
      .replace(/&nbsp;/g, " ");
    const lines = text.split(/\r?\n/);
    const out = [];
    let list = null;
    let code = null;
    let para = [];
    const flush = () => {
      if (para.length) out.push(`<p>${inline(para.join(" "))}</p>`);
      para = [];
    };
    const closeList = () => {
      if (list) out.push(`</${list}>`);
      list = null;
    };
    for (const line of lines) {
      if (code !== null) {
        if (/^```/.test(line)) {
          out.push(`<pre><code>${escape(code.join("\n"))}</code></pre>`);
          code = null;
        } else code.push(line);
        continue;
      }
      if (/^```/.test(line)) {
        flush();
        closeList();
        code = [];
        continue;
      }
      const heading = line.match(/^(#{1,4})\s+(.*)/);
      if (heading) {
        flush();
        closeList();
        out.push(
          `<h${heading[1].length + 2}>${inline(heading[2])}</h${heading[1].length + 2}>`,
        );
        continue;
      }
      const bullet = line.match(/^\s*[-*]\s+(.*)/);
      const numbered = line.match(/^\s*\d+\.\s+(.*)/);
      if (bullet || numbered) {
        flush();
        const type = bullet ? "ul" : "ol";
        if (list !== type) {
          closeList();
          out.push(`<${type}>`);
          list = type;
        }
        out.push(`<li>${inline((bullet || numbered)[1])}</li>`);
        continue;
      }
      if (/^>\s?/.test(line)) {
        flush();
        closeList();
        out.push(
          `<blockquote>${inline(line.replace(/^>\s?/, ""))}</blockquote>`,
        );
        continue;
      }
      if (/^\|/.test(line)) {
        flush();
        closeList();
        if (!/^\|[\s-:|]+\|$/.test(line))
          out.push(
            `<p class="table-row">${inline(
              line
                .replace(/^\||\|$/g, "")
                .split("|")
                .map((c) => c.trim())
                .join(" · "),
            )}</p>`,
          );
        continue;
      }
      if (!line.trim()) {
        flush();
        closeList();
        continue;
      }
      closeList();
      para.push(line.trim());
    }
    if (code !== null)
      out.push(`<pre><code>${escape(code.join("\n"))}</code></pre>`);
    flush();
    closeList();
    return out.join("\n");
  }

  window.renderMarkdown = render;
  window.escapeHtml = escape;
})();
