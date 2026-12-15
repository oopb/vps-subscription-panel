function esc(value) {
      return String(value == null ? "" : value)
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll('"', "&quot;")
        .replaceAll("'", "&#039;");
    }

    function safeLinkUrl(value) {
      var raw = String(value || "").trim();
      if (!raw) return "";
      if (/^(https?:|mailto:)/i.test(raw)) return raw;
      if (raw.startsWith("/") || raw.startsWith("./") || raw.startsWith("../") || raw.startsWith("#")) return raw;
      return "";
    }

    function safeImageUrl(value) {
      var raw = String(value || "").trim();
      var lower = raw.toLowerCase();
      if (!raw) return "";
      if (lower.startsWith("http://") || lower.startsWith("https://")) return raw;
      if (raw.startsWith("/") || raw.startsWith("./") || raw.startsWith("../")) return raw;
      if (
        lower.startsWith("data:image/png;base64,") ||
        lower.startsWith("data:image/jpeg;base64,") ||
        lower.startsWith("data:image/jpg;base64,") ||
        lower.startsWith("data:image/gif;base64,") ||
        lower.startsWith("data:image/webp;base64,")
      ) return raw;
      return "";
    }

    function tokenFor(tokens, html) {
      tokens.push(html);
      return "%%MDTOKEN" + (tokens.length - 1) + "%%";
    }

    function renderMarkdownInline(value) {
      var tokens = [];
      var source = String(value || "");
      var tick = String.fromCharCode(96);
      var inlineCodePattern = new RegExp(tick + "([^" + tick + "\\\\n]+)" + tick, "g");
      source = source.replace(inlineCodePattern, function(_, code) {
        return tokenFor(tokens, '<code>' + esc(code) + '</code>');
      });
      source = source.replace(/!\[([^\]\n]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, function(_, alt, url) {
        var safeUrl = safeImageUrl(url);
        if (!safeUrl) return "";
        return tokenFor(tokens, '<img src="' + esc(safeUrl) + '" alt="' + esc(alt) + '" loading="lazy">');
      });
      source = source.replace(/\[([^\]\n]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, function(_, label, url) {
        var safeUrl = safeLinkUrl(url);
        if (!safeUrl) return esc(label);
        return tokenFor(tokens, '<a href="' + esc(safeUrl) + '" target="_blank" rel="noopener noreferrer">' + esc(label) + '</a>');
      });
      source = esc(source)
        .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
        .replace(/__([^_\n]+)__/g, '<strong>$1</strong>')
        .replace(/~~([^~\n]+)~~/g, '<del>$1</del>')
        .replace(/\*([^*\n]+)\*/g, '<em>$1</em>')
        .replace(/_([^_\n]+)_/g, '<em>$1</em>');
      tokens.forEach(function(token, index) {
        source = source.replaceAll("%%MDTOKEN" + index + "%%", token);
      });
      return source;
    }

    function renderMarkdown(markdown) {
      var lines = String(markdown || "").replace(/\r\n/g, "\n").split("\n");
      var html = [];
      var paragraph = [];
      var listType = "";
      var codeLines = [];
      var inCode = false;
      var fence = String.fromCharCode(96) + String.fromCharCode(96) + String.fromCharCode(96);

      function flushParagraph() {
        if (!paragraph.length) return;
        html.push('<p>' + renderMarkdownInline(paragraph.join(" ")) + '</p>');
        paragraph = [];
      }

      function flushList() {
        if (!listType) return;
        html.push(listType === "ol" ? "</ol>" : "</ul>");
        listType = "";
      }

      lines.forEach(function(line) {
        if (line.slice(0, 3) === fence) {
          if (inCode) {
            html.push('<pre><code>' + esc(codeLines.join("\n")) + '</code></pre>');
            codeLines = [];
            inCode = false;
          } else {
            flushParagraph();
            flushList();
            inCode = true;
          }
          return;
        }
        if (inCode) {
          codeLines.push(line);
          return;
        }

        if (!line.trim()) {
          flushParagraph();
          flushList();
          return;
        }

        var heading = line.match(/^(#{1,6})\s+(.+)$/);
        if (heading) {
          flushParagraph();
          flushList();
          var level = heading[1].length;
          html.push('<h' + level + '>' + renderMarkdownInline(heading[2]) + '</h' + level + '>');
          return;
        }

        var quote = line.match(/^>\s?(.+)$/);
        if (quote) {
          flushParagraph();
          flushList();
          html.push('<blockquote><p>' + renderMarkdownInline(quote[1]) + '</p></blockquote>');
          return;
        }

        var unordered = line.match(/^[-*+]\s+(.+)$/);
        if (unordered) {
          flushParagraph();
          if (listType !== "ul") {
            flushList();
            listType = "ul";
            html.push("<ul>");
          }
          html.push('<li>' + renderMarkdownInline(unordered[1]) + '</li>');
          return;
        }

        var ordered = line.match(/^\d+\.\s+(.+)$/);
        if (ordered) {
          flushParagraph();
          if (listType !== "ol") {
            flushList();
            listType = "ol";
            html.push("<ol>");
          }
          html.push('<li>' + renderMarkdownInline(ordered[1]) + '</li>');
          return;
        }

        flushList();
        paragraph.push(line.trim());
      });

      if (inCode) html.push('<pre><code>' + esc(codeLines.join("\n")) + '</code></pre>');
      flushParagraph();
      flushList();
      return html.join("");
    }

export { esc, safeLinkUrl, safeImageUrl, renderMarkdown };
