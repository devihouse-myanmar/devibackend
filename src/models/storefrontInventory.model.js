import mongoose from "mongoose";

const storefrontInventorySchema = new mongoose.Schema(
  {
    storefrontId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "LocationProfile",
      required: [true, "Storefront is required"],
    },
    inventoryId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Inventory",
      required: [true, "Product is required"],
    },
    quantity: {
      type: Number,
      required: [true, "Quantity is required"],
      min: [0, "Quantity cannot be negative"],
      default: 0,
    },
    // Low stock alert flag (calculated based on Inventory reorderPoint)
    isLowStock: {
      type: Boolean,
      default: false,
    },
    lastUpdated: {
      type: Date,
      default: Date.now,
    },
    discount: {
      type: {
        type: String,
        enum: {
          values: ["percentage", "fixed"],
          message: "Discount type must be percentage or fixed",
        },
        default: "percentage",
      },
      value: {
        type: Number,
        min: [0, "Discount value cannot be negative"],
        default: 0,
        validate: {
          validator: function (val) {
            const discType = this?.discount?.type || this?.type;
            if (discType === "percentage" && val > 100) {
              return false;
            }
            return true;
          },
          message: "Percentage discount cannot exceed 100%",
        },
      },
      startDate: { type: Date, default: null },
      endDate: {
        type: Date,
        default: null,
        validate: {
          validator: function (val) {
            const start = this?.discount?.startDate || this?.startDate;
            if (val && start && new Date(val) < new Date(start)) {
              return false;
            }
            return true;
          },
          message: "Discount end date cannot be earlier than start date",
        },
      },
      isActive: { type: Boolean, default: false },
      channel: {
        type: String,
        enum: {
          values: ["all", "ecommerce", "pos"],
          message: "Discount channel must be all, ecommerce, or pos",
        },
        default: "all",
      },
      updatedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Admin",
        default: null,
      },
    },
  },
  {
    timestamps: true,
    id: false,
    toJSON: { virtuals: true },
    toObject: { virtuals: true },
  }
);

// Compound unique index: One stock record per product per storefront
storefrontInventorySchema.index(
  { inventoryId: 1, storefrontId: 1 },
  { unique: true }
);

// Indexes for better query performance
storefrontInventorySchema.index({ storefrontId: 1 });
storefrontInventorySchema.index({ inventoryId: 1 });
storefrontInventorySchema.index({ storefrontId: 1, isLowStock: 1 }); // For low stock queries per storefront
storefrontInventorySchema.index({ storefrontId: 1, "discount.isActive": 1 });
storefrontInventorySchema.index({ quantity: 1 }); // For sorting by quantity

// Virtual for available quantity (same as quantity since we don't track reservations here)
storefrontInventorySchema.virtual("availableQuantity").get(function () {
  return this.quantity;
});

// Static method to find or create stock record
storefrontInventorySchema.statics.findOrCreateStock = async function (
  inventoryId,
  storefrontId
) {
  let stock = await this.findOne({ inventoryId, storefrontId });

  if (!stock) {
    stock = await this.create({
      inventoryId,
      storefrontId,
      quantity: 0,
    });
  }

  return stock;
};

// Instance method to add stock (for transfers/receiving)
storefrontInventorySchema.methods.addStock = function (amount) {
  if (amount < 0) {
    throw new Error("Amount must be positive");
  }
  this.quantity += amount;
  this.lastUpdated = new Date();
  return this.save();
};

// Instance method to remove stock (for sales/adjustments)
storefrontInventorySchema.methods.removeStock = function (amount) {
  if (amount < 0) {
    throw new Error("Amount must be positive");
  }
  if (this.quantity < amount) {
    throw new Error("Insufficient stock");
  }
  this.quantity -= amount;
  this.lastUpdated = new Date();
  return this.save();
};

const StorefrontInventory = mongoose.model(
  "StorefrontInventory",
  storefrontInventorySchema
);
export default StorefrontInventory;
