import mongoose from "mongoose";

export const POS_ONLINE_METHODS = ["messenger", "viber", "tiktok"];

const orderProductsSchema = new mongoose.Schema({
  inventoryId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "Inventory",
    required: [true, "Inventory ID is required"],
  },
  quantity: {
    type: Number,
    required: [true, "Quantity is required"],
    min: [1, "Quantity must be at least 1"],
  },
  unitPrice: {
    type: Number,
    required: [true, "Unit price is required"],
    min: [0, "Unit price cannot be negative"],
  },
  buyingPrice: {
    type: Number,
    min: [0, "Buying price cannot be negative"],
    default: null,
  },
  originalUnitPrice: {
    type: Number,
    min: [0, "Original unit price cannot be negative"],
    default: null,
  },
  itemDiscount: {
    type: {
      type: String,
      enum: {
        values: ["percentage", "fixed", null],
        message: "Discount type must be percentage, fixed, or null",
      },
      default: null,
    },
    value: { type: Number, default: 0 },
    amount: { type: Number, default: 0 },
  },
});

const orderSchema = new mongoose.Schema(
  {
    orderNumber: {
      type: String,
      unique: true,
      sparse: true, // Allows null values during creation before orderNumber is assigned
      trim: true,
      uppercase: true,
    },
    storefrontId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "LocationProfile",
      required: [true, "Storefront is required"],
    },
    ordersProducts: {
      type: [orderProductsSchema],
      default: [],
    },
    creditPersonId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "CreditPerson",
      default: null,
    },
    customerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Customer",
      immutable: true,
      select: false,
      default: null,
    },
    subTotal: {
      type: Number,
      default: null,
      min: [0, "Subtotal cannot be negative"],
    },
    tax: {
      type: Number,
      default: 0,
      min: [0, "Tax cannot be negative"],
    },
    discount: {
      type: Number,
      default: 0,
      min: [0, "Discount cannot be negative"],
    },
    finalAmount: {
      type: Number,
      required: [true, "Final amount is required"],
      min: [0, "Final amount cannot be negative"],
    },
    paidAmount: {
      type: Number,
      default: 0,
      min: [0, "Paid amount cannot be negative"],
    },
    extraChange: {
      type: Number,
      default: 0,
      min: [0, "Extra change cannot be negative"],
    },
    orderSource: {
      type: String,
      enum: {
        values: ["pos", "ecommerce"],
        message: "Order source must be pos or ecommerce",
      },
      default: "pos",
    },
    posOrderMethod: {
      type: String,
      enum: [...POS_ONLINE_METHODS, null],
      default: null,
    },
    orderStatus: {
      type: String,
      enum: {
        values: [
          "pending",
          "confirmed",
          "packaged",
          "dispatched",
          "shipped",
          "delivered",
          "completed",
          "cancelled",
        ],
        message:
          "Order status must be pending, confirmed, packaged, dispatched, shipped, delivered, completed, or cancelled",
      },
      default: "pending",
    },
    soldBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Admin",
      required: function () {
        return this.orderSource === "pos";
      },
      default: null,
    },
    customerInfo: {
      name: { type: String, trim: true, default: null },
      phone: { type: String, trim: true, default: null },
      address: { type: String, trim: true, default: null },
      township: { type: String, trim: true, default: null },
      city: { type: String, trim: true, default: "Yangon" },
    },
    deliveryInfo: {
      deliMethod: {
        type: String,
        enum: ["deli_service", "car_gate"],
        default: "deli_service",
      },
      gateName: { type: String, trim: true, default: "" },
      deliFee: { type: Number, default: 0, min: 0 },
      feeSource: {
        type: String,
        enum: ["cod", "township", "carGate", "freeCustomer", "event", "pending", "manual", null],
        default: null,
      },
      feePending: { type: Boolean, default: false },
      calculatedDeliFee: { type: Number, default: null },
      carGate: {
        gateName: { type: String, trim: true, default: "" },
        destination: { type: String, trim: true, default: "" },
        busLine: { type: String, trim: true, default: "" },
        receiverName: { type: String, trim: true, default: "" },
        receiverPhone: { type: String, trim: true, default: "" },
      },
      feeAdjustments: [
        {
          from: { type: Number, default: 0 },
          to: { type: Number, default: 0 },
          reason: { type: String, trim: true, default: "" },
          by: { type: mongoose.Schema.Types.ObjectId, ref: "Admin" },
          at: { type: Date, default: Date.now },
        },
      ],
    },
    paymentInfo: {
      paymentMethod: {
        type: String,
        enum: ["cod", "cash_down", "cash", "credit"],
        default: "cod",
      },
      paymentProvider: {
        type: String,
        enum: ["kpay", "aya", "wave", "uabpay", "cbpay", "bank_transfer", null],
        default: null,
      },
      paymentScreenshot: { type: String, default: null },
      paymentScreenshotKey: { type: String, default: null },
      paymentStatus: {
        type: String,
        enum: ["unpaid", "pending_verification", "paid", "refunded"],
        default: "unpaid",
      },
      accountSnapshot: {
        accountId: { type: mongoose.Schema.Types.ObjectId, ref: "PaymentAccount", default: null },
        version: { type: Number, default: null },
        provider: { type: String, default: null },
        displayName: { type: String, default: null },
        accountName: { type: String, default: null },
        accountNumber: { type: String, default: null },
        qrSha256: { type: String, default: null },
      },
    },
    isDeleted: {
      type: Boolean,
      default: false,
    },
    deletedAt: {
      type: Date,
      default: null,
    },
    paymentType: {
      type: String,
      enum: ["credit", "paid"],
      default: "paid",
    },
    paymentMethod: {
      type: String,
      default: "cash",
    },
    note: {
      type: String,
      default: "",
      trim: true,
      maxlength: [500, "Note cannot exceed 500 characters"],
    },
  },
  {
    timestamps: true,
    id: false,
    toJSON: { virtuals: true },
    toObject: { virtuals: true },
  },
);

// Pre-save middleware to calculate extraChange if paidAmount or finalAmount changed
orderSchema.pre("save", async function () {
  // Auto-calculate extraChange if paidAmount and finalAmount are both set
  // This ensures extraChange = paidAmount - finalAmount (when positive)
  if (
    this.paidAmount != null &&
    this.finalAmount != null &&
    (this.isModified("paidAmount") ||
      this.isModified("finalAmount") ||
      this.isNew)
  ) {
    this.extraChange = Math.max(0, this.paidAmount - this.finalAmount);
  }
});

// Virtual for total paid amount (initial + all credit records)
// Note: This requires CreditRecords to be populated or calculated separately
orderSchema.virtual("totalPaidAmount").get(async function () {
  // This virtual won't work with async in getter
  // Use instance method instead for async calculation
  return null;
});

// Instance method to calculate total paid amount (including CreditRecords)
// Note: order.paidAmount is now updated when credit payments are recorded,
// so this method returns order.paidAmount directly.
// This denormalizes the data for better query performance.
orderSchema.methods.calculateTotalPaidAmount = async function (session = null) {
  // Since order.paidAmount is updated when credit payments are recorded,
  // it already includes the initial payment + all credit record payments
  return this.paidAmount || 0;
};

// Instance method to calculate remaining balance accurately
orderSchema.methods.calculateRemainingBalance = async function () {
  const totalPaid = await this.calculateTotalPaidAmount();
  if (this.finalAmount == null) {
    return null;
  }
  return Math.max(0, this.finalAmount - totalPaid);
};

// Virtual for remaining balance (synchronous - only uses initial paidAmount)
// For accurate calculation with CreditRecords, use calculateRemainingBalance() method
orderSchema.virtual("remainingBalance").get(function () {
  if (this.finalAmount == null || this.paidAmount == null) {
    return null;
  }
  // Note: This only considers initial payment, not CreditRecords
  // Use calculateRemainingBalance() method for accurate calculation
  return Math.max(0, this.finalAmount - this.paidAmount);
});

// Static method to generate order number
// Format: {prefixType}-YYYY-MM-DD-NNNNNN (e.g., ORD-2024-01-15-000001 or ECO-2024-01-15-000001)
// This format supports up to 999,999 orders per day
// Accepts optional date and prefixType ("ORD" or "ECO")
orderSchema.statics.generateOrderNumber = async function (
  date = null,
  prefixType = "ORD"
) {
  const now = date ? new Date(date) : new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  const prefix = `${prefixType}-${year}-${month}-${day}-`;

  // Include soft-deleted orders: their order numbers are still unique and cannot be reused.
  const latestOrder = await this.findOne({
    orderNumber: new RegExp(`^${prefixType}-${year}-${month}-${day}-`),
  })
    .sort({ orderNumber: -1 })
    .select("orderNumber");

  let sequence = 1;
  if (latestOrder && latestOrder.orderNumber) {
    // Extract sequence number from format: PREFIX-YYYY-MM-DD-NNNNNN
    const parts = latestOrder.orderNumber.split("-");
    if (parts.length === 5) {
      // Format: ["PREFIX", "YYYY", "MM", "DD", "NNNNNN"]
      const latestSequence = parseInt(parts[4], 10);
      if (!isNaN(latestSequence)) {
        sequence = latestSequence + 1;
      }
    }
  }

  // Validate sequence doesn't exceed daily limit
  if (sequence > 999999) {
    throw new Error(
      `Daily order limit reached. Maximum 999,999 orders per day allowed.`,
    );
  }

  // Format: PREFIX-YYYY-MM-DD-NNNNNN
  return `${prefix}${sequence.toString().padStart(6, "0")}`;
};

// Indexes for better query performance
orderSchema.index({ storefrontId: 1 });
orderSchema.index({ isDeleted: 1 });
orderSchema.index({ orderSource: 1 }); // For ecommerce vs pos queries
orderSchema.index({ customerId: 1, orderSource: 1, isDeleted: 1, createdAt: -1, _id: -1 }, {
  partialFilterExpression: { customerId: { $type: "objectId" } },
});
orderSchema.index({ createdAt: -1 }); // For recent orders
// Note: orderNumber index is automatically created by unique: true in schema
orderSchema.index({ storefrontId: 1, isDeleted: 1 }); // Compound index for common queries
orderSchema.index({ orderStatus: 1 }); // For status filtering
orderSchema.index({ creditPersonId: 1 }); // For credit person queries
orderSchema.index({ paymentType: 1 }); // For filtering by payment type
orderSchema.index({ "paymentInfo.paymentStatus": 1 }); // For payment verification queries

// Performance indexes for orderNumber queries (used in generateOrderNumber)
orderSchema.index({ orderNumber: 1, isDeleted: 1 }); // For finding latest order by date prefix
orderSchema.index({ orderNumber: 1, createdAt: -1 }); // For sorting by orderNumber and date

const Order = mongoose.model("Order", orderSchema);

export default Order;
