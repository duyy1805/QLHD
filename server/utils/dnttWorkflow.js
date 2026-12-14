const path = require('node:path');

const stages = { TBP: 'Review', Review: 'KTT', KTT: 'GD', GD: 'Completed' };
const roles = ['DNTT_Admin', 'DNTT_AdminDanhMuc', 'DNTT_TBP', 'DNTT_KTT', 'DNTT_GD'];
const maxFileSize = 15 * 1024 * 1024;

function check(condition, message, status = 400) {
    if (!condition) throw Object.assign(new Error(message), { status });
}

function capabilities(actor, voucher) {
    const owner = actor.admin || actor.id === voucher.creatorId;
    const wholeReturn = voucher.status === 'Returned' && voucher.returnMode === 'Voucher';
    const fileReturn = voucher.status === 'Returned' && voucher.returnMode === 'Files';
    const assigned = {
        TBP: actor.tbp && voucher.inGroup,
        Review: actor.id === voucher.reviewerId,
        KTT: actor.ktt,
        GD: actor.gd,
    };
    const approve = Boolean(stages[voucher.status] && (actor.admin || assigned[voucher.status]));
    const edit = owner && (voucher.status === 'Draft' || wholeReturn);
    return {
        delete: Boolean(actor.admin || (actor.id === voucher.creatorId && voucher.status === 'Draft')),
        edit,
        replace: owner && (edit || fileReturn),
        submit: owner && (edit || fileReturn),
        approve,
        returnVoucher: approve && voucher.status !== 'Review',
        review: approve && voucher.status === 'Review',
    };
}

function requireCurrentRevision(voucher, revision) {
    check(revision === voucher.revision, 'Phiếu vừa thay đổi. Vui lòng tải lại trước khi tiếp tục.', 409);
}

function nextStatus(voucher, action, allowed, { missing = [], returned = false } = {}) {
    check(allowed[action], 'Không có quyền thực hiện thao tác ở bước hiện tại.', 403);
    if (action === 'submit' || (action === 'approve' && voucher.status === 'Review')) {
        check(!returned, 'Cần thay thế tất cả tài liệu bị trả.');
        check(!missing.length, 'Thiếu tài liệu bắt buộc: ' + missing.join(', '));
    }
    if (action === 'submit') return voucher.returnMode === 'Files' ? 'Review' : 'TBP';
    if (action === 'approve') return stages[voucher.status];
    return 'Returned';
}

function requireFile(file) {
    check(file?.buffer?.length, 'Chọn một file để tải lên.');
    const fileName = path.basename(Buffer.from(file.originalname, 'latin1').toString('utf8'))
        .replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 250);
    const ext = path.extname(fileName).toLowerCase();
    const { buffer } = file;
    check(buffer.length <= maxFileSize, 'File vượt quá 15 MB.', 413);
    let mime;
    if (ext === '.pdf' && /^%PDF-[12]\.\d/.test(buffer.subarray(0, 8).toString('ascii')) &&
        /%%EOF\s*$/.test(buffer.subarray(-1024).toString('latin1'))) mime = 'application/pdf';
    if (ext === '.png' && buffer.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) &&
        buffer.subarray(-12).equals(Buffer.from('0000000049454e44ae426082', 'hex'))) mime = 'image/png';
    if (['.jpg', '.jpeg'].includes(ext) && buffer.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex')) &&
        buffer.subarray(-2).equals(Buffer.from('ffd9', 'hex'))) mime = 'image/jpeg';
    check(mime, 'File phải là PDF, PNG hoặc JPEG và có chữ ký khớp phần mở rộng.', 415);
    return { fileName, mime, data: buffer, size: buffer.length };
}

function annotation(body) {
    const { kind, page, points, text } = body || {};
    check(Number.isInteger(page) && page >= 1 && page <= 10000, 'Số trang PDF không hợp lệ.');
    check(['draw', 'box', 'mark', 'text'].includes(kind), 'Công cụ chú thích không hợp lệ.');
    const min = kind === 'text' ? 1 : 2;
    const max = kind === 'draw' ? 300 : min;
    check(Array.isArray(points) && points.length >= min && points.length <= max &&
        points.every((p) => Array.isArray(p) && p.length === 2 &&
            p.every((v) => typeof v === 'number' && v >= 0 && v <= 1)), 'Vị trí chú thích không hợp lệ.');
    const payload = { points };
    if (kind === 'text') {
        check(typeof text === 'string' && text.trim() && text.trim().length <= 300, 'Nhập ghi chú tối đa 300 ký tự.');
        payload.text = text.trim();
    }
    return { kind, page, payload: JSON.stringify(payload) };
}

module.exports = { roles, maxFileSize, check, capabilities, requireCurrentRevision, nextStatus, requireFile, annotation };
