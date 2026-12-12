import StorefrontInventory from "../models/storefrontInventory.model.js";
import Inventory from "../models/inventory.model.js";
import LocationProfile from "../models/locationProfile.model.js";
import { asyncErrorHandler } from "../utils/asyncErrorHandler.js";
import { resolveUnitPrice, isDiscountEffective, DISCOUNT_CHANNELS } from "../utils/pricing.utils.js";
import CustomError from "../utils/customError.js";
import mongoose from "mongoose";
import {
  createStockAuditLog,
  determineActionType,
} from "../services/stockAuditLog.service.js";
import { requireMainStorefront } from "../services/sharedStock.service.js";

export const receiveMainStoreInventory = asyncErrorHandler(async (req, res) => {
  const { storefrontId, items } = req.body ?? {};
  const isInventoryId = (value) => typeof value === "string" && /^[a-f0-9]{24}$/i.test(value);
  if (!isInventoryId(storefrontId) || !Array.isArray(items) ||
      items.length === 0 || items.length > 100 ||
      items.some((item) => !isInventoryId(item?.inventoryId) ||
        !Number.isSafeInteger(item.quantity) || item.quantity <= 0)) {
    throw new CustomError(400, "Select 1–100 products and enter a positive whole quantity for each.");
  }

  const quantities = new Map(items.map(({ inventoryId, quantity }) => [inventoryId.toLowerCase(), quantity]));
  if (quantities.size !== items.length) {
    throw new CustomError(400, "Select each product only once.");
  }
  const ids = [...quantities.keys()];

  let result;
  try {
    result = await mongoose.connection.transaction(async (session) => {
      const storefront = await requireMainStorefront(undefined, session);
      if (!storefront._id.equals(storefrontId)) {
        throw new CustomError(409, "The Main Store has changed. Refresh Inventory and try again.");
      }

      const inventory = await Inventory.find({
        _id: { $in: ids }, status: "active", isDeleted: { $ne: true },
      }).select("_id reorderPoint").session(session).lean();
      if (inventory.length !== ids.length) {
        throw new CustomError(409, "Some products are missing or inactive. Refresh Inventory and try again.");
      }

      const existingStock = await StorefrontInventory.find({
        storefrontId, inventoryId: { $in: ids },
      }).select("inventoryId").session(session).lean();
      const alreadyInStore = new Set(existingStock.map(({ inventoryId }) => String(inventoryId)));
      const newRecords = inventory
        .filter(({ _id }) => !alreadyInStore.has(String(_id)))
        .map(({ _id, reorderPoint }) => {
          const quantity = quantities.get(String(_id));
          return { inventoryId: _id, storefrontId, quantity, isLowStock: quantity <= (reorderPoint ?? 0) };
        });

      if (newRecords.length > 0) {
        const received = await StorefrontInventory.insertMany(newRecords, { session });
        for (const stock of received) {
          await createStockAuditLog({
            inventoryId: stock.inventoryId,
            adminId: req.user._id,
            locationId: storefront._id,
            locationType: "storefront",
            stockRecordId: stock._id,
            beforeQuantity: 0,
            afterQuantity: stock.quantity,
            quantityChange: stock.quantity,
            action: "create",
            reason: "Initial stock received at the Main Store",
            session,
          });
        }
      }

      return { received: newRecords.length, alreadyInStore: alreadyInStore.size };
    });
  } catch (error) {
    if (error.code !== 11000) throw error;
    throw new CustomError(409, "Stock was received in another request. Refresh Inventory and try again.");
  }

  res.status(201).json({ success: true, data: result });
});

export const createStorefrontInventory = asyncErrorHandler(
  async (req, res, next) => {
    const { inventoryIds, storefrontId, quantity = 0 } = req.body;

    // Validate storefrontId
    if (!mongoose.Types.ObjectId.isValid(storefrontId)) {
      return next(new CustomError(400, "Invalid storefront ID format"));
    }

    // Validate inventoryIds - should be an array
    if (!Array.isArray(inventoryIds) || inventoryIds.length === 0) {
      return next(
        new CustomError(
          400,
          "inventoryIds must be a non-empty array of inventory IDs",
        ),
      );
    }

    // Validate quantity
    if (quantity < 0) {
      return next(new CustomError(400, "Quantity cannot be negative"));
    }

    // Validate all inventoryIds are valid MongoDB ObjectIds
    const invalidIds = inventoryIds.filter(
      (id) => !mongoose.Types.ObjectId.isValid(id),
    );
    if (invalidIds.length > 0) {
      return next(
        new CustomError(
          400,
          `Invalid inventory ID format(s): ${invalidIds.join(", ")}`,
        ),
      );
    }

    // Check if storefront exists
    const storefront = await LocationProfile.findOne({
      _id: storefrontId,
      type: "storefront",
    });
    if (!storefront) {
      return next(new CustomError(404, "Storefront not found"));
    }

    // Check if storefront is deleted
    if (storefront.isDeleted) {
      return next(new CustomError(404, "Storefront is deleted"));
    }

    // Check if all inventories exist
    const inventories = await Inventory.find({
      _id: { $in: inventoryIds },
    });
    const foundInventoryIds = inventories.map((inv) => inv._id.toString());
    const missingInventoryIds = inventoryIds.filter(
      (id) => !foundInventoryIds.includes(id.toString()),
    );
    if (missingInventoryIds.length > 0) {
      return next(
        new CustomError(
          404,
          `Inventory not found for ID(s): ${missingInventoryIds.join(", ")}`,
        ),
      );
    }

    // Check which combinations already exist
    const existingRecords = await StorefrontInventory.find({
      inventoryId: { $in: inventoryIds },
      storefrontId,
    });

    const existingInventoryIds = existingRecords.map((record) =>
      record.inventoryId.toString(),
    );
    const newInventoryIds = inventoryIds.filter(
      (id) => !existingInventoryIds.includes(id.toString()),
    );

    // Create new records for inventoryIds that don't exist
    // Use Promise.allSettled to handle each creation individually
    const createdRecords = [];
    const duplicateRecords = [];

    if (newInventoryIds.length > 0) {
      const createPromises = newInventoryIds.map(async (inventoryId) => {
        try {
          const record = await StorefrontInventory.create({
            inventoryId,
            storefrontId,
            quantity,
          });
          await record.populate("inventoryId", "productName productCode wholesalePrices");
          await record.populate("storefrontId", "locationName locationCode");
          return { status: "created", record };
        } catch (error) {
          // Handle duplicate key error (unique constraint violation - error code 11000)
          if (error.code === 11000) {
            // If duplicate, fetch the existing record
            const existingRecord = await StorefrontInventory.findOne({
              inventoryId,
              storefrontId,
            });
            if (existingRecord) {
              await existingRecord.populate(
                "inventoryId",
                "productName productCode",
              );
              await existingRecord.populate(
                "storefrontId",
                "locationName locationCode",
              );
              return { status: "duplicate", record: existingRecord };
            }
          }
          // For other errors, rethrow to be handled by asyncErrorHandler
          throw error;
        }
      });

      const results = await Promise.allSettled(createPromises);

      // Process results - collect created and duplicate records
      for (const result of results) {
        if (result.status === "fulfilled") {
          const { status, record } = result.value;
          if (status === "created") {
            createdRecords.push(record);
          } else if (status === "duplicate") {
            duplicateRecords.push(record);
          }
        } else {
          // If creation failed for unexpected reasons, throw to be handled by asyncErrorHandler
          throw result.reason;
        }
      }
    }

    // Combine existing records with duplicates found during creation
    const allExistingRecords = [...existingRecords, ...duplicateRecords];

    // Populate existing records for response (if not already populated)
    for (const record of existingRecords) {
      if (!record.populated("inventoryId")) {
        await record.populate("inventoryId", "productName productCode wholesalePrices");
        await record.populate("storefrontId", "locationName locationCode");
      }
    }

    res.status(201).json({
      success: true,
      message: `Processed ${inventoryIds.length} inventory record(s)`,
      data: {
        created: createdRecords,
        alreadyExists: allExistingRecords,
        summary: {
          total: inventoryIds.length,
          created: createdRecords.length,
          alreadyExists: allExistingRecords.length,
        },
      },
    });
  },
);

// Get all storefront inventory with filtering, pagination, and sorting
export const getAllStorefrontInventory = asyncErrorHandler(
  async (req, res, next) => {
    const {
      page,
      limit,
      storefrontId,
      inventoryId,
      isLowStock,
      search,
      category,
      batchNumber,
      sortBy = "createdAt",
      sortOrder = "desc",
    } = req.query;

    // Build query
    const query = {};

    if (storefrontId) {
      if (!mongoose.Types.ObjectId.isValid(storefrontId)) {
        return next(new CustomError(400, "Invalid storefront ID format"));
      }
      query.storefrontId = new mongoose.Types.ObjectId(storefrontId);
    }

    if (inventoryId) {
      if (!mongoose.Types.ObjectId.isValid(inventoryId)) {
        return next(new CustomError(400, "Invalid inventory ID format"));
      }
      query.inventoryId = new mongoose.Types.ObjectId(inventoryId);
    }

    if (isLowStock !== undefined) {
      query.isLowStock = isLowStock === "true";
    }

    if (req.query.hasDiscount === "true") {
      query["discount.isActive"] = true;
      query["discount.value"] = { $gt: 0 };
    }

    if (search) {
      // Search in populated fields - we'll need to search after population
      // For now, search by productCode if it matches ObjectId pattern, otherwise skip
      if (mongoose.Types.ObjectId.isValid(search)) {
        query.$or = [{ inventoryId: search }, { storefrontId: search }];
      }
    }

    // Build aggregation pipeline to filter by status (since status is in Inventory model)
    const pipeline = [
      { $match: query },
      {
        $lookup: {
          from: "inventories",
          localField: "inventoryId",
          foreignField: "_id",
          as: "inventoryId",
        },
      },
      { $unwind: "$inventoryId" },
      { $match: { "inventoryId.status": "active", "inventoryId.isDeleted": { $ne: true } } },
    ];

    if (category) {
      pipeline.push({ $match: { "inventoryId.category": category } });
    }

    if (search) {
      pipeline.push({
        $match: {
          $or: [
            { "inventoryId.productName": { $regex: search, $options: "i" } },
            { "inventoryId.productCode": { $regex: search, $options: "i" } },
            { "inventoryId.barcode": { $regex: search, $options: "i" } },
          ],
        },
      });
    }

    // GROUP BY PRODUCT (inventoryId) - Summing up quantities of different batches
    pipeline.push(
      {
        $group: {
          _id: {
            inventoryId: "$inventoryId._id",
            storefrontId: "$storefrontId"
          },
          stockRecordId: { $first: "$_id" },
          quantity: { $sum: "$quantity" },
          isLowStock: { $max: "$isLowStock" },
          lastUpdated: { $max: "$lastUpdated" },
          createdAt: { $min: "$createdAt" },
          updatedAt: { $max: "$updatedAt" },
          inventoryId: { $first: "$inventoryId" },
          discount: { $first: "$discount" }
        }
      },
      {
        $lookup: {
          from: "locationprofiles",
          localField: "_id.storefrontId",
          foreignField: "_id",
          as: "storefrontId",
        },
      },
      { $unwind: "$storefrontId" },
      {
        $project: {
          _id: "$_id.inventoryId", // Set _id as the inventory ID for consistency
          stockRecordId: 1,
          quantity: 1,
          isLowStock: 1,
          lastUpdated: 1,
          createdAt: 1,
          updatedAt: 1,
          inventoryId: 1,
          discount: 1,
          storefrontId: {
            _id: "$storefrontId._id",
            locationName: "$storefrontId.locationName",
            locationCode: "$storefrontId.locationCode"
          }
        }
      }
    );


    // Build query chain using aggregate for status filtering and summary statistics
    const summaryPipeline = [
      ...pipeline,
      {
        $group: {
          _id: null,
          totalProducts: { $sum: 1 },
          totalQuantity: { $sum: "$quantity" },
          totalAmount: {
            $sum: { $multiply: ["$quantity", "$inventoryId.sellingPrice"] },
          },
        },
      },
    ];

    const summaryResult = await StorefrontInventory.aggregate(summaryPipeline);
    const summary =
      summaryResult.length > 0
        ? {
            totalProducts: summaryResult[0].totalProducts,
            totalQuantity: summaryResult[0].totalQuantity,
            totalAmount: summaryResult[0].totalAmount,
          }
        : {
            totalProducts: 0,
            totalQuantity: 0,
            totalAmount: 0,
          };

    // Sort
    const sort = {};
    sort[sortBy] = sortOrder === "asc" ? 1 : -1;
    pipeline.push({ $sort: sort });

    // Apply pagination
    const pageNum = parseInt(page) || 1;
    const limitNum = parseInt(limit) || 10;
    const skip = (pageNum - 1) * limitNum;

    const usePagination = page !== undefined || limit !== undefined;
    if (usePagination) {
      pipeline.push({ $skip: skip });
      pipeline.push({ $limit: limitNum });
    }

    // Execute aggregate query
    const stock = await StorefrontInventory.aggregate(pipeline);

    const processedStock = stock.map((item) => {
      const inv = item.inventoryId;
      const pricing = resolveUnitPrice({
        inventory: inv,
        stockRecord: item,
        quantity: 1,
        channel: "pos",
      });
      return {
        ...item,
        effectivePrice: pricing.unitPrice,
        isDiscountActive: isDiscountEffective(item.discount),
      };
    });

    const response = {
      success: true,
      message:
        "Storefront inventory retrieved successfully (Active products only)",
      summary,
      data: processedStock,
    };

    if (usePagination) {
      response.pagination = {
        currentPage: pageNum,
        totalPages: Math.ceil(summary.totalProducts / limitNum),
        totalItems: summary.totalProducts,
        itemsPerPage: limitNum,
      };
    }

    res.status(200).json(response);
  },
);

// Get storefront inventory by ID
export const getStorefrontInventoryById = asyncErrorHandler(
  async (req, res, next) => {
    const { id } = req.params;

    // Validate MongoDB ObjectId format
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return next(
        new CustomError(400, "Invalid storefront inventory ID format"),
      );
    }

    let stock = await StorefrontInventory.findById(id)
      .populate(
        "inventoryId",
        "productName productCode SKU category buyingPrice sellingPrice wholesalePrices barcode status",
      )
      .populate("storefrontId", "locationName locationCode locationAddress");

    if (!stock) {
      // Fallback search by inventoryId
      stock = await StorefrontInventory.findOne({ inventoryId: id })
        .populate(
          "inventoryId",
          "productName productCode SKU category buyingPrice sellingPrice wholesalePrices barcode status",
        )
        .populate("storefrontId", "locationName locationCode locationAddress");
    }

    if (!stock) {
      return next(new CustomError(404, "Storefront inventory not found"));
    }

    res.status(200).json({
      success: true,
      message: "Storefront inventory retrieved successfully",
      data: stock,
    });
  },
);

// Update storefront inventory quantity with ACID properties
// Uses quantityChange: positive number = add, negative number = subtract
export const updateStorefrontInventoryQuantity = asyncErrorHandler(
  async (req, res, next) => {
    const { id } = req.params;
    const { quantityChange, reason, storefrontId } = req.body;

    // Validate MongoDB ObjectId format
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return next(
        new CustomError(400, "Invalid storefront inventory ID format"),
      );
    }

    // Validate quantityChange
    if (
      typeof quantityChange !== "number" ||
      quantityChange === 0 ||
      !Number.isFinite(quantityChange)
    ) {
      return next(
        new CustomError(
          400,
          "A valid non-zero numeric 'quantityChange' is required. Use positive number to add, negative number to subtract.",
        ),
      );
    }

    // Get admin ID from authenticated user
    const adminId = req.user?._id;
    if (!adminId) {
      return next(
        new CustomError(401, "Authentication required. Admin ID not found."),
      );
    }

    // Start MongoDB session for transaction (ACID properties)
    const session = await mongoose.startSession();
    session.startTransaction();

    try {
      // Find the stock before the update to get the current quantity
      // Support finding by StorefrontInventory document _id or product inventoryId
      let stockToUpdate = await StorefrontInventory.findById(id)
        .populate("inventoryId", "productName productCode SKU wholesalePrices")
        .populate("storefrontId", "locationName locationCode type isDeleted")
        .session(session);

      if (!stockToUpdate) {
        const query = { inventoryId: id };
        const reqStorefrontId = storefrontId || req.query.storefrontId;
        if (reqStorefrontId && mongoose.Types.ObjectId.isValid(reqStorefrontId)) {
          query.storefrontId = reqStorefrontId;
        }
        stockToUpdate = await StorefrontInventory.findOne(query)
          .populate("inventoryId", "productName productCode SKU wholesalePrices")
          .populate("storefrontId", "locationName locationCode type isDeleted")
          .session(session);
      }

      if (!stockToUpdate && (storefrontId || req.query.storefrontId) && quantityChange > 0) {
        const targetStorefrontId = storefrontId || req.query.storefrontId;
        if (mongoose.Types.ObjectId.isValid(targetStorefrontId)) {
          const newStock = await StorefrontInventory.findOrCreateStock(
            id,
            targetStorefrontId,
            "__LEGACY__"
          );
          stockToUpdate = await StorefrontInventory.findById(newStock._id)
            .populate("inventoryId", "productName productCode SKU wholesalePrices")
            .populate("storefrontId", "locationName locationCode type isDeleted")
            .session(session);
        }
      }

      if (!stockToUpdate) {
        await session.abortTransaction();
        session.endSession();
        return next(new CustomError(404, "Storefront inventory not found"));
      }

      // Validate storefront exists and is not deleted
      if (stockToUpdate.storefrontId?.isDeleted) {
        await session.abortTransaction();
        session.endSession();
        return next(new CustomError(404, "Storefront is deleted"));
      }

      // Validate location type
      if (stockToUpdate.storefrontId?.type !== "storefront") {
        await session.abortTransaction();
        session.endSession();
        return next(new CustomError(400, "Location is not a storefront"));
      }

      const beforeQuantity = stockToUpdate.quantity || 0;
      const afterQuantity = beforeQuantity + quantityChange;

      // Validate that the new quantity won't be negative
      if (afterQuantity < 0) {
        await session.abortTransaction();
        session.endSession();
        return next(
          new CustomError(
            400,
            `Cannot update storefront inventory quantity. Current quantity: ${beforeQuantity}, requested change: ${quantityChange}. This would result in a negative quantity (${afterQuantity}).`,
          ),
        );
      }

      // Perform the update using findByIdAndUpdate with $inc for atomic operation
      const updatedStock = await StorefrontInventory.findByIdAndUpdate(
        stockToUpdate._id,
        {
          $inc: { quantity: quantityChange },
          $set: { lastUpdated: new Date() },
        },
        { new: true, runValidators: true, session },
      )
        .populate(
          "inventoryId",
          "productName productCode SKU category wholesalePrices barcode status",
        )
        .populate("storefrontId", "locationName locationCode");

      // Create audit log entry
      const action = determineActionType(quantityChange, false);
      await createStockAuditLog({
        inventoryId: stockToUpdate.inventoryId._id,
        adminId: adminId,
        locationId: stockToUpdate.storefrontId._id,
        locationType: "storefront",
        stockRecordId: stockToUpdate._id,
        beforeQuantity: beforeQuantity,
        afterQuantity: afterQuantity,
        quantityChange: quantityChange,
        action: action,
        reason: reason || null,
        relatedTransactionId: null,
        relatedTransactionType: null,
        session: session,
      });

      // Commit the transaction
      await session.commitTransaction();
      session.endSession();

      // Determine action type for response message
      const actionType = quantityChange > 0 ? "add" : "remove";
      const actionMessage =
        quantityChange > 0
          ? `increased by ${Math.abs(quantityChange)}`
          : `decreased by ${Math.abs(quantityChange)}`;

      res.status(200).json({
        success: true,
        message: `Storefront inventory quantity ${actionMessage} successfully. New quantity: ${updatedStock.quantity}`,
        data: updatedStock,
        operation: {
          type: actionType,
          previousQuantity: beforeQuantity,
          newQuantity: updatedStock.quantity,
          quantityChange: quantityChange,
        },
      });
    } catch (error) {
      // Abort transaction on error
      await session.abortTransaction();
      session.endSession();

      // If it's already a CustomError, pass it through
      if (error instanceof CustomError) {
        return next(error);
      }

      // Otherwise, create a new error
      return next(
        new CustomError(
          500,
          `Failed to update storefront inventory quantity: ${error.message}`,
        ),
      );
    }
  },
);

export const getExpiringStorefrontInventory = asyncErrorHandler(
  async (req, res, next) => {
    const { storefrontId } = req.params;
    const { days = 30 } = req.query;

    if (!mongoose.Types.ObjectId.isValid(storefrontId)) {
      return next(new CustomError(400, "Invalid storefront ID format"));
    }

    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const thresholdDate = new Date();
    thresholdDate.setDate(today.getDate() + parseInt(days));
    thresholdDate.setHours(23, 59, 59, 999);

    const expiringStock = await StorefrontInventory.find({
      storefrontId,
      expiryDate: { $gte: today, $lte: thresholdDate },
      quantity: { $gt: 0 }
    })
      .populate("inventoryId")
      .sort({ expiryDate: 1 });

    res.status(200).json({
      success: true,
      message: "Expiring storefront stock retrieved successfully",
      data: expiringStock
    });
  }
);

// Update discount for a single storefront inventory item
export const updateStorefrontInventoryDiscount = asyncErrorHandler(
  async (req, res, next) => {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return next(new CustomError(400, "Invalid storefront inventory ID format"));
    }

    // Try finding by StorefrontInventory._id first
    let stockRecord = await StorefrontInventory.findById(id).populate(
      "inventoryId",
      "productName productCode sellingPrice buyingPrice wholesalePrices",
    );

    // If not found by document ID, try finding by inventoryId
    if (!stockRecord) {
      const query = { inventoryId: id };
      const sfId = req.body.storefrontId || req.query.storefrontId;
      if (sfId && mongoose.Types.ObjectId.isValid(sfId)) {
        query.storefrontId = sfId;
      }
      stockRecord = await StorefrontInventory.findOne(query).populate(
        "inventoryId",
        "productName productCode sellingPrice buyingPrice wholesalePrices",
      );
    }

    if (!stockRecord) {
      return next(new CustomError(404, "Storefront inventory record not found"));
    }

    // Extract discount data either from nested discount object or top-level body
    const discountData =
      req.body.discount !== undefined ? req.body.discount : req.body;

    // Handle removal
    if (discountData === null) {
      stockRecord.discount = {
        type: "percentage",
        value: 0,
        startDate: null,
        endDate: null,
        isActive: false,
        channel: "all",
        updatedBy: req.user?._id || null,
      };
      stockRecord.lastUpdated = new Date();
      await stockRecord.save();

      return res.status(200).json({
        success: true,
        message: "Storefront inventory discount removed successfully",
        data: stockRecord,
      });
    }

    const { type, value, startDate, endDate, isActive, channel } = discountData;

    const inventoryItem = stockRecord.inventoryId;
    const sellingPrice = inventoryItem
      ? Number(inventoryItem.sellingPrice) || 0
      : 0;

    const discountType = type || stockRecord.discount?.type || "percentage";
    if (!["percentage", "fixed"].includes(discountType)) {
      return next(new CustomError(400, "Discount type must be percentage or fixed"));
    }

    const discountChannel =
      channel || stockRecord.discount?.channel || "all";
    if (!DISCOUNT_CHANNELS.includes(discountChannel)) {
      return next(
        new CustomError(400, "Discount channel must be all, ecommerce, or pos"),
      );
    }

    const numValue =
      value !== undefined
        ? Number(value)
        : stockRecord.discount?.value || 0;
    if (isNaN(numValue) || numValue < 0) {
      return next(new CustomError(400, "Discount value cannot be negative"));
    }

    if (discountType === "percentage" && numValue > 100) {
      return next(new CustomError(400, "Percentage discount cannot exceed 100%"));
    }

    if (discountType === "fixed" && numValue > sellingPrice) {
      return next(
        new CustomError(
          400,
          `Fixed discount value (${numValue} MMK) cannot exceed product selling price (${sellingPrice} MMK)`,
        ),
      );
    }

    const parsedStart =
      startDate !== undefined
        ? startDate
          ? new Date(startDate)
          : null
        : stockRecord.discount?.startDate;
    const parsedEnd =
      endDate !== undefined
        ? endDate
          ? new Date(endDate)
          : null
        : stockRecord.discount?.endDate;

    if (parsedStart && parsedEnd && new Date(parsedEnd) < new Date(parsedStart)) {
      return next(
        new CustomError(400, "Discount end date cannot be earlier than start date"),
      );
    }

    const activeFlag =
      isActive !== undefined ? Boolean(isActive) : numValue > 0;

    stockRecord.discount = {
      type: discountType,
      value: numValue,
      startDate: parsedStart,
      endDate: parsedEnd,
      isActive: activeFlag,
      channel: discountChannel,
      updatedBy: req.user?._id || null,
    };

    stockRecord.lastUpdated = new Date();
    await stockRecord.save();

    const pricing = resolveUnitPrice({
      inventory: inventoryItem,
      stockRecord,
      quantity: 1,
      channel: "pos",
    });

    const populatedRecord = await StorefrontInventory.findById(stockRecord._id)
      .populate(
        "inventoryId",
        "productName productCode SKU category buyingPrice sellingPrice wholesalePrices barcode status",
      )
      .populate("storefrontId", "locationName locationCode locationAddress")
      .populate("discount.updatedBy", "name role");

    res.status(200).json({
      success: true,
      message: "Storefront inventory discount updated successfully",
      data: {
        ...populatedRecord.toObject(),
        effectivePrice: pricing.unitPrice,
        isDiscountActive: isDiscountEffective(stockRecord.discount),
      },
    });
  }
);

// Bulk update discount for storefront inventory items
export const bulkUpdateStorefrontDiscount = asyncErrorHandler(
  async (req, res, next) => {
    const { storefrontId, category } = req.body;
    const inventoryIds = req.body.inventoryIds || req.body.itemIds;
    const discount = req.body.discount;

    if (!storefrontId || !mongoose.Types.ObjectId.isValid(storefrontId)) {
      return next(new CustomError(400, "Valid storefrontId is required"));
    }

    const storefront = await LocationProfile.findOne({
      _id: storefrontId,
      type: "storefront",
      isDeleted: false,
    });
    if (!storefront) {
      return next(new CustomError(404, "Storefront not found"));
    }

    // Exactly one of inventoryIds or category is required
    const hasInventoryIds =
      Array.isArray(inventoryIds) && inventoryIds.length > 0;
    const hasCategory = Boolean(
      category && typeof category === "string" && category.trim(),
    );

    if (
      (hasInventoryIds && hasCategory) ||
      (!hasInventoryIds && !hasCategory)
    ) {
      return next(
        new CustomError(
          400,
          "Exactly one of 'inventoryIds' (array) or 'category' (string) is required",
        ),
      );
    }

    // Handle bulk removal
    if (discount === null) {
      const filter = { storefrontId: storefront._id };
      if (hasCategory) {
        const catRegex = new RegExp(`^${category.trim()}$`, "i");
        const matchedInventories = await Inventory.find({
          category: catRegex,
          isDeleted: { $ne: true },
        }).select("_id");
        filter.inventoryId = { $in: matchedInventories.map((i) => i._id) };
      } else {
        const validIds = inventoryIds
          .filter((id) => mongoose.Types.ObjectId.isValid(id))
          .map((id) => new mongoose.Types.ObjectId(id));
        filter.$or = [
          { inventoryId: { $in: validIds } },
          { _id: { $in: validIds } },
        ];
      }

      const result = await StorefrontInventory.updateMany(filter, {
        $set: {
          discount: {
            type: "percentage",
            value: 0,
            startDate: null,
            endDate: null,
            isActive: false,
            channel: "all",
            updatedBy: req.user?._id || null,
          },
          lastUpdated: new Date(),
        },
      });

      return res.status(200).json({
        success: true,
        message: `Discounts removed for ${result.modifiedCount} items successfully`,
        data: {
          matchedCount: result.matchedCount,
          modifiedCount: result.modifiedCount,
        },
      });
    }

    if (!discount || typeof discount !== "object") {
      return next(new CustomError(400, "Discount object is required"));
    }

    const discountType = discount.type || "percentage";
    if (!["percentage", "fixed"].includes(discountType)) {
      return next(new CustomError(400, "Discount type must be percentage or fixed"));
    }

    const discountChannel = discount.channel || "all";
    if (!DISCOUNT_CHANNELS.includes(discountChannel)) {
      return next(
        new CustomError(400, "Discount channel must be all, ecommerce, or pos"),
      );
    }

    const numValue = Number(discount.value);
    if (isNaN(numValue) || numValue < 0) {
      return next(new CustomError(400, "Discount value cannot be negative"));
    }

    if (discountType === "percentage" && numValue > 100) {
      return next(new CustomError(400, "Percentage discount cannot exceed 100%"));
    }

    const parsedStart = discount.startDate ? new Date(discount.startDate) : null;
    const parsedEnd = discount.endDate ? new Date(discount.endDate) : null;
    if (parsedStart && parsedEnd && parsedEnd < parsedStart) {
      return next(
        new CustomError(400, "Discount end date cannot be earlier than start date"),
      );
    }

    let targetInventoryIds = [];
    if (hasCategory) {
      const catRegex = new RegExp(`^${category.trim()}$`, "i");
      const matchedInventories = await Inventory.find({
        category: catRegex,
        isDeleted: { $ne: true },
      }).select("_id sellingPrice productCode productName");
      if (matchedInventories.length === 0) {
        return next(
          new CustomError(
            404,
            `No active products found in category '${category}'`,
          ),
        );
      }
      targetInventoryIds = matchedInventories.map((inv) => inv._id);

      // Rule R6 validation for fixed discount
      if (discountType === "fixed" && numValue > 0) {
        const cheapest = matchedInventories.reduce(
          (min, item) => (item.sellingPrice < min.sellingPrice ? item : min),
          matchedInventories[0],
        );
        if (numValue > cheapest.sellingPrice) {
          return next(
            new CustomError(
              400,
              `Fixed discount value (${numValue} MMK) cannot exceed selling price of '${cheapest.productName}' (${cheapest.sellingPrice} MMK) in this category`,
            ),
          );
        }
      }
    } else {
      const invalidIds = inventoryIds.filter(
        (id) => !mongoose.Types.ObjectId.isValid(id),
      );
      if (invalidIds.length > 0) {
        return next(
          new CustomError(
            400,
            `Invalid inventory ID format(s): ${invalidIds.join(", ")}`,
          ),
        );
      }

      let matchedInventories = await Inventory.find({
        _id: { $in: inventoryIds },
        isDeleted: { $ne: true },
      }).select("_id sellingPrice productCode productName");

      if (matchedInventories.length === 0) {
        // Check if inventoryIds are storefrontInventory IDs
        const stockDocs = await StorefrontInventory.find({
          _id: { $in: inventoryIds },
          storefrontId: storefront._id,
        }).select("inventoryId");
        const foundInvIds = stockDocs.map((s) => s.inventoryId);
        matchedInventories = await Inventory.find({
          _id: { $in: foundInvIds },
          isDeleted: { $ne: true },
        }).select("_id sellingPrice productCode productName");
      }

      if (matchedInventories.length === 0) {
        return next(
          new CustomError(404, "No active products found for provided inventoryIds"),
        );
      }
      targetInventoryIds = matchedInventories.map((inv) => inv._id);

      // Rule R6 validation for fixed discount
      if (discountType === "fixed" && numValue > 0) {
        const cheapest = matchedInventories.reduce(
          (min, item) => (item.sellingPrice < min.sellingPrice ? item : min),
          matchedInventories[0],
        );
        if (numValue > cheapest.sellingPrice) {
          return next(
            new CustomError(
              400,
              `Fixed discount value (${numValue} MMK) cannot exceed selling price of '${cheapest.productName}' (${cheapest.sellingPrice} MMK)`,
            ),
          );
        }
      }
    }

    const discountPayload = {
      type: discountType,
      value: numValue,
      startDate: parsedStart,
      endDate: parsedEnd,
      isActive:
        discount.isActive !== undefined ? Boolean(discount.isActive) : numValue > 0,
      channel: discountChannel,
      updatedBy: req.user?._id || null,
    };

    const validRawIds = (inventoryIds || [])
      .filter((id) => mongoose.Types.ObjectId.isValid(id))
      .map((id) => new mongoose.Types.ObjectId(id));

    const result = await StorefrontInventory.updateMany(
      {
        storefrontId: new mongoose.Types.ObjectId(storefrontId),
        $or: [
          { inventoryId: { $in: targetInventoryIds } },
          { _id: { $in: validRawIds } },
        ],
      },
      {
        $set: {
          discount: discountPayload,
          lastUpdated: new Date(),
        },
      },
    );

    res.status(200).json({
      success: true,
      message: `Discount applied to ${result.modifiedCount} items successfully`,
      data: {
        matchedCount: result.matchedCount,
        modifiedCount: result.modifiedCount,
        discount: discountPayload,
      },
    });
  }
);
