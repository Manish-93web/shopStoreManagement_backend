import { Response } from 'express';
import mongoose from 'mongoose';
import { customAlphabet } from 'nanoid';
import Product from '../models/Product.js';
import Inventory from '../models/Inventory.js';
import ProductVariant from '../models/ProductVariant.js';
import asyncHandler from '../utils/asyncHandler.js';
import ApiResponse from '../utils/apiResponse.js';
import { TenantRequest } from '../middleware/tenantHandler.js';
import redisClient, { getCacheVersion, bumpCacheVersion } from '../config/redis.js';
import AuditLog from '../models/AuditLog.js';
import StockAdjustment from '../models/StockAdjustment.js';
import { notificationService } from '../services/notificationService.js';
import Store from '../models/Store.js';
import webhookService from '../services/webhookService.js';
import Category from '../models/Category.js';
import Settings from '../models/Settings.js';
import InventoryBatch from '../models/InventoryBatch.js';
import AdjustmentRequest from '../models/AdjustmentRequest.js';
import { applyStockAdjustment, VALID_ADJUSTMENT_REASONS } from '../utils/stockAdjust.js';
import { recordStockMovement, recordPriceChange, inventoryFilter } from '../utils/stockMovement.js';
import { emitToStore } from '../config/socket.js';
import {
    isTenantApproved,
    isTrialTenant,
    TRIAL_PRODUCT_LIMIT,
    trialProductLimitMessage,
} from '../middleware/usageLimits.js';

// A product's sub-category must be a child of the category chosen for it.
const subCategoryBelongsToCategory = async (
    tenantId: mongoose.Types.ObjectId | string | undefined,
    categoryId: string,
    subCategoryId: string
): Promise<boolean> => {
    if (!mongoose.isValidObjectId(categoryId) || !mongoose.isValidObjectId(subCategoryId)) return false;
    return !!(await Category.exists({ _id: subCategoryId, parentId: categoryId, storeId: tenantId }));
};

// Other barcodes of a product must not clash with any barcode, SKU or other barcode in the same store.
const altBarcodeError = async (
    storeId: any,
    alts: unknown,
    ownBarcode: string | undefined,
    selfId?: string
): Promise<string | null> => {
    if (!Array.isArray(alts) || alts.length === 0) return null;
    const list = alts.map((a) => String(a).trim()).filter(Boolean);
    if (new Set(list).size !== list.length) return 'The same extra barcode is entered twice.';
    if (ownBarcode && list.includes(ownBarcode)) return 'An extra barcode cannot be the same as the main barcode.';
    const clash: any = await Product.findOne({
        storeId,
        ...(selfId ? { _id: { $ne: selfId } } : {}),
        $or: [{ barcode: { $in: list } }, { sku: { $in: list } }, { altBarcodes: { $in: list } }],
    }).select('name');
    return clash ? `A barcode you entered already belongs to "${clash.name}".` : null;
};

// A combo's components must be real, different, non-combo products of this store.
const comboError = async (storeId: any, comboItems: any, selfId?: string): Promise<string | null> => {
    if (!Array.isArray(comboItems) || comboItems.length === 0) return 'Add at least one product to the combo.';
    const ids = comboItems.map((c) => String(c.product));
    if (new Set(ids).size !== ids.length) return 'A product is listed twice in the combo.';
    if (selfId && ids.includes(selfId)) return 'A combo cannot contain itself.';
    if (comboItems.some((c) => !(Number(c.quantity) > 0))) return 'Every combo item needs a quantity.';
    const found = await Product.find({ _id: { $in: ids }, storeId }).select('isCombo');
    if (found.length !== ids.length) return 'A combo item was not found.';
    if (found.some((p) => p.isCombo)) return 'A combo cannot contain another combo.';
    return null;
};

// Reorder level / max stock / reorder quantity live on the Inventory row.
const reorderFields = (body: any) => {
    const out: any = {};
    const num = (v: any) =>
        v === '' || v === null || v === undefined || !Number.isFinite(Number(v)) ? undefined : Number(v);
    if (num(body.reorderLevel) !== undefined) out.lowStockThreshold = num(body.reorderLevel);
    if (body.maxStock !== undefined) out.maxStock = num(body.maxStock);
    if (body.reorderQty !== undefined) out.reorderQty = num(body.reorderQty);
    return out;
};

// @desc    Get all products for a tenant
// @route   GET /api/products
export const getProducts = asyncHandler(async (req: TenantRequest, res: Response) => {
    const page = parseInt(req.query.page as string) || 1;
    const limit = parseInt(req.query.limit as string) || 50;
    const skip = (page - 1) * limit;

    const { search, category, subCategory, brand, stockStatus, isActive } = req.query;

    const cacheVersion = await getCacheVersion(req.tenantId!.toString());
    const cacheKey = `products:${req.tenantId}:v${cacheVersion}:${JSON.stringify({ search, category, subCategory, brand, stockStatus, isActive, page, limit })}`;
    if (process.env.SKIP_REDIS !== 'true') {
        const cached = await redisClient.get(cacheKey);
        if (cached) return res.status(200).json(new ApiResponse(200, JSON.parse(cached), 'Products from cache'));
    }

    const query: any = { storeId: req.tenantId };

    if (category && category !== 'All') {
        const getSubCategoryIds = async (parentId: string): Promise<string[]> => {
            const children = await Category.find({ parentId, storeId: req.tenantId }).select('_id');
            let ids = [parentId];
            for (const child of children) {
                const childIds = await getSubCategoryIds(child._id.toString());
                ids = [...ids, ...childIds];
            }
            return ids;
        };
        const allCategoryIds = await getSubCategoryIds(category as string);
        query.category = { $in: allCategoryIds };
    }

    // A product keeps its top category in `category` and its sub-category in `subCategory`.
    if (subCategory && subCategory !== 'All') query.subCategory = subCategory;
    if (brand && brand !== 'All') query.brand = brand;
    // Billing asks for isActive=true; the inventory screen asks for everything or only the archived ones.
    if (isActive === 'true') query.isActive = { $ne: false };
    else if (isActive === 'false') query.isActive = false;
    if (search) {
        // A size / colour has its own SKU and barcode (printed on its label), so a scan of one finds its product.
        const variantHits = await ProductVariant.find({
            storeId: req.tenantId,
            isActive: { $ne: false },
            $or: [{ sku: { $regex: search, $options: 'i' } }, { barcode: { $regex: search, $options: 'i' } }],
        } as any)
            .select('productId')
            .limit(50)
            .lean();
        query.$or = [
            ...(variantHits.length ? [{ _id: { $in: variantHits.map((v: any) => v.productId) } }] : []),
            { name: { $regex: search, $options: 'i' } },
            { sku: { $regex: search, $options: 'i' } },
            { barcode: { $regex: search, $options: 'i' } },
            { altBarcodes: { $regex: search, $options: 'i' } },
            { location: { $regex: search, $options: 'i' } },
        ];
    }

    // Handle stock status filtering (requires looking at Inventory)
    if (stockStatus) {
        const invQuery: any = { store: req.tenantId };
        if (stockStatus === 'low') {
            invQuery.$expr = { $lte: ['$quantity', '$lowStockThreshold'] };
        } else if (stockStatus === 'out') {
            invQuery.quantity = 0;
        } else if (stockStatus === 'in') {
            invQuery.$expr = { $gt: ['$quantity', '$lowStockThreshold'] };
        }

        let matchingInventories = await Inventory.find(invQuery).select('product variant');
        if (stockStatus === 'low' || stockStatus === 'out') {
            // The base row of a product with sizes only holds its not-yet-assigned stock (normally 0), so it
            // says nothing about whether the product is low: its sizes' rows decide that.
            const withSizes = new Set(
                (
                    await Product.find({
                        _id: { $in: matchingInventories.filter((i) => !i.variant).map((i) => i.product) },
                        hasVariants: true,
                    }).select('_id')
                ).map((p) => p._id.toString())
            );
            matchingInventories = matchingInventories.filter((i) => i.variant || !withSizes.has(i.product.toString()));
        }
        const productIds = matchingInventories.map((inv) => inv.product);
        query._id = { $in: productIds };
    }

    const products = await Product.find(query)
        .populate('category')
        .populate('subCategory')
        .populate('taxRule')
        .populate('comboItems.product', 'name')
        .skip(skip)
        .limit(limit)
        .sort({ createdAt: -1 })
        .lean();

    const productIds = products.map((p) => p._id);
    const inventories = await Inventory.find({ product: { $in: productIds }, store: req.tenantId });
    // The base product's own row, and (for products with variants) the stock of each size / colour.
    const inventoryMap = new Map(inventories.filter((inv) => !inv.variant).map((inv) => [inv.product.toString(), inv]));
    const variantStock = new Map(
        inventories.filter((inv) => inv.variant).map((inv) => [inv.variant!.toString(), inv.quantity])
    );
    const variantRows = await ProductVariant.find({
        productId: { $in: products.filter((p: any) => p.hasVariants).map((p) => p._id) },
        storeId: req.tenantId,
        isActive: { $ne: false },
    })
        .select('name sku barcode price images productId')
        .sort({ name: 1 })
        .lean();
    const variantsByProduct = new Map<string, any[]>();
    for (const v of variantRows as any[]) {
        const key = v.productId.toString();
        variantsByProduct.set(key, [
            ...(variantsByProduct.get(key) || []),
            {
                _id: v._id,
                name: v.name,
                sku: v.sku,
                barcode: v.barcode,
                price: v.price,
                images: v.images,
                stock: variantStock.get(v._id.toString()) ?? 0,
            },
        ]);
    }

    // Batch-tracked products show their nearest expiry; a combo shows how many bundles its components allow.
    const batchProductIds = products.filter((p: any) => p.trackBatch).map((p) => p._id);
    const expiryRows = batchProductIds.length
        ? await InventoryBatch.aggregate([
              {
                  $match: {
                      storeId: new mongoose.Types.ObjectId(String(req.tenantId)),
                      product: { $in: batchProductIds },
                      status: 'Active',
                      currentQuantity: { $gt: 0 },
                      expiryDate: { $gt: new Date() },
                  },
              },
              { $group: { _id: '$product', nearestExpiry: { $min: '$expiryDate' } } },
          ])
        : [];
    const expiryByProduct = new Map(expiryRows.map((r: any) => [r._id.toString(), r.nearestExpiry]));

    const comboProducts = products.filter((p: any) => p.isCombo);
    const idOf = (v: any): string => String(v?._id || v);
    const componentIds = comboProducts.flatMap((c: any) => (c.comboItems || []).map((ci: any) => idOf(ci.product)));
    const componentStock = componentIds.length
        ? await Inventory.find({ store: req.tenantId, product: { $in: componentIds }, variant: { $exists: false } })
        : [];
    const stockByComponent = new Map(componentStock.map((i) => [i.product.toString(), i.quantity]));
    const comboQuantity = (c: any): number =>
        Math.max(
            0,
            Math.min(
                ...(c.comboItems || []).map((ci: any) =>
                    ci.quantity > 0 ? Math.floor((stockByComponent.get(idOf(ci.product)) ?? 0) / ci.quantity) : 0
                ),
                Number.MAX_SAFE_INTEGER
            )
        );

    const productsWithInventory = products.map((p: any) => ({
        ...p,
        nearestExpiry: expiryByProduct.get(p._id.toString()),
        variants: variantsByProduct.get(p._id.toString()) || [],
        // Stock not yet assigned to a size / colour (the product's own stock row).
        unassignedStock: variantsByProduct.has(p._id.toString())
            ? (inventoryMap.get(p._id.toString())?.quantity ?? 0)
            : undefined,
        // A product with sizes / colours: its own unassigned stock plus the stock of every size / colour.
        inventory: p.isCombo
            ? { ...(inventoryMap.get(p._id.toString())?.toObject?.() || {}), quantity: comboQuantity(p) }
            : variantsByProduct.has(p._id.toString())
              ? {
                    ...(inventoryMap.get(p._id.toString())?.toObject?.() || {}),
                    quantity:
                        (inventoryMap.get(p._id.toString())?.quantity ?? 0) +
                        variantsByProduct.get(p._id.toString())!.reduce((sum, v) => sum + v.stock, 0),
                }
              : inventoryMap.get(p._id.toString()),
        // A linked Percentage tax rule overrides the flat taxRate; a Fixed-amount rule
        // isn't supported end-to-end by the order/GST-split pipeline yet, so it falls
        // back to the flat rate rather than silently mis-computing tax.
        effectiveTaxRate: p.taxRule && p.taxRule.type === 'Percentage' ? p.taxRule.rate : p.taxRate,
    }));

    const total = await Product.countDocuments(query);

    const response = {
        products: productsWithInventory,
        pagination: {
            total,
            page,
            limit,
            pages: Math.ceil(total / limit),
        },
    };

    if (process.env.SKIP_REDIS !== 'true') {
        // Shorter TTL than customers/orders (300s) since stock changes on every sale.
        await redisClient.setEx(cacheKey, 60, JSON.stringify(response));
    }

    res.status(200).json(new ApiResponse(200, response));
});

// @desc    Get a single product with its inventory, variants, and recent activity
// @route   GET /api/products/:id
export const getProductById = asyncHandler(async (req: TenantRequest, res: Response) => {
    const product = await Product.findOne({ _id: req.params.id, storeId: req.tenantId })
        .populate('category')
        .populate('subCategory')
        .populate('taxRule');
    if (!product) {
        return res.status(404).json(new ApiResponse(404, null, 'Product not found'));
    }

    const [inventory, variants, activityLog] = await Promise.all([
        Inventory.findOne({ product: product._id, store: req.tenantId }),
        ProductVariant.find({ product: product._id }),
        AuditLog.find({ storeId: req.tenantId, entity: 'Product', entityId: product._id })
            .populate('userId', 'name')
            .sort({ createdAt: -1 })
            .limit(20),
    ]);

    res.status(200).json(new ApiResponse(200, { product, inventory, variants, activityLog }));
});

// @desc    Create a new product
// @route   POST /api/products
export const createProduct = asyncHandler(async (req: TenantRequest, res: Response) => {
    // Check Plan Limits
    const store = await Store.findById(req.tenantId).populate('subscriptionPlan');
    if (store && isTrialTenant(store)) {
        const trialCount = await Product.countDocuments({ storeId: req.tenantId });
        if (trialCount >= TRIAL_PRODUCT_LIMIT) {
            return res.status(403).json(new ApiResponse(403, null, trialProductLimitMessage));
        }
    } else if (store && store.subscriptionPlan && !isTenantApproved(store)) {
        const plan = store.subscriptionPlan as any;
        const currentCount = await Product.countDocuments({ storeId: req.tenantId });
        if (plan.maxProducts !== 0 && currentCount >= plan.maxProducts) {
            return res
                .status(403)
                .json(
                    new ApiResponse(
                        403,
                        null,
                        `Product limit reached. Your current plan "${plan.name}" allows up to ${plan.maxProducts} products.`
                    )
                );
        }
    }

    const productData = { ...req.body, storeId: req.tenantId };
    if (!productData.subCategory) delete productData.subCategory;
    else if (!(await subCategoryBelongsToCategory(req.tenantId, productData.category, productData.subCategory))) {
        return res
            .status(400)
            .json(new ApiResponse(400, null, 'The sub-category does not belong to the selected category'));
    }
    if (!productData.barcode) {
        const generateBarcode = customAlphabet('0123456789', 12);
        productData.barcode = generateBarcode();
    }
    const altErr = await altBarcodeError(req.tenantId, productData.altBarcodes, productData.barcode);
    if (altErr) return res.status(400).json(new ApiResponse(400, null, altErr));
    if (productData.isCombo) {
        const cErr = await comboError(req.tenantId, productData.comboItems);
        if (cErr) return res.status(400).json(new ApiResponse(400, null, cErr));
    }
    if (Array.isArray(productData.altBarcodes)) {
        productData.altBarcodes = productData.altBarcodes.map((a: any) => String(a).trim()).filter(Boolean);
    }
    // SKU is optional on the form — derive one from the (unique per store) barcode when left blank.
    if (!productData.sku || !String(productData.sku).trim()) {
        productData.sku = `SKU-${productData.barcode}`;
    }
    const product = await Product.create(productData);
    if (process.env.SKIP_REDIS !== 'true') {
        await bumpCacheVersion(req.tenantId!.toString());
    }
    await Inventory.create({
        product: product._id,
        store: req.tenantId,
        quantity: req.body.initialStock || 0,
        ...reorderFields(req.body),
    });
    if (Number(req.body.initialStock) > 0) {
        await recordStockMovement({
            storeId: req.tenantId!,
            product: product._id as any,
            type: 'OPENING',
            quantity: Number(req.body.initialStock),
            reference: 'Opening stock',
            userId: req.user?._id,
        });
    }

    // Audit Log
    await AuditLog.create({
        userId: req.user?._id,
        storeId: req.tenantId,
        action: 'CREATED_PRODUCT',
        entity: 'Product',
        entityId: product._id as any,
        ipAddress: req.ip,
        userAgent: req.headers['user-agent'],
    });

    // Trigger Webhooks
    webhookService.trigger('product.created', req.tenantId!.toString(), product);

    res.status(201).json(new ApiResponse(201, product, 'Product created successfully'));
});

// @desc    Update product
// @route   PUT /api/products/:id
export const updateProduct = asyncHandler(async (req: TenantRequest, res: Response) => {
    const existing = await Product.findOne({ _id: req.params.id, storeId: req.tenantId }).select(
        'price mrp costPrice category barcode'
    );
    if (!existing) return res.status(404).json(new ApiResponse(404, null, 'Product not found'));

    // An empty sub-category clears it; a real one must be a child of the (new or current) category.
    if (req.body.subCategory === '') req.body.subCategory = null;
    if (req.body.subCategory) {
        const categoryId = String(req.body.category || existing.category);
        if (!(await subCategoryBelongsToCategory(req.tenantId, categoryId, req.body.subCategory))) {
            return res
                .status(400)
                .json(new ApiResponse(400, null, 'The sub-category does not belong to the selected category'));
        }
    }

    // Only the owner may change prices when the store has turned that off for managers.
    const touchesPrice = ['price', 'mrp', 'costPrice'].some(
        (f) => typeof req.body[f] === 'number' && req.body[f] !== (existing as any)[f]
    );
    if (touchesPrice && req.user?.role === 'MANAGER') {
        const cfg = await Settings.findOne({ storeId: req.tenantId }).select('inventoryConfig');
        if (cfg?.inventoryConfig?.managersCanChangePrice === false) {
            return res
                .status(403)
                .json(new ApiResponse(403, null, 'Only the owner can change prices. Ask the owner to update it.'));
        }
    }
    if (req.body.isCombo === true || (req.body.comboItems !== undefined && req.body.isCombo !== false)) {
        const cErr = await comboError(req.tenantId, req.body.comboItems, String(existing._id));
        if (cErr) return res.status(400).json(new ApiResponse(400, null, cErr));
    }
    if (req.body.altBarcodes !== undefined) {
        const altErr = await altBarcodeError(
            req.tenantId,
            req.body.altBarcodes,
            req.body.barcode || existing.barcode,
            String(existing._id)
        );
        if (altErr) return res.status(400).json(new ApiResponse(400, null, altErr));
        req.body.altBarcodes = (req.body.altBarcodes as any[]).map((a) => String(a).trim()).filter(Boolean);
    }

    const product = await Product.findOneAndUpdate({ _id: req.params.id, storeId: req.tenantId }, req.body, {
        returnDocument: 'after',
    }).populate('taxRule');
    if (!product) return res.status(404).json(new ApiResponse(404, null, 'Product not found'));

    const reorder = reorderFields(req.body);
    if (Object.keys(reorder).length > 0) {
        await Inventory.findOneAndUpdate(
            inventoryFilter(req.tenantId!, product._id as any),
            { $set: reorder },
            { upsert: true }
        );
    }

    for (const field of ['price', 'mrp', 'costPrice'] as const) {
        if (typeof req.body[field] === 'number') {
            await recordPriceChange({
                storeId: req.tenantId!,
                product: product._id as any,
                field,
                oldValue: (existing as any)[field],
                newValue: product[field],
                source: 'Manual',
                userId: req.user?._id,
            });
        }
    }

    if (process.env.SKIP_REDIS !== 'true') {
        await bumpCacheVersion(req.tenantId!.toString());
    }

    // Audit Log
    await AuditLog.create({
        userId: req.user?._id,
        storeId: req.tenantId,
        action: 'UPDATED_PRODUCT',
        entity: 'Product',
        entityId: product._id as any,
        details: `Product "${product.name}" updated.`,
        ipAddress: req.ip,
        userAgent: req.headers['user-agent'],
    });

    // A price change is significant enough (pricing mistakes, undercutting
    // disputes) to warrant its own filterable entry with real before/after
    // values, not just a generic "product updated" line.
    if (typeof req.body.price === 'number' && existing.price !== product.price) {
        await AuditLog.create({
            userId: req.user?._id,
            storeId: req.tenantId,
            action: 'PRICE_CHANGE',
            entity: 'Product',
            entityId: product._id as any,
            oldValue: existing.price,
            newValue: product.price,
            details: `Price for "${product.name}" changed from ${existing.price} to ${product.price}.`,
            ipAddress: req.ip,
            userAgent: req.headers['user-agent'],
        });
    }

    // Trigger Webhooks
    webhookService.trigger('product.updated', req.tenantId!.toString(), product);

    res.status(200).json(new ApiResponse(200, product, 'Product updated successfully'));
});

// @desc    Delete product
// @route   DELETE /api/products/:id
export const deleteProduct = asyncHandler(async (req: TenantRequest, res: Response) => {
    const product = await Product.findOneAndDelete({ _id: req.params.id, storeId: req.tenantId });
    if (!product) return res.status(404).json(new ApiResponse(404, null, 'Product not found'));

    await Inventory.deleteMany({ product: req.params.id });

    if (process.env.SKIP_REDIS !== 'true') {
        await bumpCacheVersion(req.tenantId!.toString());
    }

    // Audit Log
    await AuditLog.create({
        userId: req.user?._id,
        storeId: req.tenantId,
        action: 'DELETED_PRODUCT',
        entity: 'Product',
        entityId: product._id as any,
        details: `Product "${product.name}" deleted.`,
        ipAddress: req.ip,
        userAgent: req.headers['user-agent'],
    });

    res.status(200).json(new ApiResponse(200, null, 'Product deleted successfully'));
});

// @desc    Adjust stock level
// @route   PATCH /api/products/:id/adjust
export const adjustStock = asyncHandler(async (req: TenantRequest, res: Response) => {
    const { quantity, reason, type } = req.body;
    const qty = Number(quantity);
    const adjustmentReason = reason || 'Correction';

    // Validate before touching data — an invalid reason used to fail *after* the
    // inventory quantity was already incremented (no transaction), leaving the
    // stock changed with no matching audit record. Fail fast instead.
    if (!Number.isFinite(qty) || qty <= 0) {
        return res.status(400).json(new ApiResponse(400, null, 'Enter a quantity greater than zero.'));
    }
    if (!VALID_ADJUSTMENT_REASONS.includes(adjustmentReason)) {
        return res
            .status(400)
            .json(new ApiResponse(400, null, `Invalid reason. Must be one of: ${VALID_ADJUSTMENT_REASONS.join(', ')}`));
    }
    const adjustQty = type === 'add' ? qty : -qty;

    const product = await Product.findOne({ _id: req.params.id, storeId: req.tenantId }).select('name');
    if (!product) return res.status(404).json(new ApiResponse(404, null, 'Product not found'));

    // Who may adjust stock, and which adjustments need the owner's approval, is the store's choice.
    const settings = await Settings.findOne({ storeId: req.tenantId }).select('inventoryConfig');
    const role = req.user?.role;
    if (role === 'CASHIER' && settings?.inventoryConfig?.cashierCanAdjustStock !== true) {
        return res
            .status(403)
            .json(new ApiResponse(403, null, 'You are not allowed to adjust stock. Ask the owner or a manager.'));
    }
    const threshold = settings?.inventoryConfig?.adjustmentApprovalThreshold || 0;
    if (threshold > 0 && role !== 'STORE_OWNER' && role !== 'SUPER_ADMIN' && qty > threshold) {
        const request = await AdjustmentRequest.create({
            storeId: req.tenantId,
            product: product._id,
            quantity: adjustQty,
            reason: adjustmentReason,
            notes: req.body.notes,
            requestedBy: req.user?._id,
        });
        const store = await Store.findById(req.tenantId);
        if (store) {
            await notificationService.send({
                recipientId: store.owner.toString(),
                storeId: req.tenantId!.toString(),
                title: 'Stock adjustment needs approval',
                message: `${req.user?.name || 'A user'} asked to ${adjustQty > 0 ? 'add' : 'remove'} ${qty} of "${product.name}" (${adjustmentReason}).`,
                type: 'WARNING',
                metadata: { productId: product._id },
            });
        }
        return res
            .status(202)
            .json(
                new ApiResponse(
                    202,
                    { requestId: request._id, pending: true },
                    `Adjustments above ${threshold} need the owner's approval. Your request was sent.`
                )
            );
    }

    const inv = await applyStockAdjustment({
        tenantId: req.tenantId!,
        productId: String(req.params.id),
        quantity: adjustQty,
        reason: adjustmentReason,
        notes: req.body.notes,
        userId: req.user?._id,
        ip: req.ip,
        userAgent: req.headers['user-agent'],
    });

    res.status(200).json(new ApiResponse(200, { inventory: inv, reason: adjustmentReason }, 'Stock adjusted'));
});

// @desc    Bulk import products
// @route   POST /api/products/bulk
export const bulkImportProducts = asyncHandler(async (req: TenantRequest, res: Response) => {
    // Check Plan Limits
    const store = await Store.findById(req.tenantId).populate('subscriptionPlan');
    let maxProducts = 0;
    let currentCount = 0;
    if (store && isTrialTenant(store)) {
        maxProducts = TRIAL_PRODUCT_LIMIT;
        currentCount = await Product.countDocuments({ storeId: req.tenantId });
    } else if (store && store.subscriptionPlan && !isTenantApproved(store)) {
        const plan = store.subscriptionPlan as any;
        maxProducts = plan.maxProducts;
        currentCount = await Product.countDocuments({ storeId: req.tenantId });
    }

    const productsData = req.body;
    if (!Array.isArray(productsData)) return res.status(400).json(new ApiResponse(400, null, 'Invalid data format'));
    const results = { success: 0, failed: 0, errors: [] as any[] };
    const generateBarcode = customAlphabet('0123456789', 12);
    for (const data of productsData) {
        try {
            if (maxProducts !== 0 && currentCount >= maxProducts) {
                throw new Error(`Plan limit of ${maxProducts} products reached.`);
            }
            const product = await Product.create({
                ...data,
                storeId: req.tenantId,
                barcode: data.barcode || generateBarcode(),
            });
            await Inventory.create({ product: product._id, store: req.tenantId, quantity: data.initialStock || 0 });
            if (Number(data.initialStock) > 0) {
                await recordStockMovement({
                    storeId: req.tenantId!,
                    product: product._id as any,
                    type: 'OPENING',
                    quantity: Number(data.initialStock),
                    reference: 'Opening stock',
                    userId: req.user?._id,
                });
            }
            results.success++;
            currentCount++;
        } catch (error: any) {
            results.failed++;
            results.errors.push({ name: data.name, error: error.message });
        }
    }
    if (process.env.SKIP_REDIS !== 'true') {
        await bumpCacheVersion(req.tenantId!.toString());
    }
    res.status(200).json(new ApiResponse(200, results, `Imported ${results.success} products`));
});

// @desc    Bulk update products
// @route   PUT /api/products/bulk
export const bulkUpdateProducts = asyncHandler(async (req: TenantRequest, res: Response) => {
    const productsData = req.body;
    if (!Array.isArray(productsData)) return res.status(400).json(new ApiResponse(400, null, 'Invalid data format'));

    const results = { success: 0, failed: 0, errors: [] as any[] };

    for (const data of productsData) {
        try {
            if (!data._id) throw new Error('Product ID is required for bulk update');
            await Product.findOneAndUpdate({ _id: data._id, storeId: req.tenantId }, data);
            results.success++;
        } catch (error: any) {
            results.failed++;
            results.errors.push({ id: data._id, error: error.message });
        }
    }

    if (process.env.SKIP_REDIS !== 'true') {
        await bumpCacheVersion(req.tenantId!.toString());
    }

    await AuditLog.create({
        userId: req.user?._id,
        storeId: req.tenantId,
        action: 'UPDATED_PRODUCT',
        entity: 'Product',
        details: `Bulk updated ${results.success} products.`,
        ipAddress: req.ip,
        userAgent: req.headers['user-agent'],
    });

    res.status(200).json(new ApiResponse(200, results, `Updated ${results.success} products`));
});
