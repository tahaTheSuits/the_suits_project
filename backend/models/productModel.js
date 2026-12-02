const mongoose = require("mongoose");
const { unitField } = require("../utils/units");
const { normalizeBarcode } = require("../utils/barcode");
const { CONSUMPTION_BASES, CONSUMPTION_CADENCES } = require("../utils/consumptionRule");

const productSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: true,
      trim: true, // يشيل المسافات الزايدة من البداية والنهاية
      // Uniqueness is enforced only among ACTIVE products (see index below),
      // so an archived product's name can be reused by a new product.
    },
    // Cached stock level. The movement ledger (StockIn - StockOut) is the
    // source of truth; this value is re-synced after every movement.
    quantity: {
      type: Number,
      default: 0
    },
    unit: unitField,
    minStock: {
      type: Number,
      default: 5,
      min: 0
    },
    // Soft archiving: archived products keep all their movements so
    // historical reports stay intact. Documents created before this field
    // existed have no value and are treated as active.
    isActive: {
      type: Boolean,
      default: true
    },
    archivedAt: {
      type: Date,
      default: null
    },
    // Optional. Stored as scanned (trimmed, leading zeros kept); absent when
    // the product has no barcode. Unique (case-insensitive) among active
    // products only, so an archived product's barcode can be reused.
    barcode: {
      type: String,
      default: undefined,
      set: (value) => normalizeBarcode(value) ?? undefined
    },
    // Consumption alert rule (utils/consumptionRule.js). Absent on older
    // products: the basis is then inferred from the name when read.
    consumptionBasis: {
      type: String,
      enum: CONSUMPTION_BASES,
      default: undefined
    },
    // Optional normal maximum per room of the basis (per day for "fixed").
    normalMaxThreshold: {
      type: Number,
      min: 0,
      default: null
    },
    // How often consumption is judged: daily, weekly (7-day windows) or
    // monthly (calendar months). Absent on older products = daily.
    consumptionCadence: {
      type: String,
      enum: CONSUMPTION_CADENCES,
      default: undefined
    }
  },
  { timestamps: true }
);

// يمنع تكرار اسم المنتج (case-insensitive) between active products only.
productSchema.index(
  { name: 1 },
  {
    name: "name_active_ci_unique",
    unique: true,
    partialFilterExpression: { isActive: true },
    collation: { locale: "en", strength: 2 },
  }
);
productSchema.index({ isActive: 1 });
productSchema.index(
  { barcode: 1 },
  {
    name: "barcode_active_ci_unique",
    unique: true,
    partialFilterExpression: { isActive: true, barcode: { $type: "string" } },
    collation: { locale: "en", strength: 2 },
  }
);

module.exports = mongoose.model("Product", productSchema);
