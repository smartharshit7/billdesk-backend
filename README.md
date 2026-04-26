# BillDesk — Full-Stack Billing & Inventory App

A complete billing + inventory management system with MongoDB, user auth, GST, discounts, and print-ready invoices.

---

## Architecture

```
BillDesk/
├── server.js          ← Express + MongoDB backend (Node.js)
├── package.json       ← Backend dependencies
├── .env.example       ← Copy to .env and fill in values
├── BillDesk.jsx       ← React frontend (works in Claude or any React app)
└── README.md
```

---

## Prerequisites

- **Node.js** v18+ — https://nodejs.org
- **MongoDB** — either:
  - Local: Install from https://www.mongodb.com/try/download/community
  - Cloud (recommended): Free cluster at https://cloud.mongodb.com

---

## Backend Setup

### 1. Install dependencies
```bash
npm install
```

### 2. Configure environment
```bash
cp .env.example .env
```

Edit `.env`:
```env
# Local MongoDB
MONGO_URI=mongodb://localhost:27017/billdesk

# OR MongoDB Atlas (replace with your connection string)
MONGO_URI=mongodb+srv://youruser:yourpassword@cluster0.xxxxx.mongodb.net/billdesk

# Change this to a long random string in production!
JWT_SECRET=my_super_secret_key_change_this

PORT=4000
```

### 3. Start the server
```bash
# Development (auto-restart on changes)
npm run dev

# OR Production
npm start
```

You should see:
```
✅ MongoDB connected
🚀 BillDesk server running on http://localhost:4000
```

---

## Frontend Setup

The `BillDesk.jsx` is a React component. You can use it in two ways:

### Option A — Paste into Claude.ai
Upload or paste `BillDesk.jsx` into Claude and it will render as an interactive artifact.

**Important:** Change the `BASE_URL` at the top of `BillDesk.jsx` to point to your running server:
```js
const BASE_URL = "http://localhost:4000"; // or your server's public URL
```

### Option B — Use in a React project (Vite / Create React App)
```bash
npx create-vite@latest billdesk-app --template react
cd billdesk-app
npm install
# Copy BillDesk.jsx into src/
# In src/App.jsx, import and render <BillDesk />
npm run dev
```

---

## API Endpoints

| Method | Endpoint            | Auth | Description               |
|--------|---------------------|------|---------------------------|
| POST   | /api/register       | No   | Register + set up shop     |
| POST   | /api/login          | No   | Login, get JWT token       |
| PUT    | /api/shop           | Yes  | Update shop profile        |
| POST   | /api/shop/logo      | Yes  | Upload shop logo (file)    |
| GET    | /api/products       | Yes  | Get user's products        |
| POST   | /api/products       | Yes  | Create a product           |
| PUT    | /api/products/:id   | Yes  | Update a product           |
| DELETE | /api/products/:id   | Yes  | Delete product + its stock |
| GET    | /api/ledger         | Yes  | Get stock ledger entries   |
| POST   | /api/ledger         | Yes  | Add stock adjustment       |
| GET    | /api/invoices       | Yes  | Get all invoices           |
| POST   | /api/invoices       | Yes  | Save invoice + deduct stock|
| DELETE | /api/invoices/:id   | Yes  | Delete an invoice          |
| GET    | /api/health         | No   | Server health check        |

---

## Features

### Authentication
- Secure registration / login with bcrypt password hashing
- JWT tokens (30-day expiry)
- Each user's data is completely isolated — no cross-user data access

### Shop Setup
- Shop name, tagline, phone, email, address, GSTIN
- Logo upload (stored in `/uploads/` on the server)
- Logo appears on printed invoices

### Products
- Name, HSN code, unit, price, GST rate (0–28%)
- Toggle inventory tracking per product
- Configurable low-stock alert threshold

### Inventory
- Real-time stock levels per product
- Manual stock-in / stock-out adjustments with notes
- Full stock ledger with source tracking (manual vs invoice)
- Low-stock alert badges on the Inventory tab

### Billing
- Autocomplete product search with live stock shown in dropdown
- Over-stock warning before saving
- Flat or percentage discount on the total bill
- Stock auto-deducted when invoice is saved

### Invoices
- Full invoice history per user
- Detailed view with line items and totals
- Print button opens a beautifully formatted printable invoice

### Printed Invoice Includes
- Shop logo + name + tagline + contact details + GSTIN
- Customer name, phone, address
- Line-by-line itemised table with HSN-style layout
- GST breakdown per item
- Discount line (if applied)
- Grand total in bold purple highlight
- Authorised signature line
- "Thank you" footer

---

## MongoDB Atlas (Cloud) Setup

1. Go to https://cloud.mongodb.com
2. Create a free account → Create a free M0 cluster
3. Under **Database Access**, create a user with read/write access
4. Under **Network Access**, add your IP (or 0.0.0.0/0 for open access)
5. Click **Connect** → **Connect your application** → Copy the URI
6. Paste it into your `.env` as `MONGO_URI`, replacing `<password>` with your password

---

## Production Deployment

### Deploy backend to Railway / Render / Fly.io
1. Push your code to GitHub
2. Connect to Railway: https://railway.app
3. Add environment variables (`MONGO_URI`, `JWT_SECRET`, `PORT`)
4. Deploy — you get a public URL like `https://billdesk-production.up.railway.app`
5. Update `BASE_URL` in `BillDesk.jsx` to that URL

### Secure in production
- Set a strong `JWT_SECRET` (32+ random characters)
- Use MongoDB Atlas with network restrictions
- Enable HTTPS on your server
- Change CORS origin from `"*"` to your frontend's domain
"# billdesk-backend" 
