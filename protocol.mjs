// Generated eavefi strategy v1/v2 validation and market metadata. No app or server required.

// backend/decimal.mjs
var unit = 100000000n;
function scaled(v, decimals) {
  if (typeof v !== "string" || v.length > 32 || !/^-?(0|[1-9]\d*)(\.\d+)?$/.test(v))
    throw Error("Check the number format.");
  const [a, b = ""] = v.replace("-", "").split(".");
  if (b.length > decimals) throw Error("Check decimal places.");
  const n = BigInt(a + b.padEnd(decimals, "0"));
  return v.startsWith("-") ? -n : n;
}
function fixed(v, decimals = 8) {
  const n = scaled(v, decimals);
  if (n > 9223372036854775807n || n < -9223372036854775807n) throw Error("Input too large.");
  return n;
}
function display(v) {
  return (v < 0n ? "-" : "") + ((v < 0n ? -v : v) / unit).toString() + ("." + ((v < 0n ? -v : v) % unit).toString().padStart(8, "0")).replace(/0+$/, "").replace(/\.$/, "");
}

// backend/blocks.mjs
var assets = Object.freeze(["BTC", "ETH", "HYPE", "SOL"]);
var precision = Object.assign(/* @__PURE__ */ Object.create(null), { BTC: 5, ETH: 4, HYPE: 2, SOL: 2 });
function isMarketName(name) {
  return typeof name === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$/.test(name) && !Object.hasOwn(Object.prototype, name);
}
function registerMarket(name, digits, { skipUnsupportedName = false } = {}) {
  if (!Number.isInteger(digits) || digits < 0 || digits > 6 || assets.includes(name) && precision[name] !== digits) throw Error("Invalid HyperCore precision");
  if (typeof name !== "string" || !name) throw Error("Invalid HyperCore symbol");
  if (!isMarketName(name)) {
    if (skipUnsupportedName) return false;
    throw Error("Invalid HyperCore symbol");
  }
  precision[name] = digits;
  return true;
}
var maxLeverageValue = 255;
var nativeLeverage = Object.freeze({ BTC: 40, ETH: 25, HYPE: 10 });
function leverageLimit(asset, config = {}) {
  const limit = config.maxLeverage?.[asset];
  if (Number.isInteger(limit) && limit >= 1 && limit <= maxLeverageValue) return limit;
  if (asset === "SOL") return config.network === "mainnet" ? 20 : 10;
  return Object.hasOwn(nativeLeverage, asset) ? nativeLeverage[asset] : 1;
}
function marketLeverage(asset, network, limit) {
  if (limit == null) return leverageLimit(asset, { network });
  return Number.isInteger(limit) && limit >= 1 && limit <= maxLeverageValue ? limit : 1;
}
var fields = Object.freeze(["mark", "bid", "funding", "spread"]);
function marketValue(market, field) {
  if (field !== "spread") return market?.[field] ?? null;
  try {
    const bid = fixed(market.bid), ask = fixed(market.ask);
    if (bid <= 0n || ask <= bid) return null;
    const sum = bid + ask;
    return display(((ask - bid) * 200n * unit + sum - 1n) / sum);
  } catch {
    return null;
  }
}
var legacyDurations = [3600, 21600, 86400, 259200, 604800];
var maxConditions = 12;
var maxActions = 8;
var minimumNotional = 10n * unit;
var lot = (asset) => 10n ** BigInt(8 - precision[asset]);
function validPlanShape(plan, { draft = false } = {}) {
  if (!Array.isArray(plan?.blocks)) return false;
  if (plan.version === 1)
    return shape(plan, ["version", "network", "duration", "blocks"]) && legacyDurations.includes(plan.duration);
  return plan.version === 2 && shape(plan, ["version", "network", "expiry", "blocks"]) && (draft && plan.expiry === null || Number.isSafeInteger(plan.expiry) && plan.expiry > 0 && Number.isFinite(new Date(plan.expiry * 1e3).getTime()));
}
function expiryAt(plan, now) {
  requireValid(validPlanShape(plan) && Number.isSafeInteger(now), "Check strategy format and expiry.");
  const expiry = plan.version === 1 ? now + plan.duration : plan.expiry;
  requireValid(expiry > now, "Choose a future expiry.");
  return expiry;
}
function requireValid(condition, message) {
  if (!condition) throw Error(message);
}
function shape(value, keys) {
  return value !== null && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === keys.length && keys.every((k) => Object.hasOwn(value, k));
}
function decimal(v, signed = false, places = 8) {
  requireValid(typeof v === "string" && (signed || !v.startsWith("-")), "Check the number.");
  return fixed(v, places);
}
function threshold(block) {
  const funding = block.field === "funding";
  const x = decimal(block.value, funding);
  if (block.field === "spread") {
    requireValid(
      block.kind === "and" && block.op === "le",
      "Use bid-ask spread only in AND with an upper bound (≤)."
    );
    requireValid(x > 0n && x <= 200n * unit, "Spread must be greater than 0% and at most 200%.");
    return x;
  }
  requireValid(
    funding ? x >= -100n * unit && x <= 100n * unit : x > 0n && x <= 100000000n * unit,
    funding ? "Enter a funding rate from −100% to 100%." : "Price must be greater than zero and at most $100 million."
  );
  return x;
}
function limitsFor(b) {
  const l = b.limits;
  const keys = ["maxSize", "maxUsd", "floor", "slippage"];
  requireValid(shape(l, keys) || shape(l, [...keys, "budgetUsd"]), "Enter all order limits.");
  const maxSize = decimal(l.maxSize), maxUsd = decimal(l.maxUsd), floor = decimal(l.floor), bps = decimal(l.slippage, false, 2);
  requireValid(
    maxSize > 0n && maxSize % lot(b.asset) === 0n,
    `Enter the maximum quantity in increments of ${display(lot(b.asset))} ${b.asset}.`
  );
  requireValid(
    maxUsd > 0n && floor > 0n && bps <= 100n,
    "Enter a positive maximum value and minimum price and 0–1% slippage."
  );
  let budgetUsd = 0n;
  if (Object.hasOwn(l, "budgetUsd") && l.budgetUsd !== "") {
    budgetUsd = decimal(l.budgetUsd);
    requireValid(budgetUsd > 0n, "Enter a positive total budget.");
  }
  return { maxSize, maxUsd, floor, bps, budgetUsd };
}
function stages(plan, config, { requireLimits = false, checkOrderMinimum = false } = {}) {
  const { network, symbols } = config;
  requireValid(
    validPlanShape(plan) && plan.network === network && plan.blocks.length <= maxActions + maxConditions,
    "Check the strategy version, network or expiry."
  );
  const result = [], ratios = /* @__PURE__ */ new Map();
  let actions = 0, conditions = 0;
  for (const [i, b] of plan.blocks.entries()) {
    const check = (v, m) => requireValid(v, `${i + 1} · block error · ${m}`);
    check(b && symbols.includes(b.asset) && Object.hasOwn(precision, b.asset), "Select an asset.");
    const prev = result.at(-1);
    if (b.kind === "then") {
      const keys = ["kind", "asset", "ratio", "limits"];
      check(prev && (shape(b, keys) || shape(b, [...keys, "leverage"])), "Add an IF first.");
      const leverage = Object.hasOwn(b, "leverage") ? b.leverage : 1;
      const maximum = leverageLimit(b.asset, config);
      check(
        Number.isInteger(leverage) && leverage >= 1 && leverage <= maximum,
        `${b.asset} leverage must be a whole number from 1 to ${maximum}×.`
      );
      check(++actions <= maxActions, `Maximum THEN actions per strategy is ${maxActions}.`);
      check([25, 50, 100].includes(b.ratio), "Select a hedge ratio.");
      ratios.set(b.asset, (ratios.get(b.asset) ?? 0) + b.ratio);
      check(ratios.get(b.asset) <= 100, `${b.asset} hedge ratios cannot total more than 100%.`);
      if (b.limits !== null || requireLimits)
        try {
          const { maxUsd, budgetUsd } = limitsFor(b);
          if (requireLimits || checkOrderMinimum) {
            requireValid(maxUsd >= minimumNotional, "Set the maximum order value to at least $10.");
            requireValid(
              orderCap(maxUsd, budgetUsd, leverage) >= minimumNotional,
              "This leverage and budget cannot meet the $10 order minimum."
            );
          }
        } catch (e) {
          check(false, e.message);
        }
      prev.actions.push({ index: i, block: b });
    } else {
      check(
        shape(b, ["kind", "asset", "field", "op", "value"]) && fields.includes(b.field) && ["le", "ge"].includes(b.op),
        "Check the condition format."
      );
      check(++conditions <= maxConditions, `Maximum conditions per strategy is ${maxConditions}.`);
      if (b.kind === "if") {
        check(!prev || prev.actions.length > 0, "Add a THEN before another IF.");
        result.push({ conditions: [], actions: [] });
      } else {
        check(b.kind !== "or", "OR is unsupported. Rewrite the strategy using IF and AND.");
        check(prev && b.kind === "and", "Check the condition order.");
        if (prev.actions.length) result.push({ conditions: [...prev.conditions], actions: [] });
      }
      try {
        threshold(b);
      } catch (e) {
        check(false, e.message);
      }
      result.at(-1).conditions.push({ index: i, block: b });
    }
  }
  requireValid(result.length, "Start with IF.");
  requireValid(result.at(-1).actions.length, "Add THEN below the conditions.");
  return result;
}
function orderCap(maxUsd, budgetUsd, leverage) {
  if (!budgetUsd) return maxUsd;
  const multiple = BigInt(leverage);
  const cap = budgetUsd * 1000000n / (1000000n + 500n * multiple) * multiple;
  return cap < maxUsd ? cap : maxUsd;
}

// backend/bbo.mjs
function updateBook(books, channel, data, now, maxAge) {
  const { coin, time } = data;
  const previous = books.get(coin)?.bookTime;
  if (Number.isSafeInteger(time) && time < previous) return;
  if (!Number.isSafeInteger(time) || time <= 0 || time > now + 1500 || now - time > maxAge) {
    books.set(coin, { bookTime: previous });
    return;
  }
  books.set(coin, { bookTime: time });
  const sides = channel === "bbo" ? data.bbo : data.levels;
  if (!Array.isArray(sides) || sides.length !== 2) return;
  if (channel === "l2Book" && !sides.every(Array.isArray)) return;
  const [bid, ask] = channel === "bbo" ? sides : sides.map((side) => side[0]);
  if (bid && ask && fixed(bid.px) > 0n && fixed(ask.px) > fixed(bid.px) && fixed(bid.sz) > 0n && fixed(ask.sz) > 0n)
    books.set(coin, { bid: bid.px, ask: ask.px, bookTime: time });
}

// backend/limits.mjs
async function limitedJSON(response, maxBytes = 4 * 1024 * 1024) {
  if (!response.ok || !/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type") || "") || Number(response.headers.get("content-length") || 0) > maxBytes || !response.body) {
    await response.body?.cancel();
    throw Error("Invalid response");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0, data = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) throw Error("Response size limit exceeded");
      data += decoder.decode(value, { stream: true });
    }
    return JSON.parse(data + decoder.decode());
  } catch (e) {
    await reader.cancel().catch(() => {
    });
    throw e;
  } finally {
    reader.releaseLock();
  }
}

// backend/catalog.mjs
async function catalog(c, { signal, requirePrimary = true } = {}) {
  const timeout = AbortSignal.timeout(9e3);
  const response = await fetch(c.info, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ type: "allPerpMetas" }),
    credentials: "omit",
    redirect: "error",
    referrerPolicy: "no-referrer",
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout
  });
  const venues = await limitedJSON(response);
  const decimals = /* @__PURE__ */ Object.create(null), maxLeverage = /* @__PURE__ */ Object.create(null);
  if (!Array.isArray(venues) || !venues.length) throw Error("Empty HyperCore catalog");
  for (const [i, { universe }] of venues.entries()) {
    for (const { name, szDecimals, isDelisted, maxLeverage: limit } of universe) {
      if (isDelisted) continue;
      if (Object.hasOwn(decimals, name)) throw Error("Duplicate HyperCore symbol");
      if (i > 0 && assets.includes(name)) throw Error("Unexpected native HyperCore symbol");
      if (!registerMarket(name, szDecimals, { skipUnsupportedName: i > 0 })) continue;
      decimals[name] = szDecimals;
      maxLeverage[name] = marketLeverage(name, c.network, limit);
    }
    if (requirePrimary && i === 0 && !assets.every((s) => s in decimals))
      throw Error("Incomplete primary HyperCore catalog");
  }
  const symbols = [.../* @__PURE__ */ new Set([...assets.filter((s) => s in decimals), ...Object.keys(decimals)])];
  return { ...c, symbols, decimals, maxLeverage, live: true, pollMs: 1e3 };
}
export {
  catalog,
  display,
  expiryAt,
  fixed,
  marketValue,
  maxActions,
  maxConditions,
  requireValid,
  shape,
  stages,
  threshold,
  unit,
  updateBook,
  validPlanShape
};
