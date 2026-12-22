import { threshold, requireValid, fixed, unit, marketValue } from './protocol.mjs';

export const isBookField = field => field === 'bid' || field === 'spread';

export function observationTime(market, field) {
  if (!market || marketValue(market, field) == null) return null;
  return isBookField(field) ? market.bookTime : market.time;
}

export function condition(b, markets) {
  const limit = threshold(b),
    seen = fixed(marketValue(markets[b.asset], b.field));
  requireValid(
    b.field === 'funding' ? seen >= -100n * unit && seen <= 100n * unit : seen > 0n,
    "Market data is required.",
  );
  return b.op === 'le' ? seen <= limit : seen >= limit;
}
export function matches({ conditions }, markets) {
  requireValid(
    conditions.length > 0 && conditions.every(({ block }, i) => block.kind === (i === 0 ? 'if' : 'and')),
    "Start each stage with IF and add conditions using AND.",
  );
  // A trigger candidate only becomes a recorded match when every check passes.
  return conditions.every(({ block }) => condition(block, markets));
}
