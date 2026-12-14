const sql = require('mssql');

async function cancelInboundPackage(pool, { orderCode, palletID, eventID, warehouseID, requestBody, receivedAt = new Date() }) {
    const tx = new sql.Transaction(pool);
    await tx.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);
    try {
        const orderLookup = await new sql.Request(tx)
            .input('OrderCode', sql.NVarChar(255), orderCode)
            .input('WarehouseID', sql.Int, warehouseID)
            .query(`SELECT TOP (2) ID_PhieuNhapBTP FROM dbo.PhieuNhapBTP
                    WHERE So_PhieuNhapBTP=@OrderCode AND ID_KhoNhap=@WarehouseID
                      AND CHARINDEX(N'cautruc',LOWER(ISNULL(GhiChu,N'')))>0 AND TonTai=1`);
        const orderID = orderLookup.recordset.length === 1
            ? Number(orderLookup.recordset[0].ID_PhieuNhapBTP) : null;
        if (orderID) {
            // tryFinalize uses the same lock before posting ERP stock. Take it
            // before row locks so cancellation cannot race with finalization.
            await new sql.Request(tx)
                .input('Resource', sql.NVarChar(255), `CraneInboundFinalize:${orderID}`)
                .query(`DECLARE @r int;
                        EXEC @r=sp_getapplock @Resource=@Resource,@LockMode='Exclusive',
                            @LockOwner='Transaction',@LockTimeout=10000;
                        IF @r<0 THROW 51077,N'Không lấy được khóa phiếu nhập',1;`);
        }

        const order = orderID ? (await new sql.Request(tx)
            .input('OrderID', sql.Int, orderID)
            .input('WarehouseID', sql.Int, warehouseID)
            .query(`SELECT QrStatus FROM dbo.PhieuNhapBTP WITH (UPDLOCK,HOLDLOCK)
                    WHERE ID_PhieuNhapBTP=@OrderID AND ID_KhoNhap=@WarehouseID AND TonTai=1`)
        ).recordset[0] : null;

        let packageRow = null;
        if (order && !order.QrStatus) {
            packageRow = (await new sql.Request(tx)
                .input('OrderID', sql.Int, orderID)
                .input('PalletID', sql.NVarChar(255), palletID)
                .query(`SELECT k.ID_TheKhoKienBTP,w.DispatchStatus,w.DispatchAttempts
                        FROM dbo.TheKhoKienBTP k WITH (UPDLOCK,HOLDLOCK)
                        JOIN dbo.CraneWmsInboundPackage w WITH (UPDLOCK,HOLDLOCK)
                          ON w.ID_PhieuNhapBTP=k.ID_PhieuNhapBTP
                         AND w.ID_TheKhoKienBTP=k.ID_TheKhoKienBTP
                        WHERE k.ID_PhieuNhapBTP=@OrderID AND k.QRCode=@PalletID
                          AND w.PalletID=@PalletID AND ISNULL(k.TonTai,1)=1`)).recordset[0] || null;
        }

        let statusCode = 200;
        let deleted = false;
        let outcome;
        let message;
        if (!order) {
            statusCode = 404;
            outcome = 'NOT_FOUND';
            message = 'Không tìm thấy phiếu nhập kho cầu trục';
        } else if (order.QrStatus) {
            statusCode = 409;
            outcome = 'CONFIRMED';
            message = 'Phiếu nhập ERP đã hoàn tất, không thể hủy kiện tự động';
        } else if (!packageRow) {
            const prior = (await new sql.Request(tx)
                .input('OrderCode', sql.NVarChar(255), orderCode)
                .input('PalletID', sql.NVarChar(255), palletID)
                .query(`SELECT TOP (1) ID FROM dbo.CraneWmsInboundCancelLog
                        WHERE OrderCode=@OrderCode AND PalletID=@PalletID AND Outcome='DELETED'
                        ORDER BY ID DESC`)).recordset[0];
            if (prior) {
                outcome = 'ALREADY_DELETED';
                message = 'Kiện đã được hủy trước đó';
            } else {
                statusCode = 404;
                outcome = 'NOT_FOUND';
                message = 'Không tìm thấy QR đã gửi WMS trên phiếu nhập';
            }
        } else if (packageRow.DispatchStatus === 'SENDING' ||
            packageRow.DispatchStatus === 'PENDING' ||
            (packageRow.DispatchStatus === 'FAILED' && !packageRow.DispatchAttempts)) {
            statusCode = 409;
            outcome = 'SENDING';
            message = 'Trạng thái gửi WMS của kiện chưa xác định';
        } else {
            const packageID = Number(packageRow.ID_TheKhoKienBTP);
            await new sql.Request(tx)
                .input('PackageID', sql.Int, packageID)
                .query(`UPDATE dbo.TheKhoKienBTP_ChiTiet SET TonTai=0
                        WHERE ID_TheKhoKienBTP=@PackageID AND ISNULL(TonTai,1)=1`);
            const removed = await new sql.Request(tx)
                .input('OrderID', sql.Int, orderID)
                .input('PackageID', sql.Int, packageID)
                .input('PalletID', sql.NVarChar(255), palletID)
                .query(`UPDATE dbo.TheKhoKienBTP SET TonTai=0,QRCode=NULL
                        WHERE ID_PhieuNhapBTP=@OrderID AND ID_TheKhoKienBTP=@PackageID
                          AND QRCode=@PalletID AND ISNULL(TonTai,1)=1`);
            if (removed.rowsAffected?.[0] !== 1) throw new Error('Không gỡ được kiện khỏi phiếu nhập');
            const untracked = await new sql.Request(tx)
                .input('OrderID', sql.Int, orderID)
                .input('PackageID', sql.Int, packageID)
                .query(`DELETE dbo.CraneWmsInboundPackage
                        WHERE ID_PhieuNhapBTP=@OrderID AND ID_TheKhoKienBTP=@PackageID`);
            if (untracked.rowsAffected?.[0] !== 1) throw new Error('Không gỡ được khóa WMS của kiện');

            await new sql.Request(tx).input('OrderID', sql.Int, orderID).query(`
                IF NOT EXISTS (SELECT 1 FROM dbo.CraneWmsInboundPackage WHERE ID_PhieuNhapBTP=@OrderID)
                    DELETE dbo.CraneWmsInbound WHERE ID_PhieuNhapBTP=@OrderID;
                ELSE
                    UPDATE p SET DispatchStatus=s.NextStatus,DispatchAttempts=s.Attempts,
                        DispatchError=s.LastError,FinalizeStatus='WAITING',FinalizeError=NULL,
                        FinalizedAt=NULL,UpdatedAt=SYSDATETIME()
                    FROM dbo.CraneWmsInbound p
                    CROSS APPLY (SELECT
                        CASE WHEN SUM(CASE WHEN c.DispatchStatus='FAILED' THEN 1 ELSE 0 END)>0 THEN 'FAILED'
                             WHEN SUM(CASE WHEN c.DispatchStatus IN ('PENDING','SENDING') THEN 1 ELSE 0 END)>0 THEN 'PENDING'
                             ELSE 'SENT' END AS NextStatus,
                        SUM(c.DispatchAttempts) AS Attempts,MAX(c.DispatchError) AS LastError
                        FROM dbo.CraneWmsInboundPackage c WHERE c.ID_PhieuNhapBTP=p.ID_PhieuNhapBTP) s
                    WHERE p.ID_PhieuNhapBTP=@OrderID;`);
            deleted = true;
            outcome = 'DELETED';
            message = 'Đã gỡ kiện khỏi phiếu nhập và giải phóng QR';
        }

        await new sql.Request(tx)
            .input('ReceivedAt', sql.DateTime2, receivedAt)
            .input('OrderCode', sql.NVarChar(255), orderCode)
            .input('PalletID', sql.NVarChar(255), palletID)
            .input('EventID', sql.NVarChar(255), eventID)
            .input('OrderID', sql.Int, orderID)
            .input('PackageID', sql.Int, packageRow?.ID_TheKhoKienBTP || null)
            .input('DispatchStatus', sql.VarChar(12), packageRow?.DispatchStatus || null)
            .input('Outcome', sql.VarChar(20), outcome)
            .input('RequestJson', sql.NVarChar(sql.MAX), JSON.stringify(requestBody))
            .query(`INSERT dbo.CraneWmsInboundCancelLog
                    (ReceivedAt,OrderCode,PalletID,EventID,ID_PhieuNhapBTP,ID_TheKhoKienBTP,
                     DispatchStatus,Outcome,RequestJson)
                    VALUES (@ReceivedAt,@OrderCode,@PalletID,@EventID,@OrderID,@PackageID,
                            @DispatchStatus,@Outcome,@RequestJson)`);
        await tx.commit();
        return { statusCode, success: statusCode === 200, deleted, orderCode, palletID, message };
    } catch (error) {
        try { await tx.rollback(); } catch (_) { /* preserve original error */ }
        throw error;
    }
}

module.exports = { cancelInboundPackage };
