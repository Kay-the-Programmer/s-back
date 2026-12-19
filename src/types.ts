


export interface VerificationDocument {
  id: string;
  name: string;
  url: string;
  uploadedAt: string;
}

export interface Store {
  id: string;
  name: string;
  status: 'active' | 'inactive' | 'suspended';
  subscriptionStatus: 'trial' | 'active' | 'past_due' | 'canceled';
  subscriptionEndsAt?: string;
  subscriptionPlan?: string;
  isVerified: boolean;
  verificationDocuments: VerificationDocument[];
  createdAt: string;
  updatedAt: string;
}

export interface Product {
  id: string;
  name: string;
  description: string;
  sku: string;
  barcode?: string;
  categoryId?: string;
  price: number;
  costPrice?: number;
  stock: number;
  unitOfMeasure?: 'unit' | 'kg';
  imageUrls: string[];
  supplierId?: string;
  brand?: string;
  weight?: number; // in kg
  dimensions?: string; // e.g., "W x H x D cm"
  reorderPoint?: number;
  safetyStock?: number;
  status: 'active' | 'archived';
  customAttributes?: { [attributeId: string]: string };
  /**
   * Whether this item holds stock. False for made-to-order menu items, which
   * never decrement and never block a sale. Defaults to true, so every product
   * that existed before the field keeps counting.
   */
  trackStock?: boolean;
}

export interface User {
  id: string;
  name: string;
  email: string;
  phone?: string | null;
  role: 'superadmin' | 'admin' | 'staff' | 'inventory_manager' | 'customer' | 'supplier';
  currentStoreId?: string; // Multi-tenant: currently selected store ID
  isVerified?: boolean;
  storeStatus?: 'active' | 'inactive' | 'suspended'; // Lifecycle status of the current store (superadmin suspend/deactivate)
  subscriptionStatus?: 'trial' | 'active' | 'past_due' | 'canceled';
  subscriptionEndsAt?: string;
  subscriptionPlan?: string;
  /**
   * Does this person OWN the shop they are currently in, as opposed to merely
   * holding `admin` in it? Derived per request from `stores.owner_id`; never
   * stored on the user and never accepted from a client.
   *
   * The distinction did not exist anywhere outside one guard before this: a
   * second admin was indistinguishable from the owner in every client and in
   * every API check but store switching. Production has shops where a shop
   * assistant was given an admin account, so it is not hypothetical.
   */
  isStoreOwner?: boolean;
}

export interface CartItem {
  productId: string;
  name: string;
  price: number;
  quantity: number;
  stock: number; // To check against when increasing quantity
  returnedQuantity?: number;
  costPrice?: number; // Cost of the item at the time of sale
  /** "3 × Carton (24) + 5" when the line was sold by the pack. */
  soldAs?: string | null;
}

export interface Customer {
  id: string;
  name: string;
  email?: string;
  phone?: string;
  address?: {
    street: string;
    city: string;
    state: string;
    zip: string;
  };
  notes?: string;
  createdAt: string;
  storeCredit: number;
  accountBalance: number; // A/R Balance
  /** Pays wholesale prices at the till. */
  isWholesale?: boolean;
}

export interface Payment {
  id: string;
  date: string;
  amount: number;
  method: string;
  reference?: string;
}

export interface Sale {
  transactionId: string;
  timestamp: string;
  cart: CartItem[];
  total: number;
  subtotal: number;
  tax: number;
  discount: number;
  storeCreditUsed?: number;
  refundStatus: 'none' | 'partially_refunded' | 'fully_refunded';
  customerId?: string;
  customerName?: string;
  customerPhone?: string;
  attendedBy?: string;
  attendedById?: string;
  // New fields for invoicing
  paymentStatus: 'paid' | 'unpaid' | 'partially_paid';
  fulfillmentStatus?: 'pending' | 'fulfilled' | 'shipped' | 'cancelled'; // Default 'fulfilled' for POS
  channel?: 'pos' | 'online'; // Default 'pos'
  customerDetails?: {
    name: string;
    email?: string;
    phone?: string;
    address?: string;
  };
  amountPaid: number;
  cashReceived?: number;
  changeDue?: number;
  dueDate?: string;
  payments?: Payment[];
}

export interface Return {
  id: string;
  originalSaleId: string;
  timestamp: string;
  returnedItems: {
    productId: string;
    productName: string;
    quantity: number;
    reason: string;
    addToStock: boolean;
  }[];
  refundAmount: number;
  taxAmount: number;
  subtotalAmount: number;
  refundMethod: string;
}


export interface CustomAttribute {
  id: string;
  name: string;
}

export interface Category {
  id: string;
  name: string;
  parentId: string | null;
  attributes: CustomAttribute[];
  revenueAccountId?: string;
  cogsAccountId?: string;
}

export interface CountedItem {
  productId: string;
  name: string;
  sku: string;
  expected: number;
  counted: number | null; // null means not yet counted
}

export interface StockTakeSession {
  id: string;
  startTime: string;
  endTime?: string;
  status: 'active' | 'completed';
  items: CountedItem[];
}

export interface Supplier {
  id: string;
  name: string;
  contactPerson?: string;
  phone?: string;
  email?: string;
  address?: string;
  paymentTerms?: string;
  bankingDetails?: string;
  notes?: string;
}

export interface POItem {
  productId: string;
  productName: string;
  sku: string;
  quantity: number;
  costPrice: number; // Cost at time of order
  receivedQuantity: number;
}

export interface ReceptionEvent {
  date: string;
  items: {
    productId: string;
    productName: string;
    quantityReceived: number;
  }[];
}

export interface PurchaseOrder {
  id: string;
  poNumber: string; // e.g., PO-2024-001
  supplierId: string;
  supplierName: string; // denormalized for easy display
  status: 'draft' | 'ordered' | 'partially_received' | 'received' | 'canceled';
  items: POItem[];
  createdAt: string;
  orderedAt?: string;
  expectedAt?: string;
  receivedAt?: string;
  notes?: string;
  subtotal: number;
  shippingCost: number;
  tax: number;
  total: number;
  receptions?: ReceptionEvent[];
}

export interface StoreSettings {
  // Store Information
  name: string;
  address: string;
  phone: string;
  email: string;
  website: string;

  // Financial
  taxRate: number; // as a percentage, e.g., 10 for 10%
  currency: {
    symbol: string; // e.g., '$'
    code: string; // e.g., 'USD'
    position: 'before' | 'after';
  };

  // Receipt
  receiptMessage: string; // "Thank you for your purchase!"

  // Inventory
  lowStockThreshold: number; // Default reorder point if not set on product
  skuPrefix: string; // e.g., 'SP-'

  // POS
  enableStoreCredit: boolean;
  paymentMethods: { id: string; name: string; }[];
  supplierPaymentMethods: { id: string; name: string; }[];
  /**
   * Which till this store runs. 'hospitality' (restaurant, bar, cafe) sells
   * from a menu onto open bills; 'retail' is the product-grid till every store
   * had before the field existed, and stays the default.
   */
  businessMode?: 'retail' | 'hospitality';
  /** The till offers wholesale prices, quantity breaks and packs. */
  wholesaleEnabled?: boolean;

  // Accounting Mappings
  taxAccountId?: string;
  revenueAccountId?: string;
  cogsAccountId?: string;
  inventoryAccountId?: string;
  cashAccountId?: string;
  arAccountId?: string;
  apAccountId?: string;

  // Lenco
  lencoPublicKey?: string;
  lencoSecretKey?: string;
}

// --- Accounting Types ---

export type AccountType = 'asset' | 'liability' | 'equity' | 'revenue' | 'expense';

export interface Account {
  id: string;
  name: string;
  number: string; // e.g., '1010'
  type: AccountType;
  // Special sub-type for automatic transaction mapping
  subType?: 'cash' | 'accounts_receivable' | 'inventory' | 'accounts_payable' | 'gr_ir' | 'sales_tax_payable' | 'sales_revenue' | 'cogs' | 'store_credit_payable' | 'inventory_adjustment' | 'owner_drawings' | 'owner_equity' | 'freight_in' | 'mobile_money' | 'bank' | 'vat_input' | 'stock_revaluation' | 'kitchen_cost';
  balance: number;
  isDebitNormal: boolean; // true for assets, expenses. false for liability, equity, revenue
  description: string;
}

export interface JournalEntryLine {
  accountId: string;
  type: 'debit' | 'credit';
  amount: number;
  accountName: string; // denormalized for display
}

export interface JournalEntry {
  id: string;
  date: string;
  description: string;
  lines: JournalEntryLine[];
  source: {
    type: 'sale' | 'purchase' | 'manual' | 'payment';
    id?: string; // e.g., sale.transactionId or po.id
    /** The one row this entry books (a supplier payment, or `void:<id>`); unique per store. */
    lineId?: string;
  };
}

export interface SupplierPayment {
  id: string;
  date: string;
  amount: number;
  method: string;
  reference?: string; // e.g., check number
}

export interface SupplierInvoice {
  id: string;
  invoiceNumber: string; // From the supplier
  supplierId: string;
  supplierName: string;
  purchaseOrderId: string;
  poNumber: string;
  invoiceDate: string;
  dueDate: string;
  amount: number;
  amountPaid: number;
  status: 'unpaid' | 'partially_paid' | 'paid' | 'overdue';
  payments: SupplierPayment[];
}

export interface Expense {
  id: string;
  date: string;
  description: string;
  amount: number;
  expenseAccountId: string;
  expenseAccountName: string;
  paymentAccountId: string; // Cash or Accounts Payable
  paymentAccountName: string;
  category?: string;
  reference?: string;
  createdBy: string;
  createdAt: string;
}

export interface RecurringExpense {
  id: string;
  description: string;
  amount: number;
  expenseAccountId: string;
  expenseAccountName: string;
  paymentAccountId: string;
  paymentAccountName: string;
  category?: string;
  reference?: string;
  frequency: 'daily' | 'weekly' | 'monthly' | 'quarterly' | 'yearly';
  startDate: string;
  nextRunDate: string;
  status: 'active' | 'paused' | 'cancelled';
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}


// --- Lodge Types ---

/**
 * A sellable room. `productId` is the room-night item it charges as, so a stay
 * settles through the ordinary sale path; `rate` is this room's nightly price.
 */
export interface Room {
  id: string;
  storeId?: string;
  name: string;
  roomType: string;
  productId: string;
  rate: number;
  capacity?: number | null;
  note?: string | null;
  status: 'active' | 'out_of_service' | 'archived';
  createdAt: string;
  updatedAt: string;
  // Present on the rooms list: the booking holding this room on the asked-for
  // date, so a receptionist sees who is in it without a second call.
  currentBookingId?: string | null;
  currentGuestName?: string | null;
  currentGuestPhone?: string | null;
  currentCheckIn?: string | null;
  currentCheckOut?: string | null;
  currentStatus?: RoomBooking['status'] | null;
  currentSaleId?: string | null;
}

/**
 * A stay. `checkOut` is EXCLUSIVE — the day the guest leaves, which is a day
 * the room can be let to somebody else.
 *
 * `roomName`, `productId` and `rate` are snapshots taken when the booking was
 * made, so renaming a room or repricing a type never rewrites history.
 * `saleId` is the sale that settled it, and the only link to the ledger.
 */
export interface RoomBooking {
  id: string;
  storeId?: string;
  roomId: string;
  productId: string;
  roomName: string;
  guestName: string;
  guestPhone?: string | null;
  customerId?: string | null;
  /** 'YYYY-MM-DD' */
  checkIn: string;
  /** 'YYYY-MM-DD', exclusive */
  checkOut: string;
  rate: number;
  status: 'reserved' | 'checked_in' | 'checked_out' | 'cancelled' | 'no_show';
  saleId?: string | null;
  note?: string | null;
  cancelReason?: string | null;
  createdBy?: string | null;
  createdByName?: string | null;
  createdAt: string;
  updatedAt: string;
  checkedInAt?: string | null;
  checkedOutAt?: string | null;
  cancelledAt?: string | null;
  /** Derived, not stored: nights between checkIn and checkOut. */
  nights?: number;
  /** Derived: rate × nights, before tax and before any discount. */
  amount?: number;
}

// --- System Types ---

export interface AuditLog {
  id: string;
  timestamp: string;
  userId: string;
  userName: string;
  action: string;
  details: string; // e.g., "Product: 'Coffee Mug' (SKU: 12345)"
  storeId?: string; // tenant scope
}