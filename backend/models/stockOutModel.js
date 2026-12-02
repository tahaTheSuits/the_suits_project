const mongoose = require("mongoose");
const { unitField } = require("../utils/units");

const stockOutSchema = new mongoose.Schema(
  {
    product: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Product",
      required: true
    },
    quantity: {
      type: Number,
      required: true,
      min: 1
    },
    date: {
      type: Date,
      default: Date.now
    },
    unit: unitField,
    note: String,
    // Approved exception (e.g. "Apt 12: 6 water bottles per manager
    // request"). The note holds the reason; reports show these so a higher
    // per-room average has its context.
    specialAllowance: { type: Boolean, default: false },
    allowanceApartment: { type: String, trim: true, maxlength: 32, default: "" },
    // Set when the movement is edited in place (PATCH /api/movements/...).
    editedAt: { type: Date, default: null },
    editCount: { type: Number, default: 0 },
    // Idempotency key sent by the client for one intended stock out, so a
    // retried / double-submitted request (rapid scans, network retry) is
    // recorded only once.
    clientRequestId: { type: String, default: undefined }
  },
  { timestamps: true }
);

// Ledger totals per product, and date-range reports.
stockOutSchema.index({ product: 1, date: 1 });
stockOutSchema.index({ date: 1 });
stockOutSchema.index({ createdAt: 1 });
stockOutSchema.index(
  { clientRequestId: 1 },
  { name: "client_request_unique", unique: true, partialFilterExpression: { clientRequestId: { $type: "string" } } }
);

module.exports = mongoose.model("StockOut", stockOutSchema);
