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

const paymentFunctions = `
    FROM Tag_System.dbo.PQ_DM_ChucNang fn
    JOIN Tag_System.dbo.PQ_DM_NhomChucNang grp ON grp.ID_NhomChucNang=fn.ID_NhomChucNang
    WHERE fn.TonTai=1 AND grp.Ten_NhomChucNang=N'Đề nghị thanh toán' AND grp.TonTai=1
      AND grp.ID_PhanMem=(SELECT ID_PhanMem FROM Tag_System.dbo.PQ_DM_NhomChucNang WHERE Ten_NhomChucNang=N'Sổ séc')
`;
const inGroup = `EXISTS (SELECT 1 FROM dbo.SS_fn_DonViCungGroup(p.UnitId) WHERE IdDonVi=@unitId)`;
const visible = `p.DeletedAt IS NULL AND (
    @admin=1 OR p.CreatorId=@actorId OR (p.Status<>'Draft' AND (
        (@tbp=1 AND ${inGroup})
        OR (p.ReviewerId=@actorId AND (p.Status IN ('Review','KTT','GD','Completed')
            OR p.ReturnMode='Files' OR EXISTS (SELECT 1 FROM dbo.DNTT_LichSu h WHERE h.VoucherId=p.Id AND h.Stage='Review')))
        OR (@ktt=1 AND (p.Status IN ('KTT','GD','Completed')
            OR EXISTS (SELECT 1 FROM dbo.DNTT_LichSu h WHERE h.VoucherId=p.Id AND h.Stage='KTT')))
        OR (@gd=1 AND (p.Status IN ('GD','Completed')
            OR EXISTS (SELECT 1 FROM dbo.DNTT_LichSu h WHERE h.VoucherId=p.Id AND h.Stage='GD')))
    ))
)`;
const voucherFields = `p.Id id, CONCAT(N'DNTT-',p.Id) code, p.Title title, p.ContentId contentId,
    COALESCE(p.ContentSnapshot,c.Name) content, p.Amount amount, p.Payee payee, p.Status status,
    p.ReturnMode returnMode, p.ReviewerId reviewerId, p.CreatorId creatorId, p.UnitId unitId,
    p.Revision revision, p.CreatedAt createdAt, p.SubmittedAt submittedAt,
    COALESCE(NULLIF(u.TenDayDu,N''),u.TenDangNhap) creator`;
const voucherJoins = `JOIN dbo.DNTT_NoiDung c ON c.Id=p.ContentId
    LEFT JOIN Tag_System.dbo.TaiKhoanDangNhap u ON u.ID_TaiKhoanDangNhap=p.CreatorId`;

function query(db, statement, params = {}) {
    const request = db.request();
    for (const [name, value] of Object.entries(params)) request.input(name, value);
    return request.query(statement);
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
    const result = await query(db, `SELECT ID_TaiKhoanDangNhap id, ID_DonVi unitId,
        TenDangNhap username, COALESCE(NULLIF(TenDayDu,N''),TenDangNhap) name
        FROM Tag_System.dbo.TaiKhoanDangNhap
        WHERE ID_TaiKhoanDangNhap=@userId AND SuDung=1 AND TonTai=1`, { userId });
    return result.recordset[0];
}

async function readActor(db, userId, username) {
    const account = await activeAccount(db, userId);
    check(account?.username && account.username.toLowerCase() === username.toLowerCase(),
        'Phiên đăng nhập ERP không hợp lệ hoặc tài khoản đã ngừng dùng.', 401);
    const result = await query(db, `SELECT fn.Ma_ChucNang code ${paymentFunctions}
        AND EXISTS (SELECT 1 FROM Tag_System.dbo.PQ_TaiKhoan_ChucNang p
            WHERE p.ID_ChucNang=fn.ID_ChucNang AND p.ID_TaiKhoanDangNhap=@userId AND p.CapNhat=1)`, { userId });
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
        const result = await query(db, `SELECT ${voucherFields}, inGroup=CAST(CASE WHEN ${inGroup} THEN 1 ELSE 0 END AS bit)
            FROM dbo.DNTT_Phieu p WITH (${write ? 'UPDLOCK,HOLDLOCK' : 'HOLDLOCK'}) ${voucherJoins}
            WHERE p.Id=@voucherId AND ${visible}`, { ...accessParams(actor), voucherId });
        const voucher = result.recordset[0];
        check(voucher, 'Không tìm thấy phiếu hoặc bạn không có quyền truy cập.', 404);
        if (write) requireCurrentRevision(voucher, id(revision));
        const data = await handler(db, voucher, capabilities(actor, voucher), actor);
        if (write) {
            await query(db, 'UPDATE dbo.DNTT_Phieu SET Revision=Revision+1 WHERE Id=@voucherId', { voucherId });
            return { ...data, revision: voucher.revision + 1 };
        }
        return data;
    });
}

function history(db, actor, action, voucher = null, message = null) {
    return query(db, `INSERT dbo.DNTT_LichSu (VoucherId,ActorId,Action,Stage,Message)
        VALUES (@voucherId,@actorId,@action,@stage,@message)`, {
        voucherId: voucher?.id ?? null, actorId: actor.id, action, stage: voucher?.status ?? null, message,
    });
}

async function configLock(db, mode = 'Shared') {
    const result = await query(db, `DECLARE @result int;
        EXEC @result=sys.sp_getapplock @Resource=N'DNTT_Catalog', @LockMode=@mode, @LockOwner='Transaction', @LockTimeout=5000;
        SELECT @result result;`, { mode });
    check(result.recordset[0].result >= 0, 'Đang cập nhật cấu hình. Vui lòng thử lại.', 409);
}

async function currentRequirements(db, voucher) {
    const result = await query(db, voucher.submittedAt
        ? 'SELECT TypeId typeId, TypeName name FROM dbo.DNTT_YeuCauTaiLieu WHERE VoucherId=@voucherId ORDER BY TypeName'
        : `SELECT t.Id typeId, t.Name name FROM dbo.DNTT_NoiDung_LoaiTaiLieu m
           JOIN dbo.DNTT_LoaiTaiLieu t ON t.Id=m.TypeId WHERE m.ContentId=@contentId ORDER BY t.Name`,
    { voucherId: voucher.id, contentId: voucher.contentId });
    return result.recordset;
}

async function requiredAndReturned(db, voucher, requirements) {
    const { recordset: documents } = await query(db, `SELECT TypeId typeId, IsReturned returned
        FROM dbo.DNTT_TaiLieu WHERE VoucherId=@voucherId AND Active=1`, { voucherId: voucher.id });
    return {
        missing: requirements.filter((r) => !documents.some((d) => d.typeId === r.typeId)).map((r) => r.name),
        returned: documents.some((d) => d.returned),
    };
}

router.get('/session', endpoint((req, res) => res.json(req.actor)));

router.get('/catalog', endpoint(async (req, res) => {
    const { recordsets } = await query(req.pool, `SELECT Id id, Name name, Active active FROM dbo.DNTT_NoiDung ORDER BY Name;
        SELECT Id id, Name name, Active active FROM dbo.DNTT_LoaiTaiLieu ORDER BY Name;
        SELECT ContentId contentId, TypeId typeId FROM dbo.DNTT_NoiDung_LoaiTaiLieu;`);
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
    const filters = {
        code: "CONCAT(N'DNTT-',p.Id)", title: 'p.Title', content: 'COALESCE(p.ContentSnapshot,c.Name)',
        payee: 'p.Payee', creator: 'COALESCE(u.TenDayDu,u.TenDangNhap)',
    };
    const params = { ...accessParams(req.actor), from, to, skip: page * size, size };
    const conditions = [
        '(@from IS NULL OR p.CreatedAt >= TODATETIMEOFFSET(CONVERT(datetime2,@from),\'+07:00\'))',
        '(@to IS NULL OR p.CreatedAt < TODATETIMEOFFSET(DATEADD(day,1,CONVERT(datetime2,@to)),\'+07:00\'))',
    ];
    for (const [key, column] of Object.entries(filters)) {
        const value = text(q[key], 250, 'bộ lọc', true);
        if (value) {
            params[key] = value;
            conditions.push('CHARINDEX(@' + key + ',' + column + ')>0');
        }
    }
    if (q.amount) {
        params.amount = amount(Number(q.amount));
        conditions.push('p.Amount=@amount');
    }
    if (q.status) {
        params.status = text(q.status, 20, 'trạng thái');
        conditions.push('p.Status=@status');
    }
    const where = ' WHERE ' + visible + ' AND ' + conditions.join(' AND ');
    const source = ' FROM dbo.DNTT_Phieu p ' + voucherJoins + where;
    const { recordsets } = await query(req.pool, `SELECT COUNT(*) total${source};
        SELECT ${voucherFields}${source} ORDER BY p.CreatedAt DESC,p.Id DESC OFFSET @skip ROWS FETCH NEXT @size ROWS ONLY;`, params);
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
    const result = await query(db, 'SELECT 1 ok FROM dbo.DNTT_NoiDung WHERE Id=@contentId AND Active=1', { contentId });
    check(result.recordset.length, 'Nội dung thanh toán đã ngừng dùng hoặc không tồn tại.');
}

router.post('/vouchers', endpoint(async (req, res) => {
    const payload = voucherInput(req.body);
    const created = await transaction(req.pool, async (db) => {
        await configLock(db);
        await ensureActiveContent(db, payload.contentId);
        const { recordset } = await query(db, `INSERT dbo.DNTT_Phieu (Title,ContentId,Amount,Payee,CreatorId,UnitId)
            OUTPUT inserted.Id id, inserted.Revision revision VALUES (@title,@contentId,@amount,@payee,@creatorId,@unitId)`,
        { ...payload, creatorId: req.actor.id, unitId: req.actor.unitId });
        await history(db, req.actor, 'Create', { id: recordset[0].id, status: 'Draft' });
        return recordset[0];
    });
    res.status(201).json(created);
}));

router.get('/vouchers/:id', endpoint(async (req, res) => res.json(await withVoucher(req, async (db, voucher, allowed) => {
    const { recordsets } = await query(db, `
        SELECT d.Id id, d.TypeId typeId, d.Label label, d.IsReturned returned, d.Active active
        FROM dbo.DNTT_TaiLieu d WHERE d.VoucherId=@voucherId AND d.Active=1 ORDER BY d.Id;
        SELECT v.Id id, v.DocumentId documentId, v.Version version, v.FileName fileName, v.Mime mime, v.Size size,
            v.UploadedBy uploadedBy, v.UploadedAt uploadedAt, v.ReturnReason returnReason, v.ReturnedAt returnedAt,
            COALESCE(NULLIF(u.TenDayDu,N''),u.TenDangNhap) uploader,
            COALESCE(NULLIF(r.TenDayDu,N''),r.TenDangNhap) returnedByName
        FROM dbo.DNTT_TaiLieuPhienBan v JOIN dbo.DNTT_TaiLieu d ON d.Id=v.DocumentId
        LEFT JOIN Tag_System.dbo.TaiKhoanDangNhap u ON u.ID_TaiKhoanDangNhap=v.UploadedBy
        LEFT JOIN Tag_System.dbo.TaiKhoanDangNhap r ON r.ID_TaiKhoanDangNhap=v.ReturnedBy
        WHERE d.VoucherId=@voucherId AND d.Active=1 ORDER BY v.Version DESC;
        SELECT a.Id id, a.VersionId versionId, a.Page page, a.Kind kind, a.Payload payload, a.AuthorId authorId,
            a.CreatedAt createdAt, COALESCE(NULLIF(u.TenDayDu,N''),u.TenDangNhap) author
        FROM dbo.DNTT_ChuThichPdf a JOIN dbo.DNTT_TaiLieuPhienBan v ON v.Id=a.VersionId
        JOIN dbo.DNTT_TaiLieu d ON d.Id=v.DocumentId
        LEFT JOIN Tag_System.dbo.TaiKhoanDangNhap u ON u.ID_TaiKhoanDangNhap=a.AuthorId
        WHERE d.VoucherId=@voucherId AND d.Active=1 ORDER BY a.Id;
        SELECT h.Id id, h.Action action, h.Stage stage, h.Message message, h.CreatedAt createdAt,
            COALESCE(NULLIF(u.TenDayDu,N''),u.TenDangNhap) actor
        FROM dbo.DNTT_LichSu h LEFT JOIN Tag_System.dbo.TaiKhoanDangNhap u ON u.ID_TaiKhoanDangNhap=h.ActorId
        WHERE h.VoucherId=@voucherId ORDER BY h.Id DESC;
        SELECT COALESCE(NULLIF(TenDayDu,N''),TenDangNhap) name FROM Tag_System.dbo.TaiKhoanDangNhap
        WHERE ID_TaiKhoanDangNhap=@reviewerId;
        SELECT n.Id id, n.VersionId versionId, n.Comment text, n.CreatedAt createdAt,
            COALESCE(NULLIF(u.TenDayDu,N''),u.TenDangNhap) author
        FROM dbo.DNTT_TaiLieuNhanXet n JOIN dbo.DNTT_TaiLieuPhienBan v ON v.Id=n.VersionId
        JOIN dbo.DNTT_TaiLieu d ON d.Id=v.DocumentId
        LEFT JOIN Tag_System.dbo.TaiKhoanDangNhap u ON u.ID_TaiKhoanDangNhap=n.AuthorId
        WHERE d.VoucherId=@voucherId AND d.Active=1 ORDER BY n.Id;
    `, { voucherId: voucher.id, reviewerId: voucher.reviewerId });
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
    await query(db, `UPDATE dbo.DNTT_Phieu SET Title=@title,ContentId=@contentId,Amount=@amount,Payee=@payee
        WHERE Id=@voucherId`, { ...payload, voucherId: voucher.id });
    await history(db, actor, 'Edit', voucher, JSON.stringify({
        before: { title: voucher.title, contentId: voucher.contentId, amount: voucher.amount, payee: voucher.payee },
        after: payload,
    }));
}))));

router.delete('/vouchers/:id', endpoint(async (req, res) => res.json(await withVoucher(req, async (db, voucher, allowed, actor) => {
    check(allowed.delete, 'Chỉ Admin hoặc người tạo phiếu nháp được xóa phiếu.', 403);
    await query(db, 'UPDATE dbo.DNTT_Phieu SET DeletedAt=SYSUTCDATETIME() WHERE Id=@voucherId', { voucherId: voucher.id });
    await history(db, actor, 'Delete', voucher);
    return { deleted: true };
}))));

router.post('/vouchers/:id/submit', endpoint(async (req, res) => res.json(await withVoucher(req, async (db, voucher, allowed, actor) => {
    check(allowed.submit, 'Không có quyền trình phiếu ở bước hiện tại.', 403);
    await configLock(db);
    const requirements = await currentRequirements(db, voucher);
    const status = nextStatus(voucher, 'submit', allowed, await requiredAndReturned(db, voucher, requirements));
    const { recordset } = await query(db, 'SELECT TOP (1) Id FROM dbo.DNTT_TaiLieu WHERE VoucherId=@voucherId AND Active=1',
        { voucherId: voucher.id });
    check(recordset.length, 'Cần đính kèm ít nhất một tài liệu.');
    if (!voucher.submittedAt) {
        await ensureActiveContent(db, voucher.contentId);
        const creator = await activeAccount(db, voucher.creatorId);
        check(creator, 'Tài khoản người đăng ký không còn hoạt động.');
        const config = await query(db, 'SELECT ReviewerId reviewerId FROM dbo.DNTT_CauHinh WHERE Id=1');
        const reviewerId = config.recordset[0]?.reviewerId;
        check(reviewerId && await activeAccount(db, reviewerId), 'Chưa cấu hình Nhân viên phụ trách đang hoạt động.');
        // TBP may be assigned after submission; approval checks the current permission and unit group.
        await query(db, `UPDATE dbo.DNTT_Phieu SET SubmittedAt=SYSUTCDATETIME(),ReviewerId=@reviewerId,
                UnitId=@unitId,ContentSnapshot=(SELECT Name FROM dbo.DNTT_NoiDung WHERE Id=@contentId) WHERE Id=@voucherId;
            INSERT dbo.DNTT_YeuCauTaiLieu (VoucherId,TypeId,TypeName)
            SELECT @voucherId,t.Id,t.Name FROM dbo.DNTT_NoiDung_LoaiTaiLieu m
            JOIN dbo.DNTT_LoaiTaiLieu t ON t.Id=m.TypeId WHERE m.ContentId=@contentId;`, {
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
    return query(db, 'UPDATE dbo.DNTT_Phieu SET Status=@status,ReturnMode=@mode WHERE Id=@voucherId',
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
    const { recordset } = await query(db, `SELECT TOP (1) d.Id id, d.Active active, d.IsReturned returned,
        v.Id versionId, v.Version version, v.Mime mime, v.FileName fileName, d.Label label
        FROM dbo.DNTT_TaiLieu d JOIN dbo.DNTT_TaiLieuPhienBan v ON v.DocumentId=d.Id
        WHERE d.VoucherId=@voucherId AND d.Id=@documentId ORDER BY v.Version DESC`, { voucherId, documentId });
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
        await query(db, `UPDATE dbo.DNTT_TaiLieu SET IsReturned=1 WHERE Id=@documentId;
            UPDATE dbo.DNTT_TaiLieuPhienBan SET ReturnReason=@reason,ReturnedBy=@actorId,ReturnedAt=SYSUTCDATETIME()
            WHERE Id=@versionId;`, { ...item, actorId: actor.id });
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
                const { recordset } = await query(db, 'SELECT Name name, Active active FROM dbo.DNTT_LoaiTaiLieu WHERE Id=@typeId', { typeId });
                check(frozen || recordset[0]?.active, 'Loại tài liệu đã ngừng dùng hoặc không tồn tại.');
                label = frozen?.name || recordset[0].name;
            } else {
                label = text(req.body.label, 200, 'Tên tài liệu khác');
            }
            const { recordset } = await query(db, `INSERT dbo.DNTT_TaiLieu (VoucherId,TypeId,Label)
                OUTPUT inserted.Id id VALUES (@voucherId,@typeId,@label)`, { voucherId: voucher.id, typeId, label });
            documentId = recordset[0].id;
        }
        const { recordset } = await query(db, `INSERT dbo.DNTT_TaiLieuPhienBan (DocumentId,Version,FileName,Mime,Data,Size,UploadedBy)
            OUTPUT inserted.Id id VALUES (@documentId,@version,@fileName,@mime,@data,@size,@actorId);
            UPDATE dbo.DNTT_TaiLieu SET IsReturned=0 WHERE Id=@documentId;`, { ...file, documentId, version, actorId: actor.id });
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
    await query(db, `DELETE a FROM dbo.DNTT_ChuThichPdf a
        JOIN dbo.DNTT_TaiLieuPhienBan v ON v.Id=a.VersionId WHERE v.DocumentId=@documentId;
        DELETE n FROM dbo.DNTT_TaiLieuNhanXet n
        JOIN dbo.DNTT_TaiLieuPhienBan v ON v.Id=n.VersionId WHERE v.DocumentId=@documentId;
        DELETE FROM dbo.DNTT_TaiLieuPhienBan WHERE DocumentId=@documentId;
        DELETE FROM dbo.DNTT_TaiLieu WHERE Id=@documentId AND VoucherId=@voucherId;`,
    { documentId: file.id, voucherId: voucher.id });
    await history(db, actor, 'Remove', voucher, JSON.stringify({ documentId: file.id, fileName: file.fileName, label: file.label }));
}))));

router.get('/vouchers/:id/versions/:versionId/file', endpoint(async (req, res) => {
    const file = await withVoucher(req, async (db, voucher) => {
        const { recordset } = await query(db, `SELECT v.Data data
            FROM dbo.DNTT_TaiLieuPhienBan v JOIN dbo.DNTT_TaiLieu d ON d.Id=v.DocumentId
            WHERE v.Id=@versionId AND d.VoucherId=@voucherId AND d.Active=1`, { versionId: id(req.params.versionId), voucherId: voucher.id });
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
    const { recordset } = await query(db, `SELECT v.Mime mime FROM dbo.DNTT_TaiLieuPhienBan v
        JOIN dbo.DNTT_TaiLieu d ON d.Id=v.DocumentId WHERE v.Id=@versionId AND d.VoucherId=@voucherId
            AND d.Active=1 AND d.IsReturned=0
            AND NOT EXISTS (SELECT 1 FROM dbo.DNTT_TaiLieuPhienBan newer WHERE newer.DocumentId=d.Id AND newer.Version>v.Version)`,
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
        const inserted = await query(db, `INSERT dbo.DNTT_ChuThichPdf (VersionId,Page,Kind,Payload,AuthorId)
            OUTPUT inserted.Id id VALUES (@versionId,@page,@kind,@payload,@actorId)`,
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
        const inserted = await query(db, `INSERT dbo.DNTT_TaiLieuNhanXet (VersionId,Comment,AuthorId)
            OUTPUT inserted.Id id VALUES (@versionId,@comment,@actorId)`, { versionId, comment, actorId: actor.id });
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

const catalogs = { content: 'dbo.DNTT_NoiDung', type: 'dbo.DNTT_LoaiTaiLieu' };

router.post('/catalog/:kind', endpoint(async (req, res) => {
    const result = await manage(req, 'catalog', async (db, actor) => {
        const table = catalogs[req.params.kind];
        check(Object.hasOwn(catalogs, req.params.kind), 'Danh mục không hợp lệ.', 404);
        const name = text(req.body.name, 200, 'Tên danh mục');
        const { recordset } = await query(db, `INSERT ${table} (Name) OUTPUT inserted.Id id VALUES (@name)`, { name });
        await history(db, actor, 'CatalogCreate', null, JSON.stringify({ kind: req.params.kind, id: recordset[0].id, name }));
        return recordset[0];
    });
    res.status(201).json(result);
}));

router.put('/catalog/:kind/:id', endpoint(async (req, res) => res.json(await manage(req, 'catalog', async (db, actor) => {
    const { kind } = req.params;
    check(Object.hasOwn(catalogs, kind), 'Danh mục không hợp lệ.', 404);
    const catalogId = id(req.params.id);
    const name = text(req.body.name, 200, 'Tên danh mục');
    const active = req.body.active;
    check(typeof active === 'boolean', 'Trạng thái danh mục không hợp lệ.');
    if (kind === 'type' && !active) {
        const { recordset } = await query(db, `SELECT TOP (1) c.Name name FROM dbo.DNTT_NoiDung_LoaiTaiLieu m
            JOIN dbo.DNTT_NoiDung c ON c.Id=m.ContentId WHERE m.TypeId=@catalogId AND c.Active=1`, { catalogId });
        check(!recordset.length, 'Loại tài liệu đang được yêu cầu ở nội dung: ' + recordset[0]?.name);
    }
    if (kind === 'content' && active) {
        const { recordset } = await query(db, `SELECT TOP (1) t.Name name FROM dbo.DNTT_NoiDung_LoaiTaiLieu m
            JOIN dbo.DNTT_LoaiTaiLieu t ON t.Id=m.TypeId WHERE m.ContentId=@catalogId AND t.Active=0`, { catalogId });
        check(!recordset.length, 'Gỡ loại tài liệu đã ngừng dùng trước: ' + recordset[0]?.name);
    }
    const result = await query(db, `UPDATE ${catalogs[kind]} SET Name=@name,Active=@active WHERE Id=@catalogId`,
        { name, active, catalogId });
    check(result.rowsAffected[0], 'Không tìm thấy mục danh mục.', 404);
    await history(db, actor, 'CatalogEdit', null, JSON.stringify({ kind, catalogId, name, active }));
    return { id: catalogId };
}))));

router.put('/catalog/content/:id/requirements', endpoint(async (req, res) => res.json(await manage(req, 'catalog', async (db, actor) => {
    const contentId = id(req.params.id);
    check(Array.isArray(req.body.typeIds) && req.body.typeIds.length <= 200, 'Danh sách loại tài liệu không hợp lệ.');
    const typeIds = [...new Set(req.body.typeIds.map(id))];
    const { recordset } = await query(db, `SELECT Id FROM dbo.DNTT_NoiDung WHERE Id=@contentId;`,
    { contentId, types: JSON.stringify(typeIds) });
    check(recordset.length, 'Không tìm thấy nội dung thanh toán.', 404);
    const mappings = await query(db, `SELECT t.Id id, t.Active active FROM dbo.DNTT_LoaiTaiLieu t
        WHERE t.Id IN (SELECT CONVERT(int,value) FROM OPENJSON(@types)) AND (
            t.Active=1 OR EXISTS (SELECT 1 FROM dbo.DNTT_NoiDung_LoaiTaiLieu m WHERE m.ContentId=@contentId AND m.TypeId=t.Id))`,
    { contentId, types: JSON.stringify(typeIds) });
    check(mappings.recordset.length === typeIds.length, 'Có loại tài liệu không tồn tại hoặc đã ngừng dùng.');
    await query(db, `DELETE dbo.DNTT_NoiDung_LoaiTaiLieu WHERE ContentId=@contentId;
        INSERT dbo.DNTT_NoiDung_LoaiTaiLieu (ContentId,TypeId)
        SELECT @contentId,CONVERT(int,value) FROM OPENJSON(@types);`, { contentId, types: JSON.stringify(typeIds) });
    await history(db, actor, 'CatalogRequirements', null, JSON.stringify({ contentId, typeIds }));
    return { typeIds };
}))));

router.get('/settings', endpoint(async (req, res) => {
    check(req.actor.admin, 'Chỉ Admin Đề nghị thanh toán được cấu hình.', 403);
    const { recordset } = await query(req.pool, `SELECT c.ReviewerId reviewerId, t.TenDangNhap username,
        COALESCE(NULLIF(t.TenDayDu,N''),t.TenDangNhap) name
        FROM dbo.DNTT_CauHinh c LEFT JOIN Tag_System.dbo.TaiKhoanDangNhap t ON t.ID_TaiKhoanDangNhap=c.ReviewerId WHERE c.Id=1`);
    res.json(recordset[0]);
}));

router.put('/settings', endpoint(async (req, res) => res.json(await manage(req, 'admin', async (db, actor) => {
    const reviewerId = req.body.reviewerId === null ? null : id(req.body.reviewerId);
    check(reviewerId === null || await activeAccount(db, reviewerId), 'Tài khoản phụ trách không hoạt động.');
    await query(db, 'UPDATE dbo.DNTT_CauHinh SET ReviewerId=@reviewerId WHERE Id=1', { reviewerId });
    await history(db, actor, 'Settings', null, String(reviewerId ?? ''));
    return { reviewerId };
}))));

router.get('/accounts', endpoint(async (req, res) => {
    check(req.actor.admin, 'Chỉ Admin Đề nghị thanh toán được quản lý quyền.', 403);
    const search = text(req.query.q, 100, 'Tìm tài khoản', true);
    if (!search) return res.json([]);
    const { recordsets } = await query(req.pool, `
        SELECT TOP (30) ID_TaiKhoanDangNhap id, TenDangNhap username,
            COALESCE(NULLIF(TenDayDu,N''),TenDangNhap) name
        FROM Tag_System.dbo.TaiKhoanDangNhap WHERE SuDung=1 AND TonTai=1
            AND (CHARINDEX(@search,TenDangNhap)>0 OR CHARINDEX(@search,TenDayDu)>0)
        ORDER BY TenDayDu,TenDangNhap;
        SELECT fn.Ma_ChucNang code,
            (SELECT p.ID_TaiKhoanDangNhap id FROM Tag_System.dbo.PQ_TaiKhoan_ChucNang p
                WHERE p.ID_ChucNang=fn.ID_ChucNang AND p.CapNhat=1 AND EXISTS (
                    SELECT 1 FROM Tag_System.dbo.TaiKhoanDangNhap t WHERE t.ID_TaiKhoanDangNhap=p.ID_TaiKhoanDangNhap
                    AND (CHARINDEX(@search,t.TenDangNhap)>0 OR CHARINDEX(@search,t.TenDayDu)>0)
                ) FOR JSON PATH) accounts ${paymentFunctions};`, { search });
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
    const result = await query(db, `SELECT fn.ID_ChucNang id ${paymentFunctions} AND fn.Ma_ChucNang=@code`, { code });
    check(result.recordset.length === 1, 'Mã quyền chưa được cài đặt đúng trong Tag_System.', 409);
    const functionId = result.recordset[0].id;
    await query(db, granted ? `
        UPDATE Tag_System.dbo.PQ_TaiKhoan_ChucNang WITH (UPDLOCK,HOLDLOCK) SET Xem=1,CapNhat=1
        WHERE ID_TaiKhoanDangNhap=@userId AND ID_ChucNang=@functionId;
        IF @@ROWCOUNT=0 INSERT Tag_System.dbo.PQ_TaiKhoan_ChucNang (ID_TaiKhoanDangNhap,ID_ChucNang,Xem,CapNhat)
        VALUES (@userId,@functionId,1,1);` : `DELETE Tag_System.dbo.PQ_TaiKhoan_ChucNang
        WHERE ID_TaiKhoanDangNhap=@userId AND ID_ChucNang=@functionId;`, { userId, functionId });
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
