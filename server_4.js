/**
 * BillDesk — Express + MongoDB Backend  v3
 * ─────────────────────────────────────────
 * New in v3:
 *   • Product: costPrice, taxInclusion ("exclusive" | "inclusive")
 *     - exclusive → selling price + tax added on top
 *     - inclusive → selling price already contains tax (tax extracted internally)
 *   • Analytics API:
 *     GET /api/analytics/summary?period=last_month|last_year|this_month|this_year
 *       → revenue, profit, gst collected, order count, top products, top customers
 *     GET /api/analytics/top-customers?phone=XXXXXXXXXX
 *       → customer lookup + purchase history by phone
 *
 * npm install express mongoose bcryptjs jsonwebtoken multer cors dotenv \
 *             nodemailer crypto google-auth-library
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
const { OAuth2Client } = require("google-auth-library");

const app    = express();
const PORT   = process.env.PORT   || 4000;
const JWT    = process.env.JWT_SECRET || "billdesk_dev_secret_change_me";
const CLIENT = new OAuth2Client(process.env.GOOGLE_CLIENT_ID);

// ── Middleware ──────────────────────────────────────────────────────
app.use(cors({ origin: "*", credentials: true }));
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
}, { timestamps: true });

const User        = mongoose.model("User",        UserSchema);
const Product     = mongoose.model("Product",     ProductSchema);
const StockLedger = mongoose.model("StockLedger", StockLedgerSchema);
const Invoice     = mongoose.model("Invoice",     InvoiceSchema);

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

app.post("/api/auth/google", async (req, res) => {
  try {
    const { credential } = req.body;
    if (!credential) return res.status(400).json({ error: "No credential" });

    const ticket  = await CLIENT.verifyIdToken({ idToken: credential, audience: process.env.GOOGLE_CLIENT_ID });
    const payload = ticket.getPayload();
    const { sub: googleId, email, name, picture } = payload;

    let user = await User.findOne({ $or: [{ googleId }, { email: email.toLowerCase() }] });

    if (!user) {
      const baseUsername = (name || email.split("@")[0]).toLowerCase().replace(/\s+/g, ".").replace(/[^a-z0-9.]/g,"");
      let username = baseUsername;
      let suffix   = 1;
      while (await User.findOne({ username })) { username = `${baseUsername}${suffix++}`; }

      user = await User.create({
        username,
        email:        email.toLowerCase(),
        googleId,
        authProvider: "google",
        shop:         { name: name || "", logo: picture || "" },
      });
    } else {
      if (!user.googleId) {
        user.googleId     = googleId;
        user.authProvider = "google";
        await user.save();
      }
    }

    res.json({ token: makeToken(user._id), user: safeUser(user) });
  } catch (e) {
    console.error("Google auth error:", e.message);
    res.status(401).json({ error: "Google sign-in failed: " + e.message });
  }
});

app.post("/api/auth/forgot-password", async (req, res) => {
  try {
    const { email } = req.body;
    if (!email) return res.status(400).json({ error: "Email is required" });

    const user = await User.findOne({ email: email.toLowerCase() });
    if (!user) return res.json({ message: "If that email exists, a reset link has been sent." });
    if (user.authProvider === "google")
      return res.status(400).json({ error: "This account uses Google Sign-In. Password reset is not available." });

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
    await user.save();

    res.json({ message: "Password reset successful. You can now sign in." });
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
app.get   ("/api/products",     auth, async (req,res) => { try { res.json(await Product.find({owner:req.userId}).sort({createdAt:-1})); } catch(e){res.status(500).json({error:e.message});} });
app.post  ("/api/products",     auth, async (req,res) => { try { res.json(await Product.create({...req.body,owner:req.userId})); } catch(e){res.status(500).json({error:e.message});} });
app.put   ("/api/products/:id", auth, async (req,res) => { try { const p=await Product.findOneAndUpdate({_id:req.params.id,owner:req.userId},req.body,{new:true}); if(!p) return res.status(404).json({error:"Not found"}); res.json(p); } catch(e){res.status(500).json({error:e.message});} });
app.delete("/api/products/:id", auth, async (req,res) => { try { await Product.findOneAndDelete({_id:req.params.id,owner:req.userId}); await StockLedger.deleteMany({productId:req.params.id,owner:req.userId}); res.json({ok:true}); } catch(e){res.status(500).json({error:e.message});} });

// ── Ledger ────────────────────────────────────────────────────────────
app.get ("/api/ledger", auth, async (req,res) => { try { res.json(await StockLedger.find({owner:req.userId}).sort({createdAt:-1})); } catch(e){res.status(500).json({error:e.message});} });
app.post("/api/ledger", auth, async (req,res) => { try { res.json(await StockLedger.create({...req.body,owner:req.userId})); } catch(e){res.status(500).json({error:e.message});} });

// ── Invoices ──────────────────────────────────────────────────────────
app.get   ("/api/invoices",     auth, async (req,res) => { try { res.json(await Invoice.find({owner:req.userId}).sort({createdAt:-1})); } catch(e){res.status(500).json({error:e.message});} });
app.delete("/api/invoices/:id", auth, async (req,res) => { try { await Invoice.findOneAndDelete({_id:req.params.id,owner:req.userId}); res.json({ok:true}); } catch(e){res.status(500).json({error:e.message});} });
app.post  ("/api/invoices", auth, async (req,res) => {
  try {
    const { invoice, stockDeductions } = req.body;
    const saved = await Invoice.create({...invoice, owner:req.userId});
    if (stockDeductions?.length) await StockLedger.insertMany(stockDeductions.map(d=>({...d,owner:req.userId,source:"invoice",invoiceId:saved.invoiceNo})));
    res.json(saved);
  } catch(e){ res.status(500).json({error:e.message}); }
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

// ── Health ─────────────────────────────────────────────────────────────
app.get("/api/health", (_,res) => res.json({ status:"ok", time: new Date() }));

app.listen(PORT, () => console.log(`🚀  BillDesk server → http://localhost:${PORT}`));
