import express from "express";
import {
  getSaleReportByStorefrontId,
  getEcommerceOrderSummary,
  getOnlineOrderSummary,
  getPaymentMethodReportByStorefrontId,
  getCreditSaleReportByStorefrontId,
  getProductSalesReportByStorefrontId,
  getProductSalesOrders,
  getCreditPersonaProductReport,
  getSaleProductsAnalyticsByCreditPerson,
} from "../controllers/saleReport.controller.js";
import { protect } from "../controllers/administrationPolicy.controller.js";
import { permissionGranted } from "../controllers/administrationPolicy.controller.js";

const router = express.Router();

// Sale report for storefront or all storefronts
// Use ?storefrontId=<id> for specific storefront, omit for all storefronts
router.get(
  "/sale-report",
  protect,
  permissionGranted("owner", "admin", "cashier", "warehouse"),
  getSaleReportByStorefrontId
);

router.get(
  "/sale-report/ecommerce-orders",
  protect,
  permissionGranted("owner", "admin", "cashier", "warehouse"),
  getEcommerceOrderSummary
);

router.get(
  "/sale-report/online-orders",
  protect,
  permissionGranted("owner", "admin", "cashier", "warehouse"),
  getOnlineOrderSummary
);

// Payment method breakdown report for storefront or all storefronts (paid orders only)
// Use ?storefrontId=<id> for specific storefront, omit for all storefronts
router.get(
  "/sale-report/paid-orders",
  protect,
  permissionGranted("owner", "admin", "cashier", "warehouse"),
  getPaymentMethodReportByStorefrontId
);

// Credit sale report with credit records breakdown for storefront or all storefronts
// Use ?storefrontId=<id> for specific storefront, omit for all storefronts
router.get(
  "/sale-report/credit-orders",
  protect,
  permissionGranted("owner", "admin", "cashier", "warehouse"),
  getCreditSaleReportByStorefrontId
);

// Product/stock sales statistics report for storefront or all storefronts
// Use ?storefrontId=<id> for specific storefront, omit for all storefronts
router.get(
  "/sale-report/products",
  protect,
  permissionGranted("owner", "admin", "cashier", "warehouse"),
  getProductSalesReportByStorefrontId
);

router.get(
  "/sale-report/products/:inventoryId/orders",
  protect,
  permissionGranted("owner", "admin", "cashier"),
  getProductSalesOrders
);

// Credit persona product report
router.get(
  "/sale-report/credit-persona-products",
  protect,
  permissionGranted("owner", "admin", "cashier", "warehouse"),
  getCreditPersonaProductReport
);

// Sale products analytics by credit person - shows for each product, which credit persons bought it and their quantities
// Use ?storefrontId=<id> for specific storefront, omit for all storefronts
// Use ?inventoryId=<id> to filter by specific product, omit for all products
router.get(
  "/sale-report/products-by-credit-person",
  protect,
  permissionGranted("owner", "admin", "cashier", "warehouse"),
  getSaleProductsAnalyticsByCreditPerson
);

export default router;
