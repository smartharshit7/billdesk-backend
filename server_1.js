/**
 * BillDesk — Express + MongoDB Backend
 * ------------------------------------
 * Run with:
 *   npm install express mongoose bcryptjs jsonwebtoken multer cors dotenv
 *   node server.js
 *
 * Environment variables (create a .env file):
 *   MONGO_URI=mongodb://localhost:27017/billdesk   (or your Atlas URI)
 *   JWT_SECRET=your_super_secret_key_here
 *   PORT=4000
 */

require("dotenv").config();
const express  = require("express");
const mongoose = require("mongoose");
const bcrypt   = require("bcryptjs");
const jwt      = require("jsonwebtoken");
const cors     = require("cors");
const multer   = require("multer");
const path     = require("path");
const fs       = require("fs");

const app  = express();
const PORT = process.env.PORT || 4000;
const JWT  = process.env.JWT_SECRET || "billdesk_dev_secret";

// ── Middleware ────────────────────────────────────────────────
app.use(cors({ origin: "*", credentials: true }));
app.use(express.json({ limit: "10mb" }));
app.use("/uploads", express.static(path.join(__dirname, "uploads")));
if (!fs.existsSync("uploads")) fs.mkdirSync("uploads");

// ── MongoDB Connection ────────────────────────────────────────
mongoose.connect(process.env.MONGO_URI || "mongodb://localhost:27017/billdesk")
  .then(() => console.log("✅ MongoDB connected"))
  .catch(err => { console.error("❌ MongoDB error:", err.message); process.exit(1); });

// ── Schemas ───────────────────────────────────────────────────
const UserSchema = new mongoose.Schema({
  username:  { type: String, required: true, unique: true, lowercase: true, trim: true },
  password:  { type: String, required: true },
  shop: {
    name:    { type: String, default: "" },
    tagline: { type: String, default: "" },
    phone:   { type: String, default: "" },
    email:   { type: String, default: "" },
    address: { type: String, default: "" },
    gstin:   { type: String, default: "" },
    logo:    { type: String, default: "" }, // base64 or URL
  }
}, { timestamps: true });

const ProductSchema = new mongoose.Schema({
  owner:           { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  name:            { type: String, required: true },
  hsn:             { type: String, default: "" },
  unit:            { type: String, default: "pcs" },
  rate:            { type: Number, required: true },
  gstApplicable:   { type: Boolean, default: true },
  gstRate:         { type: Number, default: 18 },
  trackInventory:  { type: Boolean, default: true },
  lowStockThreshold: { type: Number, default: 5 },
}, { timestamps: true });

const StockLedgerSchema = new mongoose.Schema({
  owner:     { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  productId: { type: mongoose.Schema.Types.ObjectId, ref: "Product", required: true },
  type:      { type: String, enum: ["in", "out"], required: true },
  qty:       { type: Number, required: true },
  note:      { type: String, default: "" },
  source:    { type: String, enum: ["manual", "invoice"], default: "manual" },
  invoiceId: { type: String, default: "" },
}, { timestamps: true });

const InvoiceItemSchema = new mongoose.Schema({
  productId:    { type: String },
  name:         { type: String },
  unit:         { type: String },
  rate:         { type: Number },
  qty:          { type: Number },
  gstApplicable:{ type: Boolean },
  gstRate:      { type: Number },
  trackInventory:{ type: Boolean },
});

const InvoiceSchema = new mongoose.Schema({
  owner:      { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  invoiceNo:  { type: String, required: true },
  date:       { type: String },
  customer: {
    name:    String,
    phone:   String,
    address: String,
  },
  items:      [InvoiceItemSchema],
  subtotal:   { type: Number },
  gstTotal:   { type: Number },
  discount:   { type: Number, default: 0 },
  discountType:{ type: String, enum: ["flat","percent"], default: "flat" },
  total:      { type: Number },
}, { timestamps: true });

const User        = mongoose.model("User",        UserSchema);
const Product     = mongoose.model("Product",     ProductSchema);
const StockLedger = mongoose.model("StockLedger", StockLedgerSchema);
const Invoice     = mongoose.model("Invoice",     InvoiceSchema);

// ── Auth Middleware ───────────────────────────────────────────
function auth(req, res, next) {
  const header = req.headers.authorization;
  if (!header) return res.status(401).json({ error: "No token" });
  try {
    const payload = jwt.verify(header.replace("Bearer ", ""), JWT);
    req.userId = payload.id;
    next();
  } catch {
    res.status(401).json({ error: "Invalid token" });
  }
}

// ── Multer for logo upload ────────────────────────────────────
const storage = multer.diskStorage({
  destination: "uploads/",
  filename: (req, file, cb) => cb(null, `${req.userId}_logo${path.extname(file.originalname)}`),
});
const upload = multer({ storage, limits: { fileSize: 2 * 1024 * 1024 } }); // 2MB

// ═════════════════════════════════════════════════════════════
// ROUTES
// ═════════════════════════════════════════════════════════════

// ── Auth ──────────────────────────────────────────────────────
app.post("/api/register", async (req, res) => {
  try {
    const { username, password, shop } = req.body;
    if (!username || !password) return res.status(400).json({ error: "Username and password required" });
    const exists = await User.findOne({ username: username.toLowerCase() });
    if (exists) return res.status(409).json({ error: "Username already taken" });
    const hashed = await bcrypt.hash(password, 10);
    const user = await User.create({ username: username.toLowerCase(), password: hashed, shop: shop || {} });
    const token = jwt.sign({ id: user._id }, JWT, { expiresIn: "30d" });
    res.json({ token, user: { id: user._id, username: user.username, shop: user.shop } });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/login", async (req, res) => {
  try {
    const { username, password } = req.body;
    const user = await User.findOne({ username: username.toLowerCase() });
    if (!user) return res.status(404).json({ error: "User not found" });
    const ok = await bcrypt.compare(password, user.password);
    if (!ok) return res.status(401).json({ error: "Incorrect password" });
    const token = jwt.sign({ id: user._id }, JWT, { expiresIn: "30d" });
    res.json({ token, user: { id: user._id, username: user.username, shop: user.shop } });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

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

// ── Products ──────────────────────────────────────────────────
app.get("/api/products", auth, async (req, res) => {
  try {
    const products = await Product.find({ owner: req.userId }).sort({ createdAt: -1 });
    res.json(products);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post("/api/products", auth, async (req, res) => {
  try {
    const product = await Product.create({ ...req.body, owner: req.userId });
    res.json(product);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.put("/api/products/:id", auth, async (req, res) => {
  try {
    const product = await Product.findOneAndUpdate({ _id: req.params.id, owner: req.userId }, req.body, { new: true });
    if (!product) return res.status(404).json({ error: "Not found" });
    res.json(product);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete("/api/products/:id", auth, async (req, res) => {
  try {
    await Product.findOneAndDelete({ _id: req.params.id, owner: req.userId });
    await StockLedger.deleteMany({ productId: req.params.id, owner: req.userId });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Stock Ledger ──────────────────────────────────────────────
app.get("/api/ledger", auth, async (req, res) => {
  try {
    const entries = await StockLedger.find({ owner: req.userId }).sort({ createdAt: -1 });
    res.json(entries);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post("/api/ledger", auth, async (req, res) => {
  try {
    const entry = await StockLedger.create({ ...req.body, owner: req.userId });
    res.json(entry);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Invoices ──────────────────────────────────────────────────
app.get("/api/invoices", auth, async (req, res) => {
  try {
    const invoices = await Invoice.find({ owner: req.userId }).sort({ createdAt: -1 });
    res.json(invoices);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post("/api/invoices", auth, async (req, res) => {
  try {
    const { invoice, stockDeductions } = req.body;
    const saved = await Invoice.create({ ...invoice, owner: req.userId });
    // Save stock deductions
    if (stockDeductions && stockDeductions.length > 0) {
      const ledgerDocs = stockDeductions.map(d => ({ ...d, owner: req.userId, source: "invoice", invoiceId: saved.invoiceNo }));
      await StockLedger.insertMany(ledgerDocs);
    }
    res.json(saved);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete("/api/invoices/:id", auth, async (req, res) => {
  try {
    await Invoice.findOneAndDelete({ _id: req.params.id, owner: req.userId });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Health ────────────────────────────────────────────────────
app.get("/api/health", (_, res) => res.json({ status: "ok", time: new Date() }));

app.listen(PORT, () => console.log(`🚀 BillDesk server running on http://localhost:${PORT}`));
