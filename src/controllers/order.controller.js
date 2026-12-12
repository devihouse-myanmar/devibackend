import mongoose from "mongoose";
import Order, { POS_ONLINE_METHODS } from "../models/orders.model.js";
import StorefrontInventory from "../models/storefrontInventory.model.js";
import Inventory from "../models/inventory.model.js";
import CreditPerson from "../models/creditPersona.model.js";
import CreditRecord from "../models/creditRecord.model.js";
import { asyncErrorHandler } from "../utils/asyncErrorHandler.js";
import CustomError from "../utils/customError.js";
import { createDateFilter } from "../utils/dateFilter.utils.js";
import { createStockAuditLog } from "../services/stockAuditLog.service.js";
import { getWholesalePrice, resolveUnitPrice } from "../utils/pricing.utils.js";
import { deductStorefrontStock, requireMainStorefront } from "../services/sharedStock.service.js";

const POS_ONLINE_PAYMENTS = ["cod", "cash_down"];
const POS_ORDER_TYPES = ["all", "offline", "online"];

// Create new order with ACID properties and stock deduction
export const createOrder = asyncErrorHandler(async (req, res, next) => {
  const {
    storefrontId,
    ordersProducts,
    subTotal,
    tax = 0,
    discount = 0,
    finalAmount,
    paidAmount,
    paymentType = "paid",
    paymentMethod = "cash",
    posOrderMethod,
    creditPersonId,
    orderDate,
    note,
  } = req.body;
  const soldBy = req.user._id;
  const isOnline = posOrderMethod !== undefined;
  if (isOnline && !POS_ONLINE_METHODS.includes(posOrderMethod)) {
    throw new CustomError(400, "Select Messenger, Viber, or TikTok for an online POS order");
  }
  if (isOnline && (paymentType !== "paid" || !POS_ONLINE_PAYMENTS.includes(paymentMethod))) {
    throw new CustomError(400, "Select COD or Cash Down for an online POS order");
  }
  if (!isOnline && POS_ONLINE_PAYMENTS.includes(paymentMethod)) {
    throw new CustomError(400, "Select Messenger, Viber, or TikTok before recording COD or Cash Down");
  }

  // Validate required fields
  if (!storefrontId) {
    return next(new CustomError(400, "Storefront ID is required"));
  }

  if (!mongoose.Types.ObjectId.isValid(storefrontId)) {
    return next(new CustomError(400, "Invalid storefront ID format"));
  }

  if (
    !ordersProducts ||
    !Array.isArray(ordersProducts) ||
    ordersProducts.length === 0
  ) {
    return next(new CustomError(400, "Order must have at least one product"));
  }

  // Validate paymentType
  const validPaymentTypes = ["credit", "paid"];
  if (paymentType && !validPaymentTypes.includes(paymentType)) {
    return next(
      new CustomError(
        400,
        `Invalid payment type. Allowed values: ${validPaymentTypes.join(", ")}`,
      ),
    );
  }

  // Validate creditPersonId
  if (creditPersonId) {
    if (!mongoose.Types.ObjectId.isValid(creditPersonId)) {
      return next(new CustomError(400, "Invalid credit person ID format"));
    }
  }

  // Validate product structure
  for (let i = 0; i < ordersProducts.length; i++) {
    const product = ordersProducts[i];

    if (!product?.inventoryId) {
      return next(
        new CustomError(400, `Product at index ${i}: Inventory ID is required`),
      );
    }

    if (!mongoose.Types.ObjectId.isValid(product.inventoryId)) {
      return next(
        new CustomError(
          400,
          `Product at index ${i}: Invalid inventory ID format`,
        ),
      );
    }

    if (!Number.isFinite(Number(product.quantity)) || Number(product.quantity) < 1) {
      return next(
        new CustomError(
          400,
          `Product at index ${i}: Quantity must be at least 1`,
        ),
      );
    }
  }

  // Validate numeric fields
  if (tax < 0) {
    return next(new CustomError(400, "Tax cannot be negative"));
  }

  if (discount < 0) {
    return next(new CustomError(400, "Discount cannot be negative"));
  }

  if (!paidAmount && paidAmount !== 0) {
    return next(new CustomError(400, "Paid amount is required"));
  }

  if (paidAmount < 0) {
    return next(new CustomError(400, "Paid amount cannot be negative"));
  }

  // Validate orderDate if provided
  if (orderDate) {
    const now = new Date();
    const parsedDate = new Date(orderDate);
    if (isNaN(parsedDate.getTime())) {
      return next(new CustomError(400, "Invalid order date format"));
    }
    const parsedDateOnly = new Date(parsedDate.getFullYear(), parsedDate.getMonth(), parsedDate.getDate());
    const todayOnly = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    if (parsedDateOnly > todayOnly) {
      return next(new CustomError(400, "Order date cannot be in the future"));
    }
  }

  // Start MongoDB session for transaction
  const session = await mongoose.startSession();

  // Retry logic for handling duplicate order numbers
  const maxRetries = 3;
  let retryCount = 0;
  let orderNumber;
  let orderCreated = false;
  let newOrder;
  let lastError = null;

  try {
    while (retryCount < maxRetries && !orderCreated) {
      try {
        // Generate order number (before transaction to allow retry)
        orderNumber = await Order.generateOrderNumber(orderDate);

        // Start transaction
        await session.withTransaction(async () => {
          const storefront = await requireMainStorefront(undefined, session);
          if (!storefront._id.equals(storefrontId)) {
            throw new CustomError(409, "POS stock has moved to the Main Store. Reload POS before checking out.", "MAIN_STOREFRONT_CHANGED");
          }

          // 1a. Validate credit person exists if creditPersonId is provided
          let creditPerson = null;
          if (creditPersonId) {
            creditPerson =
              await CreditPerson.findById(creditPersonId).session(session);

            if (!creditPerson) {
              throw new CustomError(404, "Credit person not found");
            }

            // Check if credit person is blacklisted
            if (creditPerson.blacklist) {
              throw new CustomError(
                400,
                `Cannot create order for blacklisted credit person: ${
                  creditPerson.blacklistReason || "No reason provided"
                }`,
              );
            }
          }

          // 2. Validate all inventory items exist and get their selling prices
          const inventoryIds = ordersProducts.map(
            (p) => new mongoose.Types.ObjectId(p.inventoryId),
          );

          const inventoryItems = await Inventory.find({
            _id: { $in: inventoryIds },
          }).session(session);

          if (inventoryItems.length !== inventoryIds.length) {
            const foundIds = inventoryItems.map((item) => item._id.toString());
            const missingIds = inventoryIds.filter(
              (id) => !foundIds.includes(id.toString()),
            );
            throw new CustomError(
              404,
              `Inventory items not found: ${missingIds.join(", ")}`,
            );
          }

          // Map inventory items by ID for easy lookup
          const inventoryMap = new Map();
          inventoryItems.forEach((item) => {
            inventoryMap.set(item._id.toString(), item);
          });

          // Pre-load StorefrontInventory records before price calculation to resolve storefront discounts
          const stockRecords = await StorefrontInventory.find(
            {
              inventoryId: { $in: inventoryIds },
              storefrontId: storefrontId,
            },
            null,
            { session },
          );
          const stockMap = new Map();
          stockRecords.forEach((rec) => {
            stockMap.set(rec.inventoryId.toString(), rec);
          });

          // 3. Prepare order products with unitPrice from current sellingPrice/discount/wholesale
          const validatedProducts = [];
          let calculatedSubTotal = 0;

          for (const product of ordersProducts) {
            const inventoryId = new mongoose.Types.ObjectId(
              product.inventoryId,
            );
            const inventoryItem = inventoryMap.get(inventoryId.toString());

            if (!inventoryItem) {
              throw new CustomError(
                404,
                `Inventory item not found: ${product.inventoryId}`,
              );
            }

            if (
              inventoryItem.sellingPrice === undefined ||
              inventoryItem.sellingPrice === null
            ) {
              throw new CustomError(
                400,
                `Product '${inventoryItem.productCode}' (${inventoryItem.productName}) does not have a selling price set`,
              );
            }

            if (inventoryItem.sellingPrice < 0) {
              throw new CustomError(
                400,
                `Product '${inventoryItem.productCode}' (${inventoryItem.productName}) has an invalid selling price: ${inventoryItem.sellingPrice}`,
              );
            }

            const stockRecord = stockMap.get(inventoryId.toString());
            const pricing = resolveUnitPrice({
              inventory: inventoryItem,
              stockRecord,
              quantity: product.quantity,
              channel: "pos",
            });

            const unitPrice = pricing.unitPrice;
            const productSubTotal = product.quantity * unitPrice;
            calculatedSubTotal += productSubTotal;

            validatedProducts.push({
              inventoryId,
              quantity: product.quantity,
              unitPrice,
              originalUnitPrice: pricing.originalUnitPrice,
              itemDiscount: pricing.itemDiscount,
              buyingPrice: inventoryItem.buyingPrice || 0,
            });
          }

          // Use provided subTotal or calculated one
          const finalSubTotal =
            subTotal !== undefined && subTotal !== null
              ? subTotal
              : calculatedSubTotal;

          // Calculate finalAmount if not provided
          const calculatedFinalAmount =
            finalAmount !== undefined && finalAmount !== null
              ? finalAmount
              : finalSubTotal + tax - discount;

          if (calculatedFinalAmount < 0) {
            throw new CustomError(400, "Final amount cannot be negative");
          }
          if (isOnline && Number(paidAmount) !== Number(calculatedFinalAmount)) {
            throw new CustomError(400, "Online POS orders must be paid in full");
          }

          // 4. Reserve quantity from the same stock rows used by online checkout.
          for (const product of validatedProducts) {
            const inventoryItem = inventoryMap.get(
              product.inventoryId.toString(),
            );
            const productLabel = inventoryItem
              ? `'${inventoryItem.productCode}' (${inventoryItem.productName})`
              : product.inventoryId;

            await deductStorefrontStock({ storefrontId, inventoryId: product.inventoryId,
              quantity: Number(product.quantity), session, productLabel });
          }

          // 5. Create order with calculated values
          const orderData = {
            orderNumber,
            storefrontId: new mongoose.Types.ObjectId(storefrontId),
            ordersProducts: validatedProducts,
            creditPersonId: creditPersonId
              ? new mongoose.Types.ObjectId(creditPersonId)
              : null,
            subTotal: finalSubTotal,
            tax,
            discount,
            finalAmount: calculatedFinalAmount,
            paidAmount,
            paymentType: paymentType || "paid",
            paymentMethod: paymentMethod || "cash",
            orderStatus: "completed",
            ...(isOnline && {
              posOrderMethod,
              paymentInfo: { paymentMethod, paymentStatus: "paid" },
            }),
            soldBy,
            note: note || "",
          };

          if (orderDate) {
            const parsed = new Date(orderDate);
            const now = new Date();
            parsed.setHours(now.getHours(), now.getMinutes(), now.getSeconds(), now.getMilliseconds());
            orderData.createdAt = parsed;
          }

          newOrder = await Order.create([orderData], { session });
          newOrder = newOrder[0];

          // 7. Populate references for response (inside transaction for consistency)
          await newOrder.populate("storefrontId", "locationName locationCode");
          await newOrder.populate(
            "ordersProducts.inventoryId",
            "productName productCode SKU",
          );

        });
        orderCreated = true;

        // If we reach here, order was created successfully
        // Send response outside the transaction
        res.status(201).json({
          success: true,
          message: "Order created successfully",
          data: newOrder,
        });
        return; // Exit the retry loop
      } catch (error) {
        // Handle transaction errors
        // If it's a CustomError (validation errors, etc.), pass it to error handler
        if (error instanceof CustomError) {
          return next(error);
        }

        // Handle MongoDB duplicate key errors - retry with new order number
        if (error.code === 11000) {
          retryCount++;
          if (retryCount < maxRetries) {
            // Wait a bit before retrying (exponential backoff)
            await new Promise((resolve) =>
              setTimeout(resolve, 100 * retryCount),
            );
            // Continue to next iteration of retry loop
            continue;
          } else {
            // Max retries reached
            return next(
              new CustomError(
                500,
                "Failed to generate unique order number after multiple attempts. Please try again.",
              ),
            );
          }
        }

        // For other errors, store error and break out of retry loop
        lastError = error;
        break;
      }
    }

    // If we exit the loop without creating order, handle the error
    if (!orderCreated) {
      // Handle validation errors
      if (!lastError) {
        lastError = new Error("Order creation failed after retries");
      }
      if (lastError.name === "ValidationError") {
        const errors = Object.values(lastError.errors).map(
          (val) => val.message,
        );
        return next(
          new CustomError(400, `Validation error: ${errors.join(". ")}`),
        );
      }

      // For other errors, log and return with actual error message
      console.error("Order creation error:", lastError);
      const errorMessage =
        lastError?.message || String(lastError) || "Unknown error occurred";
      return next(
        new CustomError(500, `Order creation failed: ${errorMessage}`),
      );
    }
  } catch (error) {
    // Handle any errors that escape the retry loop
    // If it's a CustomError, pass it to error handler
    if (error instanceof CustomError) {
      return next(error);
    }

    // Handle validation errors
    if (error.name === "ValidationError") {
      const errors = Object.values(error.errors).map((val) => val.message);
      return next(
        new CustomError(400, `Validation error: ${errors.join(". ")}`),
      );
    }

    // Handle MongoDB duplicate key errors (shouldn't reach here with retry logic, but just in case)
    if (error.code === 11000) {
      return next(
        new CustomError(400, "Order number already exists. Please try again."),
      );
    }

    // For other errors, log and return with actual error message
    console.error("Order creation error:", error);
    const errorMessage =
      error?.message || String(error) || "Unknown error occurred";
    return next(new CustomError(500, `Order creation failed: ${errorMessage}`));
  } finally {
    // Always end the session
    await session.endSession();
  }
});

export const getAllOrders = asyncErrorHandler(async (req, res, next) => {
  // Build query filter
  const filter = {
    isDeleted: false,
  };

  // Extract query parameters
  const {
    storefrontId,
    paymentType,
    paymentMethod,
    creditPersonId,
    orderSource,
    orderStatus,
    paymentStatus,
    posOrderType,
    posOrderMethod,
    channel,
  } = req.query;

  if (storefrontId !== undefined && storefrontId !== "" && storefrontId !== "all") {
    if (!mongoose.Types.ObjectId.isValid(storefrontId)) {
      return next(new CustomError(400, "Invalid storefront ID format"));
    }
    filter.storefrontId = new mongoose.Types.ObjectId(storefrontId);
  }

  // Add orderSource filter if provided (pos or ecommerce)
  if (orderSource !== undefined && orderSource !== "") {
    filter.orderSource = orderSource.trim().toLowerCase();
  }
  if (posOrderType !== undefined) {
    if (!POS_ORDER_TYPES.includes(posOrderType) || (filter.orderSource && filter.orderSource !== "pos")) {
      throw new CustomError(400, "Invalid POS order type");
    }
    filter.orderSource = { $in: ["pos", null] };
    if (posOrderType === "offline") filter.posOrderMethod = null;
    if (posOrderType === "online") filter.posOrderMethod = { $in: POS_ONLINE_METHODS };
  }
  if (posOrderMethod !== undefined) {
    if (posOrderType !== "online" || !POS_ONLINE_METHODS.includes(posOrderMethod)) {
      throw new CustomError(400, "Invalid online POS order method");
    }
    filter.posOrderMethod = posOrderMethod;
  }
  if (channel !== undefined && channel !== "" && channel !== "all") {
    if (channel === "online") {
      filter.orderSource = { $in: ["pos", null] };
      filter.posOrderMethod = { $in: POS_ONLINE_METHODS };
    } else if (channel === "offline") {
      filter.orderSource = { $in: ["pos", null] };
      filter.posOrderMethod = { $nin: POS_ONLINE_METHODS };
    } else if (channel === "ecommerce") {
      filter.orderSource = "ecommerce";
    } else {
      throw new CustomError(400, "Invalid sales channel");
    }
  }

  // Add orderStatus filter if provided
  if (orderStatus !== undefined && orderStatus !== "") {
    filter.orderStatus = orderStatus.trim().toLowerCase();
  }

  // Add paymentStatus filter if provided
  if (paymentStatus !== undefined && paymentStatus !== "") {
    filter["paymentInfo.paymentStatus"] = paymentStatus.trim().toLowerCase();
  }

  // Add creditPersonId filter if provided
  if (creditPersonId !== undefined && creditPersonId !== "") {
    if (!mongoose.Types.ObjectId.isValid(creditPersonId)) {
      return next(new CustomError(400, "Invalid credit person ID format"));
    }
    filter.creditPersonId = new mongoose.Types.ObjectId(creditPersonId);
  }

  // Add paymentType filter if provided
  if (paymentType !== undefined && paymentType !== "") {
    const validPaymentTypes = ["credit", "paid"];
    if (!validPaymentTypes.includes(paymentType)) {
      return next(
        new CustomError(
          400,
          `Invalid payment type. Allowed values: ${validPaymentTypes.join(
            ", ",
          )}`,
        ),
      );
    }
    filter.paymentType = paymentType;
  }

  // Add paymentMethod filter if provided
  if (paymentMethod !== undefined && paymentMethod !== "") {
    // Common payment methods: cash, card, bank_transfer, mobile_payment, etc.
    // Use case-insensitive regex to match both 'foc' and 'FOC' etc.
    if (posOrderType === "online") {
      if (!POS_ONLINE_PAYMENTS.includes(paymentMethod)) {
        throw new CustomError(400, "Invalid online POS payment method");
      }
      filter.paymentMethod = paymentMethod;
    } else {
      filter.paymentMethod = new RegExp(`^${paymentMethod.trim()}$`, "i");
    }
  }

  // Add date range filter using dateFilter utility
  try {
    const dateFilter = createDateFilter(req.query, "createdAt", false);
    Object.assign(filter, dateFilter);
  } catch (error) {
    // If it's a CustomError, pass it to error handler
    if (error instanceof CustomError) {
      return next(error);
    }
    // For other errors, wrap and pass
    return next(new CustomError(400, error.message || "Invalid date filter"));
  }

  const orders = await Order.find(filter)
    .populate("storefrontId", "locationName locationCode")
    .populate("ordersProducts.inventoryId", "productName productCode SKU color size")
    .populate("creditPersonId", "name phone address blacklist blacklistReason")
    .populate("soldBy", "name role")
    .sort({ createdAt: -1 });

  res.status(200).json({
    success: true,
    message: "Orders fetched successfully",
    data: orders,
  });
});

export const getOrders = asyncErrorHandler(async (req, res, next) => {
  const { orderId } = req.params;
  if (!mongoose.Types.ObjectId.isValid(orderId)) {
    return next(new CustomError(400, "Invalid order ID format"));
  }
  const order = await Order.findOne({ _id: orderId, isDeleted: false })
    .populate("storefrontId", "locationName locationCode")
    .populate(
      "ordersProducts.inventoryId",
      "productName productCode SKU color size category sellingPrice wholesalePrices",
    )
    .populate("creditPersonId", "name phone address blacklist blacklistReason")
    .populate("soldBy", "name role");

  if (!order) {
    return next(new CustomError(404, "Order not found"));
  }

  res.status(200).json({
    success: true,
    message: "Order fetched successfully",
    data: order,
  });
});

// Update/add credit person ID to an order
export const updateOrderCreditPersonId = asyncErrorHandler(
  async (req, res, next) => {
    const { orderId } = req.params;
    const { creditPersonId } = req.body;

    // Validate orderId
    if (!mongoose.Types.ObjectId.isValid(orderId)) {
      return next(new CustomError(400, "Invalid order ID format"));
    }

    // Validate creditPersonId is provided
    if (!creditPersonId) {
      return next(new CustomError(400, "Credit person ID is required"));
    }

    if (!mongoose.Types.ObjectId.isValid(creditPersonId)) {
      return next(new CustomError(400, "Invalid credit person ID format"));
    }

    // Start MongoDB session for transaction
    const session = await mongoose.startSession();

    try {
      // Start transaction
      await session.withTransaction(async () => {
        // 1. Validate order exists and is not deleted
        const order = await Order.findById(orderId).session(session);

        if (!order) {
          throw new CustomError(404, "Order not found");
        }

        if (order.isDeleted) {
          throw new CustomError(400, "Cannot update deleted order");
        }

        // 2. Validate credit person exists
        const creditPerson =
          await CreditPerson.findById(creditPersonId).session(session);

        if (!creditPerson) {
          throw new CustomError(404, "Credit person not found");
        }

        // 4. Check if credit person is blacklisted
        if (creditPerson.blacklist) {
          throw new CustomError(
            400,
            `Cannot add blacklisted credit person to order: ${
              creditPerson.blacklistReason || "No reason provided"
            }`,
          );
        }

        // 5. Update order with credit person ID
        order.creditPersonId = new mongoose.Types.ObjectId(creditPersonId);
        await order.save({ session });

        // 6. Populate references for response
        await order.populate("storefrontId", "storefrontName storefrontCode");
        await order.populate("creditPersonId", "name phone address");
        await order.populate(
          "ordersProducts.inventoryId",
          "productName productCode SKU",
        );

        // 7. Send response
        res.status(200).json({
          success: true,
          message: "Credit person ID updated successfully",
          data: order,
        });
      });
    } catch (error) {
      // Handle transaction errors
      if (error instanceof CustomError) {
        return next(error);
      }

      // Handle validation errors
      if (error.name === "ValidationError") {
        const errors = Object.values(error.errors).map((val) => val.message);
        return next(
          new CustomError(400, `Validation error: ${errors.join(". ")}`),
        );
      }

      // For other errors, log and return with actual error message
      console.error("Update credit person ID error:", error);
      const errorMessage =
        error?.message || String(error) || "Unknown error occurred";
      return next(
        new CustomError(
          500,
          `Failed to update credit person ID: ${errorMessage}`,
        ),
      );
    } finally {
      // Always end the session
      await session.endSession();
    }
  },
);

// Update order paid amount
export const updateOrderPaidAmount = asyncErrorHandler(
  async (req, res, next) => {
    const { orderId } = req.params;
    const { paidAmount } = req.body;

    // Validate orderId
    if (!mongoose.Types.ObjectId.isValid(orderId)) {
      return next(new CustomError(400, "Invalid order ID format"));
    }

    // Validate paidAmount is provided
    if (paidAmount === undefined || paidAmount === null) {
      return next(new CustomError(400, "Paid amount is required"));
    }

    // Validate paidAmount is a number
    if (typeof paidAmount !== "number" || isNaN(paidAmount)) {
      return next(new CustomError(400, "Paid amount must be a valid number"));
    }

    // Validate paidAmount is not negative
    if (paidAmount < 0) {
      return next(new CustomError(400, "Paid amount cannot be negative"));
    }

    // Start MongoDB session for transaction
    const session = await mongoose.startSession();

    try {
      // Start transaction
      await session.withTransaction(async () => {
        // 1. Validate order exists and is not deleted
        const order = await Order.findById(orderId).session(session);

        if (!order) {
          throw new CustomError(404, "Order not found");
        }

        if (order.isDeleted) {
          throw new CustomError(400, "Cannot update deleted order");
        }

        // 2. Update order paid amount
        order.paidAmount = paidAmount;
        await order.save({ session });

        // 3. Populate references for response
        await order.populate("storefrontId", "locationName locationCode");
        await order.populate(
          "ordersProducts.inventoryId",
          "productName productCode SKU",
        );
        await order.populate("creditPersonId", "name phone address");
        await order.populate("soldBy", "name role");

        // 4. Send response
        res.status(200).json({
          success: true,
          message: "Order paid amount updated successfully",
          data: order,
        });
      });
    } catch (error) {
      // Handle transaction errors
      if (error instanceof CustomError) {
        return next(error);
      }

      // Handle validation errors
      if (error.name === "ValidationError") {
        const errors = Object.values(error.errors).map((val) => val.message);
        return next(
          new CustomError(400, `Validation error: ${errors.join(". ")}`),
        );
      }

      // For other errors, log and return with actual error message
      console.error("Update order paid amount error:", error);
      const errorMessage =
        error?.message || String(error) || "Unknown error occurred";
      return next(
        new CustomError(
          500,
          `Failed to update order paid amount: ${errorMessage}`,
        ),
      );
    } finally {
      // Always end the session
      await session.endSession();
    }
  },
);

export const getOrdersByStorefrontId = asyncErrorHandler(
  async (req, res, next) => {
    const { storefrontId } = req.params;

    if (!mongoose.Types.ObjectId.isValid(storefrontId)) {
      return next(new CustomError(400, "Invalid storefront ID format"));
    }

    const orders = await Order.find({
      storefrontId: storefrontId,
      isDeleted: false,
    })
      .sort({ createdAt: -1 }) // Sort by newest first
      .populate("storefrontId", "locationName locationCode")
      .populate("ordersProducts.inventoryId", "productName productCode SKU")
      .populate("creditPersonId", "name phone address blacklist blacklistReason")
      .populate("soldBy", "name role");

    res.status(200).json({
      success: true,
      message: "Orders fetched successfully",
      data: {
        count: orders.length,
        orders,
      },
    });
  },
);

// Add order items to existing order
export const addOrderItems = asyncErrorHandler(async (req, res, next) => {
  const { orderId } = req.params;
  const {
    items,
    subTotal,
    tax,
    discount,
    finalAmount,
    extraChange,
    paidAmount,
  } = req.body;

  // Validate orderId
  if (!mongoose.Types.ObjectId.isValid(orderId)) {
    return next(new CustomError(400, "Invalid order ID format"));
  }

  // Validate required fields - items array
  if (!items || !Array.isArray(items) || items.length === 0) {
    return next(
      new CustomError(400, "Items array is required and must not be empty"),
    );
  }

  // Validate each item in the array
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!item.inventoryId) {
      return next(
        new CustomError(400, `Item at index ${i}: Inventory ID is required`),
      );
    }

    if (!mongoose.Types.ObjectId.isValid(item.inventoryId)) {
      return next(
        new CustomError(400, `Item at index ${i}: Invalid inventory ID format`),
      );
    }

    if (!item.quantity || item.quantity < 1) {
      return next(
        new CustomError(
          400,
          `Item at index ${i}: Quantity is required and must be at least 1`,
        ),
      );
    }
  }

  // Validate numeric fields if provided
  if (tax !== undefined && tax < 0) {
    return next(new CustomError(400, "Tax cannot be negative"));
  }

  if (discount !== undefined && discount < 0) {
    return next(new CustomError(400, "Discount cannot be negative"));
  }

  if (finalAmount !== undefined && finalAmount < 0) {
    return next(new CustomError(400, "Final amount cannot be negative"));
  }

  if (paidAmount !== undefined && paidAmount < 0) {
    return next(new CustomError(400, "Paid amount cannot be negative"));
  }

  if (extraChange !== undefined && extraChange < 0) {
    return next(new CustomError(400, "Extra change cannot be negative"));
  }

  // Start MongoDB session for transaction
  const session = await mongoose.startSession();

  try {
    // Start transaction
    await session.withTransaction(async () => {
      // 1. Validate order exists and is not deleted
      const order = await Order.findById(orderId).session(session);

      if (!order) {
        throw new CustomError(404, "Order not found");
      }

      if (order.isDeleted) {
        throw new CustomError(400, "Cannot modify deleted order");
      }

      // 1a. Validate order status is completed (only completed orders can be modified after checkout)
      if (order.orderStatus !== "completed") {
        throw new CustomError(
          400,
          `Cannot add items to order with status '${order.orderStatus}'. Only completed orders can be modified.`,
        );
      }

      // 2. Get all unique inventory IDs to fetch in batch
      const inventoryIds = items.map(
        (item) => new mongoose.Types.ObjectId(item.inventoryId),
      );

      // 3. Validate all inventory items exist and get their selling prices
      const inventoryItems = await Inventory.find({
        _id: { $in: inventoryIds },
      }).session(session);

      if (inventoryItems.length !== inventoryIds.length) {
        const foundIds = inventoryItems.map((item) => item._id.toString());
        const missingIds = inventoryIds.filter(
          (id) => !foundIds.includes(id.toString()),
        );
        throw new CustomError(
          404,
          `Inventory items not found: ${missingIds.join(", ")}`,
        );
      }

      // Map inventory items by ID for easy lookup
      const inventoryMap = new Map();
      inventoryItems.forEach((item) => {
        inventoryMap.set(item._id.toString(), item);
      });

      // 4. Validate all items and check stock availability before processing
      const stockRecordsMap = new Map();
      for (const item of items) {
        const inventoryId = new mongoose.Types.ObjectId(item.inventoryId);
        const inventoryItem = inventoryMap.get(inventoryId.toString());

        if (!inventoryItem) {
          throw new CustomError(
            404,
            `Inventory item not found: ${item.inventoryId}`,
          );
        }

        if (
          inventoryItem.sellingPrice === undefined ||
          inventoryItem.sellingPrice === null
        ) {
          throw new CustomError(
            400,
            `Product '${inventoryItem.productCode}' (${inventoryItem.productName}) does not have a selling price set`,
          );
        }

        if (inventoryItem.sellingPrice < 0) {
          throw new CustomError(
            400,
            `Product '${inventoryItem.productCode}' (${inventoryItem.productName}) has an invalid selling price: ${inventoryItem.sellingPrice}`,
          );
        }

        // Check stock availability
        const stockRecord = await StorefrontInventory.findOne(
          {
            inventoryId: inventoryId,
            storefrontId: order.storefrontId,
          },
          null,
          { session },
        );

        if (!stockRecord) {
          throw new CustomError(
            404,
            `Stock record not found for product '${inventoryItem.productCode}' in storefront`,
          );
        }

        // Check stock availability - stock must be >= quantity to add
        const availableQuantity = stockRecord.quantity || 0;
        if (availableQuantity < item.quantity) {
          throw new CustomError(
            400,
            `Insufficient stock for product '${inventoryItem.productCode}' (${inventoryItem.productName}). Available: ${availableQuantity}, Requested: ${item.quantity}`,
          );
        }

        // Store stock record for later use
        stockRecordsMap.set(inventoryId.toString(), stockRecord);
      }

      // 5. Process all items - add to order and deduct stock
      for (const item of items) {
        const inventoryId = new mongoose.Types.ObjectId(item.inventoryId);
        const inventoryItem = inventoryMap.get(inventoryId.toString());
        const stockRecord = stockRecordsMap.get(inventoryId.toString());
        const pricing = resolveUnitPrice({
          inventory: inventoryItem,
          stockRecord,
          quantity: item.quantity,
          channel: "pos",
        });
        const unitPrice = pricing.unitPrice;

        // Check if item already exists in order
        const existingItemIndex = order.ordersProducts.findIndex(
          (orderItem) =>
            orderItem.inventoryId.toString() === inventoryId.toString(),
        );

        if (existingItemIndex !== -1) {
          // Item exists, increase quantity and recalculate price with new total quantity
          const newTotalQty =
            order.ordersProducts[existingItemIndex].quantity + item.quantity;
          const updatedPricing = resolveUnitPrice({
            inventory: inventoryItem,
            stockRecord,
            quantity: newTotalQty,
            channel: "pos",
          });
          order.ordersProducts[existingItemIndex].quantity = newTotalQty;
          order.ordersProducts[existingItemIndex].unitPrice =
            updatedPricing.unitPrice;
          order.ordersProducts[existingItemIndex].originalUnitPrice =
            updatedPricing.originalUnitPrice;
          order.ordersProducts[existingItemIndex].itemDiscount =
            updatedPricing.itemDiscount;
        } else {
          // Item doesn't exist, add new item
          order.ordersProducts.push({
            inventoryId: inventoryId,
            quantity: item.quantity,
            unitPrice,
            originalUnitPrice: pricing.originalUnitPrice,
            itemDiscount: pricing.itemDiscount,
            buyingPrice: inventoryItem.buyingPrice || 0,
          });
        }

        // Deduct stock
        stockRecord.quantity -= item.quantity;
        stockRecord.lastUpdated = new Date();
        await stockRecord.save({ session });
      }

      // 6. Update order fields if provided
      if (subTotal !== undefined && subTotal !== null) {
        order.subTotal = subTotal;
      }

      if (tax !== undefined && tax !== null) {
        order.tax = tax;
      }

      if (discount !== undefined && discount !== null) {
        order.discount = discount;
      }

      if (finalAmount !== undefined && finalAmount !== null) {
        order.finalAmount = finalAmount;
      }

      if (paidAmount !== undefined && paidAmount !== null) {
        order.paidAmount = paidAmount;
      }

      if (extraChange !== undefined && extraChange !== null) {
        order.extraChange = extraChange;
      }

      // 7. Save order
      await order.save({ session });

      // 8. Populate references for response
      await order.populate("storefrontId", "locationName locationCode");
      await order.populate(
        "ordersProducts.inventoryId",
        "productName productCode SKU",
      );
      await order.populate("creditPersonId", "name phone address");
      await order.populate("soldBy", "name role");

      // 9. Send response
      res.status(200).json({
        success: true,
        message: "Order items added successfully",
        data: order,
      });
    });
  } catch (error) {
    // Handle transaction errors
    if (error instanceof CustomError) {
      return next(error);
    }

    // Handle validation errors
    if (error.name === "ValidationError") {
      const errors = Object.values(error.errors).map((val) => val.message);
      return next(
        new CustomError(400, `Validation error: ${errors.join(". ")}`),
      );
    }

    // For other errors, log and return with actual error message
    console.error("Add order items error:", error);
    const errorMessage =
      error?.message || String(error) || "Unknown error occurred";
    return next(
      new CustomError(500, `Failed to add order items: ${errorMessage}`),
    );
  } finally {
    // Always end the session
    await session.endSession();
  }
});

// Remove order items from existing order
export const removeOrderItems = asyncErrorHandler(async (req, res, next) => {
  const { orderId } = req.params;
  const {
    items,
    subTotal,
    tax,
    discount,
    finalAmount,
    extraChange,
    paidAmount,
  } = req.body;

  // Validate orderId
  if (!mongoose.Types.ObjectId.isValid(orderId)) {
    return next(new CustomError(400, "Invalid order ID format"));
  }

  // Validate required fields - items array
  if (!items || !Array.isArray(items) || items.length === 0) {
    return next(
      new CustomError(400, "Items array is required and must not be empty"),
    );
  }

  // Validate each item in the array
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!item.inventoryId) {
      return next(
        new CustomError(400, `Item at index ${i}: Inventory ID is required`),
      );
    }

    if (!mongoose.Types.ObjectId.isValid(item.inventoryId)) {
      return next(
        new CustomError(400, `Item at index ${i}: Invalid inventory ID format`),
      );
    }

    if (!item.quantity || item.quantity < 1) {
      return next(
        new CustomError(
          400,
          `Item at index ${i}: Quantity is required and must be at least 1`,
        ),
      );
    }
  }

  // Validate numeric fields if provided
  if (tax !== undefined && tax < 0) {
    return next(new CustomError(400, "Tax cannot be negative"));
  }

  if (discount !== undefined && discount < 0) {
    return next(new CustomError(400, "Discount cannot be negative"));
  }

  if (finalAmount !== undefined && finalAmount < 0) {
    return next(new CustomError(400, "Final amount cannot be negative"));
  }

  if (paidAmount !== undefined && paidAmount < 0) {
    return next(new CustomError(400, "Paid amount cannot be negative"));
  }

  if (extraChange !== undefined && extraChange < 0) {
    return next(new CustomError(400, "Extra change cannot be negative"));
  }

  // Start MongoDB session for transaction
  const session = await mongoose.startSession();

  try {
    // Start transaction
    await session.withTransaction(async () => {
      // 1. Validate order exists and is not deleted
      const order = await Order.findById(orderId).session(session);

      if (!order) {
        throw new CustomError(404, "Order not found");
      }

      if (order.isDeleted) {
        throw new CustomError(400, "Cannot modify deleted order");
      }

      // 1a. Validate order status is completed (only completed orders can be modified after checkout)
      if (order.orderStatus !== "completed") {
        throw new CustomError(
          400,
          `Cannot remove items from order with status '${order.orderStatus}'. Only completed orders can be modified.`,
        );
      }

      // 2. Validate all items exist in order and check quantities before processing
      const itemsToProcess = [];
      for (const item of items) {
        const inventoryId = new mongoose.Types.ObjectId(item.inventoryId);
        const existingItemIndex = order.ordersProducts.findIndex(
          (orderItem) =>
            orderItem.inventoryId.toString() === inventoryId.toString(),
        );

        if (existingItemIndex === -1) {
          throw new CustomError(
            404,
            `Item with inventoryId '${item.inventoryId}' not found in order. Cannot remove item that doesn't exist.`,
          );
        }

        const existingItem = order.ordersProducts[existingItemIndex];

        // Validate quantity to remove - items should not go beyond zero
        // Ensure we cannot remove more than what exists in the order
        if (item.quantity > existingItem.quantity) {
          throw new CustomError(
            400,
            `Cannot remove ${item.quantity} items for inventoryId '${item.inventoryId}'. Only ${existingItem.quantity} items exist in order. Cannot remove more than available.`,
          );
        }

        itemsToProcess.push({
          inventoryId,
          quantity: item.quantity,
          existingItemIndex,
          existingItem,
        });
      }

      // 3. Process all items - remove from order and restore stock
      // Process in reverse order to avoid index shifting issues when removing items
      const sortedItemsToProcess = itemsToProcess.sort(
        (a, b) => b.existingItemIndex - a.existingItemIndex,
      );

      for (const itemToProcess of sortedItemsToProcess) {
        const { inventoryId, quantity, existingItemIndex, existingItem } =
          itemToProcess;

        // Calculate new quantity
        const newQuantity = existingItem.quantity - quantity;

        // Update or remove item
        if (newQuantity <= 0) {
          // Remove item from array if quantity becomes zero or negative
          order.ordersProducts.splice(existingItemIndex, 1);
        } else {
          // Update quantity
          order.ordersProducts[existingItemIndex].quantity = newQuantity;
        }

        // Restore stock
        const stockRecord = await StorefrontInventory.findOne(
          {
            inventoryId: inventoryId,
            storefrontId: order.storefrontId,
          },
          null,
          { session },
        );

        if (!stockRecord) {
          // If stock record doesn't exist, create it
          // This should rarely happen as stock records are created when orders are made
          // But we handle it for safety
          await StorefrontInventory.create(
            [
              {
                inventoryId: inventoryId,
                storefrontId: order.storefrontId,
                quantity: quantity,
                lastUpdated: new Date(),
              },
            ],
            { session },
          );
        } else {
          // Restore stock to existing record
          stockRecord.quantity += quantity;
          stockRecord.lastUpdated = new Date();
          await stockRecord.save({ session });
        }
      }

      // 8. Update order fields if provided
      if (subTotal !== undefined && subTotal !== null) {
        order.subTotal = subTotal;
      }

      if (tax !== undefined && tax !== null) {
        order.tax = tax;
      }

      if (discount !== undefined && discount !== null) {
        order.discount = discount;
      }

      if (finalAmount !== undefined && finalAmount !== null) {
        order.finalAmount = finalAmount;
      }

      if (paidAmount !== undefined && paidAmount !== null) {
        order.paidAmount = paidAmount;
      }

      if (extraChange !== undefined && extraChange !== null) {
        order.extraChange = extraChange;
      }

      // 9. Save order
      await order.save({ session });

      // 10. Populate references for response
      await order.populate("storefrontId", "locationName locationCode");
      await order.populate(
        "ordersProducts.inventoryId",
        "productName productCode SKU",
      );
      await order.populate("creditPersonId", "name phone address");
      await order.populate("soldBy", "name role");

      // 11. Send response
      res.status(200).json({
        success: true,
        message: "Order items removed successfully",
        data: order,
      });
    });
  } catch (error) {
    // Handle transaction errors
    if (error instanceof CustomError) {
      return next(error);
    }

    // Handle validation errors
    if (error.name === "ValidationError") {
      const errors = Object.values(error.errors).map((val) => val.message);
      return next(
        new CustomError(400, `Validation error: ${errors.join(". ")}`),
      );
    }

    // For other errors, log and return with actual error message
    console.error("Remove order items error:", error);
    const errorMessage =
      error?.message || String(error) || "Unknown error occurred";
    return next(
      new CustomError(500, `Failed to remove order items: ${errorMessage}`),
    );
  } finally {
    // Always end the session
    await session.endSession();
  }
});

export const hardDeleteOrder = asyncErrorHandler(async (req, res, next) => {
  const { orderId } = req.params;
  if (!mongoose.Types.ObjectId.isValid(orderId)) {
    return next(new CustomError(400, "Invalid order ID format"));
  }

  // 1. Find the order first to validate it exists and check conditions
  const order = await Order.findById(orderId);
  if (!order) {
    return next(new CustomError(404, "Order not found"));
  }

  // 2. Validate order items - order cannot be hard deleted if it has order items
  if (
    order.ordersProducts &&
    Array.isArray(order.ordersProducts) &&
    order.ordersProducts.length > 0
  ) {
    return next(
      new CustomError(
        400,
        "Cannot hard delete order with order items. Order must have empty order items or empty array to be deleted.",
      ),
    );
  }

  // 3. Check if order has credit records - order cannot be hard deleted if it has credit records
  const creditRecordsCount = await CreditRecord.countDocuments({
    orderId: orderId,
    isDeleted: false,
  });

  if (creditRecordsCount > 0) {
    return next(
      new CustomError(
        400,
        `Cannot hard delete order with credit records. This order has ${creditRecordsCount} credit record(s) associated with it.`,
      ),
    );
  }

  // 4. All validations passed, proceed with hard delete
  const deletedOrder = await Order.findByIdAndDelete(orderId);
  if (!deletedOrder) {
    return next(new CustomError(404, "Order not found"));
  }

  res.status(200).json({
    success: true,
    message: "Order hard deleted successfully",
    data: deletedOrder,
  });
});

const roundPosMoney = (value) => Math.round(value * 100) / 100;

function getOnlinePOSEditTotal({ order, finalSubTotal, numTax, numDiscount, markupAmount, subTotal, finalAmount }) {
  const savedBase = Math.max(0, (order.subTotal ?? 0) + numTax - (order.discount ?? 0));
  const savedAdjustment = roundPosMoney(order.finalAmount - savedBase);
  // POS checkout rounded the discounted total to whole MMK. Larger positive differences are sale markup.
  const rounding = Math.abs(savedAdjustment) <= 0.5 ? savedAdjustment : 0;
  const markup = Number(markupAmount ?? (savedAdjustment > 0.5 ? savedAdjustment : 0));
  if (![numDiscount, markup].every((value) => Number.isFinite(value) && value >= 0)) {
    throw new CustomError(400, "Discount and markup must be non-negative amounts");
  }

  const total = roundPosMoney(Math.max(0, finalSubTotal + numTax - numDiscount + markup + rounding));
  if (order.paymentInfo.paymentStatus === "paid" && total !== roundPosMoney(order.finalAmount)) {
    throw new CustomError(409, "A paid online order must keep its original total");
  }
  if (
    (subTotal != null && roundPosMoney(Number(subTotal)) !== roundPosMoney(finalSubTotal)) ||
    (finalAmount != null && roundPosMoney(Number(finalAmount)) !== total)
  ) {
    throw new CustomError(409, "The order total changed. Reload the order before saving.");
  }

  return order.paymentInfo.paymentStatus === "paid" ? order.finalAmount : total;
}

// Update entire order (full POS-style edit)
export const updateEntireOrder = asyncErrorHandler(async (req, res, next) => {
  const { orderId } = req.params;
  const {
    ordersProducts,
    subTotal,
    tax = 0,
    discount,
    finalAmount,
    paidAmount,
    paymentType,
    paymentMethod,
    posOrderMethod,
    expectedUpdatedAt,
    markupAmount,
    creditPersonId,
    note,
    orderDate,
  } = req.body;

  // Validate orderId
  if (!mongoose.Types.ObjectId.isValid(orderId)) {
    return next(new CustomError(400, "Invalid order ID format"));
  }

  // Validate ordersProducts
  if (!ordersProducts || !Array.isArray(ordersProducts) || ordersProducts.length === 0) {
    return next(new CustomError(400, "Order must have at least one product"));
  }

  // Validate each product
  for (let i = 0; i < ordersProducts.length; i++) {
    const item = ordersProducts[i];
    if (!item?.inventoryId) {
      return next(new CustomError(400, `Product at index ${i}: Inventory ID is required`));
    }
    if (!mongoose.Types.ObjectId.isValid(item.inventoryId)) {
      return next(new CustomError(400, `Product at index ${i}: Invalid inventory ID format`));
    }
    if (!Number.isFinite(Number(item.quantity)) || Number(item.quantity) < 1) {
      return next(new CustomError(400, `Product at index ${i}: Quantity must be at least 1`));
    }
  }

  // Validate creditPersonId if provided
  if (creditPersonId && !mongoose.Types.ObjectId.isValid(creditPersonId)) {
    return next(new CustomError(400, "Invalid credit person ID format"));
  }

  // Validate paymentType
  if (paymentType && !["credit", "paid"].includes(paymentType)) {
    return next(new CustomError(400, "Invalid payment type. Allowed values: credit, paid"));
  }

  if (paidAmount !== undefined && Number(paidAmount) < 0) {
    return next(new CustomError(400, "Paid amount cannot be negative"));
  }

  const expectedUpdateTime = typeof expectedUpdatedAt === "string" ? Date.parse(expectedUpdatedAt) : NaN;
  if (expectedUpdatedAt !== undefined && !Number.isFinite(expectedUpdateTime)) {
    return next(new CustomError(400, "Invalid order update timestamp"));
  }

  const session = await mongoose.startSession();

  try {
    const updatedOrder = await session.withTransaction(async () => {
      // 1. Validate order exists and is not deleted
      const order = await Order.findById(orderId).session(session);
      if (!order) {
        throw new CustomError(404, "Order not found");
      }
      if (order.isDeleted) {
        throw new CustomError(400, "Cannot update deleted order");
      }

      if (order.orderSource === "ecommerce" || order.orderStatus === "cancelled") {
        throw new CustomError(400, "This order cannot be edited through POS checkout");
      }

      const wasOnline = Boolean(order.posOrderMethod);
      const isOnline = posOrderMethod !== undefined ? Boolean(posOrderMethod) : wasOnline;
      if (expectedUpdatedAt !== undefined && order.updatedAt?.getTime() !== expectedUpdateTime) {
        throw new CustomError(409, "This order changed while you were editing it. Reload it before saving.");
      }

      const targetPosOrderMethod = isOnline ? (posOrderMethod ?? order.posOrderMethod) : null;
      const targetPaymentMethod = paymentMethod ?? order.paymentMethod;
      if (isOnline) {
        if (!POS_ONLINE_METHODS.includes(targetPosOrderMethod)) {
          throw new CustomError(400, "Select Messenger, Viber, or TikTok for an online POS order");
        }
        if (!POS_ONLINE_PAYMENTS.includes(targetPaymentMethod) || (paymentType !== undefined && paymentType !== "paid")) {
          throw new CustomError(400, "Select COD or Cash Down for an online POS order");
        }
      } else if (POS_ONLINE_PAYMENTS.includes(targetPaymentMethod)) {
        throw new CustomError(400, "Select Messenger, Viber, or TikTok before recording COD or Cash Down");
      }

      const storefrontId = order.storefrontId;

      // 1a. Validate credit person if provided
      let normalizedCreditPersonId = null;
      if (creditPersonId) {
        const rawCpId =
          typeof creditPersonId === "object"
            ? creditPersonId._id
            : creditPersonId;
        if (
          rawCpId &&
          typeof rawCpId === "string" &&
          rawCpId.trim() !== "" &&
          mongoose.Types.ObjectId.isValid(rawCpId)
        ) {
          normalizedCreditPersonId = new mongoose.Types.ObjectId(rawCpId);
          const creditPerson = await CreditPerson.findById(
            normalizedCreditPersonId,
          ).session(session);
          if (!creditPerson) {
            throw new CustomError(404, "Credit person not found");
          }
          if (creditPerson.blacklist) {
            throw new CustomError(
              400,
              `Cannot link blacklisted credit person to order: ${
                creditPerson.blacklistReason || "No reason provided"
              }`,
            );
          }
        }
      }

      // 2. Fetch inventory items for all incoming products
      const incomingInventoryIds = ordersProducts.map(
        (p) => new mongoose.Types.ObjectId(p.inventoryId)
      );
      const inventoryItems = await Inventory.find({
        _id: { $in: incomingInventoryIds },
      }).session(session);

      if (inventoryItems.length !== incomingInventoryIds.length) {
        const foundIds = inventoryItems.map((item) => item._id.toString());
        const missingIds = incomingInventoryIds.filter(
          (id) => !foundIds.includes(id.toString())
        );
        throw new CustomError(
          404,
          `Inventory items not found: ${missingIds.join(", ")}`
        );
      }

      const inventoryMap = new Map();
      inventoryItems.forEach((item) => {
        inventoryMap.set(item._id.toString(), item);
      });

      // 3. Map old products in the order: inventoryId string -> { quantity, unitPrice, buyingPrice, originalUnitPrice, itemDiscount }
      const oldProductMap = new Map();
      for (const op of order.ordersProducts) {
        const idStr = op.inventoryId.toString();
        oldProductMap.set(idStr, {
          quantity: (oldProductMap.get(idStr)?.quantity || 0) + op.quantity,
          unitPrice: op.unitPrice,
          buyingPrice: op.buyingPrice,
          originalUnitPrice: op.originalUnitPrice,
          itemDiscount: op.itemDiscount,
        });
      }

      // 4. Map new products: inventoryId string -> quantity
      const newProductMap = new Map();
      for (const np of ordersProducts) {
        const idStr = np.inventoryId.toString();
        newProductMap.set(
          idStr,
          (newProductMap.get(idStr) || 0) + Number(np.quantity)
        );
      }

      // 5. Calculate stock delta for all affected products
      const allInventoryIdStrs = new Set([
        ...oldProductMap.keys(),
        ...newProductMap.keys(),
      ]);

      for (const idStr of allInventoryIdStrs) {
        const oldQty = oldProductMap.get(idStr)?.quantity || 0;
        const newQty = newProductMap.get(idStr) || 0;
        const delta = newQty - oldQty;

        if (delta > 0) {
          const invItem = inventoryMap.get(idStr);
          await deductStorefrontStock({
            storefrontId,
            inventoryId: invItem._id,
            quantity: delta,
            session,
            productLabel: `${invItem.productCode} (${invItem.productName})`,
            status: isOnline ? 409 : 400,
          });
        } else if (delta < 0) {
          // Quantity reduced -> Restore stock to StorefrontInventory
          const restoreQty = Math.abs(delta);
          const stockRecord = await StorefrontInventory.findOne(
            {
              inventoryId: new mongoose.Types.ObjectId(idStr),
              storefrontId: new mongoose.Types.ObjectId(storefrontId),
            },
            null,
            { session },
          );

          if (!stockRecord) {
            await StorefrontInventory.create(
              [
                {
                  inventoryId: new mongoose.Types.ObjectId(idStr),
                  storefrontId: new mongoose.Types.ObjectId(storefrontId),
                  quantity: restoreQty,
                  lastUpdated: new Date(),
                },
              ],
              { session },
            );
          } else {
            stockRecord.quantity += restoreQty;
            stockRecord.lastUpdated = new Date();
            await stockRecord.save({ session });
          }
        }
      }

      // 6. Build updated ordersProducts array
      const updatedOrdersProducts = [];
      let calculatedSubTotal = 0;

      // Load stock records for new products to calculate storefront discounts if needed
      const newInvObjectIds = Array.from(newProductMap.keys()).map(
        (id) => new mongoose.Types.ObjectId(id)
      );
      const stockRecordsForNew = await StorefrontInventory.find({
        inventoryId: { $in: newInvObjectIds },
        storefrontId: new mongoose.Types.ObjectId(storefrontId),
      }).session(session);
      const stockRecordMap = new Map();
      stockRecordsForNew.forEach((rec) => {
        stockRecordMap.set(rec.inventoryId.toString(), rec);
      });

      for (const [idStr, qty] of newProductMap.entries()) {
        const invItem = inventoryMap.get(idStr);
        const incomingItem = ordersProducts.find(
          (p) => p.inventoryId.toString() === idStr
        );
        const oldItem = oldProductMap.get(idStr);

        let unitPrice;
        let originalUnitPrice = null;
        let itemDiscount = null;

        if (isOnline && oldItem) {
          originalUnitPrice = oldItem.originalUnitPrice ?? null;
          itemDiscount = oldItem.itemDiscount ?? null;
          const retailPrice = Math.max(0, (originalUnitPrice ?? oldItem.unitPrice) - (itemDiscount?.amount ?? 0));
          const wholesalePrice = getWholesalePrice(invItem, qty);
          unitPrice = qty === oldItem.quantity
            ? oldItem.unitPrice
            : Math.min(retailPrice, wholesalePrice ?? retailPrice);
        } else if (
          !isOnline &&
          incomingItem &&
          incomingItem.unitPrice !== undefined &&
          incomingItem.unitPrice !== null
        ) {
          unitPrice = Number(incomingItem.unitPrice);
          originalUnitPrice =
            incomingItem.originalUnitPrice ??
            oldItem?.originalUnitPrice ??
            invItem.sellingPrice;
          itemDiscount =
            incomingItem.itemDiscount ?? oldItem?.itemDiscount ?? null;
        } else if (
          oldItem?.unitPrice !== undefined &&
          oldItem?.unitPrice !== null
        ) {
          unitPrice = oldItem.unitPrice;
          originalUnitPrice =
            oldItem.originalUnitPrice ?? invItem.sellingPrice;
          itemDiscount = oldItem.itemDiscount ?? null;
        } else {
          const stockRecord = stockRecordMap.get(idStr);
          const pricing = resolveUnitPrice({
            inventory: invItem,
            stockRecord,
            quantity: qty,
            channel: "pos",
          });
          unitPrice = pricing.unitPrice;
          originalUnitPrice = pricing.originalUnitPrice;
          itemDiscount = pricing.itemDiscount;
        }

        if (
          isOnline &&
          incomingItem?.unitPrice != null &&
          roundPosMoney(Number(incomingItem.unitPrice)) !== roundPosMoney(unitPrice)
        ) {
          throw new CustomError(409, "A product price changed. Reload the order before saving.");
        }

        const buyingPrice =
          oldItem?.buyingPrice ?? (invItem.buyingPrice || 0);

        calculatedSubTotal += qty * unitPrice;

        updatedOrdersProducts.push({
          inventoryId: new mongoose.Types.ObjectId(idStr),
          quantity: qty,
          unitPrice,
          originalUnitPrice,
          itemDiscount,
          buyingPrice,
        });
      }

      // 7. Calculate financial totals
      const finalSubTotal = Number(subTotal ?? calculatedSubTotal);
      const numTax = Number(tax ?? order.tax ?? 0);
      const numDiscount = Number(discount === null ? (order.discount ?? 0) : (discount ?? 0));
      const numMarkup = Number(markupAmount ?? 0);
      const calculatedFinalAmount = Number(
        finalAmount ?? Math.max(0, finalSubTotal + numTax - numDiscount + numMarkup)
      );
      const numPaidAmount = isOnline
        ? calculatedFinalAmount
        : Number(paidAmount ?? order.paidAmount);

      order.ordersProducts = updatedOrdersProducts;
      order.subTotal = finalSubTotal;
      order.tax = numTax;
      order.discount = numDiscount;
      order.finalAmount = calculatedFinalAmount;
      order.paidAmount = numPaidAmount;
      order.extraChange = Math.max(0, numPaidAmount - calculatedFinalAmount);

      if (isOnline) {
        order.posOrderMethod = targetPosOrderMethod;
        order.paymentType = "paid";
        order.paymentMethod = targetPaymentMethod;
        order.orderStatus = "completed";
        order.paymentInfo = {
          ...(order.paymentInfo || {}),
          paymentMethod: targetPaymentMethod,
          paymentStatus: "paid",
        };
      } else {
        order.posOrderMethod = null;
        if (paymentType) order.paymentType = paymentType;
        if (paymentMethod) order.paymentMethod = paymentMethod;
        if (wasOnline) {
          order.paymentInfo = {
            ...(order.paymentInfo || {}),
            paymentMethod: order.paymentType === "credit" ? "credit" : "cash",
            paymentStatus: order.paymentType === "credit" ? "unpaid" : "paid",
          };
        }
      }
      if (note !== undefined) order.note = note;
      if (creditPersonId !== undefined) {
        order.creditPersonId = normalizedCreditPersonId;
      }
      if (orderDate) {
        const parsed = new Date(orderDate);
        if (!isNaN(parsed.getTime())) {
          const origTime = new Date(order.createdAt);
          parsed.setHours(
            origTime.getHours(),
            origTime.getMinutes(),
            origTime.getSeconds(),
            origTime.getMilliseconds()
          );
          order.createdAt = parsed;
        }
      }

      await order.save({ session });

      await order.populate("storefrontId", "locationName locationCode");
      await order.populate(
        "ordersProducts.inventoryId",
        "productName productCode SKU"
      );
      await order.populate("creditPersonId", "name phone address");
      await order.populate("soldBy", "name role");

      return order;
    });

    res.status(200).json({
      success: true,
      message: "Order updated successfully",
      data: updatedOrder,
    });
  } catch (error) {
    if (error instanceof CustomError) {
      return next(error);
    }
    if (error.name === "ValidationError") {
      const errors = Object.values(error.errors).map((val) => val.message);
      return next(new CustomError(400, `Validation error: ${errors.join(". ")}`));
    }
    console.error("Update entire order error:", error);
    return next(
      new CustomError(500, `Failed to update order: ${error.message || error}`)
    );
  } finally {
    await session.endSession();
  }
});

// Update order status and payment verification status (e.g., for ecommerce order processing)
export const updateOrderStatusAndPayment = asyncErrorHandler(
  async (req, res, next) => {
    const { orderId } = req.params;
    const { orderStatus, paymentStatus, note, stepBackFrom } = req.body;

    if (!mongoose.Types.ObjectId.isValid(orderId)) {
      return next(new CustomError(400, "Invalid order ID format"));
    }

    let order = await Order.findOne({ _id: orderId, isDeleted: false });
    if (!order) {
      return next(new CustomError(404, "Order not found"));
    }

    // E-commerce orders follow a strict lifecycle (see updateEcommerceOrderStatus)
    if (order.orderSource === "ecommerce") {
      const session = await mongoose.startSession();
      try {
        await session.withTransaction(async () => {
          order = await updateEcommerceOrderStatus({
            orderId,
            orderStatus,
            paymentStatus,
            note,
            stepBackFrom,
            adminId: req.user?._id,
            session,
          });
        });
      } catch (error) {
        return next(
          error instanceof CustomError
            ? error
            : new CustomError(500, `Failed to update order status: ${error.message}`),
        );
      } finally {
        await session.endSession();
      }

      await populateOrderForResponse(order);
      return res.status(200).json({
        success: true,
        message: "Order status updated successfully",
        data: order,
      });
    }

    if (stepBackFrom !== undefined) {
      return next(new CustomError(400, "Only online orders can go back one step"));
    }

    if (orderStatus) {
      const validStatuses = [
        "pending",
        "confirmed",
        "shipped",
        "delivered",
        "completed",
        "cancelled",
      ];
      if (!validStatuses.includes(orderStatus)) {
        return next(
          new CustomError(
            400,
            `Invalid order status. Allowed values: ${validStatuses.join(", ")}`,
          ),
        );
      }
      order.orderStatus = orderStatus;
    }

    if (paymentStatus) {
      const validPaymentStatuses = [
        "unpaid",
        "pending_verification",
        "paid",
        "refunded",
      ];
      if (!validPaymentStatuses.includes(paymentStatus)) {
        return next(
          new CustomError(
            400,
            `Invalid payment status. Allowed values: ${validPaymentStatuses.join(", ")}`,
          ),
        );
      }
      if (!order.paymentInfo) {
        order.paymentInfo = {};
      }
      order.paymentInfo.paymentStatus = paymentStatus;
      if (paymentStatus === "paid") {
        order.paidAmount = order.finalAmount;
      }
    }

    if (note !== undefined) {
      order.note = note;
    }

    await order.save();

    await populateOrderForResponse(order);

    res.status(200).json({
      success: true,
      message: "Order status updated successfully",
      data: order,
    });
  },
);

const populateOrderForResponse = async (order) => {
  await order.populate("storefrontId", "locationName locationCode");
  await order.populate(
    "ordersProducts.inventoryId",
    "productName productCode SKU images color size",
  );
  await order.populate("creditPersonId", "name phone address");
  await order.populate("soldBy", "name role");
};

// E-commerce order lifecycle:
//   pending → confirmed → packaged → dispatched → shipped → completed.
// Any open step can still be cancelled.
// "completed" is the final step because every sales report only counts completed orders.
// "delivered" is kept as a source state for orders updated before the completed step existed.
const ECOMMERCE_STATUS_TRANSITIONS = {
  pending: ["confirmed", "cancelled"],
  confirmed: ["packaged", "cancelled"],
  packaged: ["dispatched", "cancelled"],
  dispatched: ["shipped", "cancelled"],
  shipped: ["completed", "cancelled"],
  delivered: ["completed", "cancelled"],
  completed: [],
  cancelled: [],
};

const ECOMMERCE_PREVIOUS_STATUS = new Map([
  ["confirmed", "pending"],
  ["packaged", "confirmed"],
  ["dispatched", "packaged"],
  ["shipped", "dispatched"],
  ["delivered", "dispatched"],
]);

// Manual payment changes an admin may make (refunds happen automatically on cancel)
const ECOMMERCE_PAYMENT_TRANSITIONS = {
  pending_verification: ["paid", "unpaid"], // slip verified / slip rejected
  unpaid: ["paid"],
  paid: [],
  refunded: [],
};

/**
 * Applies a status / payment change to an e-commerce order inside a transaction.
 * Re-reads the order with the session so concurrent requests cannot both act on the
 * same starting state (e.g. restocking a cancelled order twice).
 * Throws CustomError for invalid changes.
 */
const updateEcommerceOrderStatus = async ({
  orderId,
  orderStatus,
  paymentStatus,
  note,
  stepBackFrom,
  adminId,
  session,
}) => {
  const order = await Order.findOne({ _id: orderId, isDeleted: false }).session(session);
  if (!order) {
    throw new CustomError(404, "Order not found");
  }

  const currentStatus = order.orderStatus;

  if (stepBackFrom !== undefined) {
    if (orderStatus !== undefined || paymentStatus !== undefined || note !== undefined) {
      throw new CustomError(400, "A step back can only change the order stage");
    }
    const previousStatus = ECOMMERCE_PREVIOUS_STATUS.get(stepBackFrom);
    if (!previousStatus) {
      throw new CustomError(400, "This order stage cannot go back");
    }
    if (currentStatus !== stepBackFrom) {
      throw new CustomError(409, "Order progress changed. Refresh the order list and try again.", "ORDER_STATUS_CHANGED");
    }

    order.orderStatus = previousStatus;
    await order.save({ session });
    return order;
  }

  const currentPayment = order.paymentInfo?.paymentStatus || "unpaid";
  const isStatusChange = Boolean(orderStatus) && orderStatus !== currentStatus;
  const isPaymentChange = Boolean(paymentStatus) && paymentStatus !== currentPayment;

  if (isStatusChange) {
    const allowed = ECOMMERCE_STATUS_TRANSITIONS[currentStatus] || [];
    if (!allowed.includes(orderStatus)) {
      throw new CustomError(
        400,
        `Cannot change e-commerce order from '${currentStatus}' to '${orderStatus}'`,
      );
    }
  }

  if (isPaymentChange) {
    if (["completed", "cancelled"].includes(currentStatus)) {
      throw new CustomError(400, `Cannot change payment of a ${currentStatus} order`);
    }
    const allowed = ECOMMERCE_PAYMENT_TRANSITIONS[currentPayment] || [];
    if (!allowed.includes(paymentStatus)) {
      throw new CustomError(
        400,
        `Cannot change payment status from '${currentPayment}' to '${paymentStatus}'`,
      );
    }
  }

  const nextStatus = isStatusChange ? orderStatus : currentStatus;
  let nextPayment = isPaymentChange ? paymentStatus : currentPayment;
  const isCod = order.paymentInfo?.paymentMethod === "cod";

  if (isStatusChange && nextStatus === "completed") {
    if (isCod) {
      // Cash is collected on delivery, so completing a COD order means it is paid
      nextPayment = "paid";
    } else if (nextPayment !== "paid") {
      throw new CustomError(
        400,
        "Verify the payment slip (mark as paid) before completing a prepaid order",
      );
    }
  }

  if (isStatusChange && nextStatus === "cancelled") {
    await restockCancelledEcommerceOrder(order, adminId, session);
    if (nextPayment === "paid") {
      // Money already received must be returned to the customer manually
      nextPayment = "refunded";
    }
  }

  order.orderStatus = nextStatus;
  if (!order.paymentInfo) {
    order.paymentInfo = {};
  }
  order.paymentInfo.paymentStatus = nextPayment;
  if (nextPayment === "paid") {
    order.paidAmount = order.finalAmount;
  }
  if (note !== undefined) {
    order.note = note;
  }

  await order.save({ session });
  return order;
};

// Return items to the stock location saved on the order, including legacy online orders.
const restockCancelledEcommerceOrder = async (order, adminId, session) => {
  for (const item of order.ordersProducts) {
    const quantity = Number(item.quantity) || 0;
    if (quantity <= 0) continue;

    let stock = await StorefrontInventory.findOne({
      storefrontId: order.storefrontId,
      inventoryId: item.inventoryId,
    }).session(session);

    const beforeQuantity = stock ? stock.quantity : 0;
    if (stock) {
      stock.quantity = beforeQuantity + quantity;
      await stock.save({ session });
    } else {
      [stock] = await StorefrontInventory.create(
        [{ storefrontId: order.storefrontId, inventoryId: item.inventoryId, quantity }],
        { session },
      );
    }

    if (adminId) {
      await createStockAuditLog({
        inventoryId: item.inventoryId,
        adminId,
        locationId: order.storefrontId,
        locationType: "storefront",
        stockRecordId: stock._id,
        beforeQuantity,
        afterQuantity: beforeQuantity + quantity,
        quantityChange: quantity,
        action: "add",
        reason: `E-commerce order ${order.orderNumber} cancelled — stock returned`,
        relatedTransactionId: order._id,
        relatedTransactionType: "order",
        session,
      });
    }
  }
};

// Staff Adjustment (A): PATCH /order/:orderId/delivery-fee
export const updateOrderDeliveryFee = asyncErrorHandler(
  async (req, res, next) => {
    const { orderId } = req.params;
    const { deliFee, reason } = req.body;

    if (!mongoose.Types.ObjectId.isValid(orderId)) {
      return next(new CustomError(400, "Invalid order ID format"));
    }

    const order = await Order.findById(orderId);
    if (!order || order.isDeleted) {
      return next(new CustomError(404, "Order not found"));
    }

    // Only e-commerce orders (D8)
    if (order.orderSource !== "ecommerce") {
      return next(
        new CustomError(
          400,
          "Only e-commerce orders can have their delivery fee adjusted",
        ),
      );
    }

    // Only pending or confirmed status allowed (D8)
    const allowedStatuses = ["pending", "confirmed"];
    if (!allowedStatuses.includes(order.orderStatus)) {
      return next(
        new CustomError(
          400,
          `Cannot adjust delivery fee for order in '${order.orderStatus}' status. Allowed statuses: pending, confirmed`,
        ),
      );
    }

    // Validate deliFee
    if (deliFee === undefined || deliFee === null || isNaN(Number(deliFee))) {
      return next(new CustomError(400, "Delivery fee must be a valid number"));
    }
    const newDeliFee = Number(deliFee);
    if (newDeliFee < 0) {
      return next(new CustomError(400, "Delivery fee cannot be negative"));
    }

    // Validate reason
    if (
      !reason ||
      typeof reason !== "string" ||
      !reason.trim() ||
      reason.trim().length > 200
    ) {
      return next(
        new CustomError(
          400,
          "A valid reason is required (1 to 200 characters)",
        ),
      );
    }

    const oldDeliFee = order.deliveryInfo?.deliFee || 0;

    if (!order.deliveryInfo) {
      order.deliveryInfo = {
        deliMethod: "deli_service",
        gateName: "",
        deliFee: 0,
      };
    }
    if (!Array.isArray(order.deliveryInfo.feeAdjustments)) {
      order.deliveryInfo.feeAdjustments = [];
    }

    // Record adjustment entry in history
    order.deliveryInfo.feeAdjustments.push({
      from: oldDeliFee,
      to: newDeliFee,
      reason: reason.trim(),
      by: req.user._id,
      at: new Date(),
    });

    order.deliveryInfo.deliFee = newDeliFee;
    order.deliveryInfo.feeSource = "manual";
    order.deliveryInfo.feePending = false;

    // Recalculate finalAmount following existing formula
    const subTotal = order.subTotal || 0;
    const discount = order.discount || 0;
    const tax = order.tax || 0;
    order.finalAmount = subTotal - discount + tax + newDeliFee;

    await order.save();

    // Check paid amount mismatch for prepaid orders that are already paid (D8)
    const isPaidPrepaid =
      order.paymentInfo?.paymentMethod === "cash_down" &&
      order.paymentInfo?.paymentStatus === "paid";
    const paidAmountMismatch = isPaidPrepaid && order.paidAmount !== order.finalAmount;

    const populatedOrder = await Order.findById(order._id)
      .populate("soldBy", "name")
      .populate("creditPersonId", "name phone address")
      .populate("deliveryInfo.feeAdjustments.by", "name role");

    res.status(200).json({
      success: true,
      message: "Order delivery fee updated successfully",
      paidAmountMismatch: Boolean(paidAmountMismatch),
      data: populatedOrder,
    });
  },
);

