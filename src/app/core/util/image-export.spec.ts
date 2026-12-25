import { SvgChartFragment, composeStackedSvg, resolveVariables } from './image-export';

function fragment(
  title: string | undefined,
  viewBoxW: number,
  viewBoxH: number,
  inner: string,
): SvgChartFragment {
  return { title, viewBoxW, viewBoxH, inner };
}

describe('composeStackedSvg', () => {
  it('wraps fragments in one sized SVG with a background and the inner markup', () => {
    const { markup, width, height } = composeStackedSvg(
      [fragment('A', 100, 50, '<rect id="x"/>')],
      {
        width: 200,
        padding: 10,
        gap: 10,
        headerHeight: 0,
      },
    );
    expect(width).toBe(200);
    expect(height).toBeGreaterThan(0);
    expect(markup.startsWith('<svg xmlns="http://www.w3.org/2000/svg"')).toBe(true);
    expect(markup).toContain(`viewBox="0 0 200 ${height}"`);
    expect(markup).toContain('<rect width="100%" height="100%" fill="var(--color-zinc-950)"/>');
    expect(markup).toContain('<rect id="x"/>');
  });

  it('draws the header and upper-cased titles, XML-escaped', () => {
    const { markup } = composeStackedSvg([fragment('Survival curve', 100, 40, '<g></g>')], {
      header: 'repo & co <x>',
    });
    expect(markup).toContain('SURVIVAL CURVE');
    expect(markup).toContain('repo &amp; co &lt;x&gt;');
  });

  it('sets one font for the whole image, axis labels of the charts included', () => {
    const { markup } = composeStackedSvg(
      [fragment('Survival curve', 100, 40, '<text font-size="9">50%</text>')],
      { header: 'repo' },
    );
    const svg = new DOMParser().parseFromString(markup, 'image/svg+xml').documentElement;
    expect(svg.getAttribute('font-family')).toMatch(/system-ui.*sans-serif/);
    expect(svg.querySelectorAll('text').length).toBe(3);
    expect(svg.querySelectorAll('[font-family]').length).toBe(0);
  });

  it('scales each fragment uniformly to the content width', () => {
    const { markup } = composeStackedSvg([fragment(undefined, 200, 100, '<x/>')], {
      width: 420,
      padding: 10,
      headerHeight: 0,
    });
    // contentWidth = 420 - 2*10 = 400; scale = 400 / 200 = 2.
    expect(markup).toContain('scale(2)');
  });

  it('grows in height as fragments are added', () => {
    const one = composeStackedSvg([fragment('A', 100, 50, '')], { headerHeight: 0 });
    const two = composeStackedSvg([fragment('A', 100, 50, ''), fragment('B', 100, 50, '')], {
      headerHeight: 0,
    });
    expect(two.height).toBeGreaterThan(one.height);
  });
});

describe('resolveVariables', () => {
  const page: Record<string, string> = {
    '--chart-pink': ' #f472b6',
    '--heat-0': '#3f3f46',
    '--heat-1': '#854d0e',
    '--cohort-lightness': '58%',
  };
  const resolve = (markup: string): string => resolveVariables(markup, (name) => page[name] ?? '');

  it('puts in the values, also inside colour functions', () => {
    expect(resolve('<path fill="var(--chart-pink)" stroke="var(--chart-pink)"/>')).toBe(
      '<path fill="#f472b6" stroke="#f472b6"/>',
    );
    expect(resolve('hsl(250 70% var(--cohort-lightness))')).toBe('hsl(250 70% 58%)');
    expect(resolve('color-mix(in srgb, var(--heat-0), var(--heat-1) 40.0%)')).toBe(
      'color-mix(in srgb, #3f3f46, #854d0e 40.0%)',
    );
  });

  it('leaves a variable alone that the page does not have', () => {
    expect(resolve('<rect fill="var(--unknown)"/>')).toBe('<rect fill="var(--unknown)"/>');
  });

  it('leaves nothing to resolve in a composed document', () => {
    const { markup } = composeStackedSvg([fragment('A', 100, 50, '<g></g>')], { header: 'repo' });
    expect(resolveVariables(markup, () => '#123456')).not.toContain('var(');
  });
});
