const router = require('express').Router();
const { authenticate, authorize } = require('../middleware/auth');
const paymentService = require('../services/paymentService');
const paystackClient = require('../services/paystackClient');

const PRIVILEGED_ROLES = ['instructor', 'admin'];

/** Resolves which user's unlocked modules a read should return: the caller
 *  themselves, or — only for an instructor/admin — another student named via
 *  ?studentId=. Same pattern progress.js uses for its own reads. */
function resolveTargetUserId(req) {
  const { studentId } = req.query;
  if (!studentId || studentId === req.user.id) return req.user.id;
  if (!PRIVILEGED_ROLES.includes(req.user.role)) {
    throw Object.assign(new Error('Forbidden'), { status: 403 });
  }
  return studentId;
}

// Admin payments ledger — every transaction across every student, filterable
// by student/module/status/date range. Instructor/admin only; a student
// asking about their own payments goes through /unlocked-modules instead,
// which deliberately exposes nothing about amounts or other students.
router.get('/', authenticate, authorize('instructor', 'admin'), async (req, res, next) => {
  try {
    const { studentId, moduleId, status, from, to } = req.query;
    const payments = await paymentService.listPayments({ studentId, moduleId, status, from, to });
    res.json(payments);
  } catch (err) {
    next(err);
  }
});

// Records a payment collected outside Paystack and unlocks the student
// straight away. Instructor/admin only — a student has no way to reach this,
// which is the whole reason the amount can be overridden here and nowhere else.
router.post('/manual', authenticate, authorize('instructor', 'admin'), async (req, res, next) => {
  try {
    const { userId, kind, moduleId, moduleIds, amountPesewas, note } = req.body;
    const result = await paymentService.recordManualPayment(req.user.id, {
      userId,
      kind,
      moduleId,
      moduleIds,
      amountPesewas,
      note,
    });
    res.status(201).json(result);
  } catch (err) {
    next(err);
  }
});

router.get('/unlocked-modules', authenticate, async (req, res, next) => {
  try {
    // Grace included: a just-lapsed subscriber should still see their modules
    // as openable, since the read-only window is part of what they bought.
    const moduleIds = await paymentService.getUnlockedModuleIds(resolveTargetUserId(req), { includeGrace: true });
    res.json({ moduleIds });
  } catch (err) {
    next(err);
  }
});

// Every plan and its price in one call, so the checkout screen can show all
// of them at once instead of one round-trip per tier.
router.get('/plans', authenticate, async (req, res, next) => {
  try {
    res.json(await paymentService.listPlans());
  } catch (err) {
    next(err);
  }
});

// Live subscription state (active / grace / expired / none) for renewal
// banners. Deliberately not part of the user response, which is only as
// fresh as the last login — this changes with the clock, not with a write.
router.get('/subscription', authenticate, async (req, res, next) => {
  try {
    res.json(await paymentService.getSubscriptionStatus(resolveTargetUserId(req)));
  } catch (err) {
    next(err);
  }
});

router.post('/initialize', authenticate, async (req, res, next) => {
  try {
    const { kind, moduleId, moduleIds } = req.body;
    const result = await paymentService.initializePayment(req.user.id, { kind, moduleId, moduleIds });
    res.json(result);
  } catch (err) {
    next(err);
  }
});

router.post('/verify', authenticate, async (req, res, next) => {
  try {
    const { reference } = req.body;
    if (!reference || typeof reference !== 'string') {
      return res.status(400).json({ message: 'reference is required' });
    }
    const result = await paymentService.verifyAndRecordPayment(reference, { expectedUserId: req.user.id });
    res.json(result);
  } catch (err) {
    next(err);
  }
});

// Mobile money (MTN / Telecel / AirtelTigo) — a different Paystack API
// (Charge, not Inline) with its own status flow; see paymentService for details.
router.post('/mobile-money/initiate', authenticate, async (req, res, next) => {
  try {
    const { phone, provider, kind, moduleId, moduleIds } = req.body;
    const result = await paymentService.initiateMobileMoneyCharge(req.user.id, req.user.email, { phone, provider, kind, moduleId, moduleIds });
    res.json(result);
  } catch (err) {
    next(err);
  }
});

router.post('/mobile-money/submit-otp', authenticate, async (req, res, next) => {
  try {
    const { reference, otp } = req.body;
    if (!reference || typeof reference !== 'string') {
      return res.status(400).json({ message: 'reference is required' });
    }
    const result = await paymentService.submitMobileMoneyOtp(reference, otp, { expectedUserId: req.user.id });
    res.json(result);
  } catch (err) {
    next(err);
  }
});

// Paystack calls this server-to-server — no JWT, trusted only via the signed
// body. Mounted ahead of the global express.json() in server.js so `req.body`
// here is the *raw* Buffer the signature was computed over.
router.post('/webhook', async (req, res, next) => {
  try {
    const signature = req.headers['x-paystack-signature'];
    if (!paystackClient.isValidWebhookSignature(req.body, signature)) {
      return res.status(401).json({ message: 'Invalid signature' });
    }

    const event = JSON.parse(req.body.toString('utf8'));
    if (event.event === 'charge.success' && event.data?.reference) {
      // A genuinely failed/mismatched verification isn't something a Paystack
      // retry would fix — acknowledge receipt either way so it doesn't keep
      // resending; only a truly unexpected error surfaces to the handler below.
      try {
        await paymentService.verifyAndRecordPayment(event.data.reference, {});
      } catch (err) {
        console.error('Webhook verification failed:', err.message);
      }
    }
    res.status(200).json({ received: true });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
