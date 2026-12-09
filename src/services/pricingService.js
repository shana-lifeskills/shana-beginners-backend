const { AppSetting, SubscriptionPlan } = require('../models');

/**
 * Prices for the one-off products — the things that are NOT subscription
 * plans.
 *
 * A subscription's price is a column on its SubscriptionPlan row and is
 * edited through planService. It is deliberately not mirrored here: this
 * service used to carry monthly/quarterly/semiannual/annual keys as well,
 * and because paymentService resolves a plan's amount from the plan row,
 * those keys were dead. An admin could edit the monthly price, watch it
 * save, and still be charging the old amount — a saved setting that changes
 * nothing is worse than no setting at all.
 *
 * So there is exactly one place to change any given price: a plan's price
 * lives on the plan, a one-off's price lives here.
 *
 * Discount percentages are still never stored. They're derived from the
 * shortest plan's rate every time they're shown, which makes it impossible
 * for a "save 20%" badge to disagree with the amount actually charged.
 */

/** key → env var it falls back to, and the default if neither is set. */
const PRICE_KEYS = {
  bundle: { env: 'BUNDLE_ACCESS_AMOUNT_PESEWAS', fallback: 99900 },
};

const SETTING_PREFIX = 'pricing.';

/** GH₵0.01 to GH₵100,000. A zero or negative price would make the whole
 *  thing free; the ceiling catches a stray extra digit, which is far likelier
 *  than a genuine six-figure price. */
const MIN_PESEWAS = 1;
const MAX_PESEWAS = 10_000_000;

/** Cached so the checkout screen isn't a database round-trip per render.
 *  Cleared by updatePrices, which is the only thing that can change them —
 *  note this is per-process, so a multi-instance deploy would need the TTL
 *  dropped to seconds or a shared cache instead. */
let cache = null;

function envPrice(key) {
  const { env, fallback } = PRICE_KEYS[key];
  return parseInt(process.env[env], 10) || fallback;
}

class PricingService {
  /** Every plan price in pesewas, admin-set where present, env otherwise. */
  async getPrices() {
    if (cache) return cache;

    const rows = await AppSetting.findAll({
      where: { key: Object.keys(PRICE_KEYS).map((k) => `${SETTING_PREFIX}${k}`) },
      attributes: ['key', 'value'],
    });
    const stored = new Map(rows.map((r) => [r.key.slice(SETTING_PREFIX.length), parseInt(r.value, 10)]));

    const prices = {};
    for (const key of Object.keys(PRICE_KEYS)) {
      const value = stored.get(key);
      // A stored value that somehow isn't a sane integer is ignored rather
      // than trusted — falling back to env beats charging GH₵0 or NaN.
      prices[key] = Number.isInteger(value) && value >= MIN_PESEWAS && value <= MAX_PESEWAS ? value : envPrice(key);
    }

    cache = prices;
    return prices;
  }

  /** What each price would be if nothing had ever been edited — shown beside
   *  the inputs so an admin can see what they've changed and put it back. */
  getDefaults() {
    const defaults = {};
    for (const key of Object.keys(PRICE_KEYS)) defaults[key] = envPrice(key);
    return defaults;
  }

  /**
   * Writes one or more prices. Partial updates are fine — only the keys given
   * are touched. Validates everything before writing anything, so a bad
   * figure in one field can't leave half the price list changed.
   */
  async updatePrices(updates, updatedByUserId) {
    const entries = Object.entries(updates ?? {}).filter(([, v]) => v !== undefined && v !== null && v !== '');
    if (entries.length === 0) {
      throw Object.assign(new Error('No prices to update'), { status: 400 });
    }

    const validated = [];
    for (const [key, raw] of entries) {
      if (!PRICE_KEYS[key]) {
        // Point a caller at the right place rather than silently storing a
        // setting nothing reads. This is the failure the plan keys used to
        // cause: the write succeeded and the charge never changed.
        if (await SubscriptionPlan.findByPk(key)) {
          throw Object.assign(
            new Error(`"${key}" is a subscription plan — change its price on the plan itself, not here`),
            { status: 400 }
          );
        }
        throw Object.assign(new Error(`Unknown price "${key}"`), { status: 400 });
      }
      const value = Number(raw);
      if (!Number.isInteger(value) || value < MIN_PESEWAS || value > MAX_PESEWAS) {
        throw Object.assign(new Error(`${key} must be a whole amount between GH₵0.01 and GH₵100,000`), { status: 400 });
      }
      validated.push([key, value]);
    }

    for (const [key, value] of validated) {
      await AppSetting.upsert({
        key: `${SETTING_PREFIX}${key}`,
        value: String(value),
        updatedByUserId: updatedByUserId ?? null,
      });
    }

    cache = null;
    return this.getPrices();
  }

  /** Puts a price back on its env default by deleting the stored override. */
  async resetPrice(key) {
    if (!PRICE_KEYS[key]) {
      if (await SubscriptionPlan.findByPk(key)) {
        throw Object.assign(
          new Error(`"${key}" is a subscription plan — change its price on the plan itself, not here`),
          { status: 400 }
        );
      }
      throw Object.assign(new Error(`Unknown price "${key}"`), { status: 400 });
    }
    await AppSetting.destroy({ where: { key: `${SETTING_PREFIX}${key}` } });
    cache = null;
    return this.getPrices();
  }

  /** Test seam — the cache is process-wide, so anything that writes settings
   *  outside updatePrices has to say so. */
  clearCache() {
    cache = null;
  }
}

module.exports = new PricingService();
module.exports.PRICE_KEYS = PRICE_KEYS;
