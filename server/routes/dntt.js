const express = require('express');
const jwt = require('jsonwebtoken');
const multer = require('multer');
const sql = require('mssql');
const { poolPromise } = require('../db');
const {
    roles, maxFileSize, check, capabilities, requireCurrentRevision, nextStatus, requireFile, annotation,
} = require('../utils/dnttWorkflow');

const router = express.Router();
const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: maxFileSize, files: 1, fields: 4, fieldSize: 1000, parts: 6 },
}).single('file');

function execute(db, procedure, params = {}) {
    const request = db.request();
    for (const [name, value] of Object.entries(params)) {
        if (name === 'data') request.input(name, sql.VarBinary(sql.MAX), value);
        else if (name === 'amount') request.input(name, sql.Decimal(15, 0), value);
        else if (['message', 'payload', 'types'].includes(name)) request.input(name, sql.NVarChar(sql.MAX), value);
        else request.input(name, value);
    }
    return request.execute(procedure);
}

const endpoint = (handler) => (req, res, next) => Promise.resolve().then(() => handler(req, res)).catch(next);

async function transaction(pool, handler) {
    const tx = pool.transaction();
    await tx.begin(sql.ISOLATION_LEVEL.READ_COMMITTED);
    try {
        const result = await handler(tx);
        await tx.commit();
        return result;
    } catch (error) {
        try { await tx.rollback(); } catch { /* SQL Server may already have rolled back. */ }
        throw error;
    }
}

function text(value, max, label, optional = false) {
    check(typeof value === 'string' || (optional && value == null), 'Giá trị ' + label + ' không hợp lệ.');
    const result = value?.trim() || '';
    check((optional || result.length) && result.length <= max, label + ' phải có tối đa ' + max + ' ký tự.');
    return result || null;
}

function id(value) {
    const number = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
    check(Number.isInteger(number) && number > 0 && number <= 2147483647, 'Mã định danh không hợp lệ.');
    return number;
}

function amount(value) {
    check(typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 999999999999999,
        'Số tiền phải là số nguyên dương, tối đa 15 chữ số.');
    return value;
}

function date(value) {
    if (!value) return null;
    check(typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
        value >= '1900-01-01' && value < '9999-12-31', 'Ngày lọc không hợp lệ.');
    const parsed = new Date(value + 'T00:00:00Z');
    check(!Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value, 'Ngày lọc không hợp lệ.');
    return value;
}

async function activeAccount(db, userId) {
    const result = await execute(db, 'dbo.DNTT_sp_ActiveAccount', { userId });
    return result.recordset[0];
}

async function readActor(db, userId, username) {
    const account = await activeAccount(db, userId);
    check(account?.username && account.username.toLowerCase() === username.toLowerCase(),
        'Phiên đăng nhập ERP không hợp lệ hoặc tài khoản đã ngừng dùng.', 401);
    const result = await execute(db, 'dbo.DNTT_sp_ActorPermissions', { userId });
    const codes = roles.filter((role) => result.recordset.some(({ code }) => code === role));
    const admin = codes.includes('DNTT_Admin');
    return {
        id: account.id, name: account.name, unitId: account.unitId, admin, codes,
        catalog: admin || codes.includes('DNTT_AdminDanhMuc'),
        tbp: codes.includes('DNTT_TBP'), ktt: codes.includes('DNTT_KTT'), gd: codes.includes('DNTT_GD'),
    };
}

router.use((req, res, next) => endpoint(async () => {
    const token = /^Bearer (\S+)$/i.exec(req.get('authorization') || '')?.[1];
    check(token, 'Cần đăng nhập ERP.', 401);
    let claims;
    try { claims = jwt.verify(token, process.env.ACCESS_TOKEN_SECRET, { algorithms: ['HS256'] }); } catch {
        check(false, 'Phiên đăng nhập đã hết hạn hoặc không hợp lệ.', 401);
    }
    check(Number.isInteger(claims.userId) && claims.userId > 0 && typeof claims.username === 'string',
        'Cần đăng nhập ERP.', 401);
    req.pool = await poolPromise;
    req.identity = { userId: claims.userId, username: claims.username };
    req.actor = await readActor(req.pool, claims.userId, claims.username);
    res.set('Cache-Control', 'private, no-store');
    // Express middleware continues only after the ERP account has been checked.
    next();
})(req, res, next));


function accessParams(actor) {
    return { actorId: actor.id, unitId: actor.unitId, admin: actor.admin, tbp: actor.tbp, ktt: actor.ktt, gd: actor.gd };
}

async function withVoucher(req, handler, { write = true, revision = req.body?.revision } = {}) {
    return transaction(req.pool, async (db) => {
        const actor = write ? await readActor(db, req.identity.userId, req.identity.username) : req.actor;
        const voucherId = id(req.params.id);
        const result = await execute(db, 'dbo.DNTT_sp_VoucherLock', { ...accessParams(actor), voucherId, write });
        const voucher = result.recordset[0];
        check(voucher, 'Không tìm thấy phiếu hoặc bạn không có quyền truy cập.', 404);
        if (write) requireCurrentRevision(voucher, id(revision));
        const data = await handler(db, voucher, capabilities(actor, voucher), actor);
        if (write) {
            await execute(db, 'dbo.DNTT_sp_VoucherRevision', { voucherId });
            return { ...data, revision: voucher.revision + 1 };
        }
        return data;
    });
}

function history(db, actor, action, voucher = null, message = null) {
    return execute(db, 'dbo.DNTT_sp_HistoryAdd', {
        voucherId: voucher?.id ?? null, actorId: actor.id, action, stage: voucher?.status ?? null, message,
    });
}

async function configLock(db, mode = 'Shared') {
    const result = await execute(db, 'dbo.DNTT_sp_CatalogLock', { mode });
    check(result.recordset[0].result >= 0, 'Đang cập nhật cấu hình. Vui lòng thử lại.', 409);
}

async function currentRequirements(db, voucher) {
    const result = await execute(db, 'dbo.DNTT_sp_RequirementsGet',
    { voucherId: voucher.id, contentId: voucher.contentId, submitted: Boolean(voucher.submittedAt) });
    return result.recordset;
}

async function requiredAndReturned(db, voucher, requirements) {
    const { recordset: documents } = await execute(db, 'dbo.DNTT_sp_DocumentsReadiness', { voucherId: voucher.id });
    return {
        missing: requirements.filter((r) => !documents.some((d) => d.typeId === r.typeId)).map((r) => r.name),
        returned: documents.some((d) => d.returned),
    };
}

router.get('/session', endpoint((req, res) => res.json(req.actor)));

router.get('/catalog', endpoint(async (req, res) => {
    const { recordsets } = await execute(req.pool, 'dbo.DNTT_sp_CatalogGet');
    res.json({ contents: recordsets[0], types: recordsets[1], mappings: recordsets[2] });
}));

router.get('/vouchers', endpoint(async (req, res) => {
    const q = req.query;
    const from = date(q.from);
    const to = date(q.to);
    check(!from || !to || from <= to, 'Từ ngày phải trước hoặc bằng Đến ngày.');
    const page = q.page === undefined ? 0 : Number(q.page);
    const size = q.size === undefined ? 25 : Number(q.size);
    check(Number.isInteger(page) && page >= 0 && page <= 100000 && [10, 25, 50].includes(size), 'Phân trang không hợp lệ.');
    const params = { ...accessParams(req.actor), from, to, skip: page * size, size };
    for (const key of ['code', 'title', 'content', 'payee', 'creator']) {
        params[key] = text(q[key], 250, 'bộ lọc', true);
    }
    if (q.amount) params.amount = amount(Number(q.amount));
    if (q.status) params.status = text(q.status, 20, 'trạng thái');
    const { recordsets } = await execute(req.pool, 'dbo.DNTT_sp_VoucherList', params);
    res.json({ total: recordsets[0][0].total, rows: recordsets[1].map((row) => ({
        ...row, canDelete: capabilities(req.actor, row).delete,
    })) });
}));

function voucherInput(body) {
    return {
        title: text(body?.title, 250, 'Tiêu đề'), contentId: id(body?.contentId),
        payee: text(body?.payee, 250, 'Đơn vị nhận'), amount: amount(body?.amount),
    };
}

async function ensureActiveContent(db, contentId) {
    const result = await execute(db, 'dbo.DNTT_sp_ContentActive', { contentId });
    check(result.recordset.length, 'Nội dung thanh toán đã ngừng dùng hoặc không tồn tại.');
}

router.post('/vouchers', endpoint(async (req, res) => {
    const payload = voucherInput(req.body);
    const created = await transaction(req.pool, async (db) => {
        await configLock(db);
        await ensureActiveContent(db, payload.contentId);
        const { recordset } = await execute(db, 'dbo.DNTT_sp_VoucherCreate',
        { ...payload, creatorId: req.actor.id, unitId: req.actor.unitId });
        await history(db, req.actor, 'Create', { id: recordset[0].id, status: 'Draft' });
        return recordset[0];
    });
    res.status(201).json(created);
}));

router.get('/vouchers/:id', endpoint(async (req, res) => res.json(await withVoucher(req, async (db, voucher, allowed) => {
    const { recordsets } = await execute(db, 'dbo.DNTT_sp_VoucherDetail', { voucherId: voucher.id, reviewerId: voucher.reviewerId });
    const notes = group(recordsets[2], 'versionId');
    const comments = group(recordsets[5], 'versionId');
    const versions = group(recordsets[1].map((v) => ({
        ...v, comments: comments.get(v.id) || [],
        annotations: (notes.get(v.id) || []).map(({ payload, ...a }) => ({ ...a, ...JSON.parse(payload) })),
    })), 'documentId');
    return {
        ...voucher, reviewerName: recordsets[4][0]?.name, allowed, requirements: await currentRequirements(db, voucher),
        documents: recordsets[0].map((d) => ({ ...d, versions: versions.get(d.id) || [] })), history: recordsets[3],
    };
}, { write: false }))));

function group(rows, key) {
    const result = new Map();
    for (const row of rows) {
        const items = result.get(row[key]) || [];
        items.push(row);
        result.set(row[key], items);
    }
    return result;
}

router.put('/vouchers/:id', endpoint(async (req, res) => res.json(await withVoucher(req, async (db, voucher, allowed, actor) => {
    check(allowed.edit, 'Không có quyền sửa phiếu ở bước hiện tại.', 403);
    const payload = voucherInput(req.body);
    check(!voucher.submittedAt || voucher.contentId === payload.contentId,
        'Nội dung và danh sách yêu cầu đã được chốt khi trình lần đầu.');
    if (!voucher.submittedAt) {
        await configLock(db);
        await ensureActiveContent(db, payload.contentId);
    }
    await execute(db, 'dbo.DNTT_sp_VoucherUpdate', { ...payload, voucherId: voucher.id });
    await history(db, actor, 'Edit', voucher, JSON.stringify({
        before: { title: voucher.title, contentId: voucher.contentId, amount: voucher.amount, payee: voucher.payee },
        after: payload,
    }));
}))));

router.delete('/vouchers/:id', endpoint(async (req, res) => res.json(await withVoucher(req, async (db, voucher, allowed, actor) => {
    check(allowed.delete, 'Chỉ Admin hoặc người tạo phiếu nháp được xóa phiếu.', 403);
    await execute(db, 'dbo.DNTT_sp_VoucherDelete', { voucherId: voucher.id });
    await history(db, actor, 'Delete', voucher);
    return { deleted: true };
}))));

router.post('/vouchers/:id/submit', endpoint(async (req, res) => res.json(await withVoucher(req, async (db, voucher, allowed, actor) => {
    check(allowed.submit, 'Không có quyền trình phiếu ở bước hiện tại.', 403);
    await configLock(db);
    const requirements = await currentRequirements(db, voucher);
    const status = nextStatus(voucher, 'submit', allowed, await requiredAndReturned(db, voucher, requirements));
    const { recordset } = await execute(db, 'dbo.DNTT_sp_DocumentExists',
        { voucherId: voucher.id });
    check(recordset.length, 'Cần đính kèm ít nhất một tài liệu.');
    if (!voucher.submittedAt) {
        await ensureActiveContent(db, voucher.contentId);
        const creator = await activeAccount(db, voucher.creatorId);
        check(creator, 'Tài khoản người đăng ký không còn hoạt động.');
        const config = await execute(db, 'dbo.DNTT_sp_ReviewerGet');
        const reviewerId = config.recordset[0]?.reviewerId;
        check(reviewerId && await activeAccount(db, reviewerId), 'Chưa cấu hình Nhân viên phụ trách đang hoạt động.');
        // TBP may be assigned after submission; approval checks the current permission and unit group.
        await execute(db, 'dbo.DNTT_sp_VoucherFreeze', {
            reviewerId, unitId: creator.unitId, voucherId: voucher.id, contentId: voucher.contentId,
        });
    } else {
        check(await activeAccount(db, voucher.reviewerId), 'Nhân viên phụ trách đã chốt không còn hoạt động.');
    }
    await changeStage(db, voucher, status);
    await history(db, actor, voucher.submittedAt ? 'Resubmit' : 'Submit', voucher, status);
    return { status };
}))));

function changeStage(db, voucher, status, mode = null) {
    return execute(db, 'dbo.DNTT_sp_VoucherStage',
        { voucherId: voucher.id, status, mode });
}

router.post('/vouchers/:id/approve', endpoint(async (req, res) => res.json(await withVoucher(req, async (db, voucher, allowed, actor) => {
    check(allowed.approve, 'Không có quyền duyệt phiếu ở bước hiện tại.', 403);
    const readiness = allowed.review
        ? await requiredAndReturned(db, voucher, await currentRequirements(db, voucher)) : undefined;
    const status = nextStatus(voucher, 'approve', allowed, readiness);
    await changeStage(db, voucher, status);
    await history(db, actor, 'Approve', voucher, text(req.body.note, 1000, 'Ghi chú', true));
    return { status };
}))));

router.post('/vouchers/:id/return', endpoint(async (req, res) => res.json(await withVoucher(req, async (db, voucher, allowed, actor) => {
    const status = nextStatus(voucher, 'returnVoucher', allowed);
    const reason = text(req.body.reason, 1000, 'Lý do trả phiếu');
    await changeStage(db, voucher, status, 'Voucher');
    await history(db, actor, 'ReturnVoucher', voucher, reason);
    return { status };
}))));
async function currentVersion(db, voucherId, documentId) {
    const { recordset } = await execute(db, 'dbo.DNTT_sp_DocumentCurrent', { voucherId, documentId });
    check(recordset[0], 'Không tìm thấy mục tài liệu.', 404);
    return recordset[0];
}

router.post('/vouchers/:id/return-files', endpoint(async (req, res) => res.json(await withVoucher(req, async (db, voucher, allowed, actor) => {
    check(allowed.review, 'Chỉ được trả tài liệu ở bước Nhân viên phụ trách.', 403);
    const files = req.body.files;
    check(Array.isArray(files) && files.length > 0 && files.length <= 100, 'Chọn từ 1 đến 100 tài liệu để trả.');
    const items = files.map((item) => ({
        documentId: id(item?.documentId), versionId: id(item?.versionId), reason: text(item?.reason, 1000, 'Lý do trả từng tài liệu'),
    }));
    check(new Set(items.map((item) => item.documentId)).size === items.length, 'Danh sách có tài liệu trùng.');
    for (const item of items) {
        const file = await currentVersion(db, voucher.id, item.documentId);
        check(file.active && !file.returned && file.versionId === item.versionId, 'Tài liệu đã thay đổi. Vui lòng tải lại.', 409);
        await execute(db, 'dbo.DNTT_sp_DocumentReturn', { ...item, actorId: actor.id });
        await history(db, actor, 'ReturnFile', voucher, JSON.stringify(item));
    }
    await changeStage(db, voucher, 'Returned', 'Files');
    return { status: 'Returned' };
}))));

router.post('/vouchers/:id/documents', upload, endpoint(async (req, res) => {
    const file = requireFile(req.file);
    const result = await withVoucher(req, async (db, voucher, allowed, actor) => {
        check(allowed.replace, 'Không thể tải tài liệu ở bước này.', 403);
        let documentId;
        let version = 1;
        if (req.body.documentId) {
            documentId = id(req.body.documentId);
            const current = await currentVersion(db, voucher.id, documentId);
            check(current.active, 'Không tìm thấy tài liệu đang sử dụng.', 404);
            version = current.version + 1;
        } else {
            await configLock(db);
            const typeId = req.body.typeId ? id(req.body.typeId) : null;
            let label;
            if (typeId) {
                const frozen = (await currentRequirements(db, voucher)).find((r) => r.typeId === typeId);
                const { recordset } = await execute(db, 'dbo.DNTT_sp_TypeGet', { typeId });
                check(frozen || recordset[0]?.active, 'Loại tài liệu đã ngừng dùng hoặc không tồn tại.');
                label = frozen?.name || recordset[0].name;
            } else {
                label = text(req.body.label, 200, 'Tên tài liệu khác');
            }
            const { recordset } = await execute(db, 'dbo.DNTT_sp_DocumentCreate', { voucherId: voucher.id, typeId, label });
            documentId = recordset[0].id;
        }
        const { recordset } = await execute(db, 'dbo.DNTT_sp_VersionCreate', { ...file, documentId, version, actorId: actor.id });
        const versionId = recordset[0].id;
        await history(db, actor, version === 1 ? 'Upload' : 'Replace', voucher,
            JSON.stringify({ documentId, versionId, fileName: file.fileName }));
        return { documentId, versionId };
    });
    res.status(201).json(result);
}));

router.delete('/vouchers/:id/documents/:documentId', endpoint(async (req, res) => res.json(await withVoucher(req, async (db, voucher, allowed, actor) => {
    check(allowed.replace, 'Không thể xóa tài liệu ở bước này.', 403);
    const file = await currentVersion(db, voucher.id, id(req.params.documentId));
    check(file.active, 'Tài liệu đã được bỏ.', 409);
    await execute(db, 'dbo.DNTT_sp_DocumentDelete',
    { documentId: file.id, voucherId: voucher.id });
    await history(db, actor, 'Remove', voucher, JSON.stringify({ documentId: file.id, fileName: file.fileName, label: file.label }));
}))));

router.get('/vouchers/:id/versions/:versionId/file', endpoint(async (req, res) => {
    const file = await withVoucher(req, async (db, voucher) => {
        const { recordset } = await execute(db, 'dbo.DNTT_sp_VersionFile', { versionId: id(req.params.versionId), voucherId: voucher.id });
        check(recordset[0], 'Không tìm thấy phiên bản tài liệu.', 404);
        return recordset[0];
    }, { write: false });
    res.status(200).type('application/octet-stream').set({
        'Content-Length': String(file.data.length),
        'X-Content-Type-Options': 'nosniff',
    }).end(file.data);
}));

async function reviewVersion(db, voucher, allowed, versionId) {
    check(allowed.review, 'Chỉ được ghi chú ở bước Nhân viên phụ trách.', 403);
    const { recordset } = await execute(db, 'dbo.DNTT_sp_VersionReview',
    { versionId, voucherId: voucher.id });
    check(recordset[0], 'Chỉ có thể ghi chú trên phiên bản hiện tại của mục tài liệu.');
    return recordset[0];
}

router.post('/vouchers/:id/versions/:versionId/annotations', endpoint(async (req, res) => res.status(201).json(
    await withVoucher(req, async (db, voucher, allowed, actor) => {
        const versionId = id(req.params.versionId);
        const version = await reviewVersion(db, voucher, allowed, versionId);
        check(version.mime === 'application/pdf', 'Chú thích trực tiếp chỉ dùng cho file PDF.');
        const note = annotation(req.body);
        const inserted = await execute(db, 'dbo.DNTT_sp_AnnotationCreate',
        { ...note, versionId, actorId: actor.id });
        const annotationId = inserted.recordset[0].id;
        await history(db, actor, 'Annotate', voucher, JSON.stringify({ versionId, annotationId }));
        return { annotationId };
    })
)));

router.post('/vouchers/:id/versions/:versionId/comments', endpoint(async (req, res) => res.status(201).json(
    await withVoucher(req, async (db, voucher, allowed, actor) => {
        const versionId = id(req.params.versionId);
        const version = await reviewVersion(db, voucher, allowed, versionId);
        check(version.mime !== 'application/pdf', 'Mở bản PDF để thêm ghi chú đúng vị trí.');
        const comment = text(req.body.text, 1000, 'Nhận xét');
        const inserted = await execute(db, 'dbo.DNTT_sp_CommentCreate', { versionId, comment, actorId: actor.id });
        const commentId = inserted.recordset[0].id;
        await history(db, actor, 'Comment', voucher, JSON.stringify({ versionId, commentId }));
        return { commentId };
    })
)));

async function manage(req, mode, handler) {
    return transaction(req.pool, async (db) => {
        await configLock(db, 'Exclusive');
        const actor = await readActor(db, req.identity.userId, req.identity.username);
        check(actor[mode], 'Bạn không có quyền quản trị mục này.', 403);
        return handler(db, actor);
    });
}

const catalogs = new Set(['content', 'type']);

router.post('/catalog/:kind', endpoint(async (req, res) => {
    const result = await manage(req, 'catalog', async (db, actor) => {
        check(catalogs.has(req.params.kind), 'Danh mục không hợp lệ.', 404);
        const name = text(req.body.name, 200, 'Tên danh mục');
        const { recordset } = await execute(db, 'dbo.DNTT_sp_CatalogCreate', { name, kind: req.params.kind });
        await history(db, actor, 'CatalogCreate', null, JSON.stringify({ kind: req.params.kind, id: recordset[0].id, name }));
        return recordset[0];
    });
    res.status(201).json(result);
}));

router.put('/catalog/:kind/:id', endpoint(async (req, res) => res.json(await manage(req, 'catalog', async (db, actor) => {
    const { kind } = req.params;
    check(catalogs.has(kind), 'Danh mục không hợp lệ.', 404);
    const catalogId = id(req.params.id);
    const name = text(req.body.name, 200, 'Tên danh mục');
    const active = req.body.active;
    check(typeof active === 'boolean', 'Trạng thái danh mục không hợp lệ.');
    if (kind === 'type' && !active) {
        const { recordset } = await execute(db, 'dbo.DNTT_sp_TypeInUse', { catalogId });
        check(!recordset.length, 'Loại tài liệu đang được yêu cầu ở nội dung: ' + recordset[0]?.name);
    }
    if (kind === 'content' && active) {
        const { recordset } = await execute(db, 'dbo.DNTT_sp_ContentInactiveType', { catalogId });
        check(!recordset.length, 'Gỡ loại tài liệu đã ngừng dùng trước: ' + recordset[0]?.name);
    }
    const result = await execute(db, 'dbo.DNTT_sp_CatalogUpdate',
        { name, active, catalogId, kind });
    check(result.rowsAffected[0], 'Không tìm thấy mục danh mục.', 404);
    await history(db, actor, 'CatalogEdit', null, JSON.stringify({ kind, catalogId, name, active }));
    return { id: catalogId };
}))));

router.put('/catalog/content/:id/requirements', endpoint(async (req, res) => res.json(await manage(req, 'catalog', async (db, actor) => {
    const contentId = id(req.params.id);
    check(Array.isArray(req.body.typeIds) && req.body.typeIds.length <= 200, 'Danh sách loại tài liệu không hợp lệ.');
    const typeIds = [...new Set(req.body.typeIds.map(id))];
    const { recordset } = await execute(db, 'dbo.DNTT_sp_ContentExists', { contentId });
    check(recordset.length, 'Không tìm thấy nội dung thanh toán.', 404);
    const mappings = await execute(db, 'dbo.DNTT_sp_RequirementsValidate',
    { contentId, types: JSON.stringify(typeIds) });
    check(mappings.recordset.length === typeIds.length, 'Có loại tài liệu không tồn tại hoặc đã ngừng dùng.');
    await execute(db, 'dbo.DNTT_sp_RequirementsSet', { contentId, types: JSON.stringify(typeIds) });
    await history(db, actor, 'CatalogRequirements', null, JSON.stringify({ contentId, typeIds }));
    return { typeIds };
}))));

router.get('/settings', endpoint(async (req, res) => {
    check(req.actor.admin, 'Chỉ Admin Đề nghị thanh toán được cấu hình.', 403);
    const { recordset } = await execute(req.pool, 'dbo.DNTT_sp_SettingsGet');
    res.json(recordset[0]);
}));

router.put('/settings', endpoint(async (req, res) => res.json(await manage(req, 'admin', async (db, actor) => {
    const reviewerId = req.body.reviewerId === null ? null : id(req.body.reviewerId);
    check(reviewerId === null || await activeAccount(db, reviewerId), 'Tài khoản phụ trách không hoạt động.');
    await execute(db, 'dbo.DNTT_sp_SettingsUpdate', { reviewerId });
    await history(db, actor, 'Settings', null, String(reviewerId ?? ''));
    return { reviewerId };
}))));

router.get('/accounts', endpoint(async (req, res) => {
    check(req.actor.admin, 'Chỉ Admin Đề nghị thanh toán được quản lý quyền.', 403);
    const search = text(req.query.q, 100, 'Tìm tài khoản', true);
    if (!search) return res.json([]);
    const { recordsets } = await execute(req.pool, 'dbo.DNTT_sp_AccountsSearch', { search });
    const grants = recordsets[1].map((row) => ({ ...row, accounts: JSON.parse(row.accounts || '[]') }));
    res.json(recordsets[0].map((account) => ({
        ...account, codes: roles.filter((code) => grants.some((g) => g.code === code && g.accounts.some((a) => a.id === account.id))),
    })));
}));

router.put('/accounts/:id', endpoint(async (req, res) => res.json(await manage(req, 'admin', async (db, actor) => {
    const userId = id(req.params.id);
    const { code, granted } = req.body;
    check(roles.includes(code) && typeof granted === 'boolean', 'Quyền không hợp lệ.');
    check(await activeAccount(db, userId), 'Tài khoản không hoạt động.');
    const result = await execute(db, 'dbo.DNTT_sp_PermissionGet', { code });
    check(result.recordset.length === 1, 'Mã quyền chưa được cài đặt đúng trong Tag_System.', 409);
    const functionId = result.recordset[0].id;
    await execute(db, 'dbo.DNTT_sp_PermissionSet', { userId, functionId, granted });
    await history(db, actor, 'Grant', null, JSON.stringify({ userId, code, granted }));
    return { code, granted };
}))));

router.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    if (error instanceof multer.MulterError) {
        return res.status(error.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({
            message: error.code === 'LIMIT_FILE_SIZE' ? 'File vượt quá 15 MB.' : 'Yêu cầu tải file không hợp lệ.',
        });
    }
    if (error.number === 2601 || error.number === 2627) return res.status(409).json({ message: 'Dữ liệu này đã tồn tại.' });
    if (error.number === 1205 || error.number === 1222) {
        return res.status(409).json({ message: 'Dữ liệu đang được xử lý. Vui lòng tải lại và thử lại.' });
    }
    if (error.status) return res.status(error.status).json({ message: error.message });
    console.error('[DNTT]', error.code || error.name, error.number || '');
    return res.status(500).json({ message: 'Không thể xử lý yêu cầu Đề nghị thanh toán.' });
});

module.exports = router;
