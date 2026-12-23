/**
 * The conditions of a DCA plan: a small fixed grammar, and the order register it is written to. All
 * conditions must hold (AND). Each compares an indicator of the pair's candles with a number or with
 * another indicator:
 *
 *   { indicator: "rsi", timeframe: "1D", period: 14, op: "<", value: 25 }
 *   { indicator: "price", timeframe: "1W", op: ">", than: { indicator: "sma", timeframe: "1W", period: 100 } }
 *
 * The wallet does not judge them: the ErgoDEX executor does, before each part. What the wallet does is
 * write the register from what was asked and refuse to sign an order that carries anything else:
 *   R9 = Coll[Long](3, start, interval, parts, total, base, n, n * 7 longs)
 * and each condition is `op, kind, timeframe, period, right, a, b`:
 *   op 0 below, 1 above; kind and timeframe by the codes here; period 0 for a price;
 *   right 0: the number a * 10^-b; right 1..4: another indicator of kind right - 1, timeframe a, period b.
 */
export type BarTf = "15m" | "1H" | "4H" | "1D" | "1W";
export const INDICATOR_KINDS = ["price", "rsi", "sma", "ema"] as const;
export type IndicatorKind = (typeof INDICATOR_KINDS)[number];
export const INDICATOR_TFS: readonly BarTf[] = ["15m", "1H", "4H", "1D", "1W"];
export const PERIOD_MIN = 2;
export const PERIOD_MAX = 500;

export interface IndicatorSpec {
  kind: IndicatorKind;
  timeframe: BarTf;
  /** Not read for `price`. */
  period?: number;
}

export function specProblem(spec: IndicatorSpec): string | null {
  if (!(INDICATOR_KINDS as readonly string[]).includes(spec?.kind)) return `indicator must be one of: ${INDICATOR_KINDS.join(", ")}`;
  if (!(INDICATOR_TFS as readonly string[]).includes(spec.timeframe)) return `timeframe must be one of: ${INDICATOR_TFS.join(", ")}`;
  if (spec.kind === "price") return spec.period == null ? null : "price takes no period";
  if (!Number.isInteger(spec.period) || (spec.period as number) < PERIOD_MIN || (spec.period as number) > PERIOD_MAX) return `period must be a whole number from ${PERIOD_MIN} to ${PERIOD_MAX}`;
  return null;
}

export const MAX_CONDITIONS = 6;

export interface Condition {
  left: IndicatorSpec;
  op: "<" | ">";
  right: IndicatorSpec | { value: number };
}

/** A rule that cannot be read: the words are for the model to fix its call. */
export class ConditionError extends Error {}

const isSpec = (side: Condition["right"]): side is IndicatorSpec => "kind" in side;
const priceLike = (spec: IndicatorSpec) => spec.kind !== "rsi";
const sameSpec = (a: IndicatorSpec, b: IndicatorSpec) => a.kind === b.kind && a.timeframe === b.timeframe && (a.period ?? null) === (b.period ?? null);

function specOf(input: unknown, where: string): IndicatorSpec {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new ConditionError(`${where} must be an object with indicator, timeframe and (but for price) period`);
  const row = input as Record<string, unknown>;
  const spec: IndicatorSpec = { kind: row.indicator as IndicatorSpec["kind"], timeframe: row.timeframe as BarTf, ...(row.period == null ? {} : { period: row.period as number }) };
  const problem = specProblem(spec);
  if (problem) throw new ConditionError(`${where}: ${problem}`);
  return spec;
}

/**
 * The conditions as the tool takes them, read strictly. Throws ConditionError naming the first thing
 * that is not the grammar.
 */
export function parseConditions(input: unknown): Condition[] {
  if (!Array.isArray(input) || input.length < 1 || input.length > MAX_CONDITIONS) throw new ConditionError(`conditions must be a list of 1 to ${MAX_CONDITIONS} conditions; all of them must hold`);
  return input.map((item, index) => {
    const where = `condition ${index + 1}`;
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new ConditionError(`${where} must be an object`);
    const row = item as Record<string, unknown>;
    for (const key of Object.keys(row)) {
      if (!["indicator", "timeframe", "period", "op", "value", "than"].includes(key)) throw new ConditionError(`${where}: unknown key "${key.slice(0, 24)}"; a condition has indicator, timeframe, period, op and one of value or than`);
    }
    const left = specOf(row, where);
    if (row.op !== "<" && row.op !== ">") throw new ConditionError(`${where}: op must be "<" (below) or ">" (above)`);
    const hasValue = row.value != null;
    const hasThan = row.than != null;
    if (hasValue === hasThan) throw new ConditionError(`${where}: give exactly one of value (a number) or than (another indicator)`);
    if (hasValue) {
      if (typeof row.value !== "number" || !Number.isFinite(row.value) || row.value <= 0) throw new ConditionError(`${where}: value must be a number above zero`);
      if (left.kind === "rsi" && row.value >= 100) throw new ConditionError(`${where}: an RSI is between 0 and 100`);
      return { left, op: row.op, right: { value: row.value } };
    }
    for (const key of Object.keys(row.than as Record<string, unknown>)) {
      if (!["indicator", "timeframe", "period"].includes(key)) throw new ConditionError(`${where}: than has indicator, timeframe and period only`);
    }
    const right = specOf(row.than, `${where}, than`);
    if (priceLike(left) !== priceLike(right)) throw new ConditionError(`${where}: an RSI (0 to 100) cannot be compared with a price or a moving average of the price`);
    if (sameSpec(left, right)) throw new ConditionError(`${where}: both sides are the same thing`);
    return { left, op: row.op, right };
  });
}

/** The conditions back in the tool's own form. */
export function conditionsJson(conditions: readonly Condition[]): Record<string, unknown>[] {
  const side = (spec: IndicatorSpec) => ({ indicator: spec.kind, timeframe: spec.timeframe, ...(spec.period == null ? {} : { period: spec.period }) });
  return conditions.map((c) => ({ ...side(c.left), op: c.op, ...(isSpec(c.right) ? { than: side(c.right) } : { value: c.right.value }) }));
}

/** "RSI(14) 1D < 25", "Price 1W > SMA(100) 1W": a condition short enough for one line of a chat. */
export function conditionShort(condition: Condition): string {
  const side = (spec: IndicatorSpec) => (spec.kind === "price" ? `price ${spec.timeframe}` : `${spec.kind.toUpperCase()}(${spec.period}) ${spec.timeframe}`);
  const left = side(condition.left);
  return `${left[0].toUpperCase()}${left.slice(1)} ${condition.op} ${isSpec(condition.right) ? side(condition.right) : String(condition.right.value)}`;
}

/** The longest period a plan's condition may have: one read holds 500 candles, and a long EMA or RSI needs history before its window. */
export const PLAN_MAX_PERIOD = 200;

/** The conditions of a conditional DCA plan: the grammar, with the plan's own limit on periods. */
export function planConditions(raw: unknown): Condition[] {
  const conditions = parseConditions(raw);
  for (const c of conditions) {
    for (const spec of isSpec(c.right) ? [c.left, c.right] : [c.left]) {
      if ((spec.period ?? 0) > PLAN_MAX_PERIOD) throw new ConditionError(`period must be at most ${PLAN_MAX_PERIOD} in a plan`);
    }
  }
  return conditions;
}

/** The conditions as a tool's input (MCP and the agent wallet): the grammar of parseConditions. */
export const CONDITIONS_SCHEMA = {
  type: "array",
  minItems: 1,
  maxItems: MAX_CONDITIONS,
  items: {
    type: "object",
    properties: {
      indicator: { type: "string", enum: [...INDICATOR_KINDS] },
      timeframe: { type: "string", enum: [...INDICATOR_TFS] },
      period: { type: "integer", minimum: 2, maximum: PLAN_MAX_PERIOD, description: "Not for price." },
      op: { type: "string", enum: ["<", ">"] },
      value: { type: "number", description: "A number: an RSI level, or a price in whole units. Give this or than." },
      than: {
        type: "object",
        properties: { indicator: { type: "string", enum: [...INDICATOR_KINDS] }, timeframe: { type: "string", enum: [...INDICATOR_TFS] }, period: { type: "integer", minimum: 2, maximum: PLAN_MAX_PERIOD } },
        required: ["indicator", "timeframe"],
        additionalProperties: false,
      },
    },
    required: ["indicator", "timeframe", "op"],
    additionalProperties: false,
  },
  description: "Makes the plan conditional: a part runs only while ALL of these hold, read on closed candles. RSI 14 daily under 25 while the price is over its 100 week average: [{\"indicator\":\"rsi\",\"timeframe\":\"1D\",\"period\":14,\"op\":\"<\",\"value\":25},{\"indicator\":\"price\",\"timeframe\":\"1W\",\"op\":\">\",\"than\":{\"indicator\":\"sma\",\"timeframe\":\"1W\",\"period\":100}}]. A missed part is not caught up; the plan waits until waitBlocks, then everything left comes back with what was bought.",
} as const;
export const PRICE_OF_SCHEMA = { type: "string", enum: ["bought", "sold"], description: "With conditions: whose price the indicators read. bought (default): the asset bought, in the asset sold; sold: the other way round." } as const;
export const WAIT_BLOCKS_SCHEMA = { type: "integer", description: "With conditions: how long the plan may wait, in blocks (720 a day). At least parts x intervalBlocks, at most 262800 (a year, the default)." } as const;


export const COND_KIND = 3n;
/** The codes are on chain: only ever add to these. */
const KINDS: readonly IndicatorKind[] = ["price", "rsi", "sma", "ema"];
const TFS: readonly BarTf[] = ["15m", "1H", "4H", "1D", "1W"];
const MAX_EXPONENT = 18;
const I64_MAX = 9_223_372_036_854_775_807n;

/** A plan may wait this long for its conditions: a year. */
export const MAX_WAIT_BLOCKS = 365 * 720;

export interface CondPlan {
  start: number;
  interval: number;
  parts: number;
  total: bigint;
  /** What the prices are of. */
  base: "bought" | "sold";
  conditions: Condition[];
}

/** A positive number as `a * 10^-b` with the digits it is written with. */
export function decimalLongs(value: number): [bigint, bigint] {
  if (!Number.isFinite(value) || value <= 0) throw new Error("conditions");
  const [mantissa, exponent] = value.toExponential().split("e");
  const [whole, frac = ""] = mantissa.split(".");
  let digits = BigInt(whole + frac);
  let scale = frac.length - Number(exponent);
  while (scale < 0) {
    digits *= 10n;
    scale += 1;
  }
  if (scale > MAX_EXPONENT || digits > I64_MAX) throw new Error("conditions");
  return [digits, BigInt(scale)];
}

const specLongs = (spec: IndicatorSpec): [bigint, bigint, bigint] => [BigInt(KINDS.indexOf(spec.kind)), BigInt(TFS.indexOf(spec.timeframe)), BigInt(spec.period ?? 0)];

export function condLongs(plan: CondPlan): bigint[] {
  const longs = [COND_KIND, BigInt(plan.start), BigInt(plan.interval), BigInt(plan.parts), plan.total, plan.base === "bought" ? 0n : 1n, BigInt(plan.conditions.length)];
  for (const c of plan.conditions) {
    longs.push(c.op === "<" ? 0n : 1n, ...specLongs(c.left));
    if ("kind" in c.right) {
      const [kind, tf, period] = specLongs(c.right);
      longs.push(kind + 1n, tf, period);
    } else longs.push(0n, ...decimalLongs(c.right.value));
  }
  return longs;
}

/** How long the plan may wait: at least long enough for all its parts, at most a year. */
export function waitBlocksOf(raw: unknown, intervalBlocks: number, parts: number): number {
  const least = intervalBlocks * parts;
  const blocks = raw == null || raw === "" ? MAX_WAIT_BLOCKS : Number(raw);
  if (!Number.isSafeInteger(blocks) || blocks < least || blocks > MAX_WAIT_BLOCKS) throw new Error("wait");
  return blocks;
}
