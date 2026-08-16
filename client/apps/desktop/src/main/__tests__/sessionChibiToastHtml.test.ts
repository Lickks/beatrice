import { describe, expect, it } from 'vitest';

import { buildSessionChibiToastHtml } from '../sessionChibiToastHtml';

const SAFE_IMAGE = `data:image/webp;base64,${Buffer.from('chibi').toString('base64')}`;

describe('sessionChibiToastHtml', () => {
  it('embeds escaped title/body and the data URI image', () => {
    const html = buildSessionChibiToastHtml({
      title: 'A <remote> task',
      body: '已完成 ✓',
      imageSrc: SAFE_IMAGE,
    });

    expect(html).toContain('A &lt;remote&gt; task');
    expect(html).not.toContain('A <remote> task');
    expect(html).toContain('已完成 ✓');
    expect(html).toContain(`src="${SAFE_IMAGE}"`);
    expect(html).toContain("document.title='cindy-chibi-activate'");
    expect(html).toContain('background:transparent');
    expect(html).not.toContain('rgba(42,40,40,.18)');
  });

  it('embeds an optional completion chime', () => {
    const soundSrc = `data:audio/mpeg;base64,${Buffer.from('mp3').toString('base64')}`;
    const html = buildSessionChibiToastHtml({
      title: 'Done',
      body: '已完成 ✓',
      imageSrc: SAFE_IMAGE,
      soundSrc,
    });
    expect(html).toContain(`<audio id="chime" src="${soundSrc}" autoplay>`);
  });

  it('rejects non-data-uri images', () => {
    expect(() =>
      buildSessionChibiToastHtml({
        title: 'Hello',
        body: 'Done',
        imageSrc: 'https://example.invalid/chibi.png',
      }),
    ).toThrow('Invalid session chibi image src');
  });
});
