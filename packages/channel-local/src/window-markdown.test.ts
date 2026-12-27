import { describe, expect, it } from 'vitest';

// Browser code without types: the path in a variable keeps tsc from asking.
const file = '../web/markdown.js';
const { parse } = await import(/* @vite-ignore */ file);
const inline = (text: string) => parse(text)[0].parts;

describe('markdown of the chat window', () => {
  it('reads the blocks agents use', () => {
    const text = [
      '## Итог',
      'первая строка',
      'вторая',
      '',
      '- один',
      '- **два**',
      '3. три',
      '> цитата',
      '```js',
      '# не заголовок',
      '```',
      '| А | Б |',
      '|---|---|',
    ].join('\n');
    expect(parse(text)).toEqual([
      { type: 'heading', parts: ['Итог'] },
      { type: 'paragraph', parts: ['первая строка\nвторая'] },
      {
        type: 'list',
        ordered: false,
        start: 1,
        items: [['один'], [{ type: 'bold', parts: ['два'] }]],
      },
      { type: 'list', ordered: true, start: 3, items: [['три']] },
      { type: 'quote', parts: ['цитата'] },
      { type: 'code', text: '# не заголовок' },
      { type: 'code', text: '| А | Б |\n|---|---|' },
    ]);
  });

  it('keeps an unfinished code block and plain signs as text', () => {
    expect(parse('```\nx')).toEqual([{ type: 'code', text: 'x' }]);
    for (const text of ['2 * 3 * 4', 'snake_case_name', '<img src=x>', 'a ** b', '`']) {
      expect(inline(text)).toEqual([text]);
    }
  });

  it('links only web addresses and leaves out the punctuation after them', () => {
    expect(inline('[сайт](https://example.com) и https://example.com/a_b.')).toEqual([
      { type: 'link', text: 'сайт', href: 'https://example.com' },
      ' и ',
      { type: 'link', text: 'https://example.com/a_b', href: 'https://example.com/a_b' },
      '.',
    ]);
    expect(inline('[x](javascript:alert(1))')).toEqual(['[x](javascript:alert(1))']);
  });
});
