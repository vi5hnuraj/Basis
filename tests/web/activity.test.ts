import React from 'react';
import { describe, it, expect } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { ActivityFeed } from '../../apps/web/src/components/ActivityFeed';
import { clock, timestamp } from '../../apps/web/src/format';
import { groupActivity, pageActivity } from '../../apps/web/src/lib/activity';
import type { ActivityRow } from '../../apps/web/src/lib/activity';
import type { SimulationEvent } from '../../apps/web/src/types';

// Event n happens n seconds after 18:00:00 UTC, so ids ("s:3") and clock times ("18:00:03") are predictable.
const event = (n: number, type: string, reason = 'NO_LEGAL_CANDIDATE', details: Record<string, unknown> = {}): SimulationEvent => ({
  id: `s:${n}`,
  at: new Date(Date.UTC(2026, 11, 1, 18, 0, n)).toISOString(),
  type,
  reason,
  dataMode: 'SIMULATION',
  txHash: null,
  details,
});
const chain = (...types: string[]) => types.map((type, i) => event(i + 1, type));
const buy = { candidate: { direction: 'BUY', amountInRaw: '2000000', referenceAmountOutRaw: '2000000000000000000' } };
const fills = (count: number) => Array.from({ length: count }, (_, i) => event(i + 1, 'SIMULATED_FILL', 'MANUAL_RULE_SIMULATION_NOT_AI', buy));
const keys = (rows: ActivityRow[]) => rows.map(row => row.key);
const labels = (rows: ActivityRow[]) => rows.map(row => row.label);

describe('clock', () => {
  it('formats the UTC time of day from an ISO string, truncating the milliseconds', () => {
    expect(clock('2026-12-01T18:35:08.123Z')).toBe('18:35:08');
    expect(clock('2026-12-01T18:35:08.999Z')).toBe('18:35:08');
    expect(clock('2026-12-01T01:02:03Z')).toBe('01:02:03');
    expect(clock('2026-12-01T00:00:00.000Z')).toBe('00:00:00');
  });

  it('is UTC whatever offset the input carries', () => {
    expect(clock('2026-12-01T23:30:00+05:30')).toBe('18:00:00');
  });

  it('reads numbers below 1e12 as epoch seconds and larger ones as milliseconds', () => {
    const ms = Date.UTC(2026, 11, 1, 18, 35, 8);
    expect(clock(ms / 1000)).toBe('18:35:08');
    expect(clock(ms)).toBe('18:35:08');
  });

  it('says Unavailable for a missing or invalid time instead of inventing one', () => {
    expect(clock(undefined)).toBe('Unavailable');
    expect(clock('')).toBe('Unavailable');
    expect(clock('not a time')).toBe('Unavailable');
    expect(clock(Number.NaN)).toBe('Unavailable');
  });

  it('accepts and rejects exactly what timestamp does, and agrees with it on the time', () => {
    const inputs = [undefined, '', 'garbage', Number.NaN, '2026-12-01T18:35:08.000Z', 1796150108, 1796150108000];
    for (const input of inputs) {
      const full = timestamp(input);
      if (full === 'Unavailable') expect(clock(input)).toBe('Unavailable');
      else expect(full).toContain(clock(input));
    }
  });
});

describe('groupActivity', () => {
  it('merges consecutive holds with the same reason into one run', () => {
    const rows = groupActivity(chain('HOLD', 'HOLD', 'HOLD'));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: 'hold-run',
      key: 's:3',
      count: 3,
      label: 'HOLD ×3',
      tone: 'neutral',
      summary: 'no legal candidate',
      first: { id: 's:1' },
      last: { id: 's:3' },
    });
  });

  it('uses the multiplication sign U+00D7 in a run label', () => {
    expect(groupActivity(chain('HOLD', 'HOLD'))[0].label).toBe('HOLD ×2');
  });

  it('starts a new run when the reason changes', () => {
    const events = [
      event(1, 'HOLD', 'NO_LEGAL_CANDIDATE'),
      event(2, 'HOLD', 'NO_LEGAL_CANDIDATE'),
      event(3, 'HOLD', 'COOLDOWN_ACTIVE'),
      event(4, 'HOLD', 'COOLDOWN_ACTIVE'),
      event(5, 'HOLD', 'COOLDOWN_ACTIVE'),
    ];
    const rows = groupActivity(events);
    expect(labels(rows)).toEqual(['HOLD ×3', 'HOLD ×2']);
    expect(rows.map(row => row.summary)).toEqual(['cooldown active', 'no legal candidate']);
  });

  it('lets a fill break a run', () => {
    const rows = groupActivity(chain('HOLD', 'HOLD', 'SIMULATED_FILL', 'HOLD', 'HOLD'));
    expect(labels(rows)).toEqual(['HOLD ×2', 'REBALANCE', 'HOLD ×2']);
  });

  it('lets any other event, lifecycle ones included, break a run', () => {
    const rows = groupActivity(chain('HOLD', 'PAUSED', 'HOLD'));
    expect(labels(rows)).toEqual(['HOLD', 'PAUSED', 'HOLD']);
    expect(rows.every(row => row.kind === 'event')).toBe(true);
  });

  it('keeps a lone hold as an ordinary event row', () => {
    const rows = groupActivity(chain('SIMULATED_FILL', 'HOLD', 'SIMULATED_FILL'));
    expect(rows[1]).toMatchObject({ kind: 'event', label: 'HOLD', tone: 'neutral', summary: 'no legal candidate', key: 's:2' });
  });

  it('only ever merges holds', () => {
    const rows = groupActivity(chain('REJECTED', 'REJECTED'));
    expect(rows.map(row => row.kind)).toEqual(['event', 'event']);
    expect(keys(rows)).toEqual(['s:2', 's:1']);
  });

  it('returns the newest row first and places a run by its last event', () => {
    const rows = groupActivity(chain('HOLD', 'HOLD', 'SIMULATED_FILL', 'HOLD', 'REJECTED', 'HOLD', 'HOLD'));
    expect(keys(rows)).toEqual(['s:7', 's:5', 's:4', 's:3', 's:2']);
    expect(labels(rows)).toEqual(['HOLD ×2', 'REJECTED', 'HOLD', 'REBALANCE', 'HOLD ×2']);
  });

  it('does not modify the list it is given', () => {
    const events = chain('HOLD', 'HOLD', 'SIMULATED_FILL');
    const before = events.map(e => e.id);
    groupActivity(events, 'HOLD');
    expect(events.map(e => e.id)).toEqual(before);
  });

  it('returns nothing for no events, whatever the filter', () => {
    for (const filter of ['ALL', 'SIMULATED_FILL', 'HOLD', 'REJECTED'] as const) {
      expect(groupActivity([], filter)).toEqual([]);
    }
  });

  describe('labels, tones and summaries', () => {
    const cases: [type: string, label: string, tone: string][] = [
      ['CREATED', 'CREATED', 'neutral'],
      ['POLICY_DRAFT', 'POLICY DRAFT', 'neutral'],
      ['POLICY_CONFIRMED', 'POLICY CONFIRMED', 'neutral'],
      ['REJECTED', 'REJECTED', 'bad'],
      ['HOLD', 'HOLD', 'neutral'],
      ['SIMULATED_FILL', 'REBALANCE', 'ok'],
      ['PAUSED', 'PAUSED', 'neutral'],
      ['REDUCE_ONLY', 'REDUCE ONLY', 'neutral'],
      ['WITHDRAWN', 'WITHDRAWN', 'neutral'],
      ['AI_DECISION', 'AI DECISION', 'neutral'],
    ];
    it.each(cases)('%s is labelled %s with tone %s', (type, label, tone) => {
      expect(groupActivity([event(1, type, 'SOME_REASON')])[0]).toMatchObject({
        kind: 'event',
        key: 's:1',
        label,
        tone,
        summary: 'some reason',
      });
    });

    it('describes a fill by its amounts', () => {
      const rows = groupActivity([event(1, 'SIMULATED_FILL', 'MANUAL_RULE_SIMULATION_NOT_AI', buy)]);
      expect(rows[0].summary).toBe('Buy 2 USDT → 2 WHSK');
    });

    it('falls back to the reason for a fill with no usable candidate', () => {
      const rows = groupActivity([event(1, 'SIMULATED_FILL', 'MANUAL_RULE_SIMULATION_NOT_AI')]);
      expect(rows[0].summary).toBe('manual rule simulation not ai');
    });
  });

  describe('filters', () => {
    const mixed = chain('CREATED', 'HOLD', 'HOLD', 'SIMULATED_FILL', 'HOLD', 'REJECTED', 'PAUSED');

    it('ALL returns every row, lifecycle events included, and is the default', () => {
      expect(labels(groupActivity(mixed, 'ALL'))).toEqual(['PAUSED', 'REJECTED', 'HOLD', 'REBALANCE', 'HOLD ×2', 'CREATED']);
      expect(groupActivity(mixed)).toEqual(groupActivity(mixed, 'ALL'));
    });

    it('HOLD keeps hold rows and whole runs only', () => {
      expect(labels(groupActivity(mixed, 'HOLD'))).toEqual(['HOLD', 'HOLD ×2']);
    });

    it('SIMULATED_FILL keeps fills only', () => {
      expect(labels(groupActivity(mixed, 'SIMULATED_FILL'))).toEqual(['REBALANCE']);
    });

    it('REJECTED keeps rejections only', () => {
      expect(labels(groupActivity(mixed, 'REJECTED'))).toEqual(['REJECTED']);
    });

    it('groups before filtering, so a fill still keeps two holds apart under HOLD', () => {
      const rows = groupActivity(chain('HOLD', 'SIMULATED_FILL', 'HOLD'), 'HOLD');
      expect(rows.map(row => [row.kind, row.key])).toEqual([['event', 's:3'], ['event', 's:1']]);
    });
  });

  it('gives every row a unique key and accounts for every event exactly once', () => {
    const events = chain(
      'CREATED', 'POLICY_DRAFT', 'POLICY_CONFIRMED', 'HOLD', 'HOLD', 'SIMULATED_FILL', 'HOLD', 'REJECTED',
      'REJECTED', 'HOLD', 'HOLD', 'HOLD', 'AI_DECISION', 'REDUCE_ONLY', 'PAUSED', 'WITHDRAWN',
    );
    const rows = groupActivity(events);
    expect(new Set(keys(rows)).size).toBe(rows.length);
    expect(rows.reduce((total, row) => total + (row.kind === 'hold-run' ? row.count : 1), 0)).toBe(events.length);
    for (const filter of ['SIMULATED_FILL', 'HOLD', 'REJECTED'] as const) {
      const part = groupActivity(events, filter);
      expect(new Set(keys(part)).size).toBe(part.length);
    }
  });
});

describe('pageActivity', () => {
  const rowsOf = (count: number) => groupActivity(fills(count));

  it('shows every row and offers no toggle up to 12 rows', () => {
    const page = pageActivity(rowsOf(12), false);
    expect(page.visible).toHaveLength(12);
    expect(page.expandable).toBe(false);
    expect(page.capped).toBe(false);
  });

  it('starts with the newest 12 and expands to every row up to 200', () => {
    const rows = rowsOf(40);
    const collapsed = pageActivity(rows, false);
    expect(keys(collapsed.visible)).toEqual(keys(rows.slice(0, 12)));
    expect(collapsed.expandable).toBe(true);
    expect(pageActivity(rows, true).visible).toHaveLength(40);
    const atLimit = pageActivity(rowsOf(200), true);
    expect(atLimit.visible).toHaveLength(200);
    expect(atLimit.capped).toBe(false);
  });

  it('cuts to the latest 200 and reports it only while those 200 are on screen', () => {
    const rows = rowsOf(260);
    expect(pageActivity(rows, false).capped).toBe(false);
    const expanded = pageActivity(rows, true);
    expect(expanded.capped).toBe(true);
    expect(expanded.visible).toHaveLength(200);
    expect(keys(expanded.visible)).toEqual(keys(rows.slice(0, 200)));
    expect(expanded.visible[0].key).toBe('s:260');
  });
});

describe('ActivityFeed markup', () => {
  const render = (events: SimulationEvent[], busy = false) =>
    renderToStaticMarkup(React.createElement(ActivityFeed, { events, busy, onInspect: () => undefined, onExport: () => undefined }));
  // React escapes the ampersand in the heading; decode it to compare the visible text.
  const visibleText = (html: string) => html.replaceAll('&amp;', '&');
  const rowCount = (html: string) => (html.match(/class="feed-row"/g) ?? []).length;

  it('renders the panel, the filter group, the export button and the footnote', () => {
    const html = render(chain('HOLD', 'HOLD', 'HOLD'));
    expect(visibleText(html)).toContain('Activity & evidence');
    expect(html).toContain('aria-labelledby="activity-heading"');
    expect(html).toContain('aria-label="Filter activity"');
    expect(html).toContain('Export session evidence');
    expect(html).toContain('No signatures, broadcast, receipts or chain confirmations are simulated as real facts. Times are UTC.');
    expect(html).not.toContain('$');
  });

  it('has exactly one Export session evidence control', () => {
    expect(render(chain('HOLD', 'SIMULATED_FILL')).match(/Export session evidence/g)).toHaveLength(1);
  });

  it('shows three equal holds as one row with the time span and a single Evidence button', () => {
    const html = render(chain('HOLD', 'HOLD', 'HOLD'));
    expect(html).toContain('HOLD ×3');
    expect(html).toContain('no legal candidate · 18:00:01 to 18:00:03');
    expect(rowCount(html)).toBe(1);
    // React writes the attribute as dateTime; HTML attribute names are case-insensitive.
    expect(html).toMatch(/<time datetime="2026-12-01T18:00:03\.000Z">18:00:03<\/time>/i);
    expect(html.match(/>Evidence<\/button>/g)).toHaveLength(1);
  });

  it('offers the four filters and marks only All as pressed to begin with', () => {
    const html = render(chain('HOLD'));
    for (const name of ['All', 'Rebalances', 'Holds', 'Rejected']) expect(html).toContain(`>${name}</button>`);
    expect(html.match(/aria-pressed="true"/g)).toHaveLength(1);
    expect(html).toMatch(/aria-pressed="true"[^>]*>All<\/button>/);
  });

  it('disables the export button while busy', () => {
    expect(render(chain('HOLD'), true)).toMatch(/disabled=""[^>]*>Export session evidence/);
    expect(render(chain('HOLD'), false)).not.toMatch(/disabled=""[^>]*>Export session evidence/);
  });

  it('lists the newest entry first and describes a rebalance by its amounts', () => {
    const html = render([event(1, 'HOLD'), event(2, 'SIMULATED_FILL', 'MANUAL_RULE_SIMULATION_NOT_AI', buy)]);
    expect(html).toContain('REBALANCE');
    expect(html).toContain('Buy 2 USDT → 2 WHSK');
    expect(html.indexOf('18:00:02')).toBeLessThan(html.indexOf('18:00:01'));
    expect(html).not.toContain('$');
  });

  it('shows the empty message and no list when there is nothing yet', () => {
    const html = render([]);
    expect(html).toContain('No matching decisions yet.');
    expect(html).not.toContain('<ol');
    expect(html).not.toContain('Show more');
  });

  it('shows the first 12 rows with Show more when there are more', () => {
    const html = render(fills(30));
    expect(rowCount(html)).toBe(12);
    expect(html).toContain('Show more');
    expect(html).not.toContain('Show fewer');
    expect(html).not.toContain('Showing the latest 200 entries');
  });

  it('has no Show more button for 12 rows or fewer', () => {
    const html = render(fills(12));
    expect(rowCount(html)).toBe(12);
    expect(html).not.toContain('Show more');
  });
});
