/**
 * BillDesk — Express + MongoDB Backend  v4
 * ─────────────────────────────────────────
 * New in v4:
 *   • Subscription system with 3-month free trial (90 days)
 *   • Razorpay payment integration — ₹399/month · ₹3,999/year
 *   • Premium feature gating via requireActiveSubscription middleware
 *   • Inline subscription logic: schemas, service fns, middleware, routes
 *
 * npm install express mongoose bcryptjs jsonwebtoken multer cors dotenv \
 *             nodemailer crypto razorpay
 *
 * Required .env keys:
 *   RAZORPAY_KEY_ID          rzp_live_xxxxx
 *   RAZORPAY_KEY_SECRET      your_key_secret
 *   RAZORPAY_WEBHOOK_SECRET  your_webhook_secret  (optional — falls back to KEY_SECRET)
 */

require("dotenv").config();
const express      = require("express");
const mongoose     = require("mongoose");
const bcrypt       = require("bcryptjs");
const jwt          = require("jsonwebtoken");
const cors         = require("cors");
const multer       = require("multer");
const path         = require("path");
const fs           = require("fs");
const crypto       = require("crypto");
const nodemailer   = require("nodemailer");
const Razorpay     = require("razorpay");
const app    = express();
const PORT   = process.env.PORT   || 4000;
const JWT    = process.env.JWT_SECRET || "billdesk_dev_secret_change_me";

// ── Razorpay ─────────────────────────────────────────────────────────
const razorpay = new Razorpay({
  key_id:     process.env.RAZORPAY_KEY_ID     || "",
  key_secret: process.env.RAZORPAY_KEY_SECRET || "",
});

// ── Middleware ──────────────────────────────────────────────────────
// Webhook route needs raw body — mount before express.json()
app.use("/api/subscription/webhook", express.raw({ type: "application/json" }));
//app.use(cors({ origin: "*", credentials: true }));
app.use(cors({
  origin: process.env.FRONTEND_URL || "http://localhost:3000",
  credentials: true,
}));
app.use(express.json({ limit: "10mb" }));
app.use("/uploads", express.static(path.join(__dirname, "uploads")));
if (!fs.existsSync("uploads")) fs.mkdirSync("uploads");

// ── MongoDB ─────────────────────────────────────────────────────────
mongoose.connect(process.env.MONGO_URI || "mongodb://localhost:27017/billdesk")
  .then(() => console.log("✅  MongoDB connected"))
  .catch(err => { console.error("❌  MongoDB:", err.message); process.exit(1); });

// ── Nodemailer transporter ──────────────────────────────────────────
const transporter = nodemailer.createTransport({
  host:   process.env.SMTP_HOST || "smtp.gmail.com",
  port:   parseInt(process.env.SMTP_PORT || "587"),
  secure: process.env.SMTP_SECURE === "true",
  auth: {
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASS,
  },
});

// ── Mongoose Schemas ────────────────────────────────────────────────
const UserSchema = new mongoose.Schema({
  username:        { type: String, required: true, unique: true, lowercase: true, trim: true },
  password:        { type: String },
  email:           { type: String, required: true, unique: true, lowercase: true, trim: true },
  phone:           { type: String, default: "" },
  googleId:        { type: String, default: "", index: true },
  authProvider:    { type: String, enum: ["local","google"], default: "local" },
  resetToken:      { type: String, default: "" },
  resetExpires:    { type: Date },
  shop: {
    name:    { type: String, default: "" },
    tagline: { type: String, default: "" },
    phone:   { type: String, default: "" },
    email:   { type: String, default: "" },
    address: { type: String, default: "" },
    gstin:   { type: String, default: "" },
    logo:    { type: String, default: "" },
  },
}, { timestamps: true });

UserSchema.index({ email: 1 }, { unique: true });

// ── v3: Product schema adds costPrice + taxInclusion ─────────────────
const ProductSchema = new mongoose.Schema({
  owner:             { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  name:              { type: String, required: true },
  hsn:               { type: String, default: "" },
  unit:              { type: String, default: "pcs" },
  // rate = the selling price as entered by owner (meaning depends on taxInclusion)
  rate:              { type: Number, required: true },
  // costPrice = what the shop owner paid (for profit calculation)
  costPrice:         { type: Number, default: 0 },
  gstApplicable:     { type: Boolean, default: true },
  gstRate:           { type: Number, default: 18 },
  // taxInclusion: "exclusive" → customer pays rate + GST on top
  //               "inclusive" → rate already contains GST; base = rate / (1 + gstRate/100)
  taxInclusion:      { type: String, enum: ["exclusive","inclusive"], default: "exclusive" },
  trackInventory:    { type: Boolean, default: true },
  lowStockThreshold: { type: Number, default: 5 },
}, { timestamps: true });

const StockLedgerSchema = new mongoose.Schema({
  owner:     { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  productId: { type: mongoose.Schema.Types.ObjectId, ref: "Product", required: true },
  type:      { type: String, enum: ["in","out"], required: true },
  qty:       { type: Number, required: true },
  note:      { type: String, default: "" },
  source:    { type: String, enum: ["manual","invoice"], default: "manual" },
  invoiceId: { type: String, default: "" },
}, { timestamps: true });

const InvoiceItemSchema = new mongoose.Schema({
  productId:     String,
  name:          String,
  unit:          String,
  rate:          Number,
  qty:           Number,
  gstApplicable: Boolean,
  gstRate:       Number,
  trackInventory:Boolean,
  // v3: store cost price at time of invoice for profit calculation
  costPrice:     { type: Number, default: 0 },
  taxInclusion:  { type: String, enum: ["exclusive","inclusive"], default: "exclusive" },
});

// ── Payment entry sub-schema (for partial payment tracking) ──────────────────
const PaymentEntrySchema = new mongoose.Schema({
  amount:    { type: Number, required: true },
  date:      { type: String, required: true },  // YYYY-MM-DD
  note:      { type: String, default: "" },
  recordedAt:{ type: Date,   default: Date.now },
});

const InvoiceSchema = new mongoose.Schema({
  owner:       { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  invoiceNo:   { type: String, required: true },
  date:        String,
  customer:    { name: String, phone: String, address: String },
  items:       [InvoiceItemSchema],
  subtotal:    Number,
  gstTotal:    Number,
  discount:    { type: Number, default: 0 },
  discountType:{ type: String, enum: ["flat","percent"], default: "flat" },
  total:       Number,
  // ── Payment tracking (v5) ────────────────────────────────────────────────
  amountPaid:    { type: Number, default: 0 },
  paymentStatus: { type: String, enum: ["unpaid","partial","paid"], default: "unpaid" },
  payments:      { type: [PaymentEntrySchema], default: [] },
}, { timestamps: true });

const User        = mongoose.model("User",        UserSchema);
const Product     = mongoose.model("Product",     ProductSchema);
const StockLedger = mongoose.model("StockLedger", StockLedgerSchema);
const Invoice     = mongoose.model("Invoice",     InvoiceSchema);

// ═══════════════════════════════════════════════════════════════════
// SUBSCRIPTION — Plans, Schemas, Service Functions, Middleware
// ═══════════════════════════════════════════════════════════════════

// ── Plans ─────────────────────────────────────────────────────────────────────
const PLANS = {
  monthly: { label: "Monthly", price: 39900,  durationDays: 30,  currency: "INR" },
  yearly:  { label: "Yearly",  price: 399900, durationDays: 365, currency: "INR" },
};
const TRIAL_DAYS = 90; // 3 months

// ── Subscription schema ───────────────────────────────────────────────────────
// One document per user. Tracks trial window + paid window independently.
const SubscriptionSchema = new mongoose.Schema({
  userId:         { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, unique: true },
  trialStart:     { type: Date, required: true },
  trialEnd:       { type: Date, required: true },
  plan:           { type: String, enum: ["monthly", "yearly", null], default: null },
  paidStart:      { type: Date, default: null },
  paidEnd:        { type: Date, default: null },
  status:         { type: String, enum: ["trialing","active","expired","cancelled"], default: "trialing" },
  pendingOrderId: { type: String, default: null }, // Razorpay order currently open
  lastPaymentAt:  { type: Date,   default: null },
  // ── Pending plan change: the NEW plan paid-for but not yet active ─────────
  // Activated automatically once current plan (trial/paid) expires.
  pendingPlan:       { type: String, enum: ["monthly","yearly",null], default: null },
  pendingPlanStart:  { type: Date, default: null },  // when the pending plan will activate
  pendingPlanEnd:    { type: Date, default: null },  // when it will expire
  pendingPaidAt:     { type: Date, default: null },  // when the payment for pending plan was made
}, { timestamps: true });

// ── PlanChangeHistory schema ──────────────────────────────────────────────────
// Audit log for every plan switch. Never deleted.
const PlanChangeHistorySchema = new mongoose.Schema({
  userId:        { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  fromPlan:      { type: String, default: null },
  toPlan:        { type: String, required: true },
  changeType:    { type: String, enum: ["new","switch","renewal"], default: "new" },
  activatedAt:   { type: Date, required: true },   // when new plan goes live
  expiresAt:     { type: Date, required: true },
  scheduledAt:   { type: Date, default: null },    // set if activated via scheduler
  razorpayOrderId: { type: String, default: null },
}, { timestamps: true });

// ── PaymentRecord schema ──────────────────────────────────────────────────────
// Immutable record per payment attempt — razorpayOrderId is the idempotency key.
const PaymentRecordSchema = new mongoose.Schema({
  userId:            { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  razorpayOrderId:   { type: String, required: true, unique: true },
  razorpayPaymentId: { type: String, default: null },
  razorpaySignature: { type: String, default: null },
  plan:              { type: String, enum: ["monthly","yearly"], required: true },
  amountPaise:       { type: Number, required: true },
  status:            { type: String, enum: ["created","paid","failed","refunded"], default: "created" },
  failureReason:     { type: String, default: null },
  activatedSubStart: { type: Date,   default: null },
  activatedSubEnd:   { type: Date,   default: null },
  webhookVerified:   { type: Boolean, default: false },
}, { timestamps: true });

const Subscription      = mongoose.model("Subscription",      SubscriptionSchema);
const PaymentRecord     = mongoose.model("PaymentRecord",     PaymentRecordSchema);
const PlanChangeHistory = mongoose.model("PlanChangeHistory", PlanChangeHistorySchema);

// ── computeAccess(sub) ────────────────────────────────────────────────────────
// Pure function — single source of truth for feature gating.
// Returns a descriptor that drives both API responses and the middleware.
function computeAccess(sub) {
  const now = new Date();
  if (!sub) return { hasAccess: false, status: "no_subscription", trialDaysLeft: 0 };

  const inTrial       = now >= sub.trialStart && now <= sub.trialEnd;
  const trialDaysLeft = inTrial ? Math.ceil((sub.trialEnd - now) / 86400000) : 0;

  const pending = sub.pendingPlan ? {
    pendingPlan:      sub.pendingPlan,
    pendingPlanStart: sub.pendingPlanStart,
    pendingPlanEnd:   sub.pendingPlanEnd,
  } : {};

  if (inTrial) {
    return { hasAccess: true, status: "trialing", trialDaysLeft, trialEnd: sub.trialEnd,
             plan: sub.plan, paidEnd: sub.paidEnd, ...pending };
  }
  if (sub.paidEnd && now <= sub.paidEnd) {
    return { hasAccess: true, status: "active", trialDaysLeft: 0, plan: sub.plan,
             paidEnd: sub.paidEnd, paidDaysLeft: Math.ceil((sub.paidEnd - now) / 86400000), ...pending };
  }
  return { hasAccess: false, status: "expired", trialDaysLeft: 0,
           plan: sub.plan, paidEnd: sub.paidEnd, ...pending };
}

// ── createTrialSubscription(userId) ──────────────────────────────────────────
// Called on registration (local + Google). Upsert-safe.
async function createTrialSubscription(userId) {
  const now      = new Date();
  const trialEnd = new Date(now.getTime() + TRIAL_DAYS * 86400000);
  return Subscription.findOneAndUpdate(
    { userId },
    { $setOnInsert: { userId, trialStart: now, trialEnd, status: "trialing" } },
    { upsert: true, new: true }
  );
}

// ── getSubscriptionStatus(userId) ────────────────────────────────────────────
// Returns live access descriptor, syncing DB status if it has drifted.
async function getSubscriptionStatus(userId) {
  const sub    = await Subscription.findOne({ userId });
  const access = computeAccess(sub);

  if (sub) {
    const expected =
      access.status === "trialing" ? "trialing" :
      access.status === "active"   ? "active"   : "expired";
    if (sub.status !== expected) { sub.status = expected; await sub.save(); }
  }

  return { ...access, subscription: sub };
}

// ── createPaymentOrder(userId, plan, razorpay) ────────────────────────────────
// Creates a Razorpay order and a PaymentRecord stub.
async function createPaymentOrder(userId, plan, razorpayInstance) {
  if (!PLANS[plan]) throw new Error(`Unknown plan: ${plan}`);

  // Guard: ensure Razorpay keys are configured
  if (!process.env.RAZORPAY_KEY_ID || !process.env.RAZORPAY_KEY_SECRET) {
    throw new Error("Payment gateway is not configured. Please contact support.");
  }

  const sub = await Subscription.findOne({ userId });
  if (!sub) throw new Error("No subscription record found. Please log in again.");

  const planInfo = PLANS[plan];
  const now      = new Date();

  // If trial is still active, paid sub starts right after it ends
  const trialActive = now <= sub.trialEnd;
  const paidStart   = trialActive ? sub.trialEnd : now;

  const receipt = `bd_${userId.toString().slice(-8)}_${plan}_${Date.now()}`.slice(0, 40);

  const order = await razorpayInstance.orders.create({
    amount:   planInfo.price,
    currency: planInfo.currency,
    receipt,
    notes: { userId: userId.toString(), plan, paidStart: paidStart.toISOString() },
  });

  sub.pendingOrderId = order.id;
  await sub.save();

  await PaymentRecord.create({
    userId,
    razorpayOrderId: order.id,
    plan,
    amountPaise: planInfo.price,
    status: "created",
  });

  return { orderId: order.id, amount: planInfo.price, currency: planInfo.currency,
           keyId: process.env.RAZORPAY_KEY_ID, paidStart };
}

// ── verifyAndActivatePayment(payload) ────────────────────────────────────────
// Called after Razorpay checkout. Verifies HMAC, activates sub, idempotent.
// Handles 3 cases:
//   1. New subscriber (no active plan) → activate immediately
//   2. Trial user → queue plan to start after trial
//   3. Active paid user switching plans → store as pending, activate after current plan ends
async function verifyAndActivatePayment({ razorpay_order_id, razorpay_payment_id, razorpay_signature, userId }) {
  const record = await PaymentRecord.findOne({ razorpayOrderId: razorpay_order_id });
  if (!record) throw new Error("Payment order not found. Contact support.");

  // Already processed → idempotent return
  if (record.status === "paid") {
    return { alreadyProcessed: true, paidStart: record.activatedSubStart,
             paidEnd: record.activatedSubEnd, plan: record.plan };
  }

  // Verify HMAC-SHA256 signature
  const expected = crypto
    .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
    .update(`${razorpay_order_id}|${razorpay_payment_id}`)
    .digest("hex");

  if (expected !== razorpay_signature) {
    await PaymentRecord.findOneAndUpdate(
      { razorpayOrderId: razorpay_order_id },
      { status: "failed", failureReason: "Signature mismatch", razorpayPaymentId: razorpay_payment_id }
    );
    throw new Error("Payment verification failed. Please contact support.");
  }

  // Activate subscription
  const sub      = await Subscription.findOne({ userId });
  if (!sub) throw new Error("Subscription record not found.");

  const planInfo    = PLANS[record.plan];
  const now         = new Date();
  const trialActive = now <= sub.trialEnd;
  const paidActive  = sub.paidEnd && now <= sub.paidEnd && !trialActive;

  let paidStart, paidEnd, isPendingPlanSwitch, scheduledPendingActivation;

  if (paidActive && sub.plan && sub.plan !== record.plan) {
    // ── Case 3: Active paid user switching to a different plan ────────────────
    // The new plan is stored as "pending" and will activate when the current plan expires.
    isPendingPlanSwitch = true;
    paidStart = new Date(sub.paidEnd.getTime() + 1000); // starts 1s after current plan ends
    paidEnd   = new Date(paidStart.getTime() + planInfo.durationDays * 86400000);

    sub.pendingPlan      = record.plan;
    sub.pendingPlanStart = paidStart;
    sub.pendingPlanEnd   = paidEnd;
    sub.pendingPaidAt    = now;
    sub.pendingOrderId   = null;
    sub.lastPaymentAt    = now;
    await sub.save();

    scheduledPendingActivation = true;
  } else if (paidActive && sub.plan === record.plan) {
    // ── Case 3b: Renewing the same plan — extend from current paidEnd ─────────
    isPendingPlanSwitch = false;
    paidStart = new Date(sub.paidEnd.getTime() + 1000);
    paidEnd   = new Date(paidStart.getTime() + planInfo.durationDays * 86400000);

    sub.pendingPlan      = record.plan;
    sub.pendingPlanStart = paidStart;
    sub.pendingPlanEnd   = paidEnd;
    sub.pendingPaidAt    = now;
    sub.pendingOrderId   = null;
    sub.lastPaymentAt    = now;
    await sub.save();

    scheduledPendingActivation = true;
  } else {
    // ── Case 1 & 2: No active paid plan OR only in trial ─────────────────────
    isPendingPlanSwitch = false;
    paidStart = trialActive ? new Date(sub.trialEnd.getTime() + 1000) : now;
    paidEnd   = new Date(paidStart.getTime() + planInfo.durationDays * 86400000);

    sub.plan           = record.plan;
    sub.paidStart      = paidStart;
    sub.paidEnd        = paidEnd;
    sub.pendingOrderId = null;
    sub.lastPaymentAt  = now;
    sub.status         = trialActive ? "trialing" : "active";
    // Clear any stale pending plan
    sub.pendingPlan = null; sub.pendingPlanStart = null;
    sub.pendingPlanEnd = null; sub.pendingPaidAt = null;
    await sub.save();

    scheduledPendingActivation = false;
  }

  // Record plan change history
  await PlanChangeHistory.create({
    userId,
    fromPlan:        sub.plan || null,
    toPlan:          record.plan,
    changeType:      (!sub.plan || sub.plan === record.plan) ? "renewal" : "switch",
    activatedAt:     paidStart,
    expiresAt:       paidEnd,
    razorpayOrderId: razorpay_order_id,
  });

  await PaymentRecord.findOneAndUpdate(
    { razorpayOrderId: razorpay_order_id },
    { status: "paid", razorpayPaymentId: razorpay_payment_id,
      razorpaySignature: razorpay_signature,
      activatedSubStart: paidStart, activatedSubEnd: paidEnd }
  );

  return {
    alreadyProcessed: false,
    paidStart,
    paidEnd,
    plan: record.plan,
    trialStillActive: trialActive,
    isPendingPlanSwitch: scheduledPendingActivation,
  };
}

// ── handleWebhook(rawBody, signature, secret) ─────────────────────────────────
// Processes Razorpay webhook events with HMAC verification + idempotency.
async function handleWebhook(rawBody, signature, secret) {
  const expected = crypto.createHmac("sha256", secret).update(rawBody).digest("hex");
  if (expected !== signature) throw new Error("Invalid webhook signature");

  const event   = JSON.parse(rawBody);
  const entity  = event.payload?.payment?.entity || event.payload?.order?.entity;
  const orderId = entity?.order_id || entity?.id;
  if (!orderId) return { processed: false, event: event.event };

  const record = await PaymentRecord.findOne({ razorpayOrderId: orderId });
  if (!record)  return { processed: false, event: event.event, reason: "order_not_found" };

  if (event.event === "payment.captured" || event.event === "order.paid") {
    if (record.status === "paid") return { processed: true, event: event.event, alreadyDone: true };

    const sub = await Subscription.findOne({ userId: record.userId });
    if (!sub)  return { processed: false, event: event.event, reason: "no_subscription" };

    const now         = new Date();
    const trialActive = now <= sub.trialEnd;
    const paidActive  = sub.paidEnd && now <= sub.paidEnd && !trialActive;
    const planInfo    = PLANS[record.plan];

    let paidStart, paidEnd;

    if (paidActive) {
      // Store as pending plan — activates after current plan ends
      paidStart = new Date(sub.paidEnd.getTime() + 1000);
      paidEnd   = new Date(paidStart.getTime() + planInfo.durationDays * 86400000);
      sub.pendingPlan      = record.plan;
      sub.pendingPlanStart = paidStart;
      sub.pendingPlanEnd   = paidEnd;
      sub.pendingPaidAt    = now;
    } else {
      paidStart = trialActive ? new Date(sub.trialEnd.getTime() + 1000) : now;
      paidEnd   = new Date(paidStart.getTime() + planInfo.durationDays * 86400000);
      sub.plan = record.plan; sub.paidStart = paidStart; sub.paidEnd = paidEnd;
      sub.status = trialActive ? "trialing" : "active";
      sub.pendingPlan = null; sub.pendingPlanStart = null;
      sub.pendingPlanEnd = null; sub.pendingPaidAt = null;
    }

    sub.pendingOrderId = null; sub.lastPaymentAt = now;
    await sub.save();

    await PaymentRecord.findOneAndUpdate(
      { razorpayOrderId: orderId },
      { status: "paid", razorpayPaymentId: entity?.id || entity?.payment_id,
        webhookVerified: true, activatedSubStart: paidStart, activatedSubEnd: paidEnd }
    );
    return { processed: true, event: event.event };
  }

  if (event.event === "payment.failed") {
    await PaymentRecord.findOneAndUpdate(
      { razorpayOrderId: orderId },
      { status: "failed", razorpayPaymentId: entity?.id,
        failureReason: entity?.error_description || "Payment failed", webhookVerified: true }
    );
    return { processed: true, event: event.event };
  }

  return { processed: false, event: event.event, reason: "unhandled_event" };
}

// ── activatePendingPlans() ────────────────────────────────────────────────────
// Runs on a schedule. Finds all subscriptions where:
//   • pendingPlan is set AND pendingPlanStart <= now
// Then promotes the pending plan to the active plan.
async function activatePendingPlans() {
  const now = new Date();
  const due = await Subscription.find({
    pendingPlan:      { $ne: null },
    pendingPlanStart: { $lte: now },
  });

  for (const sub of due) {
    try {
      const prevPlan = sub.plan;
      sub.plan           = sub.pendingPlan;
      sub.paidStart      = sub.pendingPlanStart;
      sub.paidEnd        = sub.pendingPlanEnd;
      sub.status         = "active";
      sub.pendingPlan    = null;
      sub.pendingPlanStart = null;
      sub.pendingPlanEnd   = null;
      sub.pendingPaidAt    = null;
      await sub.save();

      // Record activation in history
      await PlanChangeHistory.create({
        userId:      sub.userId,
        fromPlan:    prevPlan,
        toPlan:      sub.plan,
        changeType:  "switch",
        activatedAt: sub.paidStart,
        expiresAt:   sub.paidEnd,
        scheduledAt: now,
      });

      console.log(`✅  Activated pending ${sub.plan} plan for userId ${sub.userId}`);
    } catch (e) {
      console.error(`❌  Failed to activate pending plan for ${sub.userId}:`, e.message);
    }
  }
}

// Run pending plan activator every hour
setInterval(activatePendingPlans, 60 * 60 * 1000);
// Also run once on startup (after a short delay to let Mongoose connect)
setTimeout(activatePendingPlans, 5000);

// ── requireActiveSubscription — Express middleware ────────────────────────────
// Attach to any premium route. Returns HTTP 402 with structured error if no access.
function requireActiveSubscription(req, res, next) {
  getSubscriptionStatus(req.userId)
    .then(access => {
      req.subscriptionAccess = access;
      if (!access.hasAccess) {
        return res.status(402).json({
          error:   "Subscription required",
          code:    "SUBSCRIPTION_EXPIRED",
          status:  access.status,
          message: access.status === "expired"
            ? "Your free trial has ended. Please subscribe to continue."
            : "No active subscription.",
        });
      }
      next();
    })
    .catch(err => res.status(500).json({ error: err.message }));
}

// ── Helpers ─────────────────────────────────────────────────────────
function makeToken(id) {
  return jwt.sign({ id }, JWT, { expiresIn: "30d" });
}
function safeUser(u) {
  return { id: u._id, username: u.username, email: u.email, phone: u.phone, authProvider: u.authProvider, shop: u.shop };
}

/**
 * Given an invoice item, return:
 *   baseAmount  = pre-tax revenue
 *   gstAmount   = tax collected
 *   totalAmount = what customer pays (for this item, before invoice-level discount)
 *   cost        = cost of goods for this item
 *   profit      = baseAmount - cost
 */
function calcItemFinancials(item) {
  const qty       = item.qty  || 0;
  const rate      = item.rate || 0;
  const gstRate   = item.gstApplicable ? (item.gstRate || 0) : 0;
  const inclusive = item.taxInclusion === "inclusive";
  const costPrice = item.costPrice || 0;

  let baseAmount, gstAmount, totalAmount;

  if (inclusive && item.gstApplicable) {
    // rate already includes tax
    const factor = 1 + gstRate / 100;
    baseAmount   = (rate / factor) * qty;
    gstAmount    = rate * qty - baseAmount;
    totalAmount  = rate * qty;
  } else {
    baseAmount   = rate * qty;
    gstAmount    = item.gstApplicable ? baseAmount * gstRate / 100 : 0;
    totalAmount  = baseAmount + gstAmount;
  }

  const cost   = costPrice * qty;
  const profit = baseAmount - cost;

  return { baseAmount, gstAmount, totalAmount, cost, profit };
}

/**
 * Get date range bounds for a period string
 */
function getPeriodRange(period) {
  const now   = new Date();
  const y     = now.getFullYear();
  const m     = now.getMonth(); // 0-indexed

  switch (period) {
    case "this_month":
      return { start: new Date(y, m, 1), end: new Date(y, m + 1, 0, 23, 59, 59) };
    case "last_month": {
      const lm = m === 0 ? 11 : m - 1;
      const ly = m === 0 ? y - 1 : y;
      return { start: new Date(ly, lm, 1), end: new Date(ly, lm + 1, 0, 23, 59, 59) };
    }
    case "this_year":
      return { start: new Date(y, 0, 1), end: new Date(y, 11, 31, 23, 59, 59) };
    case "last_year":
      return { start: new Date(y - 1, 0, 1), end: new Date(y - 1, 11, 31, 23, 59, 59) };
    case "last_7_days":
      return { start: new Date(Date.now() - 7 * 86400000), end: now };
    case "last_30_days":
      return { start: new Date(Date.now() - 30 * 86400000), end: now };
    default:
      // default: last 30 days
      return { start: new Date(Date.now() - 30 * 86400000), end: now };
  }
}

// ── Auth middleware ──────────────────────────────────────────────────
function auth(req, res, next) {
  const h = req.headers.authorization;
  if (!h) return res.status(401).json({ error: "No token" });
  try { req.userId = jwt.verify(h.replace("Bearer ", ""), JWT).id; next(); }
  catch { res.status(401).json({ error: "Invalid token" }); }
}

// ── Multer (logo upload) ─────────────────────────────────────────────
const storage = multer.diskStorage({
  destination: "uploads/",
  filename: (req, file, cb) => cb(null, `${req.userId}_logo${path.extname(file.originalname)}`),
});
const upload = multer({ storage, limits: { fileSize: 2 * 1024 * 1024 } });

// ═══════════════════════════════════════════════════════════════════
// AUTH ROUTES
// ═══════════════════════════════════════════════════════════════════

/**
 * GET /api/auth/check-username?username=xyz
 * Real-time username availability check during registration.
 * Returns { available: true|false }
 */
app.get("/api/auth/check-username", async (req, res) => {
  try {
    const username = (req.query.username || "").toLowerCase().trim();
    if (!username || username.length < 3)
      return res.status(400).json({ error: "Username must be at least 3 characters" });

    const existing = await User.findOne({ username });
    res.json({ available: !existing });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post("/api/register", async (req, res) => {
  try {
    const { username, password, email, phone, shop } = req.body;

    if (!username?.trim())  return res.status(400).json({ error: "Username is required" });
    if (!password?.trim())  return res.status(400).json({ error: "Password is required" });
    if (!email?.trim())     return res.status(400).json({ error: "Email is required" });

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
      return res.status(400).json({ error: "Invalid email format" });

    const hashed = await bcrypt.hash(password, 10);
    const user   = await User.create({ username: username.toLowerCase().trim(), password: hashed, email: email.toLowerCase().trim(), phone: phone||"", shop: shop||{} });

    // ── Create 3-month trial subscription ────────────────────────────
    await createTrialSubscription(user._id);

    res.json({ token: makeToken(user._id), user: safeUser(user) });
  } catch (e) {
    if (e.code === 11000) {
      const field = Object.keys(e.keyPattern||{})[0] || "field";
      return res.status(409).json({ error: `That ${field} is already registered.` });
    }
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/login", async (req, res) => {
  try {
    const { username, password } = req.body;
    if (!username || !password) return res.status(400).json({ error: "Fill all fields" });
    const user = await User.findOne({ username: username.toLowerCase().trim() });
    if (!user || !(await bcrypt.compare(password, user.password || "")))
      return res.status(401).json({ error: "Invalid credentials" });
    res.json({ token: makeToken(user._id), user: safeUser(user) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post("/api/auth/forgot-password", async (req, res) => {
  try {
    const { email } = req.body;
    if (!email) return res.status(400).json({ error: "Email is required" });

    const user = await User.findOne({ email: email.toLowerCase() });
    if (!user) return res.json({ message: "If that email exists, a reset link has been sent." });

    // Legacy Google users who have no password: allow them to set one via reset flow.
    // (They previously used Google login. We let them establish a local password.)
    // No blocking — proceed with reset for all account types.

    const token   = crypto.randomBytes(32).toString("hex");
    const expires = new Date(Date.now() + 60 * 60 * 1000);

    user.resetToken   = token;
    user.resetExpires = expires;
    await user.save();

    const FRONTEND_URL = process.env.FRONTEND_URL || "http://localhost:3000";
    const resetLink    = `${FRONTEND_URL}?resetToken=${token}`;

    if (!process.env.SMTP_USER || !process.env.SMTP_PASS) {
      console.warn("⚠️  SMTP not configured. Reset token (dev only):", token);
      return res.json({ message: "Reset link sent (dev: token in response)", devToken: token });
    }

    await transporter.sendMail({
      from:    `"BillDesk" <${process.env.SMTP_USER}>`,
      to:      user.email,
      subject: "BillDesk — Reset your password",
      html: `
        <div style="font-family:sans-serif;max-width:480px;margin:auto;padding:32px;background:#f9f9f9;border-radius:12px">
          <h2 style="color:#7c6af7">🧾 BillDesk</h2>
          <h3>Reset your password</h3>
          <p>Hi ${user.username}, click below to reset your password.</p>
          <a href="${resetLink}" style="background:#7c6af7;color:#fff;padding:13px 28px;border-radius:8px;text-decoration:none;font-weight:600">Reset Password</a>
          <p style="color:#888;font-size:13px;margin-top:20px">This link expires in 1 hour.</p>
        </div>
      `,
    });

    res.json({ message: "Password reset link sent to your email." });
  } catch (e) {
    res.status(500).json({ error: "Failed to send email. " + e.message });
  }
});

app.post("/api/auth/reset-password", async (req, res) => {
  try {
    const { token, newPassword } = req.body;
    if (!token || !newPassword) return res.status(400).json({ error: "Token and new password required" });
    if (newPassword.length < 6)  return res.status(400).json({ error: "Password must be at least 6 characters" });

    const user = await User.findOne({ resetToken: token, resetExpires: { $gt: new Date() } });
    if (!user) return res.status(400).json({ error: "Reset link is invalid or has expired" });

    user.password     = await bcrypt.hash(newPassword, 10);
    user.resetToken   = "";
    user.resetExpires = undefined;
    // If this was a legacy Google-only account, migrate to local auth so they can now sign in with password
    if (user.authProvider === "google" && !user.password) {
      user.authProvider = "local";
    }
    await user.save();

    res.json({ message: "Password reset successful. You can now sign in with your new password." });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get("/api/auth/validate-reset-token/:token", async (req, res) => {
  const user = await User.findOne({ resetToken: req.params.token, resetExpires: { $gt: new Date() } });
  res.json({ valid: !!user });
});

// ── Shop ──────────────────────────────────────────────────────────────
app.put("/api/shop", auth, async (req, res) => {
  try {
    const user = await User.findByIdAndUpdate(req.userId, { shop: req.body }, { new: true });
    res.json({ shop: user.shop });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post("/api/shop/logo", auth, upload.single("logo"), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: "No file" });
    const logoUrl = `/uploads/${req.file.filename}`;
    await User.findByIdAndUpdate(req.userId, { "shop.logo": logoUrl });
    res.json({ logoUrl });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Products ──────────────────────────────────────────────────────────
// READ operations are always allowed; WRITE operations require active subscription
app.get   ("/api/products",     auth, async (req,res) => { try { res.json(await Product.find({owner:req.userId}).sort({createdAt:-1})); } catch(e){res.status(500).json({error:e.message});} });
app.post  ("/api/products",     auth, requireActiveSubscription, async (req,res) => { try { res.json(await Product.create({...req.body,owner:req.userId})); } catch(e){res.status(500).json({error:e.message});} });
app.put   ("/api/products/:id", auth, requireActiveSubscription, async (req,res) => { try { const p=await Product.findOneAndUpdate({_id:req.params.id,owner:req.userId},req.body,{new:true}); if(!p) return res.status(404).json({error:"Not found"}); res.json(p); } catch(e){res.status(500).json({error:e.message});} });
app.delete("/api/products/:id", auth, requireActiveSubscription, async (req,res) => { try { await Product.findOneAndDelete({_id:req.params.id,owner:req.userId}); await StockLedger.deleteMany({productId:req.params.id,owner:req.userId}); res.json({ok:true}); } catch(e){res.status(500).json({error:e.message});} });

// ── Ledger ────────────────────────────────────────────────────────────
app.get ("/api/ledger", auth, async (req,res) => { try { res.json(await StockLedger.find({owner:req.userId}).sort({createdAt:-1})); } catch(e){res.status(500).json({error:e.message});} });
app.post("/api/ledger", auth, requireActiveSubscription, async (req,res) => { try { res.json(await StockLedger.create({...req.body,owner:req.userId})); } catch(e){res.status(500).json({error:e.message});} });

// ── Invoices ──────────────────────────────────────────────────────────
app.get   ("/api/invoices",     auth, async (req,res) => { try { res.json(await Invoice.find({owner:req.userId}).sort({createdAt:-1})); } catch(e){res.status(500).json({error:e.message});} });
app.delete("/api/invoices/:id", auth, requireActiveSubscription, async (req,res) => { try { await Invoice.findOneAndDelete({_id:req.params.id,owner:req.userId}); res.json({ok:true}); } catch(e){res.status(500).json({error:e.message});} });
app.post  ("/api/invoices", auth, requireActiveSubscription, async (req,res) => {
  try {
    const { invoice, stockDeductions } = req.body;
    const saved = await Invoice.create({...invoice, owner:req.userId});
    if (stockDeductions?.length) await StockLedger.insertMany(stockDeductions.map(d=>({...d,owner:req.userId,source:"invoice",invoiceId:saved.invoiceNo})));
    res.json(saved);
  } catch(e){ res.status(500).json({error:e.message}); }
});

// ═══════════════════════════════════════════════════════════════════
// PAYMENT TRACKING ROUTES  (new in v5)
// ═══════════════════════════════════════════════════════════════════

/**
 * GET /api/invoices/outstanding
 * Returns all invoices where paymentStatus is 'unpaid' or 'partial', sorted oldest first.
 */
app.get("/api/invoices/outstanding", auth, async (req, res) => {
  try {
    const invs = await Invoice.find({
      owner: req.userId,
      paymentStatus: { $in: ["unpaid", "partial"] },
    }).sort({ createdAt: 1 }).lean();
    res.json(invs);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/**
 * POST /api/invoices/:id/payments
 * Record a partial or full payment against an invoice.
 * Body: { amount, date, note }
 */
app.post("/api/invoices/:id/payments", auth, async (req, res) => {
  try {
    const { amount, date, note } = req.body;
    if (!amount || isNaN(amount) || Number(amount) <= 0)
      return res.status(400).json({ error: "Valid payment amount required" });
    if (!date) return res.status(400).json({ error: "Payment date required" });

    const inv = await Invoice.findOne({ _id: req.params.id, owner: req.userId });
    if (!inv) return res.status(404).json({ error: "Invoice not found" });

    inv.payments.push({ amount: Number(amount), date, note: note || "" });
    const totalPaid = inv.payments.reduce((s, p) => s + p.amount, 0);
    inv.amountPaid    = totalPaid;
    inv.paymentStatus = totalPaid <= 0 ? "unpaid" : totalPaid < inv.total ? "partial" : "paid";
    await inv.save();
    res.json(inv);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/**
 * DELETE /api/invoices/:id/payments/:paymentId
 * Remove a specific payment entry and recalculate status.
 */
app.delete("/api/invoices/:id/payments/:paymentId", auth, async (req, res) => {
  try {
    const inv = await Invoice.findOne({ _id: req.params.id, owner: req.userId });
    if (!inv) return res.status(404).json({ error: "Invoice not found" });

    inv.payments = inv.payments.filter(p => p._id.toString() !== req.params.paymentId);
    const totalPaid = inv.payments.reduce((s, p) => s + p.amount, 0);
    inv.amountPaid    = totalPaid;
    inv.paymentStatus = totalPaid <= 0 ? "unpaid" : totalPaid < inv.total ? "partial" : "paid";
    await inv.save();
    res.json(inv);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/**
 * PATCH /api/invoices/:id/settle
 * Mark invoice as fully settled — adds a final payment entry for the remaining balance.
 */
app.patch("/api/invoices/:id/settle", auth, async (req, res) => {
  try {
    const inv = await Invoice.findOne({ _id: req.params.id, owner: req.userId });
    if (!inv) return res.status(404).json({ error: "Invoice not found" });

    const remaining = (inv.total || 0) - (inv.amountPaid || 0);
    if (remaining > 0) {
      inv.payments.push({
        amount: remaining,
        date:   new Date().toISOString().slice(0, 10),
        note:   "Settled in full",
      });
    }
    inv.amountPaid    = inv.total;
    inv.paymentStatus = "paid";
    await inv.save();
    res.json(inv);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ═══════════════════════════════════════════════════════════════════
// ANALYTICS ROUTES  (new in v3)
// ═══════════════════════════════════════════════════════════════════

/**
 * GET /api/analytics/summary?period=last_month|last_year|this_month|this_year|last_30_days|last_7_days
 *
 * Returns:
 *   period        – label
 *   invoiceCount  – total invoices in period
 *   revenue       – total sales (what customers paid)
 *   subtotal      – pre-tax revenue
 *   gstCollected  – total GST collected
 *   totalDiscount – total discounts given
 *   costOfGoods   – total COGS (sum of costPrice × qty across invoices)
 *   profit        – revenue - discounts - costOfGoods  (gross profit)
 *   profitMargin  – profit / revenue * 100
 *   topProducts   – [{name, qty, revenue, profit}] top 10 by revenue
 *   topCustomers  – [{name, phone, invoiceCount, totalSpend}] top 10 by spend
 *   dailySeries   – [{date, revenue, profit}] for chart rendering
 */
app.get("/api/analytics/summary", auth, async (req, res) => {
  try {
    const period = req.query.period || "last_month";
    const { start, end } = getPeriodRange(period);

    const invoices = await Invoice.find({
      owner: req.userId,
      createdAt: { $gte: start, $lte: end },
    }).lean();

    // ── Aggregate totals ──────────────────────────────────────────
    let revenue       = 0;
    let subtotal      = 0;
    let gstCollected  = 0;
    let totalDiscount = 0;
    let costOfGoods   = 0;

    const productMap  = {}; // productId → {name, qty, revenue, baseAmount, cost}
    const customerMap = {}; // phone/name → {name, phone, invoiceCount, totalSpend}
    const dayMap      = {}; // "YYYY-MM-DD" → {revenue, cost}

    for (const inv of invoices) {
      const discAmt = inv.discount > 0
        ? (inv.discountType === "percent"
          ? (inv.subtotal + inv.gstTotal) * inv.discount / 100
          : inv.discount)
        : 0;

      revenue      += inv.total || 0;
      subtotal     += inv.subtotal || 0;
      gstCollected += inv.gstTotal || 0;
      totalDiscount+= discAmt;

      // Day key for daily series
      const dayKey = (inv.createdAt || new Date()).toISOString().slice(0,10);
      if (!dayMap[dayKey]) dayMap[dayKey] = { revenue: 0, cost: 0 };
      dayMap[dayKey].revenue += inv.total || 0;

      // Per-item breakdown
      for (const item of (inv.items || [])) {
        const fin = calcItemFinancials(item);
        costOfGoods += fin.cost;
        dayMap[dayKey].cost += fin.cost;

        // product aggregation (use name as key since productId may be stale)
        const pKey = item.productId || item.name;
        if (!productMap[pKey]) productMap[pKey] = { name: item.name, qty: 0, revenue: 0, baseAmount: 0, cost: 0 };
        productMap[pKey].qty      += item.qty || 0;
        productMap[pKey].revenue  += fin.totalAmount;
        productMap[pKey].baseAmount += fin.baseAmount;
        productMap[pKey].cost     += fin.cost;
      }

      // customer aggregation
      const phone = inv.customer?.phone || "";
      const cKey  = phone || inv.customer?.name || "Unknown";
      if (!customerMap[cKey]) customerMap[cKey] = { name: inv.customer?.name || "Unknown", phone, invoiceCount: 0, totalSpend: 0 };
      customerMap[cKey].invoiceCount += 1;
      customerMap[cKey].totalSpend   += inv.total || 0;
    }

    const profit      = revenue - totalDiscount - costOfGoods;
    const profitMargin= revenue > 0 ? (profit / revenue * 100) : 0;

    // Top products by revenue
    const topProducts = Object.values(productMap)
      .map(p => ({ ...p, profit: p.baseAmount - p.cost }))
      .sort((a, b) => b.revenue - a.revenue)
      .slice(0, 10);

    // Top customers by spend
    const topCustomers = Object.values(customerMap)
      .sort((a, b) => b.totalSpend - a.totalSpend)
      .slice(0, 10);

    // Daily series sorted
    const dailySeries = Object.entries(dayMap)
      .map(([date, v]) => ({ date, revenue: v.revenue, profit: v.revenue - v.cost }))
      .sort((a, b) => a.date.localeCompare(b.date));

    res.json({
      period,
      start: start.toISOString(),
      end:   end.toISOString(),
      invoiceCount: invoices.length,
      revenue,
      subtotal,
      gstCollected,
      totalDiscount,
      costOfGoods,
      profit,
      profitMargin,
      topProducts,
      topCustomers,
      dailySeries,
    });
  } catch (e) {
    console.error("Analytics error:", e.message);
    res.status(500).json({ error: e.message });
  }
});

/**
 * GET /api/analytics/customer?phone=XXXXXXXXXX
 *
 * Returns purchase history for a customer identified by phone number.
 * Falls back to partial name match if no phone given.
 */
app.get("/api/analytics/customer", auth, async (req, res) => {
  try {
    const { phone, name } = req.query;
    if (!phone && !name) return res.status(400).json({ error: "Provide phone or name" });

    let filter = { owner: req.userId };
    if (phone) {
      const clean = phone.replace(/\D/g, "").slice(-10);
      filter["customer.phone"] = { $regex: clean, $options: "i" };
    } else {
      filter["customer.name"] = { $regex: name, $options: "i" };
    }

    const invoices = await Invoice.find(filter).sort({ createdAt: -1 }).lean();

    if (invoices.length === 0) return res.json({ found: false, invoices: [], stats: null });

    let totalSpend  = 0;
    let totalItems  = 0;
    const productFreq = {};

    for (const inv of invoices) {
      totalSpend += inv.total || 0;
      for (const item of (inv.items || [])) {
        totalItems += item.qty || 0;
        const pn = item.name || "Unknown";
        productFreq[pn] = (productFreq[pn] || 0) + (item.qty || 0);
      }
    }

    const favouriteProducts = Object.entries(productFreq)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([name, qty]) => ({ name, qty }));

    res.json({
      found: true,
      customer: {
        name:  invoices[0].customer?.name,
        phone: invoices[0].customer?.phone,
        address: invoices[0].customer?.address,
      },
      stats: {
        invoiceCount: invoices.length,
        totalSpend,
        totalItems,
        firstPurchase: invoices[invoices.length - 1].createdAt,
        lastPurchase:  invoices[0].createdAt,
        averageOrder:  totalSpend / invoices.length,
        favouriteProducts,
      },
      invoices,
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ═══════════════════════════════════════════════════════════════════
// ANALYTICS EXCEL EXPORT ROUTES
// Requires: npm install exceljs
// ═══════════════════════════════════════════════════════════════════

/**
 * GET /api/analytics/export/summary?period=...
 * Downloads a full analytics summary as an Excel workbook with multiple sheets:
 *   Sheet 1 – Overview (KPIs)
 *   Sheet 2 – Top Products
 *   Sheet 3 – Top Customers
 *   Sheet 4 – Daily Series
 */
app.get("/api/analytics/export/summary", auth, async (req, res) => {
  try {
    const ExcelJS = require("exceljs");
    const period  = req.query.period || "last_month";
    const { start, end } = getPeriodRange(period);

    const invoices = await Invoice.find({
      owner: req.userId,
      createdAt: { $gte: start, $lte: end },
    }).lean();

    // ── Re-use the same aggregation logic as /api/analytics/summary ──
    let revenue = 0, subtotal = 0, gstCollected = 0, totalDiscount = 0, costOfGoods = 0;
    const productMap = {}, customerMap = {}, dayMap = {};

    for (const inv of invoices) {
      const discAmt = inv.discount > 0
        ? (inv.discountType === "percent"
            ? (inv.subtotal + inv.gstTotal) * inv.discount / 100
            : inv.discount)
        : 0;
      revenue       += inv.total || 0;
      subtotal      += inv.subtotal || 0;
      gstCollected  += inv.gstTotal || 0;
      totalDiscount += discAmt;

      const dayKey = (inv.createdAt || new Date()).toISOString().slice(0, 10);
      if (!dayMap[dayKey]) dayMap[dayKey] = { revenue: 0, cost: 0 };
      dayMap[dayKey].revenue += inv.total || 0;

      for (const item of (inv.items || [])) {
        const fin  = calcItemFinancials(item);
        costOfGoods += fin.cost;
        dayMap[dayKey].cost += fin.cost;
        const pKey = item.productId || item.name;
        if (!productMap[pKey]) productMap[pKey] = { name: item.name, qty: 0, revenue: 0, baseAmount: 0, cost: 0 };
        productMap[pKey].qty        += item.qty || 0;
        productMap[pKey].revenue    += fin.totalAmount;
        productMap[pKey].baseAmount += fin.baseAmount;
        productMap[pKey].cost       += fin.cost;
      }

      const phone = inv.customer?.phone || "";
      const cKey  = phone || inv.customer?.name || "Unknown";
      if (!customerMap[cKey]) customerMap[cKey] = { name: inv.customer?.name || "Unknown", phone, invoiceCount: 0, totalSpend: 0 };
      customerMap[cKey].invoiceCount += 1;
      customerMap[cKey].totalSpend   += inv.total || 0;
    }

    const profit       = revenue - totalDiscount - costOfGoods;
    const profitMargin = revenue > 0 ? (profit / revenue * 100) : 0;
    const topProducts  = Object.values(productMap).map(p => ({ ...p, profit: p.baseAmount - p.cost })).sort((a, b) => b.revenue - a.revenue).slice(0, 10);
    const topCustomers = Object.values(customerMap).sort((a, b) => b.totalSpend - a.totalSpend).slice(0, 10);
    const dailySeries  = Object.entries(dayMap).map(([date, v]) => ({ date, revenue: v.revenue, profit: v.revenue - v.cost })).sort((a, b) => a.date.localeCompare(b.date));

    // ── Build workbook ────────────────────────────────────────────────
    const wb = new ExcelJS.Workbook();
    wb.creator  = "BillDesk";
    wb.created  = new Date();

    // Helper: style a header row
    function styleHeader(row, bgColor = "FF7C6AF7") {
      row.eachCell(cell => {
        cell.font      = { bold: true, color: { argb: "FFFFFFFF" }, size: 11 };
        cell.fill      = { type: "pattern", pattern: "solid", fgColor: { argb: bgColor } };
        cell.alignment = { vertical: "middle", horizontal: "center" };
        cell.border    = { bottom: { style: "thin", color: { argb: "FFDDDDDD" } } };
      });
    }

    function autoWidth(sheet) {
      sheet.columns.forEach(col => {
        let max = col.header ? col.header.length : 10;
        col.eachCell({ includeEmpty: false }, cell => {
          const len = cell.value ? String(cell.value).length : 0;
          if (len > max) max = len;
        });
        col.width = Math.min(max + 4, 40);
      });
    }

    // ── Sheet 1: Overview ─────────────────────────────────────────────
    const ws1 = wb.addWorksheet("Overview");
    ws1.columns = [
      { header: "Metric",  key: "metric",  width: 28 },
      { header: "Value",   key: "value",   width: 20 },
    ];
    styleHeader(ws1.getRow(1));
    const fmt = v => `₹${v.toFixed(2)}`;
    const overviewRows = [
      { metric: "Period",             value: period.replace(/_/g, " ") },
      { metric: "From",               value: start.toDateString() },
      { metric: "To",                 value: end.toDateString() },
      { metric: "Total Invoices",     value: invoices.length },
      { metric: "Revenue",            value: fmt(revenue) },
      { metric: "Subtotal (Pre-tax)", value: fmt(subtotal) },
      { metric: "GST Collected",      value: fmt(gstCollected) },
      { metric: "Total Discounts",    value: fmt(totalDiscount) },
      { metric: "Cost of Goods",      value: fmt(costOfGoods) },
      { metric: "Gross Profit",       value: fmt(profit) },
      { metric: "Profit Margin",      value: `${profitMargin.toFixed(2)}%` },
    ];
    overviewRows.forEach((r, i) => {
      const row = ws1.addRow(r);
      if (i % 2 === 0) {
        row.eachCell(cell => {
          cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF3F0FF" } };
        });
      }
    });
    autoWidth(ws1);

    // ── Sheet 2: Top Products ─────────────────────────────────────────
    const ws2 = wb.addWorksheet("Top Products");
    ws2.columns = [
      { header: "Product",   key: "name",    width: 30 },
      { header: "Qty Sold",  key: "qty",     width: 12 },
      { header: "Revenue",   key: "revenue", width: 16 },
      { header: "Base (Pre-tax)", key: "baseAmount", width: 18 },
      { header: "Cost",      key: "cost",    width: 14 },
      { header: "Profit",    key: "profit",  width: 14 },
    ];
    styleHeader(ws2.getRow(1));
    topProducts.forEach((p, i) => {
      const row = ws2.addRow({
        name:       p.name,
        qty:        p.qty,
        revenue:    parseFloat(p.revenue.toFixed(2)),
        baseAmount: parseFloat(p.baseAmount.toFixed(2)),
        cost:       parseFloat(p.cost.toFixed(2)),
        profit:     parseFloat(p.profit.toFixed(2)),
      });
      if (i % 2 === 0) row.eachCell(c => { c.fill = { type:"pattern", pattern:"solid", fgColor:{argb:"FFF3F0FF"} }; });
    });
    ws2.getColumn("revenue").numFmt    = '₹#,##0.00';
    ws2.getColumn("baseAmount").numFmt = '₹#,##0.00';
    ws2.getColumn("cost").numFmt       = '₹#,##0.00';
    ws2.getColumn("profit").numFmt     = '₹#,##0.00';
    autoWidth(ws2);

    // ── Sheet 3: Top Customers ────────────────────────────────────────
    const ws3 = wb.addWorksheet("Top Customers");
    ws3.columns = [
      { header: "Customer",       key: "name",         width: 28 },
      { header: "Phone",          key: "phone",        width: 16 },
      { header: "Invoices",       key: "invoiceCount", width: 12 },
      { header: "Total Spend",    key: "totalSpend",   width: 16 },
    ];
    styleHeader(ws3.getRow(1));
    topCustomers.forEach((c, i) => {
      const row = ws3.addRow({
        name:         c.name,
        phone:        c.phone,
        invoiceCount: c.invoiceCount,
        totalSpend:   parseFloat(c.totalSpend.toFixed(2)),
      });
      if (i % 2 === 0) row.eachCell(cell => { cell.fill = { type:"pattern", pattern:"solid", fgColor:{argb:"FFF3F0FF"} }; });
    });
    ws3.getColumn("totalSpend").numFmt = '₹#,##0.00';
    autoWidth(ws3);

    // ── Sheet 4: Daily Series ─────────────────────────────────────────
    const ws4 = wb.addWorksheet("Daily Series");
    ws4.columns = [
      { header: "Date",    key: "date",    width: 16 },
      { header: "Revenue", key: "revenue", width: 16 },
      { header: "Profit",  key: "profit",  width: 16 },
    ];
    styleHeader(ws4.getRow(1));
    dailySeries.forEach((d, i) => {
      const row = ws4.addRow({ date: d.date, revenue: parseFloat(d.revenue.toFixed(2)), profit: parseFloat(d.profit.toFixed(2)) });
      if (i % 2 === 0) row.eachCell(c => { c.fill = { type:"pattern", pattern:"solid", fgColor:{argb:"FFF3F0FF"} }; });
    });
    ws4.getColumn("revenue").numFmt = '₹#,##0.00';
    ws4.getColumn("profit").numFmt  = '₹#,##0.00';
    autoWidth(ws4);

    // ── Stream response ───────────────────────────────────────────────
    const filename = `BillDesk_Analytics_${period}_${new Date().toISOString().slice(0,10)}.xlsx`;
    res.setHeader("Content-Type",        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    await wb.xlsx.write(res);
    res.end();
  } catch (e) {
    console.error("Export error:", e.message);
    res.status(500).json({ error: e.message });
  }
});

/**
 * GET /api/analytics/export/customer?phone=...&name=...
 * Downloads customer purchase history as Excel.
 */
app.get("/api/analytics/export/customer", auth, async (req, res) => {
  try {
    const ExcelJS = require("exceljs");
    const { phone, name } = req.query;
    if (!phone && !name) return res.status(400).json({ error: "Provide phone or name" });

    let filter = { owner: req.userId };
    if (phone) {
      const clean = phone.replace(/\D/g, "").slice(-10);
      filter["customer.phone"] = { $regex: clean, $options: "i" };
    } else {
      filter["customer.name"] = { $regex: name, $options: "i" };
    }

    const invoices = await Invoice.find(filter).sort({ createdAt: -1 }).lean();
    if (invoices.length === 0) return res.status(404).json({ error: "No invoices found for this customer" });

    const wb  = new ExcelJS.Workbook();
    wb.creator = "BillDesk";
    wb.created = new Date();

    function styleHeader(row) {
      row.eachCell(cell => {
        cell.font      = { bold: true, color: { argb: "FFFFFFFF" }, size: 11 };
        cell.fill      = { type: "pattern", pattern: "solid", fgColor: { argb: "FF7C6AF7" } };
        cell.alignment = { vertical: "middle", horizontal: "center" };
      });
    }

    // Sheet 1: Invoice List
    const ws1 = wb.addWorksheet("Invoice History");
    ws1.columns = [
      { header: "Invoice No",   key: "invoiceNo", width: 16 },
      { header: "Date",         key: "date",      width: 16 },
      { header: "Items",        key: "items",     width: 10 },
      { header: "Subtotal",     key: "subtotal",  width: 14 },
      { header: "GST",          key: "gst",       width: 12 },
      { header: "Discount",     key: "discount",  width: 12 },
      { header: "Total",        key: "total",     width: 14 },
    ];
    styleHeader(ws1.getRow(1));
    invoices.forEach((inv, i) => {
      const row = ws1.addRow({
        invoiceNo: inv.invoiceNo,
        date:      inv.date || inv.createdAt?.toISOString().slice(0,10),
        items:     (inv.items || []).length,
        subtotal:  parseFloat((inv.subtotal || 0).toFixed(2)),
        gst:       parseFloat((inv.gstTotal  || 0).toFixed(2)),
        discount:  parseFloat((inv.discount  || 0).toFixed(2)),
        total:     parseFloat((inv.total     || 0).toFixed(2)),
      });
      if (i % 2 === 0) row.eachCell(c => { c.fill = { type:"pattern", pattern:"solid", fgColor:{argb:"FFF3F0FF"} }; });
    });
    ["subtotal","gst","discount","total"].forEach(k => { ws1.getColumn(k).numFmt = '₹#,##0.00'; });

    const filename = `BillDesk_Customer_${(phone||name||"export").replace(/\s/g,"_")}_${new Date().toISOString().slice(0,10)}.xlsx`;
    res.setHeader("Content-Type",        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    await wb.xlsx.write(res);
    res.end();
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ═══════════════════════════════════════════════════════════════════
// SUBSCRIPTION ROUTES  (new in v4, enhanced in v5)
// ═══════════════════════════════════════════════════════════════════

/**
 * GET /api/subscription/status
 * Returns current subscription access state for the logged-in user.
 * Now also returns pendingPlan fields for UI display.
 */
app.get("/api/subscription/status", auth, async (req, res) => {
  try {
    const access = await getSubscriptionStatus(req.userId);
    // Omit the full Mongoose doc from the response
    const { subscription: _, ...clean } = access;
    const sub = access.subscription;
    res.json({
      ...clean,
      trialStart:      sub?.trialStart,
      trialEnd:        sub?.trialEnd,
      paidStart:       sub?.paidStart,
      paidEnd:         sub?.paidEnd,
      plan:            sub?.plan,
      // Pending plan change fields
      pendingPlan:      sub?.pendingPlan      || null,
      pendingPlanStart: sub?.pendingPlanStart || null,
      pendingPlanEnd:   sub?.pendingPlanEnd   || null,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/**
 * GET /api/subscription/history
 * Returns plan change history for the logged-in user (newest first).
 */
app.get("/api/subscription/history", auth, async (req, res) => {
  try {
    const history = await PlanChangeHistory.find({ userId: req.userId })
      .sort({ createdAt: -1 })
      .limit(20)
      .lean();
    res.json(history);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/**
 * POST /api/subscription/create-order
 * Creates a Razorpay order for the selected plan.
 * Body: { plan: "monthly" | "yearly" }
 */
app.post("/api/subscription/create-order", auth, async (req, res) => {
  try {
    const { plan } = req.body;
    if (!["monthly", "yearly"].includes(plan))
      return res.status(400).json({ error: "Invalid plan. Choose 'monthly' or 'yearly'." });

    const result = await createPaymentOrder(req.userId, plan, razorpay);
    res.json(result);
  } catch (e) {
    // Surface Razorpay SDK errors (e.g. bad credentials) with a clear message
    const msg = e?.error?.description || e?.message || "Could not create payment order";
    console.error("create-order error:", msg);
    res.status(500).json({ error: msg });
  }
});

/**
 * POST /api/subscription/verify-payment
 * Called after Razorpay checkout completes (client-side callback).
 * Body: { razorpay_order_id, razorpay_payment_id, razorpay_signature, plan }
 */
app.post("/api/subscription/verify-payment", auth, async (req, res) => {
  try {
    const result = await verifyAndActivatePayment({
      ...req.body,
      userId: req.userId,
    });
    res.json({ success: true, ...result });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

/**
 * POST /api/subscription/webhook
 * Razorpay webhook — raw body required (mounted before express.json).
 * Verifies HMAC signature and processes payment events.
 */
app.post("/api/subscription/webhook", async (req, res) => {
  try {
    const signature = req.headers["x-razorpay-signature"];
    if (!signature) return res.status(400).json({ error: "Missing signature header" });

    const rawBody = req.body.toString(); // Buffer → string
    const result  = await handleWebhook(
      rawBody,
      signature,
      process.env.RAZORPAY_WEBHOOK_SECRET || process.env.RAZORPAY_KEY_SECRET
    );
    res.json({ received: true, ...result });
  } catch (e) {
    console.error("Webhook error:", e.message);
    res.status(400).json({ error: e.message });
  }
});

/**
 * GET /api/subscription/plans
 * Returns plan metadata for the frontend (no auth required).
 */
app.get("/api/subscription/plans", (_req, res) => {
  res.json({
    plans: {
      monthly: { label: "Monthly", priceInr: 399,  pricePaise: 39900,  durationDays: 30  },
      yearly:  { label: "Yearly",  priceInr: 3999, pricePaise: 399900, durationDays: 365 },
    },
    trialDays: TRIAL_DAYS,
  });
});

// ── Health ─────────────────────────────────────────────────────────────
app.get("/api/health", (_,res) => res.json({ status:"ok", time: new Date() }));

app.listen(PORT, () => console.log(`🚀  BillDesk server → http://localhost:${PORT}`));
