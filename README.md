# Billing & Inventory Management System

A production-grade, full-stack Billing & Inventory Management System built with **Next.js 16 (Turbopack)**, **TypeScript**, and **Tailwind CSS v4**.

---

## 🚀 Key Features

- **Dashboard**: Real-time business metrics (Total Sales, Total Paid, Total Balance, Invoices, Low-Stock Alerts).
- **Product & Category Management**: Full CRUD operations with SKU, Purchase & Selling prices, and stock thresholds.
- **Inventory Management**: Real-time stock tracking, manual adjustments (additions/reductions), movement audit logs, and low-stock warnings.
- **POS / New Bill Screen**: Product search, customer inline creation, line item discounts, auto-calculated subtotal & totals, and pre-confirmation bill preview.
- **Payment Processing**: Staff manual paid amount entry, automatic balance calculation (`Total - Paid`), and status handling (`PAID`, `PARTIALLY PAID`, `DUE`).
- **Invoice History & A4 Printable Layout**: Printable invoice template formatted to standard A4 dimensions (210mm x 297mm) with reprinting support.
- **Customer & Due Management**: Track customer purchase history and manage outstanding invoice balances with payment history logs.
- **Reports & Analytics**: Daily, Weekly, Monthly, Yearly sales totals, Product sales reports, Customer analytics, Stock reports, and Date Range filters.
- **Daily Closing Report**: Pick any day and download an A4 PDF of its sales, customer payments, purchases, expenses and salaries, cash / UPI / bank closing balances, stock movements and profit. Read-only: it never closes the day or blocks billing, and can be downloaded again at any time.
- **Finance**: Income & expenses, profit & loss (cash or billed basis, filterable by Cash / UPI / Bank), staff salaries, bank & payment accounts with transfers and statements, and a supplier ledger with purchase bills and payables.
- **Shop Settings**: Dynamic store configuration (Name, Address, Phone, Email, Logo, Terms & Conditions) automatically integrated into printable invoices.

---

## 🛠️ Environment Configuration

Create a `.env.local` file in the root directory:

```env
# App Configuration
NEXT_PUBLIC_APP_NAME="Billing & Inventory Manager"
NEXT_PUBLIC_APP_URL=http://localhost:3000

# Login password for the app, and a long random string used to sign sessions
# (e.g. `openssl rand -base64 32`). Changing either logs everyone out.
AUTH_PASSWORD=your-secret-password
SESSION_SECRET=long-random-string

# Supabase
NEXT_PUBLIC_SUPABASE_URL=https://your-project.supabase.co
NEXT_PUBLIC_SUPABASE_ANON_KEY=your-anon-key
# Dedicated Supabase Auth user the app signs in as after a successful login
SUPABASE_ADMIN_EMAIL=admin@yourshop.com
SUPABASE_ADMIN_PASSWORD=strong-password

# Timezone for "today" on server-rendered pages (default Asia/Kolkata)
NEXT_PUBLIC_APP_TIMEZONE=Asia/Kolkata
```

### Database setup

1. In Supabase → Authentication → Users, create the user named in `SUPABASE_ADMIN_EMAIL`.
2. Back up the database, then edit the admin email in
   `supabase/migrations/20261026000000_security_and_atomic_billing.sql`
   and run that file in the SQL editor. It locks every table to that user
   (Row Level Security) and adds the atomic `create_invoice`, `record_payment`
   and `adjust_stock` functions the app requires.
3. Run `supabase/migrations/20261026000100_gst_details_and_cancellation.sql`.
   It adds `cancel_invoice`, which voids an invoice and returns its stock.
4. Run `supabase/migrations/20261029000000_remove_gst.sql`. Invoices no longer
   charge GST; invoices issued before this keep their stored tax and totals.
5. Run `supabase/migrations/20261117000000_finance_modules.sql`. It adds the
   finance modules: Income & Expenses, Profit & Loss, Staff & Salaries,
   Bank & Accounts and Suppliers (ledger and payables). It creates a default
   "Cash in Hand" and "UPI" account; add your bank accounts on the Bank &
   Accounts page.
6. Run, in order, `20261117010000_split_payments.sql`,
   `20261207000000_per_product_gst.sql`, `20261207010000_equal_cgst_sgst.sql`
   and `20261211000000_purchase_invoices.sql`. The last one adds supplier
   purchase invoices (items, input GST, stock in, payments) under
   Suppliers → Purchase Invoices.
   Then `20261212000000_payment_corrections.sql`, which adds the Edit (pencil)
   option to correct a payment's amount or mode, with a change history.
   Then `20261213000000_price_corrections.sql`: price corrections on
   products, sales and purchase invoices, supplier bills and other amounts,
   recorded on the Change History page.
   Then `20261214000000_typed_gst_rates.sql`: GST rates can be typed (any
   rate from 0 to 100% with up to 2 decimals, e.g. 0.25, 3 or 40).
   Then `20261215000000_fixed_discounts.sql`: discounts as a % or a fixed ₹
   amount, per item and for the whole bill, on customer bills and purchase
   invoices.
   Then `20261216000000_investments.sql`: the Investments page (money put in
   by investors, added to Cash / UPI / Bank balances, kept out of profit).
   Then `20261217000000_invoice_editing.sql`: "Edit" on saved customer bills
   and purchase invoices (add a forgotten item, change or remove lines), with
   stock moved only by the difference, payments kept and an edit history.
   Then `20261218000000_returns.sql`: Sales Returns (credit notes) and
   Purchase Returns (debit notes) against invoices, with stock, GST and
   refunds handled automatically.
   Then `20261220000000_gst_inclusive_prices.sql`: new customer bills treat
   the selling price as including GST (MRP style); bills saved earlier keep
   GST on top and their amounts never change.
   Then `20261221000000_wholesale_prices.sql`: a Wholesale Price on every
   product (the Selling Price is now called Retail Price) and Retail /
   Wholesale bills.
7. In Settings, enter your shop name and address.
8. Authentication → Providers → Email: turn **off** "Allow new users to sign up".

---

## 💻 Getting Started

First, install dependencies and run the development server:

```bash
npm install
npm run dev
```

Open [http://localhost:3000](http://localhost:3000) with your browser to see the result.
