// The small part of Markdown that agents use in answers. `parse` returns plain
// data and `render` builds elements from it, so text never becomes HTML.
const INLINE = new RegExp(
  [
    '`([^`\\n]+)`',
    '\\*\\*(?=\\S)([^\\n]+?)(?<=\\S)\\*\\*',
    '(?<![\\p{L}\\p{N}*])\\*(?=\\S)([^*\\n]+?)(?<=\\S)\\*(?![\\p{L}\\p{N}*])',
    '\\[([^\\]\\n]+)\\]\\((https?://[^\\s)]+)\\)',
    '(https?://[^\\s<>]+)',
  ].join('|'),
  'gu',
);
const FENCE = /^\s*```/;
const LIST_ITEM = /^\s*(?:[-*•]|(\d{1,3})[.)])\s+(.*)$/;

function inline(text) {
  const parts = [];
  let end = 0;
  for (const match of text.matchAll(INLINE)) {
    const [whole, code, bold, italic, label, href, bare] = match;
    if (match.index > end) parts.push(text.slice(end, match.index));
    end = match.index + whole.length;
    if (code !== undefined) parts.push({ type: 'code', text: code });
    else if (bold !== undefined) parts.push({ type: 'bold', parts: inline(bold) });
    else if (italic !== undefined) parts.push({ type: 'italic', parts: inline(italic) });
    else if (label !== undefined) parts.push({ type: 'link', text: label, href });
    else {
      // A full stop or bracket after an address belongs to the sentence.
      const url = bare.replace(/[.,;:!?)\]»"'*]+$/u, '');
      parts.push({ type: 'link', text: url, href: url });
      if (url.length < bare.length) parts.push(bare.slice(url.length));
    }
  }
  if (end < text.length) parts.push(text.slice(end));
  return parts;
}

export function parse(text) {
  const blocks = [];
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  let paragraph = [];
  const endParagraph = () => {
    if (paragraph.length) blocks.push({ type: 'paragraph', parts: inline(paragraph.join('\n')) });
    paragraph = [];
  };
  const takeWhile = (from, test) => {
    let to = from;
    while (to < lines.length && test(lines[to])) to += 1;
    return to;
  };
  for (let i = 0; i < lines.length; ) {
    const line = lines[i];
    const heading = /^#{1,6}\s+(.+)$/.exec(line);
    const item = LIST_ITEM.exec(line);
    if (FENCE.test(line)) {
      endParagraph();
      const end = takeWhile(i + 1, (l) => !FENCE.test(l));
      blocks.push({ type: 'code', text: lines.slice(i + 1, end).join('\n') });
      i = end + 1;
    } else if (/^\s*\|.*\|\s*$/.test(line)) {
      // A table stays readable in a font where columns line up.
      endParagraph();
      const end = takeWhile(i, (l) => /^\s*\|/.test(l));
      blocks.push({ type: 'code', text: lines.slice(i, end).join('\n') });
      i = end;
    } else if (heading) {
      endParagraph();
      blocks.push({ type: 'heading', parts: inline(heading[1]) });
      i += 1;
    } else if (/^>\s?/.test(line)) {
      endParagraph();
      const end = takeWhile(i, (l) => /^>\s?/.test(l));
      const quoted = lines.slice(i, end).map((l) => l.replace(/^>\s?/, ''));
      blocks.push({ type: 'quote', parts: inline(quoted.join('\n')) });
      i = end;
    } else if (item) {
      endParagraph();
      const ordered = item[1] !== undefined;
      const last = blocks.at(-1);
      if (last?.type === 'list' && last.ordered === ordered) last.items.push(inline(item[2]));
      else {
        blocks.push({
          type: 'list',
          ordered,
          start: ordered ? Number(item[1]) : 1,
          items: [inline(item[2])],
        });
      }
      i += 1;
    } else {
      if (line.trim()) paragraph.push(line);
      else endParagraph();
      i += 1;
    }
  }
  endParagraph();
  return blocks;
}

function element(tag, children) {
  const node = document.createElement(tag);
  node.append(...children);
  return node;
}

function renderInline(part) {
  if (typeof part === 'string') return part;
  if (part.type === 'code') return element('code', [part.text]);
  if (part.type === 'bold') return element('strong', part.parts.map(renderInline));
  if (part.type === 'italic') return element('em', part.parts.map(renderInline));
  const link = element('a', [part.text]);
  link.href = part.href;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  return link;
}

function renderBlock(block) {
  if (block.type === 'code') return element('pre', [element('code', [block.text])]);
  if (block.type === 'list') {
    const items = block.items.map((parts) => element('li', parts.map(renderInline)));
    const list = element(block.ordered ? 'ol' : 'ul', items);
    if (block.start > 1) list.start = block.start;
    return list;
  }
  const tag = { heading: 'h3', quote: 'blockquote', paragraph: 'p' }[block.type];
  return element(tag, block.parts.map(renderInline));
}

export function render(text) {
  return parse(text).map(renderBlock);
}
