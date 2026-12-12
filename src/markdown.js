// web_fetch content: the page's main content as Markdown, keeping headings,
// lists, tables, code and links, and leaving out navigation and page chrome.
// Serialized into the page, so it uses only the DOM.
function pageMarkdown(options) {
  const max = options.max;
  const HEADINGS = 'h1,h2,h3,h4,h5,h6';
  const STRUCTURE = `p,div,table,ul,ol,pre,blockquote,li,${HEADINGS}`;
  const SKIP = new Set(
    'script style noscript template svg canvas object embed video audio button input select textarea nav dialog map datalist'.split(
      ' ',
    ),
  );
  const SIGNS = { strong: '**', b: '**', em: '*', i: '*', del: '~~', s: '~~' };
  const css = (e) => e.ownerDocument.defaultView.getComputedStyle(e);
  const collapse = (text) => text.replace(/\s+/g, ' ');
  const blockLevel = (s) => !/^(inline|contents|ruby)/.test(s.display);
  const area = (e) => {
    const r = e.getBoundingClientRect();
    return r.width * r.height;
  };
  const screen = () => innerWidth * innerHeight;
  const hidden = (e, s) =>
    s.display === 'none' ||
    s.visibility === 'hidden' ||
    s.visibility === 'collapse' ||
    // Text kept only for screen readers.
    (s.position === 'absolute' &&
      s.overflow !== 'visible' &&
      e.offsetWidth <= 1 &&
      e.offsetHeight <= 1);
  const chrome = (e, tag, s) => {
    const role = e.getAttribute('role') ?? '';
    if (
      /^(navigation|search|dialog|alertdialog)$/.test(role) ||
      e.getAttribute('aria-modal') === 'true'
    )
      return true;
    // Page-level headers, footers and sidebars. Inside the content they are
    // part of it: an article's byline, a note in the docs.
    if (
      /^(header|footer|aside)$/.test(tag) ||
      /^(banner|contentinfo|complementary)$/.test(role)
    )
      return !e.parentElement?.closest('article, main, [role="main"]');
    // Banners and widgets pinned over the page; an app shell fills it.
    return s.position === 'fixed' && area(e) < screen() * 0.7;
  };
  // Light children arrive through slots, in the order the page shows them.
  const kids = (e) => {
    if (e.localName === 'slot') {
      const assigned = e.assignedNodes?.({ flatten: true });
      if (assigned?.length) return assigned;
    }
    return (e.shadowRoot ?? e).childNodes;
  };
  const here = location.href.split('#')[0];
  const address = (a) => {
    const raw = a.getAttribute('href');
    if (!raw || raw.startsWith('#')) return '';
    let url;
    try {
      url = new URL(a.href);
    } catch {
      return '';
    }
    // Share and report links carry whole documents in their query.
    if (!/^https?:$/.test(url.protocol) || url.href.length > 300) return '';
    // A jump within this page is not somewhere to go.
    return url.hash && url.href.split('#')[0] === here ? '' : url.href;
  };
  // The fragment a heading is reached by: its id, its permalink, or the id of
  // the small wrapper or section around it.
  const anchorOf = (h) => {
    const permalink = (e) =>
      e.querySelector('a[href^="#"]')?.getAttribute('href').slice(1);
    const parent = h.parentElement;
    const few = parent && parent.children.length <= 3;
    const wraps =
      few ||
      (parent?.localName === 'section' && parent.firstElementChild === h);
    let id =
      h.id ||
      permalink(h) ||
      h.querySelector('[id]')?.id ||
      (wraps && parent.id) ||
      (few && permalink(parent)) ||
      '';
    try {
      id = decodeURIComponent(id);
    } catch {}
    return id ? `${here}#${encodeURIComponent(id)}` : '';
  };
  const fence = (code, language) => {
    const mark = code.includes('```') ? '~~~~' : '```';
    return `${mark}${language}\n${code}\n${mark}`;
  };
  const languageOf = (e) =>
    /\b(?:language|lang|highlight-source|highlight-text|highlight)-([\w+#.-]+)/.exec(
      [
        e,
        e.querySelector('code'),
        e.parentElement,
        e.parentElement?.parentElement,
      ]
        .map((x) => x?.getAttribute('class') ?? '')
        .join(' '),
    )?.[1] ?? '';

  if (!/html/i.test(document.contentType)) {
    // JSON, text and feeds: as they are. Chromium's XML viewer keeps the
    // source beside its own tree.
    const source = document.getElementById('webkit-xml-viewer-source-xml');
    const raw = source
      ? source.innerHTML
      : /xml/i.test(document.contentType)
        ? new XMLSerializer().serializeToString(document)
        : (document.body?.innerText ??
          document.documentElement?.textContent ??
          '');
    return {
      url: location.href,
      title: document.title,
      text: raw.slice(0, max),
      truncated: raw.length > max,
      sections: [],
    };
  }

  // A fragment starts the reading at that element, so a long page can be
  // read on section by section.
  let target = null;
  try {
    const id = decodeURIComponent(location.hash.slice(1));
    if (id && !/^[/!]/.test(id))
      target =
        document.getElementById(id) ??
        document.getElementById(`user-content-${id}`) ??
        document.getElementsByName(id)[0] ??
        null;
  } catch {}
  if (target) {
    const parent = target.parentElement;
    target =
      target.closest(HEADINGS) ??
      // An anchor beside its heading in a small wrapper: start at the wrapper.
      (parent &&
      parent.children.length <= 3 &&
      [...parent.children].some((e) => /^h[1-6]$/.test(e.localName))
        ? parent
        : target);
  }
  // display: contents has no box of its own (MDN's main), yet it is shown.
  const shown = (e) => {
    const s = css(e);
    return !hidden(e, s) && (area(e) > 0 || s.display === 'contents');
  };
  let root =
    [...document.querySelectorAll('main, [role="main"]')].find(shown) ?? null;
  const articles = [...document.querySelectorAll('article')].filter(shown);
  if (!root && articles.length === 1) root = articles[0];
  if (root && collapse(root.textContent).trim().length < 200) root = null;
  if (root && target && !root.contains(target)) root = null;
  const scope = root ? 'main' : 'page';
  root ??= document.body;
  if (target && (target === root || target.contains(root))) target = null;

  function render(proseLinks) {
    const st = {
      blocks: [],
      used: 0,
      cut: false,
      done: false,
      started: !target,
      section: null,
      remaining: [],
      seen: new Set(),
      dropped: 0,
      frames: 0,
    };
    const lengths = new Map();
    function emit(text) {
      if (st.cut) return;
      const room = max - st.used;
      if (text.length + 2 <= room) {
        st.blocks.push(text);
        st.used += text.length + 2;
        return;
      }
      // Stop at a line end: a table, a list or a code block is one block.
      // Code cut short is closed again, within the room there is.
      const open = /^(```|~~~~)/.exec(text)?.[1];
      const fits = room - (open ? open.length + 1 : 0);
      let part = '';
      for (const line of text.split('\n')) {
        if (part.length + line.length + 1 > fits) break;
        part += (part ? '\n' : '') + line;
      }
      if (!part && room > 500) part = `${text.slice(0, room)}…`;
      else if (part.includes('\n') && open) part += `\n${open}`;
      else if (open) part = '';
      if (part.trim()) st.blocks.push(part);
      st.cut = true;
    }
    const put = (c, text) => {
      if (c.flat) c.inline += ` ${collapse(text)} `;
      else if (c.top) emit(text);
      else c.out.push(text);
    };
    const flush = (c) => {
      if (c.flat) return void (c.inline += ' ');
      const text = c.inline
        .replace(/[ \t]*\n[ \t]*/g, '\n')
        .replace(/[ \t]+/g, ' ')
        .replace(/\n{2,}/g, '\n')
        .trim();
      c.inline = '';
      if (text) put(c, text);
    };
    // Children as blocks of their own, for list items and quotes.
    const sub = (nodes, c, separator) => {
      const inner = { out: [], inline: '', links: c.links };
      for (const node of nodes) visit(node, inner);
      flush(inner);
      return inner.out.join(separator);
    };
    // Children as one line. plain: no markup ('text' also drops images).
    const flat = (node, c, plain) => {
      const inner = {
        flat: true,
        inline: '',
        links: plain ? false : c.links,
        plain: plain || c.plain,
      };
      for (const child of kids(node)) visit(child, inner);
      return collapse(inner.inline).trim();
    };
    // An inline piece, keeping the spaces the markup had around its text.
    const piece = (c, s, node, text) => {
      const raw = node.textContent;
      const spaced = `${/^\s/.test(raw) ? ' ' : ''}${text}${/\s$/.test(raw) ? ' ' : ''}`;
      if (blockLevel(s)) {
        flush(c);
        c.inline += spaced;
        flush(c);
      } else c.inline += s.display === 'inline' ? spaced : ` ${spaced} `;
    };
    // A link that is most of its block (a list entry, a heading, a cell) is
    // what the block is for; one inside a sentence is a reference.
    const standalone = (a, label) => {
      const block = a.parentElement?.closest(
        `${STRUCTURE},td,th,dd,dt,figcaption,section,article,main,body`,
      );
      if (!block) return true;
      let length = lengths.get(block);
      if (length === undefined)
        lengths.set(
          block,
          (length = collapse(block.textContent).trim().length),
        );
      return label.length * 2 >= length;
    };
    const list = (node, c) => {
      const ordered = node.localName === 'ol';
      let n = Number(node.getAttribute('start')) || 1;
      const lines = [];
      for (const item of kids(node)) {
        if (item.nodeType !== 1) continue;
        if (item.localName !== 'li') {
          const stray = sub([item], c, '\n');
          if (stray) lines.push(stray);
          continue;
        }
        if (hidden(item, css(item))) continue;
        const body = sub(kids(item), c, '\n');
        if (!body) continue;
        const marker = ordered ? `${n++}. ` : '- ';
        lines.push(
          marker + body.replace(/\n/g, `\n${' '.repeat(marker.length)}`),
        );
      }
      return lines.join('\n');
    };
    // A data table as a Markdown table; a table that only lays the page out
    // as one line per row. null: read its cells as ordinary blocks.
    const table = (node, c) => {
      if (
        c.flat ||
        node.getAttribute('role') === 'presentation' ||
        node.querySelector('table')
      )
        return null;
      // Reading the cells marks their links as used: undone when giving up.
      const seen = new Set(st.seen),
        dropped = st.dropped;
      const giveUp = () => {
        st.seen = seen;
        st.dropped = dropped;
        return null;
      };
      const rows = [];
      let cellCount = 0,
        empty = 0;
      for (const row of node.rows ?? []) {
        if (css(row).display === 'none') continue;
        const cells = [...row.cells].map((cell) => flat(cell, c));
        if (cells.some((cell) => cell.length > 1200)) return giveUp();
        if (!cells.some(Boolean)) continue;
        rows.push(cells);
        cellCount += cells.length;
        empty += cells.filter((cell) => !cell).length;
      }
      const width = Math.max(0, ...rows.map((cells) => cells.length));
      if (width < 2) return giveUp();
      if (
        !node.querySelector('th') &&
        (rows.length < 2 || empty > cellCount * 0.3)
      )
        return rows.map((cells) => cells.filter(Boolean).join(' ')).join('\n');
      const line = (cells) =>
        `| ${Array.from({ length: width }, (_, i) => (cells[i] ?? '').replace(/\|/g, '\\|')).join(' | ')} |`;
      const caption = node.caption ? flat(node.caption, c) : '';
      return [
        ...(caption ? [`**${caption}**`, ''] : []),
        line(rows[0]),
        line(Array(width).fill('---')),
        ...rows.slice(1).map(line),
      ].join('\n');
    };
    function visit(node, c) {
      if (st.done) return;
      if (node.nodeType === 3) {
        if (st.started) c.inline += collapse(node.data);
        return;
      }
      if (node.nodeType !== 1) return;
      const tag = node.localName;
      if (SKIP.has(tag)) return;
      if (!st.started) {
        if (node === target) st.started = true;
        else {
          if (node.contains(target))
            for (const child of kids(node)) visit(child, c);
          return;
        }
      }
      // KaTeX keeps the TeX source beside a rendering that reads as noise.
      if (tag === 'span' && node.classList.contains('katex')) {
        const tex = node.querySelector('annotation')?.textContent.trim();
        if (tex) return void (c.inline += `$${tex}$`);
      }
      const s = css(node);
      if (hidden(node, s) || chrome(node, tag, s)) return;
      const level = Number(/^h([1-6])$/.exec(tag)?.[1] ?? 0);
      if (st.cut && c.top) {
        // Past the limit: only note which sections are left.
        if (level && level <= 3) {
          const title = flat(node, c, 'text').slice(0, 80);
          if (title) st.remaining.push({ title, address: anchorOf(node) });
          if (st.remaining.length >= 12) st.done = true;
        } else for (const child of kids(node)) visit(child, c);
        return;
      }
      if (level) {
        flush(c);
        // A card that is one link: its heading carries the address.
        const href = c.href;
        const text = href ? flat(node, c, 'text') : flat(node, c);
        if (!text) return;
        if (href) c.href = null;
        if (c.top && level <= 3)
          st.section = {
            title: flat(node, c, 'text').slice(0, 80),
            address: anchorOf(node),
          };
        const linked = href ? `[${text}](${href})` : text;
        // Inside a table cell or a label there are no heading lines.
        if (c.flat) put(c, c.plain ? linked : `**${linked}**`);
        else put(c, `${'#'.repeat(level)} ${linked}`);
        return;
      }
      switch (tag) {
        case 'br':
          c.inline += c.flat ? ' ' : '\n';
          return;
        case 'hr':
          flush(c);
          put(c, '---');
          return;
        case 'img': {
          const alt = (node.getAttribute('alt') ?? '').trim();
          if (!alt || c.plain === 'text') return;
          // Wikipedia renders formulas as images whose alt is the TeX.
          const tex = /^\{\\displaystyle\s*([\s\S]*)\}$/.exec(alt);
          if (tex) c.inline += `$${tex[1].trim()}$`;
          // Avatars, icons and logos are not content.
          else if (area(node) >= 10000)
            c.inline += c.plain ? alt : `[Image: ${alt}]`;
          return;
        }
        case 'math': {
          const tex = node.querySelector('annotation')?.textContent.trim();
          c.inline += tex ? `$${tex}$` : collapse(node.textContent);
          return;
        }
        case 'iframe': {
          let body = null;
          try {
            body = node.contentDocument?.body ?? null;
          } catch {}
          if (body) for (const child of kids(body)) visit(child, c);
          else if (area(node) > screen() * 0.3) st.frames++;
          return;
        }
        case 'pre': {
          flush(c);
          const code = (node.innerText ?? node.textContent).replace(
            /^\n+|\s+$/g,
            '',
          );
          if (code) put(c, fence(code, languageOf(node)));
          return;
        }
        case 'code':
        case 'kbd':
        case 'samp':
        case 'tt': {
          const raw = node.textContent;
          if (/\n/.test(raw.trim()) && /^pre/.test(s.whiteSpace)) {
            flush(c);
            put(c, fence(raw.replace(/^\n+|\s+$/g, ''), languageOf(node)));
            return;
          }
          const code = collapse(raw).trim();
          if (!code) return;
          const quoted = code.includes('`')
            ? `\`\` ${code} \`\``
            : `\`${code}\``;
          piece(c, s, node, c.plain ? code : quoted);
          return;
        }
        case 'a': {
          const href = c.links === false ? '' : address(node);
          if (!href) break;
          if (!c.flat && node.querySelector(HEADINGS)) {
            const before = c.href;
            c.href = href;
            if (blockLevel(s)) flush(c);
            for (const child of kids(node)) visit(child, c);
            if (blockLevel(s)) flush(c);
            c.href = before;
            return;
          }
          // Links that are only an image or an icon say nothing to follow.
          const label = flat(node, c, 'text');
          if (!label || label.length > 300 || st.seen.has(href)) break;
          if (!proseLinks && !standalone(node, label)) {
            st.dropped++;
            break;
          }
          st.seen.add(href);
          piece(c, s, node, `[${label}](${href})`);
          return;
        }
        case 'strong':
        case 'b':
        case 'em':
        case 'i':
        case 'del':
        case 's': {
          // Markup around whole sections is not emphasis.
          if (c.plain || node.querySelector(STRUCTURE)) break;
          const text = flat(node, c);
          if (text) piece(c, s, node, `${SIGNS[tag]}${text}${SIGNS[tag]}`);
          return;
        }
        case 'ul':
        case 'ol':
        case 'menu': {
          flush(c);
          const text = list(node, c);
          if (text) put(c, text);
          return;
        }
        case 'table': {
          flush(c);
          const text = table(node, c);
          if (text === null) break;
          put(c, text);
          return;
        }
        case 'blockquote': {
          flush(c);
          const text = sub(kids(node), c, '\n\n');
          if (text) put(c, text.replace(/^/gm, '> '));
          return;
        }
        case 'dt':
        case 'summary': {
          flush(c);
          const text = flat(node, c);
          if (text) put(c, c.plain ? text : `**${text}**`);
          flush(c);
          return;
        }
      }
      const block = blockLevel(s);
      const apart =
        !block && s.display !== 'inline' && s.display !== 'contents';
      if (block) flush(c);
      else if (apart) c.inline += ' ';
      for (const child of kids(node)) visit(child, c);
      if (block) flush(c);
      else if (apart) c.inline += ' ';
    }
    const top = { top: true, inline: '' };
    if (root) for (const child of kids(root)) visit(child, top);
    flush(top);
    return st;
  }

  let st = render(true);
  if (target && !st.started) {
    // The fragment names nothing that is shown: read from the top.
    target = null;
    st = render(true);
  }
  // Too long with every link: addresses inside sentences go first, so more
  // of the text fits. Links that are entries of their own stay.
  let lean = false;
  if (st.cut) {
    const leaner = render(false);
    if (leaner.dropped) {
      st = leaner;
      lean = true;
    }
  }

  const meta = (...names) => {
    for (const name of names) {
      const value = document
        .querySelector(
          `meta[property="${name}"], meta[name="${name}"], meta[itemprop="${name}"]`,
        )
        ?.getAttribute('content')
        ?.trim();
      if (value) return value;
    }
    return '';
  };
  // Structured data counts only when the page describes exactly one article.
  const described = [];
  for (const script of document.querySelectorAll(
    'script[type="application/ld+json"]',
  )) {
    try {
      const pending = [JSON.parse(script.textContent)];
      for (let i = 0; i < pending.length && i < 60; i++) {
        const item = pending[i];
        if (Array.isArray(item)) pending.push(...item);
        else if (item && typeof item === 'object') {
          if (Array.isArray(item['@graph'])) pending.push(...item['@graph']);
          if (/Article|Posting|Report/.test([item['@type']].flat().join(' ')))
            described.push(item);
        }
      }
    } catch {}
  }
  const article = described.length === 1 ? described[0] : {};
  const text = (value) => (typeof value === 'string' ? value.trim() : '');
  const day = (value) =>
    (/^\d{4}-\d{2}-\d{2}/.exec(value)?.[0] ?? value).slice(0, 40);
  const writer = [article.author].flat()[0];
  return {
    url: location.href,
    title: document.title,
    scope,
    // The reading starts at the section the address names, not at the top.
    fromSection: !!target,
    // A list that shows a few entries and loads the next ones when its end is
    // scrolled into view: the ARIA feed pattern, several articles, or a
    // component named as one, on a page taller than the screen.
    feed: (() => {
      try {
        return (
          document.documentElement.scrollHeight > innerHeight * 1.5 &&
          (!!document.querySelector('[role="feed"]') ||
            document.querySelectorAll('article').length >= 3 ||
            [...document.querySelectorAll('*')].some(
              (e) =>
                e.localName.includes('-') && /feed|infinite/.test(e.localName),
            ))
        );
      } catch {
        return false;
      }
    })(),
    text: st.blocks.join('\n\n'),
    truncated: st.cut,
    // Where reading can go on: the section that was cut, then the rest.
    sections: st.cut
      ? [
          ...(st.section ? [{ ...st.section, partial: true }] : []),
          ...st.remaining,
        ]
      : [],
    lean,
    frames: st.frames,
    published: day(
      meta('article:published_time', 'datePublished', 'date') ||
        text(article.datePublished),
    ),
    modified: day(
      meta('article:modified_time', 'dateModified') ||
        text(article.dateModified),
    ),
    author: (
      meta('author') || text(typeof writer === 'string' ? writer : writer?.name)
    ).slice(0, 80),
  };
}

export function markdownExpression(options) {
  return `(${pageMarkdown.toString()})(${JSON.stringify(options)})`;
}
