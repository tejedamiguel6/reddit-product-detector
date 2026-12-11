import { Fragment, useEffect, useState } from 'react';
import type { Sentiment } from '@/utils/providers/types';

/**
 * A sample thread that plays through once: each comment is "read", its
 * product names get underlined, and the tally updates and reorders.
 *
 * Nothing here calls the AI. The products are invented so that no real
 * product gets a made-up review.
 */

const PRODUCTS = {
  k2: 'Northwind K2',
  mini: 'Brightkey Mini',
  tide: 'Halcyon Tide 65',
} as const;

type ProductId = keyof typeof PRODUCTS;
type Mention = { id: ProductId; sentiment: Sentiment };

const COMMENTS: { author: string; parts: (string | Mention)[] }[] = [
  {
    author: 'tessellate',
    parts: ['Returned the ', { id: 'mini', sentiment: 'negative' }, ' after a week. The spacebar rattles.'],
  },
  {
    author: 'marlowe_k',
    parts: ['Switched to the ', { id: 'k2', sentiment: 'positive' }, ' and my deskmate stopped complaining.'],
  },
  {
    author: 'oddparity',
    parts: ['Anyone tried the ', { id: 'tide', sentiment: 'neutral' }, '? Same price where I live.'],
  },
  {
    author: 'quietfern',
    parts: [{ id: 'k2', sentiment: 'positive' }, ', two years in. Still silent.'],
  },
  {
    author: 'lowkeyed',
    parts: [
      'Had the ',
      { id: 'mini', sentiment: 'negative' },
      ' first. The ',
      { id: 'k2', sentiment: 'positive' },
      ' is worth the extra money.',
    ],
  },
];

const FIRST_STEP_MS = 900;
const STEP_MS = 1500;

interface TallyRow {
  id: ProductId;
  marks: Sentiment[];
  score: number;
}

/** The tally after the first `read` comments, best first */
function tallyAfter(read: number): TallyRow[] {
  const rows: TallyRow[] = (Object.keys(PRODUCTS) as ProductId[]).map((id) => {
    const marks = COMMENTS.slice(0, read)
      .flatMap((c) => c.parts)
      .filter((p): p is Mention => typeof p !== 'string' && p.id === id)
      .map((m) => m.sentiment);
    const score = marks.reduce((n, s) => n + (s === 'positive' ? 1 : s === 'negative' ? -1 : 0), 0);
    return { id, marks, score };
  });
  // Products nobody has named yet wait at the bottom
  return rows.sort(
    (a, b) => Number(b.marks.length > 0) - Number(a.marks.length > 0) || b.score - a.score
  );
}

function describe(marks: Sentiment[]): string {
  const positive = marks.filter((m) => m === 'positive').length;
  const negative = marks.filter((m) => m === 'negative').length;
  if (positive > 0) return `${positive} for`;
  if (negative > 0) return `${negative} against`;
  return 'just mentioned';
}

export function Demo() {
  const [reduceMotion] = useState(
    () => window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
  const [read, setRead] = useState(reduceMotion ? COMMENTS.length : 0);
  const [focused, setFocused] = useState<ProductId | null>(null);
  const done = read === COMMENTS.length;

  useEffect(() => {
    if (done) return;
    const timer = window.setTimeout(
      () => setRead((n) => n + 1),
      read === 0 ? FIRST_STEP_MS : STEP_MS
    );
    return () => window.clearTimeout(timer);
  }, [read, done]);

  const ranked = tallyAfter(read);

  return (
    <section className="stage" aria-label="Sample thread">
      <div className="thread">
        <h2 className="thread-title">Best quiet keyboard for a shared office?</h2>
        {COMMENTS.map((comment, i) => (
          <div key={comment.author} className={`comment ${i < read ? 'is-read' : ''}`}>
            <span className="comment-author">{comment.author}</span>
            <p>
              {comment.parts.map((part, j) =>
                typeof part === 'string' ? (
                  <Fragment key={j}>{part}</Fragment>
                ) : (
                  <span
                    key={j}
                    className={`mark mark-${part.sentiment} ${focused === part.id ? 'is-focused' : ''}`}
                  >
                    {PRODUCTS[part.id]}
                  </span>
                )
              )}
            </p>
          </div>
        ))}
      </div>

      <div className="tally">
        <h2 className="tally-title">What this thread recommends</h2>
        <div className="tally-rows">
          {(Object.keys(PRODUCTS) as ProductId[]).map((id) => {
            const rank = ranked.findIndex((r) => r.id === id);
            const { marks } = ranked[rank];
            const visible = marks.length > 0;
            return (
              <button
                key={id}
                type="button"
                className={`tally-row ${visible ? 'is-visible' : ''}`}
                style={{ transform: `translateY(${rank * 100}%)` }}
                disabled={!visible}
                onMouseEnter={() => setFocused(id)}
                onMouseLeave={() => setFocused(null)}
                onFocus={() => setFocused(id)}
                onBlur={() => setFocused(null)}
              >
                <span className="tally-name">
                  {PRODUCTS[id]}
                  {done && rank === 0 && <span className="top-pick">Top pick</span>}
                </span>
                <span className="tally-count">{visible && describe(marks)}</span>
                <span className="tally-marks" aria-hidden="true">
                  {marks.map((sentiment, i) => (
                    <span key={i} className={`tick tick-${sentiment}`} />
                  ))}
                </span>
              </button>
            );
          })}
        </div>
        <div className="tally-foot">
          <span>
            {done ? 'Sample thread, made-up products.' : `Reading comment ${Math.min(read + 1, COMMENTS.length)} of ${COMMENTS.length}`}
          </span>
          {done && !reduceMotion && (
            <button type="button" className="link-button" onClick={() => setRead(0)}>
              Play again
            </button>
          )}
        </div>
      </div>
    </section>
  );
}
