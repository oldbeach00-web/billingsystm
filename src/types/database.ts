// Database types matching the PostgreSQL schema

export type Json =
  | string
  | number
  | boolean
  | null
  | { [key: string]: Json | undefined }
  | Json[];

// ─────────────────────────────────────────────
// Enums
// ─────────────────────────────────────────────

export type UserRole = "admin" | "manager" | "staff";
export type InvoiceStatus =
  | "draft"
  | "sent"
  | "paid"
  | "overdue"
  | "cancelled"
  | "partially_paid"
  | "due";
export type PaymentMethod =
  | "cash"
  | "card"
  | "bank_transfer"
  | "upi"
  | "cheque"
  | "other";
export type PaymentStatus =
  | "pending"
  | "completed"
  | "failed"
  | "refunded";
export type StockMovementType =
  | "purchase"
  | "sale"
  | "adjustment"
  | "return"
  | "damage"
  | "opening_stock"
  | "purchase_return";
export type SettingCategory =
  | "general"
  | "billing"
  | "tax"
  | "notifications"
  | "appearance";

// ─────────────────────────────────────────────
// Table Row Types
// ─────────────────────────────────────────────

export interface UserProfile {
  id: string;
  email: string;
  full_name: string | null;
  role: UserRole;
  phone: string | null;
  avatar_url: string | null;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

export interface Category {
  id: string;
  name: string;
  description: string | null;
  parent_id: string | null;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

export interface Product {
  id: string;
  sku: string;
  /** Barcode Number (optional, unique across products ignoring case) */
  barcode?: string | null;
  name: string;
  description: string | null;
  /** Legacy GST field: no longer shown or edited, kept for old data */
  hsn_sac: string | null;
  category_id: string | null;
  /** retail price (includes GST) */
  unit_price: number;
  /** wholesale price (includes GST); null for products saved before wholesale prices */
  wholesale_price?: number | null;
  cost_price: number;
  /** GST % (above 0, up to 100, two decimals) when gst_applicable; otherwise not charged */
  tax_rate: number;
  /** "GST applicable" Yes/No. Defaults to No. */
  gst_applicable: boolean;
  unit_of_measure: string;
  stock_quantity: number;
  min_stock_level: number;
  max_stock_level: number | null;
  is_active: boolean;
  image_url: string | null;
  created_at: string;
  updated_at: string;
  category?: Category;
}

export interface Customer {
  id: string;
  name: string;
  email: string | null;
  phone: string | null;
  /** Legacy GST field: no longer shown or edited, kept for old data */
  gstin: string | null;
  billing_address: string | null;
  shipping_address: string | null;
  city: string | null;
  state: string | null;
  pincode: string | null;
  country: string;
  credit_limit: number;
  outstanding_balance: number;
  is_active: boolean;
  notes: string | null;
  /** retail = saved from a Retail bill; wholesale = added on the Customers page */
  customer_kind?: CustomerKind;
  created_at: string;
  updated_at: string;
}

export type CustomerKind = "retail" | "wholesale";

export interface Invoice {
  /** customer and shop details as they were when the bill was made (null on older bills) */
  buyer_details?: import("@/lib/savedDetails").SavedBuyer | null;
  seller_details?: import("@/lib/savedDetails").SavedSeller | null;
  id: string;
  invoice_number: string;
  customer_id: string;
  customer_type: "retail" | "regular";
  status: InvoiceStatus;
  issue_date: string;
  due_date: string;
  subtotal: number;
  /** Total GST on the invoice (0 when no item carries GST) */
  tax_amount: number;
  /** overall discount in ₹ (its share is taken off each line before GST) */
  discount_amount: number;
  /** overall discount as entered: a % or a fixed ₹ amount */
  overall_discount_type?: "percent" | "amount";
  overall_discount_value?: number | null;
  /** true: unit prices include GST (bills from 2026-12-19); false: GST added on top */
  prices_include_gst?: boolean;
  /** Retail or Wholesale bill: which product price it was made with */
  price_type?: "retail" | "wholesale";
  total_amount: number;
  amount_paid: number;
  amount_due: number;
  notes: string | null;
  terms: string | null;
  /** State the supply was billed to (customer's state, else the shop's) */
  place_of_supply?: string | null;
  /** 'intra' = CGST + SGST, 'inter' = IGST */
  supply_type?: "intra" | "inter" | null;
  created_by: string;
  created_at: string;
  updated_at: string;
  customer?: Customer;
  items?: InvoiceItem[];
  payments?: Payment[];
}

export interface InvoiceItem {
  id: string;
  invoice_id: string;
  /** order the line was entered in (newer bills; older lines have none) */
  line_no?: number | null;
  product_id: string | null;
  /** HSN/SAC snapshot taken from the product at the time of sale */
  hsn_sac?: string | null;
  description: string;
  quantity: number;
  unit_price: number;
  /** GST % charged on this line (0 for non-GST items) */
  tax_rate: number;
  tax_amount: number;
  /** "percent" or "amount" (a fixed ₹ off the line) */
  discount_type?: "percent" | "amount";
  discount_percentage: number;
  discount_amount: number;
  total_amount: number;
  created_at: string;
  product?: Product;
}

export interface Payment {
  id: string;
  invoice_id: string;
  payment_date: string;
  amount: number;
  payment_method: PaymentMethod;
  status: PaymentStatus;
  reference_number: string | null;
  notes: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface StockMovement {
  id: string;
  product_id: string;
  movement_type: StockMovementType;
  quantity: number;
  quantity_before: number;
  quantity_after: number;
  reference_id: string | null;
  reference_type: string | null;
  notes: string | null;
  created_by: string;
  created_at: string;
  product?: Product;
}

export interface Setting {
  id: string;
  key: string;
  value: Json;
  category: SettingCategory;
  description: string | null;
  is_public: boolean;
  created_at: string;
  updated_at: string;
}

// ─────────────────────────────────────────────
// Notification
// ─────────────────────────────────────────────

export interface Notification {
  id: string;
  user_id: string;
  type: "error" | "warning" | "info";
  title: string;
  message: string;
  is_read: boolean;
  created_at: string;
}

// ─────────────────────────────────────────────
// Database Schema Type
// ─────────────────────────────────────────────

export type Database = {
  public: {
    Tables: {
      user_profiles: {
        Row: UserProfile;
        Insert: {
          id: string;
          email: string;
          full_name?: string | null;
          role?: UserRole;
          phone?: string | null;
          avatar_url?: string | null;
          is_active?: boolean;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          email?: string;
          full_name?: string | null;
          role?: UserRole;
          phone?: string | null;
          avatar_url?: string | null;
          is_active?: boolean;
          created_at?: string;
          updated_at?: string;
        };
        Relationships: [];
      };

      categories: {
        Row: Category;
        Insert: {
          id?: string;
          name: string;
          description?: string | null;
          parent_id?: string | null;
          is_active?: boolean;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          name?: string;
          description?: string | null;
          parent_id?: string | null;
          is_active?: boolean;
          created_at?: string;
          updated_at?: string;
        };
        Relationships: [];
      };

      products: {
        Row: Product;
        Insert: {
          id?: string;
          sku: string;
          barcode?: string | null;
          name: string;
          description?: string | null;
          hsn_sac?: string | null;
          category_id?: string | null;
          unit_price?: number;
          cost_price?: number;
          tax_rate?: number;
          gst_applicable?: boolean;
          unit_of_measure?: string;
          stock_quantity?: number;
          min_stock_level?: number;
          max_stock_level?: number | null;
          is_active?: boolean;
          image_url?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          sku?: string;
          barcode?: string | null;
          name?: string;
          description?: string | null;
          hsn_sac?: string | null;
          category_id?: string | null;
          unit_price?: number;
          cost_price?: number;
          tax_rate?: number;
          gst_applicable?: boolean;
          unit_of_measure?: string;
          stock_quantity?: number;
          min_stock_level?: number;
          max_stock_level?: number | null;
          is_active?: boolean;
          image_url?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Relationships: [];
      };

      customers: {
        Row: Customer;
        Insert: {
          id?: string;
          name: string;
          email?: string | null;
          phone?: string | null;
          gstin?: string | null;
          billing_address?: string | null;
          shipping_address?: string | null;
          city?: string | null;
          state?: string | null;
          pincode?: string | null;
          country?: string;
          credit_limit?: number;
          outstanding_balance?: number;
          is_active?: boolean;
          notes?: string | null;
          customer_kind?: CustomerKind;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          name?: string;
          email?: string;
          full_name?: string;
          customer_kind?: CustomerKind;
          phone?: string | null;
          gstin?: string | null;
          billing_address?: string | null;
          shipping_address?: string | null;
          city?: string | null;
          state?: string | null;
          pincode?: string | null;
          country?: string;
          credit_limit?: number;
          outstanding_balance?: number;
          is_active?: boolean;
          notes?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Relationships: [];
      };

      invoices: {
        Row: Invoice;
        Insert: {
          id?: string;
          invoice_number: string;
          customer_id: string;
          status?: InvoiceStatus;
          issue_date?: string;
          due_date: string;
          subtotal?: number;
          tax_amount?: number;
          discount_amount?: number;
          total_amount?: number;
          amount_paid?: number;
          notes?: string | null;
          terms?: string | null;
          created_by: string;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          invoice_number?: string;
          customer_id?: string;
          status?: InvoiceStatus;
          issue_date?: string;
          due_date?: string;
          subtotal?: number;
          tax_amount?: number;
          discount_amount?: number;
          total_amount?: number;
          amount_paid?: number;
          notes?: string | null;
          terms?: string | null;
          created_by?: string;
          created_at?: string;
          updated_at?: string;
        };
        Relationships: [];
      };

      invoice_items: {
        Row: InvoiceItem;
        Insert: {
          id?: string;
          invoice_id: string;
          product_id?: string | null;
          description: string;
          quantity?: number;
          unit_price?: number;
          tax_rate?: number;
          tax_amount?: number;
          discount_percentage?: number;
          discount_amount?: number;
          total_amount?: number;
          created_at?: string;
        };
        Update: {
          id?: string;
          invoice_id?: string;
          product_id?: string | null;
          description?: string;
          quantity?: number;
          unit_price?: number;
          tax_rate?: number;
          tax_amount?: number;
          discount_percentage?: number;
          discount_amount?: number;
          total_amount?: number;
          created_at?: string;
        };
        Relationships: [];
      };

      payments: {
        Row: Payment;
        Insert: {
          id?: string;
          invoice_id: string;
          payment_date?: string;
          amount: number;
          payment_method?: PaymentMethod;
          status?: PaymentStatus;
          reference_number?: string | null;
          notes?: string | null;
          created_by: string;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          invoice_id?: string;
          payment_date?: string;
          amount?: number;
          payment_method?: PaymentMethod;
          status?: PaymentStatus;
          reference_number?: string | null;
          notes?: string | null;
          created_by?: string;
          created_at?: string;
          updated_at?: string;
        };
        Relationships: [];
      };

      stock_movements: {
        Row: StockMovement;
        Insert: {
          id?: string;
          product_id: string;
          movement_type: StockMovementType;
          quantity: number;
          quantity_before: number;
          quantity_after: number;
          reference_id?: string | null;
          reference_type?: string | null;
          notes?: string | null;
          created_by: string;
          created_at?: string;
        };
        Update: {
          id?: string;
          product_id?: string;
          movement_type?: StockMovementType;
          quantity?: number;
          quantity_before?: number;
          quantity_after?: number;
          reference_id?: string | null;
          reference_type?: string | null;
          notes?: string | null;
          created_by?: string;
          created_at?: string;
        };
        Relationships: [];
      };

      settings: {
        Row: Setting;
        Insert: {
          id?: string;
          key: string;
          value?: Json;
          category?: SettingCategory;
          description?: string | null;
          is_public?: boolean;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          key?: string;
          value?: Json;
          category?: SettingCategory;
          description?: string | null;
          is_public?: boolean;
          created_at?: string;
          updated_at?: string;
        };
        Relationships: [];
      };

      notifications: {
        Row: Notification;
        Insert: {
          id?: string;
          user_id: string;
          type?: "error" | "warning" | "info";
          title: string;
          message: string;
          is_read?: boolean;
          created_at?: string;
        };
        Update: {
          id?: string;
          user_id?: string;
          type?: "error" | "warning" | "info";
          title?: string;
          message?: string;
          is_read?: boolean;
          created_at?: string;
        };
        Relationships: [];
      };
    };

    Views: Record<string, never>;

    Functions: Record<string, never>;

    Enums: {
      user_role: UserRole;
      invoice_status: InvoiceStatus;
      payment_method: PaymentMethod;
      payment_status: PaymentStatus;
      stock_movement_type: StockMovementType;
      setting_category: SettingCategory;
    };
  };
};