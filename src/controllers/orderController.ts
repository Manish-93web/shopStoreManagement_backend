import { logAudit } from '../utils/auditLogger.js';
import { Response } from 'express';
import mongoose from 'mongoose';
import Order from '../models/Order.js';
import Inventory from '../models/Inventory.js';
import Product from '../models/Product.js';
import Customer from '../models/Customer.js';
import AuditLog from '../models/AuditLog.js';
import asyncHandler from '../utils/asyncHandler.js';
import ApiResponse from '../utils/apiResponse.js';
import { TenantRequest } from '../middleware/tenantHandler.js';
import { emitToStore } from '../config/socket.js';
import { sendEmail } from '../utils/emailService.js';
import { sendSMS } from '../utils/smsService.js';
import PaymentTransaction from '../models/PaymentTransaction.js';
import { notificationService } from '../services/notificationService.js';
import Store from '../models/Store.js';
import Wallet from '../models/Wallet.js';
import webhookService from '../services/webhookService.js';
import Coupon from '../models/Coupon.js';
import Loyalty from '../models/Loyalty.js';
import redisClient, { bumpCacheVersion, getCacheVersion } from '../config/redis.js';
import CustomerDue from '../models/CustomerDue.js';
import InventoryBatch from '../models/InventoryBatch.js';
import Settings from '../models/Settings.js';
import { recordStockMovement } from '../utils/stockMovement.js';
import { expandForStock } from '../utils/comboStock.js';
import { isDecimalUnit } from '../utils/units.js';
import ProductSerial from '../models/ProductSerial.js';

// Batch (FEFO — soonest-expiring first) and serial (FIFO, auto-assigned since
// POS checkout has no per-unit serial picker) consumption for a sold item.
// Best-effort and non-blocking: most products aren't under batch/serial
// tracking at all, and Inventory.quantity (updated by the caller) remains the
// authoritative stock count regardless of whether any batch/serial records
// exist to reconcile against.
async function consumeStockRecords(storeId: string, item: any, orderId: mongoose.Types.ObjectId) {
    let remaining = item.quantity;
    const batchQuery: any = {
        storeId,
        product: item.product,
        status: 'Active',
        currentQuantity: { $gt: 0 },
        // Expired batches are never sold from.
        $or: [{ expiryDate: { $exists: false } }, { expiryDate: null }, { expiryDate: { $gt: new Date() } }],
    };
    if (item.variant) batchQuery.variant = item.variant;
    const batches = await InventoryBatch.find(batchQuery).sort({ expiryDate: 1 });
    for (const batch of batches) {
        if (remaining <= 0) break;
        const deduct = Math.min(batch.currentQuantity, remaining);
        batch.currentQuantity -= deduct;
        remaining -= deduct;
        await batch.save();
    }

    // Serial-tracked products sell the exact serial numbers entered on the bill; others auto-assign.
    const serialQuery: any = { storeId, product: item.product, status: 'In Stock' };
    if (item.variant) serialQuery.variant = item.variant;
    const chosen: string[] = Array.isArray(item.serialNumbers) ? item.serialNumbers : [];
    if (chosen.length > 0) serialQuery.serialNumber = { $in: chosen };
    const serials = await ProductSerial.find(serialQuery).sort({ createdAt: 1 }).limit(item.quantity);
    const warrantyMonths: number = item.warrantyMonths || 0;
    for (const serial of serials) {
        if (warrantyMonths > 0) {
            const until = new Date();
            until.setMonth(until.getMonth() + warrantyMonths);
            serial.warrantyExpiry = until;
        }
        serial.status = 'Sold';
        serial.currentOrder = orderId;
        serial.history.push({ action: 'Sold', date: new Date(), referenceId: orderId });
        await serial.save();
    }
}

// Reverse of consumeStockRecords, for order cancellation — without this, a
// cancelled order would credit Inventory.quantity back but leave batches
// permanently under-counted and serials permanently stuck "Sold".
async function restoreStockRecords(storeId: string, item: any, orderId: mongoose.Types.ObjectId) {
    let remaining = item.quantity;
    const batchQuery: any = { storeId, product: item.product, status: 'Active' };
    if (item.variant) batchQuery.variant = item.variant;
    // Best-effort — this doesn't know exactly which batch(es) the original sale
    // drew from, only that some were drawn from in soonest-expiry-first order,
    // so it credits back in the reverse (latest-expiry-first) order among
    // batches with room.
    const batches = await InventoryBatch.find(batchQuery).sort({ expiryDate: -1 });
    for (const batch of batches) {
        if (remaining <= 0) break;
        const room = batch.initialQuantity - batch.currentQuantity;
        if (room <= 0) continue;
        const credit = Math.min(room, remaining);
        batch.currentQuantity += credit;
        remaining -= credit;
        await batch.save();
    }

    // Serials are precise, unlike batches — this order's id was stamped on
    // exactly the units it sold, so the reversal is exact, not a heuristic.
    const serialQuery: any = { storeId, product: item.product, status: 'Sold', currentOrder: orderId };
    if (item.variant) serialQuery.variant = item.variant;
    const serials = await ProductSerial.find(serialQuery);
    for (const serial of serials) {
        serial.status = 'In Stock';
        serial.currentOrder = undefined;
        serial.history.push({ action: 'Returned to stock (order cancelled)', date: new Date(), referenceId: orderId });
        await serial.save();
    }
}

// @desc    Create a new POS order
// @route   POST /api/orders
// @access  Private (Cashier/Manager/Owner)
export const createOrder = asyncHandler(async (req: TenantRequest, res: Response) => {
    const {
        customerId,
        items,
        subTotal,
        taxTotal,
        discountTotal,
        discountReason,
        grandTotal,
        paymentDetails,
        loyaltyPointsUsed,
        couponCode,
        isGstBill = true,
        roundOff = 0,
    } = req.body;

    const orderNumber = `ORD-${Date.now()}`;

    // Stock rules: archived products cannot be sold, whole-number units reject fractions, and — when the
    // store turned "allow negative stock" off — a sale cannot take more than what is on hand.
    const [saleProducts, saleSettings] = await Promise.all([
        Product.find({ _id: { $in: items.map((i: any) => i.product) }, storeId: req.tenantId }).select(
            'name unit isActive trackBatch trackSerial warrantyMonths'
        ),
        Settings.findOne({ storeId: req.tenantId }).select('inventoryConfig'),
    ]);
    const saleProductById = new Map(saleProducts.map((p) => [p._id.toString(), p]));
    const allowNegativeStock = saleSettings?.inventoryConfig?.allowNegativeStock !== false;
    for (const item of items) {
        const p = saleProductById.get(String(item.product));
        if (!p) return res.status(400).json(new ApiResponse(400, null, `Product "${item.name}" was not found.`));
        if (p.isActive === false) {
            return res
                .status(400)
                .json(
                    new ApiResponse(400, null, `"${p.name}" is inactive and cannot be sold. Remove it from the bill.`)
                );
        }
        if (!(item.quantity > 0)) {
            return res.status(400).json(new ApiResponse(400, null, `Enter a quantity for "${p.name}".`));
        }
        if (!isDecimalUnit(p.unit) && !Number.isInteger(item.quantity)) {
            return res
                .status(400)
                .json(new ApiResponse(400, null, `"${p.name}" is sold in whole ${p.unit || 'pcs'} only.`));
        }

        // Serial / IMEI products: one serial number per unit, each one in stock.
        if (p.trackSerial) {
            const serials: string[] = (item.serialNumbers || []).map((s: any) => String(s).trim()).filter(Boolean);
            if (serials.length !== item.quantity || new Set(serials).size !== serials.length) {
                return res
                    .status(400)
                    .json(
                        new ApiResponse(
                            400,
                            null,
                            `Enter ${item.quantity} different serial number${item.quantity > 1 ? 's' : ''} for "${p.name}".`
                        )
                    );
            }
            const available = await ProductSerial.countDocuments({
                storeId: req.tenantId,
                product: item.product,
                status: 'In Stock',
                serialNumber: { $in: serials },
            });
            if (available !== serials.length) {
                return res
                    .status(400)
                    .json(new ApiResponse(400, null, `A serial number for "${p.name}" is not in stock.`));
            }
            item.serialNumbers = serials;
        }
        item.warrantyMonths = p.warrantyMonths || 0;

        // Medicine / food: when batches are recorded, only unexpired stock may be sold.
        if (p.trackBatch) {
            const batches = await InventoryBatch.find({
                storeId: req.tenantId,
                product: item.product,
                status: 'Active',
                currentQuantity: { $gt: 0 },
            }).select('currentQuantity expiryDate');
            if (batches.length > 0) {
                const now = new Date();
                const fresh = batches
                    .filter((b) => !b.expiryDate || b.expiryDate > now)
                    .reduce((sum, b) => sum + b.currentQuantity, 0);
                if (fresh < item.quantity) {
                    return res
                        .status(400)
                        .json(
                            new ApiResponse(
                                400,
                                null,
                                fresh > 0
                                    ? `Only ${fresh} unexpired of "${p.name}" available.`
                                    : `All stock of "${p.name}" has expired and cannot be sold.`
                            )
                        );
                }
            }
        }
    }

    // A combo has no stock of its own — the stock that moves is its components'.
    const stockItems = await expandForStock(req.tenantId!, items);
    const wanted = new Map<string, { qty: number; item: any }>();
    for (const item of stockItems) {
        const key = `${item.product}:${item.variant || ''}`;
        wanted.set(key, { qty: (wanted.get(key)?.qty || 0) + item.quantity, item });
    }
    if (!allowNegativeStock) {
        for (const { qty, item } of wanted.values()) {
            const invFilter: any = { store: req.tenantId };
            if (item.variant) invFilter.variant = item.variant;
            else {
                invFilter.product = item.product;
                invFilter.variant = { $exists: false };
            }
            const stock = await Inventory.findOne(invFilter).select('quantity');
            const available = stock?.quantity ?? 0;
            if (available < qty) {
                return res
                    .status(400)
                    .json(
                        new ApiResponse(
                            400,
                            null,
                            `Not enough stock for "${item.name}": ${available} available, ${qty} requested.`
                        )
                    );
            }
        }
    }

    // Payment status/amounts are computed server-side from what was actually
    // collected, never trusted from the client — a sale that falls short of the
    // total is a partial/unpaid credit sale, which can only be recorded against
    // a real customer (walk-ins must pay in full).
    const totalCollected = paymentDetails.reduce((acc: number, p: any) => acc + p.amount, 0);
    const amountDue = Math.max(Math.round((grandTotal - totalCollected) * 100) / 100, 0);
    const amountPaid = grandTotal - amountDue;
    if (amountDue > 0.01 && !customerId) {
        return res
            .status(400)
            .json(new ApiResponse(400, null, 'Select a customer to record a partial or unpaid sale.'));
    }
    const paymentStatus: 'Paid' | 'Unpaid' | 'Partial' =
        amountDue <= 0.01 ? 'Paid' : amountPaid <= 0.01 ? 'Unpaid' : 'Partial';

    // 0. Increment Coupon usage if applicable
    if (couponCode) {
        await Coupon.findOneAndUpdate(
            { code: couponCode.toUpperCase(), storeId: req.tenantId },
            { $inc: { usageCount: 1 } }
        );
    }

    // 1. Process Wallet usage if any
    const walletPayment = paymentDetails.find((p: any) => p.method === 'Wallet');
    if (walletPayment && customerId) {
        const wallet = await Wallet.findOne({ customer: customerId, storeId: req.tenantId });
        if (!wallet || wallet.balance < walletPayment.amount) {
            return res.status(400).json(new ApiResponse(400, null, 'Insufficient wallet balance'));
        }
        wallet.balance -= walletPayment.amount;
        wallet.transactions.push({
            type: 'DEBIT',
            amount: walletPayment.amount,
            reason: `Order ${orderNumber}`,
            date: new Date(),
        });
        await wallet.save();
    }

    // GST split: CGST+SGST for intra-state sales, IGST for inter-state.
    // Defaults to intra-state when the store has no state on file, or there's no
    // customer / the customer has no state on file (the common walk-in POS case).
    const gstStore = await Store.findById(req.tenantId);
    let gstCustomerState: string | undefined;
    if (customerId) {
        const gstCustomer = await Customer.findById(customerId).select('state');
        gstCustomerState = gstCustomer?.state;
    }
    const isInterState = !!(gstStore?.state && gstCustomerState && gstStore.state !== gstCustomerState);
    const taxType: 'Intra-State' | 'Inter-State' = isInterState ? 'Inter-State' : 'Intra-State';

    // A non-GST bill charges no tax at all, regardless of what the client sent —
    // enforced here too, not just trusted from the POS payload.
    const itemsWithGstSplit = items.map((item: any) => {
        const itemTax = isGstBill ? item.tax || 0 : 0;
        return {
            ...item,
            tax: itemTax,
            cgst: isInterState ? 0 : itemTax / 2,
            sgst: isInterState ? 0 : itemTax / 2,
            igst: isInterState ? itemTax : 0,
        };
    });

    const order = await Order.create({
        orderNumber,
        storeId: req.tenantId,
        customer: customerId,
        items: itemsWithGstSplit,
        subTotal,
        taxTotal: isGstBill ? taxTotal : 0,
        taxType,
        isGstBill,
        discountTotal,
        discountReason,
        grandTotal,
        roundOff: Number(roundOff) || 0,
        amountPaid,
        amountDue,
        paymentDetails,
        loyaltyPointsUsed,
        cashier: req.user._id,
        paymentStatus,
    });

    // Write accurate PaymentTransactions for Audit Tracing
    const paymentOps = paymentDetails.map((paymentRaw: any) => ({
        transactionNumber: `TXN-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
        storeId: req.tenantId,
        orderId: order._id,
        type: 'Inflow',
        category: 'Sale',
        method: paymentRaw.method,
        amount: paymentRaw.amount,
        status: 'Completed',
        performedBy: req.user._id,
        notes: `Payment for Order ${orderNumber}`,
    }));
    await PaymentTransaction.insertMany(paymentOps);

    // 1b. Record the shortfall against the customer's dues ledger (customerId is
    // guaranteed present here — enforced by the amountDue/customerId check above).
    if (amountDue > 0.01) {
        await CustomerDue.findOneAndUpdate(
            { customer: customerId, storeId: req.tenantId },
            {
                $inc: { balance: amountDue },
                $push: {
                    transactions: {
                        type: 'CHARGE',
                        amount: amountDue,
                        reason: `Order ${orderNumber}`,
                        orderId: order._id,
                        date: new Date(),
                    },
                },
            },
            { upsert: true }
        );
        await Customer.findByIdAndUpdate(customerId, { $inc: { dueBalance: amountDue } });
    }

    // 2. Handle Customer Loyalty
    if (customerId) {
        let loyalty = await Loyalty.findOne({ customer: customerId, storeId: req.tenantId });
        if (!loyalty) {
            loyalty = new Loyalty({ customer: customerId, storeId: req.tenantId });
        }

        // Deduct points if used
        if (loyaltyPointsUsed) {
            if (loyalty.points < loyaltyPointsUsed) {
                return res.status(400).json(new ApiResponse(400, null, 'Insufficient loyalty points'));
            }
            loyalty.points -= loyaltyPointsUsed;
            loyalty.totalRedeemed += loyaltyPointsUsed;
        }

        // points based on 1% base rate (Example: 1000₹ = 10 points)
        // plus Tier multipliers - Silver: 1x, Gold: 1.5x, Platinum: 2x
        let multiplier = 1;
        if (loyalty.tier === 'Gold') multiplier = 1.5;
        if (loyalty.tier === 'Platinum') multiplier = 2;

        const earnedPoints = Math.floor((grandTotal / 100) * multiplier);
        loyalty.points += earnedPoints;
        loyalty.totalEarned += earnedPoints;
        loyalty.lifetimeSpent += grandTotal;
        loyalty.lastUpdated = new Date();

        // Auto-upgrade Tiers
        if (loyalty.lifetimeSpent >= 200000) {
            loyalty.tier = 'Platinum';
        } else if (loyalty.lifetimeSpent >= 50000) {
            loyalty.tier = 'Gold';
        }

        await loyalty.save();

        // Also update legacy field in Customer for compatibility and trigger notifications
        const customer = await Customer.findById(customerId);
        if (customer) {
            customer.loyaltyPoints += earnedPoints - (loyaltyPointsUsed || 0);
            await customer.save();

            // Send Automated Notifications via Central Service
            await notificationService.send({
                recipientId: customer._id.toString(),
                storeId: req.tenantId!.toString(),
                title: `Order Confirmed: ${orderNumber}`,
                message: `Thank you for your purchase of ₹${grandTotal}. Your order has been successfully placed.`,
                type: 'SUCCESS',
                metadata: { orderId: order._id },
            });
        }
    }

    // 3. Notify Store Owner about New Order
    const store = gstStore;
    if (store) {
        await notificationService.send({
            recipientId: store.owner.toString(),
            storeId: req.tenantId!.toString(),
            title: `New Sale: ${orderNumber}`,
            message: `A new sale of ₹${grandTotal} has been recorded by ${req.user.name}.`,
            type: 'INFO',
            metadata: { orderId: order._id },
        });
    }

    // Reduce inventory for each item (a combo is replaced by its components)
    for (const item of stockItems) {
        const invQuery: any = { store: req.tenantId };
        if (item.variant) {
            invQuery.variant = item.variant;
        } else {
            invQuery.product = item.product;
            invQuery.variant = { $exists: false }; // Base product stock if no variant
        }

        const inv = await Inventory.findOneAndUpdate(
            invQuery,
            { $inc: { quantity: -item.quantity } },
            { returnDocument: 'after' }
        );

        await recordStockMovement({
            storeId: req.tenantId!,
            product: item.product,
            variant: item.variant,
            type: 'SALE',
            quantity: -item.quantity,
            reference: orderNumber,
            referenceId: order._id as any,
            userId: req.user?._id,
        });

        try {
            await consumeStockRecords(req.tenantId!.toString(), item, order._id as any);
        } catch (err) {
            console.error(`Batch/serial consumption failed for product ${item.product}:`, err);
        }

        // Notify clients about stock change
        emitToStore(req.tenantId!.toString(), 'inventory-update', {
            productId: item.product,
            variantId: item.variant,
            newQuantity: inv?.quantity,
        });
    }
    await bumpCacheVersion(req.tenantId!.toString());
    await bumpCacheVersion(req.tenantId!.toString(), 'orders');

    // 4. Trigger Webhooks
    webhookService.trigger('order.created', req.tenantId!.toString(), order);

    res.status(201).json(new ApiResponse(201, order, 'Order created successfully'));
});

// @desc    Get all orders for a store
// @route   GET /api/orders
// @access  Private
export const getOrders = asyncHandler(async (req: TenantRequest, res: Response) => {
    const page = parseInt(req.query.page as string) || 1;
    const limit = parseInt(req.query.limit as string) || 20;
    const skip = (page - 1) * limit;
    const search = (req.query.search as string)?.trim();
    const status = (req.query.status as string)?.trim();
    const paymentMethod = (req.query.paymentMethod as string)?.trim();
    const paymentStatus = (req.query.paymentStatus as string)?.trim();
    const startDate = req.query.startDate as string;
    const endDate = req.query.endDate as string;

    const ordersCacheVersion = await getCacheVersion(req.tenantId!.toString(), 'orders');
    const cacheKey = `orders:${req.tenantId}:v${ordersCacheVersion}:p${page}:l${limit}:s${search || ''}:st${status || ''}:pm${paymentMethod || ''}:ps${paymentStatus || ''}:d${startDate || ''}-${endDate || ''}`;
    if (process.env.SKIP_REDIS !== 'true') {
        const cached = await redisClient.get(cacheKey);
        if (cached) return res.status(200).json(new ApiResponse(200, JSON.parse(cached), 'Orders from cache'));
    }

    const query: any = { storeId: req.tenantId };
    if (search) {
        // Matches either the order number directly, or any customer whose name matches —
        // a cashier is far more likely to remember "the sale to Anil" than an order number.
        const matchingCustomers = await Customer.find({
            storeId: req.tenantId,
            name: { $regex: search, $options: 'i' },
        }).select('_id');
        query.$or = [
            { orderNumber: { $regex: search, $options: 'i' } },
            ...(matchingCustomers.length ? [{ customer: { $in: matchingCustomers.map((c) => c._id) } }] : []),
        ];
    }
    if (status) query.status = status;
    if (paymentMethod) query['paymentDetails.method'] = paymentMethod;
    if (paymentStatus) query.paymentStatus = paymentStatus;
    if (startDate && endDate) {
        query.createdAt = { $gte: new Date(startDate), $lte: new Date(endDate) };
    }

    const orders = await Order.find(query)
        .populate('customer')
        .populate('cashier', 'name')
        .populate('items.product', 'name images')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean();

    const total = await Order.countDocuments(query);

    const response = {
        orders,
        pagination: {
            total,
            page,
            limit,
            pages: Math.ceil(total / limit),
        },
    };

    if (process.env.SKIP_REDIS !== 'true') {
        await redisClient.setEx(cacheKey, 300, JSON.stringify(response)); // 5 min cache
    }

    res.status(200).json(new ApiResponse(200, response));
});

// @desc    Get single order details
// @route   GET /api/orders/:id
// @access  Private
export const getOrderById = asyncHandler(async (req: TenantRequest, res: Response) => {
    const order = await Order.findOne({ _id: req.params.id, storeId: req.tenantId })
        .populate('customer')
        .populate('items.product')
        .populate('cashier', 'name');

    if (!order) {
        return res.status(404).json(new ApiResponse(404, null, 'Order not found'));
    }

    res.status(200).json(new ApiResponse(200, order));
});

// @desc    Cancel a completed order — reverses inventory, refunds any Wallet payment,
//          and returns redeemed loyalty points. Earned loyalty points are not clawed back.
// @route   PUT /api/orders/:id/cancel
// @access  Private (Cashier/Manager/Owner)
export const cancelOrder = asyncHandler(async (req: TenantRequest, res: Response) => {
    const session = await mongoose.startSession();
    session.startTransaction();
    let order;
    try {
        order = await Order.findOne({ _id: req.params.id, storeId: req.tenantId }).session(session);
        if (!order) {
            await session.abortTransaction();
            return res.status(404).json(new ApiResponse(404, null, 'Order not found'));
        }
        if (order.status === 'Cancelled') {
            await session.abortTransaction();
            return res.status(400).json(new ApiResponse(400, null, 'Order is already cancelled'));
        }

        const restoreItems = await expandForStock(req.tenantId!, order.items as any);
        for (const item of restoreItems) {
            const invQuery: any = { store: req.tenantId };
            if (item.variant) {
                invQuery.variant = item.variant;
            } else {
                invQuery.product = item.product;
                invQuery.variant = { $exists: false };
            }
            await Inventory.findOneAndUpdate(
                invQuery,
                { $inc: { quantity: item.quantity } },
                { session, upsert: true }
            );
            await recordStockMovement({
                storeId: req.tenantId!,
                product: item.product,
                variant: item.variant,
                type: 'SALE_CANCEL',
                quantity: item.quantity,
                reference: order.orderNumber,
                referenceId: order._id as any,
                userId: req.user?._id,
            });

            try {
                await restoreStockRecords(req.tenantId!.toString(), item, order._id as any);
            } catch (err) {
                console.error(`Batch/serial restoration failed for product ${item.product}:`, err);
            }
        }

        const walletPayment = order.paymentDetails.find((p) => p.method === 'Wallet');
        if (walletPayment && order.customer) {
            await Wallet.findOneAndUpdate(
                { customer: order.customer, storeId: req.tenantId },
                {
                    $inc: { balance: walletPayment.amount },
                    $push: {
                        transactions: {
                            type: 'CREDIT',
                            amount: walletPayment.amount,
                            reason: `Cancelled order ${order.orderNumber}`,
                            date: new Date(),
                        },
                    },
                },
                { session, upsert: true }
            );
            await Customer.findByIdAndUpdate(
                order.customer,
                { $inc: { walletBalance: walletPayment.amount } },
                { session }
            );
        }

        if (order.amountDue > 0.01 && order.customer) {
            // The ledger is a running balance, not per-order-allocated (same
            // simplification as the Wallet ledger) — if the customer already paid
            // down some of this due before cancelling, reverse only what's still
            // actually outstanding, never driving the balance negative.
            const dueCustomer = await Customer.findById(order.customer).session(session);
            const reversalAmount = Math.min(order.amountDue, dueCustomer?.dueBalance || 0);
            if (reversalAmount > 0.01) {
                await CustomerDue.findOneAndUpdate(
                    { customer: order.customer, storeId: req.tenantId },
                    {
                        $inc: { balance: -reversalAmount },
                        $push: {
                            transactions: {
                                type: 'ADJUSTMENT',
                                amount: reversalAmount,
                                reason: `Order ${order.orderNumber} cancelled`,
                                date: new Date(),
                            },
                        },
                    },
                    { session }
                );
                await Customer.findByIdAndUpdate(
                    order.customer,
                    { $inc: { dueBalance: -reversalAmount } },
                    { session }
                );
            }
        }

        if (order.loyaltyPointsUsed && order.customer) {
            await Loyalty.findOneAndUpdate(
                { customer: order.customer, storeId: req.tenantId },
                { $inc: { points: order.loyaltyPointsUsed, totalRedeemed: -order.loyaltyPointsUsed } },
                { session, upsert: true }
            );
        }

        order.status = 'Cancelled';
        await order.save({ session });

        await AuditLog.create(
            [
                {
                    userId: req.user._id,
                    storeId: req.tenantId,
                    action: 'CANCELLED_ORDER',
                    entity: 'Order',
                    entityId: order._id,
                    details: `Cancelled order ${order.orderNumber}`,
                },
            ],
            { session }
        );

        await session.commitTransaction();
    } catch (err) {
        await session.abortTransaction();
        throw err;
    } finally {
        session.endSession();
    }

    await bumpCacheVersion(req.tenantId!.toString());
    await bumpCacheVersion(req.tenantId!.toString(), 'orders');
    for (const item of order.items) {
        const inv = await Inventory.findOne(
            item.variant
                ? { variant: item.variant, store: req.tenantId }
                : { product: item.product, store: req.tenantId, variant: { $exists: false } }
        );
        emitToStore(req.tenantId!.toString(), 'inventory-update', {
            productId: item.product,
            variantId: item.variant,
            newQuantity: inv?.quantity,
        });
    }

    res.status(200).json(new ApiResponse(200, order, 'Order cancelled'));
});

// @desc    Log that a WhatsApp template message was sent to a customer for this
//          order — this app has no WhatsApp Business Content Template support, so
//          the actual send happens client-side via a wa.me deep link the shop
//          owner sends themselves; this just records that it happened, attributed
//          to the customer so it surfaces on their existing Activity Log tab.
// @route   POST /api/orders/:id/whatsapp-log
// @access  Private (Cashier/Manager/Owner)
export const logWhatsAppSent = asyncHandler(async (req: TenantRequest, res: Response) => {
    const { template } = req.body;
    const order = await Order.findOne({ _id: req.params.id, storeId: req.tenantId });
    if (!order) {
        return res.status(404).json(new ApiResponse(404, null, 'Order not found'));
    }
    if (order.customer) {
        await AuditLog.create({
            userId: req.user?._id,
            storeId: req.tenantId,
            action: 'WHATSAPP_SENT',
            entity: 'Customer',
            entityId: order.customer,
            details: `Sent "${template || 'WhatsApp'}" message for order ${order.orderNumber}`,
        });
    }
    res.status(200).json(new ApiResponse(200, null, 'Logged'));
});

// Permanently removes an order. Only cancelled orders can be deleted: cancelling
// is what restocks items and reverses wallet / due balances, so by the time an
// order is deleted nothing else depends on it.
export const deleteOrder = asyncHandler(async (req: TenantRequest, res: Response) => {
    const order = await Order.findOne({ _id: req.params.id, storeId: req.tenantId });
    if (!order) {
        return res.status(404).json(new ApiResponse(404, null, 'Order not found'));
    }
    if (order.status !== 'Cancelled') {
        return res
            .status(400)
            .json(new ApiResponse(400, null, 'Cancel the order first - only cancelled orders can be deleted'));
    }
    await Order.deleteOne({ _id: order._id, storeId: req.tenantId });
    await logAudit({
        req,
        storeId: req.tenantId,
        userId: req.user?._id,
        action: 'DELETE',
        entity: 'Order',
        entityId: order._id,
        details: `Deleted cancelled order ${order.orderNumber}`,
    });
    res.json(new ApiResponse(200, { _id: order._id }, 'Order deleted'));
});
